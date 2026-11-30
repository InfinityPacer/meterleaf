import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Charge, Valuation } from "../src/domain/pricing";
import type {
  LedgerRecord,
  LedgerSnapshot,
  ReportFilter,
} from "../src/shared/report";
import { createLedgerView, type ViewQuery } from "../src/shared/ledger-view";
import { ReportIndex } from "../src/storage/report-index";

const asOf = "2026-09-09T04:37:00.000Z";
const emptyFilter: ReportFilter = {
  days: 1,
  model: "all",
  account: "all",
  search: "",
};

test("account lifetime uses cached hour aggregates and invalidates revisions, moves and deletions", () => {
  const index = new ReportIndex(":memory:");
  try {
    const a = row("a", "2026-08-01T00:00:00Z");
    const b = row("b", "2026-09-01T00:00:00Z", {
      accountId: "account-b",
      usd: "0.20",
      valuation: { version: "test-v1", usd: charge("0.20") },
    });
    index.replace([a, b]);
    expect(index.accountLifetime("account-a")).toMatchObject({
      count: 1,
      tokens: 100,
      usd: "0.1",
    });
    expect(index.accountLifetime("account-b").usd).toBe("0.2");
    const queries = spyOn(index.db, "query");
    index.accountLifetime("account-a");
    expect(
      queries.mock.calls.some(
        ([sql]) =>
          sql.includes("FROM report_hours") ||
          sql.includes("FROM report_records"),
      ),
    ).toBe(false);
    queries.mockRestore();
    index.apply([{ ...a, accountId: "account-b", input: 110 }], []);
    expect(index.accountLifetime("account-a")).toMatchObject({
      count: 0,
      tokens: 0,
      usd: "0",
    });
    expect(index.accountLifetime("account-b")).toMatchObject({
      count: 2,
      tokens: 300,
      usd: "0.3",
    });
    index.apply([], ["b"]);
    expect(index.accountLifetime("account-b").count).toBe(1);
    index.replace([]);
    expect(index.accountLifetime("account-b").count).toBe(0);
  } finally {
    index.close();
  }
});

test("full replacement restores every secondary index and rolls back on failure", () => {
  const index = new ReportIndex(":memory:");
  const indexes = () =>
    index.db
      .query<{ name: string; sql: string }, []>(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name",
      )
      .all();
  try {
    const before = indexes();
    expect(before.length).toBeGreaterThan(10);
    index.replace([
      row("a", "2026-08-01T00:00:00Z"),
      row("b", "2026-09-01T00:00:00Z"),
    ]);
    expect(indexes()).toEqual(before);
    expect(index.accountLifetime("account-a").count).toBe(2);
    expect(() =>
      index.replace(
        (function* () {
          yield row("c", "2026-09-02T00:00:00Z");
          throw new Error("source read failed");
        })(),
      ),
    ).toThrow("source read failed");
    expect(indexes()).toEqual(before);
    expect(index.accountLifetime("account-a").count).toBe(2);
  } finally {
    index.close();
  }
});

test("detail pages sort both directions from one ascending index without a temporary sort", () => {
  const index = new ReportIndex(":memory:");
  try {
    index.replace(fixtureRows());
    const names = index.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL",
      )
      .all()
      .map((entry) => entry.name);
    // 降序副本与主键重复的小时索引只会增加每条新用量的写入。
    expect(
      names.filter(
        (name) =>
          name.endsWith("_desc") ||
          name.startsWith("report_records_page_time") ||
          name === "report_hours_time",
      ),
    ).toEqual([]);

    const queries = spyOn(index.db, "query");
    for (const filter of [
      emptyFilter,
      { ...emptyFilter, model: "model-b" },
      { ...emptyFilter, search: "fixture" },
    ])
      for (const sort of [
        "",
        "occurredAt",
        "model",
        "accountId",
        "input",
        "cacheRead",
        "cacheRate",
        "output",
        "firstTokenMs",
        "durationMs",
        "usd",
      ])
        for (const desc of [false, true])
          index.read(metadata(), query({ filter, sort, desc, pageSize: 2 }));
    const pages = [
      ...new Set(
        queries.mock.calls
          .map(([sql]) => sql)
          .filter((sql) => sql.includes("ORDER BY") && sql.includes("LIMIT")),
      ),
    ];
    queries.mockRestore();
    expect(pages.length).toBeGreaterThanOrEqual(16);
    for (const sql of pages) {
      const plan = index.db
        .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((step) => step.detail)
        .join(" | ");
      expect(plan).toContain("USING INDEX report_records_");
      expect(plan).not.toContain("TEMP B-TREE");
    }
  } finally {
    index.close();
  }
});

test("account lifetime preserves unknown token and price boundaries", () => {
  const index = new ReportIndex(":memory:");
  try {
    index.replace([
      row("unknown", "2026-09-01T00:00:00Z", {
        input: null,
        cacheRead: null,
        cacheWrite: null,
        output: null,
        usd: null,
        valuation: undefined,
      }),
    ]);
    expect(index.accountLifetime("account-a")).toMatchObject({
      count: 1,
      tokens: null,
      usd: null,
      incompleteTokens: 1,
      incompleteUsd: 1,
    });
  } finally {
    index.close();
  }
});

test("quota boundaries seek hours instead of scanning the account period", () => {
  const index = new ReportIndex(":memory:");
  try {
    index.replace([
      row("before", "2026-09-02T01:14:59.999Z"),
      row("start", "2026-09-02T01:15:00.000Z"),
      row("middle", "2026-09-05T12:00:00.000Z"),
      row("end", "2026-09-09T01:15:00.000Z"),
      row("after", "2026-09-09T01:15:00.001Z"),
      row("other", "2026-09-02T01:15:00.000Z", { accountId: "account-b" }),
    ]);
    const queries = spyOn(index.db, "query");
    try {
      expect(
        index.sumWindow(
          "account-a",
          "2026-09-02T01:15:00.000Z",
          "2026-09-09T01:15:00.000Z",
        ),
      ).toEqual({
        count: 3,
        tokens: 300,
        usd: "0.3",
        cacheRate: (1 / 3) * 100,
      });
      const boundaries = queries.mock.calls
        .map(([sql]) => sql)
        .filter((sql) => sql.includes("FROM report_records r"));
      expect(boundaries).toHaveLength(1);
      for (const sql of boundaries)
        expect(sql).toContain("INDEXED BY report_records_hour");
    } finally {
      queries.mockRestore();
    }
  } finally {
    index.close();
  }
});

test("replays write nothing and evidence-only updates preserve hour aggregates", () => {
  const index = new ReportIndex(":memory:");
  const original = row("evidence", "2026-09-09T01:00:00.000Z");
  const writes = () =>
    index.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
  try {
    index.replace([original]);
    const before = writes();
    const hours = index.db.query("SELECT * FROM report_hours").all();
    index.apply([original], []);
    expect(writes()).toBe(before);
    const corrected = { ...original, gatewayCost: "123" };
    index.apply([corrected], []);
    expect(writes() - before).toBe(1);
    expect(index.db.query("SELECT * FROM report_hours").all()).toEqual(hours);
    expect(index.read(metadata(), query()).records[0]?.gatewayCost).toBe("123");
    index.apply([{ ...corrected, input: null, accountId: "account-b" }], []);
    expect(index.read(metadata(), query()).records[0]).toMatchObject({
      input: null,
      accountId: "account-b",
    });
    expect(index.db.query("SELECT * FROM report_hours").all()).not.toEqual(
      hours,
    );
  } finally {
    index.close();
  }
});

test("new usage updates only affected hour groups without rereading their details", () => {
  const index = new ReportIndex(":memory:");
  const reference = new ReportIndex(":memory:");
  const original = Array.from({ length: 1000 }, (_, i) =>
    row(`existing-${i}`, "2026-09-09T01:00:00.000Z"),
  );
  const additions = [
    row("new-a", "2026-09-09T01:30:00.000Z"),
    row("new-b", "2026-09-09T01:35:00.000Z", { input: null, tier: "unknown" }),
    row("new-c", "2026-09-09T01:35:00.000Z", { accountId: "other" }),
    row("new-d", "2026-09-09T02:35:00.000Z", { model: "other" }),
  ];
  try {
    index.replace(original);
    reference.replace([...original, ...additions]);
    const queries = spyOn(index.db, "query");
    try {
      index.apply(additions, []);
      expect(
        queries.mock.calls.some(([sql]) =>
          /FROM report_records\s+WHERE hour_start=/.test(sql),
        ),
      ).toBe(false);
    } finally {
      queries.mockRestore();
    }
    expect(
      index.db
        .query(
          "SELECT * FROM report_hours ORDER BY hour_start, account_id, model",
        )
        .all(),
    ).toEqual(
      reference.db
        .query(
          "SELECT * FROM report_hours ORDER BY hour_start, account_id, model",
        )
        .all(),
    );
  } finally {
    index.close();
    reference.close();
  }
});

test("search aggregates use a covering filter index with unchanged results", () => {
  const index = new ReportIndex(":memory:");
  const records = [
    row("matching", "2026-09-09T01:00:00.000Z"),
    row("other", "2026-09-09T02:00:00.000Z"),
    row("matching-old", "2026-09-07T02:00:00.000Z"),
  ];
  try {
    index.replace(records);
    const reads = spyOn(index.db, "query");
    try {
      for (const search of ["MATCHING", "not-present", "matching%"]) {
        const current = query({
          filter: { ...emptyFilter, search, account: "account-a" },
        });
        const actual = index.read(metadata(), current);
        const expected = createLedgerView(
          {
            ...metadata(),
            records,
          },
          current,
        );
        expect(actual.view).toEqual(expected.view);
        expect(actual.records.map((record) => record.id)).toEqual(
          expected.records.map((record) => record.id),
        );
      }
      const scans = reads.mock.calls
        .map(([sql]) => sql)
        .filter(
          (sql) =>
            sql.includes("instr(r.search_text") && !sql.includes("r.payload"),
        );
      expect(scans.length).toBeGreaterThan(0);
      for (const sql of scans)
        expect(sql).toContain("INDEXED BY report_records_search_time");
    } finally {
      reads.mockRestore();
    }
  } finally {
    index.close();
  }
});

test("empty searches and pages do not scan the detail sort index", () => {
  const index = new ReportIndex(":memory:");
  try {
    index.replace([row("present", "2026-09-09T01:00:00.000Z")]);
    for (const current of [
      query({ filter: { ...emptyFilter, search: "not-present" } }),
      query({ page: 10 }),
    ]) {
      const prepared = index.prepare(metadata(), current);
      const reads = spyOn(index.db, "query");
      try {
        expect(index.materialize(prepared).records).toEqual([]);
        expect(reads.mock.calls).toEqual([]);
      } finally {
        reads.mockRestore();
      }
    }
  } finally {
    index.close();
  }
});

test("mixed inserts corrections and deletions match rebuilding including repeated IDs", () => {
  const index = new ReportIndex(":memory:");
  const reference = new ReportIndex(":memory:");
  const original = row("original", "2026-09-09T01:00:00.000Z");
  const inserted = row("inserted", "2026-09-09T01:20:00.000Z");
  const moved = {
    ...inserted,
    occurredAt: "2026-09-09T03:00:00.000Z",
    accountId: "other",
    input: null,
  };
  const temporary = row("temporary", "2026-09-09T04:00:00.000Z");
  const survivor = row("survivor", "2026-09-09T01:20:00.000Z");
  try {
    index.replace([original]);
    index.applyChanges([
      { id: inserted.id, record: inserted },
      { id: inserted.id, record: moved },
      { id: temporary.id, record: temporary },
      { id: temporary.id, record: null },
      { id: survivor.id, record: survivor },
      { id: original.id, record: null },
    ]);
    reference.replace([moved, survivor]);
    const hours = () =>
      index.db
        .query(
          "SELECT * FROM report_hours ORDER BY hour_start, account_id, model",
        )
        .all();
    expect(hours()).toEqual(
      reference.db
        .query(
          "SELECT * FROM report_hours ORDER BY hour_start, account_id, model",
        )
        .all(),
    );
    const before = hours();
    const records = index.db
      .query("SELECT * FROM report_records ORDER BY id")
      .all();
    expect(() =>
      index.applyChanges(
        (function* () {
          yield { id: temporary.id, record: temporary };
          throw new Error("source stream failed");
        })(),
      ),
    ).toThrow("source stream failed");
    expect(hours()).toEqual(before);
    expect(
      index.db.query("SELECT * FROM report_records ORDER BY id").all(),
    ).toEqual(records);
    index.apply([], [moved.id, survivor.id]);
    expect(hours()).toEqual([]);
  } finally {
    index.close();
    reference.close();
  }
});

function charge(amount: string | null): Charge {
  return {
    amount,
    basis: amount === null ? "unpriced" : "estimated",
    reason: amount === null ? "fixture-missing" : "fixture",
    assumedStandard: false,
  };
}

function row(
  id: string,
  occurredAt: string,
  overrides: Partial<LedgerRecord> = {},
): LedgerRecord {
  const usd =
    overrides.usd !== undefined
      ? overrides.usd
      : overrides.valuation !== undefined
        ? overrides.valuation.usd.amount
        : "0.10";
  const valuation: Valuation | undefined =
    "valuation" in overrides
      ? overrides.valuation
      : {
          version: "test-v1",
          usd: charge(usd),
        };
  return {
    id,
    occurredAt,
    accountId: "account-a",
    model: "model-a",
    input: 10,
    cacheRead: 20,
    cacheWrite: 30,
    output: 40,
    usd,
    tier: "standard",
    quality: usd === null ? "unpriced" : "estimated",
    priceVersion: "test-v1",
    ...(valuation ? { valuation } : {}),
    ...overrides,
  };
}

function metadata(
  accounts: LedgerSnapshot["accounts"] = [],
): Omit<LedgerSnapshot, "records"> {
  return {
    mode: "live",
    asOf,
    accounts,
  };
}

function query(overrides: Partial<ViewQuery> = {}): ViewQuery {
  return {
    filter: emptyFilter,
    unit: "usd",
    granularity: "day",
    dimension: "day",
    page: 0,
    pageSize: 20,
    sort: "",
    desc: false,
    ...overrides,
  };
}

function fixtureRows(): LedgerRecord[] {
  const values = [
    ["2026-09-07T04:38:00.000Z", "model-a", "account-a"],
    ["2026-09-07T08:00:00.000Z", "model-b", "account-b"],
    ["2026-09-07T12:15:00.000Z", "model-c", "account-a"],
    ["2026-09-07T16:37:00.000Z", "model-a", "account-b"],
    ["2026-09-07T20:59:59.999Z", "model-b", "account-a"],
    ["2026-09-08T00:00:00.000Z", "model-c", "account-c"],
    ["2026-09-08T04:36:59.999Z", "model-a", "account-a"],
    ["2026-09-08T04:37:00.000Z", "model-b", "account-b"],
    ["2026-09-08T05:00:00.000Z", "model-c", "account-c"],
    ["2026-09-08T12:30:00.000Z", "model-a", "account-a"],
    ["2026-09-08T16:00:00.000Z", "model-b", "account-b"],
    ["2026-09-08T23:59:59.999Z", "model-c", "account-a"],
    ["2026-09-09T04:37:00.000Z", "model-a", "account-b"],
  ] as const;
  return values.map(([occurredAt, model, accountId], index) => {
    const missing = index % 6;
    const usd = missing === 5 ? null : `${index + 1}.0000000000000000001`;
    return row(`fixture-${String(index).padStart(2, "0")}`, occurredAt, {
      model,
      accountId,
      input: missing === 1 || missing === 5 ? null : 10 + index,
      cacheRead: missing === 2 || missing === 5 ? null : 20 + index,
      cacheWrite: missing === 3 || missing === 5 ? null : 30 + index,
      output: missing === 4 || missing === 5 ? null : 40 + index,
      usd,
      tier: index % 4 === 0 ? "unknown" : "standard",
      quality: usd === null ? "unpriced" : "estimated",
      valuation: {
        version: "test-v1",
        usd: charge(usd),
      },
    });
  });
}

describe("ReportIndex", () => {
  test("prepares contributions once and materializes sorted USD pages without accountLifetime reads", () => {
    const index = new ReportIndex(":memory:");
    try {
      index.replace([
        row("lower-usd", "2026-09-09T01:00:00.000Z", {
          usd: "0.10",
          valuation: {
            version: "test-v1",
            usd: charge("0.10"),
          },
        }),
        row("higher-usd", "2026-09-09T02:00:00.000Z", {
          usd: "0.20",
          valuation: {
            version: "test-v1",
            usd: charge("0.20"),
          },
        }),
      ]);
      const loadContributions = spyOn(
        index as unknown as {
          loadContributions: (...args: unknown[]) => unknown;
        },
        "loadContributions",
      );
      const accountLifetime = spyOn(index, "accountLifetime");
      const prepared = index.prepare(
        metadata(),
        query({ sort: "usd", pageSize: 1 }),
      );
      const view = index.materialize(prepared);

      expect(loadContributions).toHaveBeenCalledTimes(2);
      expect(view.records.map((record) => record.id)).toEqual(["lower-usd"]);
      expect(accountLifetime).not.toHaveBeenCalled();
      expect(view.view.accountUsage?.["account-a"]?.usd).toBe("0.3");
    } finally {
      index.close();
    }
  });

  test("account usage follows date filters and ignores pagination", () => {
    const index = new ReportIndex(":memory:");
    const accounts = [
      {
        id: "account-a",
        name: "A",
        plan: "",
        kind: "unknown" as const,
        sampledAt: null,
        fiveHour: null,
        sevenDay: null,
      },
      {
        id: "account-b",
        name: "B",
        plan: "",
        kind: "unknown" as const,
        sampledAt: null,
        fiveHour: null,
        sevenDay: null,
      },
      {
        id: "account-c",
        name: "C",
        plan: "",
        kind: "unknown" as const,
        sampledAt: null,
        fiveHour: null,
        sevenDay: null,
      },
    ];
    const records = [
      row("current-a-1", "2026-09-08T00:00:00.000Z", {
        accountId: "account-a",
        model: "model-target",
        usd: "0.10",
        valuation: {
          version: "test-v1",
          usd: charge("0.10"),
        },
      }),
      row("current-a-2", "2026-09-08T01:00:00.000Z", {
        accountId: "account-a",
        model: "model-target",
        usd: "0.20",
        valuation: {
          version: "test-v1",
          usd: charge("0.20"),
        },
      }),
      row("current-b", "2026-09-08T02:00:00.000Z", {
        accountId: "account-b",
        model: "model-other",
        usd: "0.30",
        valuation: {
          version: "test-v1",
          usd: charge("0.30"),
        },
      }),
      row("outside", "2026-09-07T12:00:00.000Z", {
        accountId: "account-a",
        usd: "9.00",
      }),
    ];
    const filter = {
      ...emptyFilter,
      dateRange: { from: "2026-09-08", to: "2026-09-08" },
    };
    try {
      index.replace(records);
      const firstPage = index.read(
        metadata(accounts),
        query({ filter, page: 0, pageSize: 1 }),
      );
      const secondPage = index.read(
        metadata(accounts),
        query({ filter, page: 1, pageSize: 1 }),
      );

      expect(firstPage.records).toHaveLength(1);
      expect(secondPage.records).toHaveLength(1);
      expect(secondPage.view.accountUsage).toEqual(firstPage.view.accountUsage);
      expect(firstPage.view.accountUsage).toEqual({
        "account-a": {
          count: 2,
          tokens: 200,
          usd: "0.3",
          incompleteTokens: 0,
          incompleteUsd: 0,
        },
        "account-b": {
          count: 1,
          tokens: 100,
          usd: "0.3",
          incompleteTokens: 0,
          incompleteUsd: 0,
        },
        "account-c": {
          count: 0,
          tokens: 0,
          usd: "0",
          incompleteTokens: 0,
          incompleteUsd: 0,
        },
      });
    } finally {
      index.close();
    }
  });

  test("persists more than 50000 records and applies corrections without truncating summaries", async () => {
    const directory = await mkdtemp(
      join(process.env.TMPDIR ?? "/tmp", "meterleaf-report-scale-"),
    );
    const path = join(directory, "index.sqlite");
    let index = new ReportIndex(path);
    const count = 50_001;
    const at = "2026-09-08T12:00:00.000Z";
    const currentQuery = query({
      filter: {
        ...emptyFilter,
        dateRange: { from: "2026-09-08", to: "2026-09-08" },
      },
      pageSize: 12,
      sort: "occurredAt",
    });
    try {
      index.replace(
        (function* () {
          for (let id = 0; id < count; id++)
            yield row(`scale-${String(id).padStart(5, "0")}`, at);
        })(),
      );
      index.close();
      index = new ReportIndex(path);
      const first = index.read(metadata(), currentQuery);
      const second = index.read(metadata(), { ...currentQuery, page: 1 });
      expect(first.view.count).toBe(count);
      expect(first.records).toHaveLength(12);
      expect(
        new Set(
          [...first.records, ...second.records].map((record) => record.id),
        ).size,
      ).toBe(24);
      expect(index.sumWindow("account-a", at, at)).toEqual({
        count: 50_001,
        tokens: 5_000_100,
        usd: "5000.1",
        cacheRate: (1 / 3) * 100,
      });
      const correction = row("scale-00000", at, { accountId: "account-b" });
      index.apply([correction], ["scale-00001"]);
      index.apply([correction], ["scale-00001"]);
      expect(index.read(metadata(), currentQuery).view.count).toBe(count - 1);
      expect(index.sumWindow("account-a", at, at)).toEqual({
        count: 49_999,
        tokens: 4_999_900,
        usd: "4999.9",
        cacheRate: (1 / 3) * 100,
      });
      expect(index.sumWindow("account-b", at, at)).toEqual({
        count: 1,
        tokens: 100,
        usd: "0.1",
        cacheRate: (1 / 3) * 100,
      });
    } finally {
      index.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("matches createLedgerView across filters, nulls, units, dimensions and pages", async () => {
    const directory = await mkdtemp(
      join(process.env.TMPDIR ?? "/tmp", "meterleaf-report-index-"),
    );
    const index = new ReportIndex(join(directory, "index.sqlite"));
    const records = fixtureRows();
    try {
      function* source() {
        for (const record of records) yield record;
      }
      index.replace(source());
      for (const filter of [
        emptyFilter,
        { ...emptyFilter, model: "model-b" },
        { ...emptyFilter, account: "account-a" },
        { ...emptyFilter, search: "FIXTURE-0" },
        {
          ...emptyFilter,
          dateRange: { from: "2026-09-08", to: "2026-09-08" },
        },
      ]) {
        for (const unit of ["usd", "tokens"] as const) {
          for (const granularity of ["hour", "day", "week"] as const) {
            for (const dimension of [
              "hour",
              "day",
              "week",
              "model",
              "account",
            ] as const) {
              for (const sort of [
                "",
                "model",
                "accountId",
                "input",
                "cacheRead",
                "cacheRate",
                "output",
                "firstTokenMs",
                "durationMs",
                "usd",
              ]) {
                for (const desc of [false, true]) {
                  const currentQuery = query({
                    filter,
                    unit,
                    granularity,
                    dimension,
                    sort,
                    desc,
                    page: 1,
                    pageSize: 2,
                  });
                  const expectedSnapshot = {
                    ...metadata(),
                    records,
                  };
                  const expected = createLedgerView(
                    expectedSnapshot,
                    currentQuery,
                  );
                  const actual = index.read(metadata(), currentQuery);
                  expect(actual.view).toEqual(expected.view);
                  expect(actual.records).toEqual(expected.records);
                }
              }
            }
          }
        }
      }
    } finally {
      index.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("uses current and previous ranges for models and handles custom date boundaries", async () => {
    const directory = await mkdtemp(
      join(process.env.TMPDIR ?? "/tmp", "meterleaf-report-index-models-"),
    );
    const index = new ReportIndex(join(directory, "index.sqlite"));
    const records = [
      row("previous", "2026-09-07T12:00:00.000Z", { model: "previous-model" }),
      row("current", "2026-09-08T12:00:00.000Z", { model: "current-model" }),
      row("outside", "2026-09-06T15:59:59.999Z", { model: "outside-model" }),
    ];
    try {
      index.replace(records);
      const filter = {
        days: 1,
        dateRange: { from: "2026-09-08", to: "2026-09-08" },
        model: "all",
        account: "all",
        search: "",
      };
      const result = index.read(
        metadata(),
        query({ filter, pageSize: 10, dimension: "model" }),
      );
      expect(result.view.models).toEqual(["current-model", "previous-model"]);
      expect(result.view.count).toBe(1);
      expect(result.records.map((record) => record.id)).toEqual(["current"]);
      expect(result.view.reportRows.map((reportRow) => reportRow.key)).toEqual([
        "current-model",
      ]);
    } finally {
      index.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("applies generator rebuilds and idempotent changes inside an outer transaction", async () => {
    const directory = await mkdtemp(
      join(process.env.TMPDIR ?? "/tmp", "meterleaf-report-index-apply-"),
    );
    const index = new ReportIndex(join(directory, "index.sqlite"));
    const initial = row("same", "2026-09-08T01:00:00.000Z", {
      accountId: "old-account",
    });
    const updated = row("same", "2026-09-08T03:00:00.000Z", {
      accountId: "new-account",
      model: "new-model",
      usd: "2.0000000000000000001",
      valuation: {
        version: "test-v1",
        usd: charge("2.0000000000000000001"),
      },
    });
    try {
      index.replace([initial]);
      index.db.transaction(() => {
        index.apply([updated], ["missing-id"]);
        index.setMeta("checkpoint", { revision: 2 });
      })();
      expect(index.accountIds()).toEqual(["new-account"]);
      expect(index.getMeta<{ revision: number }>("checkpoint")).toEqual({
        revision: 2,
      });
      const applied = index.read(
        metadata(),
        query({ filter: { ...emptyFilter, days: 2 }, pageSize: 10 }),
      );
      expect(applied.records.map((record) => record.id)).toEqual(["same"]);
      expect(applied.records[0]?.accountId).toBe("new-account");

      expect(() =>
        index.db.transaction(() => {
          index.apply([initial], ["same"]);
          index.setMeta("checkpoint", { revision: 3 });
          throw new Error("rollback outer transaction");
        })(),
      ).toThrow("rollback outer transaction");
      expect(index.accountIds()).toEqual(["new-account"]);
      expect(index.getMeta<{ revision: number }>("checkpoint")).toEqual({
        revision: 2,
      });
    } finally {
      index.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("sums inclusive arbitrary account windows exactly and preserves unknowns", async () => {
    const directory = await mkdtemp(
      join(process.env.TMPDIR ?? "/tmp", "meterleaf-report-index-window-"),
    );
    const index = new ReportIndex(join(directory, "index.sqlite"));
    const complete = (id: string, at: string, usd: string) =>
      row(id, at, {
        accountId: "quota-account",
        usd,
        valuation: {
          version: "test-v1",
          usd: charge(usd),
        },
      });
    try {
      index.replace([
        complete("start", "2026-09-08T00:00:00.000Z", "0.2"),
        complete("middle", "2026-09-08T01:30:00.000Z", "0.4"),
        complete("end", "2026-09-08T03:00:00.000Z", "0.6"),
        row("missing", "2026-09-08T02:30:00.000Z", {
          accountId: "quota-account",
          input: null,
          usd: null,
          valuation: {
            version: "test-v1",
            usd: charge(null),
          },
        }),
      ]);
      expect(
        index.sumWindow(
          "quota-account",
          "2026-09-08T00:00:00.000Z",
          "2026-09-08T03:00:00.000Z",
        ),
      ).toEqual({
        count: 4,
        tokens: 390,
        usd: "1.2",
        cacheRate: (1 / 3) * 100,
      });
      expect(
        index.sumWindow(
          "quota-account",
          "2026-09-08T02:30:00.000Z",
          "2026-09-08T02:30:00.000Z",
        ),
      ).toEqual({
        count: 1,
        tokens: 90,
        usd: null,
        cacheRate: null,
      });
      expect(
        index.sumWindow(
          "other-account",
          "2026-09-08T00:00:00.000Z",
          "2026-09-08T03:00:00.000Z",
        ),
      ).toEqual({
        count: 0,
        tokens: 0,
        usd: "0",
        cacheRate: null,
      });

      // 读取器缓存按窗口和模型范围复用：同一窗口只查询一次。
      const target = index as unknown as {
        loadContributions: (...args: unknown[]) => unknown;
      };
      const load = target.loadContributions.bind(index);
      let loads = 0;
      target.loadContributions = (...args) => {
        loads += 1;
        return load(...args);
      };
      const read = index.windowReader();
      const scope = (model: string) => model.startsWith("gpt-");
      for (const modelScope of [null, scope]) {
        const expected = index.sumWindow(
          "quota-account",
          "2026-09-08T00:00:00.000Z",
          "2026-09-08T03:00:00.000Z",
          modelScope,
        );
        expect(
          read(
            "quota-account",
            "2026-09-08T00:00:00.000Z",
            "2026-09-08T03:00:00.000Z",
            modelScope,
          ),
        ).toEqual(expected);
        expect(
          read(
            "quota-account",
            "2026-09-08T00:00:00.000Z",
            "2026-09-08T03:00:00.000Z",
            modelScope,
          ),
        ).toEqual(expected);
      }
      // 2 次逐次读取，加上读取器按模型范围各查一次（第二次命中缓存）。
      expect(loads).toBe(4);
    } finally {
      index.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("includes non-hour-aligned start and end rows in inclusive account windows", async () => {
    const directory = await mkdtemp(
      join(
        process.env.TMPDIR ?? "/tmp",
        "meterleaf-report-index-window-boundary-",
      ),
    );
    const index = new ReportIndex(join(directory, "index.sqlite"));
    const complete = (id: string, at: string) =>
      row(id, at, {
        accountId: "quota-account",
        usd: "1",
        valuation: {
          version: "test-v1",
          usd: charge("1"),
        },
      });
    try {
      index.replace([
        complete("at-start", "2026-09-08T00:30:00.000Z"),
        complete("middle", "2026-09-08T00:31:00.000Z"),
        complete("at-end", "2026-09-08T01:30:00.000Z"),
      ]);
      expect(
        index.sumWindow(
          "quota-account",
          "2026-09-08T00:30:00.000Z",
          "2026-09-08T01:30:00.000Z",
        ),
      ).toEqual({
        count: 3,
        tokens: 300,
        usd: "3",
        cacheRate: (1 / 3) * 100,
      });
    } finally {
      index.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("upgrades legacy multi-basis report_records and report_hours tables in place", async () => {
    const directory = await mkdtemp(
      join(
        process.env.TMPDIR ?? "/tmp",
        "meterleaf-report-index-legacy-upgrade-",
      ),
    );
    const path = join(directory, "index.sqlite");
    let index: ReportIndex | undefined;
    try {
      // 先初始化 schema_revisions，再把表替换成旧版多口径列结构模拟原地升级。
      index = new ReportIndex(path);
      index.setMeta("account-lifetime:account-a", { count: 99 });
      index.close();
      index = undefined;

      const legacy = new Database(path, { strict: true });
      try {
        legacy.exec(`
          DROP TABLE report_records;
          DROP TABLE report_hours;
          CREATE TABLE report_records (
            id TEXT PRIMARY KEY,
            occurred_at TEXT NOT NULL,
            occurred_ms INTEGER NOT NULL,
            hour_start INTEGER NOT NULL,
            day_start INTEGER NOT NULL,
            week_start INTEGER NOT NULL,
            account_id TEXT NOT NULL,
            model TEXT NOT NULL,
            id_lc TEXT NOT NULL,
            account_lc TEXT NOT NULL,
            model_lc TEXT NOT NULL,
            search_text TEXT NOT NULL,
            input REAL,
            cache_read REAL,
            cache_write REAL,
            output REAL,
            input_total REAL,
            cache_rate REAL,
            api_usd TEXT,
            subscription_usd TEXT,
            credits TEXT,
            api_sort TEXT,
            subscription_sort TEXT,
            tier TEXT NOT NULL,
            duration_ms REAL,
            first_token_ms REAL,
            payload TEXT NOT NULL
          ) STRICT;
          CREATE TABLE report_hours (
            hour_start INTEGER NOT NULL,
            day_start INTEGER NOT NULL,
            week_start INTEGER NOT NULL,
            account_id TEXT NOT NULL,
            model TEXT NOT NULL,
            requests INTEGER NOT NULL,
            api_usd_sum TEXT NOT NULL,
            subscription_usd_sum TEXT NOT NULL,
            credits_sum TEXT NOT NULL,
            PRIMARY KEY (hour_start, account_id, model)
          ) STRICT;
          INSERT INTO projection_checkpoint (id, payload) VALUES (1, '{"format":4}');
        `);
      } finally {
        legacy.close();
      }

      index = new ReportIndex(path);
      const recordColumns = index.db
        .query<{ name: string }, []>("PRAGMA table_info(report_records)")
        .all()
        .map((column) => column.name);
      const hourColumns = index.db
        .query<{ name: string }, []>("PRAGMA table_info(report_hours)")
        .all()
        .map((column) => column.name);
      expect(recordColumns).toContain("usd");
      expect(recordColumns).toContain("usd_sort");
      for (const removed of [
        "api_usd",
        "subscription_usd",
        "credits",
        "api_sort",
        "subscription_sort",
      ]) {
        expect(recordColumns).not.toContain(removed);
      }
      expect(hourColumns).toContain("usd_sum");
      expect(hourColumns).toContain("usd_known");
      expect(hourColumns).not.toContain("api_usd_sum");
      expect(hourColumns).not.toContain("subscription_usd_sum");
      expect(hourColumns).not.toContain("credits_sum");
      expect(
        index.db
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM projection_checkpoint",
          )
          .get()!.count,
      ).toBe(0);
      expect(index.getMeta("account-lifetime:account-a")).toBeNull();

      index.replace([
        row("upgraded-1", "2026-09-08T12:00:00.000Z", {
          accountId: "account-a",
          usd: "1.25",
          valuation: { version: "test-v1", usd: charge("1.25") },
        }),
      ]);
      const result = index.read(
        metadata(),
        query({
          filter: {
            ...emptyFilter,
            dateRange: { from: "2026-09-08", to: "2026-09-08" },
          },
          sort: "usd",
          desc: true,
        }),
      );
      expect(result.view.count).toBe(1);
      expect(result.records[0]?.id).toBe("upgraded-1");
      expect(result.records[0]?.usd).toBe("1.25");
      expect(
        index.sumWindow(
          "account-a",
          "2026-09-08T00:00:00.000Z",
          "2026-09-08T23:59:59.999Z",
        ).usd,
      ).toBe("1.25");
      expect(index.accountLifetime("account-a")).toMatchObject({
        count: 1,
        usd: "1.25",
      });
    } finally {
      index?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

test("model-scoped quota windows sum only the scoped models across full hours and boundaries", () => {
  const index = new ReportIndex(":memory:");
  try {
    const scoped = (id: string, at: string, model: string) =>
      row(id, at, { accountId: "quota-account", model });
    index.replace([
      // 边界小时走明细，整小时走汇总；两条路径都要按模型筛选。
      scoped("fable-boundary", "2026-09-08T00:30:00.000Z", "claude-fable-5-1"),
      scoped("opus-boundary", "2026-09-08T00:40:00.000Z", "claude-opus-5"),
      scoped("fable-hour", "2026-09-08T01:10:00.000Z", "claude-fable-5-1"),
      scoped("opus-hour", "2026-09-08T01:20:00.000Z", "claude-opus-5"),
    ]);
    const fable = (model: string) => model.startsWith("claude-fable-");
    const window = [
      "quota-account",
      "2026-09-08T00:30:00.000Z",
      "2026-09-08T02:00:00.000Z",
    ] as const;
    expect(index.sumWindow(...window, fable)).toEqual({
      count: 2,
      tokens: 200,
      usd: "0.2",
      cacheRate: (1 / 3) * 100,
    });
    expect(index.sumWindow(...window).count).toBe(4);
  } finally {
    index.close();
  }
});
