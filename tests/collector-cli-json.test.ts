import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKey, keyDigest, saveConfig } from "../src/collector/config";
import { acquireLock } from "../src/collector/lock";
import {
  main as collectorMain,
  patchLocalQuotaSummaryDisplay,
} from "../src/collector/main";
import { QUOTA_SUMMARY_FILE } from "../src/collector/quota-summary";
import { readSyncStatus, SYNC_STATUS_FILE } from "../src/collector/sync-status";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "meterleaf-cli-json-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runCli(
  env: Record<string, string>,
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const savedEnv = { ...process.env };
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  Object.assign(process.env, env);
  console.log = (...args: unknown[]) =>
    stdoutLines.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) =>
    stderrLines.push(args.map(String).join(" "));
  try {
    const code = await collectorMain(argv);
    return {
      code,
      stdout: stdoutLines.join("\n"),
      stderr: stderrLines.join("\n"),
    };
  } finally {
    console.log = origLog;
    console.error = origErr;
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  }
}

test("status --json and config get/set strip plaintext key, enforce optimistic version, and preserve unmanaged rules/tasks", async () => {
  const home = makeTempHome();
  const dataDir = join(home, "data");
  const configFile = join(dataDir, "config.json");
  const key = generateKey();
  const taskScript = join(home, "hello.sh");
  writeFileSync(taskScript, "#!/bin/sh\necho ok-task\n");
  chmodSync(taskScript, 0o755);

  saveConfig(
    dataDir,
    configFile,
    {
      server: "https://meterleaf.example.test",
      sourceId: "claude-code-test",
      key,
      createdAt: "2026-11-30T00:00:00.000Z",
      modelAccounts: [
        {
          match: "deepseek-*",
          id: "opencode-go",
          name: "OpenCode Go",
          platform: "opencode-go",
          kind: "subscription",
          plan: "go",
        },
      ],
      tasks: [
        {
          name: "hello",
          command: [taskScript],
          everyMinutes: 10,
          timeoutSeconds: 30,
        },
      ],
    },
    true,
  );

  const env = {
    HOME: home,
    METERLEAF_COLLECTOR_HOME: dataDir,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };

  const statusRes = await runCli(env, ["status", "--json"]);
  expect(statusRes.code).toBe(0);
  expect(statusRes.stdout).not.toContain(key);
  const statusJson = JSON.parse(statusRes.stdout);
  expect(statusJson.configValid).toBe(true);
  expect(statusJson.config.keyDigest).toBe(keyDigest(key));
  expect(statusJson.config.key).toBeUndefined();
  expect(statusJson.config.modelAccounts).toHaveLength(1);
  expect(statusJson.tasks).toHaveLength(1);
  expect(
    statusJson.effectiveChannelAccounts.every(
      (r: { builtIn: boolean }) => r.builtIn,
    ),
  ).toBe(true);

  const getRes = await runCli(env, ["config", "get", "--json"]);
  expect(getRes.code).toBe(0);
  expect(getRes.stdout).not.toContain(key);
  const getJson = JSON.parse(getRes.stdout);
  expect(getJson.ok).toBe(true);
  const version = getJson.version as string;

  // Stale expected version is rejected with conflict: true.
  const conflictRes = await runCli(env, [
    "config",
    "set",
    "--json",
    "--expected-version",
    "stale-hash",
    "--patch",
    JSON.stringify({ otelRelay: { port: 4325 } }),
  ]);
  expect(conflictRes.code).toBe(1);
  expect(JSON.parse(conflictRes.stdout).conflict).toBe(true);

  // Matching expected version succeeds, preserves key + modelAccounts + tasks, and flags otelPortChanged.
  const setRes = await runCli(env, [
    "config",
    "set",
    "--json",
    "--expected-version",
    version,
    "--patch",
    JSON.stringify({
      server: "https://updated.example.test/",
      otelRelay: { port: 4325 },
      commandcode: { enabled: false },
    }),
  ]);
  expect(setRes.code).toBe(0);
  expect(setRes.stdout).not.toContain(key);
  const setJson = JSON.parse(setRes.stdout);
  expect(setJson.ok).toBe(true);
  expect(setJson.otelPortChanged).toBe(true);
  expect(setJson.config.server).toBe("https://updated.example.test");
  expect(setJson.config.otelRelay.port).toBe(4325);
  expect(setJson.config.commandcode.enabled).toBe(false);
  expect(setJson.config.modelAccounts).toHaveLength(1);
  expect(setJson.config.tasks).toHaveLength(1);

  // Underlying file still holds the original plaintext key intact.
  const savedOnDisk = JSON.parse(readFileSync(configFile, "utf8"));
  expect(savedOnDisk.key).toBe(key);

  // tasks run --json runs the task and returns structured output.
  const taskRunRes = await runCli(env, ["tasks", "run", "hello", "--json"]);
  expect(taskRunRes.code).toBe(0);
  const taskJson = JSON.parse(taskRunRes.stdout);
  expect(taskJson.ok).toBe(true);
  expect(taskJson.output).toContain("ok-task");
});

test("sync --json writes sync-status.json on invalid config and reports busy when locked", async () => {
  const home = makeTempHome();
  const dataDir = join(home, "data");
  const configFile = join(dataDir, "config.json");
  const env = {
    HOME: home,
    METERLEAF_COLLECTOR_HOME: dataDir,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };

  // Write an invalid config (conflicting account profiles / bad URL).
  saveConfig(
    dataDir,
    configFile,
    {
      server: "https://meterleaf.example.test",
      sourceId: "claude-code-test",
      key: generateKey(),
      createdAt: "2026-11-30T00:00:00.000Z",
    },
    true,
  );
  writeFileSync(
    configFile,
    JSON.stringify({ server: "not-a-url", sourceId: "x", key: "bad" }),
  );

  const invalidSync = await runCli(env, ["sync", "--json"]);
  expect(invalidSync.code).toBe(2);
  const invalidJson = JSON.parse(invalidSync.stdout);
  expect(invalidJson.outcome).toBe("failed");
  expect(invalidJson.status.outcome).toBe("config-invalid");
  expect(invalidJson.status.configError).toBeTruthy();

  const onDisk = readSyncStatus(join(dataDir, SYNC_STATUS_FILE));
  expect(onDisk?.outcome).toBe("config-invalid");
  expect(onDisk?.configError).toBeTruthy();

  const invalidStatus = await runCli(env, ["status", "--json"]);
  expect(invalidStatus.code).toBe(0);
  const statusParsed = JSON.parse(invalidStatus.stdout);
  expect(statusParsed.configValid).toBe(false);
  expect(statusParsed.configIssues.length).toBeGreaterThan(0);

  // Restore valid config and acquire lock to verify busy outcome.
  saveConfig(
    dataDir,
    configFile,
    {
      server: "http://127.0.0.1:1",
      sourceId: "claude-code-test",
      key: generateKey(),
      createdAt: "2026-11-30T00:00:00.000Z",
    },
    true,
  );
  const release = acquireLock(join(dataDir, "sync.lock"));
  expect(release).not.toBeNull();
  try {
    const busyRes = await runCli(env, ["sync", "--json"]);
    expect(busyRes.code).toBe(0);
    expect(JSON.parse(busyRes.stdout).outcome).toBe("busy");
  } finally {
    release?.();
  }
});

test("malformed config.json with unquoted key never leaks plaintext key in status, validate, or sync-status.json", async () => {
  const home = makeTempHome();
  const dataDir = join(home, "data");
  const configFile = join(dataDir, "config.json");
  const secretKey = "mlk_super_secret_must_never_leak_9876543210";
  saveConfig(
    dataDir,
    configFile,
    {
      server: "https://meterleaf.example.test",
      sourceId: "claude-code-test",
      key: secretKey,
      createdAt: "2026-11-30T00:00:00.000Z",
    },
    true,
  );
  // Hand-edited broken JSON with unquoted key token
  writeFileSync(
    configFile,
    `{"server":"https://meterleaf.example.test","sourceId":"claude-code-test","key":${secretKey}}`,
  );

  const env = {
    HOME: home,
    METERLEAF_COLLECTOR_HOME: dataDir,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };

  const validateRes = await runCli(env, ["config", "validate", "--json"]);
  expect(validateRes.code).toBe(1);
  expect(validateRes.stdout).not.toContain(secretKey);
  expect(JSON.parse(validateRes.stdout).ok).toBe(false);

  const statusRes = await runCli(env, ["status", "--json"]);
  expect(statusRes.code).toBe(0);
  expect(statusRes.stdout).not.toContain(secretKey);

  const syncRes = await runCli(env, ["sync", "--json"]);
  expect(syncRes.code).toBe(2);
  expect(syncRes.stdout).not.toContain(secretKey);
  const statusOnDisk = readFileSync(join(dataDir, SYNC_STATUS_FILE), "utf8");
  expect(statusOnDisk).not.toContain(secretKey);
});

test("sync --json keeps stdout pure JSON even when a due extra task prints output", async () => {
  const home = makeTempHome();
  const dataDir = join(home, "data");
  const configFile = join(dataDir, "config.json");
  const noisyTask = join(home, "noisy-task.sh");
  writeFileSync(noisyTask, "#!/bin/sh\necho noisy-task-stdout-line\n");
  chmodSync(noisyTask, 0o755);

  saveConfig(
    dataDir,
    configFile,
    {
      server: "http://127.0.0.1:1",
      sourceId: "claude-code-test",
      key: generateKey(),
      createdAt: "2026-11-30T00:00:00.000Z",
      codex: { enabled: false },
      opencode: { enabled: false },
      agy: { enabled: false },
      omp: { enabled: false },
      commandcode: { enabled: false },
      tasks: [
        {
          name: "noisy",
          command: [noisyTask],
          everyMinutes: 1,
          timeoutSeconds: 10,
        },
      ],
    },
    true,
  );

  const env = {
    HOME: home,
    METERLEAF_COLLECTOR_HOME: dataDir,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };

  const res = await runCli(env, ["sync", "--json"]);
  // Outbox is empty so sync succeeds while the due task runs in finally; stdout MUST still be a single valid JSON object.
  const parsed = JSON.parse(res.stdout);
  expect(parsed.outcome).toBe("ran");
  expect(res.stdout).not.toContain("noisy-task-stdout-line");
  expect(res.stderr).toContain("noisy-task-stdout-line");
});

test("config set --json re-reads and checks expected-version after receiving stdin so concurrent edits are never lost", async () => {
  const home = makeTempHome();
  const dataDir = join(home, "data");
  const configFile = join(dataDir, "config.json");
  const key = generateKey();

  saveConfig(
    dataDir,
    configFile,
    {
      server: "https://initial.example.test",
      sourceId: "claude-code-test",
      key,
      createdAt: "2026-11-30T00:00:00.000Z",
    },
    true,
  );

  const env = {
    HOME: home,
    METERLEAF_COLLECTOR_HOME: dataDir,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };

  const getRes = await runCli(env, ["config", "get", "--json"]);
  const initialVersion = JSON.parse(getRes.stdout).version as string;

  // Spawn `config set` waiting on stdin, mutate config.json externally before closing stdin.
  const proc = Bun.spawn(
    [
      process.execPath,
      "src/collector/main.ts",
      "config",
      "set",
      "--json",
      "--expected-version",
      initialVersion,
    ],
    {
      env: { ...process.env, ...env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  await Bun.sleep(150);
  saveConfig(
    dataDir,
    configFile,
    {
      server: "https://external-edit.example.test",
      sourceId: "claude-code-test",
      key,
      createdAt: "2026-11-30T00:00:00.000Z",
    },
    true,
  );

  proc.stdin.write(JSON.stringify({ otelRelay: { port: 4328 } }));
  proc.stdin.end();
  const code = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  expect(code).toBe(1);
  expect(JSON.parse(stdout).conflict).toBe(true);
  // External edit MUST remain intact on disk.
  expect(JSON.parse(readFileSync(configFile, "utf8")).server).toBe(
    "https://external-edit.example.test",
  );
});

test("patchLocalQuotaSummaryDisplay respects sync.lock so concurrent sync quota updates are never clobbered", async () => {
  const home = makeTempHome();
  const dataDir = join(home, "data");
  const lockFile = join(dataDir, "sync.lock");
  const summaryPath = join(dataDir, QUOTA_SUMMARY_FILE);
  saveConfig(
    dataDir,
    join(dataDir, "config.json"),
    {
      server: "https://meterleaf.example.test",
      sourceId: "claude-code-test",
      key: generateKey(),
      createdAt: "2026-11-30T00:00:00.000Z",
    },
    true,
  );
  const makeSummary = (percent: number) => ({
    schemaVersion: 1,
    fetchedAt: "2026-11-30T10:00:00.000Z",
    logins: { claude: [], agy: [], codex: [] },
    summary: {
      schemaVersion: 1,
      asOf: "2026-11-30T10:00:00.000Z",
      order: ["mac:a", "mac:b"],
      grouping: false,
      accounts: [
        { id: "mac:a", windows: { fiveHour: { percent } } },
        { id: "mac:b", windows: { fiveHour: { percent: 5 } } },
      ],
    },
  });
  writeFileSync(summaryPath, JSON.stringify(makeSummary(10)));

  // Simulate background sync holding sync.lock while updating quota percent from 10 -> 80.
  const release = acquireLock(lockFile);
  expect(release).not.toBeNull();
  const patchPromise = patchLocalQuotaSummaryDisplay(
    { dataDir, lockFile },
    { order: ["mac:b", "mac:a"], grouping: true },
    { maxAttempts: 20, retryDelayMs: 25 },
  );
  await Bun.sleep(60);
  writeFileSync(summaryPath, JSON.stringify(makeSummary(80)));
  release?.();

  const updated = await patchPromise;
  expect(updated).toBe(true);
  const finalSummary = JSON.parse(readFileSync(summaryPath, "utf8"));
  // Order & grouping applied AND concurrent sync's fresh 80% quota preserved!
  expect(finalSummary.summary.order).toEqual(["mac:b", "mac:a"]);
  expect(finalSummary.summary.grouping).toBe(true);
  expect(
    finalSummary.summary.accounts.map((a: { id: string }) => a.id),
  ).toEqual(["mac:b", "mac:a"]);
  expect(
    finalSummary.summary.accounts.find((a: { id: string }) => a.id === "mac:a")
      .windows.fiveHour.percent,
  ).toBe(80);
});
