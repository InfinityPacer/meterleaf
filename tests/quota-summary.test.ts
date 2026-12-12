import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createApp } from "../src/server/app";
import { defaultPriceBook } from "../src/domain/default-prices";
import { LedgerStore } from "../src/storage/ledger";
import {
  COLLECTOR_ACCOUNT_DISPLAY_PATH,
  QUOTA_SUMMARY_PATH,
  buildQuotaSummary,
  buildTodaySummary,
  type QuotaSummary,
} from "../src/shared/quota-summary";
import type { LedgerView } from "../src/shared/ledger-view";
import type {
  AccountWindow,
  LedgerAccount,
  LedgerSnapshot,
} from "../src/shared/report";

const key = "mlk_quota-summary-key";
const digest = createHash("sha256").update(key).digest("hex");

function window(overrides: Partial<AccountWindow> = {}): AccountWindow {
  return {
    percent: 40,
    resetsAt: "2026-11-20T00:00:00.000Z",
    sampledAt: "2026-11-17T08:00:00.000Z",
    state: "active",
    periodUsd: "120",
    ...overrides,
  };
}

function account(overrides: Partial<LedgerAccount>): LedgerAccount {
  return {
    id: "mac:acct",
    name: "Claude Max 20x",
    plan: "max-20x",
    platform: "anthropic",
    kind: "subscription",
    sampledAt: null,
    fiveHour: null,
    sevenDay: null,
    ...overrides,
  };
}

test("summary lists visible subscription accounts with remaining value per window", () => {
  const summary = buildQuotaSummary(
    "2026-11-17T08:01:00.000Z",
    [
      account({
        id: "mac:alice",
        fiveHour: window({
          percent: 12,
          estimate: {
            usd: null,
            deltaPercent: null,
            reason: "window-unknown",
          },
        }),
        sevenDay: window({
          estimate: {
            usd: "300",
            deltaPercent: null,
            reason: "eligible",
          },
        }),
      }),
      account({ id: "gateway:key", kind: "api", plan: "api" }),
      account({ id: "mac:archived" }),
      account({ id: "mac:hidden" }),
    ],
    {
      archived: ["mac:archived"],
      hidden: ["mac:hidden"],
      aliases: { "mac:alice": "alice" },
    },
    { "mac:alice": ["mac:alice", "mac:bob"] },
  );
  expect(summary.accounts).toEqual([
    {
      id: "mac:alice",
      name: "alice",
      plan: "max-20x",
      platform: "anthropic",
      kind: "subscription",
      sampledAt: null,
      members: ["mac:alice", "mac:bob"],
      windows: {
        fiveHour: {
          percent: 12,
          resetsAt: "2026-11-20T00:00:00.000Z",
          sampledAt: "2026-11-17T08:00:00.000Z",
          state: "active",
          remaining: { usd: null },
          periodUsd: "120",
          estimate: {
            usd: null,
            deltaPercent: null,
            reason: "window-unknown",
          },
        },
        sevenDay: {
          percent: 40,
          resetsAt: "2026-11-20T00:00:00.000Z",
          sampledAt: "2026-11-17T08:00:00.000Z",
          state: "active",
          remaining: { usd: "180" },
          periodUsd: "120",
          estimate: {
            usd: "300",
            deltaPercent: null,
            reason: "eligible",
          },
        },
      },
    },
  ]);
});

test("members follow merges so a collector can find the account it is logged into", () => {
  const store = new LedgerStore(":memory:", defaultPriceBook);
  const accounts = ["alice", "bob"].map((externalId) => ({
    externalId,
    name: externalId,
    platform: "google",
    kind: "subscription" as const,
    plan: "Google AI Ultra",
    subjectKey: null,
  }));
  store.saveIngestBatch(
    "mac",
    {
      batchId: "b1",
      collector: { name: "test", version: "0" },
      accounts: accounts.map((item) => ({
        ...item,
        sourceId: "mac",
        parentExternalId: null,
      })),
      usage: [],
      quotas: [],
    },
    "2026-11-17T08:00:00.000Z",
  );
  store.setAccountMerge("mac:bob", "mac:alice");
  expect(store.accountMembers()).toEqual({
    "mac:alice": ["mac:alice", "mac:bob"],
  });
});

function setup(
  read: (options?: { activeRefresh?: boolean }) => Promise<QuotaSummary>,
) {
  return createApp({
    snapshot: () => ({}) as LedgerSnapshot,
    ingest: { keys: [{ sourceId: "mac", sha256: digest }], save() {} },
    quotaSummary: read,
    githubAuth: {
      clientId: "client-id",
      clientSecret: "client-secret-value",
      users: ["someone"],
      publicUrl: "https://meterleaf.example.test",
      sessionDays: 30,
    },
  });
}

test("only a collector key reads the summary, even when GitHub login guards the site", async () => {
  const summary: QuotaSummary = {
    schemaVersion: 1,
    asOf: "2026-11-17T08:01:00.000Z",
    accounts: [],
  };
  const app = setup(async () => summary);
  const get = (token?: string) =>
    app.inject({
      method: "GET",
      url: QUOTA_SUMMARY_PATH,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  expect((await get()).statusCode).toBe(401);
  expect((await get("mlk_wrong")).statusCode).toBe(401);
  const ok = await get(key);
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual(summary);
  // 写入密钥不能借此读取网页报表。
  const view = await app.inject({
    method: "GET",
    url: "/api/view",
    headers: { authorization: `Bearer ${key}` },
  });
  expect(view.statusCode).toBe(401);
});

test("a report still being built answers 202 so the collector keeps its last summary", async () => {
  const app = setup(async () => {
    throw Object.assign(new Error("building"), {
      code: "ERR_REPORT_BUILDING",
      since: "2026-11-17T08:00:00.000Z",
    });
  });
  const response = await app.inject({
    method: "GET",
    url: QUOTA_SUMMARY_PATH,
    headers: { authorization: `Bearer ${key}` },
  });
  expect(response.statusCode).toBe(202);
});

test("summary includes active account credits when reported", () => {
  const credits = {
    hasCredits: true,
    unlimited: false,
    balance: "10859.9461050000",
    sampledAt: "2026-11-26T04:40:11.300Z",
  };
  const summary = buildQuotaSummary(
    "2026-11-26T04:45:00.000Z",
    [
      account({
        id: "mac:codex",
        name: "Codex",
        plan: "prolite",
        platform: "openai",
        credits,
      }),
    ],
    { archived: [], hidden: [], aliases: {} },
    {},
  );
  expect(summary.accounts[0]?.credits).toEqual(credits);
});

test("summary includes non-subscription accounts that carry quota windows or credits and forwards today/report metadata", () => {
  const summary = buildQuotaSummary(
    "2026-11-30T06:25:00.000Z",
    [
      account({
        id: "mac:api-with-quota",
        name: "API Quota",
        kind: "api",
        plan: "api",
        shared: true,
        fiveHour: window({
          startsAt: "2026-11-30T02:00:00.000Z",
          stale: false,
          periodRequests: 14,
          periodTokens: 1_200_000,
          periodCacheRate: 88.5,
        }),
      }),
      account({
        id: "mac:plain-api",
        name: "Plain API",
        kind: "api",
        plan: "api",
      }),
    ],
    { archived: [], hidden: [], aliases: {} },
    {},
    {
      reportAsOf: "2026-11-30T06:24:00.000Z",
      reportStatus: { refreshing: false, rebuilding: false, lastError: null },
      today: {
        date: "2026-11-30",
        usd: "29.85",
        incompleteUsd: 0,
        tokens: 42_800_000,
        incompleteTokens: 0,
        requests: 184,
        cacheRate: 89.2,
      },
    },
  );
  expect(summary.accounts.map((item) => item.id)).toEqual([
    "mac:api-with-quota",
  ]);
  expect(summary.accounts[0]?.shared).toBe(true);
  expect(summary.accounts[0]?.windows.fiveHour?.startsAt).toBe(
    "2026-11-30T02:00:00.000Z",
  );
  expect(summary.accounts[0]?.windows.fiveHour?.periodCacheRate).toBe(88.5);
  expect(summary.reportAsOf).toBe("2026-11-30T06:24:00.000Z");
  expect(summary.today?.usd).toBe("29.85");
});

test("buildTodaySummary preserves null when all requests are unpriced and returns zero when empty", () => {
  const emptyView = {
    count: 0,
    usdSummary: { value: 0, hasKnown: false, knownRows: 0, incompleteRows: 0 },
    tokenSummary: {
      value: 0,
      hasKnown: false,
      knownRows: 0,
      incompleteRows: 0,
    },
    cacheRate: null,
  } as LedgerView["view"];
  expect(buildTodaySummary("2026-11-30", emptyView)).toEqual({
    date: "2026-11-30",
    usd: "0",
    incompleteUsd: 0,
    tokens: 0,
    incompleteTokens: 0,
    requests: 0,
    cacheRate: null,
  });

  const unpricedView = {
    count: 3,
    usdSummary: { value: 0, hasKnown: false, knownRows: 0, incompleteRows: 3 },
    tokenSummary: {
      value: 9000,
      hasKnown: true,
      knownRows: 3,
      incompleteRows: 0,
    },
    cacheRate: 75,
  } as LedgerView["view"];
  expect(buildTodaySummary("2026-11-30", unpricedView)).toEqual({
    date: "2026-11-30",
    usd: null,
    incompleteUsd: 3,
    tokens: 9000,
    incompleteTokens: 0,
    requests: 3,
    cacheRate: 75,
  });
});

test("refresh=1 query param forwards activeRefresh to quotaSummary handler", async () => {
  const seen: boolean[] = [];
  const app = setup(async (options) => {
    seen.push(Boolean(options?.activeRefresh));
    return {
      schemaVersion: 1,
      asOf: "2026-11-30T06:25:00.000Z",
      accounts: [],
    };
  });
  await app.inject({
    method: "GET",
    url: QUOTA_SUMMARY_PATH,
    headers: { authorization: `Bearer ${key}` },
  });
  await app.inject({
    method: "GET",
    url: `${QUOTA_SUMMARY_PATH}?refresh=1`,
    headers: { authorization: `Bearer ${key}` },
  });
  expect(seen).toEqual([false, true]);
});

test("buildQuotaSummary sorts accounts by server order and includes grouping preference", () => {
  const summary = buildQuotaSummary(
    "2026-11-30T08:00:00.000Z",
    [
      account({ id: "mac:a", name: "Alpha" }),
      account({ id: "mac:b", name: "Beta" }),
      account({ id: "mac:c", name: "Gamma" }),
    ],
    { archived: [], hidden: [], aliases: {} },
    {},
    { order: ["mac:c", "mac:a"], grouping: true },
  );
  expect(summary.accounts.map((item) => item.id)).toEqual([
    "mac:c",
    "mac:a",
    "mac:b",
  ]);
  expect(summary.order).toEqual(["mac:c", "mac:a"]);
  expect(summary.grouping).toBe(true);
});

test("collector account-display route updates order and grouping with ingest key even under GitHub auth", async () => {
  const store = new LedgerStore(":memory:", defaultPriceBook);
  const app = createApp({
    snapshot: () => ({}) as LedgerSnapshot,
    ingest: { keys: [{ sourceId: "mac", sha256: digest }], save() {} },
    accountArchive: {
      read: () => store.archivedAccounts(),
      write: (id, archived) => store.setAccountArchived(id, archived),
      hidden: () => store.hiddenAccounts(),
      hide: (id) => store.hideAccount(id),
      aliases: () => store.accountAliases(),
      setAlias: (id, alias) => store.setAccountAlias(id, alias),
      order: () => store.accountOrder(),
      setOrder: (order) => store.setAccountOrder(order),
      grouping: () => store.accountGrouping(),
      setGrouping: (grouping) => store.setAccountGrouping(grouping),
    },
    githubAuth: {
      clientId: "client-id",
      clientSecret: "client-secret-value",
      users: ["someone"],
      publicUrl: "https://meterleaf.example.test",
      sessionDays: 30,
    },
  });

  const unauth = await app.inject({
    method: "PUT",
    url: COLLECTOR_ACCOUNT_DISPLAY_PATH,
    payload: { order: ["mac:b", "mac:a"] },
  });
  expect(unauth.statusCode).toBe(401);

  const ok = await app.inject({
    method: "PUT",
    url: COLLECTOR_ACCOUNT_DISPLAY_PATH,
    headers: { authorization: `Bearer ${key}` },
    payload: { order: ["mac:b", "mac:a", "mac:b"], grouping: true },
  });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual({ order: ["mac:b", "mac:a"], grouping: true });
  expect(store.accountOrder()).toEqual(["mac:b", "mac:a"]);
  expect(store.accountGrouping()).toBe(true);
});

test("account order & grouping accept long UTF-8 IDs, >500 entries, bump ledger revision, and distinguish unset grouping", async () => {
  const store = new LedgerStore(":memory:", defaultPriceBook);
  const app = createApp({
    snapshot: () => ({}) as LedgerSnapshot,
    ingest: { keys: [{ sourceId: "mac", sha256: digest }], save() {} },
    accountArchive: {
      read: () => store.archivedAccounts(),
      write: (id, archived) => store.setAccountArchived(id, archived),
      hidden: () => store.hiddenAccounts(),
      hide: (id) => store.hideAccount(id),
      aliases: () => store.accountAliases(),
      setAlias: (id, alias) => store.setAccountAlias(id, alias),
      order: () => store.accountOrder(),
      setOrder: (order) => store.setAccountOrder(order),
      grouping: () => store.accountGroupingPreference(),
      setGrouping: (grouping) => store.setAccountGrouping(grouping),
    },
  });

  // 未显式设置分组时返回 null，避免覆盖旧客户端 localStorage 中的 true。
  const initial = (await app.inject("/api/accounts/archive")).json<{
    order: string[];
    grouping: boolean | null;
  }>();
  expect(initial.grouping).toBeNull();
  const rev0 = store.revision();

  // 支持 904 字符长 ID 与超过 500 项的完整顺序（对齐 preferences.ts 合同）。
  const longId = `src:${"a".repeat(900)}`;
  const manyIds = [
    longId,
    ...Array.from({ length: 520 }, (_, idx) => `src:acc-${idx}`),
  ];
  const webPut = await app.inject({
    method: "PUT",
    url: "/api/accounts/archive",
    payload: { order: manyIds },
  });
  expect(webPut.statusCode).toBe(200);
  expect(store.accountOrder()).toEqual(manyIds);
  const rev1 = store.revision();
  expect(rev1).toBeGreaterThan(rev0);

  // 重复写入相同顺序不无谓推进版本。
  const samePut = await app.inject({
    method: "PUT",
    url: "/api/accounts/archive",
    payload: { order: manyIds },
  });
  expect(samePut.statusCode).toBe(200);
  expect(store.revision()).toBe(rev1);

  // 采集器接口同样支持长 ID 与 >500 项，并显式写入 grouping=false 推进版本。
  const collectorPut = await app.inject({
    method: "PUT",
    url: COLLECTOR_ACCOUNT_DISPLAY_PATH,
    headers: { authorization: `Bearer ${key}` },
    payload: { order: [...manyIds].reverse(), grouping: false },
  });
  expect(collectorPut.statusCode).toBe(200);
  expect(store.accountOrder().length).toBe(521);
  expect(store.accountOrder()[0]).toBe("src:acc-519");
  expect(store.accountGroupingPreference()).toBe(false);
  expect(store.revision()).toBeGreaterThan(rev1);

  const after = (await app.inject("/api/accounts/archive")).json<{
    grouping: boolean | null;
  }>();
  expect(after.grouping).toBe(false);
});

test("buildQuotaSummary attaches per-account today and lifetime usage when available", () => {
  const summary = buildQuotaSummary(
    "2026-12-13T03:00:00.000Z",
    [
      account({
        id: "mac:omp-google-ultra-tern",
        name: "Google Ultra (tern)",
        plan: "Google AI Ultra",
        platform: "google",
        kind: "subscription",
        lifetime: {
          count: 247,
          tokens: 36_150_000,
          usd: "48.9",
          incompleteTokens: 0,
          incompleteUsd: 0,
        },
      }),
      account({
        id: "mac:unpriced",
        name: "Unpriced Sub",
        plan: "pro",
        platform: "google",
        kind: "subscription",
        lifetime: {
          count: 3,
          tokens: null,
          usd: null,
          incompleteTokens: 3,
          incompleteUsd: 3,
        },
      }),
    ],
    { archived: [], hidden: [], aliases: {} },
    {},
    {
      accountToday: {
        "mac:omp-google-ultra-tern": {
          count: 0,
          tokens: 0,
          usd: "0",
          incompleteTokens: 0,
          incompleteUsd: 0,
        },
        "mac:unpriced": {
          count: 1,
          tokens: null,
          usd: null,
          incompleteTokens: 1,
          incompleteUsd: 1,
        },
      },
    },
  );
  expect(summary.accounts[0]?.usage).toEqual({
    today: {
      count: 0,
      tokens: 0,
      usd: "0",
      incompleteTokens: 0,
      incompleteUsd: 0,
    },
    lifetime: {
      count: 247,
      tokens: 36_150_000,
      usd: "48.9",
      incompleteTokens: 0,
      incompleteUsd: 0,
    },
  });
  expect(summary.accounts[1]?.usage).toEqual({
    today: {
      count: 1,
      tokens: null,
      usd: null,
      incompleteTokens: 1,
      incompleteUsd: 1,
    },
    lifetime: {
      count: 3,
      tokens: null,
      usd: null,
      incompleteTokens: 3,
      incompleteUsd: 3,
    },
  });
});
