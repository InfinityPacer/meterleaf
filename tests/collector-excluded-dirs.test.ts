import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agyInstanceAccounts,
  maybeRefreshAgyQuota,
  readAgy,
} from "../src/collector/agy";
import { collect, discoverClaudeProfiles } from "../src/collector/collect";
import {
  applyConfigPatch,
  configSchema,
  type CollectorConfig,
} from "../src/collector/config";
import { isPathExcluded } from "../src/collector/excluded-dirs";
import {
  agyReaderConfig,
  codexReaderConfig,
  formatAgyRefreshLines,
  ompReaderConfig,
  opencodeReaderConfig,
} from "../src/collector/main";
import { CollectorState } from "../src/collector/state";
import { runTask } from "../src/collector/tasks";
import type { CollectorPaths } from "../src/collector/paths";
import type { IngestAccount } from "../src/shared/ingest";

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

function baseConfig(overrides: Partial<CollectorConfig> = {}): CollectorConfig {
  return configSchema.parse({
    server: "https://meterleaf.example.com",
    sourceId: "mac-test",
    key: "mlk_test_key_1234567890",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  });
}

describe("collector excludedDirs", () => {
  test("matches exact directory and child paths without matching sibling prefix names", () => {
    const root = makeTempDir("ml-excl-match-");
    const dove = join(root, "antigravity-cli-dove");
    const doveChild = join(dove, "conversations");
    const dove2 = join(root, "antigravity-cli-dove2");
    mkdirSync(doveChild, { recursive: true });
    mkdirSync(dove2, { recursive: true });

    expect(isPathExcluded(dove, [dove])).toBe(true);
    expect(isPathExcluded(doveChild, [dove])).toBe(true);
    expect(isPathExcluded(dove2, [dove])).toBe(false);
    expect(isPathExcluded(root, [dove])).toBe(false);
  });

  test("preserves excludedDirs across configSchema and applyConfigPatch", () => {
    const cfg = baseConfig({
      excludedDirs: ["/tmp/excluded-a", "/tmp/excluded-b"],
    });
    const patched = applyConfigPatch(cfg, {
      codex: { enabled: false },
    });
    expect(patched.ok).toBe(true);
    if (patched.ok) {
      expect(patched.config.excludedDirs).toEqual([
        "/tmp/excluded-a",
        "/tmp/excluded-b",
      ]);
    }
  });

  test("excludes codex, opencode, and omp reader configs when their paths match excludedDirs", () => {
    const root = makeTempDir("ml-excl-readers-");
    const codexHome = join(root, ".codex");
    const opencodeDir = join(root, "opencode");
    const opencodeDb = join(opencodeDir, "opencode.db");
    const ompRoot = join(root, ".omp");
    const ompSessions = join(ompRoot, "agent", "sessions");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(opencodeDir, { recursive: true });
    mkdirSync(ompSessions, { recursive: true });

    const cfg = baseConfig({
      codex: { enabled: true, home: codexHome },
      opencode: { enabled: true, database: opencodeDb },
      omp: { enabled: true, sessionsDir: ompSessions },
      excludedDirs: [codexHome, opencodeDir, ompRoot],
    });

    expect(codexReaderConfig(cfg)).toBeNull();
    expect(opencodeReaderConfig(cfg)).toBeNull();
    expect(ompReaderConfig(cfg)).toBeNull();

    const activeCfg = baseConfig({
      codex: { enabled: true, home: codexHome },
      opencode: { enabled: true, database: opencodeDb },
      omp: { enabled: true, sessionsDir: ompSessions },
      excludedDirs: [join(root, "unrelated")],
    });
    expect(codexReaderConfig(activeCfg)?.home).toBe(codexHome);
    expect(opencodeReaderConfig(activeCfg)?.database).toBe(opencodeDb);
    expect(ompReaderConfig(activeCfg)?.sessionsDir).toBe(ompSessions);
  });

  test("excludes Claude default home, claudeProfiles entries, and claude.profilesDir subdirectories", () => {
    const root = makeTempDir("ml-excl-claude-");
    const state = new CollectorState(join(root, "state.sqlite"));
    try {
      const defaultClaude = join(root, ".claude");
      const defaultProjects = join(defaultClaude, "projects");
      const defaultClaudeJson = join(root, ".claude.json");
      const extraA = join(root, "profiles", "a");
      const extraB = join(root, "profiles", "b");
      mkdirSync(defaultProjects, { recursive: true });
      mkdirSync(extraA, { recursive: true });
      mkdirSync(extraB, { recursive: true });
      writeFileSync(
        defaultClaudeJson,
        JSON.stringify({
          oauthAccount: { accountUuid: "uuid-default" },
        }),
      );
      writeFileSync(
        join(extraA, ".claude.json"),
        JSON.stringify({
          oauthAccount: { accountUuid: "uuid-a" },
        }),
      );
      writeFileSync(
        join(extraB, ".claude.json"),
        JSON.stringify({
          oauthAccount: { accountUuid: "uuid-b" },
        }),
      );

      // 1. 排除默认 ~/.claude 与额外账户 a，仅保留 b
      const report = collect(state, {
        projectsDir: defaultProjects,
        claudeJson: defaultClaudeJson,
        claudeProfiles: [{ configDir: extraA }, { configDir: extraB }],
        excludedDirs: [defaultClaude, extraA],
      });
      expect(report.claudeJsonRead).toBe(false);
      expect(report.accountUuid).toBeNull();
      expect(report.profiles.map((p) => p.configDir)).toEqual([extraB]);

      // 2. profilesDir 模式下同样跳过命中 excludedDirs 的子目录
      const discovered = discoverClaudeProfiles(join(root, "profiles"), null, [
        extraA,
      ]);
      expect(discovered.map((p) => p.configDir)).toEqual([extraB]);
    } finally {
      state.close();
    }
  });

  test("excludes Antigravity extra or default instances from discovery, quota upload, refresh, and status lines", async () => {
    const root = makeTempDir("ml-excl-agy-");
    const geminiDir = join(root, ".gemini");
    const defaultApp = join(geminiDir, "antigravity-cli");
    const doveApp = join(geminiDir, "antigravity-cli-dove");
    const ternApp = join(geminiDir, "antigravity-cli-tern");
    const statuslineDir = join(root, "agy-statusline");
    for (const dir of [defaultApp, doveApp, ternApp]) {
      mkdirSync(join(dir, "conversations"), { recursive: true });
    }
    mkdirSync(statuslineDir, { recursive: true });
    writeFileSync(
      join(doveApp, "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: "dove@example.com" }),
    );
    writeFileSync(
      join(ternApp, "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: "tern@example.com" }),
    );
    writeFileSync(join(statuslineDir, "current-account"), "ara\n");
    const futureSec = Math.floor(Date.now() / 1000) + 86_400;
    writeFileSync(
      join(statuslineDir, "quota-ara.tsv"),
      `gemini_weekly\t10\t${futureSec}\n`,
    );
    writeFileSync(
      join(statuslineDir, "quota-dove.tsv"),
      `gemini_weekly\t20\t${futureSec}\n`,
    );
    writeFileSync(
      join(statuslineDir, "quota-tern.tsv"),
      `gemini_weekly\t30\t${futureSec}\n`,
    );

    const cfg = baseConfig({
      agy: {
        enabled: true,
        quotaRefresh: true,
        conversationsDir: join(defaultApp, "conversations"),
        statuslineDir,
      },
      excludedDirs: [doveApp],
    });
    const agySources = agyReaderConfig(cfg)!;
    const discovered = agyInstanceAccounts(agySources);
    expect(discovered.map((item) => item.profile)).toEqual([null, "tern"]);

    const state = new CollectorState(join(root, "state.sqlite"));
    try {
      // 预设 dove 的历史刷新状态与待刷队列
      state.setMeta("agy_quota_refresh_at:dove", "2026-12-03T05:36:48.223Z");
      state.setMeta("agy_quota_refresh_status:dove", "ok:dove");
      state.setMeta("agy_quota_refresh_at:tern", "2026-12-11T09:18:43.074Z");
      state.setMeta("agy_quota_refresh_status:tern", "ok:tern");
      state.setMeta("agy_dirty_profiles", JSON.stringify(["dove"]));

      const report = readAgy(state, agySources);
      // 仅上报 ara 与 tern 的额度，跳过已排除的 dove
      const accounts = state
        .pending<IngestAccount>("account", 20)
        .map((row) => row.payload.externalId)
        .sort();
      expect(accounts).toContain("agy-ara");
      expect(accounts).toContain("agy-tern");
      expect(accounts).not.toContain("agy-dove");
      expect(report.quotas).toBeGreaterThan(0);

      // dove 的刷新元信息已被清理，status 刷新行也不再展示 dove
      expect(state.getMeta("agy_quota_refresh_at:dove")).toBeNull();
      expect(formatAgyRefreshLines(state, agySources).join("\n")).not.toContain(
        "dove",
      );
      expect(formatAgyRefreshLines(state, agySources).join("\n")).toContain(
        "tern",
      );

      // 即使 dirty 队列里残留 dove，maybeRefreshAgyQuota 也不会拉起探测
      state.setMeta("agy_dirty_profiles", JSON.stringify(["dove"]));
      const refreshRes = await maybeRefreshAgyQuota(state, agySources);
      expect(refreshRes.attempted).toBe(false);

      // 同样允许排除默认目录 antigravity-cli
      const exclDefault = agyInstanceAccounts({
        ...agySources,
        excludedDirs: [defaultApp, doveApp],
      });
      expect(exclDefault.map((item) => item.profile)).toEqual(["tern"]);
    } finally {
      state.close();
    }
  });

  test("passes METERLEAF_EXCLUDED_DIRS_JSON to collector extra tasks", async () => {
    const root = makeTempDir("ml-excl-task-");
    const paths: CollectorPaths = {
      dataDir: join(root, "data"),
      configFile: join(root, "data", "config.json"),
      stateFile: join(root, "data", "state.sqlite"),
      lockFile: join(root, "data", "sync.lock"),
      logDir: join(root, "data", "logs"),
      claudeSessionsDir: join(root, "data", "claude-sessions"),
      claudeRoot: join(root, ".claude"),
      projectsDir: join(root, ".claude", "projects"),
      claudeJson: join(root, ".claude.json"),
    };
    const result = await runTask(
      paths,
      {
        name: "check-env",
        command: [
          "/bin/sh",
          "-c",
          'printf "%s" "$METERLEAF_EXCLUDED_DIRS_JSON"',
        ],
        everyMinutes: 10,
        timeoutSeconds: 10,
      },
      [paths.claudeRoot],
      () => new Date(),
      ["/tmp/a", "/tmp/b"],
    );
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('["/tmp/a","/tmp/b"]');
  });
});
