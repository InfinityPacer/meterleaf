import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPriceBook } from "../src/domain/default-prices";
import { buildPriceBook } from "../prices/catalog";
import {
  canonicalizeGeminiVariant,
  priceBookKey,
  priceBookSchema,
  valueUsage,
} from "../src/domain/pricing";
import { loadPriceBook } from "../src/server/price-book";
import { toLedgerRecord } from "../src/server/snapshot";
import { LedgerStore } from "../src/storage/ledger";
import type { UsageFact } from "../src/domain/connector";

const usage: UsageFact = {
  sourceId: "test",
  externalId: "1",
  accountExternalId: "a",
  occurredAt: "2026-09-08T12:00:00.000Z",
  model: "gpt-6-astra",
  upstreamModel: null,
  tier: "default",
  tokens: {
    input: 300000,
    cacheRead: 0,
    cacheWrite: 0,
    output: 1000,
    cacheWrite5m: null,
    cacheWrite1h: null,
    reasoning: null,
  },
  gatewayCost: "99",
  gatewayBilled: "42",
  upstreamUsd: null,
  metadata: {},
};

test("bundled JSON matches catalog generator and uses unified standard API USD rates", () => {
  expect(defaultPriceBook).toEqual(buildPriceBook());
  expect(defaultPriceBook.rules).toHaveLength(97);
  expect(defaultPriceBook.rules.every((rule) => rule.currency === "usd")).toBe(
    true,
  );
  const valued = valueUsage(usage, defaultPriceBook);
  expect(valued.usd.amount).toBe("6.075");
  expect(valued.version).toBe("meterleaf@2026-12-22.1");
  // 0.2 及更早版本的价格表标识为 meterleaf-openai，接替关系让报表缓存跨升级保留。
  expect(defaultPriceBook.supersedes).toEqual(["meterleaf-openai"]);
});

test("GPT-5.4 prices cached input at the exact long-context boundary and applies uplift above it", () => {
  const fact = {
    ...usage,
    model: "gpt-5.4",
    tokens: { ...usage.tokens, input: 272000, cacheRead: 0 },
  };
  const exact = valueUsage(fact, defaultPriceBook);
  expect(exact.usd.amount).toBe("0.695");
  const over = valueUsage(
    { ...fact, tokens: { ...fact.tokens, cacheRead: 1 } },
    defaultPriceBook,
  );
  expect(over.usd.amount).toBe("1.3825005");
  expect(over.usd.reason).toBe("current-rate-applied-to-history");
});

test("GPT-6 Sol and Luna use the 2026-09-22 standard API rates with long context", () => {
  for (const [model, apiUsd] of [
    ["gpt-6-sol", "1.215"],
    ["gpt-6-luna", "0.06075"],
  ] as const) {
    const fact = { ...usage, model };
    const result = valueUsage(fact, defaultPriceBook);
    expect(result.usd.amount).toBe(apiUsd);
  }
});

test("GPT-5.4 mini has independent USD prices without inherited long-context rates", () => {
  const fact = {
    ...usage,
    model: "gpt-5.4-mini",
    tokens: { ...usage.tokens, input: 300000, cacheRead: 1000 },
  };
  const result = valueUsage(fact, defaultPriceBook);
  expect(result.usd.amount).toBe("0.229575");
});

test("new model prices do not guess tiers, cache writes or unrelated model aliases", () => {
  for (const model of ["gpt-5.4", "gpt-5.4-mini"]) {
    for (const tier of ["fast", "priority", "flex"]) {
      const result = valueUsage({ ...usage, model, tier }, defaultPriceBook);
      expect(result.usd.reason).toBe("missing-rate");
    }
    const write = valueUsage(
      { ...usage, model, tokens: { ...usage.tokens, cacheWrite: 1 } },
      defaultPriceBook,
    );
    expect(write.usd.reason).toBe("unsupported-rate-bucket");
  }
  // codex-auto-review 由 OpenAI 路由到 gpt-6-luna，按 luna 计价；未公布的模型别名单独保留。
  expect(
    valueUsage({ ...usage, model: "gpt-reserve" }, defaultPriceBook).usd.amount,
  ).toBeNull();
  expect(
    valueUsage({ ...usage, model: "codex-auto-review" }, defaultPriceBook).usd
      .amount,
  ).not.toBeNull();
});

test("GLM-5.3-Flash prices at the Go teaching rate without a cache write", () => {
  const fact = {
    ...usage,
    occurredAt: "2026-10-30T00:00:00Z",
    model: "glm-5.3-flash",
    tokens: {
      ...usage.tokens,
      input: 1_000_000,
      cacheRead: 1_000_000,
      output: 1_000_000,
    },
  };
  const result = valueUsage(fact, defaultPriceBook);
  expect(result.usd.amount).toBe("0.68");
  expect(result.usd.basis).toBe("estimated");
  // Go 未公布缓存写入价，含写入的记录保留未计价；也没有峰时拆分。
  const write = valueUsage(
    { ...fact, tokens: { ...fact.tokens, cacheWrite: 1 } },
    defaultPriceBook,
  );
  expect(write.usd.reason).toBe("unsupported-rate-bucket");
});

test("GLM-5.3 prices at the published Go and Zhipu rate without cache writes", () => {
  const fact = {
    ...usage,
    occurredAt: "2026-10-30T00:00:00Z",
    model: "glm-5.3",
    tokens: {
      ...usage.tokens,
      input: 1_000_000,
      cacheRead: 1_000_000,
      output: 1_000_000,
    },
  };
  expect(valueUsage(fact, defaultPriceBook).usd.amount).toBe("6.06");
  expect(
    valueUsage(
      { ...fact, tokens: { ...fact.tokens, cacheWrite: 1 } },
      defaultPriceBook,
    ).usd.reason,
  ).toBe("unsupported-rate-bucket");
});

test("GPT-6.1 Sol and Terra prices follow the published pages including long-context uplift", () => {
  for (const [model, inputRate, cacheRate, writeRate, outputRate] of [
    ["gpt-6.1-sol", "2", "0.1", "2.5", "10"],
    ["gpt-6.1-terra", "1", "0.05", "1.25", "5"],
  ] as const) {
    const fact = {
      ...usage,
      occurredAt: "2026-10-30T00:00:00Z",
      model,
      tokens: {
        input: 50_000,
        cacheRead: 50_000,
        cacheWrite: 50_000,
        output: 50_000,
        cacheWrite5m: null,
        cacheWrite1h: null,
        reasoning: null,
      },
    };
    const rateSum =
      Number(inputRate) +
      Number(cacheRate) +
      Number(writeRate) +
      Number(outputRate);
    const standard = valueUsage(fact, defaultPriceBook);
    expect(standard.usd.amount).toBe((rateSum / 20).toString());
    const fast = valueUsage({ ...fact, tier: "fast" }, defaultPriceBook);
    expect(Number(fast.usd.amount)).toBeCloseTo(
      Number(standard.usd.amount) * 2,
      9,
    );
  }
  const longContext = {
    ...usage,
    occurredAt: "2026-10-30T00:00:00Z",
    model: "gpt-6.1-sol",
    tokens: { ...usage.tokens, input: 273_000, cacheRead: 0 },
  };
  expect(valueUsage(longContext, defaultPriceBook).usd.amount).toBe("1.107");
});

test("codex-auto-review routes to gpt-6-luna and is priced with its published rates", () => {
  const fact = {
    ...usage,
    model: "codex-auto-review",
    occurredAt: "2026-10-30T00:00:00Z",
  };
  const luna = valueUsage({ ...fact, model: "gpt-6-luna" }, defaultPriceBook);
  const routed = valueUsage(fact, defaultPriceBook);
  expect(routed.usd.amount).toBe(luna.usd.amount);
});

const deepseekRule = defaultPriceBook.rules.find(
  (rule) => rule.model === "deepseek-v4.1-flash",
)!;
function deepseekFact(occurredAt: string): UsageFact {
  return {
    ...usage,
    occurredAt,
    model: "deepseek-v4.1-flash",
    tier: "standard",
    tokens: {
      input: 1_000_000,
      cacheRead: 1_000_000,
      cacheWrite: 0,
      output: 1_000_000,
      cacheWrite5m: null,
      cacheWrite1h: null,
      reasoning: null,
    },
  };
}
function ruleAccepted(rule: unknown) {
  return priceBookSchema.safeParse({ ...defaultPriceBook, rules: [rule] })
    .success;
}

test("bundled book values DeepSeek V4.1 Flash at Go's weekday peak and off-peak prices", () => {
  // Go 的峰时是 UTC 周一至周五 01:00-04:00 与 06:00-10:00，起点包含、终点不包含。
  for (const [occurredAt, amount] of [
    ["2026-12-25T00:59:00Z", "0.753"],
    ["2026-12-25T01:00:00Z", "1.506"],
    ["2026-12-25T03:59:00Z", "1.506"],
    ["2026-12-25T04:00:00Z", "0.753"],
    ["2026-12-25T06:00:00Z", "1.506"],
    ["2026-12-25T09:59:00Z", "1.506"],
    ["2026-12-25T10:00:00Z", "0.753"],
    ["2026-12-26T02:00:00Z", "0.753"],
    ["2026-12-27T07:00:00Z", "0.753"],
  ] as const) {
    const fact = deepseekFact(occurredAt);
    const result = valueUsage(fact, defaultPriceBook);
    expect(result.usd.amount).toBe(amount);
    expect(result.usd.reason).toBeNull();
  }
  // 峰时同样不猜测未公布的缓存写入价。
  const write = deepseekFact("2026-10-30T02:00:00Z");
  write.tokens.cacheWrite = 1;
  expect(valueUsage(write, defaultPriceBook).usd.reason).toBe(
    "unsupported-rate-bucket",
  );
});

test("schema rejects malformed peak blocks and combinations with other rate tiers", () => {
  expect(ruleAccepted(deepseekRule)).toBe(true);
  const mutations: ((rule: typeof deepseekRule) => void)[] = [
    (rule) => {
      rule.peak!.hoursUtc[0] = { from: "04:00", until: "04:00" };
    },
    (rule) => {
      rule.peak!.hoursUtc[0] = { from: "10:00", until: "01:00" };
    },
    (rule) => {
      rule.peak!.hoursUtc[0] = { from: "1:00", until: "04:00" };
    },
    (rule) => {
      rule.peak!.hoursUtc[0] = { from: "01:00", until: "24:00" };
    },
    (rule) => {
      rule.peak!.days = [1, 1];
    },
    (rule) => {
      rule.peak!.days = [];
    },
    (rule) => {
      rule.peak!.days = [0];
    },
    (rule) => {
      rule.peak!.hoursUtc = [];
    },
    (rule) => {
      rule.longContext = { threshold: 1000, rates: rule.rates };
    },
    (rule) => {
      rule.imageRates = {
        input: "1",
        cacheRead: "1",
        output: "1",
      };
    },
  ];
  for (const mutate of mutations) {
    const rule = structuredClone(deepseekRule);
    mutate(rule);
    expect(ruleAccepted(rule)).toBe(false);
  }
});

test("price revision revalues missing model history while preserving prior prices and raw facts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterleaf-price-revision-"));
  const path = join(dir, "ledger.sqlite");
  const prior = {
    ...defaultPriceBook,
    version: "fixture-before-gpt54",
    rules: defaultPriceBook.rules.filter(
      (rule) => !["gpt-5.4", "gpt-5.4-mini"].includes(rule.model),
    ),
  };
  let store = new LedgerStore(path, prior);
  const fact = { ...usage, model: "gpt-5.4-mini" };
  try {
    store.savePage(
      "test",
      "incremental",
      { records: [fact], nextCursor: "1", hasMore: false },
      usage.occurredAt,
    );
    expect(store.usage()[0]!.valuation.usd.amount).toBeNull();
    store.close();
    store = new LedgerStore(path, defaultPriceBook);
    const revised = store.usage()[0]!;
    expect(revised.fact).toEqual(fact);
    expect(revised.valuation.usd.amount).toBe("0.2295");
    expect(revised.valuation.version).toBe(priceBookKey(defaultPriceBook));
    const old = store.db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM price_books WHERE version=?",
      )
      .get(priceBookKey(prior));
    expect(JSON.parse(old!.payload)).toEqual(prior);
    expect(
      store.db
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM usage_facts",
        )
        .get()!.count,
    ).toBe(1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("custom JSON controls one tier without falling back to other rates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterleaf-prices-"));
  try {
    const path = join(dir, "custom.json");
    const { longContext: _longContext, ...baseRule } =
      defaultPriceBook.rules.find(
        (rule) =>
          rule.model === usage.model &&
          rule.currency === "usd" &&
          rule.tier === "standard",
      )!;
    const custom = {
      ...defaultPriceBook,
      id: "custom",
      version: "1",
      rules: [
        {
          ...baseRule,
          rates: {
            input: "1",
            cacheRead: "0.1",
            cacheWrite: null,
            output: "5",
          },
        },
      ],
    };
    await Bun.write(path, JSON.stringify(custom));
    const loaded = await loadPriceBook(path);
    expect(priceBookKey(loaded)).toBe("custom@1");
    expect(valueUsage(usage, loaded).usd.amount).toBe("0.305");
    expect(
      valueUsage({ ...usage, tier: "priority" }, loaded).usd.amount,
    ).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("schema rejects unsupported format, unknown fields and ambiguous branch ranges", () => {
  expect(
    priceBookSchema.safeParse({ ...defaultPriceBook, schemaVersion: 2 })
      .success,
  ).toBe(false);
  expect(
    priceBookSchema.safeParse({ ...defaultPriceBook, discount: 0.8 }).success,
  ).toBe(false);
  expect(
    priceBookSchema.safeParse({
      ...defaultPriceBook,
      rules: [defaultPriceBook.rules[0], defaultPriceBook.rules[0]],
    }).success,
  ).toBe(false);
  expect(
    priceBookSchema.safeParse({
      ...defaultPriceBook,
      rules: [{ ...defaultPriceBook.rules[0]!, usdBasis: "subscription" }],
    }).success,
  ).toBe(false);
  expect(
    priceBookSchema.safeParse({
      ...defaultPriceBook,
      rules: [{ ...defaultPriceBook.rules[0]!, currency: "credits" }],
    }).success,
  ).toBe(false);
});
test("upstream USD overrides independent estimation when valid", () => {
  const result = valueUsage({ ...usage, upstreamUsd: "9" }, defaultPriceBook);
  expect(result.usd).toEqual({
    amount: "9",
    basis: "upstream",
    reason: null,
    assumedStandard: false,
  });
});
test("same identity and revision cannot change rates; independent book identities can share a version", () => {
  const store = new LedgerStore(":memory:", defaultPriceBook);
  try {
    store.savePage(
      "test",
      "incremental",
      { records: [usage], nextCursor: "1", hasMore: false },
      usage.occurredAt,
    );
    expect(store.usage()[0]!.valuation.usd.amount).toBe("6.075");
    expect(priceBookKey({ ...defaultPriceBook, id: "custom" })).not.toBe(
      priceBookKey(defaultPriceBook),
    );
  } finally {
    store.close();
  }
});

test("Antigravity models use their published Google, Anthropic and Model Garden rates", () => {
  const baseFact: UsageFact = {
    ...usage,
    occurredAt: "2026-10-30T12:00:00Z",
    tier: "standard",
    tokens: {
      input: 1_000_000,
      cacheRead: 1_000_000,
      cacheWrite: 0,
      output: 1_000_000,
      cacheWrite5m: null,
      cacheWrite1h: null,
      reasoning: 100_000,
    },
  };

  // Gemini 4 Carbon: 促销期至 2026-11-30（$2 / $0.10 / $10），2026-12-01 起（$4 / $0.20 / $20）。
  for (const model of ["gemini-4-carbon", "gemini-4-argon"] as const) {
    const promo = valueUsage({ ...baseFact, model }, defaultPriceBook);
    expect(promo.usd.amount).toBe("12.1");
    expect(
      valueUsage({ ...baseFact, model, tier: "flex" }, defaultPriceBook).usd
        .amount,
    ).toBe("6.05");
    const postPromo = valueUsage(
      { ...baseFact, model, occurredAt: "2026-12-01T00:00:00Z" },
      defaultPriceBook,
    );
    expect(postPromo.usd.amount).toBe("24.2");
    expect(
      valueUsage(
        { ...baseFact, model, tokens: { ...baseFact.tokens, cacheWrite: 1 } },
        defaultPriceBook,
      ).usd.reason,
    ).toBe("unsupported-rate-bucket");
  }

  // Gemini 4 Argon: 促销期至 2026-11-30（$2 / $0.10 / $10），2026-12-01 起（$4 / $0.20 / $20）。
  const argonPromo = valueUsage(
    { ...baseFact, model: "gemini-4-argon" },
    defaultPriceBook,
  );
  expect(argonPromo.usd.amount).toBe("12.1");
  expect(
    valueUsage(
      { ...baseFact, model: "gemini-4-argon", tier: "flex" },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("6.05");
  const argonPostPromo = valueUsage(
    {
      ...baseFact,
      model: "gemini-4-argon",
      occurredAt: "2026-12-01T00:00:00Z",
    },
    defaultPriceBook,
  );
  expect(argonPostPromo.usd.amount).toBe("24.2");
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-4-argon",
        tokens: { ...baseFact.tokens, cacheWrite: 1 },
      },
      defaultPriceBook,
    ).usd.reason,
  ).toBe("unsupported-rate-bucket");

  // Gemini 3.8 Flash: 促销期至 2026-12-31（$0.75 / $0.075 / $3.75），2027-01-01 起（$1.50 / $0.15 / $7.50）。
  const flashPromo = valueUsage(
    { ...baseFact, model: "gemini-3.8-flash" },
    defaultPriceBook,
  );
  expect(flashPromo.usd.amount).toBe("4.575");
  expect(
    valueUsage(
      { ...baseFact, model: "gemini-3.8-flash", tier: "flex" },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("2.2875");
  const flashPostPromo = valueUsage(
    {
      ...baseFact,
      model: "gemini-3.8-flash",
      occurredAt: "2027-01-01T00:00:00Z",
    },
    defaultPriceBook,
  );
  expect(flashPostPromo.usd.amount).toBe("9.15");

  // Claude Sonnet 5.5: $2 输入、$0.10 缓存读取、$2.50 (5m) / $4 (1h) 缓存写入、$10 输出。
  const sonnet = valueUsage(
    {
      ...baseFact,
      model: "claude-sonnet-5-5",
      tokens: {
        ...baseFact.tokens,
        cacheWrite: 1_000_000,
        cacheWrite5m: 400_000,
        cacheWrite1h: 600_000,
      },
    },
    defaultPriceBook,
  );
  expect(sonnet.usd.amount).toBe("15.5");

  // GPT-OSS 120B: $0.09 输入、$0.36 输出；未公布缓存读取价，有缓存读取时保留未计价。
  const gptOss = valueUsage(
    {
      ...baseFact,
      model: "gpt-oss-120b",
      tokens: { ...baseFact.tokens, cacheRead: 0 },
    },
    defaultPriceBook,
  );
  expect(gptOss.usd.amount).toBe("0.45");
  expect(
    valueUsage({ ...baseFact, model: "gpt-oss-120b" }, defaultPriceBook).usd
      .reason,
  ).toBe("unsupported-rate-bucket");

  // Gemini 4 Neon: 常态费率 $3.00 / $0.15 / $15.00（Flex $1.50 / $0.075 / $7.50），无促销分段。
  const neon = valueUsage(
    { ...baseFact, model: "gemini-4-neon" },
    defaultPriceBook,
  );
  expect(neon.usd.amount).toBe("18.15");
  expect(
    valueUsage(
      { ...baseFact, model: "gemini-4-neon", tier: "flex" },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("9.075");
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-4-neon",
        occurredAt: "2027-02-01T00:00:00Z",
      },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("18.15");
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-4-neon",
        tokens: { ...baseFact.tokens, cacheWrite: 1 },
      },
      defaultPriceBook,
    ).usd.reason,
  ).toBe("unsupported-rate-bucket");

  // Gemini 4 Hydrogen: 常态费率 $1.50 / $0.075 / $7.50（Priority 1.8x, Flex 0.5x），无促销分段。
  const hydrogen = valueUsage(
    { ...baseFact, model: "gemini-4-hydrogen" },
    defaultPriceBook,
  );
  expect(hydrogen.usd.amount).toBe("9.075");
  expect(
    valueUsage(
      { ...baseFact, model: "gemini-4-hydrogen", tier: "priority" },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("16.335");
  expect(
    valueUsage(
      { ...baseFact, model: "gemini-4-hydrogen", tier: "flex" },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("4.5375");
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-4-hydrogen",
        occurredAt: "2027-02-01T00:00:00Z",
      },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("9.075");
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-4-hydrogen",
        tokens: { ...baseFact.tokens, cacheWrite: 1 },
      },
      defaultPriceBook,
    ).usd.reason,
  ).toBe("unsupported-rate-bucket");

  // Gemini Helium (gemini-helium): 常态费率 $1.50 / $0.075 / $7.50（Priority $2.70/$0.135/$13.50，Flex $0.75/$0.0375/$3.75）。
  const helium = valueUsage(
    { ...baseFact, model: "gemini-helium", occurredAt: "2026-12-22T00:00:00Z" },
    defaultPriceBook,
  );
  expect(helium.usd.amount).toBe("9.075");
  expect(helium.usd.reason).toBeNull();
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-helium",
        occurredAt: "2026-12-22T00:00:00Z",
        tier: "priority",
      },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("16.335");
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-helium",
        occurredAt: "2026-12-22T00:00:00Z",
        tier: "flex",
      },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("4.5375");
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-helium",
        tokens: { ...baseFact.tokens, cacheWrite: 1 },
      },
      defaultPriceBook,
    ).usd.reason,
  ).toBe("unsupported-rate-bucket");

  // Gemini 4 Neon / Carbon / 3.8 Flash Priority (1.8x) 档位。
  expect(
    valueUsage(
      { ...baseFact, model: "gemini-4-neon", tier: "priority" },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("32.67");
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-4-carbon",
        occurredAt: "2026-12-22T00:00:00Z",
        tier: "priority",
      },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("43.56");
  expect(
    valueUsage(
      { ...baseFact, model: "gemini-3.8-flash", tier: "priority" },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("8.235");
  expect(
    valueUsage(
      {
        ...baseFact,
        model: "gemini-3.8-flash",
        occurredAt: "2027-01-01T00:00:00Z",
        tier: "priority",
      },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("16.47");

  // Claude Opus 5.6 与 Sonnet 5.6: 0.05x 缓存读取，Opus 5.6 支持 2x 快速模式，Sonnet 5.6 不支持快速模式。
  const opus56Fact: UsageFact = {
    ...baseFact,
    occurredAt: "2026-12-22T00:00:00Z",
    model: "claude-opus-5-6",
    tokens: {
      ...baseFact.tokens,
      cacheWrite: 1_000_000,
      cacheWrite5m: 400_000,
      cacheWrite1h: 600_000,
    },
  };
  expect(valueUsage(opus56Fact, defaultPriceBook).usd.amount).toBe("31");
  expect(valueUsage(opus56Fact, defaultPriceBook).usd.reason).toBeNull();
  expect(
    valueUsage({ ...opus56Fact, tier: "fast" }, defaultPriceBook).usd.amount,
  ).toBe("62");
  const sonnet56Fact: UsageFact = { ...opus56Fact, model: "claude-sonnet-5-6" };
  expect(valueUsage(sonnet56Fact, defaultPriceBook).usd.amount).toBe("15.5");
  expect(
    valueUsage({ ...sonnet56Fact, tier: "fast" }, defaultPriceBook).usd.reason,
  ).toBe("missing-rate");

  // Gemini 3.5 Flash-Lite: 标准档 $0.30 / $0.03 / $2.50；Flex 档文档舍入不一致，保留未计价。
  const flashLite = valueUsage(
    { ...baseFact, model: "gemini-3.5-flash-lite" },
    defaultPriceBook,
  );
  expect(flashLite.usd.amount).toBe("2.83");
  expect(
    valueUsage(
      { ...baseFact, model: "gemini-3.5-flash-lite", tier: "flex" },
      defaultPriceBook,
    ).usd.reason,
  ).toBe("missing-rate");

  // Claude Fable 5.2: 标准档 $8 / $0.20 (2.5%) / $10 (5m) / $16 (1h) / $40，快速模式翻倍并叠加缓存倍率。
  const fable52Fact: UsageFact = {
    ...baseFact,
    model: "claude-fable-5-2",
    tokens: {
      ...baseFact.tokens,
      cacheWrite: 1_000_000,
      cacheWrite5m: 400_000,
      cacheWrite1h: 600_000,
    },
  };
  expect(valueUsage(fable52Fact, defaultPriceBook).usd.amount).toBe("61.8");
  expect(
    valueUsage({ ...fable52Fact, tier: "fast" }, defaultPriceBook).usd.amount,
  ).toBe("123.6");

  // Claude Haiku 5.5: <=100K 为 $0.10/$0.01/$0.125/$0.20/$0.50，>100K 升至 5 倍。
  const haikuAtBoundary: UsageFact = {
    ...baseFact,
    model: "claude-haiku-5-5",
    tokens: {
      input: 80_000,
      cacheRead: 10_000,
      cacheWrite: 10_000,
      output: 20_000,
      cacheWrite5m: 0,
      cacheWrite1h: 10_000,
      reasoning: null,
    },
  };
  expect(valueUsage(haikuAtBoundary, defaultPriceBook).usd.amount).toBe(
    "0.0201",
  );
  const haikuOverBoundary: UsageFact = {
    ...haikuAtBoundary,
    tokens: { ...haikuAtBoundary.tokens, cacheRead: 10_001 },
  };
  expect(valueUsage(haikuOverBoundary, defaultPriceBook).usd.amount).toBe(
    "0.10050005",
  );

  // GPT Image 2.6 Sunburst / Flare: 公布 USD 文本与图像单价。
  for (const model of [
    "gpt-image-2.6-sunburst",
    "gpt-image-2.6-flare",
  ] as const) {
    const imgFact: UsageFact = {
      ...baseFact,
      model,
      tokens: {
        input: 10_000,
        cacheRead: 4_000,
        cacheWrite: 0,
        output: 5_000,
        cacheWrite5m: null,
        cacheWrite1h: null,
        reasoning: null,
        image: { input: 6_000, cacheRead: 2_000, output: 5_000 },
      },
    };
    const priced = valueUsage(imgFact, defaultPriceBook);
    expect(priced.usd.amount).toBe("0.2185");
  }
});

test("GPT-6.2 Sol/Astra and GPT-6.3 Astra cover standard and priority tiers without guessing flex", () => {
  for (const [model, inputRate, cacheRate, writeRate, outputRate] of [
    ["gpt-6.2-sol", "2", "0.1", "2.5", "10"],
    ["gpt-6.2-astra", "8", "0.4", "10", "40"],
    ["gpt-6.3-astra", "8", "0.4", "10", "40"],
  ] as const) {
    const fact: UsageFact = {
      ...usage,
      occurredAt: "2026-12-22T00:00:00Z",
      model,
      tier: "standard",
      tokens: {
        input: 50_000,
        cacheRead: 50_000,
        cacheWrite: 50_000,
        output: 50_000,
        cacheWrite5m: null,
        cacheWrite1h: null,
        reasoning: null,
      },
    };
    const rateSum =
      Number(inputRate) +
      Number(cacheRate) +
      Number(writeRate) +
      Number(outputRate);
    const standard = valueUsage(fact, defaultPriceBook);
    expect(standard.usd.amount).toBe((rateSum / 20).toString());
    expect(standard.usd.reason).toBeNull();
    expect(
      valueUsage(
        { ...fact, occurredAt: "2026-12-21T23:59:59Z" },
        defaultPriceBook,
      ).usd.reason,
    ).toBe("current-rate-applied-to-history");

    const priority = valueUsage({ ...fact, tier: "fast" }, defaultPriceBook);
    expect(Number(priority.usd.amount)).toBeCloseTo(
      Number(standard.usd.amount) * 2,
      9,
    );

    const flex = valueUsage({ ...fact, tier: "flex" }, defaultPriceBook);
    expect(flex.usd.amount).toBeNull();
    expect(flex.usd.reason).toBe("missing-rate");
  }

  // >272K 长上下文按公布的标准 API 档位加价。
  const longSol: UsageFact = {
    ...usage,
    occurredAt: "2026-12-12T00:00:00Z",
    model: "gpt-6.2-sol",
    tier: "standard",
    tokens: { ...usage.tokens, input: 273_000, cacheRead: 0, output: 1_000 },
  };
  expect(valueUsage(longSol, defaultPriceBook).usd.amount).toBe("1.107");
  expect(
    valueUsage({ ...longSol, model: "gpt-6.3-astra" }, defaultPriceBook).usd
      .amount,
  ).toBe("4.428");
  expect(
    valueUsage(
      { ...longSol, model: "gpt-6.3-astra", tier: "priority" },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("8.856");
});

test("GPT-5.6 Sol transitions from promotional to regular API rates on 2026-12-01", () => {
  const baseFact: UsageFact = {
    ...usage,
    occurredAt: "2026-11-30T23:59:59Z",
    model: "gpt-5.6-sol",
    tier: "standard",
    tokens: {
      input: 50_000,
      cacheRead: 50_000,
      cacheWrite: 50_000,
      output: 50_000,
      cacheWrite5m: null,
      cacheWrite1h: null,
      reasoning: null,
    },
  };
  // 促销期至 2026-11-30：标准档 $4/$0.4/$5/$20（50k*4 桶合计 $1.47）。
  expect(valueUsage(baseFact, defaultPriceBook).usd.amount).toBe("1.47");
  expect(
    valueUsage({ ...baseFact, tier: "flex" }, defaultPriceBook).usd.amount,
  ).toBe("0.735");

  // 2026-12-01 起恢复常规价：标准档 $5/$0.5/$6.25/$30（50k*4 桶合计 $2.0875）。
  const regularFact = { ...baseFact, occurredAt: "2026-12-01T00:00:00Z" };
  expect(valueUsage(regularFact, defaultPriceBook).usd.amount).toBe("2.0875");
  expect(
    valueUsage({ ...regularFact, tier: "priority" }, defaultPriceBook).usd
      .amount,
  ).toBe("4.175");
  expect(
    valueUsage({ ...regularFact, tier: "flex" }, defaultPriceBook).usd.amount,
  ).toBe("1.04375");
  expect(
    valueUsage(
      {
        ...regularFact,
        tokens: {
          ...baseFact.tokens,
          input: 273_000,
          cacheRead: 0,
          cacheWrite: 0,
          output: 1_000,
        },
      },
      defaultPriceBook,
    ).usd.amount,
  ).toBe("2.775");
});

test("route-prefix fallback matches trailing official model ID without fuzzy aliasing", () => {
  const routedCases = [
    ["auto/gpt-6.1-sol", "gpt-6.1-sol"],
    ["codex/gpt-6.1-sol", "gpt-6.1-sol"],
    ["google-vertex/gemini-4-hydrogen", "gemini-4-hydrogen"],
    ["agy-cli/claude-opus-5-5", "claude-opus-5-5"],
    ["commandcode/deepseek/deepseek-v4.1-flash", "deepseek-v4.1-flash"],
    ["group/gpt-6.1-sol", "gpt-6.1-sol"],
  ] as const;

  for (const [routedModel, canonicalModel] of routedCases) {
    const baseFact: UsageFact = {
      ...usage,
      occurredAt: "2026-11-23T00:00:00Z",
      model: canonicalModel,
      tier: "standard",
      tokens: {
        input: 100_000,
        cacheRead: 20_000,
        cacheWrite: 0,
        output: 10_000,
        cacheWrite5m: null,
        cacheWrite1h: null,
        reasoning: null,
      },
    };
    const direct = valueUsage(baseFact, defaultPriceBook);
    const routed = valueUsage(
      { ...baseFact, model: routedModel },
      defaultPriceBook,
    );
    expect(routed.usd.amount).toBe(direct.usd.amount);
    expect(routed.pricingModel).toBe(canonicalModel);
  }

  // 未配置显式别名的自定义末段及尾部斜杠保持未计价。
  for (const unmapped of ["group/auto-gemini-4-carbon", "codex/"]) {
    const result = valueUsage(
      {
        ...usage,
        occurredAt: "2026-11-23T00:00:00Z",
        model: unmapped,
        tier: "standard",
      },
      defaultPriceBook,
    );
    expect(result.usd.amount).toBeNull();
    expect(result.usd.reason).toBe("missing-rate");
    expect(result.pricingModel).toBeUndefined();
  }

  // 精确规则优先于剥离前缀；原名存在规则时缺失档位不回退到末段规则。
  const customBook = priceBookSchema.parse({
    ...defaultPriceBook,
    version: "2026-12-22.1-custom",
    rules: [
      ...defaultPriceBook.rules,
      {
        model: "codex/gpt-6.1-sol",
        tier: "standard",
        currency: "usd",
        effectiveFrom: "1970-01-01T00:00:00Z",
        rates: { input: "9", cacheRead: "0", cacheWrite: "0", output: "9" },
      },
    ],
  });
  const exactHit = valueUsage(
    {
      ...usage,
      occurredAt: "2026-11-23T00:00:00Z",
      model: "codex/gpt-6.1-sol",
      tier: "standard",
      tokens: { ...usage.tokens, input: 1_000_000, output: 0 },
    },
    customBook,
  );
  expect(exactHit.usd.amount).toBe("9");
  expect(exactHit.pricingModel).toBeUndefined();

  const missingTier = valueUsage(
    {
      ...usage,
      occurredAt: "2026-11-23T00:00:00Z",
      model: "codex/gpt-6.1-sol",
      tier: "priority",
    },
    customBook,
  );
  expect(missingTier.usd.amount).toBeNull();
  expect(missingTier.usd.reason).toBe("missing-rate");
});

test("model aliases overlay prices private groups, applies excludePrefixes, folds notes into 16-char digest, and validates strictly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterleaf-aliases-"));
  try {
    const aliasPath = join(dir, "model-aliases.json");
    const dbPath = join(dir, "ledger.sqlite");
    await Bun.write(
      aliasPath,
      JSON.stringify({
        aliases: {
          "group/auto-gemini-4-carbon": "gemini-4-carbon",
          "group/auto-gemini-4-hydrogen": "gemini-4-hydrogen",
        },
        excludePrefixes: ["group", "Pool/"],
        notes: ["Initial note"],
      }),
    );
    const loaded1 = await loadPriceBook(undefined, aliasPath);
    expect(loaded1.version).toMatch(/^2026-12-22\.1\+aliases-[0-9a-f]{16}$/);
    expect(loaded1.excludeRoutePrefixes).toEqual(["group/", "pool/"]);
    expect(priceBookKey(loaded1).split("@")).toHaveLength(2);

    // 显式别名优先级高于 excludePrefixes。
    const groupFact: UsageFact = {
      ...usage,
      occurredAt: "2026-11-23T00:00:00Z",
      model: "group/auto-gemini-4-carbon",
      tier: "standard",
      tokens: {
        input: 1_000_000,
        cacheRead: 1_000_000,
        cacheWrite: 0,
        output: 1_000_000,
        cacheWrite5m: null,
        cacheWrite1h: null,
        reasoning: null,
      },
    };
    const priced = valueUsage(groupFact, loaded1);
    const direct = valueUsage(
      { ...groupFact, model: "gemini-4-carbon" },
      defaultPriceBook,
    );
    expect(priced.usd.amount).toBe(direct.usd.amount);
    expect(priced.pricingModel).toBe("gemini-4-carbon");

    // 命中 excludePrefixes 时忽略大小写阻止自动前缀剥离，但不误伤不同首段前缀。
    for (const blocked of [
      "group/gpt-6.1-sol",
      "GROUP/gpt-6.1-sol",
      "pool/gpt-6.1-sol",
      "POOL/nested/gpt-6.1-sol",
    ]) {
      const blockedResult = valueUsage(
        { ...groupFact, model: blocked },
        loaded1,
      );
      expect(blockedResult.usd.amount).toBeNull();
      expect(blockedResult.usd.reason).toBe("missing-rate");
      expect(blockedResult.pricingModel).toBeUndefined();
    }
    const siblingPrefix = valueUsage(
      { ...groupFact, model: "group-alt/gpt-6.1-sol" },
      loaded1,
    );
    expect(siblingPrefix.pricingModel).toBe("gpt-6.1-sol");
    expect(siblingPrefix.usd.amount).not.toBeNull();

    // 仅配置 excludePrefixes（省略 aliases）同样派生新版本键并生效。
    const excludeOnlyPath = join(dir, "exclude-only.json");
    await Bun.write(
      excludeOnlyPath,
      JSON.stringify({ excludePrefixes: ["group/"] }),
    );
    const excludeOnly = await loadPriceBook(undefined, excludeOnlyPath);
    expect(excludeOnly.version).toMatch(
      /^2026-12-22\.1\+aliases-[0-9a-f]{16}$/,
    );
    expect(
      valueUsage({ ...groupFact, model: "GROUP/gpt-6.1-sol" }, excludeOnly).usd
        .reason,
    ).toBe("missing-rate");

    // 仅修改 notes 时摘要与版本键必须同步变化，账本重新打开不会报内容冲突。
    const store1 = new LedgerStore(dbPath, loaded1);
    store1.close();
    await Bun.write(
      aliasPath,
      JSON.stringify({
        aliases: {
          "group/auto-gemini-4-hydrogen": "gemini-4-hydrogen",
          "group/auto-gemini-4-carbon": "gemini-4-carbon",
        },
        excludePrefixes: ["pool/", "GROUP"],
        notes: ["Updated note"],
      }),
    );
    const loaded2 = await loadPriceBook(undefined, aliasPath);
    expect(loaded2.version).not.toBe(loaded1.version);
    const store2 = new LedgerStore(dbPath, loaded2);
    store2.close();

    // 仅交换键顺序（含 Unicode 规范等价键、纯数字键及 excludePrefixes 顺序与大小写）时，摘要保持一致。
    const reorderedPath = join(dir, "reordered-aliases.json");
    await Bun.write(
      aliasPath,
      JSON.stringify({
        aliases: {
          "10": "gemini-4-carbon",
          "2": "gemini-4-hydrogen",
          "group/\u00e9": "gemini-4-carbon",
          "group/e\u0301": "gemini-4-hydrogen",
        },
        excludePrefixes: ["Pool", "group/"],
        notes: ["Canonical order"],
      }),
    );
    await Bun.write(
      reorderedPath,
      JSON.stringify({
        aliases: {
          "2": "gemini-4-hydrogen",
          "group/e\u0301": "gemini-4-hydrogen",
          "10": "gemini-4-carbon",
          "group/\u00e9": "gemini-4-carbon",
        },
        excludePrefixes: ["GROUP", "pool///"],
        notes: ["Canonical order"],
      }),
    );
    const canon1 = await loadPriceBook(undefined, aliasPath);
    const canon2 = await loadPriceBook(undefined, reorderedPath);
    expect(canon1.version).toBe(canon2.version);
    const { createHash } = await import("node:crypto");
    const expectedCanonDigest = createHash("sha256")
      .update(
        JSON.stringify({
          aliases: [
            ["10", "gemini-4-carbon"],
            ["2", "gemini-4-hydrogen"],
            ["group/e\u0301", "gemini-4-hydrogen"],
            ["group/\u00e9", "gemini-4-carbon"],
          ],
          excludePrefixes: ["group/", "pool/"],
          notes: ["Canonical order"],
        }),
      )
      .digest("hex")
      .slice(0, 16);
    expect(canon1.version).toBe(
      `${defaultPriceBook.version}+aliases-${expectedCanonDigest}`,
    );

    // 基础价格表版本含 `@` 时拒绝生成非法派生版本键。
    const badBasePath = join(dir, "bad-base-book.json");
    await Bun.write(
      badBasePath,
      JSON.stringify({ ...defaultPriceBook, version: "2026@local" }),
    );
    await expect(loadPriceBook(badBasePath, aliasPath)).rejects.toThrow(
      /must not contain '@'/,
    );

    // 拒绝非法 excludePrefixes、覆盖已有规则的别名、未知目标与缺失文件。
    await Bun.write(aliasPath, JSON.stringify({ excludePrefixes: ["/"] }));
    await expect(loadPriceBook(undefined, aliasPath)).rejects.toThrow(
      /Invalid model aliases fields/,
    );

    await Bun.write(
      aliasPath,
      JSON.stringify({ aliases: { "gpt-6.1-sol": "gpt-6.1-terra" } }),
    );
    await expect(loadPriceBook(undefined, aliasPath)).rejects.toThrow(
      /shadow an existing priced model/,
    );

    await Bun.write(
      aliasPath,
      JSON.stringify({ aliases: { "group/unknown": "nonexistent-model" } }),
    );
    await expect(loadPriceBook(undefined, aliasPath)).rejects.toThrow(
      /must match a priced model/,
    );

    await expect(
      loadPriceBook(undefined, join(dir, "missing.json")),
    ).rejects.toThrow(/Cannot read or parse METERLEAF_MODEL_ALIASES JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LedgerStore upgrades stale same-version missing-rate valuations for routed models on reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterleaf-routed-upgrade-"));
  const dbPath = join(dir, "ledger.sqlite");
  try {
    const fact: UsageFact = {
      ...usage,
      occurredAt: "2026-11-23T00:00:00.000Z",
      model: "codex/gpt-6.1-sol",
      tier: "standard",
      tokens: {
        input: 100_000,
        cacheRead: 20_000,
        cacheWrite: 0,
        output: 10_000,
        cacheWrite5m: null,
        cacheWrite1h: null,
        reasoning: null,
      },
    };
    const store1 = new LedgerStore(dbPath, defaultPriceBook);
    const groupFact: UsageFact = {
      ...fact,
      externalId: "2",
      model: "group/gpt-6.1-sol",
    };
    store1.savePage(
      "test",
      "incremental",
      { records: [fact, groupFact], nextCursor: "2", hasMore: false },
      "2026-11-23T00:01:00.000Z",
    );
    store1.close();

    // 模拟升级前同一版本键下已落盘的旧 missing-rate 估值，并清除迁移完成标记。
    const { Database } = await import("bun:sqlite");
    const rawDb = new Database(dbPath);
    const version = priceBookKey(defaultPriceBook);
    const staleMissing = JSON.stringify({
      version,
      usd: {
        amount: null,
        basis: "unpriced",
        reason: "missing-rate",
        assumedStandard: false,
      },
    });
    rawDb
      .query(
        "UPDATE valuations SET payload=? WHERE source_id='test' AND external_id IN ('1', '2') AND version=?",
      )
      .run(staleMissing, version);
    rawDb
      .query("DELETE FROM sync_state WHERE key=?")
      .run(`valuation:route-prefix-v1:${version}`);
    rawDb.close();

    const store2 = new LedgerStore(dbPath, defaultPriceBook);
    const rows = store2.usage();
    const expected = valueUsage(
      { ...fact, model: "gpt-6.1-sol" },
      defaultPriceBook,
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.valuation.usd.amount).toBe(expected.usd.amount);
      expect(row.valuation.pricingModel).toBe("gpt-6.1-sol");
    }
    store2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OpenAI subscription accounts omit >272K long-context uplift while API/unknown accounts and Claude Haiku keep it", () => {
  const longAstra: UsageFact = {
    ...usage,
    occurredAt: "2026-12-12T00:00:00Z",
    model: "gpt-6.3-astra",
    tier: "standard",
    tokens: {
      input: 300_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 1_000,
      cacheWrite5m: null,
      cacheWrite1h: null,
      reasoning: null,
    },
  };
  const openAiSub = {
    account: { platform: "openai", kind: "subscription" as const },
  };
  const openAiApi = { account: { platform: "openai", kind: "api" as const } };
  const openAiUnknown = {
    account: { platform: "openai", kind: "unknown" as const },
  };
  const anthropicSub = {
    account: { platform: "anthropic", kind: "subscription" as const },
  };

  // OpenAI 订阅免 >272K 长上下文加价：300k * $8 + 1k * $40 = $2.44（Priority 2x = $4.88）。
  expect(valueUsage(longAstra, defaultPriceBook, openAiSub).usd.amount).toBe(
    "2.44",
  );
  expect(
    valueUsage({ ...longAstra, tier: "fast" }, defaultPriceBook, openAiSub).usd
      .amount,
  ).toBe("4.88");

  // OpenAI API / 未知类型 / 未提供账户上下文仍按标准 API >272K 加价：300k * $16 + 1k * $60 = $4.86。
  expect(valueUsage(longAstra, defaultPriceBook).usd.amount).toBe("4.86");
  expect(valueUsage(longAstra, defaultPriceBook, openAiApi).usd.amount).toBe(
    "4.86",
  );
  expect(
    valueUsage(longAstra, defaultPriceBook, openAiUnknown).usd.amount,
  ).toBe("4.86");

  // Claude Haiku 5.5 的 >100K 阶梯不受 OpenAI 订阅免除规则影响。
  const longHaiku: UsageFact = {
    ...longAstra,
    model: "claude-haiku-5-5",
    tokens: {
      input: 100_001,
      cacheRead: 0,
      cacheWrite: 0,
      output: 1_000,
      cacheWrite5m: null,
      cacheWrite1h: null,
      reasoning: null,
    },
  };
  expect(valueUsage(longHaiku, defaultPriceBook, anthropicSub).usd.amount).toBe(
    "0.0525005",
  );
  expect(valueUsage(longHaiku, defaultPriceBook, openAiSub).usd.amount).toBe(
    "0.0525005",
  );
});

test("LedgerStore revalues OpenAI >272K facts across ingest order, account updates, manual plan, merge and reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meterleaf-openai-sub-reval-"));
  const dbPath = join(dir, "ledger.sqlite");
  try {
    const store = new LedgerStore(dbPath, defaultPriceBook);
    const makeFact = (
      externalId: string,
      accountExternalId: string,
    ): UsageFact => ({
      ...usage,
      sourceId: "collector",
      externalId,
      accountExternalId,
      occurredAt: "2026-12-12T10:00:00.000Z",
      model: "gpt-6.3-astra",
      tier: "standard",
      tokens: {
        input: 300_000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 1_000,
        cacheWrite5m: null,
        cacheWrite1h: null,
        reasoning: null,
      },
    });

    // 1. 账户先于或同批到达：Codex 订阅直接按基础价 $2.44，API 账户按长上下文 $4.86。
    store.saveIngestBatch(
      "collector",
      {
        batchId: "b1",
        collector: { name: "test", version: "1" },
        accounts: [
          {
            sourceId: "collector",
            externalId: "codex-sub",
            name: "Codex",
            platform: "openai",
            kind: "subscription",
            plan: "plus",
            parentExternalId: null,
            subjectKey: null,
          },
          {
            sourceId: "collector",
            externalId: "openai-api",
            name: "OpenAI API",
            platform: "openai",
            kind: "api",
            plan: null,
            parentExternalId: null,
            subjectKey: null,
          },
        ],
        usage: [
          makeFact("f-sub", "codex-sub"),
          makeFact("f-api", "openai-api"),
        ],
        quotas: [],
      },
      "2026-12-12T10:01:00.000Z",
    );
    const initialById = new Map(
      store
        .usage()
        .map((row) => [row.fact.externalId, row.valuation.usd.amount]),
    );
    expect(initialById.get("f-sub")).toBe("2.44");
    expect(initialById.get("f-api")).toBe("4.86");

    // 2. 用量先于账户到达（或初始为 unknown），随后账户更新为订阅时原地重估为 $2.44，改回 api 时恢复 $4.86。
    store.savePage(
      "collector",
      "incremental",
      {
        records: [makeFact("f-late", "late-acct")],
        nextCursor: "1",
        hasMore: false,
      },
      "2026-12-12T10:02:00.000Z",
    );
    expect(
      store.usage().find((row) => row.fact.externalId === "f-late")?.valuation
        .usd.amount,
    ).toBe("4.86");

    store.saveAccounts([
      {
        sourceId: "collector",
        externalId: "late-acct",
        name: "Late Codex",
        platform: "openai",
        kind: "subscription",
        plan: "pro",
        parentExternalId: null,
        subjectKey: null,
      },
    ]);
    expect(
      store.usage().find((row) => row.fact.externalId === "f-late")?.valuation
        .usd.amount,
    ).toBe("2.44");

    store.saveAccounts([
      {
        sourceId: "collector",
        externalId: "late-acct",
        name: "Late OpenAI",
        platform: "openai",
        kind: "unknown",
        plan: null,
        parentExternalId: null,
        subjectKey: null,
      },
    ]);
    expect(
      store.usage().find((row) => row.fact.externalId === "f-late")?.valuation
        .usd.amount,
    ).toBe("4.86");

    // 3. 手动给 openai unknown 账户指定套餐升级为订阅，自动重估为 $2.44；清除套餐恢复 $4.86。
    store.setAccountPlan("collector:late-acct", "plus");
    expect(
      store.usage().find((row) => row.fact.externalId === "f-late")?.valuation
        .usd.amount,
    ).toBe("2.44");
    store.setAccountPlan("collector:late-acct", null);
    expect(
      store.usage().find((row) => row.fact.externalId === "f-late")?.valuation
        .usd.amount,
    ).toBe("4.86");

    // 4. 合并进 OpenAI 订阅账户后随规范账户免长上下文加价，解除合并后恢复 $4.86。
    store.setAccountMerge("collector:late-acct", "collector:codex-sub");
    expect(
      store.usage().find((row) => row.fact.externalId === "f-late")?.valuation
        .usd.amount,
    ).toBe("2.44");
    store.setAccountMerge("collector:late-acct", null);
    expect(
      store.usage().find((row) => row.fact.externalId === "f-late")?.valuation
        .usd.amount,
    ).toBe("4.86");
    store.close();

    // 5. 模拟升级前同版本已落盘的旧 >272K 2x 估值，清除迁移标记后重启原地校正为 $2.44。
    const { Database } = await import("bun:sqlite");
    const rawDb = new Database(dbPath);
    const version = priceBookKey(defaultPriceBook);
    const staleLongContext = JSON.stringify(
      valueUsage(makeFact("f-sub", "codex-sub"), defaultPriceBook),
    );
    rawDb
      .query(
        "UPDATE valuations SET payload=? WHERE source_id='collector' AND external_id='f-sub' AND version=?",
      )
      .run(staleLongContext, version);
    rawDb
      .query("DELETE FROM sync_state WHERE key=?")
      .run(`valuation:openai-subscription-long-context-v1:${version}`);
    rawDb.close();

    const reopened = new LedgerStore(dbPath, defaultPriceBook);
    const upgradedById = new Map(
      reopened
        .usage()
        .map((row) => [row.fact.externalId, row.valuation.usd.amount]),
    );
    expect(upgradedById.get("f-sub")).toBe("2.44");
    expect(upgradedById.get("f-api")).toBe("4.86");

    // 6. 上游快照删除 OpenAI 订阅账户时保留其历史估值，不回写成 >272K 长上下文价。
    reopened.saveAccountsSnapshot("collector", []);
    expect(
      reopened.usage().find((row) => row.fact.externalId === "f-sub")?.valuation
        .usd.amount,
    ).toBe("2.44");
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Google Gemini A/B and routing variants price and merge into base models while keeping raw audit details", () => {
  const variantCases = [
    ["gemini-4-neon-control", "gemini-4-neon"],
    ["gemini-4-neon-control-2", "gemini-4-neon"],
    ["gemini-4-neon-treatment", "gemini-4-neon"],
    ["gemini-4-hydrogen-tiered", "gemini-4-hydrogen"],
    ["gemini-4-hydrogen-r", "gemini-4-hydrogen"],
    ["gemini-helium-control", "gemini-helium"],
    ["gemini-3.8-flash-tiered", "gemini-3.8-flash"],
    ["gemini-3.8-flash-n", "gemini-3.8-flash"],
  ] as const;

  for (const [variant, base] of variantCases) {
    expect(canonicalizeGeminiVariant(variant)).toBe(base);
    const baseFact: UsageFact = {
      ...usage,
      occurredAt: "2026-12-22T00:00:00Z",
      model: base,
      tier: "standard",
      tokens: {
        input: 1_000_000,
        cacheRead: 1_000_000,
        cacheWrite: 0,
        output: 1_000_000,
        cacheWrite5m: null,
        cacheWrite1h: null,
        reasoning: null,
      },
    };
    const variantFact: UsageFact = { ...baseFact, model: variant };
    const expected = valueUsage(baseFact, defaultPriceBook);
    const actual = valueUsage(variantFact, defaultPriceBook);
    expect(actual.usd.amount).toBe(expected.usd.amount);
    expect(actual.pricingModel).toBe(base);

    // 报表记录合并到基础模型，同时在详情中保留原始 A/B 变体名以便审计。
    const record = toLedgerRecord(
      { fact: variantFact, valuation: actual },
      (sourceId, accountId) => `${sourceId}:${accountId}`,
    );
    expect(record.model).toBe(base);
    expect(record.details?.sentModel).toBe(variant);
    expect(record.details?.requestedModel).toBe(variant);

    // 带路由前缀的变体在未排除前缀时也正确计价。
    const routed = valueUsage(
      { ...baseFact, model: `agy-cli/${variant}` },
      defaultPriceBook,
    );
    expect(routed.usd.amount).toBe(expected.usd.amount);
    expect(routed.pricingModel).toBe(base);
  }

  // 独立产品变体不受实验后缀归一影响。
  for (const distinct of [
    "gemini-3.5-flash-lite",
    "gemini-4-neon-cyber-permissive",
    "gemini-3.8-flash-tts",
  ]) {
    expect(canonicalizeGeminiVariant(distinct)).toBe(distinct);
  }

  // 排除前缀仍阻止路由兜底。
  const excludedBook = priceBookSchema.parse({
    ...defaultPriceBook,
    version: "2026-12-22.1-exclude-test",
    excludeRoutePrefixes: ["group/"],
  });
  expect(
    valueUsage(
      {
        ...usage,
        occurredAt: "2026-12-22T00:00:00Z",
        model: "group/gemini-4-neon-control",
        tier: "standard",
      },
      excludedBook,
    ).usd.reason,
  ).toBe("missing-rate");
});
