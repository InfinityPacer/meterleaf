import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type {
  QuotaFact,
  SourceAccount,
  UsageFact,
} from "../src/domain/connector";
import { quotaView, type CollectedQuota } from "../src/domain/quota";
import { createApp } from "../src/server/app";
import { loadPriceBook } from "../src/server/price-book";
import { liveSnapshot } from "../src/server/snapshot";
import { buildQuotaSummary } from "../src/shared/quota-summary";
import { LedgerStore } from "../src/storage/ledger";
import {
  accountQuotaWindows,
  estimateDescription,
  quotaForecastDetail,
  quotaForecastSummary,
} from "../src/web/lib/quota-display";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RESET_ISO = "2026-12-03T07:00:00.000Z";
const START_MS = Date.parse(RESET_ISO) - 7 * DAY;

function q(
  window: QuotaFact["window"],
  percent: number,
  sampledMs: number,
  resetsAt: string | null = RESET_ISO,
  windowMinutes: number | null = window.startsWith("five-hour") ? 300 : 10080,
): CollectedQuota {
  const iso = new Date(sampledMs).toISOString();
  return {
    collectedAt: iso,
    fact: {
      sourceId: "local",
      externalId: `${window}:${sampledMs}`,
      accountExternalId: "agy-tide",
      window,
      windowMinutes,
      percent,
      resetsAt,
      sampledAt: iso,
    },
  };
}

describe("quota pacing forecast (blended 48h)", () => {
  test("computes surplus forecast with 50/50 blend of cycle rate and recent 48h rate", () => {
    // 周期已过 3 天（剩 4 天）：第 1 天末 7%，第 3 天末 23%（近 48h 消耗 16% -> 8.0%/天，周期均速 7.67%/天）。
    const nowMs = START_MS + 3 * DAY;
    const history = [
      q("seven-day", 7, START_MS + 1 * DAY),
      q("seven-day", 15, START_MS + 2 * DAY),
      q("seven-day", 23, nowMs),
    ];
    const view = quotaView(history, [], new Date(nowMs).toISOString(), true, {
      disableEstimate: true,
    })!;
    expect(view.estimate.reason).toBe("disabled");
    expect(view.estimate.usd).toBeNull();
    expect(view.forecast).not.toBeNull();
    expect(view.forecast!.status).toBe("surplus");
    expect(view.forecast!.method).toBe("blended-48h");
    expect(view.forecast!.cycleRatePerDay).toBeCloseTo(7.7, 1);
    expect(view.forecast!.recent48hRatePerDay).toBeCloseTo(8.0, 1);
    expect(view.forecast!.effectiveRatePerDay).toBeCloseTo(7.8, 1);
    // 剩 4 天 * 7.833%/天 = 31.33%，剩余 77% - 31.33% = 45.7%
    expect(view.forecast!.projectedRemainingPercent).toBeCloseTo(45.7, 0);

    const summary = quotaForecastSummary(view, new Date(nowMs).toISOString());
    expect(summary?.text).toBe("重置前预计余 46%");
    expect(summary?.tone).toBe("surplus");
    expect(summary?.title).toContain("近 48h");
  });

  test("computes depleting forecast when blended burn exceeds remaining capacity", () => {
    // 周期已过 3 天（剩 4 天）：第 1 天 32%，第 3 天 92%（近 48h 消耗 60% -> 30%/天，周期均速 30.67%/天）。
    const nowMs = START_MS + 3 * DAY;
    const history = [
      q("seven-day-3p", 32, START_MS + 1 * DAY),
      q("seven-day-3p", 92, nowMs),
    ];
    const view = quotaView(history, [], new Date(nowMs).toISOString())!;
    expect(view.forecast).not.toBeNull();
    expect(view.forecast!.status).toBe("depleting");
    expect(view.forecast!.projectedRemainingPercent).toBe(0);
    expect(view.forecast!.depletesAt).not.toBeNull();
    // 剩 8% / 30.33%/天 ≈ 6.3 小时
    const hoursLeft = (Date.parse(view.forecast!.depletesAt!) - nowMs) / HOUR;
    expect(hoursLeft).toBeGreaterThan(5.5);
    expect(hoursLeft).toBeLessThan(7.5);

    const summary = quotaForecastSummary(view, new Date(nowMs).toISOString());
    expect(summary?.tone).toBe("urgent");
    expect(summary?.text).toMatch(/^预计约 \d+(?:\.\d+)? 小时后用完$/);
    const detail = quotaForecastDetail(view, new Date(nowMs).toISOString());
    expect(detail).toContain("近 48h");
  });

  test("suppresses forecast when an account pool has been idle (7d >=48h or 5h >=1h without increase)", () => {
    // 7d 窗口两天前用到 80%，近 48h 一直停在 80%（没在用）-> 不误报预测
    const idle7d = quotaView(
      [
        q("seven-day-3p", 40, START_MS + 12 * HOUR),
        q("seven-day-3p", 80, START_MS + 1 * DAY),
        q("seven-day-3p", 80, START_MS + 3 * DAY),
      ],
      [],
      new Date(START_MS + 3 * DAY).toISOString(),
    )!;
    expect(idle7d.forecast).toBeNull();

    // 5h 窗口前半小时用到 60%，之后连续 1.5 小时无增长（已停用）-> 不误报耗尽
    const idle5h = quotaView(
      [
        q(
          "five-hour",
          60,
          START_MS + 0.5 * HOUR,
          new Date(START_MS + 5 * HOUR).toISOString(),
          300,
        ),
        q(
          "five-hour",
          60,
          START_MS + 2 * HOUR,
          new Date(START_MS + 5 * HOUR).toISOString(),
          300,
        ),
      ],
      [],
      new Date(START_MS + 2 * HOUR).toISOString(),
    )!;
    expect(idle5h.forecast).toBeNull();
  });

  test("falls back to cycle rate before 24h and respects cold-start guardrails", () => {
    // 已过 6 小时、仅用 3% -> 样本过少不预测
    const earlyTooLow = quotaView(
      [q("seven-day", 3, START_MS + 6 * HOUR)],
      [],
      new Date(START_MS + 6 * HOUR).toISOString(),
    )!;
    expect(earlyTooLow.forecast).toBeNull();

    // 已过 6 小时但已烧 18% -> 触发快速消耗预警（仅周期均速）
    const fastBurn = quotaView(
      [q("seven-day", 18, START_MS + 6 * HOUR)],
      [],
      new Date(START_MS + 6 * HOUR).toISOString(),
    )!;
    expect(fastBurn.forecast).not.toBeNull();
    expect(fastBurn.forecast!.method).toBe("cycle");
    expect(fastBurn.forecast!.status).toBe("depleting");

    // 5h 窗口仅在按当前速度会提前用尽时预警；重置前用不完时返回 null
    const fiveHourSurplus = quotaView(
      [
        q(
          "five-hour",
          20,
          START_MS + 2 * HOUR,
          new Date(START_MS + 5 * HOUR).toISOString(),
          300,
        ),
      ],
      [],
      new Date(START_MS + 2 * HOUR).toISOString(),
    )!;
    expect(fiveHourSurplus.forecast).toBeNull();

    const fiveHour = quotaView(
      [
        q(
          "five-hour",
          50,
          START_MS + 2 * HOUR,
          new Date(START_MS + 5 * HOUR).toISOString(),
          300,
        ),
      ],
      [],
      new Date(START_MS + 2 * HOUR).toISOString(),
    )!;
    expect(fiveHour.forecast).not.toBeNull();
    expect(fiveHour.forecast!.method).toBe("cycle");
    expect(fiveHour.forecast!.status).toBe("depleting");
    const fiveHourSummary = quotaForecastSummary(
      fiveHour,
      new Date(START_MS + 2 * HOUR).toISOString(),
      true,
    );
    expect(fiveHourSummary?.text).toBe("预计约 2 小时后用完");
    expect(fiveHourSummary?.title).toContain("%/小时");

    // 7d 预计超过 48h 后用完时展示「预计约 X 天后用完」
    const multiDay = quotaView(
      [
        q("seven-day", 20, START_MS + 1 * DAY),
        q("seven-day", 58, START_MS + 3 * DAY),
      ],
      [],
      new Date(START_MS + 3 * DAY).toISOString(),
    )!;
    expect(multiDay.forecast?.status).toBe("depleting");
    const multiDaySummary = quotaForecastSummary(
      multiDay,
      new Date(START_MS + 3 * DAY).toISOString(),
    );
    expect(multiDaySummary?.tone).toBe("depleting");
    expect(multiDaySummary?.text).toMatch(/^预计约 \d+(?:\.\d+)? 天后用完$/);
  });
});

describe("shared accounts & dual-pool unopened display", () => {
  test("shared flag disables USD extrapolation, preserves periodUsd & forecast, and bumps display version", async () => {
    const book = await loadPriceBook(resolve("prices/meterleaf.json"));
    const store = new LedgerStore(":memory:", book);
    const accountId = "local:agy-tide";
    const nowIso = new Date(START_MS + 3 * DAY).toISOString();
    const account: SourceAccount = {
      sourceId: "local",
      externalId: "agy-tide",
      name: "Google Tide",
      platform: "google",
      kind: "subscription",
      plan: "ultra-20x",
      parentExternalId: null,
      subjectKey: null,
    };
    const makeUsage = (idx: number, ms: number): UsageFact => ({
      sourceId: "local",
      externalId: `req-${idx}`,
      accountExternalId: "agy-tide",
      occurredAt: new Date(ms).toISOString(),
      model: "gemini-4-neon",
      upstreamModel: null,
      tier: "standard",
      tokens: {
        input: 1_000_000,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite5m: null,
        cacheWrite1h: null,
        output: 200_000,
        reasoning: 0,
      },
      upstreamUsd: null,
      upstreamCredits: null,
      gatewayCost: null,
      gatewayBilled: null,
      metadata: {},
    });
    store.saveIngestBatch(
      "local",
      {
        batchId: "b1",
        collector: { name: "test", version: "1" },
        accounts: [account],
        usage: [
          makeUsage(1, START_MS + 12 * HOUR),
          makeUsage(2, START_MS + 24 * HOUR),
          makeUsage(3, START_MS + 36 * HOUR),
          makeUsage(4, START_MS + 48 * HOUR),
          makeUsage(5, START_MS + 60 * HOUR),
        ],
        quotas: [
          q("seven-day", 5, START_MS + 12 * HOUR).fact,
          q("seven-day", 12, START_MS + 24 * HOUR).fact,
          q("seven-day", 20, START_MS + 48 * HOUR).fact,
          q("seven-day", 28, START_MS + 72 * HOUR).fact,
        ],
      },
      nowIso,
    );

    const before = liveSnapshot(store, null, 7, nowIso, "subscription");
    const accBefore = before.accounts.find((a) => a.id === accountId)!;
    expect(accBefore.shared).toBeUndefined();
    expect(accBefore.sevenDay?.estimate?.reason).toBe("eligible");
    expect(accBefore.sevenDay?.estimate?.usd).not.toBeNull();
    const displayBefore = store.accountDisplayVersion();

    const app = createApp({
      snapshot: (days, basis, range) =>
        liveSnapshot(store, null, days, nowIso, basis, range),
      accountArchive: {
        read: () => store.archivedAccounts(),
        write: (id, archived) => store.setAccountArchived(id, archived),
        hidden: () => store.hiddenAccounts(),
        hide: (id) => store.hideAccount(id),
        aliases: () => store.accountAliases(),
        setAlias: (id, alias) => store.setAccountAlias(id, alias),
        plans: () => store.accountPlans(),
        setPlan: (id, plan) => store.setAccountPlan(id, plan),
        shared: () => store.sharedAccounts(),
        setShared: (id, shared) => store.setAccountShared(id, shared),
      },
    });

    const put = await app.inject({
      method: "PUT",
      url: "/api/accounts/archive",
      payload: { id: accountId, shared: true },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().shared).toEqual([accountId]);
    expect(store.accountDisplayVersion()).toBe(displayBefore + 1);

    const after = liveSnapshot(store, null, 7, nowIso, "subscription");
    const accAfter = after.accounts.find((a) => a.id === accountId)!;
    expect(accAfter.shared).toBe(true);
    expect(accAfter.sevenDay?.percent).toBe(28);
    expect(Number(accAfter.sevenDay?.periodUsd)).toBeGreaterThan(0);
    expect(accAfter.sevenDay?.estimate?.usd).toBeNull();
    expect(accAfter.sevenDay?.estimate?.reason).toBe("disabled");
    expect(accAfter.sevenDay?.forecast).not.toBeNull();
    expect(estimateDescription(accAfter.sevenDay, "usd", true)).toContain(
      "共享账户",
    );

    const summary = buildQuotaSummary(
      nowIso,
      after.accounts,
      { archived: [], hidden: [], aliases: {} },
      store.accountMembers(),
    );
    const sumAcc = summary.accounts.find((a) => a.id === accountId)!;
    expect(sumAcc.windows.sevenDay?.percent).toBe(28);
    expect(sumAcc.windows.sevenDay?.remaining.usd).toBeNull();

    // 即使存在同平台同套餐独享账户，共享账户也不跨号借用美元估算，保持 honest disabled / null。
    const peerAccount: SourceAccount = {
      sourceId: "local",
      externalId: "agy-yearl",
      name: "Google Yearl",
      platform: "google",
      kind: "subscription",
      plan: "ultra-20x",
      parentExternalId: null,
      subjectKey: null,
    };
    const makePeerUsage = (idx: number, ms: number): UsageFact => ({
      ...makeUsage(idx, ms),
      externalId: `peer-req-${idx}`,
      accountExternalId: "agy-yearl",
    });
    const peerQ = (percent: number, ms: number): QuotaFact => ({
      ...q("seven-day", percent, ms).fact,
      externalId: `peer-7d:${ms}`,
      accountExternalId: "agy-yearl",
    });
    store.saveIngestBatch(
      "local",
      {
        batchId: "b2-peer",
        collector: { name: "test", version: "1" },
        accounts: [peerAccount],
        usage: [
          makePeerUsage(1, START_MS + 12 * HOUR),
          makePeerUsage(2, START_MS + 24 * HOUR),
          makePeerUsage(3, START_MS + 36 * HOUR),
          makePeerUsage(4, START_MS + 48 * HOUR),
          makePeerUsage(5, START_MS + 60 * HOUR),
        ],
        quotas: [
          peerQ(5, START_MS + 12 * HOUR),
          peerQ(12, START_MS + 24 * HOUR),
          peerQ(20, START_MS + 48 * HOUR),
          peerQ(28, START_MS + 72 * HOUR),
        ],
      },
      nowIso,
    );
    const withPeer = liveSnapshot(store, null, 7, nowIso, "subscription");
    const peerAcc = withPeer.accounts.find((a) => a.id === "local:agy-yearl")!;
    const sharedAcc = withPeer.accounts.find((a) => a.id === accountId)!;
    expect(peerAcc.sevenDay?.estimate?.reason).toBe("eligible");
    expect(sharedAcc.sevenDay?.estimate?.reason).toBe("disabled");
    expect(sharedAcc.sevenDay?.estimate?.usd).toBeNull();
    const summaryWithPeer = buildQuotaSummary(
      nowIso,
      withPeer.accounts,
      { archived: [], hidden: [], aliases: {} },
      store.accountMembers(),
    );
    const sharedSum = summaryWithPeer.accounts.find((a) => a.id === accountId)!;
    expect(sharedSum.windows.sevenDay?.remaining.usd).toBeNull();

    await app.close();
    store.close();
  });

  test("dual-pool 5h windows with 0% and no reset time unify into waiting instead of unopened", () => {
    const now = "2026-11-29T07:10:00.000Z";
    const unopened = {
      percent: 0,
      resetsAt: null,
      startsAt: null,
      sampledAt: now,
      state: "unknown" as const,
    };
    const activeWeek = {
      percent: 23,
      resetsAt: "2026-12-03T07:02:43.000Z",
      sampledAt: now,
      state: "active" as const,
    };
    const windows = accountQuotaWindows(
      {
        fiveHour: unopened,
        sevenDay: activeWeek,
        fiveHourThirdParty: unopened,
        sevenDayThirdParty: { ...activeWeek, percent: 92 },
      },
      now,
    );
    expect(
      windows.map(({ key, unopened: isUnopened, waiting }) => [
        key,
        Boolean(isUnopened),
        Boolean(waiting),
      ]),
    ).toEqual([
      ["fiveHour", false, true],
      ["sevenDay", false, false],
      ["fiveHourThirdParty", false, true],
      ["sevenDayThirdParty", false, false],
    ]);
  });
});
