import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DEFAULT_CHANNEL_ACCOUNTS } from "../src/collector/channel-accounts";
import { SOURCE_START } from "../src/collector/config";
import {
  OMP_RULES_DIGEST_META,
  OMP_RULES_PENDING_META,
  ompGoogleUltraAccount,
  ompLoginAccounts,
  ompMessage,
  readOmp,
  readOmpGoogleUltraLabels,
  type OmpContext,
} from "../src/collector/omp";
import { CollectorState } from "../src/collector/state";
import type { IngestAccount, IngestUsage } from "../src/shared/ingest";

const temporary: string[] = [];
const opened: CollectorState[] = [];

afterEach(() => {
  for (const item of opened.splice(0)) item.close();
  for (const path of temporary.splice(0))
    rmSync(path, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "meterleaf-omp-reader-"));
  temporary.push(root);
  const sessionsDir = join(root, "sessions");
  mkdirSync(join(sessionsDir, "-work"), { recursive: true });
  mkdirSync(join(sessionsDir, "-other"), { recursive: true });
  const credentialsDb = join(root, "agent.db");
  return { root, sessionsDir, credentialsDb };
}
function openState() {
  const item = new CollectorState(":memory:");
  opened.push(item);
  return item;
}
const read = (
  state: CollectorState,
  dirs: { sessionsDir: string; credentialsDb: string },
) =>
  readOmp(state, {
    sessionsDir: dirs.sessionsDir,
    credentialsDb: dirs.credentialsDb,
    start: SOURCE_START,
    channelAccounts: DEFAULT_CHANNEL_ACCOUNTS,
  });
const lines = (...events: unknown[]) =>
  events.map((item) => JSON.stringify(item) + "\n").join("");
function usages(state: CollectorState): IngestUsage[] {
  return state
    .pending<IngestUsage>("usage", 1000)
    .map((entry) => entry.payload);
}
function accounts(state: CollectorState): Map<string, IngestAccount> {
  return new Map(
    state
      .pending<IngestAccount>("account", 1000)
      .map((entry) => [entry.payload.externalId, entry.payload]),
  );
}

const title = (text = "") => ({
  type: "title",
  v: 1,
  title: text,
  pad: " ".repeat(120 - text.length),
});
const session = { type: "session", id: "s1", cwd: "/private/workspace" };
const thinking = (level: string | null) => ({
  type: "thinking_level_change",
  id: "t" + String(level),
  thinkingLevel: level,
});

interface AssistantOptions {
  id: string;
  provider: string;
  model: string;
  usage?: Record<string, unknown>;
  completedAt?: number;
  timestamp?: string;
  credentialId?: number;
  errorStatus?: number;
}
function assistant(options: AssistantOptions) {
  const completedAt = options.completedAt ?? Date.parse("2026-10-30T10:00:00Z");
  return {
    type: "message",
    id: options.id,
    timestamp: options.timestamp ?? new Date(completedAt).toISOString(),
    message: {
      role: "assistant",
      provider: options.provider,
      model: options.model,
      content: [{ type: "text", text: "private answer" }],
      completedAt,
      ...(options.credentialId === undefined
        ? {}
        : { credentialId: options.credentialId }),
      ...(options.errorStatus === undefined
        ? {}
        : { stopReason: "error", errorStatus: options.errorStatus }),
      usage: options.usage ?? {
        input: 1000,
        output: 80,
        cacheRead: 200,
        cacheWrite: 30,
        totalTokens: 1310,
        reasoningTokens: 20,
        cost: { total: 9.99 },
      },
    },
  };
}
const ultra = (id: string, extra: Partial<AssistantOptions> = {}) =>
  assistant({
    id,
    provider: "google-ai-ultra",
    model: "gemini-4-argon",
    ...extra,
  });
const glm = (id: string, extra: Partial<AssistantOptions> = {}) =>
  assistant({
    id,
    provider: "opencode-go",
    model: "glm-5.3-flash",
    ...extra,
  });

function writeSession(
  dirs: { sessionsDir: string },
  file: string,
  content: string,
) {
  const path = join(dirs.sessionsDir, file);
  writeFileSync(path, content);
  return path;
}

test("assistant messages become requests with exclusive buckets, reasoning kept inside output, and nothing private", () => {
  const context: OmpContext = { effort: null, tier: null };
  const parsed = ompMessage(ultra("a1"), context)!;
  expect(parsed.usage.tokens).toEqual({
    input: 1000,
    output: 80,
    cacheRead: 200,
    cacheWrite: 30,
    cacheWrite5m: null,
    cacheWrite1h: null,
    reasoning: 20,
  });
  expect(parsed.usage.occurredAt).toBe("2026-10-30T10:00:00.000Z");
  expect(JSON.stringify(parsed)).not.toContain("private");
  expect(JSON.stringify(parsed)).not.toContain("9.99");

  // omp 推理量为 0 时省略字段，保持未知而不是补零。
  const omitted = ompMessage(
    glm("a2", { usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } }),
    context,
  )!;
  expect(omitted.usage.tokens.reasoning).toBeNull();
  expect(omitted.usage.tokens.cacheRead).toBe(0);
});

test("zero-usage responses are not requests and inconsistent counters are rejected", () => {
  const context: OmpContext = { effort: null, tier: null };
  const zeros = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  expect(ompMessage(glm("z", { usage: zeros }), context)).toBeNull();
  expect(() =>
    ompMessage(
      glm("bad", { usage: { input: 1, output: 5, reasoningTokens: 6 } }),
      context,
    ),
  ).toThrow();
  expect(() =>
    ompMessage(glm("neg", { usage: { input: -1, output: 5 } }), context),
  ).toThrow();
});

test("the request identity ignores the file and session but follows the request", () => {
  const context: OmpContext = { effort: null, tier: null };
  const first = ompMessage(ultra("a1"), context)!.usage.externalId;
  expect(ompMessage(ultra("a1"), context)!.usage.externalId).toBe(first);
  expect(first.startsWith("omp-")).toBe(true);
  expect(ompMessage(ultra("a2"), context)!.usage.externalId).not.toBe(first);
  expect(
    ompMessage(ultra("a1", { usage: { input: 1001, output: 80 } }), context)!
      .usage.externalId,
  ).not.toBe(first);
});

test("retired google-antigravity requests are skipped with counts while OpenCode Go requests reach the Go account", async () => {
  const dirs = workspace();
  writeSession(
    dirs,
    "-work/one.jsonl",
    lines(
      title(),
      session,
      thinking("high"),
      { type: "message", id: "u", message: { role: "user" } },
      assistant({
        id: "a1",
        provider: "google-antigravity",
        model: "gemini-4-argon",
      }),
      glm("g1", { completedAt: Date.parse("2026-10-30T10:02:00Z") }),
      { type: "message", id: "tr", message: { role: "toolResult" } },
      { type: "compaction", id: "c", summary: "private summary" },
    ),
  );
  const state = openState();
  const report = await read(state, dirs);
  expect(report).toMatchObject({
    read: 2,
    recorded: 1,
    invalid: 0,
    skipped: { "google-antigravity": 1 },
  });
  expect(usages(state)).toHaveLength(1);
  expect(usages(state)[0]).toMatchObject({
    accountExternalId: "opencode-go",
    model: "glm-5.3-flash",
    metadata: { origin: "omp_local", reasoning_effort: "high" },
  });
  const known = accounts(state);
  expect(known.get("opencode-go")).toMatchObject({ plan: "go" });
  expect([...known.keys()].some((id) => id.startsWith("agy-"))).toBe(false);
  expect(JSON.stringify(usages(state))).not.toContain("private");
  expect(state.sourcePendingCounts().omp).toBe(1);
});

test("a later read only takes appended requests, and a half-written line waits", async () => {
  const dirs = workspace();
  const path = writeSession(
    dirs,
    "-work/one.jsonl",
    lines(title(), session, thinking("medium"), glm("g1")),
  );
  const state = openState();
  expect((await read(state, dirs)).recorded).toBe(1);

  const next = JSON.stringify(
    glm("g2", { completedAt: Date.parse("2026-10-30T11:00:00Z") }),
  );
  appendFileSync(path, next.slice(0, 40));
  expect((await read(state, dirs)).recorded).toBe(0);
  appendFileSync(path, next.slice(40) + "\n");
  const report = await read(state, dirs);
  expect(report.recorded).toBe(1);
  expect(report.read).toBe(1);
  // 续读时仍沿用文件开头设置的思考档位。
  expect(usages(state).at(-1)?.metadata.reasoning_effort).toBe("medium");
  expect(usages(state)).toHaveLength(2);
});

test("rewriting the title line in place does not count the session twice", async () => {
  const dirs = workspace();
  const events = [session, thinking("low"), glm("g1"), glm("g2")];
  // 标题行定长补空格，omp 改标题时原地改写第 0 行，文件长度不变。
  const path = writeSession(dirs, "-work/one.jsonl", lines(title(), ...events));
  const state = openState();
  expect((await read(state, dirs)).recorded).toBe(2);
  const bytes = readFileSync(path);
  const head = Buffer.from(JSON.stringify(title("New title")) + "\n");
  const original = JSON.stringify(title()).length + 1;
  expect(head.length).toBe(original);
  writeFileSync(path, Buffer.concat([head, bytes.subarray(original)]));
  utimesSync(path, new Date(), new Date(Date.now() + 5000));
  const report = await read(state, dirs);
  expect(report.recorded).toBe(0);
  expect(usages(state)).toHaveLength(2);
});

test("a moved session file and a branch copy of earlier messages are not billed again", async () => {
  const dirs = workspace();
  const shared = [thinking("high"), ultra("a1"), glm("g1")];
  const original = writeSession(
    dirs,
    "-work/one.jsonl",
    lines(title(), session, ...shared),
  );
  const state = openState();
  expect((await read(state, dirs)).recorded).toBe(2);

  // 工作目录迁移：同一个文件整体移到另一个编码目录。
  renameSync(original, join(dirs.sessionsDir, "-other/one.jsonl"));
  expect((await read(state, dirs)).recorded).toBe(0);

  // 分支会话：新会话 ID，复制旧消息后追加一条新请求。
  writeSession(
    dirs,
    "-work/branch.jsonl",
    lines(
      title(),
      { ...session, id: "s2" },
      ...shared,
      glm("g2", { completedAt: Date.parse("2026-10-30T12:00:00Z") }),
    ),
  );
  const report = await read(state, dirs);
  expect(report.read).toBe(3);
  expect(report.recorded).toBe(1);
  expect(usages(state)).toHaveLength(3);
});

test("requests before the fixed start and unrouted channels are dropped with counts, not billed", async () => {
  const dirs = workspace();
  writeSession(
    dirs,
    "-work/one.jsonl",
    lines(
      title(),
      glm("old", { completedAt: Date.parse("2026-09-01T00:00:00Z") }),
      assistant({ id: "x1", provider: "openrouter", model: "some-model" }),
      glm("g1"),
    ),
  );
  const state = openState();
  const report = await read(state, dirs);
  expect(report).toMatchObject({
    read: 3,
    recorded: 1,
    beforeStart: 1,
    skipped: { openrouter: 1 },
  });
});

test("a configured omp channel rule still routes a channel that has no built-in attribution", async () => {
  const dirs = workspace();
  writeSession(
    dirs,
    "-work/one.jsonl",
    lines(
      title(),
      assistant({
        id: "a1",
        provider: "google-antigravity",
        model: "gemini-4-argon",
      }),
    ),
  );
  const state = openState();
  const report = await readOmp(state, {
    ...dirs,
    start: SOURCE_START,
    channelAccounts: [
      {
        source: "omp",
        channel: "google-antigravity",
        id: "custom-agy",
        name: "Custom",
        platform: "google",
        kind: "subscription",
        plan: null,
      },
    ],
  });
  expect(report).toMatchObject({ recorded: 1, skipped: {} });
  expect(usages(state)[0]?.accountExternalId).toBe("custom-agy");
});

/** 仿 omp 的 agent.db：data 列放令牌与邮箱，采集器只取邮箱生成标签，令牌不得出现在上传内容里。 */
function writeGoogleUltraCredentials(
  path: string,
  entries: { id: number; identityKey: string | null; data: string }[],
) {
  const db = new Database(path);
  db.run(
    "CREATE TABLE IF NOT EXISTS auth_credentials (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT, identity_key TEXT)",
  );
  for (const item of entries) {
    db.run(
      "INSERT INTO auth_credentials VALUES (?, 'google-ai-ultra', 'oauth', ?, NULL, ?)",
      [item.id, item.data, item.identityKey],
    );
  }
  db.run(
    "INSERT INTO auth_credentials VALUES (99, 'anthropic', 'oauth', 'secret-token', NULL, 'email:carol@example.com')",
  );
  db.close();
}

/** 取不到邮箱时的账号标签契约：identity_key 的 SHA-256 前 8 位。 */
const ultraLabel = (identityKey: string) =>
  createHash("sha256").update(identityKey).digest("hex").slice(0, 8);

const aliceKey = "account:100000000000000000001";
const bobKey = "account:100000000000000000002";

function modelUsage(options: {
  id: string;
  provider: string;
  model: string;
  purpose?: string;
  timestamp?: string;
  duration?: number;
  ttft?: number;
  credentialId?: number;
  usage?: Record<string, unknown>;
}) {
  return {
    type: "model_usage",
    id: options.id,
    timestamp: options.timestamp ?? "2026-12-10T04:53:24.906Z",
    purpose: options.purpose ?? "composer-prediction",
    provider: options.provider,
    model: options.model,
    ...(options.duration === undefined ? {} : { duration: options.duration }),
    ...(options.ttft === undefined ? {} : { ttft: options.ttft }),
    ...(options.credentialId === undefined
      ? {}
      : { credentialId: options.credentialId }),
    usage: options.usage ?? {
      input: 20_000,
      output: 43,
      cacheRead: 0,
      cacheWrite: 0,
      reasoningTokens: 38,
      cost: { total: 0.06 },
    },
  };
}

test("google-ai-ultra labels use the email local part like Antigravity and fall back to a short identity digest", () => {
  const dirs = workspace();
  writeGoogleUltraCredentials(dirs.credentialsDb, [
    {
      id: 4,
      identityKey: aliceKey,
      data: JSON.stringify({
        access: "secret-access-token",
        refresh: "secret-refresh-token",
        email: "alice@example.com",
      }),
    },
    { id: 5, identityKey: bobKey, data: "enc:v1:sealed-ciphertext" },
    { id: 6, identityKey: null, data: "{}" },
    // 不像邮箱的值不当作邮箱，避免把原始账号编号当标签。
    {
      id: 7,
      identityKey: "account:100000000000000000003",
      data: JSON.stringify({ email: "100000000000000000003" }),
    },
  ]);
  const labels = readOmpGoogleUltraLabels(dirs.credentialsDb);
  expect([...labels.entries()]).toEqual([
    [4, "alice"],
    [5, ultraLabel(bobKey)],
    [7, ultraLabel("account:100000000000000000003")],
  ]);
  expect([...labels.values()].join(" ")).not.toMatch(/\d{15,}|secret/);
  // 缺失的账号库返回空表，不抛错。
  expect(readOmpGoogleUltraLabels(join(dirs.root, "missing.db")).size).toBe(0);
});

test("google-ai-ultra attributes each login to an independent account separate from agy and captures model_usage side requests", async () => {
  const dirs = workspace();
  writeGoogleUltraCredentials(dirs.credentialsDb, [
    {
      id: 4,
      identityKey: aliceKey,
      data: JSON.stringify({
        access: "secret-access-token",
        email: "alice@example.com",
      }),
    },
    { id: 5, identityKey: bobKey, data: "enc:v1:sealed-ciphertext" },
  ]);
  const alice = "alice";
  const bob = ultraLabel(bobKey);

  const sessionPath = writeSession(
    dirs,
    "-work/ultra.jsonl",
    lines(
      title(),
      session,
      thinking("high"),
      assistant({
        id: "u1",
        provider: "google-ai-ultra",
        model: "gemini-4-neon",
        credentialId: 4,
        completedAt: Date.parse("2026-12-10T04:53:20.761Z"),
        usage: {
          input: 20_431,
          output: 57,
          cacheRead: 0,
          cacheWrite: 0,
          reasoningTokens: 44,
        },
      }),
    ),
  );

  const state = openState();
  const first = await read(state, dirs);
  expect(first).toMatchObject({ read: 1, recorded: 1 });

  // 增量追加：紧随其后的 model_usage 副请求不含 credentialId，应通过持久化的上下文归入账号 4，且不继承主对话思考档位；
  // 紧接着切到账号 5 的助手回复与副请求归入账号 5 的独立账户。
  appendFileSync(
    sessionPath,
    lines(
      modelUsage({
        id: "s1",
        provider: "google-ai-ultra",
        model: "gemini-4-neon",
        purpose: "composer-prediction",
        timestamp: "2026-12-10T04:53:24.906Z",
        duration: 4105,
        ttft: 4033,
      }),
      assistant({
        id: "u2",
        provider: "google-ai-ultra",
        model: "gemini-4-carbon",
        credentialId: 5,
        completedAt: Date.parse("2026-12-10T04:54:00.000Z"),
      }),
      modelUsage({
        id: "s2",
        provider: "google-ai-ultra",
        model: "gemini-4-neon",
        purpose: "title-fork",
        timestamp: "2026-12-10T04:54:05.000Z",
      }),
    ),
  );

  const second = await read(state, dirs);
  expect(second).toMatchObject({ read: 3, recorded: 3 });

  const recorded = usages(state);
  expect(recorded).toHaveLength(4);
  expect(
    recorded.map((u) => [
      u.accountExternalId,
      u.model,
      u.metadata.reasoning_effort,
    ]),
  ).toEqual([
    [`omp-google-ultra-${alice}`, "gemini-4-neon", "high"],
    [`omp-google-ultra-${alice}`, "gemini-4-neon", null],
    [`omp-google-ultra-${bob}`, "gemini-4-carbon", "high"],
    [`omp-google-ultra-${bob}`, "gemini-4-neon", null],
  ]);
  expect(recorded[1]!.metadata.duration_ms).toBe(4105);
  expect(recorded[1]!.metadata.first_token_ms).toBe(4033);

  const accts = accounts(state);
  expect(accts.get(`omp-google-ultra-${alice}`)).toEqual(
    ompGoogleUltraAccount(alice),
  );
  expect(accts.get(`omp-google-ultra-${bob}`)).toEqual(
    ompGoogleUltraAccount(bob),
  );
  // 绝不并入或创建 agy-* 账户。
  expect([...accts.keys()].some((id) => id.startsWith("agy-"))).toBe(false);
  // 上传内容不含令牌、邮箱或原始账号编号。
  const outbox = JSON.stringify([...recorded, ...accts.values()]);
  for (const secret of ["secret", "@example.com", "100000000000000000001"])
    expect(outbox).not.toContain(secret);
});

test("google-ai-ultra side requests before any login go to the generic account when several logins exist, and channelAccounts overrides win", async () => {
  const dirs = workspace();
  writeGoogleUltraCredentials(dirs.credentialsDb, [
    { id: 10, identityKey: aliceKey, data: "enc:v1:sealed-ciphertext" },
    { id: 11, identityKey: bobKey, data: "enc:v1:sealed-ciphertext-2" },
  ]);

  writeSession(
    dirs,
    "-work/multi.jsonl",
    lines(
      title(),
      session,
      // 尚未出现助手消息前的 model_usage：多账号下归入通用 omp-google-ultra，不误归任意单一账号。
      modelUsage({
        id: "pre1",
        provider: "google-ai-ultra",
        model: "gemini-4-neon",
        timestamp: "2026-12-10T05:00:00.000Z",
      }),
      assistant({
        id: "a10",
        provider: "google-ai-ultra",
        model: "gemini-4-hydrogen",
        credentialId: 10,
        completedAt: Date.parse("2026-12-10T05:01:00.000Z"),
      }),
      assistant({
        id: "a11",
        provider: "google-ai-ultra",
        model: "gemini-4-neon",
        credentialId: 11,
        completedAt: Date.parse("2026-12-10T05:02:00.000Z"),
      }),
    ),
  );

  const state = openState();
  await read(state, dirs);
  expect(usages(state).map((u) => u.accountExternalId)).toEqual([
    "omp-google-ultra",
    `omp-google-ultra-${ultraLabel(aliceKey)}`,
    `omp-google-ultra-${ultraLabel(bobKey)}`,
  ]);

  // 自定义 channelAccounts 规则优先级高于内置 google-ai-ultra 归属。
  const customState = openState();
  await readOmp(customState, {
    ...dirs,
    start: SOURCE_START,
    channelAccounts: [
      ...DEFAULT_CHANNEL_ACCOUNTS,
      {
        source: "omp",
        channel: "google-ai-ultra",
        id: "custom-ultra",
        name: "My Ultra",
        platform: "google",
        kind: "subscription",
        plan: "ultra-20x",
      },
    ],
  });
  expect(usages(customState).map((u) => u.accountExternalId)).toEqual([
    "custom-ultra",
    "custom-ultra",
    "custom-ultra",
  ]);
});

test("sole google-ai-ultra account catches leading model_usage and rule-change backfill stays idempotent", async () => {
  const dirs = workspace();
  writeGoogleUltraCredentials(dirs.credentialsDb, [
    { id: 4, identityKey: aliceKey, data: "enc:v1:sealed-ciphertext" },
  ]);
  writeSession(
    dirs,
    "-work/sole.jsonl",
    lines(
      title(),
      session,
      modelUsage({
        id: "lead1",
        provider: "google-ai-ultra",
        model: "gemini-4-neon",
        timestamp: "2026-12-10T06:00:00.000Z",
      }),
    ),
  );

  const state = openState();
  expect(await read(state, dirs)).toMatchObject({ read: 1, recorded: 1 });
  expect(usages(state)[0]!.accountExternalId).toBe(
    `omp-google-ultra-${ultraLabel(aliceKey)}`,
  );
  expect(state.getMeta(OMP_RULES_PENDING_META)).toBeNull();
  expect(state.getMeta(OMP_RULES_DIGEST_META)).toBeTruthy();

  // 规则变化触发重扫不会重复入账已记录的请求。
  const rerun = await readOmp(state, {
    ...dirs,
    start: SOURCE_START,
    channelAccounts: [
      ...DEFAULT_CHANNEL_ACCOUNTS,
      {
        source: "omp",
        channel: "zai",
        id: "custom-zai",
        name: "Custom",
        platform: "zai",
        kind: "subscription",
        plan: null,
      },
    ],
  });
  expect(rerun).toMatchObject({ filesRead: 1, read: 1, recorded: 0 });
  expect(usages(state)).toHaveLength(1);
});

test("ompLoginAccounts returns sorted deduplicated google-ai-ultra accounts and respects channel override", () => {
  const dirs = workspace();
  expect(
    ompLoginAccounts({
      credentialsDb: dirs.credentialsDb,
      channelAccounts: DEFAULT_CHANNEL_ACCOUNTS,
    }),
  ).toEqual([]);

  writeGoogleUltraCredentials(dirs.credentialsDb, [
    {
      id: 1,
      identityKey: bobKey,
      data: JSON.stringify({ email: "Bob@example.com" }),
    },
    {
      id: 2,
      identityKey: aliceKey,
      data: JSON.stringify({ email: "Alice@example.com" }),
    },
    {
      id: 3,
      identityKey: "account:dup",
      data: JSON.stringify({ email: "alice@example.com" }),
    },
  ]);

  expect(
    ompLoginAccounts({
      credentialsDb: dirs.credentialsDb,
      channelAccounts: DEFAULT_CHANNEL_ACCOUNTS,
    }),
  ).toEqual([
    { channel: "google-ai-ultra", id: "omp-google-ultra-alice" },
    { channel: "google-ai-ultra", id: "omp-google-ultra-bob" },
  ]);

  expect(
    ompLoginAccounts({
      credentialsDb: dirs.credentialsDb,
      channelAccounts: [
        {
          source: "omp",
          channel: "google-ai-ultra",
          id: "custom-ultra",
          name: "Custom Ultra",
          platform: "google",
          kind: "subscription",
          plan: "ultra-20x",
        },
      ],
    }),
  ).toEqual([{ channel: "google-ai-ultra", id: "custom-ultra" }]);
});
