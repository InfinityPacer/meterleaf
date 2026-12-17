import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceAccount, UsageFact } from "../src/domain/connector";
import { defaultPriceBook } from "../src/domain/default-prices";
import { effectiveChannelAccounts } from "../src/collector/channel-accounts";
import { readCodex } from "../src/collector/codex";
import { loadConfig } from "../src/collector/config";
import { main as collectorMain } from "../src/collector/main";
import { CollectorState } from "../src/collector/state";
import { createApp } from "../src/server/app";
import { keyDigest } from "../src/collector/config";
import {
  buildQuotaSummary,
  QUOTA_SUMMARY_PATH,
} from "../src/shared/quota-summary";
import { LedgerStore } from "../src/storage/ledger";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeUsageFact(
  sourceId: string,
  overrides: Partial<UsageFact> & {
    externalId: string;
    accountExternalId: string;
  },
): UsageFact {
  return {
    sourceId,
    externalId: overrides.externalId,
    occurredAt: overrides.occurredAt ?? "2026-10-10T10:00:00.000Z",
    accountExternalId: overrides.accountExternalId,
    model: overrides.model ?? "claude-sonnet-4-6",
    upstreamModel: null,
    tier: null,
    tokens: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite5m: null,
      cacheWrite1h: null,
      reasoning: null,
    },
    gatewayCost: null,
    gatewayBilled: null,
    upstreamUsd: null,
    metadata: overrides.metadata ?? { attribution: "local_session" },
  };
}

function makeAccount(
  sourceId: string,
  externalId: string,
  overrides: Partial<SourceAccount> = {},
): SourceAccount {
  return {
    sourceId,
    externalId,
    name: overrides.name ?? externalId,
    platform: overrides.platform ?? "anthropic",
    kind: overrides.kind ?? "subscription",
    plan: overrides.plan !== undefined ? overrides.plan : null,
    subjectKey: null,
    parentExternalId: null,
  };
}

describe("服务端优先级、幂等与套餐保护", () => {
  test("local_session 先到 + otel 后到（及反序）稳定升级为 otel 并补齐耗时，二次重放不推进 revision", () => {
    const store = new LedgerStore(":memory:", defaultPriceBook);
    try {
      const sourceId = "claude-code-mac";
      const now = "2026-10-10T10:05:00.000Z";

      // 场景 A：local_session 先到，otel 后到
      const factA = makeUsageFact(sourceId, {
        externalId: "req-a:msg-1",
        accountExternalId: "acct-span",
        metadata: { attribution: "local_session", session_id: "sess-a" },
      });
      store.saveIngestBatch(
        sourceId,
        {
          batchId: "b1",
          collector: { name: "meterleaf-collector", version: "1.0.0" },
          accounts: [makeAccount(sourceId, "acct-span")],
          usage: [factA],
          quotas: [],
        },
        now,
      );
      const otelRes = store.saveRequestAccounts(
        sourceId,
        [
          {
            requestId: "req-a",
            accountUuid: "acct-otel",
            organizationUuid: "org-1",
            sessionId: "sess-a",
            model: "claude-sonnet-4-6",
            occurredAt: "2026-10-10T10:00:00.000Z",
            durationMs: 1234,
            firstTokenMs: 321,
          },
        ],
        now,
      );
      expect(otelRes.rewritten).toBe(1);

      const storedA = store.db
        .query<{ account_id: string; payload: string }, [string, string]>(
          "SELECT account_id, payload FROM usage_facts WHERE source_id=? AND external_id=?",
        )
        .get(sourceId, "req-a:msg-1")!;
      const parsedA = JSON.parse(storedA.payload) as UsageFact;
      expect(storedA.account_id).toBe("acct-otel");
      expect(parsedA.metadata.attribution).toBe("otel");
      expect(parsedA.metadata.duration_ms).toBe(1234);
      expect(parsedA.metadata.first_token_ms).toBe(321);

      // 二次重放 local_session（即使 request_accounts 已清空）不回退且不推进 revision
      store.db.query("DELETE FROM request_accounts").run();
      const revBeforeReplay = store.revision();
      store.saveIngestBatch(
        sourceId,
        {
          batchId: "b2",
          collector: { name: "meterleaf-collector", version: "1.0.0" },
          accounts: [makeAccount(sourceId, "acct-span")],
          usage: [factA],
          quotas: [],
        },
        now,
      );
      expect(store.revision()).toBe(revBeforeReplay);

      // 场景 B：otel 先到，local_session 后到
      store.saveRequestAccounts(
        sourceId,
        [
          {
            requestId: "req-b",
            accountUuid: "acct-otel-b",
            organizationUuid: "org-1",
            sessionId: "sess-b",
            model: "claude-sonnet-4-6",
            occurredAt: "2026-10-10T10:01:00.000Z",
            durationMs: 2222,
            firstTokenMs: 444,
          },
        ],
        now,
      );
      const factB = makeUsageFact(sourceId, {
        externalId: "req-b:msg-2",
        accountExternalId: "acct-span",
        metadata: { attribution: "local_session", session_id: "sess-b" },
      });
      store.saveIngestBatch(
        sourceId,
        {
          batchId: "b3",
          collector: { name: "meterleaf-collector", version: "1.0.0" },
          accounts: [makeAccount(sourceId, "acct-span")],
          usage: [factB],
          quotas: [],
        },
        now,
      );
      const storedB = store.db
        .query<{ account_id: string; payload: string }, [string, string]>(
          "SELECT account_id, payload FROM usage_facts WHERE source_id=? AND external_id=?",
        )
        .get(sourceId, "req-b:msg-2")!;
      const parsedB = JSON.parse(storedB.payload) as UsageFact;
      expect(storedB.account_id).toBe("acct-otel-b");
      expect(parsedB.metadata.attribution).toBe("otel");
      expect(parsedB.metadata.duration_ms).toBe(2222);
      expect(parsedB.metadata.first_token_ms).toBe(444);

      const revAfterB = store.revision();
      store.saveIngestBatch(
        sourceId,
        {
          batchId: "b4",
          collector: { name: "meterleaf-collector", version: "1.0.0" },
          accounts: [],
          usage: [factB],
          quotas: [],
        },
        now,
      );
      expect(store.revision()).toBe(revAfterB);
    } finally {
      store.close();
    }
  });

  test("writeAccount 非 authoritativePlan 时 plan: null 不抹除已知 prolite", () => {
    const store = new LedgerStore(":memory:", defaultPriceBook);
    try {
      const sourceId = "claude-code-mac";
      const now = "2026-10-10T10:00:00.000Z";
      store.saveIngestBatch(
        sourceId,
        {
          batchId: "b1",
          collector: { name: "meterleaf-collector", version: "1.0.0" },
          accounts: [
            makeAccount(sourceId, "codex", {
              name: "Codex",
              platform: "openai",
              kind: "subscription",
              plan: "prolite",
            }),
          ],
          usage: [],
          quotas: [],
        },
        now,
      );
      // 随后推送同账户但 plan: null
      store.saveIngestBatch(
        sourceId,
        {
          batchId: "b2",
          collector: { name: "meterleaf-collector", version: "1.0.0" },
          accounts: [
            makeAccount(sourceId, "codex", {
              name: "Codex",
              platform: "openai",
              kind: "subscription",
              plan: null,
            }),
          ],
          usage: [],
          quotas: [],
        },
        "2026-10-10T10:05:00.000Z",
      );
      const row = store.db
        .query<{ payload: string }, [string, string]>(
          "SELECT payload FROM accounts WHERE source_id=? AND external_id=?",
        )
        .get(sourceId, "codex")!;
      expect((JSON.parse(row.payload) as SourceAccount).plan).toBe("prolite");
    } finally {
      store.close();
    }
  });
});

describe("渠道简写与 Codex 动态套餐保护/自愈", () => {
  test("{ match, id } 自动继承基础渠道规则且省略 kind 不降级内置渠道，未命中渠道缺 name/platform 报错", () => {
    const root = makeTempDir("ml-shorthand-");
    const cfgPath = join(root, "config.json");

    // 1. 极简简写 { match: "codex/*", id: "codex" } + 漏写 kind 的写法
    writeFileSync(
      cfgPath,
      JSON.stringify({
        server: "https://meterleaf.example.com",
        sourceId: "claude-code-mac",
        key: "mlk_test",
        createdAt: "2026-10-10T00:00:00.000Z",
        modelAccounts: [
          { match: "codex/*", id: "codex" },
          {
            match: "gpt-5*",
            id: "codex",
            name: "Codex",
            platform: "openai",
          },
        ],
      }),
    );
    const loaded = loadConfig(cfgPath)!;
    expect(loaded.modelAccounts).toEqual([
      {
        match: "codex/*",
        id: "codex",
        name: "Codex",
        platform: "openai",
        kind: "subscription",
        plan: null,
      },
      {
        match: "gpt-5*",
        id: "codex",
        name: "Codex",
        platform: "openai",
        kind: "subscription",
        plan: null,
      },
    ]);
    const effective = effectiveChannelAccounts(loaded);
    expect(
      effective.find((r) => r.source === "codex" && r.channel === "openai")
        ?.kind,
    ).toBe("subscription");

    // 2. 未命中渠道规则且缺 name / platform 时报清晰错误
    writeFileSync(
      cfgPath,
      JSON.stringify({
        server: "https://meterleaf.example.com",
        sourceId: "claude-code-mac",
        key: "mlk_test",
        createdAt: "2026-10-10T00:00:00.000Z",
        modelAccounts: [{ match: "foo/*", id: "unknown-provider" }],
      }),
    );
    expect(() => loadConfig(cfgPath)).toThrow(/必须指定 name/);
  });

  test("codex_plans 存有 prolite 时 modelAccounts 重归属不覆盖且存量 plan: null 首轮自愈", async () => {
    const root = makeTempDir("ml-codex-heal-");
    const codexHome = join(root, ".codex");
    mkdirSync(join(codexHome, "sessions"), { recursive: true });

    const state = new CollectorState(":memory:");
    try {
      // 模拟旧版：codex_plans 存有 prolite，但 accounts 表里 codex 被冲成 plan: null
      state.setMeta(
        "codex_plans",
        JSON.stringify({
          codex: { plan: "prolite", sampledAt: "2026-10-10T09:00:00.000Z" },
        }),
      );
      state.db
        .query("INSERT INTO accounts (external_id, payload) VALUES (?, ?)")
        .run(
          "codex",
          JSON.stringify({
            externalId: "codex",
            name: "Codex",
            platform: "openai",
            kind: "subscription",
            plan: null,
            subjectKey: null,
          }),
        );

      // 1. 即使没有任何新 Codex 会话文件，readCodex 首轮即自愈恢复 prolite 并入队 outbox
      await readCodex(state, {
        home: codexHome,
        start: "2026-09-20T00:00:00.000Z",
        channelAccounts: effectiveChannelAccounts(null),
      });
      expect(state.account("codex")?.plan).toBe("prolite");
      expect(state.pending("account", 10).length).toBe(1);

      // 2. modelAccounts 写入 plan: null 时，upsertAccount 通过 withCodexProfile 保护 prolite 不被覆盖
      const changed = state.upsertAccount({
        externalId: "codex",
        name: "Codex",
        platform: "openai",
        kind: "subscription",
        plan: null,
        subjectKey: null,
      });
      expect(changed).toBe(false);
      expect(state.account("codex")?.plan).toBe("prolite");
    } finally {
      state.close();
    }
  });
});

describe("status 与 quota-summary 零误报归属诊断", () => {
  test("服务端 attributionIssues 按 sourceId 隔离且忽略已归档/隐藏/合并账户", async () => {
    const store = new LedgerStore(":memory:", defaultPriceBook);
    try {
      const now = "2026-10-10T12:00:00.000Z";
      const recent = "2026-10-10T11:50:00.000Z"; // 10 分钟前（已过 30 秒暂扣期）
      const withinHold = "2026-10-10T11:59:50.000Z"; // 10 秒前（仍在 30 秒暂扣期内）
      const old = "2026-10-08T10:00:00.000Z"; // 超过 24 小时

      store.saveIngestBatch(
        "source-a",
        {
          batchId: "a1",
          collector: { name: "meterleaf-collector", version: "1.0.0" },
          accounts: [
            makeAccount("source-a", "other-models", {
              name: "其他模型",
              platform: "unknown",
              kind: "unknown",
            }),
            makeAccount("source-a", "unattributed", {
              name: "未归属",
              platform: "anthropic",
              kind: "unknown",
            }),
          ],
          usage: [
            makeUsageFact("source-a", {
              externalId: "u-other-1",
              accountExternalId: "other-models",
              model: "codex/gpt-5.4",
              occurredAt: old,
              metadata: { attribution: "model" },
            }),
            makeUsageFact("source-a", {
              externalId: "u-unattr-recent",
              accountExternalId: "unattributed",
              model: "claude-sonnet-4-6",
              occurredAt: recent,
              metadata: { attribution: "timeline" },
            }),
            makeUsageFact("source-a", {
              externalId: "u-unattr-hold",
              accountExternalId: "unattributed",
              model: "claude-opus-4-6",
              occurredAt: withinHold,
              metadata: { attribution: "timeline" },
            }),
            makeUsageFact("source-a", {
              externalId: "u-unattr-old",
              accountExternalId: "unattributed",
              model: "claude-haiku-4-5",
              occurredAt: old,
              metadata: { attribution: "timeline" },
            }),
          ],
          quotas: [],
        },
        now,
      );

      // source-b 单独的异常不应泄漏到 source-a
      store.saveIngestBatch(
        "source-b",
        {
          batchId: "b1",
          collector: { name: "meterleaf-collector", version: "1.0.0" },
          accounts: [
            makeAccount("source-b", "other-models", {
              name: "其他模型",
              platform: "unknown",
              kind: "unknown",
            }),
          ],
          usage: [
            makeUsageFact("source-b", {
              externalId: "b-other-1",
              accountExternalId: "other-models",
              model: "foreign-model",
              occurredAt: recent,
              metadata: { attribution: "model" },
            }),
          ],
          quotas: [],
        },
        now,
      );

      const issuesA = store.sourceAttributionIssues("source-a", now);
      expect(issuesA.otherModels).toEqual([
        { model: "codex/gpt-5.4", count: 1, latestAt: old },
      ]);
      expect(issuesA.unattributed24h).toEqual([
        { model: "claude-sonnet-4-6", count: 1, latestAt: recent },
      ]);

      // 验证 /api/collector/v1/quota-summary 按 Bearer key 对应的 sourceId 返回隔离后的 attributionIssues
      const keyA = "mlk_source_a_secret";
      const keyB = "mlk_source_b_secret";
      const app = createApp({
        snapshot: () => {
          throw new Error("unused");
        },
        ingest: {
          keys: [
            { sourceId: "source-a", sha256: keyDigest(keyA) },
            { sourceId: "source-b", sha256: keyDigest(keyB) },
          ],
          save: () => {},
        },
        quotaSummary: async (options) =>
          buildQuotaSummary(
            now,
            [],
            { archived: [], hidden: [], aliases: {} },
            {},
            {
              attributionIssues: options?.sourceId
                ? store.sourceAttributionIssues(options.sourceId, now)
                : undefined,
            },
          ),
      });
      const resA = await app.inject({
        method: "GET",
        url: QUOTA_SUMMARY_PATH,
        headers: { authorization: `Bearer ${keyA}` },
      });
      expect(resA.statusCode).toBe(200);
      expect(resA.json().attributionIssues).toEqual(issuesA);

      const resB = await app.inject({
        method: "GET",
        url: QUOTA_SUMMARY_PATH,
        headers: { authorization: `Bearer ${keyB}` },
      });
      expect(resB.statusCode).toBe(200);
      expect(resB.json().attributionIssues.otherModels).toEqual([
        { model: "foreign-model", count: 1, latestAt: recent },
      ]);
      expect(resB.json().attributionIssues.unattributed24h).toEqual([]);
      await app.close();

      // 归档 source-a:other-models、隐藏 source-a:unattributed 后均不再报警
      store.setAccountArchived("source-a:other-models", true);
      store.hideAccount("source-a:unattributed");
      expect(store.sourceAttributionIssues("source-a", now)).toEqual({
        otherModels: [],
        unattributed24h: [],
      });

      // 将 source-b:other-models 合并到目标账户后，也不再出现在 source-b 的 attributionIssues 中
      store.saveIngestBatch(
        "source-b",
        {
          batchId: "b2",
          collector: { name: "meterleaf-collector", version: "1.0.0" },
          accounts: [
            makeAccount("source-b", "target-acct", {
              name: "目标账户",
              platform: "openai",
              kind: "subscription",
            }),
          ],
          usage: [],
          quotas: [],
        },
        now,
      );
      store.setAccountMerge("source-b:other-models", "source-b:target-acct");
      expect(store.sourceAttributionIssues("source-b", now)).toEqual({
        otherModels: [],
        unattributed24h: [],
      });
    } finally {
      store.close();
    }
  });

  test("离线 status 严格排除命中 local_otel_requests 的请求（0 误报），准确列出漏配 other-models", async () => {
    const root = makeTempDir("ml-status-diag-");
    const dataDir = join(root, "collector-home");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, "config.json"),
      JSON.stringify({
        server: "https://meterleaf.example.com",
        sourceId: "claude-code-mac",
        key: "mlk_test",
        createdAt: "2026-10-10T00:00:00.000Z",
      }),
    );

    const state = new CollectorState(join(dataDir, "state.sqlite"));
    const nowMs = Date.now();
    const tenMinAgo = new Date(nowMs - 10 * 60_000).toISOString();
    const tenSecAgo = new Date(nowMs - 10_000).toISOString();

    // 1. 正常走 OTEL 的请求：本地 events 虽为 unattributed，但 local_otel_requests 已记录 -> 0 误报
    state.enqueueOtel(
      [
        {
          requestId: "req-otel-ok",
          accountUuid: "acct-uuid-1",
          organizationUuid: null,
          sessionId: "sess-1",
          model: "claude-sonnet-4-6",
          occurredAt: tenMinAgo,
        },
      ],
      nowMs,
    );
    state.applyFile(
      join(root, "s1.jsonl"),
      { identity: "1", offset: 1, fingerprint: "f", mtimeMs: nowMs },
      [
        {
          key: "req-otel-ok:msg-1",
          firstTimestamp: tenMinAgo,
          total: 150,
          fact: {
            externalId: "req-otel-ok:msg-1",
            model: "claude-sonnet-4-6",
            tier: null,
            tokens: {
              input: 100,
              output: 50,
              cacheRead: 0,
              cacheWrite: 0,
              cacheWrite5m: null,
              cacheWrite1h: null,
              reasoning: null,
            },
            metadata: { session_id: "sess-1" },
          },
        },
        // 2. 仍在 30s 暂扣期内的未归属请求 -> 不误报
        {
          key: "req-hold:msg-2",
          firstTimestamp: tenSecAgo,
          total: 150,
          fact: {
            externalId: "req-hold:msg-2",
            model: "claude-opus-4-6",
            tier: null,
            tokens: {
              input: 100,
              output: 50,
              cacheRead: 0,
              cacheWrite: 0,
              cacheWrite5m: null,
              cacheWrite1h: null,
              reasoning: null,
            },
            metadata: {},
          },
        },
        // 3. 真正漏配 modelAccounts 的非 claude 模型 -> 准确列出
        {
          key: "req-other:msg-3",
          firstTimestamp: tenMinAgo,
          total: 200,
          fact: {
            externalId: "req-other:msg-3",
            model: "codex/gpt-5.4",
            tier: null,
            tokens: {
              input: 150,
              output: 50,
              cacheRead: 0,
              cacheWrite: 0,
              cacheWrite5m: null,
              cacheWrite1h: null,
              reasoning: null,
            },
            metadata: {},
          },
        },
      ],
    );
    state.close();

    // 验证 status 文本输出与 --json
    const prevHome = process.env.METERLEAF_COLLECTOR_HOME;
    const prevLog = console.log;
    const textLines: string[] = [];
    const jsonLines: string[] = [];
    process.env.METERLEAF_COLLECTOR_HOME = dataDir;
    try {
      console.log = (...args: unknown[]) => textLines.push(args.join(" "));
      expect(await collectorMain(["status"])).toBe(0);
      const output = textLines.join("\n");
      expect(output).toContain("其他模型待映射: codex/gpt-5.4 (1)");
      expect(output).not.toContain("近 24 小时未归属");

      console.log = (...args: unknown[]) => jsonLines.push(args.join(" "));
      expect(await collectorMain(["status", "--json"])).toBe(0);
      const parsed = JSON.parse(jsonLines.join("\n")) as {
        attributionIssues: {
          otherModels: { model: string; count: number }[];
          unattributed24h: { model: string; count: number }[];
        };
      };
      expect(parsed.attributionIssues.otherModels.length).toBe(1);
      expect(parsed.attributionIssues.otherModels[0]!.model).toBe(
        "codex/gpt-5.4",
      );
      expect(parsed.attributionIssues.unattributed24h).toEqual([]);
    } finally {
      console.log = prevLog;
      if (prevHome === undefined) delete process.env.METERLEAF_COLLECTOR_HOME;
      else process.env.METERLEAF_COLLECTOR_HOME = prevHome;
    }
  });
});
