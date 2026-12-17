import { Database } from "bun:sqlite";
import {
  DATABASE_BASELINE_REVISION,
  DATABASE_OTEL_ATTRIBUTION_REVISION,
  DATABASE_REQUEST_ACCOUNTS_REVISION,
  DATABASE_SCHEMA_REVISION,
  assertReadableSchema,
  migrateSchema,
} from "./schema";
import { subjectKeyFrom } from "../shared/account-subject";
import {
  MAX_STANDARD_ISO_MS,
  MIN_STANDARD_ISO_MS,
  standardIso,
  type OtelRequestAccount,
} from "../shared/otel";
import Decimal from "decimal.js";
import { createHash } from "node:crypto";
import type {
  QuotaFact,
  SourceAccount,
  UsageFact,
  UsagePage,
} from "../domain/connector";
import {
  isOpenAiSubscriptionAccount,
  priceBookKey,
  valueUsage,
  type PriceBook,
  type Valuation,
  type ValuationContext,
} from "../domain/pricing";
import { withSub2ApiImageUsage } from "../connectors/sub2api-usage";
import {
  createAccountResolver,
  ref,
  type AccountMergeState,
} from "../domain/account-merge";
import {
  planRelation,
  quotaPlanHistoryKey,
  type QuotaPlanObservation,
} from "../domain/quota-plan";
import { quotaHistoryStart } from "../domain/quota";
import { isManualPlanPlatform } from "../shared/account-plan";
import type {
  AttributionIssueEntry,
  AttributionIssues,
} from "../shared/quota-summary";
import { isValidSha256SubjectKey } from "../shared/commandcode";
import type { IngestManagedScope } from "../shared/ingest";

/** toISOString 的固定宽度格式，同格式的时间按文本比较即按时间先后。 */
const isoTimestampGlob =
  "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z";

/**
 * 请求归属记录的保留期。Claude Code 默认保留 30 天会话记录，采集器离线补推也不会
 * 晚于这个窗口；归属结论已写进用量事实，过期记录只影响尚未到达的历史重放。
 */
export const REQUEST_ACCOUNT_RETENTION_DAYS = 30;
const REQUEST_ACCOUNT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
/** 超过这个行数才分批删除，避免一次长事务阻塞写入。 */
const REQUEST_ACCOUNT_BULK_THRESHOLD = 10_000;
const REQUEST_ACCOUNT_DELETE_BATCH = 5_000;

/**
 * 同会话前后夹逼推断的单侧时间窗口。缺少精确 OTEL 的用量（例如用户中断流式响应，
 * Claude Code 不发请求事件）只有在同一会话前后各有一条同账户的 OTEL 请求、且两侧
 * 间隔都不超过这个窗口时才归到该账户；更长的间隔可能跨越 `--resume` 换号。
 */
export const SESSION_BRACKET_WINDOW_MS = 30 * 60 * 1000;
/** 采集器上报的未归属占位账户；与采集器的 UNATTRIBUTED_ACCOUNT_ID 一致。 */
const UNATTRIBUTED_ACCOUNT = "unattributed";
/** 用量时间可能带时区偏移，按文本预筛范围时两侧各放宽一天再按毫秒精确比较。 */
const OFFSET_TEXT_MARGIN_MS = 24 * 60 * 60 * 1000;

/** 四位年份 UTC 的首尾文本，与 MIN/MAX_STANDARD_ISO_MS 对应。 */
const MIN_STANDARD_ISO_TEXT = "0000-01-01T00:00:00.000Z";
const MAX_STANDARD_ISO_TEXT = "9999-12-31T23:59:59.999Z";

type FactAttribution = "otel" | "session";

interface BracketAccount {
  accountUuid: string;
  organizationUuid: string | null;
}

interface StoredFactRow {
  account_id: string;
  payload: string;
}

/** 按键名排序的 JSON，用于判断两份载荷内容是否相同而不受键序影响。 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== "object" || Array.isArray(item))
      return item;
    const sorted: Record<string, unknown> = {};
    for (const name of Object.keys(item).sort())
      sorted[name] = (item as Record<string, unknown>)[name];
    return sorted;
  });
}

/**
 * 维护窗口内让估值触发器跳过变更日志的标记。维护代码在同一个事务里插入、删除，
 * 其他连接只能看到事务提交后的状态，永远不会观察到这个键。触发器定义中的键名
 * 必须与这里保持一致。
 */
export const CHANGE_LOG_SUPPRESSION_KEY = "maintenance:suppressChangeLog";
const OPENAI_SUBSCRIPTION_VALUATION_CONTEXT: ValuationContext = {
  account: { platform: "openai", kind: "subscription" },
};
/** 每批删除的估值行数；事务保持短小，避免长时间占住写锁。 */
const VALUATION_DELETE_BATCH = 5_000;
/** 每批删除的变更日志行数。 */
const CHANGE_LOG_DELETE_BATCH = 5_000;

export interface LedgerStoreOptions {
  readonly?: boolean;
  /** 清理过期请求归属记录后的回调，只传删除条数。 */
  onRequestAccountsExpired?: (removed: number) => void;
  /**
   * 由服务端额度轮询独占写入额度的账户，元素为 ref(sourceId, externalId)。采集器推送到这些账户的
   * 额度被跳过，账户资料只接受 commandcode 平台，套餐与主体摘要以服务端观测为准。
   */
  serverManagedQuotaAccounts?: ReadonlySet<string>;
  /** Command Code 平台或主体冲突时的回调，只传固定事件名与账户位置，不含上游内容。 */
  onCommandCodeWarning?: (
    event: CommandCodeWarning,
    details: { sourceId: string; accountExternalId: string },
  ) => void;
}

export type CommandCodeWarning =
  | "command_code.account_platform_conflict"
  | "command_code.identity_mismatch"
  | "command_code.request_account_skipped";

export const COMMAND_CODE_PLATFORM = "commandcode";

/**
 * Command Code 账户已绑定的主体摘要，存于 sync_state，不改表结构。键含来源与账户，
 * 两者都可能带冒号以外的任意字符，用 JSON 数组避免拼接歧义。
 */
export function commandCodeIdentityStateKey(
  sourceId: string,
  accountExternalId: string,
) {
  return `commandcode:identityDigest:${JSON.stringify([sourceId, accountExternalId])}`;
}

/** 一个来源账户窗口的最新读数；同一采样时刻可能有多条。 */
interface ReportQuotaWindow {
  sourceId: string;
  accountId: string;
  window: string;
  /** 全部采样时间均为标准 UTC 格式时才能按文本截取。 */
  comparable: boolean;
  latest: QuotaFact[];
}

/**
 * 某一时刻读取的报表额度候选。行按 quotas() 的顺序排列，覆盖该时刻截取点之后的全部快照；
 * 只能用于同一账本版本、不早于 now 的时刻。
 */
export interface ReportQuotaCandidates {
  readonly now: string;
  readonly windows: ReadonlyMap<string, ReportQuotaWindow>;
  readonly rows: readonly {
    window: ReportQuotaWindow;
    sampledAt: string | null;
    quota: StoredQuota;
  }[];
}

/** 每个窗口按最新读数求截取点；无法比较或缺少读数时为空串，即保留全部历史。 */
function reportQuotaBounds(
  windows: ReadonlyMap<string, ReportQuotaWindow>,
  now: string,
): Map<ReportQuotaWindow, string> {
  const bounds = new Map<ReportQuotaWindow, string>();
  for (const window of windows.values()) {
    let since: string | null = null;
    if (!window.comparable || !window.latest.length) since = "";
    // 同一采样时刻可能有多条读数，取最早的截取点。
    for (const fact of since === null ? window.latest : []) {
      const start = quotaHistoryStart(fact, now);
      const bound = Number.isFinite(start) ? new Date(start).toISOString() : "";
      if (since === null || bound < since) since = bound;
    }
    bounds.set(window, since ?? "");
  }
  return bounds;
}

/**
 * 按 now 截取候选，结果与在同一账本上直接调用 reportQuotas(now) 相同。截取点随时间单调后移，
 * 所以较早读取的候选是较晚结果的超集；now 早于候选时刻时返回 null，调用方需重新读取。
 */
export function selectReportQuotas(
  candidates: ReportQuotaCandidates,
  now: string,
): StoredQuota[] | null {
  if (!(Date.parse(now) >= Date.parse(candidates.now))) return null;
  return filterReportQuotas(candidates, now);
}

function filterReportQuotas(candidates: ReportQuotaCandidates, now: string) {
  const bounds = reportQuotaBounds(candidates.windows, now);
  return candidates.rows
    .filter(
      (row) =>
        row.sampledAt === null || row.sampledAt >= bounds.get(row.window)!,
    )
    .map((row) => row.quota);
}

export interface StoredUsage {
  fact: UsageFact;
  valuation: Valuation;
}

/** 派生索引消费事实最终状态；删除事件保留身份，不能由空查询结果推断整库删除。 */
export interface StoredUsageChanges {
  tracked: boolean;
  lastSequence: number;
  changes: {
    sourceId: string;
    externalId: string;
    usage: StoredUsage | null;
  }[];
}
/** 必须在同一个来源只读事务内创建并耗尽流，使记录与检查点属于同一快照。 */
export interface StoredUsageChangeStream extends Omit<
  StoredUsageChanges,
  "changes"
> {
  changes: Iterable<StoredUsageChanges["changes"][number]>;
}
export interface StoredQuota {
  fact: QuotaFact;
  collectedAt: string;
  planHistory?: readonly QuotaPlanObservation[];
}

/** 报表索引使用的稳定 primitive；金额继续以十进制字符串跨线程传递。 */
export interface ReportUsageMetric {
  sourceId: string;
  externalId: string;
  occurredAt: string;
  input: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  usd: string | null;
}

export interface ReportUsageChange {
  sequence: number;
  sourceId: string;
  externalId: string;
  metric: ReportUsageMetric | null;
}

export interface ReportUsageChanges {
  tracked: boolean;
  lastSequence: number;
  changes: ReportUsageChange[];
}
/** 累计索引逐行消费计量修订，避免为历史回扫保留全部事实对象。 */
export interface ReportUsageChangeStream extends Omit<
  ReportUsageChanges,
  "changes"
> {
  changes: Iterable<ReportUsageChange>;
}

interface ReportMetricRow {
  source_id: string;
  external_id: string;
  occurred_at: string;
  payload: string | null;
  input: number | string | null;
  cache_read: number | string | null;
  cache_write: number | string | null;
  output: number | string | null;
  usd: string | number | null;
  has_fact: number;
  has_valuation: number;
}

interface ReportChangeRow extends ReportMetricRow {
  change_id: number;
}

function reportToken(value: number | string | null) {
  if (value === null) return null;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function reportAmount(value: string | number | null) {
  if (value === null) return null;
  const text = String(value);
  if (!/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) return null;
  try {
    const amount = new Decimal(text);
    return amount.isFinite() ? amount.toString() : null;
  } catch {
    return null;
  }
}

/** 单一 SQLite 所有者保证批次事实、独立费用与游标同时可见。金额始终保存为十进制字符串。 */
/** 只有两个已知且确实不同的套餐才构成变化；未知、改名与细化都不是。 */
function isPlanChange(previous: string | null, next: string | null) {
  return planRelation(previous, next) === "change";
}

export class LedgerStore {
  readonly db: Database;
  private reportChangeLogAvailable: boolean | undefined;
  /** 进程内节流；重启后第一次写入会重新检查一次过期记录。 */
  private lastRequestAccountCleanupMs = 0;
  private readonly onRequestAccountsExpired?: (removed: number) => void;
  private readonly serverManagedQuotaAccounts: ReadonlySet<string>;
  private readonly onCommandCodeWarning?: LedgerStoreOptions["onCommandCodeWarning"];
  constructor(
    path: string,
    readonly book: PriceBook,
    options: LedgerStoreOptions = {},
  ) {
    this.onRequestAccountsExpired = options.onRequestAccountsExpired;
    this.serverManagedQuotaAccounts =
      options.serverManagedQuotaAccounts ?? new Set();
    this.onCommandCodeWarning = options.onCommandCodeWarning;
    if (options.readonly) {
      this.db = new Database(path, { readonly: true, strict: true });
      assertReadableSchema(this.db, "ledger");
      this.db.exec("PRAGMA busy_timeout=5000;");
      return;
    }
    this.db = new Database(path, { create: true, strict: true });
    assertReadableSchema(this.db, "ledger");
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    );
    migrateSchema(this.db, "ledger", [
      {
        revision: DATABASE_BASELINE_REVISION,
        downRevision: null,
        apply: (db) =>
          db.exec(`
      CREATE TABLE IF NOT EXISTS price_books (version TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_facts (
        source_id TEXT NOT NULL, external_id TEXT NOT NULL, account_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL, payload TEXT NOT NULL, first_seen TEXT NOT NULL,
        PRIMARY KEY (source_id, external_id));
      CREATE INDEX IF NOT EXISTS usage_time ON usage_facts(occurred_at, source_id, external_id);
      CREATE INDEX IF NOT EXISTS usage_account ON usage_facts(source_id, account_id, occurred_at);
      CREATE TABLE IF NOT EXISTS valuations (
        source_id TEXT NOT NULL, external_id TEXT NOT NULL, version TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (source_id, external_id, version),
        FOREIGN KEY (source_id, external_id) REFERENCES usage_facts(source_id, external_id));
      CREATE TABLE IF NOT EXISTS accounts (source_id TEXT NOT NULL, external_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(source_id, external_id));
      CREATE TABLE IF NOT EXISTS quota_snapshots (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, account_id TEXT NOT NULL, window TEXT NOT NULL, sampled_at TEXT, payload TEXT NOT NULL, collected_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS quota_account ON quota_snapshots(source_id, account_id, window, sampled_at);
      CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_change_log (
        change_id INTEGER PRIMARY KEY AUTOINCREMENT,
        revision INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        external_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS usage_change_revision ON usage_change_log(change_id, revision);
      CREATE TRIGGER IF NOT EXISTS usage_facts_report_insert
      AFTER INSERT ON usage_facts
      BEGIN
        INSERT INTO usage_change_log (revision, source_id, external_id)
        VALUES (
          COALESCE(
            (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key='ledger:dataRevision'),
            0
          ),
          NEW.source_id,
          NEW.external_id
        );
      END;
      CREATE TRIGGER IF NOT EXISTS usage_facts_report_update
      AFTER UPDATE OF account_id, occurred_at, payload ON usage_facts
      BEGIN
        INSERT INTO usage_change_log (revision, source_id, external_id)
        VALUES (
          COALESCE(
            (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key='ledger:dataRevision'),
            0
          ),
          NEW.source_id,
          NEW.external_id
        );
      END;
      CREATE TRIGGER IF NOT EXISTS usage_facts_report_delete
      AFTER DELETE ON usage_facts
      BEGIN
        INSERT INTO usage_change_log (revision, source_id, external_id)
        VALUES (
          COALESCE(
            (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key='ledger:dataRevision'),
            0
          ),
          OLD.source_id,
          OLD.external_id
        );
      END;
      CREATE TRIGGER IF NOT EXISTS valuations_report_insert
      AFTER INSERT ON valuations
      BEGIN
        INSERT INTO usage_change_log (revision, source_id, external_id)
        VALUES (
          COALESCE(
            (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key='ledger:dataRevision'),
            0
          ),
          NEW.source_id,
          NEW.external_id
        );
      END;
      CREATE TRIGGER IF NOT EXISTS valuations_report_update
      AFTER UPDATE ON valuations
      BEGIN
        INSERT INTO usage_change_log (revision, source_id, external_id)
        VALUES (
          COALESCE(
            (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key='ledger:dataRevision'),
            0
          ),
          NEW.source_id,
          NEW.external_id
        );
      END;
      CREATE TRIGGER IF NOT EXISTS valuations_report_delete
      AFTER DELETE ON valuations
      BEGIN
        INSERT INTO usage_change_log (revision, source_id, external_id)
        VALUES (
          COALESCE(
            (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key='ledger:dataRevision'),
            0
          ),
          OLD.source_id,
          OLD.external_id
        );
      END;
    `),
      },
      {
        revision: DATABASE_REQUEST_ACCOUNTS_REVISION,
        downRevision: DATABASE_BASELINE_REVISION,
        apply: (db) =>
          db.exec(`
      CREATE TABLE IF NOT EXISTS request_accounts (
        source_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        account_uuid TEXT,
        organization_uuid TEXT,
        session_id TEXT,
        model TEXT,
        occurred_at TEXT,
        received_at TEXT NOT NULL,
        PRIMARY KEY (source_id, request_id)
      );
    `),
      },
      {
        revision: DATABASE_OTEL_ATTRIBUTION_REVISION,
        downRevision: DATABASE_REQUEST_ACCOUNTS_REVISION,
        // 归属结论改由用量事实自身保存，请求归属表只需保留一个短窗口。
        apply: (db) =>
          db.exec(`
      CREATE INDEX IF NOT EXISTS request_accounts_received_at
        ON request_accounts(received_at);
      UPDATE usage_facts
         SET payload = json_set(payload, '$.metadata.attribution', 'otel')
       WHERE instr(external_id, ':') > 0
         AND external_id NOT LIKE 'nr:%'
         AND EXISTS (
           SELECT 1 FROM request_accounts ra
            WHERE ra.source_id = usage_facts.source_id
              AND ra.request_id = substr(
                usage_facts.external_id,
                1,
                instr(usage_facts.external_id, ':') - 1
              )
              AND ra.account_uuid = usage_facts.account_id
         );
    `),
      },
      {
        revision: DATABASE_SCHEMA_REVISION,
        downRevision: DATABASE_OTEL_ATTRIBUTION_REVISION,
        // 维护性删除旧价格表估值时不能制造索引变更；抑制标记只在一个事务内可见。
        apply: (db) =>
          db.exec(`
      DROP TRIGGER IF EXISTS valuations_report_insert;
      CREATE TRIGGER valuations_report_insert
      AFTER INSERT ON valuations
      WHEN NOT EXISTS (
        SELECT 1 FROM sync_state WHERE key='${CHANGE_LOG_SUPPRESSION_KEY}'
      )
      BEGIN
        INSERT INTO usage_change_log (revision, source_id, external_id)
        VALUES (
          COALESCE(
            (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key='ledger:dataRevision'),
            0
          ),
          NEW.source_id,
          NEW.external_id
        );
      END;
      DROP TRIGGER IF EXISTS valuations_report_update;
      CREATE TRIGGER valuations_report_update
      AFTER UPDATE ON valuations
      WHEN NOT EXISTS (
        SELECT 1 FROM sync_state WHERE key='${CHANGE_LOG_SUPPRESSION_KEY}'
      )
      BEGIN
        INSERT INTO usage_change_log (revision, source_id, external_id)
        VALUES (
          COALESCE(
            (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key='ledger:dataRevision'),
            0
          ),
          NEW.source_id,
          NEW.external_id
        );
      END;
      DROP TRIGGER IF EXISTS valuations_report_delete;
      CREATE TRIGGER valuations_report_delete
      AFTER DELETE ON valuations
      WHEN NOT EXISTS (
        SELECT 1 FROM sync_state WHERE key='${CHANGE_LOG_SUPPRESSION_KEY}'
      )
      BEGIN
        INSERT INTO usage_change_log (revision, source_id, external_id)
        VALUES (
          COALESCE(
            (SELECT CAST(value AS INTEGER) FROM sync_state WHERE key='ledger:dataRevision'),
            0
          ),
          OLD.source_id,
          OLD.external_id
        );
      END;
    `),
      },
    ]);
    const existing = this.db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM price_books WHERE version=?",
      )
      .get(priceBookKey(book));
    const payload = JSON.stringify(book);
    if (existing && existing.payload !== payload) {
      this.db.close();
      throw new Error("Price book contents changed without a new version");
    }
    this.db
      .query("INSERT OR IGNORE INTO price_books VALUES (?, ?)")
      .run(priceBookKey(book), payload);
    this.ensureRequestAccountTimingColumns();
    this.ensureSessionBracketIndexes();
    this.revalueRoutedMissingRates(book);
    this.revalueOpenAiSubscriptionLongContext(book);
  }

  /**
   * 同会话夹逼推断用的两条索引。只加索引、不改表结构，因此与耗时列一样幂等补齐，
   * 不递增数据库 revision，旧版本仍能读取升级后的账本。
   */
  private ensureSessionBracketIndexes() {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS request_accounts_session_time
        ON request_accounts(source_id, session_id, occurred_at);
      CREATE INDEX IF NOT EXISTS usage_facts_unattributed_session
        ON usage_facts(source_id, json_extract(payload, '$.metadata.session_id'), occurred_at)
        WHERE account_id = '${UNATTRIBUTED_ACCOUNT}';
    `);
  }

  /** 为已有账本平滑补齐 request_accounts 的耗时列，不改变数据库 revision 以保持向前兼容。 */
  private ensureRequestAccountTimingColumns() {
    const columns = new Set(
      this.db
        .query<{ name: string }, []>("PRAGMA table_info(request_accounts)")
        .all()
        .map((column) => column.name),
    );
    if (!columns.has("duration_ms")) {
      this.db.exec("ALTER TABLE request_accounts ADD COLUMN duration_ms REAL;");
    }
    if (!columns.has("first_token_ms")) {
      this.db.exec(
        "ALTER TABLE request_accounts ADD COLUMN first_token_ms REAL;",
      );
    }
  }

  /**
   * 升级到支持路由前缀兜底后，同价格表版本下可能残留旧版写入的 missing-rate 估值；
   * 对当前版本中的带斜杠模型做一次性就地重估，由更新触发器同步驱动报表增量刷新。
   */
  private revalueRoutedMissingRates(book: PriceBook) {
    const version = priceBookKey(book);
    const doneKey = `valuation:route-prefix-v1:${version}`;
    if (this.getState<boolean>(doneKey)) return;
    const candidates = this.db
      .query<
        {
          source_id: string;
          external_id: string;
          fact_payload: string;
          valuation_payload: string;
        },
        [string]
      >(
        `SELECT v.source_id,
                v.external_id,
                u.payload AS fact_payload,
                v.payload AS valuation_payload
           FROM valuations v
           JOIN usage_facts u
             ON u.source_id = v.source_id
            AND u.external_id = v.external_id
          WHERE v.version = ?
            AND json_extract(v.payload, '$.usd.reason') = 'missing-rate'
            AND instr(json_extract(u.payload, '$.model'), '/') > 0`,
      )
      .all(version);
    const openAiSubscriptions = this.openAiSubscriptionSourceAccounts();
    const updates: {
      sourceId: string;
      externalId: string;
      payload: string;
    }[] = [];
    for (const row of candidates) {
      const fact = JSON.parse(row.fact_payload) as UsageFact;
      const next = JSON.stringify(
        valueUsage(
          withSub2ApiImageUsage(fact),
          book,
          this.valuationContextFor(fact, openAiSubscriptions),
        ),
      );
      if (next !== row.valuation_payload) {
        updates.push({
          sourceId: row.source_id,
          externalId: row.external_id,
          payload: next,
        });
      }
    }
    this.db.transaction(() => {
      if (updates.length > 0) {
        this.bumpRevision();
        const stmt = this.db.query(
          "UPDATE valuations SET payload=? WHERE source_id=? AND external_id=? AND version=?",
        );
        for (const item of updates) {
          stmt.run(item.payload, item.sourceId, item.externalId, version);
        }
      }
      this.setState(doneKey, true);
    })();
  }

  /**
   * 升级到 OpenAI 订阅免长上下文加价规则后，同一价格表版本（例如自定义价格表）下可能
   * 残留按 >272K 翻倍写入的旧估值；启动时为现存 OpenAI 订阅账户做一次幂等就地校正。
   */
  private revalueOpenAiSubscriptionLongContext(book: PriceBook) {
    const version = priceBookKey(book);
    const doneKey = `valuation:openai-subscription-long-context-v1:${version}`;
    if (this.getState<boolean>(doneKey)) return;
    const openAiSubscriptions = this.openAiSubscriptionSourceAccounts();
    this.db.transaction(() => {
      if (openAiSubscriptions.size > 0) {
        const updated = this.revalueOpenAiSubscriptionAccounts(
          book,
          [...openAiSubscriptions.values()].map((item) => ({
            ...item,
            wasOpenAiSub: false,
            isOpenAiSub: true,
          })),
        );
        if (updated) this.bumpRevision();
      }
      this.setState(doneKey, true);
    })();
  }

  /** 解析所有规范账户为 OpenAI 订阅的来源账户集合，键为 `ref(sourceId, externalId)`。 */
  private openAiSubscriptionSourceAccounts(): Map<
    string,
    { sourceId: string; externalId: string }
  > {
    const accounts = this.accounts();
    const result = new Map<string, { sourceId: string; externalId: string }>();
    if (accounts.length === 0) return result;
    const byKey = new Map(
      accounts.map((account) => [
        ref(account.sourceId, account.externalId),
        account,
      ]),
    );
    const merges = this.accountMerges();
    const root = createAccountResolver(accounts, merges);
    for (const account of accounts) {
      const sourceKey = ref(account.sourceId, account.externalId);
      const canonical =
        byKey.get(root(account.sourceId, account.externalId)) ?? account;
      if (isOpenAiSubscriptionAccount(canonical)) {
        result.set(sourceKey, {
          sourceId: account.sourceId,
          externalId: account.externalId,
        });
      }
    }
    for (const sourceKey of Object.keys(merges)) {
      if (byKey.has(sourceKey)) continue;
      const separator = sourceKey.indexOf(":");
      if (separator < 0) continue;
      try {
        const sourceId = decodeURIComponent(sourceKey.slice(0, separator));
        const externalId = decodeURIComponent(sourceKey.slice(separator + 1));
        const canonical = byKey.get(root(sourceId, externalId));
        if (isOpenAiSubscriptionAccount(canonical)) {
          result.set(sourceKey, { sourceId, externalId });
        }
      } catch {
        // 忽略非法编码键。
      }
    }
    return result;
  }

  private valuationContextFor(
    fact: Pick<UsageFact, "sourceId" | "accountExternalId">,
    openAiSubscriptions: ReadonlyMap<
      string,
      { sourceId: string; externalId: string }
    >,
  ): ValuationContext | undefined {
    return openAiSubscriptions.has(ref(fact.sourceId, fact.accountExternalId))
      ? OPENAI_SUBSCRIPTION_VALUATION_CONTEXT
      : undefined;
  }

  /**
   * 仅对仍存在且 OpenAI 订阅身份发生变化的账户重估当前价格表下可能命中长上下文的事实，
   * 通过 valuations 触发器同步驱动 ReportIndex 与 LifetimeIndex 增量更新；上游已删除账户
   * 保留历史估值不回写。调用方负责事务与 revision。
   */
  private syncOpenAiSubscriptionValuations(
    before: ReadonlyMap<string, { sourceId: string; externalId: string }>,
    after: ReadonlyMap<string, { sourceId: string; externalId: string }>,
    existingSourceKeys?: ReadonlySet<string>,
  ): boolean {
    const changed: {
      sourceId: string;
      externalId: string;
      wasOpenAiSub: boolean;
      isOpenAiSub: boolean;
    }[] = [];
    for (const [key, item] of before) {
      if (after.has(key)) continue;
      if (existingSourceKeys && !existingSourceKeys.has(key)) continue;
      changed.push({ ...item, wasOpenAiSub: true, isOpenAiSub: false });
    }
    for (const [key, item] of after) {
      if (!before.has(key))
        changed.push({ ...item, wasOpenAiSub: false, isOpenAiSub: true });
    }
    if (changed.length === 0) return false;
    return this.revalueOpenAiSubscriptionAccounts(this.book, changed);
  }

  private revalueOpenAiSubscriptionAccounts(
    book: PriceBook,
    entries: readonly {
      sourceId: string;
      externalId: string;
      wasOpenAiSub: boolean;
      isOpenAiSub: boolean;
    }[],
  ): boolean {
    let minThreshold = Infinity;
    for (const rule of book.rules) {
      if (rule.longContext && rule.longContext.threshold < minThreshold)
        minThreshold = rule.longContext.threshold;
    }
    if (!Number.isFinite(minThreshold)) return false;
    const version = priceBookKey(book);
    const select = this.db.query<
      {
        external_id: string;
        fact_payload: string;
        valuation_payload: string | null;
      },
      [string, string, string, number]
    >(
      `SELECT u.external_id,
              u.payload AS fact_payload,
              v.payload AS valuation_payload
         FROM usage_facts u
         LEFT JOIN valuations v
           ON v.source_id = u.source_id
          AND v.external_id = u.external_id
          AND v.version = ?
        WHERE u.source_id = ?
          AND u.account_id = ?
          AND (
            COALESCE(json_extract(u.payload, '$.tokens.input'), 0) +
            COALESCE(json_extract(u.payload, '$.tokens.cacheRead'), 0) +
            COALESCE(json_extract(u.payload, '$.tokens.cacheWrite'), 0)
          ) > ?`,
    );
    const upsert = this.db.query(
      `INSERT INTO valuations VALUES (?, ?, ?, ?)
       ON CONFLICT(source_id, external_id, version) DO UPDATE SET payload=excluded.payload
       WHERE valuations.payload<>excluded.payload`,
    );
    let updated = false;
    for (const entry of entries) {
      const beforeContext = entry.wasOpenAiSub
        ? OPENAI_SUBSCRIPTION_VALUATION_CONTEXT
        : undefined;
      const afterContext = entry.isOpenAiSub
        ? OPENAI_SUBSCRIPTION_VALUATION_CONTEXT
        : undefined;
      for (const row of select.all(
        version,
        entry.sourceId,
        entry.externalId,
        minThreshold,
      )) {
        const fact = withSub2ApiImageUsage(
          JSON.parse(row.fact_payload) as UsageFact,
        );
        const next = JSON.stringify(valueUsage(fact, book, afterContext));
        if (row.valuation_payload !== null) {
          if (row.valuation_payload === next) continue;
        } else {
          const previous = JSON.stringify(
            valueUsage(fact, book, beforeContext),
          );
          if (previous === next) continue;
        }
        const write = upsert.run(
          entry.sourceId,
          row.external_id,
          version,
          next,
        );
        if (write.changes > 0) updated = true;
      }
    }
    return updated;
  }

  /** 账本记录过的价格表原文；只用于标注旧结果，不参与重新计价。 */
  storedPriceBook(key: string): PriceBook | null {
    const row = this.db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM price_books WHERE version=?",
      )
      .get(key);
    return row ? (JSON.parse(row.payload) as PriceBook) : null;
  }

  getState<T>(key: string): T | null {
    const row = this.db
      .query<{ value: string }, [string]>(
        "SELECT value FROM sync_state WHERE key=?",
      )
      .get(key);
    return row ? (JSON.parse(row.value) as T) : null;
  }
  /** 值未变时不改写行，避免周期性同步状态在空闲时持续产生 WAL 写入。 */
  setState(key: string, value: unknown) {
    this.db
      .query(
        "INSERT INTO sync_state VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE sync_state.value IS NOT excluded.value",
      )
      .run(key, JSON.stringify(value));
  }

  /** 归档是本地展示状态，独立于上游账户快照和历史账单，不受同步覆盖。 */
  archivedAccounts(): string[] {
    return this.getState<string[]>("local:archived-accounts") ?? [];
  }

  accountMerges(): Record<string, string> {
    return this.getState<Record<string, string>>("local:account-merges") ?? {};
  }

  accountMergeVersion(): number {
    return this.getState<number>("local:account-merge-version") ?? 0;
  }

  /** 本地套餐指定或共享标记变化时递增，用于即时失效 ViewService 内存视图缓存而不重建报表索引。 */
  accountDisplayVersion(): number {
    return this.getState<number>("local:account-display-version") ?? 0;
  }

  private bumpAccountDisplayVersion() {
    this.setState(
      "local:account-display-version",
      this.accountDisplayVersion() + 1,
    );
  }

  /** 本地标记为共享的账户列表（含未采集的外部消费，停用整周期美元外推）。 */
  sharedAccounts(): string[] {
    return this.getState<string[]>("local:shared-accounts") ?? [];
  }

  setAccountShared(id: string, shared: boolean): string[] {
    return this.db.transaction(() => {
      const previous = this.sharedAccounts();
      const ids = new Set(previous);
      if (shared) ids.add(id);
      else ids.delete(id);
      const result = [...ids];
      const changed =
        result.length !== previous.length ||
        result.some((item, index) => item !== previous[index]);
      if (changed) {
        this.setState("local:shared-accounts", result);
        this.bumpAccountDisplayVersion();
        this.bumpRevision();
      }
      return result;
    })();
  }

  /** 报表账户 id 到合并进它的全部来源账户，含自身；与报表使用同一套合并解析。 */
  accountMembers(): Record<string, string[]> {
    const accounts = this.sourceAccounts();
    const root = createAccountResolver(accounts, this.accountMerges());
    const members: Record<string, string[]> = {};
    for (const account of accounts)
      (members[root(account.sourceId, account.externalId)] ??= []).push(
        ref(account.sourceId, account.externalId),
      );
    return members;
  }

  accountMergeState(): AccountMergeState {
    const accounts = this.accounts();
    const base = createAccountResolver(accounts);
    const root = createAccountResolver(accounts, this.accountMerges());
    const aliases = this.accountAliases();
    return {
      writable: true,
      accounts: accounts
        .filter(
          (a) =>
            base(a.sourceId, a.externalId) === ref(a.sourceId, a.externalId),
        )
        .map((a) => ({
          id: ref(a.sourceId, a.externalId),
          name: aliases[ref(a.sourceId, a.externalId)] ?? a.name,
          sourceId: a.sourceId,
        })),
      links: Object.entries(this.accountMerges()).map(([id, targetId]) => {
        const account = accounts.find(
          (a) => ref(a.sourceId, a.externalId) === id,
        );
        return {
          id,
          targetId,
          rootId: account
            ? root(account.sourceId, account.externalId)
            : targetId,
        };
      }),
    };
  }

  /** 只保存可撤销的归属关系；采集事实、游标和去重键不变。 */
  setAccountMerge(id: string, targetId: string | null): AccountMergeState {
    return this.db.transaction(() => {
      const merges = { ...this.accountMerges() };
      if (targetId !== null && merges[id] === targetId)
        return this.accountMergeState();
      if (targetId === null) delete merges[id];
      else {
        const accounts = this.accountMergeState().accounts;
        if (
          !accounts.some((a) => a.id === id) ||
          !accounts.some((a) => a.id === targetId)
        )
          throw new Error("账户不存在或不是独立账户");
        if (id === targetId) throw new Error("不能合并到自身");
        if (Object.hasOwn(merges, id)) throw new Error("请先解除该账户的合并");
        if (Object.hasOwn(merges, targetId))
          throw new Error("请选择尚未合并的目标账户");
        if (
          this.accountMergeState().links.some(
            (link) => link.id === targetId && link.rootId === id,
          )
        )
          throw new Error("不能循环合并账户");
        merges[id] = targetId;
      }
      if (JSON.stringify(merges) !== JSON.stringify(this.accountMerges())) {
        const beforeOpenAiSubs = this.openAiSubscriptionSourceAccounts();
        this.setState("local:account-merges", merges);
        this.syncOpenAiSubscriptionValuations(
          beforeOpenAiSubs,
          this.openAiSubscriptionSourceAccounts(),
        );
        this.setState(
          "local:account-merge-version",
          this.accountMergeVersion() + 1,
        );
        this.bumpRevision();
      }
      return this.accountMergeState();
    })();
  }

  /** 删除展示只保存稳定 ID，账单、额度历史与上游账户均不删除。 */
  hiddenAccounts(): string[] {
    return this.getState<string[]>("local:hidden-accounts") ?? [];
  }

  hideAccount(id: string): string[] {
    return this.db.transaction(() => {
      const ids = [...new Set([...this.hiddenAccounts(), id])];
      this.setState("local:hidden-accounts", ids);
      return ids;
    })();
  }

  /** 用户设置的账户别名，只影响展示；上游账户名称仍按同步结果保存。 */
  accountAliases(): Record<string, string> {
    return this.getState<Record<string, string>>("local:account-aliases") ?? {};
  }

  /** 用户为账户指定的套餐，键为来源账户标识。 */
  accountPlans(): Record<string, string> {
    return this.getState<Record<string, string>>("local:account-plans") ?? {};
  }

  /**
   * plan 为 null 时恢复自动识别。指定套餐会改变报表中的套餐和额度预估依据，
   * 因此推进账本版本使缓存的报表重新计算。
   */
  setAccountPlan(id: string, plan: string | null): Record<string, string> {
    return this.db.transaction(() => {
      const previous = this.accountPlans();
      const plans = { ...previous };
      if (plan === null) delete plans[id];
      else plans[id] = plan;
      if (previous[id] !== plans[id]) {
        const beforeOpenAiSubs = this.openAiSubscriptionSourceAccounts();
        this.setState("local:account-plans", plans);
        this.syncOpenAiSubscriptionValuations(
          beforeOpenAiSubs,
          this.openAiSubscriptionSourceAccounts(),
        );
        this.bumpAccountDisplayVersion();
        this.bumpRevision();
      }
      return plans;
    })();
  }

  /** alias 为 null 时恢复上游名称。 */
  setAccountAlias(id: string, alias: string | null): Record<string, string> {
    return this.db.transaction(() => {
      const aliases = { ...this.accountAliases() };
      if (alias === null) delete aliases[id];
      else aliases[id] = alias;
      this.setState("local:account-aliases", aliases);
      return aliases;
    })();
  }

  setAccountArchived(id: string, archived: boolean): string[] {
    return this.db.transaction(() => {
      const ids = new Set(this.archivedAccounts());
      if (archived) ids.add(id);
      else ids.delete(id);
      const result = [...ids];
      this.setState("local:archived-accounts", result);
      return result;
    })();
  }

  /** 跨端同步的账户展示顺序（稳定账户 ID 列表）；未配置时返回空数组。 */
  accountOrder(): string[] {
    return this.getState<string[]>("local:account-order") ?? [];
  }

  setAccountOrder(order: readonly string[]): string[] {
    return this.db.transaction(() => {
      const previous = this.accountOrder();
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const raw of order) {
        const id = raw.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        cleaned.push(id);
      }
      const changed =
        cleaned.length !== previous.length ||
        cleaned.some((item, index) => item !== previous[index]);
      if (changed) {
        this.setState("local:account-order", cleaned);
        this.bumpRevision();
      }
      return cleaned;
    })();
  }

  /** 跨端同步的「按平台分组展示」原始偏好；未显式设置时返回 null，便于网页升级后迁移本机旧偏好。 */
  accountGroupingPreference(): boolean | null {
    return this.getState<boolean>("local:account-grouping");
  }

  /** 跨端同步的「按平台分组展示」偏好；默认关闭。 */
  accountGrouping(): boolean {
    return this.accountGroupingPreference() ?? false;
  }

  setAccountGrouping(grouping: boolean): boolean {
    return this.db.transaction(() => {
      const previous = this.accountGroupingPreference();
      if (previous !== grouping) {
        this.setState("local:account-grouping", grouping);
        this.bumpRevision();
      }
      return grouping;
    })();
  }

  savePage(
    sourceId: string,
    mode: "incremental" | "sweep",
    page: UsagePage,
    now: string,
  ) {
    this.db.transaction(() => {
      const changed = this.writeFacts(sourceId, page.records, now);
      if (changed) {
        this.bumpRevision();
      }
      this.setState(`${sourceId}:${mode}:cursor`, page.nextCursor);
      this.setState(`${sourceId}:${mode}:caughtUp`, !page.hasMore);
    })();
  }

  /** 请求来自事件键 `${requestId}:${messageId}`；`nr:` 开头的没有请求 ID。 */
  private static requestIdOf(externalId: string): string | null {
    if (externalId.startsWith("nr:")) return null;
    const colon = externalId.indexOf(":");
    return colon > 0 ? externalId.slice(0, colon) : null;
  }

  private requestAccount(sourceId: string, requestId: string) {
    return this.db
      .query<
        {
          account_uuid: string | null;
          organization_uuid: string | null;
          duration_ms: number | null;
          first_token_ms: number | null;
          session_id: string | null;
          occurred_at: string | null;
        },
        [string, string]
      >(
        "SELECT account_uuid, organization_uuid, duration_ms, first_token_ms, session_id, occurred_at FROM request_accounts WHERE source_id=? AND request_id=?",
      )
      .get(sourceId, requestId);
  }

  /**
   * OTEL 只证明请求属于哪个账户，因此覆盖按请求生效：模型映射（attribution=model）
   * 是用户明确指定的归属，优先于 OTEL。账户尚不存在时补一条占位资料，
   * 采集器之后推来的真实资料会覆盖它。
   */
  private ensureRequestAccount(
    sourceId: string,
    accountUuid: string,
    organizationUuid: string | null,
  ): boolean {
    // 服务端托管的 Command Code 账户只能由服务端以 commandcode 平台建户；OTEL 映射到它时
    // 用量照常归属，但不补 anthropic 占位资料，避免抢先占位后服务端额度因平台冲突被拒。
    if (
      this.serverManagedQuotaAccounts.has(ref(sourceId, accountUuid)) &&
      this.storedAccount(sourceId, accountUuid) === null
    ) {
      this.warnCommandCode(
        "command_code.request_account_skipped",
        sourceId,
        accountUuid,
      );
      return false;
    }
    const write = this.db
      .query(
        `INSERT INTO accounts (source_id, external_id, payload) VALUES (?, ?, ?)
         ON CONFLICT(source_id, external_id) DO NOTHING`,
      )
      .run(
        sourceId,
        accountUuid,
        JSON.stringify({
          sourceId,
          externalId: accountUuid,
          name: "Claude Code",
          platform: "anthropic",
          kind: "unknown",
          plan: null,
          parentExternalId: null,
          subjectKey: subjectKeyFrom(accountUuid, organizationUuid),
        } satisfies SourceAccount),
      );
    return write.changes > 0;
  }

  private lookupRequestMapping(
    sourceId: string,
    fact: UsageFact,
    cache: Map<
      string,
      {
        account_uuid: string | null;
        organization_uuid: string | null;
        duration_ms: number | null;
        first_token_ms: number | null;
      } | null
    >,
  ) {
    const requestId = LedgerStore.requestIdOf(fact.externalId);
    if (!requestId) return null;
    if (!cache.has(requestId))
      cache.set(requestId, this.requestAccount(sourceId, requestId) ?? null);
    return cache.get(requestId) ?? null;
  }

  /**
   * 同会话前后夹逼：取同一会话里时间不晚于和不早于该用量的最近两条带账户的 OTEL 请求，
   * 两侧账户相同且各自间隔不超过 SESSION_BRACKET_WINDOW_MS 才返回该账户。
   * 只有一侧、两侧账户不同、间隔过长，或任一侧最近时刻并列着不同账户的请求，
   * 都返回 null，让用量保持未归属。
   */
  private sessionBracketAccount(
    sourceId: string,
    sessionId: string,
    occurredAt: string,
  ): BracketAccount | null {
    const factMs = Date.parse(occurredAt);
    const at = standardIso(factMs);
    if (at === null) return null;
    type Neighbor = {
      account_uuid: string;
      organization_uuid: string | null;
      occurred_at: string;
    };
    // 两侧都限定在四位年份文本范围内：升级前落库的扩展年份时间（如 -000001-…）
    // 按文本排在 0000 年之前，不能被当成最近邻居。
    const neighbor = (from: string, to: string, order: "DESC" | "ASC") =>
      this.db
        .query<Neighbor, [string, string, string, string]>(
          `SELECT account_uuid, organization_uuid, occurred_at FROM request_accounts
            WHERE source_id=? AND session_id=? AND account_uuid IS NOT NULL
              AND occurred_at IS NOT NULL AND occurred_at >= ? AND occurred_at <= ?
            ORDER BY occurred_at ${order} LIMIT 1`,
        )
        .get(sourceId, sessionId, from, to);
    // LIMIT 1 在同刻多账户时任取一条，必须确认最近时刻只有一个账户。
    const ambiguous = (neighborAt: string) =>
      (this.db
        .query<{ accounts: number }, [string, string, string]>(
          `SELECT COUNT(DISTINCT account_uuid) AS accounts FROM request_accounts
            WHERE source_id=? AND session_id=? AND occurred_at=?
              AND account_uuid IS NOT NULL`,
        )
        .get(sourceId, sessionId, neighborAt)?.accounts ?? 0) > 1;
    const prev = neighbor(MIN_STANDARD_ISO_TEXT, at, "DESC");
    if (!prev) return null;
    const next = neighbor(at, MAX_STANDARD_ISO_TEXT, "ASC");
    if (!next || prev.account_uuid !== next.account_uuid) return null;
    if (
      standardIso(Date.parse(prev.occurred_at)) !== prev.occurred_at ||
      standardIso(Date.parse(next.occurred_at)) !== next.occurred_at
    )
      return null;
    if (ambiguous(prev.occurred_at)) return null;
    if (next.occurred_at !== prev.occurred_at && ambiguous(next.occurred_at))
      return null;
    const prevMs = Date.parse(prev.occurred_at);
    const nextMs = Date.parse(next.occurred_at);
    const before = factMs - prevMs;
    const after = nextMs - factMs;
    if (
      !(before >= 0 && before <= SESSION_BRACKET_WINDOW_MS) ||
      !(after >= 0 && after <= SESSION_BRACKET_WINDOW_MS)
    )
      return null;
    return {
      accountUuid: prev.account_uuid,
      organizationUuid: prev.organization_uuid ?? next.organization_uuid,
    };
  }

  private static sessionIdOf(fact: UsageFact): string | null {
    const value = fact.metadata.session_id;
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  /** 推断只作用于采集器报为未归属、且不是模型映射的用量。 */
  private static bracketCandidate(fact: UsageFact): string | null {
    if (fact.accountExternalId !== UNATTRIBUTED_ACCOUNT) return null;
    if (fact.metadata.attribution === "model") return null;
    return LedgerStore.sessionIdOf(fact);
  }

  /**
   * 已存事实的服务端归属（精确 otel 或同会话推断 session）与官方耗时；
   * 请求映射过期或重放旧用量时保持结论不回退，两种标记各自保留不互相改写。
   */
  private static storedFactPreserved(row: StoredFactRow): {
    account: string | null;
    attribution: FactAttribution | null;
    durationMs: number | null;
    firstTokenMs: number | null;
  } {
    const fact = JSON.parse(row.payload) as UsageFact;
    const durationMs =
      typeof fact.metadata.duration_ms === "number" &&
      Number.isFinite(fact.metadata.duration_ms)
        ? fact.metadata.duration_ms
        : null;
    const firstTokenMs =
      typeof fact.metadata.first_token_ms === "number" &&
      Number.isFinite(fact.metadata.first_token_ms)
        ? fact.metadata.first_token_ms
        : null;
    const attribution =
      fact.metadata.attribution === "otel" ||
      fact.metadata.attribution === "session"
        ? fact.metadata.attribution
        : null;
    return {
      account: attribution ? row.account_id : null,
      attribution,
      durationMs,
      firstTokenMs,
    };
  }

  private static mergeFactTimings(
    fact: UsageFact,
    durationMs: number | null,
    firstTokenMs: number | null,
  ): UsageFact {
    const hasDuration =
      typeof fact.metadata.duration_ms === "number" &&
      Number.isFinite(fact.metadata.duration_ms);
    const hasFirstToken =
      typeof fact.metadata.first_token_ms === "number" &&
      Number.isFinite(fact.metadata.first_token_ms);
    const nextDuration =
      !hasDuration && durationMs !== null ? durationMs : null;
    const nextFirstToken =
      !hasFirstToken && firstTokenMs !== null ? firstTokenMs : null;
    if (nextDuration === null && nextFirstToken === null) return fact;
    return {
      ...fact,
      metadata: {
        ...fact.metadata,
        ...(nextDuration !== null ? { duration_ms: nextDuration } : {}),
        ...(nextFirstToken !== null ? { first_token_ms: nextFirstToken } : {}),
      },
    };
  }

  /** 事实与当前价格表估值同步写入；内容未变的重放不产生变更。调用方负责事务。 */
  private writeFacts(
    sourceId: string,
    facts: readonly UsageFact[],
    now: string,
  ): boolean {
    let changed = false;
    const openAiSubscriptions = this.openAiSubscriptionSourceAccounts();
    const requestAccounts = new Map<
      string,
      {
        account_uuid: string | null;
        organization_uuid: string | null;
        duration_ms: number | null;
        first_token_ms: number | null;
      } | null
    >();
    const accounts = { created: false };
    for (const original of facts) {
      if (original.sourceId !== sourceId)
        throw new Error("Connector returned a foreign source record");
      let fact = original;
      const stored = this.db
        .query<StoredFactRow, [string, string]>(
          "SELECT account_id, payload FROM usage_facts WHERE source_id=? AND external_id=?",
        )
        .get(sourceId, original.externalId);
      const mapping = this.lookupRequestMapping(
        sourceId,
        original,
        requestAccounts,
      );
      if (original.metadata.attribution !== "model" && mapping?.account_uuid) {
        if (
          this.ensureRequestAccount(
            sourceId,
            mapping.account_uuid,
            mapping.organization_uuid,
          )
        )
          accounts.created = true;
        fact = {
          ...fact,
          accountExternalId: mapping.account_uuid,
          metadata: { ...fact.metadata, attribution: "otel" },
        };
      }
      if (mapping) {
        fact = LedgerStore.mergeFactTimings(
          fact,
          mapping.duration_ms,
          mapping.first_token_ms,
        );
      }
      const needsStoredFallback =
        (original.metadata.attribution !== "model" && !mapping?.account_uuid) ||
        fact.metadata.duration_ms === undefined ||
        fact.metadata.first_token_ms === undefined;
      // 优先级：model > otel > session > 采集器时间线或未归属。
      let serverAttributed = false;
      if (needsStoredFallback && stored) {
        const preserved = LedgerStore.storedFactPreserved(stored);
        if (
          original.metadata.attribution !== "model" &&
          !mapping?.account_uuid &&
          preserved.attribution !== null &&
          preserved.account !== null
        ) {
          fact = {
            ...fact,
            accountExternalId: preserved.account,
            metadata: {
              ...fact.metadata,
              attribution: preserved.attribution,
            },
          };
          serverAttributed = true;
        }
        fact = LedgerStore.mergeFactTimings(
          fact,
          preserved.durationMs,
          preserved.firstTokenMs,
        );
      }
      const bracketSession =
        mapping?.account_uuid || serverAttributed
          ? null
          : LedgerStore.bracketCandidate(original);
      if (bracketSession) {
        const inferred = this.sessionBracketAccount(
          sourceId,
          bracketSession,
          original.occurredAt,
        );
        if (inferred) {
          if (
            this.ensureRequestAccount(
              sourceId,
              inferred.accountUuid,
              inferred.organizationUuid,
            )
          )
            accounts.created = true;
          fact = {
            ...fact,
            accountExternalId: inferred.accountUuid,
            metadata: { ...fact.metadata, attribution: "session" },
          };
        }
      }
      // 各写入路径给元数据追加键的先后不同（归属与耗时），内容相同只是键序不同时
      // 沿用已存文本，避免重放把同一事实记成一次变更。
      let payload = JSON.stringify(fact);
      if (
        stored &&
        stored.payload !== payload &&
        canonicalJson(JSON.parse(stored.payload)) === canonicalJson(fact)
      )
        payload = stored.payload;
      const factWrite = this.db
        .query(
          `INSERT INTO usage_facts VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(source_id, external_id) DO UPDATE SET account_id=excluded.account_id, occurred_at=excluded.occurred_at, payload=excluded.payload WHERE usage_facts.payload<>excluded.payload`,
        )
        .run(
          sourceId,
          fact.externalId,
          fact.accountExternalId,
          fact.occurredAt,
          payload,
          now,
        );
      const valuationWrite = this.db
        .query(
          `INSERT INTO valuations VALUES (?, ?, ?, ?) ON CONFLICT(source_id, external_id, version) DO UPDATE SET payload=excluded.payload WHERE valuations.payload<>excluded.payload`,
        )
        .run(
          sourceId,
          fact.externalId,
          priceBookKey(this.book),
          JSON.stringify(
            valueUsage(
              withSub2ApiImageUsage(fact),
              this.book,
              this.valuationContextFor(fact, openAiSubscriptions),
            ),
          ),
        );
      if (factWrite.changes > 0 || valuationWrite.changes > 0) {
        changed = true;
      }
    }
    return changed || accounts.created;
  }

  /**
   * 在已有历史上记录一次套餐观测，返回历史是否改变。只有真实的套餐变化才追加边界；
   * 改名或细化改写最后一次观测的标签并保留其时间。最后一次是旧版留下的未知观测时，
   * 新套餐与它之前的已知套餐相同就去掉这条未知，恢复连续区间；不同才在当前时刻追加边界。
   */
  private observePlan(
    history: QuotaPlanObservation[],
    plan: string | null,
    observedAt: string,
  ) {
    const last = history.at(-1)!;
    if (plan === null) return false;
    if (last.plan === null) {
      const prior = history.at(-2);
      if (!prior) {
        history[history.length - 1] = { ...last, plan };
        return true;
      }
      if (isPlanChange(prior.plan, plan)) {
        history.push({ plan, observedAt, changed: true });
        return true;
      }
      history.pop();
      if (planRelation(prior.plan, plan) === "refine")
        history[history.length - 1] = { ...prior, plan };
      return true;
    }
    const relation = planRelation(last.plan, plan);
    if (relation === "refine") {
      history[history.length - 1] = { ...last, plan };
      return true;
    }
    if (relation === "change") {
      history.push({ plan, observedAt, changed: true });
      return true;
    }
    return false;
  }

  /**
   * 账户与套餐观测同事务写入；相同套餐不重复记录观测时间。
   * 只有两个不同的已知套餐之间才算套餐变化。未知不能证明套餐变了，不追加观测；
   * 从未知变为已知是补上一直成立的标签，直接改写最后一次观测，保留其时间，
   * 额度预估因此继续使用此前全部读数，不会从补上标签的时刻重新起算。
   */
  /**
   * authoritativePlan：套餐来自 Command Code 额度接口的直接观测（服务端读取，或通过主体与采样水位
   * 校验的采集器账户资料），非空时总是覆盖旧套餐，不按“更笼统”保留旧值，例如 team-premium 降为
   * team 必须如实显示。
   */
  private writeAccount(
    account: SourceAccount,
    observedAt: string,
    authoritativePlan = false,
  ) {
    const key = quotaPlanHistoryKey(account.sourceId, account.externalId);
    const history = this.getState<QuotaPlanObservation[]>(key) ?? [];
    const previousObservation = history.at(-1);
    if (
      authoritativePlan &&
      account.plan !== null &&
      planRelation(previousObservation?.plan ?? null, account.plan) ===
        "coarser"
    ) {
      history.push({ plan: account.plan, observedAt, changed: true });
      this.setState(key, history);
      this.db
        .query(
          "INSERT INTO accounts VALUES (?, ?, ?) ON CONFLICT(source_id, external_id) DO UPDATE SET payload=excluded.payload WHERE accounts.payload IS NOT excluded.payload",
        )
        .run(account.sourceId, account.externalId, JSON.stringify(account));
      return true;
    }
    const previousRow = previousObservation
      ? null
      : this.db
          .query<{ payload: string }, [string, string]>(
            "SELECT payload FROM accounts WHERE source_id=? AND external_id=?",
          )
          .get(account.sourceId, account.externalId);
    const previousAccount = previousRow
      ? (JSON.parse(previousRow.payload) as SourceAccount)
      : null;
    const historyChanged = previousObservation
      ? this.observePlan(history, account.plan, observedAt)
      : (history.push({
          plan: account.plan,
          observedAt,
          changed: isPlanChange(previousAccount?.plan ?? null, account.plan),
        }),
        true);
    if (historyChanged) this.setState(key, history);
    // 未知套餐不能证明套餐变了，更笼统的同一套餐也不覆盖已知的具体套餐（例如凭据缺少倍数时仍显示 Max 20x）。
    const known = history.at(-1)?.plan ?? null;
    if (
      (account.plan === null && known !== null) ||
      planRelation(known, account.plan) === "coarser"
    )
      account = { ...account, plan: known };
    const write = this.db
      .query(
        "INSERT INTO accounts VALUES (?, ?, ?) ON CONFLICT(source_id, external_id) DO UPDATE SET payload=excluded.payload WHERE accounts.payload IS NOT excluded.payload",
      )
      .run(account.sourceId, account.externalId, JSON.stringify(account));
    return historyChanged || write.changes > 0;
  }

  saveAccounts(
    accounts: SourceAccount[],
    observedAt = new Date().toISOString(),
  ) {
    this.db.transaction(() => {
      const beforeOpenAiSubs = this.openAiSubscriptionSourceAccounts();
      let changed = false;
      for (const account of accounts) {
        changed = this.writeAccount(account, observedAt) || changed;
      }
      changed =
        this.syncOpenAiSubscriptionValuations(
          beforeOpenAiSubs,
          this.openAiSubscriptionSourceAccounts(),
        ) || changed;
      if (changed) this.bumpRevision();
    })();
  }

  /** 在单一事务内提交来源账户快照；空快照也会删除该来源全部账户。 */
  saveAccountsSnapshot(
    sourceId: string,
    accounts: readonly SourceAccount[],
    observedAt = new Date().toISOString(),
  ) {
    for (const account of accounts) {
      if (account.sourceId !== sourceId)
        throw new Error("Connector returned a foreign source account");
    }

    this.db.exec(
      "CREATE TEMP TABLE IF NOT EXISTS account_snapshot_ids (external_id TEXT PRIMARY KEY)",
    );
    this.db.transaction(() => {
      const beforeOpenAiSubs = this.openAiSubscriptionSourceAccounts();
      this.db.query("DELETE FROM account_snapshot_ids").run();
      let changed = false;
      for (const account of accounts) {
        changed = this.writeAccount(account, observedAt) || changed;
        this.db
          .query("INSERT OR IGNORE INTO account_snapshot_ids VALUES (?)")
          .run(account.externalId);
      }
      const removed = this.db
        .query(
          `DELETE FROM accounts
           WHERE source_id=?
             AND NOT EXISTS (
               SELECT 1 FROM account_snapshot_ids
               WHERE account_snapshot_ids.external_id=accounts.external_id
             )`,
        )
        .run(sourceId);
      changed ||= removed.changes > 0;
      const existingSourceKeys = new Set(
        this.sourceAccounts().map((account) =>
          ref(account.sourceId, account.externalId),
        ),
      );
      changed =
        this.syncOpenAiSubscriptionValuations(
          beforeOpenAiSubs,
          this.openAiSubscriptionSourceAccounts(),
          existingSourceKeys,
        ) || changed;
      if (changed) this.bumpRevision();
    })();
  }

  saveQuotas(quotas: QuotaFact[], collectedAt: string) {
    this.db.transaction(() => {
      if (this.writeQuotas(quotas, collectedAt)) this.bumpRevision();
    })();
  }

  /** 快照按内容寻址，重复上报同一采样只保留一份。调用方负责事务。 */
  private writeQuotas(quotas: readonly QuotaFact[], collectedAt: string) {
    let changed = false;
    for (const fact of quotas) {
      const id = createHash("sha256")
        .update(JSON.stringify(fact))
        .digest("hex");
      const write = this.db
        .query(
          "INSERT OR IGNORE INTO quota_snapshots VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          fact.sourceId,
          fact.accountExternalId,
          fact.window,
          fact.sampledAt,
          JSON.stringify(fact),
          collectedAt,
        );
      changed ||= write.changes > 0;
    }
    return changed;
  }

  /**
   * 同步受管账号池作用域成员状态（在 saveIngestBatch 事务内调用）：
   * - 本轮活跃成员若曾被归档或隐藏，自动恢复显示；
   * - 曾由该作用域托管（或本轮明确标记为暂停/停用）且当前不在活跃集合的成员自动归档，不删除历史用量；
   * - 非该作用域托管的账户（如模型路由账户、手动管理的普通账户）完全不受影响。
   */
  private applyManagedScopes(
    sourceId: string,
    scopes: readonly IngestManagedScope[],
  ): boolean {
    if (!scopes.length) return false;
    const sourceAccounts = this.sourceAccounts();
    const existingRefs = new Set(
      sourceAccounts.map((account) =>
        ref(account.sourceId, account.externalId),
      ),
    );
    const root = createAccountResolver(sourceAccounts, this.accountMerges());
    const archived = new Set(this.archivedAccounts());
    const hidden = new Set(this.hiddenAccounts());
    const archivedBefore = JSON.stringify([...archived]);
    const hiddenBefore = JSON.stringify([...hidden]);
    let changed = false;

    for (const item of scopes) {
      const stateKey = `managed-scope:${JSON.stringify([sourceId, item.scope])}`;
      const previousTracked = this.getState<string[]>(stateKey) ?? [];
      const activeIds = new Set<string>();
      const activeRoots = new Set<string>();
      for (const externalId of item.activeAccountExternalIds) {
        const id = ref(sourceId, externalId);
        activeIds.add(id);
        activeRoots.add(root(sourceId, externalId));
      }
      const inactiveIds = new Set<string>();
      for (const externalId of item.inactiveAccountExternalIds ?? []) {
        const id = ref(sourceId, externalId);
        if (!activeIds.has(id)) inactiveIds.add(id);
      }
      const known = new Set<string>([
        ...previousTracked,
        ...activeIds,
        ...inactiveIds,
      ]);

      // 活跃成员自动解除归档与隐藏（含其合并目标），确保重新入池或重新启用的账号立即可见。
      for (const id of [...activeIds, ...activeRoots]) {
        archived.delete(id);
        hidden.delete(id);
      }

      // 离开活跃集合的托管成员自动归档（已有隐藏状态的不重复塞进归档），合并目标仍有其他活跃成员时不归档。
      for (const id of known) {
        if (activeIds.has(id)) continue;
        const separator = id.indexOf(":");
        const targetId =
          separator > 0
            ? root(
                decodeURIComponent(id.slice(0, separator)),
                decodeURIComponent(id.slice(separator + 1)),
              )
            : id;
        if (activeRoots.has(targetId)) continue;
        if (!existingRefs.has(id) && !existingRefs.has(targetId)) continue;
        if (!hidden.has(targetId)) archived.add(targetId);
      }

      const nextTracked = [...known].sort();
      if (JSON.stringify(nextTracked) !== JSON.stringify(previousTracked)) {
        this.setState(stateKey, nextTracked);
      }
    }

    const nextArchived = [...archived];
    if (JSON.stringify(nextArchived) !== archivedBefore) {
      this.setState("local:archived-accounts", nextArchived);
      changed = true;
    }
    const nextHidden = [...hidden];
    if (JSON.stringify(nextHidden) !== hiddenBefore) {
      this.setState("local:hidden-accounts", nextHidden);
      changed = true;
    }
    return changed;
  }

  /**
   * 推送来源的一个批次在单一事务内提交：账户按条更新（不是完整快照，不删除旧账户），
   * 用量与估值按 externalId 幂等写入，额度快照按内容去重。成功返回后采集器才可确认送达。
   */
  saveIngestBatch(
    sourceId: string,
    batch: {
      batchId: string;
      collector: { name: string; version: string };
      accounts: readonly SourceAccount[];
      usage: readonly UsageFact[];
      quotas: readonly QuotaFact[];
      managedScopes?: readonly IngestManagedScope[];
    },
    now: string,
  ) {
    for (const item of [...batch.accounts, ...batch.quotas])
      if (item.sourceId !== sourceId)
        throw new Error("Ingest batch contains a foreign source item");
    const nowMs = Date.parse(now);
    const sampledByAccount = new Map<string, number>();
    for (const quota of batch.quotas) {
      const sampledMs = quota.sampledAt ? Date.parse(quota.sampledAt) : NaN;
      if (!Number.isFinite(sampledMs) || sampledMs > nowMs) continue;
      sampledByAccount.set(
        quota.accountExternalId,
        Math.max(
          sampledByAccount.get(quota.accountExternalId) ?? -Infinity,
          sampledMs,
        ),
      );
    }
    this.db.transaction(() => {
      const beforeOpenAiSubs = this.openAiSubscriptionSourceAccounts();
      let changed = false;
      const guard = this.commandCodeIngestGuard(sourceId, batch);
      for (const account of batch.accounts) {
        const decision = guard.accounts.get(account.externalId);
        if (decision === "skip") continue;
        const sampledMs = sampledByAccount.get(account.externalId);
        const next = decision ?? account;
        // 通过身份校验的采集器 Command Code 套餐来自额度接口的直接观测：任何不同的非空套餐都按变化处理，
        // 过时批次不能改写，未过时的不按“更笼统”保留旧值。
        const authoritativePlan =
          guard.commandCode.has(account.externalId) &&
          next.platform === COMMAND_CODE_PLATFORM;
        // 服务端托管账户的套餐以服务端观测为准，采集器资料不会改动套餐，无需按采样时间拦截。
        if (
          !guard.managed.has(account.externalId) &&
          sampledMs !== undefined &&
          this.isStalePlanChange(next, sampledMs, nowMs, authoritativePlan)
        ) {
          // Command Code 账户只丢弃过时的套餐，主体摘要仍与 sync_state 的绑定在同一事务落盘。
          if (!guard.commandCode.has(account.externalId)) continue;
          const stored = this.storedAccount(sourceId, account.externalId);
          changed =
            this.writeAccount({ ...next, plan: stored?.plan ?? null }, now) ||
            changed;
          continue;
        }
        changed = this.writeAccount(next, now, authoritativePlan) || changed;
      }
      for (const [key, digest] of guard.bind) this.setState(key, digest);
      changed =
        this.syncOpenAiSubscriptionValuations(
          beforeOpenAiSubs,
          this.openAiSubscriptionSourceAccounts(),
        ) || changed;
      changed = this.writeFacts(sourceId, batch.usage, now) || changed;
      changed =
        this.writeQuotas(
          batch.quotas.filter(
            (quota) => !guard.skipQuotas.has(quota.accountExternalId),
          ),
          now,
        ) || changed;
      if (batch.managedScopes?.length) {
        changed =
          this.applyManagedScopes(sourceId, batch.managedScopes) || changed;
      }
      this.setState(`${sourceId}:ingest:last`, {
        at: now,
        batchId: batch.batchId,
        collector: batch.collector,
      });
      if (changed) this.bumpRevision();
    })();
    this.expireRequestAccounts(now);
  }

  /**
   * 记录 OTEL 请求到账户的映射，并把同一请求已经写入的用量改到该账户。
   * 同一请求重复到达时以先到的非空账户为准，空值只补缺，不覆盖已有值。
   */
  saveRequestAccounts(
    sourceId: string,
    records: readonly OtelRequestAccount[],
    receivedAt: string,
  ): { stored: number; rewritten: number } {
    let stored = 0;
    let rewritten = 0;
    this.db.transaction(() => {
      // 按合并后的映射收集会话邻居：账户、会话与时间可能由同一请求的多条记录分别补齐。
      const spans = new Map<string, { min: number; max: number }>();
      for (const record of records) {
        const durationMs = record.durationMs ?? null;
        const firstTokenMs = record.firstTokenMs ?? null;
        this.db
          .query(
            `INSERT INTO request_accounts
               (source_id, request_id, account_uuid, organization_uuid, session_id, model, occurred_at, received_at, duration_ms, first_token_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(source_id, request_id) DO UPDATE SET
               account_uuid = COALESCE(request_accounts.account_uuid, excluded.account_uuid),
               organization_uuid = COALESCE(request_accounts.organization_uuid, excluded.organization_uuid),
               session_id = COALESCE(request_accounts.session_id, excluded.session_id),
               model = COALESCE(request_accounts.model, excluded.model),
               occurred_at = COALESCE(request_accounts.occurred_at, excluded.occurred_at),
               duration_ms = COALESCE(request_accounts.duration_ms, excluded.duration_ms),
               first_token_ms = COALESCE(request_accounts.first_token_ms, excluded.first_token_ms)`,
          )
          .run(
            sourceId,
            record.requestId,
            record.accountUuid,
            record.organizationUuid,
            record.sessionId,
            record.model,
            record.occurredAt,
            receivedAt,
            durationMs,
            firstTokenMs,
          );
        stored += 1;
        const mapping = this.requestAccount(sourceId, record.requestId);
        if (
          mapping?.account_uuid &&
          mapping.session_id &&
          mapping.occurred_at
        ) {
          const atMs = Date.parse(mapping.occurred_at);
          if (standardIso(atMs) !== null) {
            const span = spans.get(mapping.session_id);
            if (span) {
              span.min = Math.min(span.min, atMs);
              span.max = Math.max(span.max, atMs);
            } else spans.set(mapping.session_id, { min: atMs, max: atMs });
          }
        }
        // 账户与耗时全为空时不会改变同一请求的用量，不必按请求 ID 扫描。
        if (!record.accountUuid && durationMs === null && firstTokenMs === null)
          continue;
        if (
          !mapping?.account_uuid &&
          mapping?.duration_ms == null &&
          mapping?.first_token_ms == null
        )
          continue;
        rewritten += this.rewriteRequestFacts(
          sourceId,
          record.requestId,
          mapping.account_uuid,
          mapping.organization_uuid,
          mapping.duration_ms,
          mapping.first_token_ms,
        );
      }
      rewritten += this.rewriteSessionBracketFacts(sourceId, spans);
      if (rewritten > 0) this.bumpRevision();
    })();
    this.expireRequestAccounts(receivedAt);
    return { stored, rewritten };
  }

  /**
   * 删除超过保留期的请求归属记录。归属结论已经写进用量事实，删除只影响尚未到达的历史
   * 重放。每小时最多执行一次；大量过期行按 rowid 分批，每批使用自己的小事务。
   */
  private expireRequestAccounts(now: string) {
    const parsed = Date.parse(now);
    const currentMs = Number.isFinite(parsed) ? parsed : Date.now();
    if (
      currentMs - this.lastRequestAccountCleanupMs <
      REQUEST_ACCOUNT_CLEANUP_INTERVAL_MS
    )
      return;
    // 先记节流时间，清理失败或没有过期行时也不在下一批写入里反复扫描。
    this.lastRequestAccountCleanupMs = currentMs;
    const cutoff = new Date(
      currentMs - REQUEST_ACCOUNT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    const count =
      this.db
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM request_accounts WHERE received_at < ?",
        )
        .get(cutoff)?.count ?? 0;
    if (count === 0) return;
    let removed = 0;
    try {
      if (count <= REQUEST_ACCOUNT_BULK_THRESHOLD) {
        removed = this.db.transaction(
          () =>
            this.db
              .query("DELETE FROM request_accounts WHERE received_at < ?")
              .run(cutoff).changes,
        )();
      } else {
        const removeBatch = this.db.query(
          `DELETE FROM request_accounts WHERE rowid IN (
             SELECT rowid FROM request_accounts WHERE received_at < ?
             ORDER BY rowid LIMIT ?
           )`,
        );
        while (true) {
          const batch = this.db.transaction(
            () => removeBatch.run(cutoff, REQUEST_ACCOUNT_DELETE_BATCH).changes,
          )();
          removed += batch;
          if (batch < REQUEST_ACCOUNT_DELETE_BATCH) break;
        }
      }
    } catch {
      // 维护性清理失败不能影响已经写入的用量或遥测，留到下一小时再试。
      return;
    }
    if (removed > 0) this.onRequestAccountsExpired?.(removed);
  }

  /**
   * 删除非当前价格表版本的估值。读取路径只使用当前价格表，缺少估值时按事实现场计算，
   * 所以旧版本金额可以丢弃；价格表本身继续保留，回滚后仍能重新算出旧结果。
   *
   * 每批一个事务，并在事务内临时插入变更日志抑制标记：旧估值删除不应制造几十万条
   * 无意义的索引变更。批与批之间让出事件循环，避免长时间占用主线程和写锁。
   */
  async pruneStaleValuations(): Promise<number> {
    const version = priceBookKey(this.book);
    let removed = 0;
    // 按 rowid 向前推进，每批只扫描上一批之后的行，总代价与表大小成正比。
    let after = 0;
    for (;;) {
      const batch = this.db.transaction(() => {
        this.db
          .query(
            "INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, '1')",
          )
          .run(CHANGE_LOG_SUPPRESSION_KEY);
        try {
          const rows = this.db
            .query<{ id: number }, [number, string, number]>(
              `SELECT rowid AS id FROM valuations
                WHERE rowid > ? AND version <> ?
                ORDER BY rowid LIMIT ?`,
            )
            .all(after, version, VALUATION_DELETE_BATCH);
          if (!rows.length) return 0;
          after = rows[rows.length - 1]!.id;
          return this.db
            .query(
              "DELETE FROM valuations WHERE rowid >= ? AND rowid <= ? AND version <> ?",
            )
            .run(rows[0]!.id, after, version).changes;
        } finally {
          this.db
            .query("DELETE FROM sync_state WHERE key=?")
            .run(CHANGE_LOG_SUPPRESSION_KEY);
        }
      })();
      removed += batch;
      if (batch < VALUATION_DELETE_BATCH) return removed;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /**
   * 删除报表索引和累计索引都已消费的变更记录。上界取 consumedThrough 与当前最大序号
   * 的较小值，并严格删除小于它的行：最大的一行始终保留，索引不会把空日志误判成
   * “账本被清空”并触发全量重建。游标落在现存最小序号之前的情况由索引侧检测并重建。
   */
  async pruneUsageChangeLog(consumedThrough: number): Promise<number> {
    if (!Number.isFinite(consumedThrough)) return 0;
    const max =
      this.db
        .query<{ sequence: number | null }, []>(
          "SELECT MAX(change_id) AS sequence FROM usage_change_log",
        )
        .get()?.sequence ?? null;
    if (max === null) return 0;
    const upper = Math.min(Math.floor(consumedThrough), max);
    if (upper <= 0) return 0;
    let removed = 0;
    for (;;) {
      const batch = this.db.transaction(
        () =>
          this.db
            .query(
              `DELETE FROM usage_change_log WHERE change_id IN (
                 SELECT change_id FROM usage_change_log
                  WHERE change_id < ?
                  ORDER BY change_id LIMIT ?
               )`,
            )
            .run(upper, CHANGE_LOG_DELETE_BATCH).changes,
      )();
      removed += batch;
      if (batch < CHANGE_LOG_DELETE_BATCH) return removed;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /** 变更日志现存的最小序号；游标落在它之前说明需要的变更已经被清理。 */
  reportUsageChangeFloor(): number | null {
    if (!this.hasReportChangeLog()) return null;
    const sequence = this.db
      .query<{ sequence: number | null }, []>(
        "SELECT MIN(change_id) AS sequence FROM usage_change_log",
      )
      .get()?.sequence;
    return sequence ?? null;
  }

  /**
   * OTEL 晚于用量到达时，新请求可能成为已存未归属用量的前或后邻居。只回查本批涉及的
   * 会话、且离本批合并后有效映射不超过一个窗口的未归属用量；窗口外的用量即使最近邻居
   * 变了也超出窗口，结论不变。
   * 调用方负责事务和 revision。
   */
  private rewriteSessionBracketFacts(
    sourceId: string,
    spans: ReadonlyMap<string, { min: number; max: number }>,
  ): number {
    // 查询边界收在四位年份范围内，极端时间不会让 toISOString 抛错回滚整批。到达年份
    // 边界时改用不带小数秒的前缀与 '~' 结尾：用量文本可能是 +00:00 偏移或省略毫秒，
    // 按文本比较会落在 .000Z 与 .999Z 之外；精确范围仍由下面的毫秒校验决定。
    const lowerBound = (ms: number) =>
      ms <= MIN_STANDARD_ISO_MS
        ? "0000-01-01T00:00:00"
        : new Date(ms).toISOString();
    const upperBound = (ms: number) =>
      ms >= MAX_STANDARD_ISO_MS
        ? "9999-12-31T23:59:59~"
        : new Date(ms).toISOString();
    let rewritten = 0;
    for (const [sessionId, span] of spans) {
      const rows = this.db
        .query<
          { external_id: string; payload: string },
          [string, string, string, string]
        >(
          `SELECT external_id, payload FROM usage_facts
            WHERE source_id=?
              AND json_extract(payload, '$.metadata.session_id')=?
              AND account_id='${UNATTRIBUTED_ACCOUNT}'
              AND occurred_at>=? AND occurred_at<=?`,
        )
        .all(
          sourceId,
          sessionId,
          lowerBound(
            span.min - SESSION_BRACKET_WINDOW_MS - OFFSET_TEXT_MARGIN_MS,
          ),
          upperBound(
            span.max + SESSION_BRACKET_WINDOW_MS + OFFSET_TEXT_MARGIN_MS,
          ),
        );
      for (const row of rows) {
        const fact = JSON.parse(row.payload) as UsageFact;
        const candidate = LedgerStore.bracketCandidate(fact);
        if (candidate !== sessionId) continue;
        const factMs = Date.parse(fact.occurredAt);
        if (
          standardIso(factMs) === null ||
          factMs < span.min - SESSION_BRACKET_WINDOW_MS ||
          factMs > span.max + SESSION_BRACKET_WINDOW_MS
        )
          continue;
        const inferred = this.sessionBracketAccount(
          sourceId,
          sessionId,
          fact.occurredAt,
        );
        if (!inferred) continue;
        this.ensureRequestAccount(
          sourceId,
          inferred.accountUuid,
          inferred.organizationUuid,
        );
        const next: UsageFact = {
          ...fact,
          accountExternalId: inferred.accountUuid,
          metadata: { ...fact.metadata, attribution: "session" },
        };
        this.db
          .query(
            "UPDATE usage_facts SET account_id=?, payload=? WHERE source_id=? AND external_id=?",
          )
          .run(
            inferred.accountUuid,
            JSON.stringify(next),
            sourceId,
            row.external_id,
          );
        rewritten += 1;
      }
    }
    return rewritten;
  }

  /** 请求先到、用量后到时由 writeFacts 覆盖；这里处理相反顺序。 */
  private rewriteRequestFacts(
    sourceId: string,
    requestId: string,
    accountUuid: string | null,
    organizationUuid: string | null,
    durationMs: number | null,
    firstTokenMs: number | null,
  ): number {
    const prefix = `${requestId}:`;
    // advisor 子事件的键是 `${requestId}:${messageId}:advisor:${n}`，同一前缀即可覆盖。
    // 用主键前缀范围而不是 substr，避免每次 OTEL 事件扫描该来源的全部历史事实。
    const rows = this.db
      .query<
        { external_id: string; account_id: string; payload: string },
        [string, string, string]
      >(
        "SELECT external_id, account_id, payload FROM usage_facts WHERE source_id=? AND external_id>=? AND external_id<?",
      )
      .all(sourceId, prefix, `${prefix}\u{ffff}`);
    let rewritten = 0;
    for (const row of rows) {
      // `nr:` 事件按会话与消息去重，没有请求 ID 可与 OTEL 对应。
      if (row.external_id.startsWith("nr:")) continue;
      let next = JSON.parse(row.payload) as UsageFact;
      let nextAccount = row.account_id;
      if (accountUuid && next.metadata.attribution !== "model") {
        // 账户相同时也要补上 otel 标记，否则请求归属记录过期后会退回传入的账户。
        nextAccount = accountUuid;
        next = {
          ...next,
          accountExternalId: accountUuid,
          metadata: { ...next.metadata, attribution: "otel" },
        };
      }
      next = LedgerStore.mergeFactTimings(next, durationMs, firstTokenMs);
      const payload = JSON.stringify(next);
      if (payload === row.payload && nextAccount === row.account_id) continue;
      if (accountUuid && next.metadata.attribution !== "model") {
        this.ensureRequestAccount(sourceId, accountUuid, organizationUuid);
      }
      this.db
        .query(
          "UPDATE usage_facts SET account_id=?, payload=? WHERE source_id=? AND external_id=?",
        )
        .run(nextAccount, payload, sourceId, row.external_id);
      rewritten += 1;
    }
    return rewritten;
  }

  private storedAccount(sourceId: string, externalId: string) {
    const row = this.db
      .query<{ payload: string }, [string, string]>(
        "SELECT payload FROM accounts WHERE source_id=? AND external_id=?",
      )
      .get(sourceId, externalId);
    return row ? (JSON.parse(row.payload) as SourceAccount) : null;
  }

  private warnCommandCode(
    event: CommandCodeWarning,
    sourceId: string,
    accountExternalId: string,
  ) {
    this.onCommandCodeWarning?.(event, { sourceId, accountExternalId });
  }

  /**
   * 推送批次中 Command Code 账户的守卫，调用方负责事务。普通用量一律照常入账，只决定：
   * 哪些账户条目跳过或改写（保留服务端套餐与主体摘要），哪些账户的额度跳过，以及首次绑定的主体摘要。
   *
   * 服务端托管账户：额度只由服务端写入；账户条目必须是 commandcode 平台，主体摘要不能与已绑定的不同。
   * 采集器托管账户：一旦绑定主体，带额度或套餐的批次必须附上同一摘要的账户条目，否则额度与套餐都跳过，
   * 防止离线期间改了组织或改了平台的旧额度混进同一账户。
   */
  private commandCodeIngestGuard(
    sourceId: string,
    batch: {
      accounts: readonly SourceAccount[];
      quotas: readonly QuotaFact[];
    },
  ) {
    const accounts = new Map<string, SourceAccount | "skip">();
    const skipQuotas = new Set<string>();
    const bind = new Map<string, string>();
    const managed = new Set<string>();
    const commandCode = new Set<string>();
    const incomingById = new Map<string, SourceAccount>();
    for (const account of batch.accounts)
      incomingById.set(account.externalId, account);
    const quotaIds = new Set(
      batch.quotas.map((quota) => quota.accountExternalId),
    );
    for (const id of new Set([...incomingById.keys(), ...quotaIds])) {
      const incoming = incomingById.get(id) ?? null;
      const existing = this.storedAccount(sourceId, id);
      const key = commandCodeIdentityStateKey(sourceId, id);
      const stateDigest = this.getState<string>(key);
      if (this.serverManagedQuotaAccounts.has(ref(sourceId, id))) {
        managed.add(id);
        skipQuotas.add(id);
        if (!incoming) continue;
        if (
          incoming.platform !== COMMAND_CODE_PLATFORM ||
          (existing !== null && existing.platform !== COMMAND_CODE_PLATFORM)
        ) {
          accounts.set(id, "skip");
          this.warnCommandCode(
            "command_code.account_platform_conflict",
            sourceId,
            id,
          );
          continue;
        }
        const bound = stateDigest ?? existing?.subjectKey ?? null;
        if (
          incoming.subjectKey !== null &&
          bound !== null &&
          incoming.subjectKey !== bound
        ) {
          accounts.set(id, "skip");
          this.warnCommandCode("command_code.identity_mismatch", sourceId, id);
          continue;
        }
        accounts.set(id, {
          ...incoming,
          plan: existing?.plan ?? null,
          subjectKey: existing?.subjectKey ?? null,
        });
        continue;
      }
      if (
        existing?.platform !== COMMAND_CODE_PLATFORM &&
        incoming?.platform !== COMMAND_CODE_PLATFORM &&
        stateDigest === null
      )
        continue;
      commandCode.add(id);
      const bound = stateDigest ?? existing?.subjectKey ?? null;
      const incomingDigest = isValidSha256SubjectKey(incoming?.subjectKey)
        ? incoming!.subjectKey
        : null;
      const hasQuotas = quotaIds.has(id);
      const planChange =
        incoming !== null &&
        incoming.plan !== null &&
        incoming.plan !== (existing?.plan ?? null);
      if (bound !== null) {
        // 已绑定主体的账户：改平台或换主体的资料一律不改写账户（纯用量批次也一样），额度跳过，用量照常。
        if (incoming && incoming.platform !== COMMAND_CODE_PLATFORM) {
          accounts.set(id, "skip");
          skipQuotas.add(id);
          this.warnCommandCode(
            "command_code.account_platform_conflict",
            sourceId,
            id,
          );
          continue;
        }
        if (
          incoming &&
          incoming.subjectKey !== null &&
          incoming.subjectKey !== bound
        ) {
          accounts.set(id, "skip");
          skipQuotas.add(id);
          this.warnCommandCode("command_code.identity_mismatch", sourceId, id);
          continue;
        }
        if (
          (hasQuotas || planChange) &&
          (incomingDigest === null || incomingDigest !== bound)
        ) {
          skipQuotas.add(id);
          this.warnCommandCode("command_code.identity_mismatch", sourceId, id);
          if (incoming)
            accounts.set(id, {
              ...incoming,
              plan: existing?.plan ?? null,
              subjectKey: existing?.subjectKey ?? bound,
            });
          continue;
        }
        if (stateDigest === null) bind.set(key, bound);
        if (incoming)
          accounts.set(id, {
            ...incoming,
            plan: incoming.plan ?? existing?.plan ?? null,
            subjectKey: incomingDigest ?? existing?.subjectKey ?? bound,
          });
        continue;
      }
      if (incomingDigest !== null) {
        bind.set(key, incomingDigest);
        continue;
      }
      // 尚未绑定主体时，不带摘要的 Command Code 额度无法证明来自哪个组织，不予写入。
      if (hasQuotas) {
        skipQuotas.add(id);
        this.warnCommandCode("command_code.identity_mismatch", sourceId, id);
      }
    }
    return { accounts, skipQuotas, bind, managed, commandCode };
  }

  /**
   * 服务端读取的 Command Code 额度在单一事务内落盘：账户已存在却不是 commandcode 平台、或主体摘要
   * 与已绑定的不同，整体拒绝；账户不存在时原子建户。首次绑定的主体摘要独立于套餐写入，
   * 没有 planId 时也落盘，且不把已知套餐改回未知。
   */
  saveProviderQuotaUpdate(
    update: {
      sourceId: string;
      accountExternalId: string;
      identityDigest: string;
      observedPlan: string | null;
      quotas: readonly QuotaFact[];
    },
    collectedAt: string,
  ): "saved" | "unchanged" | "platform_conflict" | "identity_mismatch" {
    const { sourceId, accountExternalId, identityDigest, observedPlan } =
      update;
    if (!isValidSha256SubjectKey(identityDigest))
      throw new Error("Invalid Command Code identity digest");
    for (const quota of update.quotas)
      if (
        quota.sourceId !== sourceId ||
        quota.accountExternalId !== accountExternalId
      )
        throw new Error("Provider quota targets a different account");
    return this.db.transaction(() => {
      const existing = this.storedAccount(sourceId, accountExternalId);
      if (existing && existing.platform !== COMMAND_CODE_PLATFORM) {
        this.warnCommandCode(
          "command_code.account_platform_conflict",
          sourceId,
          accountExternalId,
        );
        return "platform_conflict" as const;
      }
      const key = commandCodeIdentityStateKey(sourceId, accountExternalId);
      const bound = this.getState<string>(key) ?? existing?.subjectKey ?? null;
      if (bound !== null && bound !== identityDigest) {
        this.warnCommandCode(
          "command_code.identity_mismatch",
          sourceId,
          accountExternalId,
        );
        return "identity_mismatch" as const;
      }
      let changed = false;
      if (!existing) {
        changed = this.writeAccount(
          {
            sourceId,
            externalId: accountExternalId,
            name: "Command Code",
            platform: COMMAND_CODE_PLATFORM,
            kind: "subscription",
            plan: observedPlan,
            parentExternalId: null,
            subjectKey: identityDigest,
          },
          collectedAt,
        );
      } else {
        const nextPlan = observedPlan ?? existing.plan;
        const nextSubjectKey = existing.subjectKey ?? identityDigest;
        if (nextSubjectKey !== existing.subjectKey || observedPlan !== null)
          changed =
            this.writeAccount(
              { ...existing, plan: nextPlan, subjectKey: nextSubjectKey },
              collectedAt,
              true,
            ) || changed;
      }
      if (this.getState<string>(key) !== identityDigest)
        this.setState(key, identityDigest);
      changed = this.writeQuotas(update.quotas, collectedAt) || changed;
      if (changed) this.bumpRevision();
      return changed ? ("saved" as const) : ("unchanged" as const);
    })();
  }

  /** 额度采样不得早于已观察的套餐边界或已有快照；未来日期不能充当水位。 */
  /** anyPlanDifference：两个不同的非空套餐都算变化（细化或更笼统也算），用于直接观测的套餐。 */
  private isStalePlanChange(
    account: SourceAccount,
    sampledMs: number,
    nowMs: number,
    anyPlanDifference = false,
  ) {
    const priorRow = this.db
      .query<{ payload: string }, [string, string]>(
        "SELECT payload FROM accounts WHERE source_id=? AND external_id=?",
      )
      .get(account.sourceId, account.externalId);
    if (!priorRow) return false;
    const priorPlan = (JSON.parse(priorRow.payload) as SourceAccount).plan;
    const changed = anyPlanDifference
      ? priorPlan !== null &&
        account.plan !== null &&
        priorPlan !== account.plan
      : isPlanChange(priorPlan, account.plan);
    if (!changed) return false;
    const latestObservation = this.getState<QuotaPlanObservation[]>(
      quotaPlanHistoryKey(account.sourceId, account.externalId),
    )?.at(-1);
    const observedMs = latestObservation
      ? Date.parse(latestObservation.observedAt)
      : NaN;
    if (Number.isFinite(observedMs) && sampledMs <= observedMs) return true;
    const rows = this.db
      .query<{ sampled_at: string }, [string, string]>(
        "SELECT sampled_at FROM quota_snapshots WHERE source_id=? AND account_id=? AND sampled_at IS NOT NULL",
      )
      .all(account.sourceId, account.externalId);
    let latest = -Infinity;
    for (const row of rows) {
      const at = Date.parse(row.sampled_at);
      if (Number.isFinite(at) && at <= nowMs) latest = Math.max(latest, at);
    }
    return sampledMs <= latest;
  }

  /** 数据版本和事实同事务提交；相同页面重放不使报表缓存失效。 */
  revision(): number {
    return this.getState<number>("ledger:dataRevision") ?? 0;
  }

  /** 最近成功收到采集批次的时间，包含幂等重试；不代表用量发生时间或报表计算时间。 */
  lastIngestAt(): string | null {
    const rows = this.db
      .query<{ value: string }, []>(
        "SELECT value FROM sync_state WHERE key LIKE '%:ingest:last'",
      )
      .all();
    let latest: string | null = null;
    for (const row of rows) {
      const at: unknown = JSON.parse(row.value)?.at;
      if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) continue;
      if (latest === null || Date.parse(at) > Date.parse(latest)) latest = at;
    }
    return latest;
  }

  private bumpRevision() {
    const revision = this.revision() + 1;
    this.setState("ledger:dataRevision", revision);
    return revision;
  }

  private sourceAccounts(): SourceAccount[] {
    return this.db
      .query<{ payload: string }, []>(
        "SELECT payload FROM accounts ORDER BY source_id, external_id",
      )
      .all()
      .map((row) => JSON.parse(row.payload) as SourceAccount);
  }

  /**
   * 报表使用的账户资料。用户为 Claude 或 Google 账户指定的套餐覆盖上游套餐，指定套餐即说明是
   * 订阅账户；手动套餐只有这两个平台的取值，其他平台的账户不受影响。
   */
  accounts(): SourceAccount[] {
    const plans = this.accountPlans();
    return this.sourceAccounts().map((account) => {
      const plan = isManualPlanPlatform(account.platform)
        ? plans[ref(account.sourceId, account.externalId)]
        : undefined;
      return plan
        ? {
            ...account,
            plan,
            kind: account.kind === "unknown" ? "subscription" : account.kind,
          }
        : account;
    });
  }
  quotas(): StoredQuota[] {
    return this.storedQuotas(
      this.db
        .query<{ payload: string; collected_at: string }, []>(
          "SELECT payload, collected_at FROM quota_snapshots ORDER BY sampled_at, collected_at, rowid",
        )
        .all(),
    );
  }

  /**
   * 报表额度视图需要的快照，顺序与 quotas() 相同。每个来源账户窗口按最新读数截取，
   * 更早的历史不影响结果，跳过后读取量不随采样持续增长。时间按文本比较，
   * 非标准 UTC 格式的采样时间无法比较，所在窗口保留全部历史。
   */
  reportQuotas(now: string): StoredQuota[] {
    return filterReportQuotas(this.reportQuotaCandidates(now), now);
  }

  /**
   * 读取 now 时刻截取点之后的额度快照，连同各窗口的最新读数，供 selectReportQuotas 按
   * 不早于 now 的时刻再次截取。截取点只会随时间后移，同一账本版本内候选可以重复使用。
   */
  reportQuotaCandidates(now: string): ReportQuotaCandidates {
    const groups = this.db
      .query<
        {
          source_id: string;
          account_id: string;
          window: string;
          odd: number | null;
          payload: string | null;
        },
        [string]
      >(
        `
        WITH latest AS (
          SELECT source_id, account_id, window, MAX(sampled_at) AS sampled_at,
            SUM(sampled_at NOT GLOB ?1) AS odd
          FROM quota_snapshots GROUP BY source_id, account_id, window
        )
        SELECT l.source_id, l.account_id, l.window, l.odd, q.payload FROM latest l
        LEFT JOIN quota_snapshots q ON q.source_id=l.source_id AND q.account_id=l.account_id
          AND q.window=l.window AND q.sampled_at=l.sampled_at
      `,
      )
      .all(isoTimestampGlob);
    const windows = new Map<string, ReportQuotaWindow>();
    for (const group of groups) {
      const key = JSON.stringify([
        group.source_id,
        group.account_id,
        group.window,
      ]);
      let window = windows.get(key);
      if (!window) {
        window = {
          sourceId: group.source_id,
          accountId: group.account_id,
          window: group.window,
          comparable: !group.odd,
          latest: [],
        };
        windows.set(key, window);
      }
      if (group.payload)
        window.latest.push(JSON.parse(group.payload) as QuotaFact);
    }
    const bounds = reportQuotaBounds(windows, now);
    const rows = this.db
      .query<
        {
          source_id: string;
          account_id: string;
          window: string;
          sampled_at: string | null;
          payload: string;
          collected_at: string;
        },
        [string]
      >(
        `
          WITH bound AS (
            SELECT json_extract(value, '$[0]') AS source_id,
              json_extract(value, '$[1]') AS account_id,
              json_extract(value, '$[2]') AS window,
              json_extract(value, '$[3]') AS since
            FROM json_each(?)
          )
          SELECT q.source_id, q.account_id, q.window, q.sampled_at, q.payload, q.collected_at
          FROM bound b
          JOIN quota_snapshots q ON q.source_id=b.source_id AND q.account_id=b.account_id
            AND q.window=b.window AND (q.sampled_at IS NULL OR q.sampled_at >= b.since)
          ORDER BY q.sampled_at, q.collected_at, q.rowid
        `,
      )
      .all(
        JSON.stringify(
          [...windows.values()].map((window) => [
            window.sourceId,
            window.accountId,
            window.window,
            bounds.get(window)!,
          ]),
        ),
      );
    const quotas = this.storedQuotas(rows);
    return {
      now,
      windows,
      rows: rows.map((row, index) => ({
        window: windows.get(
          JSON.stringify([row.source_id, row.account_id, row.window]),
        )!,
        sampledAt: row.sampled_at,
        quota: quotas[index]!,
      })),
    };
  }

  /**
   * 用户指定的套餐只填补未知的套餐观测，不改写已知套餐，也不新增观测：
   * 补上标签不构成套餐变化，额度预估继续使用全部读数；真实的套餐变化仍以上游观测为准。
   */
  private storedQuotas(
    rows: readonly { payload: string; collected_at: string }[],
  ): StoredQuota[] {
    const histories = new Map<string, QuotaPlanObservation[] | null>();
    const plans = this.accountPlans();
    // 合并后界面在目标账户上设置套餐，被合并账户的额度历史也按目标的设置补全。
    const root = Object.keys(plans).length
      ? createAccountResolver(this.sourceAccounts(), this.accountMerges())
      : null;
    return rows.map((row) => {
      const fact = JSON.parse(row.payload) as QuotaFact;
      const key = quotaPlanHistoryKey(fact.sourceId, fact.accountExternalId);
      if (!histories.has(key)) {
        const history = this.getState<QuotaPlanObservation[]>(key);
        const plan = root
          ? (plans[ref(fact.sourceId, fact.accountExternalId)] ??
            plans[root(fact.sourceId, fact.accountExternalId)])
          : undefined;
        histories.set(
          key,
          history && plan
            ? history.map((entry) =>
                entry.plan === null ? { ...entry, plan } : entry,
              )
            : history,
        );
      }
      const planHistory = histories.get(key);
      return {
        fact,
        collectedAt: row.collected_at,
        ...(planHistory ? { planHistory } : {}),
      };
    });
  }

  /** 返回已落盘的来源事实数量；不把额度快照或本地估值重复计入。 */
  countUsage(sourceId: string): number {
    const row = this.db
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM usage_facts WHERE source_id=?",
      )
      .get(sourceId);
    return row?.count ?? 0;
  }

  /** 时间下界包含周期起点；缺少新价格版本时读取估值，不覆盖已有版本账单。 */
  usage(from?: string, to?: string): StoredUsage[] {
    let openAiSubscriptions:
      ReadonlyMap<string, { sourceId: string; externalId: string }> | undefined;
    return this.db
      .query<
        { payload: string; valuation: string | null },
        [string, string, string]
      >(
        `SELECT u.payload, v.payload AS valuation FROM usage_facts u LEFT JOIN valuations v ON v.source_id=u.source_id AND v.external_id=u.external_id AND v.version=? WHERE u.occurred_at>=? AND u.occurred_at<=? ORDER BY u.occurred_at DESC, u.external_id DESC`,
      )
      .all(priceBookKey(this.book), from ?? "", to ?? "9999")
      .map((row) => {
        const fact = JSON.parse(row.payload) as UsageFact;
        return {
          fact,
          valuation: row.valuation
            ? (JSON.parse(row.valuation) as Valuation)
            : valueUsage(
                withSub2ApiImageUsage(fact),
                this.book,
                this.valuationContextFor(
                  fact,
                  (openAiSubscriptions ??=
                    this.openAiSubscriptionSourceAccounts()),
                ),
              ),
        };
      });
  }

  /** 初次构建派生索引逐行解析，调用者在只读事务内消费以固定事实与游标边界。 */
  *reportUsages(): Generator<StoredUsage> {
    let openAiSubscriptions:
      ReadonlyMap<string, { sourceId: string; externalId: string }> | undefined;
    const statement = this.db.prepare<
      { payload: string; valuation: string | null },
      [string]
    >(
      `
      SELECT u.payload, v.payload AS valuation FROM usage_facts u
      LEFT JOIN valuations v ON v.source_id=u.source_id AND v.external_id=u.external_id AND v.version=?
      ORDER BY u.source_id, u.external_id
    `,
    );
    try {
      for (const row of statement.iterate(priceBookKey(this.book))) {
        if (!row.valuation)
          openAiSubscriptions ??= this.openAiSubscriptionSourceAccounts();
        yield this.storedUsage(row, openAiSubscriptions);
      }
    } finally {
      statement.finalize();
    }
  }

  private storedUsage(
    row: {
      payload: string;
      valuation: string | null;
    },
    openAiSubscriptions?: ReadonlyMap<
      string,
      { sourceId: string; externalId: string }
    >,
  ): StoredUsage {
    const fact = JSON.parse(row.payload) as UsageFact;
    return {
      fact,
      valuation: row.valuation
        ? (JSON.parse(row.valuation) as Valuation)
        : valueUsage(
            withSub2ApiImageUsage(fact),
            this.book,
            this.valuationContextFor(
              fact,
              openAiSubscriptions ?? this.openAiSubscriptionSourceAccounts(),
            ),
          ),
    };
  }

  /** 同一事实的多次变更合并为最终状态，包含估值修订与删除，不依赖来源自增 ID。 */
  storedUsageChanges(afterSequence: number): StoredUsageChanges {
    const stream = this.storedUsageChangeStream(afterSequence);
    return { ...stream, changes: [...stream.changes] };
  }

  /** 变更身份由 SQL 合并，最终事实逐行解码；调用者负责来源快照事务。 */
  storedUsageChangeStream(afterSequence: number): StoredUsageChangeStream {
    if (!this.hasReportChangeLog())
      return { tracked: false, lastSequence: 0, changes: [] };
    const state = this.reportUsageChangeState();
    // 中断迭代会结束底层语句；流独占 prepare 句柄，不能污染 db.query 的复用缓存。
    const statement = this.db.prepare<
      {
        source_id: string;
        external_id: string;
        payload: string | null;
        valuation: string | null;
      },
      [number, number, string]
    >(
      `
      WITH changed AS (
        SELECT source_id, external_id FROM usage_change_log WHERE change_id>? AND change_id<=?
        GROUP BY source_id, external_id
      )
      SELECT c.source_id, c.external_id, u.payload, v.payload AS valuation
      FROM changed c LEFT JOIN usage_facts u ON u.source_id=c.source_id AND u.external_id=c.external_id
      LEFT JOIN valuations v ON v.source_id=c.source_id AND v.external_id=c.external_id AND v.version=?
    `,
    );
    const store = this;
    return {
      ...state,
      changes: (function* () {
        let openAiSubscriptions:
          | ReadonlyMap<string, { sourceId: string; externalId: string }>
          | undefined;
        try {
          for (const row of statement.iterate(
            afterSequence,
            state.lastSequence,
            priceBookKey(store.book),
          )) {
            if (row.payload !== null && !row.valuation)
              openAiSubscriptions ??= store.openAiSubscriptionSourceAccounts();
            yield {
              sourceId: row.source_id,
              externalId: row.external_id,
              usage:
                row.payload === null
                  ? null
                  : store.storedUsage(
                      {
                        payload: row.payload,
                        valuation: row.valuation,
                      },
                      openAiSubscriptions,
                    ),
            };
          }
        } finally {
          statement.finalize();
        }
      })(),
    };
  }

  private hasReportChangeLog() {
    if (this.reportChangeLogAvailable !== undefined)
      return this.reportChangeLogAvailable;
    this.reportChangeLogAvailable = Boolean(
      this.db
        .query<{ name: string }, [string]>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
        )
        .get("usage_change_log"),
    );
    return this.reportChangeLogAvailable;
  }

  private reportMetricFromRow(
    row: ReportMetricRow,
    openAiSubscriptions?: ReadonlyMap<
      string,
      { sourceId: string; externalId: string }
    >,
  ): ReportUsageMetric {
    let usd = reportAmount(row.usd);
    // 自定义价格版本可能还没有为历史事实落盘估值，只解析这条缺失估值的事实。
    if (!row.has_valuation && row.payload) {
      const fact = JSON.parse(row.payload) as UsageFact;
      const valuation = valueUsage(
        withSub2ApiImageUsage(fact),
        this.book,
        this.valuationContextFor(
          fact,
          openAiSubscriptions ?? this.openAiSubscriptionSourceAccounts(),
        ),
      );
      usd = valuation.usd.amount;
    }
    return {
      sourceId: row.source_id,
      externalId: row.external_id,
      occurredAt: row.occurred_at,
      input: reportToken(row.input),
      cacheRead: reportToken(row.cache_read),
      cacheWrite: reportToken(row.cache_write),
      output: reportToken(row.output),
      usd,
    };
  }

  private reportMetricSelect(
    source = "u.source_id",
    external = "u.external_id",
  ) {
    return `
      ${source} AS source_id,
      ${external} AS external_id,
      u.occurred_at,
      CASE WHEN u.source_id IS NOT NULL AND v.source_id IS NULL
        THEN u.payload ELSE NULL END AS payload,
      json_extract(u.payload, '$.tokens.input') AS input,
      json_extract(u.payload, '$.tokens.cacheRead') AS cache_read,
      json_extract(u.payload, '$.tokens.cacheWrite') AS cache_write,
      json_extract(u.payload, '$.tokens.output') AS output,
      json_extract(v.payload, '$.usd.amount') AS usd,
      CASE WHEN u.source_id IS NOT NULL THEN 1 ELSE 0 END AS has_fact,
      CASE WHEN v.source_id IS NOT NULL THEN 1 ELSE 0 END AS has_valuation`;
  }

  /** 首次建立全历史指标时只提取 primitive，不把每行事实 JSON 解析成领域对象。 */
  reportUsageMetrics(): ReportUsageMetric[] {
    return [...this.reportUsageMetricStream()];
  }

  /** 计量行按来源快照逐条返回，允许累计索引边读取边累加和落盘。 */
  *reportUsageMetricStream(): Generator<ReportUsageMetric> {
    let openAiSubscriptions:
      ReadonlyMap<string, { sourceId: string; externalId: string }> | undefined;
    const version = priceBookKey(this.book);
    const statement = this.db.prepare<ReportMetricRow, [string]>(
      `SELECT ${this.reportMetricSelect()}
         FROM usage_facts u
         LEFT JOIN valuations v
           ON v.source_id=u.source_id
          AND v.external_id=u.external_id
          AND v.version=?
         ORDER BY u.occurred_at, u.source_id, u.external_id`,
    );
    try {
      for (const row of statement.iterate(version)) {
        if (!row.has_valuation && row.payload)
          openAiSubscriptions ??= this.openAiSubscriptionSourceAccounts();
        yield this.reportMetricFromRow(row, openAiSubscriptions);
      }
    } finally {
      statement.finalize();
    }
  }

  /** 使用 SQLite 跨连接版本号校验账本是否改变，不扫描或解析 payload。 */
  reportFingerprint() {
    const row = this.db
      .query<{ data_version: number }, []>("PRAGMA data_version")
      .get();
    return String(row?.data_version ?? 0);
  }

  /** 返回变更日志是否可用及当前游标，不扫描事实或估值内容。 */
  reportUsageChangeState(): Pick<
    ReportUsageChanges,
    "tracked" | "lastSequence"
  > {
    if (!this.hasReportChangeLog()) return { tracked: false, lastSequence: 0 };
    const sequence = this.db
      .query<{ sequence: number | null }, []>(
        "SELECT MAX(change_id) AS sequence FROM usage_change_log",
      )
      .get()?.sequence;
    return { tracked: true, lastSequence: sequence ?? 0 };
  }

  /** 返回上次序号之后每个事实的最终状态，修正可先移除旧指标再写入新指标。 */
  reportUsageChanges(afterSequence: number): ReportUsageChanges {
    const stream = this.reportUsageChangeStream(afterSequence);
    return { ...stream, changes: [...stream.changes] };
  }

  /** 检查点先固定，调用者在来源事务内消费指标流和提交派生索引。 */
  reportUsageChangeStream(afterSequence: number): ReportUsageChangeStream {
    if (!this.hasReportChangeLog())
      return { tracked: false, lastSequence: 0, changes: [] };
    const state = this.reportUsageChangeState();
    const statement = this.db.prepare<
      ReportChangeRow,
      [number, number, string]
    >(
      `WITH changed AS (
           SELECT source_id, external_id, MAX(change_id) AS change_id
           FROM usage_change_log
           WHERE change_id>? AND change_id<=?
           GROUP BY source_id, external_id
         )
         SELECT changed.change_id,
                ${this.reportMetricSelect(
                  "changed.source_id",
                  "changed.external_id",
                )}
         FROM changed
         LEFT JOIN usage_facts u
           ON u.source_id=changed.source_id
          AND u.external_id=changed.external_id
         LEFT JOIN valuations v
           ON v.source_id=u.source_id
          AND v.external_id=u.external_id
          AND v.version=?
         ORDER BY changed.change_id`,
    );
    const store = this;
    return {
      ...state,
      changes: (function* () {
        let openAiSubscriptions:
          | ReadonlyMap<string, { sourceId: string; externalId: string }>
          | undefined;
        try {
          for (const row of statement.iterate(
            afterSequence,
            state.lastSequence,
            priceBookKey(store.book),
          )) {
            if (row.has_fact && !row.has_valuation && row.payload)
              openAiSubscriptions ??= store.openAiSubscriptionSourceAccounts();
            yield {
              sequence: row.change_id,
              sourceId: row.source_id,
              externalId: row.external_id,
              metric: row.has_fact
                ? store.reportMetricFromRow(row, openAiSubscriptions)
                : null,
            };
          }
        } finally {
          statement.finalize();
        }
      })(),
    };
  }

  /**
   * 按来源查询服务端的真实归属异常残留（排除已被用户隐藏、归档或合并到其他账户的条目）：
   * - otherModels：全量归入 other-models 的记录，按模型聚合取前 20；
   * - unattributed24h：最近 24 小时且已超过 30 秒暂扣期的未归属记录，按模型聚合取前 20。
   */
  sourceAttributionIssues(sourceId: string, nowIso: string): AttributionIssues {
    const nowMs = Date.parse(nowIso);
    const currentMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const sinceIso = new Date(currentMs - 24 * 60 * 60 * 1000).toISOString();
    const holdCutoffIso = new Date(currentMs - 30_000).toISOString();
    const root = createAccountResolver(
      this.sourceAccounts(),
      this.accountMerges(),
    );
    const excluded = new Set([
      ...this.archivedAccounts(),
      ...this.hiddenAccounts(),
    ]);
    const isSuppressed = (externalId: string) => {
      const accountRef = ref(sourceId, externalId);
      const resolved = root(sourceId, externalId);
      return resolved !== accountRef || excluded.has(resolved);
    };

    const otherModels = isSuppressed("other-models")
      ? []
      : this.db
          .query<AttributionIssueEntry, [string]>(
            `SELECT json_extract(payload, '$.model') AS model,
                    COUNT(*) AS count,
                    MAX(occurred_at) AS latestAt
             FROM usage_facts
             WHERE source_id = ? AND account_id = 'other-models'
             GROUP BY model
             ORDER BY count DESC, latestAt DESC, model ASC
             LIMIT 20`,
          )
          .all(sourceId);

    const unattributed24h = isSuppressed(UNATTRIBUTED_ACCOUNT)
      ? []
      : this.db
          .query<AttributionIssueEntry, [string, string, string, string]>(
            `SELECT json_extract(payload, '$.model') AS model,
                    COUNT(*) AS count,
                    MAX(occurred_at) AS latestAt
             FROM usage_facts
             WHERE source_id = ?
               AND account_id = ?
               AND occurred_at >= ?
               AND occurred_at <= ?
             GROUP BY model
             ORDER BY count DESC, latestAt DESC, model ASC
             LIMIT 20`,
          )
          .all(sourceId, UNATTRIBUTED_ACCOUNT, sinceIso, holdCutoffIso);

    return { otherModels, unattributed24h };
  }

  close() {
    this.db.close();
  }
}
