/**
 * TEMP(quota-drift): 独立可拆除的 Google 周期额度漂移推算模块。
 *
 * 背景：后台无头刷新 `agy -p /usage` 默认关闭后，通过 ACP 运行的 Antigravity 账号在
 * `sampledAt` 之后会产生新的真实计价消费，但上游百分比保持冻结。本模块在快照输出阶段
 * 做纯内存后处理（绝不写回 `quota_snapshots`），把 `sampledAt` 之后新增消费折算进周窗口
 * 百分比并标为 `estimated: true`，一旦收到新采样即自动回到权威读数。
 *
 * 拆除方式：删除本文件与 `tests/quota-drift.test.ts`，并清理仓库内带 `TEMP(quota-drift)`
 * 标记的少量透传代码即可完全回退。
 */
import Decimal from "decimal.js";
import type { AccountWindow, LedgerAccount } from "../shared/report";
import { quotaModelScope, type QuotaChargeReader } from "./quota";

type DriftWindowKey = "sevenDay" | "sevenDayThirdParty";

const DRIFT_WINDOWS: readonly {
  key: DriftWindowKey;
  window: "seven-day" | "seven-day-3p";
}[] = [
  { key: "sevenDay", window: "seven-day" },
  { key: "sevenDayThirdParty", window: "seven-day-3p" },
];

const MAX_PROJECTED_PERCENT = 99;
const MIN_ROUGH_ANCHOR_PERCENT = 5;

export type PostSampleChargeReader = (
  accountId: string,
  startInclusive: string,
  endInclusive: string,
  modelScope: ((model: string) => boolean) | null,
) => ReturnType<QuotaChargeReader>;

/**
 * 共享号或未校准窗口借用同档独享号整周容量时的归一键：
 * - `sevenDayThirdParty`：Google Ultra 全系（`Google AI Ultra`、`ultra-5x`、`ultra-20x`）
 *   共用同一 `g1-ultra-tier` 附属三方池，统一归入 `ultra`；
 * - `sevenDay`（Gemini 主池）：`ultra-5x` 与 `ultra-20x` 容量相差 4 倍，严格区分，未标倍数的
 *   `Google AI Ultra` 不向 `ultra-20x` 借用以免低估 4 倍消耗速度。
 */
export function googlePlanPeerKey(
  plan: string | null | undefined,
  windowKey: DriftWindowKey,
): string | null {
  const norm = (plan ?? "").trim().toLowerCase();
  if (!norm || norm === "未提供" || norm === "unknown") return null;
  if (norm === "google ai pro" || norm === "pro") return "pro";
  if (norm === "google ai plus" || norm === "plus") return "plus";
  if (windowKey === "sevenDayThirdParty") {
    if (
      norm === "google ai ultra" ||
      norm === "ultra-5x" ||
      norm === "ultra-20x"
    ) {
      return "ultra";
    }
    return norm;
  }
  if (norm === "google ai ultra") return null;
  return norm;
}

/**
 * 从 `quotaView` 输出反推该窗口的真实整周美元容量 Q：
 * `quota.ts` 计算 `estimate.usd = periodUsd + Q * (1 - anchorPercent / 100)`，
 * 两边减去 `periodUsd` 恰好消去采样后消费，还原无膨胀的 Q。
 * 周期初 `< 5%` 的单点 `"rough"` 估值噪声极大，不采信，回退借用同档中位数。
 */
export function extractUnitQuotaUsd(
  window: AccountWindow | null | undefined,
): number | null {
  if (!window || window.state !== "active") return null;
  const pct = window.percent;
  if (
    pct === null ||
    !Number.isFinite(pct) ||
    pct < 0 ||
    pct >= MAX_PROJECTED_PERCENT
  ) {
    return null;
  }
  if (window.estimate?.reason !== "eligible" || window.estimate.usd === null) {
    return null;
  }
  if (
    window.estimate.methods?.usd === "rough" &&
    pct < MIN_ROUGH_ANCHOR_PERCENT
  ) {
    return null;
  }
  if (window.periodUsd === null || window.periodUsd === undefined) {
    return null;
  }
  const remainingUsd = new Decimal(window.estimate.usd).sub(window.periodUsd);
  const remainingFrac = new Decimal(100).sub(pct).div(100);
  if (remainingUsd.lte(0) || remainingFrac.lte(0)) return null;
  const unitQuota = remainingUsd.div(remainingFrac).toNumber();
  return Number.isFinite(unitQuota) && unitQuota > 0 ? unitQuota : null;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * 对快照中的 Google 订阅账户周窗口做纯内存漂移推算。
 * 只推进 `sampledAt` 之后确有新增消费的活跃周窗口，封顶 99% 并置空旧 `forecast`、同步回调 `estimate`。
 */
export function applyQuotaDrift(
  accounts: readonly LedgerAccount[],
  readPostSample: PostSampleChargeReader,
  now: string,
): LedgerAccount[] {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) return [...accounts];

  // 1. 收集同快照中独享已校准 Google 账号的整周容量样本，供共享号或低水位号借用。
  const peerSamples = new Map<string, number[]>();
  for (const account of accounts) {
    if (account.platform !== "google" || account.shared) continue;
    for (const { key } of DRIFT_WINDOWS) {
      const win = account[key];
      const peerKey = googlePlanPeerKey(account.plan, key);
      if (!peerKey) continue;
      const unitQuota = extractUnitQuotaUsd(win);
      if (unitQuota === null) continue;
      const bucketKey = `${key}:${peerKey}`;
      const list = peerSamples.get(bucketKey);
      if (list) list.push(unitQuota);
      else peerSamples.set(bucketKey, [unitQuota]);
    }
  }
  const peerMedian = new Map<string, number>();
  for (const [bucketKey, values] of peerSamples) {
    const med = median(values);
    if (med !== null) peerMedian.set(bucketKey, med);
  }

  // 2. 逐账户对活跃周窗口叠加采样后的新增消费。
  return accounts.map((account) => {
    if (account.platform !== "google") return account;
    const pooled = Boolean(
      account.fiveHourThirdParty || account.sevenDayThirdParty,
    );
    let updated: LedgerAccount | null = null;

    for (const { key, window: windowKind } of DRIFT_WINDOWS) {
      const win = account[key];
      if (!win || win.state !== "active") continue;
      const anchor = win.percent;
      if (
        anchor === null ||
        !Number.isFinite(anchor) ||
        anchor < 0 ||
        anchor >= MAX_PROJECTED_PERCENT
      ) {
        continue;
      }
      if (!win.sampledAt || !win.resetsAt) continue;
      const sampledMs = Date.parse(win.sampledAt);
      const resetMs = Date.parse(win.resetsAt);
      if (
        !Number.isFinite(sampledMs) ||
        !Number.isFinite(resetMs) ||
        nowMs >= resetMs
      ) {
        continue;
      }
      const startMs = win.startsAt ? Date.parse(win.startsAt) : NaN;
      const postStartMs = Number.isFinite(startMs)
        ? Math.max(sampledMs + 1, startMs)
        : sampledMs + 1;
      if (postStartMs > nowMs) continue;

      const peerKey = googlePlanPeerKey(account.plan, key);
      const ownQuota = account.shared ? null : extractUnitQuotaUsd(win);
      const unitQuota =
        ownQuota ??
        (peerKey ? (peerMedian.get(`${key}:${peerKey}`) ?? null) : null);
      if (unitQuota === null) continue;

      const scope = quotaModelScope(windowKind, pooled);
      const post = readPostSample(
        account.id,
        new Date(postStartMs).toISOString(),
        now,
        scope,
      );
      if (!post.count || post.usd === null) continue;
      const deltaUsd = new Decimal(post.usd);
      if (deltaUsd.lte(0)) continue;

      const deltaPct = deltaUsd.div(unitQuota).mul(100).toNumber();
      if (!Number.isFinite(deltaPct) || deltaPct <= 0) continue;
      const projected = Math.min(
        MAX_PROJECTED_PERCENT,
        Math.round(anchor + deltaPct),
      );
      if (projected <= anchor) continue;

      // 独享窗口的 estimate.usd 原先由 periodUsd + Q*(1-anchor/100) 构成，
      // 扣除 deltaUsd 后剩余金额 remaining.usd = estimate.usd - periodUsd 即与漂移后的进度保持自洽。
      let nextEstimate = win.estimate;
      if (
        win.estimate &&
        win.estimate.reason === "eligible" &&
        win.estimate.usd !== null &&
        win.periodUsd !== null &&
        win.periodUsd !== undefined
      ) {
        const adjustedUsd = Decimal.max(
          new Decimal(win.estimate.usd).sub(deltaUsd),
          new Decimal(win.periodUsd),
        ).toString();
        let adjustedCredits = win.estimate.credits;
        if (
          post.credits !== null &&
          win.estimate.credits !== null &&
          win.periodCredits !== null &&
          win.periodCredits !== undefined
        ) {
          adjustedCredits = Decimal.max(
            new Decimal(win.estimate.credits).sub(post.credits),
            new Decimal(win.periodCredits),
          ).toString();
        }
        nextEstimate = {
          ...win.estimate,
          usd: adjustedUsd,
          credits: adjustedCredits,
        };
      }

      const nextWin: AccountWindow = {
        ...win,
        percent: projected,
        estimated: true,
        forecast: null,
        ...(nextEstimate ? { estimate: nextEstimate } : {}),
      };
      if (!updated) updated = { ...account };
      updated[key] = nextWin;
    }

    return updated ?? account;
  });
}
