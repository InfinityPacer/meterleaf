import type { CSSProperties } from "react";
import type {
  AccountCredits,
  AccountWindow,
  LedgerAccount,
} from "../../shared/report";
import { amount, numericAmount } from "./report";

const creditsBalanceFormat = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** 账户存在可展示的额外 Credits 余额（含不限量或已知数值）。 */
export function hasAccountCredits(
  account: Pick<LedgerAccount, "credits">,
): boolean {
  const credits = account.credits;
  return Boolean(
    credits &&
    (credits.unlimited || (credits.hasCredits && credits.balance !== null)),
  );
}

/** 账户额外 Credits 余额展示：千分位保留两位小数，不限量直接标明，缺值不补零。 */
export function formatCreditsBalance(
  credits: AccountCredits | null | undefined,
): string {
  if (!credits) return "N/A";
  if (credits.unlimited) return "不限量";
  if (!credits.hasCredits || credits.balance === null) return "N/A";
  const value = Number(credits.balance);
  return Number.isFinite(value) ? creditsBalanceFormat.format(value) : "N/A";
}

/** 去掉尾部多余零后的原始余额文本，用于详情与悬停提示。 */
export function creditsBalanceExact(
  credits: AccountCredits | null | undefined,
): string | null {
  if (!credits || credits.unlimited || credits.balance === null) return null;
  const trimmed = credits.balance.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  return trimmed.includes(".") ? trimmed.replace(/\.?0+$/, "") : trimmed;
}

/** 各入口只展示当前周期可用的预估，缺值和过期金额不补零。 */
export function estimateAmount(
  window: AccountWindow | null,
  unit: "usd",
  asOf: string,
) {
  if (!window || quotaState(window, asOf) === "expired") return "N/A";
  const estimate = window.estimate;
  if (!estimate || estimate.reason !== "eligible") return "N/A";
  return amount(numericAmount(estimate.usd), unit);
}

/** 移动端紧凑金额行隐藏已耗尽、未知或过期周期的预估；Web 始终保留预估栏。 */
export function showQuotaEstimate(window: AccountWindow | null, asOf: string) {
  const percent = quotaPercent(window, asOf);
  return (
    quotaState(window, asOf) === "active" && percent !== null && percent < 100
  );
}

export interface VisibleQuotaWindow {
  key:
    | "fiveHour"
    | "sevenDay"
    | "sevenDayFable"
    | "monthly"
    | "fiveHourThirdParty"
    | "sevenDayThirdParty";
  /** 窗口名称；有两个额度池的账户在前面加池名，例如“Gemini 7d”。 */
  label: string;
  window: AccountWindow;
  /** 上游报过这个窗口，但当前快照已过期或缺值；只占位，不展示旧用量。 */
  waiting?: boolean;
  /** 上游返回 0% 且无重置时间（尚未发起过请求、未开始计时）；展示为 0% 与未开窗，周期费用不补零。 */
  unopened?: boolean;
  /**
   * 百分比、重置时间与本地用量分别按各自是否已知展示（Command Code 账户），
   * 缺百分比时仍显示周期内的本地费用；省略时本地用量随百分比一起显示或隐藏。
   */
  independent?: boolean;
  /** 账户平台；百分比文案按平台取精度，Command Code 保留 1 位小数。 */
  platform?: string | null;
}

/**
 * 第三方额度池尚未发起过请求时，上游返回 0% 且没有重置时间（状态为 unknown），
 * 此时窗口未开始计时但仍可用。过期或缺值（percent 为 null）不在此列。
 */
export function isUnopenedQuotaWindow(
  window: AccountWindow | null | undefined,
  asOf: string,
): boolean {
  return Boolean(
    window &&
    quotaState(window, asOf) === "unknown" &&
    !window.resetsAt &&
    window.percent === 0,
  );
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

/** 5h 未开窗读数只在采样后 5 小时内可信；更早的采样之后可能已开过新窗口，不能当作当前 0%。 */
function recentlyUnopenedFiveHour(window: AccountWindow, asOf: string) {
  const age = Date.parse(asOf) - Date.parse(window.sampledAt ?? "");
  return isUnopenedQuotaWindow(window, asOf) && age < FIVE_HOURS_MS;
}

/**
 * 紧凑视图优先展示耗尽的周额度；完整视图保留所有有效周期。周额度有效且未用满时，
 * 上游报过的 5h 窗口即使暂时过期或缺值也保留位置，避免它随采样节奏时隐时现。
 * includeUnopened 为 true 时，同时保留未开窗（0% 且无重置时间）的窗口，5h 另要求采样仍在 5 小时内。
 */
export function visibleQuotaWindows(
  account: Pick<LedgerAccount, "fiveHour" | "sevenDay">,
  asOf: string,
  prioritizeExhaustedWeek = true,
  includeUnopened = false,
): VisibleQuotaWindow[] {
  const windows: VisibleQuotaWindow[] = [];
  for (const [key, label] of [
    ["fiveHour", "5h"],
    ["sevenDay", "7d"],
  ] as const) {
    const window = account[key];
    if (!window) continue;
    if (
      quotaState(window, asOf) === "active" &&
      quotaPercent(window, asOf) !== null
    ) {
      windows.push({ key, label, window });
    } else if (
      includeUnopened &&
      key === "sevenDay" &&
      isUnopenedQuotaWindow(window, asOf)
    ) {
      windows.push({ key, label, window, unopened: true });
    }
  }
  const exhaustedWeek = windows.find(
    ({ key, window, unopened }) =>
      key === "sevenDay" && !unopened && quotaPercent(window, asOf) === 100,
  );
  if (exhaustedWeek) return prioritizeExhaustedWeek ? [exhaustedWeek] : windows;
  const week = windows.find(({ key }) => key === "sevenDay");
  if (week && account.fiveHour && windows[0] === week)
    return [
      {
        key: "fiveHour",
        label: "5h",
        window: account.fiveHour,
        ...(includeUnopened && recentlyUnopenedFiveHour(account.fiveHour, asOf)
          ? { unopened: true }
          : { waiting: true }),
      },
      week,
    ];
  // 周额度刚重置时，新快照要等这个账户再发出请求才会到；5h 用满时可能要等几个小时。
  // 5h 有效期间保留周额度占位，但上一周期结束超过一周仍无新快照就不再占位。
  if (
    !windows.some(({ key }) => key === "sevenDay") &&
    account.sevenDay &&
    windows.some(({ unopened }) => !unopened) &&
    recentlyEnded(account.sevenDay, asOf)
  )
    return [
      ...windows,
      { key: "sevenDay", label: "7d", window: account.sevenDay, waiting: true },
    ];
  return windows;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function recentlyEnded(window: AccountWindow, asOf: string) {
  const endedAt = Date.parse(window.resetsAt ?? "");
  return Number.isFinite(endedAt) && Date.parse(asOf) - endedAt < WEEK_MS;
}

/**
 * Fable 周额度只计 Fable 请求，排在共享窗口之后。账户整体周额度用尽时所有模型都不可用，
 * 紧凑视图只保留用尽的周额度；上游未上报 Fable 额度时不显示，不按套餐推断有无。
 */
export function withFableQuotaWindow(
  windows: VisibleQuotaWindow[],
  account: Pick<LedgerAccount, "sevenDayFable">,
  asOf: string,
): VisibleQuotaWindow[] {
  const window = account.sevenDayFable ?? null;
  if (!window) return windows;
  const exhaustedWeekOnly =
    windows.length === 1 &&
    windows[0]!.key === "sevenDay" &&
    quotaPercent(windows[0]!.window, asOf) === 100;
  if (exhaustedWeekOnly) return windows;
  if (
    quotaState(window, asOf) === "active" &&
    quotaPercent(window, asOf) !== null
  )
    return [...windows, { key: "sevenDayFable", label: "Fable", window }];
  // Fable 额度只随 Claude Code 的用量缓存刷新，可能晚于共享周额度很久才更新。共享周额度有效时
  // 保留占位，但上一周期结束超过一周仍无新快照，就不再推定上游还在上报这个窗口。
  if (
    !recentlyEnded(window, asOf) ||
    !windows.some(({ key, waiting }) => key === "sevenDay" && !waiting)
  )
    return windows;
  return [
    ...windows,
    { key: "sevenDayFable", label: "Fable", window, waiting: true },
  ];
}

/** 月度窗口的名称：Command Code 是按账单周期计算的额度，其余平台（例如 OpenCode Go）沿用 1m。 */
export function monthlyQuotaLabel(platform?: string | null) {
  return platform === "commandcode" ? "账单周期" : "1m";
}

/**
 * Command Code 的账单周期可能只有一部分可用：有百分比但没有周期，或有周期却没有百分比。
 * 只要未过期且至少有其一就显示，缺的部分在窗口内单独标为未知。
 */
function partialMonthlyVisible(window: AccountWindow, asOf: string) {
  return (
    quotaState(window, asOf) !== "expired" &&
    (quotaPercent(window, asOf) !== null || Boolean(window.resetsAt))
  );
}

/**
 * 月额度（例如 OpenCode Go、Command Code 账单周期）排在周额度之后，与 Fable 一样在周额度用尽时让位。
 * 它由服务端或采集器定期读取，过期或缺值时直接不显示，不保留占位。
 */
export function withExtraQuotaWindows(
  windows: VisibleQuotaWindow[],
  account: Pick<LedgerAccount, "sevenDayFable" | "monthly"> & {
    platform?: string | null;
  },
  asOf: string,
  prioritizeExhaustedWeek = true,
): VisibleQuotaWindow[] {
  const result = withFableQuotaWindow(windows, account, asOf);
  const window = account.monthly ?? null;
  if (!window) return result;
  // Command Code 只在紧凑视图因周额度用尽收起账单周期，完整视图照常列出；
  // 其余平台（例如 OpenCode Go）无论哪种视图，周额度用尽时都收起月额度。
  const exhaustedWeekOnly =
    windows.length === 1 &&
    windows[0]!.key === "sevenDay" &&
    quotaPercent(windows[0]!.window, asOf) === 100;
  const suppressMonthly =
    account.platform === "commandcode"
      ? prioritizeExhaustedWeek && exhaustedWeekOnly
      : exhaustedWeekOnly;
  if (suppressMonthly) return result;
  const visible =
    account.platform === "commandcode"
      ? partialMonthlyVisible(window, asOf)
      : quotaState(window, asOf) === "active" &&
        quotaPercent(window, asOf) !== null;
  if (!visible) return result;
  return [
    ...result,
    { key: "monthly", label: monthlyQuotaLabel(account.platform), window },
  ];
}

/**
 * 展示用的重置时刻，取最接近的整分钟。上游同一重置点会在整点前后差不到一秒，
 * 直接按分钟截断会在 15:59 与 16:00 之间来回变化；无效时间返回 null。
 */
export function quotaResetMinute(resetsAt: string | null | undefined) {
  const value = Date.parse(resetsAt ?? "");
  return Number.isFinite(value) ? Math.round(value / 60_000) * 60_000 : null;
}

const resetDayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * 等待新采样的窗口只说明上一周期何时结束，不给出百分比或金额。
 * 不在当天结束的带上日期，避免把几天前的重置看成今天。
 */
export function quotaWaitingReset(window: AccountWindow, asOf: string) {
  const reset = quotaResetMinute(window.resetsAt);
  if (quotaState(window, asOf) !== "expired" || reset === null) return null;
  const sameDay =
    resetDayFormatter.format(reset) ===
    resetDayFormatter.format(Date.parse(asOf));
  return `${new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    ...(sameDay ? {} : { month: "2-digit", day: "2-digit" }),
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(reset)} 已重置`;
}

/** Antigravity 的 Google 账户另有 Claude/GPT 额度池，fiveHour、sevenDay 是它的 Gemini 池。 */
export function hasThirdPartyPool(
  account: Pick<LedgerAccount, "fiveHourThirdParty" | "sevenDayThirdParty">,
) {
  return Boolean(account.fiveHourThirdParty || account.sevenDayThirdParty);
}

type PoolAccount = Pick<
  LedgerAccount,
  | "fiveHour"
  | "sevenDay"
  | "sevenDayFable"
  | "monthly"
  | "fiveHourThirdParty"
  | "sevenDayThirdParty"
  | "credits"
> & { platform?: string | null };

function thirdPartyPool(account: PoolAccount) {
  return {
    fiveHour: account.fiveHourThirdParty ?? null,
    sevenDay: account.sevenDayThirdParty ?? null,
  };
}

/**
 * 桌面账户行点击时是否打开详情抽屉（否则跳到请求明细）：有 5h、7d、第二额度池或额外 Credits 即可；
 * 只有月度窗口时仅 Command Code（账单周期）打开详情，OpenCode Go 等其他平台保持原有行为。
 */
export function hasDetailQuota(account: PoolAccount) {
  return Boolean(
    account.fiveHour ||
    account.sevenDay ||
    hasThirdPartyPool(account) ||
    hasAccountCredits(account) ||
    (account.platform === "commandcode" && account.monthly),
  );
}

/**
 * 账户在卡片、列表和详情里展示的全部额度窗口。两个额度池的账户按池分组，Gemini 在前，
 * 每个池各自套用 5h 与 7d 的展示规则：一个池的周额度用尽只收起这个池的 5h，不影响另一个池。
 */
export function accountQuotaWindows(
  account: PoolAccount,
  asOf: string,
  prioritizeExhaustedWeek = true,
): VisibleQuotaWindow[] {
  if (account.platform === "commandcode")
    return withExtraQuotaWindows(
      visibleQuotaWindows(account, asOf, prioritizeExhaustedWeek),
      account,
      asOf,
      prioritizeExhaustedWeek,
    ).map((selection) => ({
      ...selection,
      independent: true,
      platform: account.platform,
    }));
  if (!hasThirdPartyPool(account))
    return withExtraQuotaWindows(
      visibleQuotaWindows(account, asOf, prioritizeExhaustedWeek),
      account,
      asOf,
      prioritizeExhaustedWeek,
    );
  const gemini = visibleQuotaWindows(
    account,
    asOf,
    prioritizeExhaustedWeek,
    true,
  ).map((selection) => ({
    ...selection,
    label: `Gemini ${selection.label}`,
  }));
  const thirdParty = visibleQuotaWindows(
    thirdPartyPool(account),
    asOf,
    prioritizeExhaustedWeek,
    true,
  ).map((selection) => ({
    ...selection,
    key:
      selection.key === "fiveHour"
        ? ("fiveHourThirdParty" as const)
        : ("sevenDayThirdParty" as const),
    label: `Claude ${selection.label}`,
  }));
  return [...gemini, ...thirdParty];
}

/**
 * 各入口使用同一有效周期规则，过期的耗尽状态不能延续到下一周期。两个额度池的账户
 * 只有两个池都用尽才算不可用。
 */
export function accountQuotaExhausted(account: PoolAccount, asOf: string) {
  const exhausted = (pool: Pick<LedgerAccount, "fiveHour" | "sevenDay">) =>
    visibleQuotaWindows(pool, asOf).some(
      ({ window, waiting }) => !waiting && quotaPercent(window, asOf) === 100,
    );
  return hasThirdPartyPool(account)
    ? exhausted(account) && exhausted(thirdPartyPool(account))
    : exhausted(account);
}

/** 未处理的到期点即使已越过也要立即执行，不能在渲染和 effect 之间漏掉。 */
export function nextQuotaRefreshDelay(
  windows: readonly (AccountWindow | null)[],
  lastChecked: number,
  now: number,
) {
  const resets = windows
    .map((window) => Date.parse(window?.resetsAt ?? ""))
    .filter((reset) => Number.isFinite(reset) && reset > lastChecked);
  return resets.length
    ? Math.max(0, Math.min(Math.min(...resets) - now + 1, 2_147_483_647))
    : undefined;
}

/** 重置时刻优先于缓存的状态标记，已到期的旧百分比不能作为当前用量。 */
export function quotaState(window: AccountWindow | null, asOf: string) {
  if (!window) return "unknown" as const;
  if (window.resetsAt && Date.parse(window.resetsAt) <= Date.parse(asOf))
    return "expired" as const;
  return window.state ?? (window.percent === null ? "unknown" : "active");
}

export function quotaPercent(window: AccountWindow | null, asOf: string) {
  if (!window || quotaState(window, asOf) === "expired") return null;
  return window.percent !== null && Number.isFinite(window.percent)
    ? Math.min(Math.max(window.percent, 0), 100)
    : null;
}

/**
 * 缓存年龄不等于同步失败；采样时间在账户详情展示，缺值不补零。百分比按上游原值显示，
 * 只有 Command Code（按已用量换算，常带长小数）按 quotaPercentText 取 1 位小数。
 */
export function quotaLabel(
  window: AccountWindow | null,
  asOf: string,
  platform?: string | null,
) {
  const percent = quotaPercent(window, asOf);
  if (percent === null) return "N/A";
  // TEMP(quota-drift): 漂移估算百分比加 `~` 符号标记。
  const prefix = window?.estimated ? "~" : "";
  return platform === "commandcode"
    ? `已用 ${prefix}${quotaPercentText(percent)}%`
    : `已用 ${prefix}${percent}%`;
}

/**
 * Command Code 百分比文案：保留 1 位小数并去掉末尾的 0，例如 45.5、33.3、45。
 * [99.95, 100) 四舍五入会显示成 100，误读为已用尽，因此截断为 99.9。
 */
export function quotaPercentText(percent: number) {
  if (percent >= 99.95 && percent < 100) return "99.9";
  return String(Number(percent.toFixed(1)));
}

/**
 * 窗口底部的本地用量（费用、Tokens、请求数、命中率）是否可信：只要周期起点已知且未过期就照常展示，
 * 与上游是否给出百分比无关；没有完整周期时无法界定统计范围，显示 N/A。
 */
export function quotaPeriodKnown(window: AccountWindow | null, asOf: string) {
  return (
    window !== null &&
    quotaState(window, asOf) !== "expired" &&
    window.startsAt !== null &&
    window.startsAt !== undefined
  );
}

/**
 * 进度条填充的宽度与用量。整条填充是一个颜色，样式按 `--quota-used` 随用量连续换色，
 * 规则见 styles.css。未知或等待时宽度为 0，不显示填充。
 */
export function quotaFillStyle(percent: number | null): CSSProperties {
  const used = percent ?? 0;
  // 自定义属性不在 CSSProperties 的键里，先建对象再断言。
  const style = { width: `${used}%`, "--quota-used": used };
  return style as CSSProperties;
}

const FORECAST_TIME_ZONE = "Asia/Shanghai";
const forecastDateFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: FORECAST_TIME_ZONE,
  month: "2-digit",
  day: "2-digit",
});
const forecastDateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: FORECAST_TIME_ZONE,
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatRate(value: number) {
  return (Math.round(value * 10) / 10).toFixed(1);
}

function formatHalfStep(value: number) {
  const rounded = Math.round(value * 2) / 2;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export interface QuotaForecastDisplay {
  /** 窗口进度条下方展示的简短预测文案。 */
  text: string;
  /** urgent 为临近撞墙（7d <=12h 或 5h <=1h），其余保持灰阶不抢视觉。 */
  tone: "urgent" | "depleting" | "surplus";
  title: string;
}

export interface QuotaForecastDetailParts {
  /** 详情抽屉首行结论（含独享号折合剩余额度说明）。 */
  headline: string;
  tone: "urgent" | "depleting" | "surplus";
  /** 详情抽屉次行速率项，每项整体不折行，避免切断数值与单位。 */
  rates: string[];
}

/** 将窗口的用量节奏预测格式化为简短文案与提示；非活动窗口或无预测时返回 null。 */
export function quotaForecastSummary(
  window: AccountWindow | null | undefined,
  asOf: string,
  shortWindow = false,
): QuotaForecastDisplay | null {
  if (!window || quotaState(window, asOf) !== "active") return null;
  const forecast = window.forecast;
  if (!forecast) return null;
  const basis = shortWindow
    ? `按本周期均速 ${formatRate(forecast.cycleRatePerDay / 24)}%/小时推算`
    : forecast.method === "blended-48h" && forecast.recent48hRatePerDay !== null
      ? `按本周期 ${formatRate(forecast.cycleRatePerDay)}%/天 与近 48h ${formatRate(forecast.recent48hRatePerDay)}%/天 混合推算`
      : `按本周期均速 ${formatRate(forecast.cycleRatePerDay)}%/天 推算`;
  if (forecast.status === "depleting" && forecast.depletesAt) {
    const asOfMs = Date.parse(asOf);
    const depletesMs = Date.parse(forecast.depletesAt);
    if (!Number.isFinite(depletesMs)) return null;
    const hours = Number.isFinite(asOfMs)
      ? Math.max(0, (depletesMs - asOfMs) / 3_600_000)
      : null;
    const exact = forecastDateTimeFormatter.format(new Date(depletesMs));
    let text: string;
    if (hours !== null && hours < 1) {
      const minutes = Math.max(1, Math.round(hours * 60));
      text = `预计约 ${minutes} 分钟后用完`;
    } else if (hours !== null && hours < 10) {
      text = `预计约 ${formatHalfStep(hours)} 小时后用完`;
    } else if (hours !== null && hours < 48) {
      text = `预计约 ${Math.round(hours)} 小时后用完`;
    } else {
      const day = forecastDateFormatter.format(new Date(depletesMs));
      text =
        hours !== null
          ? `预计约 ${formatHalfStep(hours / 24)} 天后用完`
          : `预计 ${day} 用完`;
    }
    const urgent = hours !== null && (shortWindow ? hours <= 1 : hours <= 12);
    return {
      text,
      tone: urgent ? "urgent" : "depleting",
      title: `预计 ${exact} 用完 · ${basis}`,
    };
  }
  const remainPct = Math.max(
    0,
    Math.min(100, Math.round(forecast.projectedRemainingPercent)),
  );
  return {
    text: `重置前预计余 ${remainPct}%`,
    tone: "surplus",
    title: `按当前节奏重置前预计余 ${remainPct}% · ${basis}`,
  };
}

/** 账户详情抽屉里的分两行节奏预测结构（结论行 + 不可切断单位的速率依据行）。 */
export function quotaForecastDetailParts(
  window: AccountWindow | null | undefined,
  asOf: string,
  shortWindow = false,
): QuotaForecastDetailParts | null {
  const summary = quotaForecastSummary(window, asOf, shortWindow);
  const forecast = window?.forecast;
  if (!summary || !window || !forecast) return null;
  const parts: string[] = [summary.text];
  if (
    !shortWindow &&
    forecast.status === "surplus" &&
    window.estimate?.reason === "eligible" &&
    window.estimate.usd !== null &&
    window.periodUsd !== null &&
    window.periodUsd !== undefined &&
    window.percent !== null &&
    window.percent < 100
  ) {
    const estUsd = numericAmount(window.estimate.usd);
    const spentUsd = numericAmount(window.periodUsd);
    const currentRemainingPct = 100 - window.percent;
    if (estUsd !== null && spentUsd !== null && currentRemainingPct > 0) {
      const leftoverUsd =
        Math.max(estUsd - spentUsd, 0) *
        (forecast.projectedRemainingPercent / currentRemainingPct);
      if (leftoverUsd > 0)
        parts.push(`约合 ${amount(leftoverUsd, "usd")} 额度`);
    }
  }
  const rates = shortWindow
    ? [`本周期 ${formatRate(forecast.cycleRatePerDay / 24)}%/小时`]
    : forecast.recent48hRatePerDay !== null
      ? [
          `本周期 ${formatRate(forecast.cycleRatePerDay)}%/天`,
          `近 48h ${formatRate(forecast.recent48hRatePerDay)}%/天`,
        ]
      : [`本周期 ${formatRate(forecast.cycleRatePerDay)}%/天`];
  return {
    headline: parts.join("，"),
    tone: summary.tone,
    rates,
  };
}

/** 账户详情抽屉里的文本版节奏预测说明。 */
export function quotaForecastDetail(
  window: AccountWindow | null | undefined,
  asOf: string,
  shortWindow = false,
): string | null {
  const detail = quotaForecastDetailParts(window, asOf, shortWindow);
  if (!detail) return null;
  return `${detail.headline}（${detail.rates.join(" · ")}）`;
}

/** 估算依据跟随金额展示，历史与早期粗估不冒充本周期充分观测。 */
export function estimateDescription(
  window: AccountWindow | null,
  unit: "usd" = "usd",
  shared = false,
) {
  if (window?.estimate?.reason === "disabled") {
    return shared
      ? "共享账户含未采集的外部消费，不推算整周期金额"
      : "该窗口不按比例外推整周期金额";
  }
  switch (window?.estimate?.methods?.[unit]) {
    case "rough":
      return "粗估值，按本周期已观测消费与比例加权推算，早期波动较大";
    case "previous-period":
      return "参考上一周期估值，本周期观测仍少";
    case "blended":
      return "综合上一周期与本周期观测，随本周期样本增加逐步调整";
    default:
      return "按同周期多段消费与比例变化的中位数推算，不代表供应商承诺额度";
  }
}
