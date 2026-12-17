import Decimal from "decimal.js";
import type { LedgerView } from "./ledger-view";
import type {
  AccountCredits,
  AccountLifetime,
  AccountWindow,
  LedgerAccount,
} from "./report";

/**
 * 采集器用写入密钥读取的额度与今日用量摘要，供本机会话与原生菜单栏应用展示。
 * 不含邮箱或请求明细；归档、隐藏、别名与共享标记按网页同样的规则在服务端应用。
 */
export const QUOTA_SUMMARY_PATH = "/api/collector/v1/quota-summary";
export const COLLECTOR_ACCOUNT_DISPLAY_PATH =
  "/api/collector/v1/account-display";
export const QUOTA_SUMMARY_SCHEMA_VERSION = 1;

const windowKeys = [
  "fiveHour",
  "sevenDay",
  "sevenDayFable",
  "fiveHourThirdParty",
  "sevenDayThirdParty",
  "monthly",
] as const;
export type QuotaSummaryWindowKey = (typeof windowKeys)[number];

export interface QuotaSummaryWindow {
  percent: number | null;
  resetsAt: string | null;
  sampledAt: string | null;
  state: "active" | "expired" | "unknown";
  /** 本周期剩余部分按当前花费速度折算的金额；没有金额推算的 5 小时窗口（第三方池除外）、已到期或未计价的窗口为 null。 */
  remaining: { usd: string | null };
  /** 当前周期起点；周期未知或已过期时为 null。 */
  startsAt?: string | null;
  stale?: boolean;
  periodUsd?: string | null;
  periodRequests?: number | null;
  periodTokens?: number | null;
  periodCacheRate?: number | null;
  estimate?: AccountWindow["estimate"];
  forecast?: AccountWindow["forecast"];
  // TEMP(quota-drift): 百分比由采样后新增消费推算时透传 true，前端仅显示 `~` 标记。
  estimated?: boolean;
}

/** 单账户的当日与全历史累计用量，供无额度窗口的账户在菜单栏展示。 */
export interface QuotaSummaryAccountUsage {
  today?: AccountLifetime;
  lifetime?: AccountLifetime;
}

export interface QuotaSummaryAccount {
  id: string;
  name: string;
  plan: string;
  platform: string | null;
  kind?: LedgerAccount["kind"];
  shared?: boolean;
  sampledAt?: string | null;
  /** 合并到该账户的全部来源账户，格式同 id，本机用它找到自己登录的账户。 */
  members: string[];
  windows: Partial<Record<QuotaSummaryWindowKey, QuotaSummaryWindow>>;
  /** 上游账户额外 Credits 余额（例如 Codex）；无可用余额时省略。 */
  credits?: AccountCredits;
  /** 账户当日与全历史累计用量；未提供时省略。 */
  usage?: QuotaSummaryAccountUsage;
}

/** 上海自然日（Asia/Shanghai）的当日累计摘要；缺值保持 null，绝不补零。 */
export interface QuotaSummaryToday {
  date: string;
  usd: string | null;
  incompleteUsd: number;
  tokens: number | null;
  incompleteTokens: number;
  requests: number;
  cacheRate: number | null;
}

export interface QuotaSummaryReportStatus {
  refreshing: boolean;
  rebuilding?: boolean;
  lastError: { kind: string; code?: string } | null;
}

export interface AttributionIssueEntry {
  model: string;
  count: number;
  latestAt: string;
}

export interface AttributionIssues {
  otherModels: AttributionIssueEntry[];
  unattributed24h: AttributionIssueEntry[];
}

export interface QuotaSummary {
  schemaVersion: typeof QUOTA_SUMMARY_SCHEMA_VERSION;
  asOf: string;
  /** 报表视图自身的计算时刻；与响应生成时刻 asOf 区分，便于端侧识别刷新延迟。 */
  reportAsOf?: string;
  reportStatus?: QuotaSummaryReportStatus;
  today?: QuotaSummaryToday;
  /** 服务端统一保存的账户展示顺序（稳定账户 ID 列表）；accounts 已按此排序。 */
  order?: string[];
  /** 服务端统一保存的按平台分组展示偏好。 */
  grouping?: boolean;
  /** 当前来源在服务端的归属异常摘要（存在异常时填充，向后兼容）。 */
  attributionIssues?: AttributionIssues;
  accounts: QuotaSummaryAccount[];
}

export interface QuotaSummaryOptions {
  reportAsOf?: string;
  reportStatus?: QuotaSummaryReportStatus;
  today?: QuotaSummaryToday;
  accountToday?: Readonly<Record<string, AccountLifetime>>;
  order?: readonly string[];
  grouping?: boolean;
  attributionIssues?: AttributionIssues;
}

export interface AccountDisplayState {
  archived: readonly string[];
  hidden: readonly string[];
  aliases: Readonly<Record<string, string>>;
}

function remainingUsd(window: AccountWindow) {
  const estimate = window.estimate?.usd ?? null;
  const spent = window.periodUsd;
  if (estimate === null || spent === null || spent === undefined) return null;
  return Decimal.max(new Decimal(estimate).sub(spent), 0).toString();
}

function hasQuotaOrCredits(account: LedgerAccount): boolean {
  if (
    account.fiveHour ||
    account.sevenDay ||
    account.sevenDayFable ||
    account.fiveHourThirdParty ||
    account.sevenDayThirdParty ||
    account.monthly
  ) {
    return true;
  }
  const credits = account.credits;
  return Boolean(
    credits &&
    (credits.unlimited || (credits.hasCredits && credits.balance !== null)),
  );
}

/** 从上海自然日的报表视图提取今日累计摘要，全未计价时保留 usd 为 null，无请求时为 0。 */
export function buildTodaySummary(
  date: string,
  view: LedgerView["view"],
): QuotaSummaryToday {
  if (view.count === 0) {
    return {
      date,
      usd: "0",
      incompleteUsd: 0,
      tokens: 0,
      incompleteTokens: 0,
      requests: 0,
      cacheRate: null,
    };
  }
  return {
    date,
    usd: view.usdSummary.hasKnown ? String(view.usdSummary.value) : null,
    incompleteUsd: view.usdSummary.incompleteRows,
    tokens: view.tokenSummary.hasKnown ? view.tokenSummary.value : null,
    incompleteTokens: view.tokenSummary.incompleteRows,
    requests: view.count,
    cacheRate: view.cacheRate,
  };
}

export function buildQuotaSummary(
  asOf: string,
  accounts: readonly LedgerAccount[],
  display: AccountDisplayState,
  members: Readonly<Record<string, readonly string[]>>,
  options?: QuotaSummaryOptions,
): QuotaSummary {
  const excluded = new Set([...display.archived, ...display.hidden]);
  const mappedAccounts = accounts
    .filter(
      (account) =>
        (account.kind === "subscription" || hasQuotaOrCredits(account)) &&
        !excluded.has(account.id),
    )
    .map((account) => {
      const windows: QuotaSummaryAccount["windows"] = {};
      for (const key of windowKeys) {
        const window = account[key];
        if (!window) continue;
        windows[key] = {
          percent: window.percent,
          resetsAt: window.resetsAt,
          sampledAt: window.sampledAt ?? null,
          state: window.state ?? "unknown",
          remaining: {
            usd: remainingUsd(window),
          },
          ...(window.startsAt !== undefined
            ? { startsAt: window.startsAt }
            : {}),
          ...(window.stale !== undefined ? { stale: window.stale } : {}),
          ...(window.periodUsd !== undefined
            ? { periodUsd: window.periodUsd }
            : {}),
          ...(window.periodRequests !== undefined
            ? { periodRequests: window.periodRequests }
            : {}),
          ...(window.periodTokens !== undefined
            ? { periodTokens: window.periodTokens }
            : {}),
          ...(window.periodCacheRate !== undefined
            ? { periodCacheRate: window.periodCacheRate }
            : {}),
          ...(window.estimate !== undefined
            ? { estimate: window.estimate }
            : {}),
          ...(window.forecast !== undefined
            ? { forecast: window.forecast }
            : {}),
          // TEMP(quota-drift): 仅活跃窗口透传漂移估算标记，过期或未知窗口不带标记。
          ...(window.state === "active" && window.estimated
            ? { estimated: true }
            : {}),
        };
      }
      const todayUsage = options?.accountToday?.[account.id];
      const lifetimeUsage = account.lifetime;
      const usage: QuotaSummaryAccountUsage | undefined =
        todayUsage || lifetimeUsage
          ? {
              ...(todayUsage ? { today: todayUsage } : {}),
              ...(lifetimeUsage ? { lifetime: lifetimeUsage } : {}),
            }
          : undefined;
      return {
        id: account.id,
        name: display.aliases[account.id] ?? account.name,
        plan: account.plan,
        platform: account.platform ?? null,
        kind: account.kind,
        ...(account.shared ? { shared: true } : {}),
        ...(account.sampledAt !== undefined
          ? { sampledAt: account.sampledAt }
          : {}),
        members: [...(members[account.id] ?? [account.id])],
        windows,
        ...(account.credits ? { credits: account.credits } : {}),
        ...(usage ? { usage } : {}),
      };
    });

  const order = options?.order;
  if (order && order.length > 0) {
    const rank = new Map(order.map((id, index) => [id, index]));
    mappedAccounts.sort(
      (a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity),
    );
  }

  const issues = options?.attributionIssues;
  const hasAttributionIssues = Boolean(
    issues &&
    (issues.otherModels.length > 0 || issues.unattributed24h.length > 0),
  );

  return {
    schemaVersion: QUOTA_SUMMARY_SCHEMA_VERSION,
    asOf,
    ...(options?.reportAsOf !== undefined
      ? { reportAsOf: options.reportAsOf }
      : {}),
    ...(options?.reportStatus !== undefined
      ? { reportStatus: options.reportStatus }
      : {}),
    ...(options?.today !== undefined ? { today: options.today } : {}),
    ...(order !== undefined ? { order: [...order] } : {}),
    ...(options?.grouping !== undefined ? { grouping: options.grouping } : {}),
    ...(hasAttributionIssues ? { attributionIssues: issues } : {}),
    accounts: mappedAccounts,
  };
}
