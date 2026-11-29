import Decimal from "decimal.js";
import type { SourceAccount, UsageFact } from "../domain/connector";
import {
  accountCreditsView,
  hasThirdPartyPool,
  quotaView,
  type QuotaChargeReader,
  type QuotaViewOptions,
} from "../domain/quota";
import { priceBookKey } from "../domain/pricing";
import { reportBounds, type DateRange } from "../shared/date-range";
import type {
  AccountWindow,
  LedgerAccount,
  LedgerRecord,
  LedgerRecordDetails,
  LedgerSnapshot,
  UsdBasis,
} from "../shared/report";
import type { LedgerStore, StoredUsage } from "../storage/ledger";
import type { SyncRunner } from "./sync";
import {
  createAccountResolver,
  ref,
  type AccountResolver,
} from "../domain/account-merge";
export { createAccountResolver, ref } from "../domain/account-merge";
export type { AccountResolver } from "../domain/account-merge";

const DAY_MS = 86_400_000;

const SHARED_REFERENCE_WINDOWS = [
  "sevenDay",
  "sevenDayThirdParty",
  "sevenDayFable",
  "monthly",
] as const;

function medianDecimal(values: Decimal[]): string | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a.cmp(b));
  const mid = Math.floor(sorted.length / 2);
  const picked =
    sorted.length % 2 === 1
      ? sorted[mid]!
      : sorted[mid - 1]!.add(sorted[mid]!).div(2);
  return picked.toString();
}

/**
 * 共享账户因存在未采集的外部设备消费，不能用本机消费除以全账号百分比外推整周金额；
 * 若本账本存在同平台、同套餐的独享账户且该窗口有有效整周期估算，则取独享同行的中位数作为参考整周估值
 * （标为 method="plan-reference"，剩余金额在 quota-summary 与详情抽屉里按上游真实剩余百分比折算）。
 */
function applySharedPlanReferences<T extends LedgerAccount>(
  accounts: T[],
): T[] {
  const hasShared = accounts.some((account) => account.shared);
  if (!hasShared) return accounts;
  const buckets = new Map<string, { usd: Decimal[]; credits: Decimal[] }>();
  const keyOf = (
    platform: string | undefined,
    plan: string | undefined,
    windowKey: string,
  ) =>
    platform && platform !== "unknown" && plan && plan !== "未提供"
      ? `${platform.toLowerCase()}\0${plan.toLowerCase()}\0${windowKey}`
      : null;

  for (const account of accounts) {
    if (account.shared) continue;
    for (const windowKey of SHARED_REFERENCE_WINDOWS) {
      const win = account[windowKey];
      if (!win || win.state !== "active" || win.estimate?.reason !== "eligible")
        continue;
      const bucketKey = keyOf(account.platform, account.plan, windowKey);
      if (!bucketKey) continue;
      let bucket = buckets.get(bucketKey);
      if (!bucket) {
        bucket = { usd: [], credits: [] };
        buckets.set(bucketKey, bucket);
      }
      if (win.estimate.usd !== null)
        bucket.usd.push(new Decimal(win.estimate.usd));
      if (win.estimate.credits !== null)
        bucket.credits.push(new Decimal(win.estimate.credits));
    }
  }
  if (!buckets.size) return accounts;

  return accounts.map((account) => {
    if (!account.shared) return account;
    let updated: T | null = null;
    for (const windowKey of SHARED_REFERENCE_WINDOWS) {
      const win = account[windowKey];
      if (!win || win.state !== "active" || win.percent === null) continue;
      const bucketKey = keyOf(account.platform, account.plan, windowKey);
      if (!bucketKey) continue;
      const bucket = buckets.get(bucketKey);
      if (!bucket) continue;
      const usd = medianDecimal(bucket.usd);
      const credits = medianDecimal(bucket.credits);
      if (usd === null && credits === null) continue;
      const patched: AccountWindow = {
        ...win,
        estimate: {
          usd,
          credits,
          deltaPercent: null,
          methods: {
            usd: usd !== null ? "plan-reference" : null,
            credits: credits !== null ? "plan-reference" : null,
          },
          reason: "eligible",
        },
      };
      updated = { ...(updated ?? account), [windowKey]: patched };
    }
    return updated ?? account;
  });
}

/**
 * Command Code 的百分比是按已用量与上限换算的小数，不是四舍五入整数；账单周期的百分比随充值真实下降，
 * 剩余额度的换算也不是固定上限，因此月窗不外推整周期额度。其他平台沿用默认规则。
 */
export function quotaViewOptions(
  platform: string,
  window: "short" | "monthly",
): QuotaViewOptions {
  if (platform !== "commandcode") return {};
  return window === "monthly"
    ? { allowPercentDrop: true, disableEstimate: true, roundedPercent: false }
    : { roundedPercent: false };
}

function metadataText(
  metadata: UsageFact["metadata"],
  key: string,
): string | null {
  const value = metadata[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function metadataNumber(
  metadata: UsageFact["metadata"],
  key: string,
): number | null {
  const value = metadata[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function metadataBoolean(
  metadata: UsageFact["metadata"],
  key: string,
): boolean | null {
  const value = metadata[key];
  return typeof value === "boolean" ? value : null;
}

function requestDetails(fact: UsageFact): LedgerRecordDetails {
  const requestedModel = metadataText(fact.metadata, "requested_model");
  const storedModel = metadataText(fact.metadata, "stored_model");
  // requested/stored 是旧事实里可识别的请求证据；fact.model 只作兼容回退，不能证明原始请求值。
  return {
    requestedModel: requestedModel ?? storedModel ?? fact.model,
    sentModel: fact.upstreamModel ?? fact.model,
    responseModel: metadataText(fact.metadata, "upstream_response_model"),
    responseModelMismatch: metadataBoolean(
      fact.metadata,
      "upstream_model_mismatch",
    ),
    requestedReasoningEffort: metadataText(
      fact.metadata,
      "requested_reasoning_effort",
    ),
    reasoningEffort: metadataText(fact.metadata, "reasoning_effort"),
    durationMs: metadataNumber(fact.metadata, "duration_ms"),
    firstTokenMs: metadataNumber(fact.metadata, "first_token_ms"),
  };
}

/** 将已保存事实转换为报表记录，确保所有 USD 口径共享同一详情映射。 */
export function toLedgerRecord(
  row: StoredUsage,
  root: AccountResolver,
  usdBasis: UsdBasis = "subscription",
): LedgerRecord {
  const { fact } = row;
  const valuation = {
    ...row.valuation,
    usdBasis,
    usd:
      usdBasis === "api" ? row.valuation.apiUsd : row.valuation.subscriptionUsd,
  };
  return {
    id: ref(fact.sourceId, fact.externalId),
    sourceId: fact.sourceId,
    sourceRecordId: fact.externalId,
    occurredAt: fact.occurredAt,
    accountId: root(fact.sourceId, fact.accountExternalId),
    model: fact.model,
    input: fact.tokens.input,
    output: fact.tokens.output,
    cacheRead: fact.tokens.cacheRead,
    cacheWrite: fact.tokens.cacheWrite,
    usd: valuation.usd.amount,
    credits: valuation.credits.amount,
    tier:
      fact.tier === "priority" || fact.tier === "fast"
        ? "priority"
        : fact.tier === "flex"
          ? "flex"
          : fact.tier === "default" ||
              fact.tier === "standard" ||
              fact.tier === "auto"
            ? "standard"
            : "unknown",
    quality: valuation.usd.amount === null ? "unpriced" : "estimated",
    priceVersion: valuation.version,
    valuation,
    gatewayCost: fact.gatewayCost,
    gatewayBilled: fact.gatewayBilled,
    details: requestDetails(fact),
  };
}

function selectedUsage(row: StoredUsage, usdBasis: UsdBasis): StoredUsage {
  return {
    ...row,
    valuation: {
      ...row.valuation,
      usdBasis,
      usd:
        usdBasis === "api"
          ? row.valuation.apiUsd
          : row.valuation.subscriptionUsd,
    },
  };
}

export function liveSnapshot(
  store: LedgerStore,
  sync: Pick<SyncRunner, "status"> | null,
  days: number,
  now: string,
  usdBasis: UsdBasis = "subscription",
  dateRange?: DateRange,
): LedgerSnapshot {
  const sourceAccounts = store.accounts();
  const root = createAccountResolver(sourceAccounts, store.accountMerges());
  const indexed = new Map(
    sourceAccounts.map((account) => [
      ref(account.sourceId, account.externalId),
      account,
    ]),
  );
  const history = store.quotas();
  const nowTime = Date.parse(now);
  // 上一周期重置可能早于本周期起点，最多向前覆盖三个窗口，
  // 避免逐行路径截断历史参考，而索引路径仍能读取完整费用。
  const accountStart = history.reduce(
    (earliest, { fact }) =>
      fact.resetsAt && fact.windowMinutes && Date.parse(fact.resetsAt) > nowTime
        ? Math.min(
            earliest,
            Date.parse(fact.resetsAt) - fact.windowMinutes * 60_000 * 3,
          )
        : earliest,
    nowTime - days * 2 * DAY_MS,
  );

  const currentBounds = reportBounds({ days, dateRange }, now);
  const previousBounds = reportBounds({ days, dateRange }, now, true);
  const reportStart = Math.min(currentBounds.start, previousBounds.start);
  const reportEnd = Math.max(currentBounds.end, previousBounds.end);
  const loadedStart = Math.min(accountStart, reportStart);
  const loadedEnd = Math.max(nowTime, reportEnd);
  const usage = store.usage(
    new Date(loadedStart).toISOString(),
    new Date(loadedEnd).toISOString(),
  );
  const periodUsage = usage
    .map((row) => selectedUsage(row, usdBasis))
    .filter((row) => {
      const time = Date.parse(row.fact.occurredAt);
      return time >= accountStart && time <= nowTime;
    });
  const records: LedgerRecord[] = usage
    .filter((row) => {
      const time = Date.parse(row.fact.occurredAt);
      return currentBounds.endInclusive
        ? time > reportStart && time <= reportEnd
        : time >= reportStart && time < reportEnd;
    })
    .map((row) => toLedgerRecord(row, root, usdBasis));
  const canonical = new Map<string, SourceAccount>();
  for (const account of sourceAccounts) {
    const key = root(account.sourceId, account.externalId);
    canonical.set(key, indexed.get(key) ?? account);
  }
  // 已删除的源账号仍保留历史请求，但不臆造订阅能力或额度。
  for (const { fact } of usage) {
    const key = root(fact.sourceId, fact.accountExternalId);
    if (!canonical.has(key))
      canonical.set(key, {
        sourceId: fact.sourceId,
        externalId: fact.accountExternalId,
        name: `Account ${fact.accountExternalId}`,
        platform: "unknown",
        kind: "unknown",
        plan: null,
        parentExternalId: null,
        subjectKey: null,
      });
  }
  const sharedIds = new Set(store.sharedAccounts?.() ?? []);
  const accounts = [...canonical].map(([id, account]) => {
    const periodAccountUsage = periodUsage.filter(
      (row) => root(row.fact.sourceId, row.fact.accountExternalId) === id,
    );
    const quotaHistory = history.filter(
      (row) => root(row.fact.sourceId, row.fact.accountExternalId) === id,
    );
    const pooled = hasThirdPartyPool(quotaHistory);
    const shared = sharedIds.has(id);
    const withShared = (opts: QuotaViewOptions = {}): QuotaViewOptions =>
      shared ? { ...opts, disableEstimate: true } : opts;
    const shortOptions = withShared(
      quotaViewOptions(account.platform, "short"),
    );
    const fiveHour = quotaView(
      quotaHistory.filter((row) => row.fact.window === "five-hour"),
      periodAccountUsage,
      now,
      pooled,
      shortOptions,
    );
    const sevenDay = quotaView(
      quotaHistory.filter((row) => row.fact.window === "seven-day"),
      periodAccountUsage,
      now,
      pooled,
      shortOptions,
    );
    const sevenDayFable = quotaView(
      quotaHistory.filter((row) => row.fact.window === "seven-day-fable"),
      periodAccountUsage,
      now,
      false,
      withShared(),
    );
    const fiveHourThirdParty = quotaView(
      quotaHistory.filter((row) => row.fact.window === "five-hour-3p"),
      periodAccountUsage,
      now,
      false,
      withShared(),
    );
    const sevenDayThirdParty = quotaView(
      quotaHistory.filter((row) => row.fact.window === "seven-day-3p"),
      periodAccountUsage,
      now,
      false,
      withShared(),
    );
    const monthly = quotaView(
      quotaHistory.filter((row) => row.fact.window === "monthly"),
      periodAccountUsage,
      now,
      false,
      withShared(quotaViewOptions(account.platform, "monthly")),
    );
    const credits = accountCreditsView(quotaHistory);
    return {
      id,
      name: account.name,
      plan: account.plan ?? "未提供",
      platform: account.platform,
      kind: account.kind,
      ...(shared ? { shared: true } : {}),
      sampledAt:
        sevenDay?.sampledAt ??
        fiveHour?.sampledAt ??
        monthly?.sampledAt ??
        credits?.sampledAt ??
        null,
      fiveHour,
      sevenDay,
      sevenDayFable,
      ...(fiveHourThirdParty || sevenDayThirdParty
        ? { fiveHourThirdParty, sevenDayThirdParty }
        : {}),
      ...(monthly ? { monthly } : {}),
      ...(credits ? { credits } : {}),
    };
  });
  return {
    mode: "live",
    usdBasis,
    asOf: now,
    accounts: applySharedPlanReferences(accounts),
    records,
    sync: sync?.status(),
    pricing: {
      version: priceBookKey(store.book),
      publishedAt: store.book.publishedAt,
      sources: store.book.sources,
    },
  };
}

interface ParsedRef {
  sourceId: string;
  externalId: string;
}

function parseRef(value: string): ParsedRef | null {
  const separator = value.indexOf(":");
  if (separator < 0) return null;
  try {
    return {
      sourceId: decodeURIComponent(value.slice(0, separator)),
      externalId: decodeURIComponent(value.slice(separator + 1)),
    };
  } catch {
    return null;
  }
}

function unknownAccount(sourceId: string, externalId: string): SourceAccount {
  return {
    sourceId,
    externalId,
    name: `Account ${externalId}`,
    platform: "unknown",
    kind: "unknown",
    plan: null,
    parentExternalId: null,
    subjectKey: null,
  };
}

/** 只读取账户和额度快照；请求金额由外部索引按窗口提供。 */
export function indexedSnapshot(
  store: Pick<LedgerStore, "book" | "accounts" | "quotas"> &
    Partial<Pick<LedgerStore, "accountMerges" | "sharedAccounts">>,
  sync: Pick<SyncRunner, "status"> | null,
  now: string,
  usdBasis: UsdBasis,
  sumWindow: (
    accountId: string,
    startInclusive: string,
    endInclusive: string,
    basis: UsdBasis,
    modelScope: ((model: string) => boolean) | null,
  ) => {
    usd: string | null;
    credits: string | null;
    count?: number;
    tokens?: number | null;
    cacheRate?: number | null;
  },
  observedAccountIds: string[] = [],
): Omit<LedgerSnapshot, "records"> {
  const sourceAccounts = store.accounts();
  const root = createAccountResolver(sourceAccounts, store.accountMerges?.());
  const sourceAccountByRef = new Map(
    sourceAccounts.map((account) => [
      ref(account.sourceId, account.externalId),
      account,
    ]),
  );
  const history = store.quotas();
  const canonical = new Map<string, SourceAccount>();
  for (const account of sourceAccounts) {
    const id = root(account.sourceId, account.externalId);
    canonical.set(id, sourceAccountByRef.get(id) ?? account);
  }
  // 派生索引保留的账户身份可早于当前来源账户快照，不能因账户删除而丢失报表主体。
  for (const observedId of observedAccountIds) {
    const parsed = parseRef(observedId);
    const id = parsed ? root(parsed.sourceId, parsed.externalId) : observedId;
    if (canonical.has(id)) continue;
    const account = parsed
      ? sourceAccountByRef.get(ref(parsed.sourceId, parsed.externalId))
      : undefined;
    canonical.set(
      id,
      account ??
        unknownAccount(
          parsed?.sourceId ?? "unknown",
          parsed?.externalId ?? observedId,
        ),
    );
  }

  const quotaByAccount = new Map<string, typeof history>();
  for (const row of history) {
    const id = root(row.fact.sourceId, row.fact.accountExternalId);
    const rows = quotaByAccount.get(id);
    if (rows) rows.push(row);
    else quotaByAccount.set(id, [row]);
  }
  const sharedIds = new Set(store.sharedAccounts?.() ?? []);
  const accounts = [...canonical].map(([id, account]) => {
    const quotaHistory = quotaByAccount.get(id) ?? [];
    const pooled = hasThirdPartyPool(quotaHistory);
    const shared = sharedIds.has(id);
    const withShared = (opts: QuotaViewOptions = {}): QuotaViewOptions =>
      shared ? { ...opts, disableEstimate: true } : opts;
    const reader: QuotaChargeReader = (startInclusive, endInclusive, scope) =>
      sumWindow(id, startInclusive, endInclusive, usdBasis, scope);
    const shortOptions = withShared(
      quotaViewOptions(account.platform, "short"),
    );
    const fiveHour = quotaView(
      quotaHistory.filter((row) => row.fact.window === "five-hour"),
      reader,
      now,
      pooled,
      shortOptions,
    );
    const sevenDay = quotaView(
      quotaHistory.filter((row) => row.fact.window === "seven-day"),
      reader,
      now,
      pooled,
      shortOptions,
    );
    const sevenDayFable = quotaView(
      quotaHistory.filter((row) => row.fact.window === "seven-day-fable"),
      reader,
      now,
      false,
      withShared(),
    );
    const fiveHourThirdParty = quotaView(
      quotaHistory.filter((row) => row.fact.window === "five-hour-3p"),
      reader,
      now,
      false,
      withShared(),
    );
    const sevenDayThirdParty = quotaView(
      quotaHistory.filter((row) => row.fact.window === "seven-day-3p"),
      reader,
      now,
      false,
      withShared(),
    );
    const monthly = quotaView(
      quotaHistory.filter((row) => row.fact.window === "monthly"),
      reader,
      now,
      false,
      withShared(quotaViewOptions(account.platform, "monthly")),
    );
    const credits = accountCreditsView(quotaHistory);
    return {
      id,
      name: account.name,
      plan: account.plan ?? "未提供",
      platform: account.platform,
      kind: account.kind,
      ...(shared ? { shared: true } : {}),
      sampledAt:
        sevenDay?.sampledAt ??
        fiveHour?.sampledAt ??
        monthly?.sampledAt ??
        credits?.sampledAt ??
        null,
      fiveHour,
      sevenDay,
      sevenDayFable,
      ...(fiveHourThirdParty || sevenDayThirdParty
        ? { fiveHourThirdParty, sevenDayThirdParty }
        : {}),
      ...(monthly ? { monthly } : {}),
      ...(credits ? { credits } : {}),
    };
  });
  return {
    mode: "live",
    usdBasis,
    asOf: now,
    accounts: applySharedPlanReferences(accounts),
    sync: sync?.status(),
    pricing: {
      version: priceBookKey(store.book),
      publishedAt: store.book.publishedAt,
      sources: store.book.sources,
    },
  };
}
