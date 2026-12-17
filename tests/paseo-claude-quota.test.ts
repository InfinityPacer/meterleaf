import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve("scripts/paseo-claude-quota.sh");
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

/** 创建一个模拟 claude 可执行文件：打印环境变量 JSON 到指定文件，并将预设行输出到 stdout。 */
function createFakeClaude(
  dir: string,
  options: { name?: string; envDumpFile?: string; stdoutLines?: string[] } = {},
): string {
  const bin = join(dir, options.name ?? "fake-claude");
  const lines = options.stdoutLines ?? [];
  const envDump = options.envDumpFile
    ? `cat <<EOF_ENV > ${JSON.stringify(options.envDumpFile)}
CLAUDE_CODE_ENABLE_TELEMETRY=\${CLAUDE_CODE_ENABLE_TELEMETRY:-}
OTEL_LOGS_EXPORTER=\${OTEL_LOGS_EXPORTER:-}
OTEL_METRICS_EXPORTER=\${OTEL_METRICS_EXPORTER:-}
OTEL_EXPORTER_OTLP_ENDPOINT=\${OTEL_EXPORTER_OTLP_ENDPOINT:-}
OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=\${OTEL_EXPORTER_OTLP_LOGS_PROTOCOL:-}
OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=\${OTEL_EXPORTER_OTLP_LOGS_ENDPOINT:-}
EOF_ENV
`
    : "";
  const stdoutEmit = lines
    .map((line) => `printf '%s\\n' ${JSON.stringify(line)}`)
    .join("\n");
  writeFileSync(bin, `#!/bin/bash\n${envDump}${stdoutEmit}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function parseEnvDump(path: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) result[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return result;
}

function runWrapper(
  fakeBin: string,
  envOverrides: Record<string, string | undefined>,
  args: string[] = [],
) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    METERLEAF_CLAUDE_BIN: fakeBin,
  };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value !== undefined) env[key] = value;
  }
  return Bun.spawnSync(["/bin/bash", SCRIPT, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitForFileContent(
  dir: string,
  predicate: (files: string[]) => boolean,
  timeoutMs = 3000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(dir)) {
      const files = readdirSync(dir);
      if (predicate(files)) return files;
    }
    await Bun.sleep(25);
  }
  return existsSync(dir) ? readdirSync(dir) : [];
}

describe("scripts/paseo-claude-quota.sh", () => {
  test("默认注入本机 OTEL 中继环境变量，并尊重 config.json 的 otelRelay.port 与自定义变量", () => {
    const root = makeTempDir("ml-wrapper-otel-");
    const home = join(root, "home");
    const collectorHome = join(root, "collector");
    const configDir = join(root, "profiles", "acct-a");
    mkdirSync(home, { recursive: true });
    mkdirSync(collectorHome, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const envFile = join(root, "env.txt");
    const fake = createFakeClaude(root, { envDumpFile: envFile });

    // 1. 默认兜底 4319
    let proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile)).toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_EXPORTER_OTLP_ENDPOINT: "",
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:4319/v1/logs",
    });

    // 2. 读取 config.json 的 otelRelay.port
    writeFileSync(
      join(collectorHome, "config.json"),
      JSON.stringify({ otelRelay: { port: 14319 } }),
    );
    proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe(
      "http://127.0.0.1:14319/v1/logs",
    );

    // 3. METERLEAF_OTEL_RELAY_PORT 优先于 config.json
    proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
      METERLEAF_OTEL_RELAY_PORT: "24319",
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe(
      "http://127.0.0.1:24319/v1/logs",
    );

    // 4. METERLEAF_OTEL_ENDPOINT 最高优先级
    proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
      METERLEAF_OTEL_RELAY_PORT: "24319",
      METERLEAF_OTEL_ENDPOINT: "http://127.0.0.1:34319/custom/logs",
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe(
      "http://127.0.0.1:34319/custom/logs",
    );
  });

  test("settings.json 已有 OTEL 配置或进程显式禁注/已有配置时不覆盖", () => {
    const root = makeTempDir("ml-wrapper-no-override-");
    const home = join(root, "home");
    const collectorHome = join(root, "collector");
    const configDir = join(root, "profiles", "acct-a");
    mkdirSync(home, { recursive: true });
    mkdirSync(collectorHome, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const envFile = join(root, "env.txt");
    const fake = createFakeClaude(root, { envDumpFile: envFile });

    // METERLEAF_OTEL_INJECT=0
    let proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
      METERLEAF_OTEL_INJECT: "0",
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("");
    expect(parseEnvDump(envFile).CLAUDE_CODE_ENABLE_TELEMETRY).toBe("");

    // DISABLE_TELEMETRY=1
    proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
      DISABLE_TELEMETRY: "1",
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile).OTEL_LOGS_EXPORTER).toBe("");

    // 进程已有 OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
    proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://direct.example.com/v1/logs",
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe(
      "https://direct.example.com/v1/logs",
    );
    expect(parseEnvDump(envFile).OTEL_LOGS_EXPORTER).toBe("");

    // 进程已有 OTEL_EXPORTER_OTLP_ENDPOINT（通用 OTLP 端点）时不覆盖注入 4319 且保留已有 OTEL_METRICS_EXPORTER
    proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4317",
      OTEL_METRICS_EXPORTER: "otlp",
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_ENDPOINT).toBe(
      "http://collector:4317",
    );
    expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("");
    expect(parseEnvDump(envFile).OTEL_METRICS_EXPORTER).toBe("otlp");

    // 进程已有 OTEL_METRICS_EXPORTER / OTEL_EXPORTER_OTLP_LOGS_PROTOCOL（但未设日志端点）时只补缺，不覆盖已有值
    proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "grpc",
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile)).toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_ENDPOINT: "",
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "grpc",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:4319/v1/logs",
    });

    // settings.json .env 已有 OTEL_EXPORTER_OTLP_ENDPOINT 配置
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://settings-generic.example.com",
        },
      }),
    );
    proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("");
    expect(parseEnvDump(envFile).CLAUDE_CODE_ENABLE_TELEMETRY).toBe("");

    // settings.json .env 已有 OTEL_EXPORTER_OTLP_LOGS_ENDPOINT 配置
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({
        env: {
          OTEL_EXPORTER_OTLP_LOGS_ENDPOINT:
            "https://settings.example.com/v1/logs",
        },
      }),
    );
    proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
    });
    expect(proc.exitCode).toBe(0);
    expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("");
    expect(parseEnvDump(envFile).CLAUDE_CODE_ENABLE_TELEMETRY).toBe("");
  });

  test("非订阅环境变量命中时立即透传，绝不注 OTEL 且不写会话 Span", () => {
    const root = makeTempDir("ml-wrapper-non-sub-");
    const home = join(root, "home");
    const collectorHome = join(root, "collector");
    const configDir = join(root, "profiles", "acct-a");
    mkdirSync(home, { recursive: true });
    mkdirSync(collectorHome, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const envFile = join(root, "env.txt");
    const fake = createFakeClaude(root, {
      envDumpFile: envFile,
      stdoutLines: [
        JSON.stringify({ type: "system", session_id: "sess-non-sub" }),
      ],
    });

    for (const key of [
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
    ]) {
      const proc = runWrapper(fake, {
        HOME: home,
        METERLEAF_COLLECTOR_HOME: collectorHome,
        CLAUDE_CONFIG_DIR: configDir,
        [key]: "1",
      });
      expect(proc.exitCode).toBe(0);
      expect(parseEnvDump(envFile).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("");
      expect(parseEnvDump(envFile).CLAUDE_CODE_ENABLE_TELEMETRY).toBe("");
      expect(existsSync(join(collectorHome, "claude-sessions"))).toBe(false);
    }
  });

  test("支持 METERLEAF_STATUSLINE_CACHE_DIR 按 CLAUDE_CONFIG_DIR 派生缓存路径并记录会话 Span", async () => {
    const root = makeTempDir("ml-wrapper-cache-dir-");
    const home = join(root, "home");
    const collectorHome = join(root, "collector");
    const configDir = join(root, "profiles", "acct-beta");
    const cacheDir = join(root, "statusline-cache");
    mkdirSync(home, { recursive: true });
    mkdirSync(collectorHome, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const rateLimitLine = JSON.stringify({
      type: "rate_limit_event",
      session_id: "sess-beta-1",
      rate_limit_info: {
        unifiedWindows: {
          five_hour: { utilization: 0.42, resetsAt: 1790277600 },
          seven_day: { utilization: 0.15, resetsAt: 1790882400 },
        },
      },
    });
    const fake = createFakeClaude(root, {
      stdoutLines: [
        JSON.stringify({ type: "system", session_id: "sess-beta-1" }),
        rateLimitLine,
      ],
    });

    const proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: `${configDir}/`,
      METERLEAF_STATUSLINE_CACHE_DIR: `${cacheDir}/`,
    });
    expect(proc.exitCode).toBe(0);
    const stdout = Buffer.from(proc.stdout).toString("utf8");
    expect(stdout).toContain("sess-beta-1");
    expect(stdout).toContain("rate_limit_event");

    const expectedCache = join(cacheDir, "acct-beta.tsv");
    await waitForFileContent(cacheDir, (files) =>
      files.includes("acct-beta.tsv"),
    );
    expect(existsSync(expectedCache)).toBe(true);
    const tsv = readFileSync(expectedCache, "utf8");
    expect(tsv).toContain("five_hour\t42\t1790277600");
    expect(tsv).toContain("seven_day\t15\t1790882400");

    const sessionsDir = join(collectorHome, "claude-sessions");
    const shardFiles = await waitForFileContent(
      sessionsDir,
      (files) => files.length > 0,
    );
    expect(shardFiles.length).toBe(1);
    const spanLines = readFileSync(join(sessionsDir, shardFiles[0]!), "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            sessionId: string;
            pid: number;
            configDir: string;
            ts: number;
          },
      );
    expect(spanLines.length).toBeGreaterThanOrEqual(2);
    expect(spanLines[0]!.sessionId).toBe("sess-beta-1");
    expect(spanLines[0]!.configDir).toBe(configDir);
    expect(spanLines[0]!.pid).toBeGreaterThan(0);
    expect(spanLines[0]!.ts).toBeGreaterThan(1_700_000_000_000);
  });

  test("多进程并发写会话 Span 分片无丢失且 stdout 原样透传不阻断", async () => {
    const root = makeTempDir("ml-wrapper-concurrent-");
    const home = join(root, "home");
    const collectorHome = join(root, "collector");
    const configDir = join(root, "profiles", "acct-c");
    mkdirSync(home, { recursive: true });
    mkdirSync(collectorHome, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const count = 8;
    const procs = Array.from({ length: count }, (_, idx) => {
      const bin = createFakeClaude(root, {
        name: `fake-claude-${idx}`,
        stdoutLines: [
          JSON.stringify({ type: "system", session_id: `sess-par-${idx}` }),
          JSON.stringify({ type: "result", text: `ok-${idx}` }),
        ],
      });
      const proc = Bun.spawn(["/bin/bash", SCRIPT], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: home,
          METERLEAF_CLAUDE_BIN: bin,
          METERLEAF_COLLECTOR_HOME: collectorHome,
          CLAUDE_CONFIG_DIR: configDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      return { idx, proc };
    });

    const outputs = await Promise.all(
      procs.map(async ({ idx, proc }) => {
        const text = await new Response(proc.stdout).text();
        const code = await proc.exited;
        return { idx, code, text };
      }),
    );
    for (const out of outputs) {
      expect(out.code).toBe(0);
      expect(out.text).toContain(`sess-par-${out.idx}`);
      expect(out.text).toContain(`ok-${out.idx}`);
    }

    const sessionsDir = join(collectorHome, "claude-sessions");
    const deadline = Date.now() + 3000;
    let seen = new Set<string>();
    while (Date.now() < deadline) {
      if (existsSync(sessionsDir)) {
        const files = readdirSync(sessionsDir).filter((f) =>
          f.endsWith(".jsonl"),
        );
        const sids = new Set<string>();
        for (const f of files) {
          for (const line of readFileSync(join(sessionsDir, f), "utf8")
            .trim()
            .split("\n")) {
            if (!line) continue;
            const parsed = JSON.parse(line) as { sessionId: string };
            sids.add(parsed.sessionId);
          }
        }
        seen = sids;
        if (seen.size === count) break;
      }
      await Bun.sleep(30);
    }
    expect(seen.size).toBe(count);
    for (let idx = 0; idx < count; idx++) {
      expect(seen.has(`sess-par-${idx}`)).toBe(true);
    }
  });

  test("锁定进程首见 session_id，后续 tool_use.input 中的同名 session_id 不会写出假 Span", async () => {
    const root = makeTempDir("ml-wrapper-lock-sid-");
    const home = join(root, "home");
    const collectorHome = join(root, "collector");
    const configDir = join(root, "profiles", "acct-lock");
    mkdirSync(home, { recursive: true });
    mkdirSync(collectorHome, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const fake = createFakeClaude(root, {
      stdoutLines: [
        JSON.stringify({
          type: "system",
          subtype: "init",
          session_id: "sess-real-1",
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                name: "inspect",
                input: { session_id: "sess-fake-nested" },
              },
            ],
          },
        }),
      ],
    });

    const proc = runWrapper(fake, {
      HOME: home,
      METERLEAF_COLLECTOR_HOME: collectorHome,
      CLAUDE_CONFIG_DIR: configDir,
    });
    expect(proc.exitCode).toBe(0);

    const sessionsDir = join(collectorHome, "claude-sessions");
    const shardFiles = await waitForFileContent(
      sessionsDir,
      (files) => files.length > 0,
    );
    expect(shardFiles.length).toBe(1);
    const spanLines = readFileSync(join(sessionsDir, shardFiles[0]!), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { sessionId: string });
    expect(spanLines.length).toBeGreaterThanOrEqual(1);
    expect(spanLines.every((s) => s.sessionId === "sess-real-1")).toBe(true);
    expect(spanLines.some((s) => s.sessionId === "sess-fake-nested")).toBe(
      false,
    );
  });
});
