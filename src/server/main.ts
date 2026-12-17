import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createSub2ApiConnector } from "../connectors/sub2api";
import { LedgerStore } from "../storage/ledger";
import { shanghaiDate, type DateRange } from "../shared/date-range";
import { createDemoLedger } from "../web/demo/ledger";
import { createApp } from "./app";
import { readConfig } from "./config";
import { loadPriceBook } from "./price-book";
import { liveSnapshot } from "./snapshot";
import { SyncRunner } from "./sync";
import { createDiagnosticsLogger } from "./diagnostics";
import { GoQuotaRefresher } from "./opencode-go";
import { CommandCodeQuotaRefresher } from "./commandcode";
import { ref } from "../domain/account-merge";
import { ViewService } from "./view-service";
import type { ViewQuery } from "../shared/ledger-view";
import { buildQuotaSummary, buildTodaySummary } from "../shared/quota-summary";

const logger = createDiagnosticsLogger();
/**
 * 每次刷新都要重算一份报表并临时补上未提交的新推送，采集器每分钟读取一次；
 * 常规读取最多每 5 分钟刷新一次，手动活跃刷新（?refresh=1）受短冷却保护。
 */
const QUOTA_SUMMARY_REFRESH_MS = 5 * 60_000;
const QUOTA_SUMMARY_ACTIVE_COOLDOWN_MS = 15_000;

/** 按上海自然日查询当日报表，同时产出账户额度窗口与今日累计估值。 */
function quotaSummaryQuery(date: string): ViewQuery {
  return {
    filter: {
      days: 1,
      dateRange: { from: date, to: date },
      model: "all",
      account: "all",
      search: "",
    },
    unit: "usd",
    granularity: "hour",
    dimension: "account",
    page: 0,
    pageSize: 1,
    sort: "occurredAt",
    desc: true,
  };
}
let stage = "configuration";

/** 单进程拥有账本与采集任务；退出时先停止采集，再关闭数据库。 */
async function main() {
  const config = readConfig(process.env);
  const demo = config.METERLEAF_DEMO === "true";
  stage = "price-book";
  const book = await loadPriceBook(
    config.METERLEAF_PRICE_BOOK,
    config.METERLEAF_MODEL_ALIASES,
  );
  let store: LedgerStore | null = null;
  let sync: SyncRunner | null = null;
  if (!demo) {
    stage = "storage";
    await mkdir(config.METERLEAF_DATA_DIR, { recursive: true });
    store = new LedgerStore(
      resolve(config.METERLEAF_DATA_DIR, "meterleaf.sqlite"),
      book,
      {
        // 请求归属记录只需保留一个短窗口；只记删除条数，不记请求或账户内容。
        onRequestAccountsExpired: (removed) =>
          logger.info("otel.request_accounts_expired", { removed }),
        // 服务端读取 Command Code 额度时，它是该账户唯一的额度写入方。
        serverManagedQuotaAccounts: new Set(
          config.commandCode
            ? [
                ref(
                  config.commandCode.account.sourceId,
                  config.commandCode.account.accountExternalId,
                ),
              ]
            : [],
        ),
        onCommandCodeWarning: (event, details) => logger.warn(event, details),
      },
    );
  }
  // 只接收本机采集器推送时没有拉取任务，页面仍通过账本状态观察更新。
  if (store && config.SUB2API_DATABASE_URL) {
    stage = "connector";
    const connector = createSub2ApiConnector({
      sourceId: config.METERLEAF_SOURCE_ID,
      connectionString: config.SUB2API_DATABASE_URL,
      onBackgroundError: (error) =>
        logger.warn("source.connection_failed", {
          sourceId: config.METERLEAF_SOURCE_ID,
          error,
        }),
    });
    sync = new SyncRunner(
      connector,
      store,
      {
        intervalMs: config.METERLEAF_SYNC_VISIBLE_INTERVAL_MS,
        hiddenIntervalMs: config.METERLEAF_SYNC_HIDDEN_INTERVAL_MS,
        quotaIntervalMs: Math.min(
          config.METERLEAF_SYNC_VISIBLE_INTERVAL_MS,
          config.METERLEAF_SYNC_HIDDEN_INTERVAL_MS,
        ),
      },
      logger,
    );
  }
  const goQuotas =
    store && config.openCodeGo
      ? new GoQuotaRefresher({
          key: config.openCodeGo.key,
          account: config.openCodeGo.account,
          save: (quotas, collectedAt) => store!.saveQuotas(quotas, collectedAt),
          diagnostics: logger,
        })
      : null;
  const commandCodeQuotas =
    store && config.commandCode
      ? new CommandCodeQuotaRefresher({
          key: config.commandCode.key,
          account: config.commandCode.account,
          save: (update, collectedAt) =>
            store!.saveProviderQuotaUpdate(update, collectedAt),
          diagnostics: logger,
        })
      : null;
  // 多个服务端额度来源共用页面在线信号，各自按自己的间隔读取。
  const providerQuotaRefreshers = [goQuotas, commandCodeQuotas].filter(
    (refresher) => refresher !== null,
  );
  stage = "http-server";
  const reports = store
    ? new ViewService(
        resolve(config.METERLEAF_DATA_DIR, "meterleaf.sqlite"),
        book,
        {
          refreshIntervalMs: config.METERLEAF_REPORT_REFRESH_INTERVAL_MS,
          diagnostics: logger,
          getSyncStatus: sync ? sync.status.bind(sync) : undefined,
          accountMappingVersion: () =>
            `${store!.accountMergeVersion()}:${store!.accountDisplayVersion()}`,
          // 游标由报表线程的两个索引共同给出，清理在这里的可写连接上执行。
          pruneUsageChangeLog: (consumedThrough) =>
            store!.pruneUsageChangeLog(consumedThrough),
        },
      )
    : null;
  let quotaSummaryRefreshedAt = 0;
  let quotaSummaryDate = "";
  // TEMP(quota-drift): 追踪账本 revision，仅在有新写入或账户展示变更时等待刷新，空闲时保持零开销缓存。
  let quotaSummaryRevision = -1;
  const invalidateQuotaSummary = () => {
    quotaSummaryRefreshedAt = 0;
    quotaSummaryRevision = -1;
  };
  const app = createApp({
    githubAuth: config.githubAuth,
    accountMerge: store
      ? {
          read: () => store.accountMergeState(),
          write: (id, targetId) => {
            const result = store.setAccountMerge(id, targetId);
            invalidateQuotaSummary();
            return result;
          },
        }
      : undefined,
    accountArchive: store
      ? {
          read: () => store.archivedAccounts(),
          write: (id, archived) => {
            const result = store.setAccountArchived(id, archived);
            invalidateQuotaSummary();
            return result;
          },
          hidden: () => store.hiddenAccounts(),
          hide: (id) => {
            const result = store.hideAccount(id);
            invalidateQuotaSummary();
            return result;
          },
          aliases: () => store.accountAliases(),
          setAlias: (id, alias) => {
            const result = store.setAccountAlias(id, alias);
            invalidateQuotaSummary();
            return result;
          },
          plans: () => store.accountPlans(),
          setPlan: (id, plan) => {
            const result = store.setAccountPlan(id, plan);
            invalidateQuotaSummary();
            return result;
          },
          shared: () => store.sharedAccounts(),
          setShared: (id, shared) => {
            const result = store.setAccountShared(id, shared);
            invalidateQuotaSummary();
            return result;
          },
          order: () => store.accountOrder(),
          setOrder: (order) => {
            const result = store.setAccountOrder(order);
            invalidateQuotaSummary();
            return result;
          },
          grouping: () => store.accountGroupingPreference(),
          setGrouping: (grouping) => {
            const result = store.setAccountGrouping(grouping);
            invalidateQuotaSummary();
            return result;
          },
        }
      : undefined,
    view: reports
      ? (query, refresh = true) => reports.read(query, undefined, refresh)
      : undefined,
    sync: sync ?? undefined,
    providerQuotas: providerQuotaRefreshers.length
      ? {
          updatePresence: (id, visible) => {
            for (const refresher of providerQuotaRefreshers)
              refresher.updatePresence(id, visible);
          },
        }
      : undefined,
    ledgerStatus: store
      ? () => {
          const times = [store.lastIngestAt(), sync?.status().lastSuccess]
            .filter((value): value is string =>
              Boolean(value && Number.isFinite(Date.parse(value))),
            )
            .sort((a, b) => Date.parse(b) - Date.parse(a));
          return { revision: store.revision(), updatedAt: times[0] ?? null };
        }
      : undefined,
    ingest: store
      ? {
          keys: config.ingestKeys,
          save: (sourceId, batch) =>
            store.saveIngestBatch(sourceId, batch, new Date().toISOString()),
          saveOtel: (sourceId, records, receivedAt) =>
            store.saveRequestAccounts(sourceId, records, receivedAt),
        }
      : undefined,
    quotaSummary: reports
      ? async (options) => {
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const todayDate = shanghaiDate(nowIso);
          if (options?.activeRefresh) {
            for (const refresher of providerQuotaRefreshers) {
              refresher.updatePresence("collector-quota-summary", true);
            }
          }
          // TEMP(quota-drift): 账本有新推送、跨自然日或手动刷新越过冷却时等待增量刷新，消除漂移盲窗。
          const currentRevision = store!.revision();
          const revisionChanged = currentRevision !== quotaSummaryRevision;
          const dateChanged = todayDate !== quotaSummaryDate;
          const activeDue =
            Boolean(options?.activeRefresh) &&
            nowMs - quotaSummaryRefreshedAt >= QUOTA_SUMMARY_ACTIVE_COOLDOWN_MS;
          const refresh =
            revisionChanged ||
            dateChanged ||
            activeDue ||
            nowMs - quotaSummaryRefreshedAt >= QUOTA_SUMMARY_REFRESH_MS;
          const awaitRefresh = revisionChanged || dateChanged || activeDue;
          const view = await reports.read(
            quotaSummaryQuery(todayDate),
            undefined,
            refresh,
            awaitRefresh,
          );
          if (
            refresh &&
            !view.reportStatus?.lastError &&
            !view.reportStatus?.rebuilding
          ) {
            quotaSummaryRefreshedAt = Date.now();
            quotaSummaryRevision = currentRevision;
            quotaSummaryDate = todayDate;
          }
          const attributionIssues = options?.sourceId
            ? store!.sourceAttributionIssues(options.sourceId, nowIso)
            : undefined;
          return buildQuotaSummary(
            new Date().toISOString(),
            view.accounts,
            {
              archived: store!.archivedAccounts(),
              hidden: store!.hiddenAccounts(),
              aliases: store!.accountAliases(),
            },
            store!.accountMembers(),
            {
              reportAsOf: view.asOf,
              reportStatus: view.reportStatus,
              today: buildTodaySummary(todayDate, view.view),
              accountToday: view.view.accountUsage,
              order: store!.accountOrder(),
              grouping: store!.accountGrouping(),
              attributionIssues,
            },
          );
        }
      : undefined,
    diagnostics: logger,
    webRoot: resolve("dist/web"),
    snapshot: (days, dateRange?: DateRange) =>
      demo
        ? createDemoLedger()
        : liveSnapshot(store!, sync, days, new Date().toISOString(), dateRange),
  });
  app.addHook("onClose", async () => {
    await reports?.close();
    await sync?.stop();
    store?.close();
    logger.info("server.stopped");
  });
  try {
    await app.listen({
      host: config.METERLEAF_HOST,
      port: config.METERLEAF_PORT,
    });
    if (config.METERLEAF_USD_BASIS) {
      logger.warn("config.deprecated_env", {
        key: "METERLEAF_USD_BASIS",
        message: "Valuations now use a single standard API USD basis",
      });
    }
    logger.info("server.started", {
      mode: demo ? "demo" : "live",
      port: config.METERLEAF_PORT,
      priceVersion: `${book.id}@${book.version}`,
    });
    sync?.start();
    // 价格表切换后旧版本估值不再被读取，启动后空闲时清理一次；每批让出事件循环，
    // 不阻塞首个请求。价格表本身和当前版本估值都保留。
    setImmediate(() => {
      void store
        ?.pruneStaleValuations()
        .then((removed) => {
          if (removed > 0)
            logger.info("ledger.stale_valuations_pruned", { removed });
        })
        .catch((error: unknown) => {
          logger.warn("ledger.stale_valuations_prune_failed", { error });
        });
    });
  } catch (error) {
    await app.close();
    throw error;
  }
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("server.stopping");
    await app.close();
  };
  const onSignal = () =>
    void shutdown().catch((error) => {
      logger.error("server.shutdown_failed", { error });
      process.exitCode = 1;
    });
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
}

void main().catch((error) => {
  logger.error("server.startup_failed", { stage, error });
  process.exitCode = 1;
});
