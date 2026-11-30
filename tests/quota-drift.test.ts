/**
 * TEMP(quota-drift): 独立可拆除的 Google 周期额度漂移推算测试。
 * 删除 `src/domain/quota-drift.ts` 时一并删除本文件。
 */
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Decimal from "decimal.js";
import type {
  QuotaFact,
  SourceAccount,
  UsageFact,
} from "../src/domain/connector";
import {
  applyQuotaDrift,
  extractUnitQuotaUsd,
  googlePlanPeerKey,
} from "../src/domain/quota-drift";
import { defaultPriceBook } from "../src/domain/default-prices";
import { loadPriceBook } from "../src/server/price-book";
import {
  createAccountResolver,
  indexedSnapshot,
  liveSnapshot,
  toLedgerRecord,
} from "../src/server/snapshot";
import { ViewService } from "../src/server/view-service";
import type { ViewQuery } from "../src/shared/ledger-view";
import { buildQuotaSummary } from "../src/shared/quota-summary";
import type { AccountWindow, LedgerAccount } from "../src/shared/report";
import { LedgerStore } from "../src/storage/ledger";
import { ReportIndex } from "../src/storage/report-index";
import { quotaLabel } from "../src/web/lib/quota-display";

function makeWindow(overrides: Partial<AccountWindow> = {}): AccountWindow {
  return {
    percent: 50,
    startsAt: "2026-11-23T00:00:00.000Z",
    resetsAt: "2026-11-30T00:00:00.000Z",
    sampledAt: "2026-11-27T00:00:00.000Z",
    state: "active",
    stale: false,
    periodUsd: "45",
    periodCredits: null,
    periodRequests: 10,
    periodTokens: 1000,
    periodCacheRate: null,
    // quota.ts:759 输出 estimate.usd = periodUsd + Q * (1 - p0/100)
    // Q = 50, p0 = 50%, S0 = 25, deltaUsd = 20 => periodUsd = 45, estimate.usd = 45 + 25 = 70
    estimate: {
      usd: "70",
      credits: null,
      deltaPercent: 40,
      methods: { usd: "segments", credits: null },
      reason: "eligible",
    },
    forecast: {
      status: "surplus",
      depletesAt: null,
      projectedRemainingPercent: 30,
      effectiveRatePerDay: 5,
      cycleRatePerDay: 5,
      recent48hRatePerDay: null,
      method: "cycle",
    },
    ...overrides,
  };
}

function makeAccount(overrides: Partial<LedgerAccount> = {}): LedgerAccount {
  return {
    id: "mac:google-a",
    name: "Google A",
    plan: "ultra-20x",
    platform: "google",
    kind: "subscription",
    sampledAt: "2026-11-27T00:00:00.000Z",
    fiveHour: null,
    sevenDay: null,
    sevenDayThirdParty: makeWindow(),
    ...overrides,
  };
}

test("googlePlanPeerKey unifies Ultra tiers on 3p pool but separates Gemini tiers", () => {
  expect(googlePlanPeerKey("Google AI Ultra", "sevenDayThirdParty")).toBe(
    "ultra",
  );
  expect(googlePlanPeerKey("ultra-5x", "sevenDayThirdParty")).toBe("ultra");
  expect(googlePlanPeerKey("ultra-20x", "sevenDayThirdParty")).toBe("ultra");
  expect(googlePlanPeerKey("Google AI Pro", "sevenDayThirdParty")).toBe("pro");

  expect(googlePlanPeerKey("ultra-5x", "sevenDay")).toBe("ultra-5x");
  expect(googlePlanPeerKey("ultra-20x", "sevenDay")).toBe("ultra-20x");
  expect(googlePlanPeerKey("Google AI Ultra", "sevenDay")).toBeNull();
  expect(googlePlanPeerKey("未提供", "sevenDayThirdParty")).toBeNull();
});

test("extractUnitQuotaUsd recovers uninflated capacity and rejects <5% rough estimates", () => {
  expect(extractUnitQuotaUsd(makeWindow())).toBe(50);
  expect(
    extractUnitQuotaUsd(
      makeWindow({
        percent: 3,
        periodUsd: "1.5",
        estimate: {
          usd: "50",
          credits: null,
          deltaPercent: null,
          methods: { usd: "rough", credits: null },
          reason: "eligible",
        },
      }),
    ),
  ).toBeNull();
  expect(
    extractUnitQuotaUsd(
      makeWindow({
        percent: 5,
        periodUsd: "2.5",
        estimate: {
          usd: "50",
          credits: null,
          deltaPercent: null,
          methods: { usd: "rough", credits: null },
          reason: "eligible",
        },
      }),
    ),
  ).toBe(50);
});

test("dedicated Google window drifts percent, pulls back estimate.usd, clears forecast, and caps at 99%", () => {
  const now = "2026-11-27T06:00:00.000Z";
  const account = makeAccount();
  const [drifted] = applyQuotaDrift(
    [account],
    () => ({ usd: "20", credits: null, count: 4 }),
    now,
  );
  const win = drifted!.sevenDayThirdParty!;
  expect(win.percent).toBe(90);
  expect(win.estimated).toBe(true);
  expect(win.forecast).toBeNull();
  expect(win.estimate?.usd).toBe("50");

  const summary = buildQuotaSummary(
    now,
    [drifted!],
    { archived: [], hidden: [], aliases: {} },
    {},
  );
  const summaryWin = summary.accounts[0]!.windows.sevenDayThirdParty!;
  expect(summaryWin.percent).toBe(90);
  expect(summaryWin.estimated).toBe(true);
  expect(summaryWin.remaining.usd).toBe("5");

  // 超额消费时封顶 99%（不自判 100%），剩余金额扣减归零
  const overspent = makeAccount({
    sevenDayThirdParty: makeWindow({
      periodUsd: "55",
      estimate: {
        usd: "80",
        credits: null,
        deltaPercent: 40,
        methods: { usd: "segments", credits: null },
        reason: "eligible",
      },
    }),
  });
  const [capped] = applyQuotaDrift(
    [overspent],
    () => ({ usd: "30", credits: null, count: 6 }),
    now,
  );
  expect(capped!.sevenDayThirdParty!.percent).toBe(99);
  expect(capped!.sevenDayThirdParty!.estimate?.usd).toBe("55");
  const cappedSummary = buildQuotaSummary(
    now,
    [capped!],
    { archived: [], hidden: [], aliases: {} },
    {},
  );
  expect(
    cappedSummary.accounts[0]!.windows.sevenDayThirdParty!.remaining.usd,
  ).toBe("0");
});

test("shared Google account borrows peer median on 3p Ultra pool but never across Gemini Ultra tiers", () => {
  const now = "2026-11-27T06:00:00.000Z";
  const peerA = makeAccount({
    id: "mac:peer-5x",
    plan: "ultra-5x",
    sevenDay: makeWindow({
      percent: 50,
      periodUsd: "100",
      estimate: {
        usd: "200",
        credits: null,
        deltaPercent: 40,
        methods: { usd: "segments", credits: null },
        reason: "eligible",
      },
    }),
    sevenDayThirdParty: makeWindow({
      percent: 50,
      periodUsd: "20",
      estimate: {
        usd: "40",
        credits: null,
        deltaPercent: 40,
        methods: { usd: "segments", credits: null },
        reason: "eligible",
      },
    }),
  });
  const peerB = makeAccount({
    id: "mac:peer-20x",
    plan: "ultra-20x",
    sevenDay: makeWindow({
      percent: 50,
      periodUsd: "400",
      estimate: {
        usd: "800",
        credits: null,
        deltaPercent: 40,
        methods: { usd: "segments", credits: null },
        reason: "eligible",
      },
    }),
    sevenDayThirdParty: makeWindow({
      percent: 50,
      periodUsd: "30",
      estimate: {
        usd: "60",
        credits: null,
        deltaPercent: 40,
        methods: { usd: "segments", credits: null },
        reason: "eligible",
      },
    }),
  });
  const shared = makeAccount({
    id: "mac:shared-ultra",
    plan: "Google AI Ultra",
    shared: true,
    sevenDay: makeWindow({
      percent: 20,
      periodUsd: "10",
      estimate: {
        usd: null,
        credits: null,
        deltaPercent: null,
        reason: "disabled",
      },
    }),
    sevenDayThirdParty: makeWindow({
      percent: 20,
      periodUsd: "10",
      estimate: {
        usd: null,
        credits: null,
        deltaPercent: null,
        reason: "disabled",
      },
    }),
  });

  const result = applyQuotaDrift(
    [peerA, peerB, shared],
    (accountId) =>
      accountId === "mac:shared-ultra"
        ? { usd: "15", credits: null, count: 3 }
        : { usd: "0", credits: null, count: 0 },
    now,
  );
  const sharedResult = result.find((a) => a.id === "mac:shared-ultra")!;
  // 3p 池中位数 = median(40, 60) = 50 => +15/50 = +30% => 20% -> 50%
  expect(sharedResult.sevenDayThirdParty!.percent).toBe(50);
  expect(sharedResult.sevenDayThirdParty!.estimated).toBe(true);
  // Gemini 主池未标倍数的 Google AI Ultra 不借用 ultra-20x，保持原值
  expect(sharedResult.sevenDay!.percent).toBe(20);
  expect(sharedResult.sevenDay!.estimated).toBeUndefined();
});

test("non-Google accounts, idle windows, and sampledAt === now are safely skipped", () => {
  const now = "2026-11-27T00:00:00.000Z";
  const claude = makeAccount({
    id: "mac:claude",
    platform: "anthropic",
    plan: "max-20x",
    sevenDay: makeWindow(),
    sevenDayThirdParty: null,
  });
  const sameMsGoogle = makeAccount({
    id: "mac:google-same-ms",
    sevenDayThirdParty: makeWindow({ sampledAt: now }),
  });
  const idleGoogle = makeAccount({
    id: "mac:google-idle",
    sevenDayThirdParty: makeWindow({ sampledAt: "2026-11-26T23:00:00.000Z" }),
  });

  let queriedSameMs = false;
  const result = applyQuotaDrift(
    [claude, sameMsGoogle, idleGoogle],
    (accountId, start, end) => {
      if (accountId === "mac:google-same-ms") queriedSameMs = true;
      if (Date.parse(start) > Date.parse(end)) {
        throw new RangeError("start must not exceed end");
      }
      if (accountId === "mac:claude") {
        return { usd: "100", credits: null, count: 5 };
      }
      return { usd: "0", credits: null, count: 0 };
    },
    now,
  );

  expect(queriedSameMs).toBe(false);
  expect(result[0]!.sevenDay!.percent).toBe(50);
  expect(result[0]!.sevenDay!.estimated).toBeUndefined();
  expect(result[1]!.sevenDayThirdParty!.percent).toBe(50);
  expect(result[1]!.sevenDayThirdParty!.estimated).toBeUndefined();
  expect(result[2]!.sevenDayThirdParty!.percent).toBe(50);
  expect(result[2]!.sevenDayThirdParty!.estimated).toBeUndefined();
});

test("liveSnapshot and indexedSnapshot drift post-sample spend and clear estimated on fresher real sample", () => {
  const store = new LedgerStore(":memory:", defaultPriceBook);
  const index = new ReportIndex(":memory:");
  try {
    const account: SourceAccount = {
      sourceId: "mac",
      externalId: "ara",
      name: "Google Ara",
      platform: "google",
      kind: "subscription",
      plan: "ultra-20x",
      parentExternalId: null,
      subjectKey: null,
    };
    const resetsAt = "2026-11-30T00:00:00.000Z";
    const makeUsage = (
      id: string,
      occurredAt: string,
      output: number,
    ): UsageFact => ({
      sourceId: "mac",
      externalId: id,
      accountExternalId: "ara",
      occurredAt,
      model: "claude-opus-4-6",
      upstreamModel: null,
      tier: "standard",
      tokens: {
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite5m: null,
        cacheWrite1h: null,
        output,
        reasoning: null,
      },
      gatewayCost: null,
      gatewayBilled: null,
      upstreamUsd: null,
      upstreamCredits: null,
      metadata: {},
    });
    const makeQuota = (
      id: string,
      percent: number,
      sampledAt: string,
    ): QuotaFact => ({
      sourceId: "mac",
      externalId: id,
      accountExternalId: "ara",
      window: "seven-day-3p",
      percent,
      sampledAt,
      resetsAt,
      windowMinutes: 10_080,
    });

    // 建立校准点：0% -> 20% -> 40%（每 20% 约 200k output tokens）
    const t1 = "2026-11-24T01:00:00.000Z";
    const t2 = "2026-11-24T02:00:00.000Z";
    const t3 = "2026-11-24T03:00:00.000Z";
    const t4 = "2026-11-24T04:00:00.000Z";
    store.saveAccounts([account]);
    store.savePage(
      "mac",
      "incremental",
      {
        records: [
          makeUsage("u1", "2026-11-24T01:30:00.000Z", 200_000),
          makeUsage("u2", "2026-11-24T02:30:00.000Z", 200_000),
          // 采样冻结后新增 200k output tokens（对应 +20%）
          makeUsage("u3", "2026-11-24T03:30:00.000Z", 200_000),
        ],
        nextCursor: "3",
        hasMore: false,
      },
      t4,
    );
    store.saveQuotas(
      [
        makeQuota("q1", 0, t1),
        makeQuota("q2", 20, t2),
        makeQuota("q3", 40, t3),
      ],
      t3,
    );
    const resolver = createAccountResolver(store.accounts());
    index.replace(store.usage().map((row) => toLedgerRecord(row, resolver)));

    // 1. sampledAt === now 时真实 ReportIndex.sumWindow 不抛 RangeError
    const atSample = indexedSnapshot(
      store,
      null,
      t3,
      "subscription",
      (accountId, start, end, basis, scope) =>
        index.sumWindow(accountId, start, end, basis, scope),
    );
    expect(atSample.accounts[0]!.sevenDayThirdParty!.percent).toBe(40);
    expect(atSample.accounts[0]!.sevenDayThirdParty!.estimated).toBeUndefined();

    // 2. 采样后发生新消费，liveSnapshot 与 indexedSnapshot 均推算到 ~60%
    const live = liveSnapshot(store, null, 7, t4, "subscription");
    const indexed = indexedSnapshot(
      store,
      null,
      t4,
      "subscription",
      (accountId, start, end, basis, scope) =>
        index.sumWindow(accountId, start, end, basis, scope),
    );
    const liveWin = live.accounts[0]!.sevenDayThirdParty!;
    const idxWin = indexed.accounts[0]!.sevenDayThirdParty!;
    expect(liveWin.percent).toBe(60);
    expect(liveWin.estimated).toBe(true);
    expect(liveWin.forecast).toBeNull();
    expect(idxWin.percent).toBe(60);
    expect(idxWin.estimated).toBe(true);
    expect(idxWin.estimate?.usd).toBe(liveWin.estimate?.usd);
    expect(
      new Decimal(liveWin.estimate!.usd!).sub(liveWin.periodUsd!).toNumber(),
    ).toBeGreaterThan(0);

    // 3. quota_snapshots 原表从未被改写，新真实采样到达后立刻回到权威读数
    expect(store.quotas().map((q) => q.fact.percent)).toEqual([0, 20, 40]);
    store.saveQuotas([makeQuota("q4", 62, t4)], t4);
    const refreshed = liveSnapshot(
      store,
      null,
      7,
      "2026-11-24T04:01:00.000Z",
      "subscription",
    );
    expect(refreshed.accounts[0]!.sevenDayThirdParty!.percent).toBe(62);
    expect(
      refreshed.accounts[0]!.sevenDayThirdParty!.estimated,
    ).toBeUndefined();
  } finally {
    index.close();
    store.close();
  }
});

test("ViewService awaitRefresh returns fresh drift immediately and expiry clears estimated", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterleaf-quota-drift-view-"));
  const path = join(dir, "ledger.sqlite");
  const book = await loadPriceBook();
  const store = new LedgerStore(path, book);
  let reports: ViewService | undefined;
  try {
    const baseMs = Date.now();
    const resetsAt = new Date(baseMs + 3 * 86_400_000).toISOString();
    const t1 = new Date(baseMs - 300_000).toISOString();
    const t2 = new Date(baseMs - 180_000).toISOString();
    const t3 = new Date(baseMs - 60_000).toISOString();
    store.saveAccounts([
      {
        sourceId: "mac",
        externalId: "ara",
        name: "Google Ara",
        platform: "google",
        kind: "subscription",
        plan: "ultra-20x",
        parentExternalId: null,
        subjectKey: null,
      },
    ]);
    const usageRow = (id: string, at: string): UsageFact => ({
      sourceId: "mac",
      externalId: id,
      accountExternalId: "ara",
      occurredAt: at,
      model: "claude-opus-4-6",
      upstreamModel: null,
      tier: "standard",
      tokens: {
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite5m: null,
        cacheWrite1h: null,
        output: 200_000,
        reasoning: null,
      },
      gatewayCost: null,
      gatewayBilled: null,
      upstreamUsd: null,
      upstreamCredits: null,
      metadata: {},
    });
    store.savePage(
      "mac",
      "incremental",
      {
        records: [
          usageRow("u1", new Date(baseMs - 240_000).toISOString()),
          usageRow("u2", new Date(baseMs - 120_000).toISOString()),
        ],
        nextCursor: "2",
        hasMore: false,
      },
      t3,
    );
    store.saveQuotas(
      [
        {
          sourceId: "mac",
          externalId: "q1",
          accountExternalId: "ara",
          window: "seven-day-3p",
          percent: 0,
          sampledAt: t1,
          resetsAt,
          windowMinutes: 10_080,
        },
        {
          sourceId: "mac",
          externalId: "q2",
          accountExternalId: "ara",
          window: "seven-day-3p",
          percent: 20,
          sampledAt: t2,
          resetsAt,
          windowMinutes: 10_080,
        },
        {
          sourceId: "mac",
          externalId: "q3",
          accountExternalId: "ara",
          window: "seven-day-3p",
          percent: 40,
          sampledAt: t3,
          resetsAt,
          windowMinutes: 10_080,
        },
      ],
      t3,
    );

    const query: ViewQuery = {
      filter: { days: 1, model: "all", account: "all", search: "" },
      unit: "usd",
      granularity: "day",
      dimension: "model",
      page: 0,
      pageSize: 1,
      sort: "occurredAt",
      desc: true,
    };
    let clock = baseMs;
    reports = new ViewService(path, book, {
      refreshIntervalMs: 0,
      indexCatchUpIntervalMs: 0,
      cachePath: null,
      now: () => clock,
    });

    const initial = await reports.read(query, "subscription");
    expect(initial.accounts[0]!.sevenDayThirdParty!.percent).toBe(40);
    expect(initial.accounts[0]!.sevenDayThirdParty!.estimated).toBeUndefined();

    // 写入采样后的新消费，awaitRefresh=true 在同一次调用内拿到推算结果
    const tPost = new Date(baseMs - 10_000).toISOString();
    store.savePage(
      "mac",
      "incremental",
      {
        records: [usageRow("u3", tPost)],
        nextCursor: "3",
        hasMore: false,
      },
      tPost,
    );
    const updated = await reports.read(
      query,
      "subscription",
      undefined,
      true,
      true,
    );
    expect(updated.accounts[0]!.sevenDayThirdParty!.percent).toBe(60);
    expect(updated.accounts[0]!.sevenDayThirdParty!.estimated).toBe(true);

    // 跨过重置点后 expireWindow 剥离 estimated，摘要不带 estimated
    clock = Date.parse(resetsAt) + 1;
    const expired = await reports.read(query, "subscription", undefined, false);
    const expiredWin = expired.accounts[0]!.sevenDayThirdParty!;
    expect(expiredWin.state).toBe("expired");
    expect(expiredWin.percent).toBe(0);
    expect(expiredWin.estimated).toBeUndefined();
    const expiredSummary = buildQuotaSummary(
      new Date(clock).toISOString(),
      expired.accounts,
      { archived: [], hidden: [], aliases: {} },
      {},
    );
    expect(
      expiredSummary.accounts[0]!.windows.sevenDayThirdParty!.estimated,
    ).toBeUndefined();
  } finally {
    await reports?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("quotaLabel prefixes ~ only on estimated active windows", () => {
  const asOf = "2026-11-27T06:00:00.000Z";
  expect(quotaLabel(makeWindow({ percent: 94, estimated: true }), asOf)).toBe(
    "已用 ~94%",
  );
  expect(quotaLabel(makeWindow({ percent: 50 }), asOf)).toBe("已用 50%");
});
