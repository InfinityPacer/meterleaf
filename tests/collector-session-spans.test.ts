import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IngestBatch, IngestUsage } from "../src/shared/ingest";
import { collect } from "../src/collector/collect";
import { pushOutbox } from "../src/collector/push";
import { CollectorState } from "../src/collector/state";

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

function writeProfile(profilesDir: string, name: string, accountUuid: string) {
  const dir = join(profilesDir, name);
  mkdirSync(join(dir, "projects", "demo"), { recursive: true });
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        accountUuid,
        organizationUuid: `org-${name}`,
        billingType: "stripe_subscription",
        organizationType: "claude_max",
        rateLimitTier: "default_claude_max_5x",
      },
    }),
  );
  return dir;
}

function assistantLine(options: {
  timestamp: string;
  sessionId: string;
  requestId?: string;
  messageId: string;
  model?: string;
  input?: number;
  output?: number;
  stopReason?: string | null;
}) {
  return JSON.stringify({
    type: "assistant",
    timestamp: options.timestamp,
    sessionId: options.sessionId,
    ...(options.requestId !== undefined
      ? { requestId: options.requestId }
      : {}),
    message: {
      id: options.messageId,
      model: options.model ?? "claude-sonnet-4-6",
      stop_reason:
        options.stopReason !== undefined ? options.stopReason : "end_turn",
      usage: {
        input_tokens: options.input ?? 100,
        output_tokens: options.output ?? 50,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
}

function pendingUsages(state: CollectorState): Map<string, IngestUsage> {
  return new Map(
    state
      .pending<IngestUsage>("usage", 100)
      .map((item) => [item.payload.externalId, item.payload]),
  );
}

describe("采集器运行期会话 Span 兜底归属", () => {
  test("单轮/Esc 打断与 nr: 无请求 ID 事件按 Span 归为 local_session，且推送不暂扣", async () => {
    const root = makeTempDir("ml-spans-basic-");
    const profilesDir = join(root, "profiles");
    const sessionsDir = join(root, "claude-sessions");
    mkdirSync(sessionsDir, { recursive: true });

    const dirA = writeProfile(profilesDir, "acct-a", "acct-uuid-a");
    const t0 = Date.parse("2026-10-10T10:00:00.000Z");

    writeFileSync(
      join(sessionsDir, "2026-10-10.jsonl"),
      `${JSON.stringify({
        sessionId: "sess-1",
        pid: 1001,
        configDir: dirA,
        ts: t0,
      })}\n${JSON.stringify({
        sessionId: "sess-1",
        pid: 1001,
        configDir: dirA,
        ts: t0 + 10_000,
      })}\n`,
    );

    // 含单轮 Esc 打断（stop_reason: null）和缺少 requestId 的 nr: 事件
    writeFileSync(
      join(dirA, "projects", "demo", "sess-1.jsonl"),
      [
        assistantLine({
          timestamp: new Date(t0 + 2000).toISOString(),
          sessionId: "sess-1",
          requestId: "req-esc-1",
          messageId: "msg-1",
          stopReason: null,
        }),
        assistantLine({
          timestamp: new Date(t0 + 5000).toISOString(),
          sessionId: "sess-1",
          messageId: "msg-nr-1",
        }),
      ].join("\n") + "\n",
    );

    const state = new CollectorState(":memory:");
    try {
      const now = new Date(t0 + 8000);
      collect(
        state,
        {
          projectsDir: join(root, ".claude", "projects"),
          claudeJson: join(root, ".claude.json"),
          claudeProfilesDir: profilesDir,
          claudeSessionsDir: sessionsDir,
        },
        now,
      );

      const usages = pendingUsages(state);
      const esc = usages.get("req-esc-1:msg-1");
      const nr = usages.get("nr:sess-1:msg-nr-1");
      expect(esc?.accountExternalId).toBe("acct-uuid-a");
      expect(esc?.metadata.attribution).toBe("local_session");
      expect(nr?.accountExternalId).toBe("acct-uuid-a");
      expect(nr?.metadata.attribution).toBe("local_session");

      // 验证 pushOutbox 在 30 秒暂扣窗口内不暂扣 local_session
      const batches: IngestBatch[] = [];
      const push = await pushOutbox(
        state,
        {
          server: "https://meterleaf.example.com",
          sourceId: "claude-code-mac",
          key: "mlk_test",
          createdAt: "2026-10-10T00:00:00.000Z",
        },
        {
          now: () => now,
          unattributedHoldMs: 30_000,
          fetch: (async (_url: string, init?: RequestInit) => {
            batches.push(JSON.parse(String(init?.body)) as IngestBatch);
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }) as unknown as typeof fetch,
        },
      );
      expect(push.error).toBeNull();
      expect(push.usage).toBe(2);
      expect(batches.length).toBe(1);
    } finally {
      state.close();
    }
  });

  test("同会话跨账号 --resume 按时间区间精确拆分，同刻双号重叠保守归 unattributed", () => {
    const root = makeTempDir("ml-spans-resume-");
    const profilesDir = join(root, "profiles");
    const sessionsDir = join(root, "claude-sessions");
    mkdirSync(sessionsDir, { recursive: true });

    const dirA = writeProfile(profilesDir, "acct-a", "acct-uuid-a");
    const dirB = writeProfile(profilesDir, "acct-b", "acct-uuid-b");
    const base = Date.parse("2026-10-10T10:00:00.000Z");

    // 场景 1：sess-resume 先由 A 在 [base, base+20s] 运行，再由 B 在 [base+25s, base+50s] --resume
    // 场景 2：sess-overlap 由 A [base, base+40s] 和 B [base+10s, base+50s] 并发重叠
    writeFileSync(
      join(sessionsDir, "2026-10-10.jsonl"),
      [
        { sessionId: "sess-resume", pid: 2001, configDir: dirA, ts: base },
        {
          sessionId: "sess-resume",
          pid: 2001,
          configDir: dirA,
          ts: base + 20_000,
        },
        {
          sessionId: "sess-resume",
          pid: 2002,
          configDir: dirB,
          ts: base + 25_000,
        },
        {
          sessionId: "sess-resume",
          pid: 2002,
          configDir: dirB,
          ts: base + 50_000,
        },
        { sessionId: "sess-overlap", pid: 3001, configDir: dirA, ts: base },
        {
          sessionId: "sess-overlap",
          pid: 3001,
          configDir: dirA,
          ts: base + 40_000,
        },
        {
          sessionId: "sess-overlap",
          pid: 3002,
          configDir: dirB,
          ts: base + 10_000,
        },
        {
          sessionId: "sess-overlap",
          pid: 3002,
          configDir: dirB,
          ts: base + 50_000,
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );

    writeFileSync(
      join(dirA, "projects", "demo", "mixed.jsonl"),
      [
        // A 区间内 -> A（B 的 -30s 窗口被夹紧到 > A.last_seen_ms）
        assistantLine({
          timestamp: new Date(base + 15_000).toISOString(),
          sessionId: "sess-resume",
          requestId: "req-a",
          messageId: "m1",
        }),
        // B 区间内 -> B（A 的 +60s 窗口被夹紧到 < B.first_seen_ms）
        assistantLine({
          timestamp: new Date(base + 30_000).toISOString(),
          sessionId: "sess-resume",
          requestId: "req-b",
          messageId: "m2",
        }),
        // A 与 B 之间的 5 秒空档 -> 两侧夹紧后仍覆盖空档，保守归 unattributed
        assistantLine({
          timestamp: new Date(base + 22_000).toISOString(),
          sessionId: "sess-resume",
          requestId: "req-gap",
          messageId: "m3",
        }),
        // 同刻双号重叠 -> 保守归 unattributed
        assistantLine({
          timestamp: new Date(base + 20_000).toISOString(),
          sessionId: "sess-overlap",
          requestId: "req-ov",
          messageId: "m4",
        }),
      ].join("\n") + "\n",
    );

    const state = new CollectorState(":memory:");
    try {
      collect(
        state,
        {
          projectsDir: join(root, ".claude", "projects"),
          claudeJson: join(root, ".claude.json"),
          claudeProfilesDir: profilesDir,
          claudeSessionsDir: sessionsDir,
        },
        new Date(base + 60_000),
      );
      const usages = pendingUsages(state);
      expect(usages.get("req-a:m1")?.accountExternalId).toBe("acct-uuid-a");
      expect(usages.get("req-a:m1")?.metadata.attribution).toBe(
        "local_session",
      );
      expect(usages.get("req-b:m2")?.accountExternalId).toBe("acct-uuid-b");
      expect(usages.get("req-b:m2")?.metadata.attribution).toBe(
        "local_session",
      );
      expect(usages.get("req-gap:m3")?.accountExternalId).toBe("unattributed");
      expect(usages.get("req-ov:m4")?.accountExternalId).toBe("unattributed");
    } finally {
      state.close();
    }
  });

  test("JSONL 先于 Span 落盘时补归属、流式多行合并与 requeueUsage 保留 local_session，30 天过期后 reattribute 不回退且新模型规则可升为 model", () => {
    const root = makeTempDir("ml-spans-lifecycle-");
    const profilesDir = join(root, "profiles");
    const sessionsDir = join(root, "claude-sessions");
    mkdirSync(sessionsDir, { recursive: true });

    const dirA = writeProfile(profilesDir, "acct-a", "acct-uuid-a");
    const t0 = Date.parse("2026-10-10T10:00:00.000Z");
    const sessionFile = join(dirA, "projects", "demo", "sess-life.jsonl");

    // 第 1 轮：JSONL 已落盘但 Span 尚未写出 -> 暂时为 unattributed
    writeFileSync(
      sessionFile,
      `${assistantLine({
        timestamp: new Date(t0).toISOString(),
        sessionId: "sess-life",
        requestId: "req-life",
        messageId: "m1",
        output: 10,
      })}\n`,
    );

    const state = new CollectorState(":memory:");
    try {
      const sources = {
        projectsDir: join(root, ".claude", "projects"),
        claudeJson: join(root, ".claude.json"),
        claudeProfilesDir: profilesDir,
        claudeSessionsDir: sessionsDir,
      };
      collect(state, sources, new Date(t0 + 5_000));
      expect(pendingUsages(state).get("req-life:m1")?.accountExternalId).toBe(
        "unattributed",
      );

      // 第 2 轮：Span 延迟落盘，本轮末尾自动补归属为 local_session
      writeFileSync(
        join(sessionsDir, "2026-10-10.jsonl"),
        `${JSON.stringify({
          sessionId: "sess-life",
          pid: 4001,
          configDir: dirA,
          ts: t0 + 1000,
        })}\n`,
      );
      // 顺带写一个 10 天前的旧分片，验证 >7 天自动清理
      const oldShard = join(sessionsDir, "2026-09-25.jsonl");
      writeFileSync(oldShard, "\n");

      const report2 = collect(state, sources, new Date(t0 + 10_000));
      expect(report2.reattributed).toBe(1);
      expect(existsSync(oldShard)).toBe(false);
      expect(pendingUsages(state).get("req-life:m1")?.accountExternalId).toBe(
        "acct-uuid-a",
      );
      expect(
        pendingUsages(state).get("req-life:m1")?.metadata.attribution,
      ).toBe("local_session");

      // 流式多行合并（总 token 变大）仍保留 local_session，绝不降级成 timeline
      appendFileSync(
        sessionFile,
        `${assistantLine({
          timestamp: new Date(t0 + 12_000).toISOString(),
          sessionId: "sess-life",
          requestId: "req-life",
          messageId: "m1",
          output: 200,
        })}\n`,
      );
      collect(state, sources, new Date(t0 + 15_000));
      const merged = pendingUsages(state).get("req-life:m1");
      expect(merged?.tokens.output).toBe(200);
      expect(merged?.accountExternalId).toBe("acct-uuid-a");
      expect(merged?.metadata.attribution).toBe("local_session");

      // requeueUsage 同样保留 local_session
      state.requeueUsage();
      expect(
        pendingUsages(state).get("req-life:m1")?.metadata.attribution,
      ).toBe("local_session");

      // 模拟 30 天后 claude_session_spans 已过期清空，修改无关 modelAccounts 触发 reattribute
      state.db.query("DELETE FROM claude_session_spans").run();
      state.setModelAccounts([
        {
          match: "deepseek-*",
          id: "opencode-go",
          name: "OpenCode Go",
          platform: "opencode-go",
          kind: "subscription",
          plan: "go",
        },
      ]);
      const changedUnrelated = state.reattribute(null, {
        preserveTimelineAttribution: true,
      });
      expect(changedUnrelated).toBe(0);
      expect(pendingUsages(state).get("req-life:m1")?.accountExternalId).toBe(
        "acct-uuid-a",
      );
      expect(
        pendingUsages(state).get("req-life:m1")?.metadata.attribution,
      ).toBe("local_session");

      // 新增命中该模型的 modelAccounts 规则时，可正常升级为 model
      state.setModelAccounts([
        {
          match: "claude-sonnet-*",
          id: "custom-claude",
          name: "Custom Claude",
          platform: "anthropic",
          kind: "api",
          plan: null,
        },
      ]);
      const changedModel = state.reattribute(null, {
        preserveTimelineAttribution: true,
      });
      expect(changedModel).toBe(1);
      expect(pendingUsages(state).get("req-life:m1")?.accountExternalId).toBe(
        "custom-claude",
      );
      expect(
        pendingUsages(state).get("req-life:m1")?.metadata.attribution,
      ).toBe("model");
    } finally {
      state.close();
    }
  });
});
