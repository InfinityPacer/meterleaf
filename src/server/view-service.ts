import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { PriceBook } from "../domain/pricing";
import type { AccountWindow } from "../shared/report";
import type { LedgerView, ViewQuery } from "../shared/ledger-view";
import type { UsdBasis } from "../shared/report";
import { ViewCache, type CachedReport } from "../storage/view-cache";
import { sourceFileState } from "../storage/source-file-state";
import {
  silentLogger,
  summarizeError,
  type DiagnosticsLogger,
  type SafeErrorSummary,
} from "./diagnostics";
import type { SyncStatus } from "./sync";

const CACHE_LIMIT = 16;
/** 定时刷新只是兜底；打开页面时读取会先返回缓存再后台刷新。 */
const DEFAULT_REFRESH_INTERVAL_MS = 86_400_000;
/**
 * 索引不随每次推送或读取写盘；按此间隔把新推送提交进索引，读取只临时补上最近一段。
 * 没有新用量时补齐是空操作，不产生写入。
 */
const DEFAULT_INDEX_CATCH_UP_INTERVAL_MS = 3_600_000;

/** 报表结果的可见同步状态；账本结果本身仍保持 shared 契约不变。 */
export interface ReportStatus {
  refreshing: boolean;
  rebuilding: boolean;
  lastError: SafeErrorSummary | null;
}

export type ReportView = LedgerView & { reportStatus?: ReportStatus };

export interface ViewServiceOptions {
  /** 本地账户归属变化使已有视图失效，包括重启后恢复的持久缓存。 */
  accountMappingVersion?: () => string;
  /** 派生报表索引独立于事实账本；只读 URI 默认用内存，验证时可显式指定本地索引文件。 */
  indexPath?: string;
  /** 成功视图独立持久化；null 禁用，默认从磁盘索引路径派生，内存索引不落盘。 */
  cachePath?: string | null;
  refreshIntervalMs?: number;
  /** 后台补齐索引的间隔，0 表示只在查询时补齐。 */
  indexCatchUpIntervalMs?: number;
  /** 账本事实少于此数时同步重建索引，默认 2000；测试用 0 验证后台重建。 */
  inlineRebuildLimit?: number;
  /**
   * 读取时只临时应用、不提交的待补变更记录上限，默认 2000，每条用量约占两条；
   * 超过时读取直接提交。
   */
  pendingReadLimit?: number;
  diagnostics?: DiagnosticsLogger;
  /** 配置了拉取来源时提供；未提供表示只接收推送，报表照常计算和刷新。 */
  getSyncStatus?: () => SyncStatus;
  /**
   * 清理报表索引和累计索引都已消费的变更记录。游标由报表线程计算，这里负责在
   * 可写账本连接上执行；未提供时不清理。
   */
  pruneUsageChangeLog?: (consumedThrough: number) => number | Promise<number>;
  now?: () => number;
}

interface WorkerMessage {
  /**
   * index-rebuilt 表示后台重建结束（成功或放弃），此前的过渡结果需要重新计算；
   * prune-change-log 携带两个索引都已消费的变更序号，由主线程的可写连接执行清理。
   */
  type?: "index-rebuilt" | "caught-up" | "prune-change-log";
  id: number;
  consumedThrough?: number;
  /** 后台补齐的结果；changed 表示补进了新推送的用量。 */
  catchUp?: {
    mode: "current" | "transitional" | "building";
    changed: boolean;
    durationMs: number;
  };
  result?: LedgerView;
  /** 结果来自后台重建期间保留的旧索引，可能使用旧价格表或缺少最新事实。 */
  transitional?: boolean;
  /** 后台重建中且没有可用的旧索引，本次查询没有结果。 */
  building?: { since: string };
  error?: string;
  /** 分段耗时仅用于诊断，不写入缓存或用户账本。 */
  timings?: {
    queueMs: number;
    indexMs: number;
    readMs: number;
    snapshotMs: number;
    aggregateMs: number;
    materializeMs: number;
  };
}

interface PendingRequest {
  /** 只记录查询结构与哈希，不把搜索内容或账户标识写入日志。 */
  diagnostic: Record<string, string | number | boolean>;
  resolve: (value: LedgerView) => void;
  reject: (error: Error) => void;
}

/** 缓存 worker 的响应契约；save 必须先回 saved，close 必须回 closed。 */
interface CacheWorkerMessage {
  type: "saved" | "failed" | "closed";
  id?: number;
  error?: SafeErrorSummary;
  durationMs?: number;
}

interface PendingCacheWrite {
  resolve: () => void;
  reject: (error: Error) => void;
}

interface CacheEntry {
  key: string;
  query: ViewQuery;
  basis: UsdBasis;
  value: LedgerView;
  lastUsed: number;
  refreshing: boolean;
  // TEMP(quota-drift): 供 awaitRefresh 等待正在进行的刷新更新完 entry.value。
  refreshTask?: Promise<void>;
  lastError: SafeErrorSummary | null;
  sync?: SyncStatus;
  /** 已排队或已落盘内容的摘要；未知时为 undefined，下次持久化必定写入。 */
  persistedDigest?: string;
}

/**
 * 持久化内容摘要。各层 asOf 只是计算时刻，sync 读取时由当前状态覆盖，均不计入摘要，
 * 避免账本未变时的刷新反复改写整条缓存；lastUsed 同理只影响重启后的淘汰顺序。
 */
function persistedDigest(entry: {
  query: ViewQuery;
  basis: UsdBasis;
  value: LedgerView;
}): string {
  const { sync: _sync, reportStatus: _status, ...value } = entry.value;
  return createHash("sha256")
    .update(
      JSON.stringify([entry.query, entry.basis, value], (key, item) =>
        key === "asOf" ? undefined : item,
      ),
    )
    .digest("hex");
}

type ReportErrorCode =
  | "ERR_REPORT_BUILDING"
  | "ERR_REPORT_READ_FAILED"
  | "ERR_REPORT_WORKER_UNAVAILABLE"
  | "ERR_REPORT_QUEUE_FULL"
  | "ERR_REPORT_SYNC_UNAVAILABLE";

const reportErrorMessages: Record<ReportErrorCode, string> = {
  ERR_REPORT_BUILDING: "report-building",
  ERR_REPORT_READ_FAILED: "report-read-failed",
  ERR_REPORT_WORKER_UNAVAILABLE: "report-worker-unavailable",
  ERR_REPORT_QUEUE_FULL: "report-queue-full",
  ERR_REPORT_SYNC_UNAVAILABLE: "report-sync-unavailable",
};

function reportError(code: ReportErrorCode): Error {
  return Object.assign(new Error(reportErrorMessages[code]), { code });
}

/** 报表首次计算或换账本后正在后台建立，调用方应稍后再读，而不是当作失败。 */
export class ReportBuildingError extends Error {
  readonly code = "ERR_REPORT_BUILDING";
  constructor(readonly since: string) {
    super(reportErrorMessages.ERR_REPORT_BUILDING);
  }
}

function workerError(code: string | undefined): Error {
  return code === "report-worker-unavailable"
    ? reportError("ERR_REPORT_WORKER_UNAVAILABLE")
    : reportError("ERR_REPORT_READ_FAILED");
}

type AccountEstimate = NonNullable<AccountWindow["estimate"]>;

/** 旧结果跨过 reset 时只修正额度窗口，账单 asOf 与明细不重新计算。 */
function expireWindow(window: AccountWindow | null, now: number) {
  if (!window || !window.resetsAt) return window;
  const reset = Date.parse(window.resetsAt);
  if (!Number.isFinite(reset) || reset > now) return window;
  const estimate: AccountEstimate = {
    usd: null,
    credits: null,
    deltaPercent: null,
    reason: "expired",
  };
  // TEMP(quota-drift): 窗口过期清零后不得残留漂移估算标记。
  const { estimated: _estimated, ...rest } = window;
  return {
    ...rest,
    percent: 0,
    state: "expired" as const,
    stale: true,
    periodUsd: null,
    periodCredits: null,
    periodRequests: null,
    periodTokens: null,
    periodCacheRate: null,
    estimate,
    forecast: null,
    ...(typeof window === "object" && "startsAt" in window
      ? { startsAt: null }
      : {}),
  };
}

function expireCachedQuotas(value: LedgerView, now: number): LedgerView {
  const accounts = (items: LedgerView["accounts"]) =>
    items.map((account) => ({
      ...account,
      fiveHour: expireWindow(account.fiveHour, now),
      sevenDay: expireWindow(account.sevenDay, now),
      sevenDayFable: expireWindow(account.sevenDayFable ?? null, now),
      ...(account.fiveHourThirdParty || account.sevenDayThirdParty
        ? {
            fiveHourThirdParty: expireWindow(
              account.fiveHourThirdParty ?? null,
              now,
            ),
            sevenDayThirdParty: expireWindow(
              account.sevenDayThirdParty ?? null,
              now,
            ),
          }
        : {}),
      ...(account.monthly
        ? { monthly: expireWindow(account.monthly, now) }
        : {}),
    }));
  return {
    ...value,
    accounts: accounts(value.accounts),
    ...(value.usdVariants
      ? {
          usdVariants: {
            subscription: {
              ...value.usdVariants.subscription,
              accounts: accounts(value.usdVariants.subscription.accounts),
            },
            api: {
              ...value.usdVariants.api,
              accounts: accounts(value.usdVariants.api.accounts),
            },
          },
        }
      : {}),
  };
}

/** 主线程持有成功结果；持久化写入由独立 worker 排队完成。 */
export class ViewService {
  private readonly worker: Worker;
  private readonly diagnostics: DiagnosticsLogger;
  private readonly refreshIntervalMs: number;
  private readonly getSyncStatus?: () => SyncStatus;
  private readonly now: () => number;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private catchUpTimer: ReturnType<typeof setInterval> | null = null;
  private scheduledRefresh: Promise<void> | null = null;
  private closeTask: Promise<void> | null = null;
  private sequence = 0;
  private failed = false;
  private closed = false;
  private pending = new Map<number, PendingRequest>();
  /** 报表线程正在后台重建索引；期间所有结果都按刷新中展示。 */
  private indexRebuilding = false;
  private active = new Map<string, Promise<LedgerView>>();
  private cache = new Map<string, CacheEntry>();
  private cacheWriter: Worker | null = null;
  private cacheWriterClosing = false;
  private cacheWriterTermination: Promise<number> | null = null;
  private cacheWriterClose: {
    resolve: () => void;
    reject: (error: Error) => void;
  } | null = null;
  private cacheWriteSequence = 0;
  private cacheWriteTask: Promise<void> | null = null;
  private pendingCacheWrites = new Map<string, CachedReport>();
  private cacheWriteRequests = new Map<number, PendingCacheWrite>();
  private cachePersistenceDisabled = false;

  private readonly accountMappingVersion?: () => string;
  private readonly pruneUsageChangeLogCallback?: ViewServiceOptions["pruneUsageChangeLog"];

  constructor(path: string, book: PriceBook, options: ViewServiceOptions = {}) {
    this.accountMappingVersion = options.accountMappingVersion;
    this.pruneUsageChangeLogCallback = options.pruneUsageChangeLog;
    this.diagnostics = options.diagnostics ?? silentLogger;
    this.refreshIntervalMs =
      options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    this.getSyncStatus = options.getSyncStatus;
    this.now = options.now ?? Date.now;
    const indexPath =
      options.indexPath ??
      (path.startsWith("file:") ? ":memory:" : `${path}.reports.sqlite`);
    const cachePath =
      options.cachePath === undefined
        ? indexPath === ":memory:"
          ? null
          : `${indexPath}.views`
        : options.cachePath;
    if (cachePath) this.restoreCache(cachePath, path, book);
    this.worker = new Worker(new URL("./view-worker.ts", import.meta.url), {
      workerData: {
        path,
        book,
        indexPath,
        inlineRebuildLimit: options.inlineRebuildLimit,
        pendingReadLimit: options.pendingReadLimit,
      },
    });
    this.worker.on("message", (message: WorkerMessage) => {
      if (message.type === "prune-change-log") {
        this.pruneChangeLog(message.consumedThrough);
        return;
      }
      if (message.type === "caught-up") {
        this.diagnostics.log(
          message.catchUp?.changed ? "info" : "debug",
          "report.index_catch_up",
          { ...message.catchUp },
        );
        return;
      }
      if (message.type === "index-rebuilt") {
        this.indexRebuilding = false;
        this.refreshAfterRebuild();
        return;
      }
      if (message.transitional || message.building) this.indexRebuilding = true;
      const request = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (!request) return;
      if (message.building) {
        request.reject(new ReportBuildingError(message.building.since));
        return;
      }
      if (message.timings) {
        const { queueMs, indexMs, readMs } = message.timings;
        this.diagnostics.log(
          queueMs + indexMs + readMs >= 100 ? "info" : "debug",
          "report.query_timing",
          { ...request.diagnostic, ...message.timings },
        );
      }
      if (message.result !== undefined) request.resolve(message.result);
      else request.reject(workerError(message.error));
    });
    this.worker.on("error", () => this.fail());
    this.worker.on("exit", () => this.fail());
    this.startRefreshTimer();
    this.startCatchUpTimer(
      options.indexCatchUpIntervalMs ?? DEFAULT_INDEX_CATCH_UP_INTERVAL_MS,
    );
  }

  /** 已有缓存先返回旧结果；refresh=false 只观察任务结果，防止轮询持续重算。 */
  read(
    query: ViewQuery,
    basis: UsdBasis,
    sync?: SyncStatus,
    refresh = true,
    // TEMP(quota-drift): 允许摘要读取在账本 revision 推进时等待本次增量刷新完成再返回。
    awaitRefresh = false,
  ): Promise<ReportView> {
    if (this.closed)
      return Promise.reject(reportError("ERR_REPORT_WORKER_UNAVAILABLE"));
    const key = this.cacheKey(query, basis);
    const currentSync = sync ?? this.readSyncStatus();
    const cached = this.cache.get(key);
    if (cached) {
      cached.lastUsed = this.now();
      if (currentSync) cached.sync = currentSync;
      const refreshSync = currentSync ?? cached.sync;
      let refreshTask: Promise<void> | undefined;
      if (
        refresh &&
        !cached.refreshing &&
        !this.closed &&
        (refreshSync || !this.getSyncStatus)
      ) {
        refreshTask = this.refreshEntry(cached, refreshSync, "read");
      }
      // TEMP(quota-drift): 等待刷新写回最新 entry.value；若进入时已有旧刷新在途，结束后再补刷一次以纳入最新写入。
      if (awaitRefresh && refresh) {
        const pending = refreshTask ?? cached.refreshTask;
        if (pending) {
          const waitedExisting = !refreshTask;
          return pending.then(async () => {
            let latest = this.cache.get(key) ?? cached;
            if (
              waitedExisting &&
              !this.closed &&
              (refreshSync || !this.getSyncStatus)
            ) {
              await this.refreshEntry(latest, refreshSync, "read");
              latest = this.cache.get(key) ?? latest;
            }
            return this.publicResult(latest, currentSync);
          });
        }
      }
      return Promise.resolve(this.publicResult(cached, currentSync));
    }

    const running = this.active.get(key);
    if (running) {
      return running.then((result) => {
        const entry = this.saveColdResult(
          key,
          query,
          basis,
          result,
          currentSync,
        );
        return this.publicResult(entry, currentSync);
      });
    }

    if (!currentSync && this.getSyncStatus)
      return Promise.reject(reportError("ERR_REPORT_SYNC_UNAVAILABLE"));
    return this.dispatch(query, basis, currentSync, true).then((result) => {
      const entry = this.saveColdResult(key, query, basis, result, currentSync);
      return this.publicResult(entry, currentSync);
    });
  }

  private cacheKey(query: ViewQuery, basis: UsdBasis): string {
    return JSON.stringify(
      this.accountMappingVersion
        ? [query, basis, this.accountMappingVersion()]
        : [query, basis],
    );
  }

  /** 旧价格版本只作为过渡结果保留，不能把旧金额标为新版本；数据库替换必须失效。 */
  private restoreCache(cachePath: string, sourcePath: string, book: PriceBook) {
    let cache: ViewCache | null = null;
    try {
      const identity = {
        source: sourceFileState(sourcePath).identity,
        book: book.id,
      };
      // 套餐边界参与预估，格式 2 及更早的派生结果不能恢复；原始账本保持完整。
      // 格式 4 不再保存额度重置记录，格式 3 的结果仍可直接使用。旧版本校验要求该字段，
      // 换用新格式号让回滚后的旧版本清空缓存重新计算，而不是停用持久缓存。
      const namespace = JSON.stringify({ format: 4, ...identity });
      cache = new ViewCache(cachePath, namespace, [
        JSON.stringify({ format: 3, ...identity }),
      ]);
      for (const saved of cache.load()) {
        if (saved.key !== this.cacheKey(saved.query, saved.basis)) {
          // 合并版本变化及首次升级的旧键属于正常失效，不能因此停用持久缓存。
          if (this.accountMappingVersion) {
            const oldKey: unknown = JSON.parse(saved.key);
            if (
              Array.isArray(oldKey) &&
              (oldKey.length === 2 ||
                (oldKey.length === 3 && typeof oldKey[2] === "string")) &&
              JSON.stringify(oldKey.slice(0, 2)) ===
                JSON.stringify([saved.query, saved.basis])
            )
              continue;
          }
          throw new Error("Invalid persisted report key");
        }
        this.cache.set(saved.key, {
          ...saved,
          refreshing: false,
          lastError: null,
          persistedDigest: persistedDigest(saved),
        });
      }
      cache.close();
      cache = null;
      if (this.cache.size)
        this.diagnostics.info("report.cache_restored", {
          count: this.cache.size,
        });
      this.startCacheWriter(cachePath, namespace);
    } catch (error) {
      try {
        cache?.close();
      } catch {
        /* 恢复连接关闭失败不能遮蔽原始诊断。 */
      }
      this.cache.clear();
      this.disablePersistentCache(error, "restore");
    }
  }

  private startCacheWriter(cachePath: string, namespace: string) {
    try {
      const writer = new Worker(
        new URL("./view-cache-worker.ts", import.meta.url),
        {
          workerData: { cachePath, namespace },
        },
      );
      this.cacheWriter = writer;
      writer.on("message", (message: CacheWorkerMessage) => {
        this.handleCacheWorkerMessage(message);
      });
      writer.on("error", (error) => {
        const pendingClose = this.cacheWriterClose;
        if (pendingClose) {
          this.cacheWriterClose = null;
          pendingClose.reject(
            error instanceof Error
              ? error
              : new Error("Report cache worker failed"),
          );
          return;
        }
        this.failCacheWriter(error);
      });
      writer.on("exit", (code) => {
        const pendingClose = this.cacheWriterClose;
        if (pendingClose) {
          this.cacheWriterClose = null;
          if (code === 0) pendingClose.resolve();
          else pendingClose.reject(new Error("Report cache worker exited"));
          return;
        }
        if (this.cacheWriterClosing) return;
        this.failCacheWriter(new Error(`Report cache worker exited: ${code}`));
      });
    } catch (error) {
      this.disablePersistentCache(error, "save");
    }
  }

  private handleCacheWorkerMessage(message: CacheWorkerMessage) {
    if (message.type === "closed") {
      this.cacheWriterClose?.resolve();
      this.cacheWriterClose = null;
      return;
    }
    if (message.durationMs !== undefined)
      this.logCacheWriteTiming(message.durationMs);
    if (message.type === "saved") {
      if (message.id !== undefined) {
        const request = this.cacheWriteRequests.get(message.id);
        if (request) {
          this.cacheWriteRequests.delete(message.id);
          request.resolve();
        }
      }
      return;
    }
    if (message.id !== undefined) {
      const request = this.cacheWriteRequests.get(message.id);
      if (request) {
        this.cacheWriteRequests.delete(message.id);
        request.reject(new Error("report-cache-write-failed"));
      }
    }
    this.failCacheWriter(
      message.error ?? new Error("report-cache-write-failed"),
    );
  }

  private logCacheWriteTiming(durationMs: number) {
    if (!Number.isFinite(durationMs)) return;
    this.diagnostics.log(
      durationMs >= 100 ? "info" : "debug",
      "report.cache_write_timing",
      { durationMs },
    );
  }

  /** 内容与已持久化版本相同则不写；worker 仍保持 save → saved 的逐条协议。 */
  private persistCache(entry: CacheEntry) {
    if (this.closed || this.cachePersistenceDisabled || !this.cacheWriter)
      return;
    const digest = persistedDigest(entry);
    if (digest === entry.persistedDigest) return;
    entry.persistedDigest = digest;
    for (const key of this.pendingCacheWrites.keys()) {
      if (!this.cache.has(key)) this.pendingCacheWrites.delete(key);
    }
    this.pendingCacheWrites.set(entry.key, {
      key: entry.key,
      query: entry.query,
      basis: entry.basis,
      value: entry.value,
      lastUsed: entry.lastUsed,
    });
    while (this.pendingCacheWrites.size > CACHE_LIMIT) {
      const victim = [...this.pendingCacheWrites.values()]
        .filter((candidate) => candidate.key !== entry.key)
        .sort((left, right) => left.lastUsed - right.lastUsed)[0];
      if (!victim) break;
      this.pendingCacheWrites.delete(victim.key);
      const dropped = this.cache.get(victim.key);
      if (dropped) dropped.persistedDigest = undefined;
    }
    this.scheduleCacheWrites();
  }

  /** 持久缓存失效不影响内存成功结果或报表线程，不将缓存错误升级为账本不可用。 */
  private disablePersistentCache(error: unknown, phase: "restore" | "save") {
    if (this.cachePersistenceDisabled) return;
    this.cachePersistenceDisabled = true;
    this.diagnostics.warn("report.cache_failed", {
      phase,
      error: summarizeError(error),
    });
    this.pendingCacheWrites.clear();
    const failure =
      error instanceof Error ? error : new Error("report-cache-write-failed");
    for (const request of this.cacheWriteRequests.values())
      request.reject(failure);
    this.cacheWriteRequests.clear();
    this.cacheWriterClose?.reject(failure);
    this.cacheWriterClose = null;
    void this.terminateCacheWriter();
  }

  private failCacheWriter(error: unknown) {
    if (this.cachePersistenceDisabled || this.cacheWriterClosing) return;
    this.disablePersistentCache(error, "save");
  }

  private scheduleCacheWrites() {
    if (
      this.cacheWriteTask ||
      this.cachePersistenceDisabled ||
      !this.cacheWriter
    )
      return;
    let task!: Promise<void>;
    task = this.drainCacheWrites().finally(() => {
      if (this.cacheWriteTask !== task) return;
      this.cacheWriteTask = null;
      if (
        this.pendingCacheWrites.size &&
        !this.cachePersistenceDisabled &&
        !this.closed
      ) {
        this.scheduleCacheWrites();
      }
    });
    this.cacheWriteTask = task;
  }

  private async drainCacheWrites() {
    while (this.pendingCacheWrites.size && !this.cachePersistenceDisabled) {
      const next = this.pendingCacheWrites.entries().next().value as
        [string, CachedReport] | undefined;
      if (!next) return;
      this.pendingCacheWrites.delete(next[0]);
      try {
        await this.sendCacheWrite(next[1]);
      } catch (error) {
        this.disablePersistentCache(error, "save");
      }
    }
  }

  private sendCacheWrite(entry: CachedReport): Promise<void> {
    const writer = this.cacheWriter;
    if (!writer || this.cachePersistenceDisabled) return Promise.resolve();
    const id = ++this.cacheWriteSequence;
    return new Promise<void>((resolve, reject) => {
      this.cacheWriteRequests.set(id, { resolve, reject });
      try {
        writer.postMessage({ type: "save", id, entry });
      } catch (error) {
        this.cacheWriteRequests.delete(id);
        reject(
          error instanceof Error
            ? error
            : new Error("report-cache-write-failed"),
        );
      }
    });
  }

  private async waitForCacheWrites() {
    while (this.cacheWriteTask) {
      const task = this.cacheWriteTask;
      await task;
      if (this.cacheWriteTask === task) return;
    }
  }

  private terminateCacheWriter(): Promise<number> {
    if (this.cacheWriterTermination) return this.cacheWriterTermination;
    const writer = this.cacheWriter;
    if (!writer) return Promise.resolve(0);
    this.cacheWriterClosing = true;
    this.cacheWriterTermination = writer.terminate().catch(() => -1);
    return this.cacheWriterTermination;
  }

  private async closeCacheWriter() {
    const writer = this.cacheWriter;
    if (!writer) return;
    if (this.cachePersistenceDisabled || this.cacheWriterClosing) {
      await this.terminateCacheWriter();
      return;
    }
    this.cacheWriterClosing = true;
    const closed = new Promise<void>((resolve, reject) => {
      this.cacheWriterClose = { resolve, reject };
    });
    try {
      writer.postMessage({ type: "close" });
      await closed;
    } catch (error) {
      this.disablePersistentCache(error, "save");
    } finally {
      await this.terminateCacheWriter();
    }
  }

  /**
   * 清理两个派生索引都已消费的变更记录。维护性操作失败不能影响报表读取，
   * 下一个小时会重新请求；只记录删除条数，不记录序号或事实内容。
   */
  private pruneChangeLog(consumedThrough: number | undefined) {
    const prune = this.pruneUsageChangeLogCallback;
    if (!prune || consumedThrough === undefined || this.closed) return;
    void Promise.resolve()
      .then(() => prune(consumedThrough))
      .then((removed) => {
        if (removed > 0)
          this.diagnostics.info("report.change_log_pruned", { removed });
      })
      .catch((error: unknown) => {
        this.diagnostics.warn("report.change_log_prune_failed", {
          error: summarizeError(error),
        });
      });
  }

  private readSyncStatus(): SyncStatus | undefined {
    try {
      return this.getSyncStatus?.();
    } catch {
      return undefined;
    }
  }

  private dispatch(
    query: ViewQuery,
    basis: UsdBasis,
    sync: SyncStatus | undefined,
    refresh: boolean,
  ): Promise<LedgerView> {
    const key = this.cacheKey(query, basis);
    const running = this.active.get(key);
    if (running) return running;
    if (this.closed || this.failed)
      return Promise.reject(reportError("ERR_REPORT_WORKER_UNAVAILABLE"));
    if (this.pending.size >= CACHE_LIMIT)
      return Promise.reject(reportError("ERR_REPORT_QUEUE_FULL"));

    const id = ++this.sequence;
    let task!: Promise<LedgerView>;
    const request = new Promise<LedgerView>((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject,
        diagnostic: {
          queryId: this.cacheId(key),
          sort: query.sort,
          desc: query.desc,
          page: query.page,
          pageSize: query.pageSize,
          dimension: query.dimension,
          granularity: query.granularity,
          hasSearch: !!query.filter.search.trim(),
          hasModel: query.filter.model !== "all",
          hasAccount: query.filter.account !== "all",
          customRange: !!query.filter.dateRange,
          refresh,
        },
      });
      try {
        this.worker.postMessage({
          id,
          query,
          basis,
          sync,
          refresh,
          queuedAt: performance.timeOrigin + performance.now(),
        });
      } catch (error) {
        this.pending.delete(id);
        reject(
          error instanceof Error
            ? error
            : reportError("ERR_REPORT_READ_FAILED"),
        );
      }
    });
    task = request.finally(() => {
      if (this.active.get(key) === task) this.active.delete(key);
    });
    this.active.set(key, task);
    return task;
  }

  private saveColdResult(
    key: string,
    query: ViewQuery,
    basis: UsdBasis,
    value: LedgerView,
    sync?: SyncStatus,
  ): CacheEntry {
    const existing = this.cache.get(key);
    if (existing) {
      existing.value = value;
      existing.lastUsed = this.now();
      existing.refreshing = false;
      existing.lastError = null;
      if (sync) existing.sync = sync;
      this.persistCache(existing);
      return existing;
    }
    const entry: CacheEntry = {
      key,
      query,
      basis,
      value,
      lastUsed: this.now(),
      refreshing: false,
      lastError: null,
      sync,
    };
    this.cache.set(key, entry);
    this.evictCache(key);
    this.persistCache(entry);
    return entry;
  }

  private evictCache(protectedKey: string) {
    while (this.cache.size > CACHE_LIMIT) {
      const victim = [...this.cache.values()]
        .filter((entry) => entry.key !== protectedKey)
        .sort((left, right) => left.lastUsed - right.lastUsed)[0];
      if (!victim) return;
      this.cache.delete(victim.key);
    }
  }

  private publicResult(entry: CacheEntry, sync?: SyncStatus): ReportView {
    const currentSync = sync ?? entry.sync;
    const result = expireCachedQuotas(entry.value, this.now());
    return {
      ...result,
      ...(currentSync ? { sync: currentSync } : {}),
      reportStatus: {
        refreshing: entry.refreshing || this.indexRebuilding,
        rebuilding: this.indexRebuilding,
        lastError: entry.lastError,
      },
    };
  }

  private refreshEntry(
    entry: CacheEntry,
    sync: SyncStatus | undefined,
    trigger: "read" | "timer",
  ): Promise<void> {
    if (
      this.closed ||
      entry.refreshing ||
      this.cache.get(entry.key) !== entry
    ) {
      return Promise.resolve();
    }
    entry.refreshing = true;
    const task = this.dispatch(entry.query, entry.basis, sync, true)
      .then((result) => {
        if (this.closed || this.cache.get(entry.key) !== entry) return;
        entry.value = result;
        if (sync) entry.sync = sync;
        entry.lastError = null;
        this.persistCache(entry);
      })
      .catch((error: unknown) => {
        if (this.closed || this.cache.get(entry.key) !== entry) return;
        // 重建完成后会再刷新一轮，期间保留已有结果，不算作刷新失败。
        if (error instanceof ReportBuildingError) return;
        entry.lastError = summarizeError(error);
        this.diagnostics.warn("report.refresh_failed", {
          cacheKey: this.cacheId(entry.key),
          trigger,
          error: entry.lastError,
        });
      })
      .finally(() => {
        if (this.cache.get(entry.key) === entry) {
          entry.refreshing = false;
          if (entry.refreshTask === task) entry.refreshTask = undefined;
        }
      });
    entry.refreshTask = task;
    return task;
  }

  private cacheId(key: string): string {
    return createHash("sha256").update(key).digest("hex").slice(0, 16);
  }

  private startRefreshTimer() {
    if (!(this.refreshIntervalMs > 0)) return;
    this.refreshTimer = setInterval(() => {
      void this.refreshCachedEntries();
    }, this.refreshIntervalMs);
    const unref = (this.refreshTimer as unknown as { unref?: () => void })
      .unref;
    unref?.call(this.refreshTimer);
  }

  private startCatchUpTimer(intervalMs: number) {
    if (!(intervalMs > 0)) return;
    this.catchUpTimer = setInterval(() => {
      if (this.closed || this.failed) return;
      this.worker.postMessage({ type: "catch-up" });
    }, intervalMs);
    const unref = (this.catchUpTimer as unknown as { unref?: () => void })
      .unref;
    unref?.call(this.catchUpTimer);
  }

  /** 等进行中的定时刷新结束后再完整刷新一轮，确保每个过渡结果都换成新索引的结果。 */
  private refreshAfterRebuild() {
    void (this.scheduledRefresh ?? Promise.resolve()).then(() =>
      this.refreshCachedEntries(),
    );
  }

  private refreshCachedEntries(): Promise<void> {
    if (this.closed || this.scheduledRefresh) {
      return this.scheduledRefresh ?? Promise.resolve();
    }
    let task!: Promise<void>;
    task = (async () => {
      const entries = [...this.cache.values()].sort(
        (left, right) => right.lastUsed - left.lastUsed,
      );
      for (const entry of entries) {
        if (this.closed) break;
        if (this.cache.get(entry.key) !== entry || entry.refreshing) continue;
        const sync = this.readSyncStatus() ?? entry.sync;
        if (!sync && this.getSyncStatus) continue;
        await this.refreshEntry(entry, sync, "timer");
      }
    })().finally(() => {
      if (this.scheduledRefresh === task) this.scheduledRefresh = null;
    });
    this.scheduledRefresh = task;
    return task;
  }

  private fail() {
    this.failed = true;
    const error = reportError("ERR_REPORT_WORKER_UNAVAILABLE");
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }

  async close() {
    if (this.closeTask) return this.closeTask;
    this.closed = true;
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.catchUpTimer) {
      clearInterval(this.catchUpTimer);
      this.catchUpTimer = null;
    }
    const scheduled = this.scheduledRefresh;
    this.fail();
    this.closeTask = (async () => {
      await this.worker.terminate();
      await scheduled;
      await this.waitForCacheWrites();
      await this.closeCacheWriter();
    })();
    return this.closeTask;
  }
}
