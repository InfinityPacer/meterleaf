import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_POOL_MODELS,
  CODEX_WARMUP_MODEL,
  DEFAULT_USAGE_REFRESH_MAX_MINUTES,
  DEFAULT_USAGE_REFRESH_MIN_MINUTES,
  UNOPENED_WARMUP_COOLDOWN_SEC,
  WARMUP_PROMPTS,
  loadWarmupConfig,
  parseUsageBuckets,
  readAgyQuotaTsv,
  readLatestCodexLimits,
  runWarmup,
  type CommandRunner,
} from "../scripts/quota-warmup";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), "meterleaf-quota-warmup-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const statuslineDir = join(root, "cache", "agy-statusline");
  const geminiDir = join(home, ".gemini");
  const defaultAppData = join(geminiDir, "antigravity-cli");
  const defaultConvDir = join(defaultAppData, "conversations");
  const workAppData = join(geminiDir, "antigravity-cli-work");
  const workConvDir = join(workAppData, "conversations");
  const codexHome = join(home, ".codex");
  const codexSessions = join(codexHome, "sessions", "2026", "11", "10");
  const stateDir = join(root, "state");
  const binDir = join(home, ".local", "bin");

  for (const dir of [
    statuslineDir,
    defaultConvDir,
    workConvDir,
    codexSessions,
    stateDir,
    binDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const agyBin = join(binDir, "agy");
  const codexBin = join(binDir, "codex");
  writeFileSync(agyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(codexBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  writeFileSync(join(statuslineDir, "current-account"), "alice\n");
  writeFileSync(
    join(workAppData, "antigravity-oauth-token"),
    JSON.stringify({ id_token_email: "bob@example.com" }),
  );

  const env: Record<string, string> = {
    HOME: home,
    METERLEAF_TASK_STATE_DIR: stateDir,
    METERLEAF_AGY_STATUSLINE_DIR: statuslineDir,
    METERLEAF_AGY_CONVERSATIONS_DIR: defaultConvDir,
    CODEX_HOME: codexHome,
    AGY_BIN: agyBin,
    CODEX_BIN: codexBin,
  };

  return {
    root,
    statuslineDir,
    defaultAppData,
    workAppData,
    codexSessions,
    stateDir,
    agyBin,
    codexBin,
    env,
  };
}

function writeCodexRollout(
  path: string,
  options: {
    provider?: string;
    timestamp: string;
    fiveHourReset: number;
    sevenDayReset: number;
  },
) {
  const lines = [
    JSON.stringify({
      timestamp: options.timestamp,
      type: "session_meta",
      payload: {
        id: "01a1c502-34ae-7a90-b131-e8d09c80ad4d",
        model_provider: options.provider ?? "openai",
      },
    }),
    JSON.stringify({
      timestamp: options.timestamp,
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          plan_type: "plus",
          primary: {
            used_percent: 12,
            window_minutes: 300,
            resets_at: options.fiveHourReset,
          },
          secondary: {
            used_percent: 100,
            window_minutes: 10080,
            resets_at: options.sevenDayReset,
          },
        },
      },
    }),
  ];
  writeFileSync(path, `${lines.join("\n")}\n`);
}

describe("quota-warmup task script", () => {
  test("by default warms up only expired weekly windows across both agy accounts and codex, and ignores expired 5h windows", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;

    // alice: 3p_weekly 已到期 (nowSec - 600)，gemini_5h 已到期 (nowSec - 300)，gemini_weekly 未到期
    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    writeFileSync(
      aliceQuota,
      [
        `gemini_5h\t40\t${nowSec - 300}`,
        `gemini_weekly\t15\t${nowSec + 86400}`,
        `3p_5h\t0\t${nowSec + 3600}`,
        `3p_weekly\t100\t${nowSec - 600}`,
        "plan\tGoogle AI Ultra\t-",
      ].join("\n") + "\n",
    );
    const freshMtime = new Date((nowSec - 60) * 1000);
    utimesSync(aliceQuota, freshMtime, freshMtime);

    // bob (@work): gemini_weekly 已到期 (nowSec - 120)，3p_weekly 未到期
    const bobQuota = join(sb.statuslineDir, "quota-bob.tsv");
    writeFileSync(
      bobQuota,
      [
        `gemini_5h\t80\t${nowSec - 120}`,
        `gemini_weekly\t100\t${nowSec - 120}`,
        `3p_5h\t10\t${nowSec + 7200}`,
        `3p_weekly\t50\t${nowSec + 172800}`,
        "plan\tGoogle AI Ultra\t-",
      ].join("\n") + "\n",
    );
    utimesSync(bobQuota, freshMtime, freshMtime);

    // codex: seven-day 已到期 (nowSec - 50)，five-hour 未到期
    writeCodexRollout(join(sb.codexSessions, "rollout-1.jsonl"), {
      timestamp: new Date((nowSec - 10) * 1000).toISOString(),
      fiveHourReset: nowSec + 1800,
      sevenDayReset: nowSec - 50,
    });

    const calls: { argv: string[]; env: Record<string, string> }[] = [];
    const runner: CommandRunner = async (argv, opts) => {
      calls.push({ argv, env: opts.env });
      if (argv.includes("usage")) {
        const isWork = argv.includes("antigravity-cli-work");
        const nextWeek = new Date((nowSec + 604800) * 1000).toISOString();
        const next5h = new Date((nowSec + 18000) * 1000).toISOString();
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: {
              data: {
                groups: [
                  {
                    buckets: [
                      {
                        id: "gemini-5h",
                        remaining_fraction: 1,
                        reset_time: next5h,
                      },
                      {
                        id: "gemini-weekly",
                        remaining_fraction: isWork ? 1 : 0.85,
                        reset_time: nextWeek,
                      },
                      {
                        id: "3p-5h",
                        remaining_fraction: 1,
                        reset_time: next5h,
                      },
                      {
                        id: "3p-weekly",
                        remaining_fraction: isWork ? 0.5 : 1,
                        reset_time: nextWeek,
                      },
                    ],
                  },
                ],
              },
            },
          }),
          logText: "",
        };
      }
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    const chosenPrompts: string[] = [];
    let promptIdx = 0;
    const report = await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      pickPrompt: (prompts) => {
        const p = prompts[promptIdx % prompts.length]!;
        promptIdx += 1;
        chosenPrompts.push(p);
        return p;
      },
      runner,
    });

    // 默认 maxPerRound=1：第 1 轮先预热 alice 的 3p_weekly 与 codex 的 seven-day，bob 顺延下一轮；
    // alice 的 gemini_5h 虽然到期，但默认不开启 5h 预热，不应触发
    expect(report.actions.map((a) => a.key)).toEqual([
      "agy:alice:3p",
      "codex:default",
    ]);
    expect(report.deferredAccounts).toEqual(["bob"]);
    expect(report.actions.every((a) => a.succeeded)).toBe(true);
    expect(chosenPrompts).toEqual([WARMUP_PROMPTS[0]!, WARMUP_PROMPTS[1]!]);

    // 检查命令参数与最廉价模型选择
    // 1. alice 3p prompt + usage --json
    expect(calls[0]!.argv).toContain("--model");
    expect(calls[0]!.argv).toContain(AGY_POOL_MODELS["3p"][0]!); // claude-sonnet-5-5-low
    expect(calls[0]!.argv).not.toContain("--app_data_dir");
    expect(calls[1]!.argv.slice(-2)).toEqual(["usage", "--json"]);
    expect(calls[1]!.argv.indexOf("--log-file")).toBeGreaterThan(-1);
    expect(calls[1]!.argv.indexOf("--log-file")).toBeLessThan(
      calls[1]!.argv.indexOf("usage"),
    );
    expect(calls[1]!.argv).not.toContain("-p");

    // 2. codex exec，必须指定 openai 通道、gpt-6-luna 与 low effort，且不带 --ephemeral 以便采集器读取新额度
    expect(calls[2]!.argv[0]).toBe(sb.codexBin);
    expect(calls[2]!.argv).toContain("exec");
    expect(calls[2]!.argv).toContain("--ignore-user-config");
    expect(calls[2]!.argv).toContain('model_provider="openai"');
    expect(calls[2]!.argv).toContain(`model="${CODEX_WARMUP_MODEL}"`);
    expect(calls[2]!.argv).toContain(
      'developer_instructions="Reply with one word only and do not call any tools."',
    );
    expect(calls[2]!.argv).not.toContain("--ephemeral");

    // 检查状态栏 TSV 已被更新为新周期，且保留了 plan 行
    const updatedAlice = readFileSync(
      join(sb.statuslineDir, "quota-alice.tsv"),
      "utf8",
    );
    expect(updatedAlice).toContain(`3p_weekly\t0\t${nowSec + 604800}`);
    expect(updatedAlice).toContain("plan\tGoogle AI Ultra\t-");

    // 第 2 轮：codex 已在 state.json 中记为 handled 跳过；顺延的 bob (@work) 本轮完成预热
    const secondReport = await runWarmup(sb.env, {
      now: () => new Date((nowSec + 60) * 1000),
      pickPrompt: (prompts) => {
        const p = prompts[promptIdx % prompts.length]!;
        promptIdx += 1;
        chosenPrompts.push(p);
        return p;
      },
      runner,
    });
    expect(secondReport.actions.map((a) => a.key)).toEqual(["agy:bob:gemini"]);
    expect(secondReport.skippedHandled).toContain("codex:default");
    expect(chosenPrompts).toEqual([
      WARMUP_PROMPTS[0]!,
      WARMUP_PROMPTS[1]!,
      WARMUP_PROMPTS[2]!,
    ]);
    // bob (@work) gemini prompt + usage --json，必须带 WSL_INTEROP=1 与 --app_data_dir antigravity-cli-work
    expect(calls[3]!.env.WSL_INTEROP).toBe("1");
    expect(calls[3]!.argv).toContain("--app_data_dir");
    expect(calls[3]!.argv).toContain("antigravity-cli-work");
    expect(calls[3]!.argv).toContain(AGY_POOL_MODELS.gemini[0]!); // gemini-4-hydrogen-low
    expect(calls[4]!.argv.slice(-2)).toEqual(["usage", "--json"]);
    expect(calls[4]!.argv.indexOf("--log-file")).toBeGreaterThan(-1);
    expect(calls[4]!.argv.indexOf("--log-file")).toBeLessThan(
      calls[4]!.argv.indexOf("usage"),
    );
    expect(calls[4]!.argv).not.toContain("-p");

    // 第 3 轮：全部已处理，不再重复预热
    const thirdReport = await runWarmup(sb.env, {
      now: () => new Date((nowSec + 120) * 1000),
      runner,
    });
    expect(thirdReport.actions).toHaveLength(0);
    expect(thirdReport.skippedHandled).toContain("codex:default");
  });

  test("supports --codex-5h for Codex 5h without enabling Agy 5h, and --include-5h with 3p model fallback", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;

    // alice: 仅 3p_5h 到期，3p_weekly 未到期
    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    writeFileSync(
      aliceQuota,
      [
        `gemini_5h\t10\t${nowSec + 3600}`,
        `gemini_weekly\t15\t${nowSec + 86400}`,
        `3p_5h\t100\t${nowSec - 10}`,
        `3p_weekly\t40\t${nowSec + 86400}`,
      ].join("\n") + "\n",
    );
    const freshMtime = new Date((nowSec - 60) * 1000);
    utimesSync(aliceQuota, freshMtime, freshMtime);

    // codex: 仅 five-hour 到期，seven-day 未到期
    writeCodexRollout(join(sb.codexSessions, "rollout-1.jsonl"), {
      timestamp: new Date((nowSec - 10) * 1000).toISOString(),
      fiveHourReset: nowSec - 20,
      sevenDayReset: nowSec + 86400,
    });

    const attemptedModels: string[] = [];
    const runner: CommandRunner = async (argv) => {
      const modelIdx = argv.indexOf("--model");
      if (modelIdx !== -1) {
        const model = argv[modelIdx + 1]!;
        attemptedModels.push(model);
        if (model === AGY_POOL_MODELS["3p"][0]) {
          return { exitCode: 1, stdout: "", logText: "" };
        }
      }
      return { exitCode: 0, stdout: "{}", logText: "" };
    };

    // 仅开启 includeCodex5h 时，只预热 codex:five-hour，不触发 alice 的 3p_5h
    const codexOnly = await runWarmup(sb.env, {
      includeCodex5h: true,
      now: () => new Date(nowSec * 1000),
      runner,
    });
    expect(codexOnly.actions.map((a) => [a.key, a.windows])).toEqual([
      ["codex:default", ["five-hour"]],
    ]);

    // 开启 METERLEAF_WARMUP_5H=1 时，alice 的 3p_5h 也触发并从 claude-sonnet-5-5-low 回退到 claude-opus-5-5-low
    const report = await runWarmup(
      { ...sb.env, METERLEAF_WARMUP_5H: "1" },
      {
        now: () => new Date(nowSec * 1000),
        runner,
      },
    );

    expect(report.actions).toHaveLength(1);
    expect(report.actions[0]!.windows).toEqual(["3p_5h"]);
    expect(report.actions[0]!.succeeded).toBe(true);
    expect(report.actions[0]!.model).toBe(AGY_POOL_MODELS["3p"][1]);
    expect(attemptedModels).toEqual([
      AGY_POOL_MODELS["3p"][0],
      AGY_POOL_MODELS["3p"][1],
    ]);
  });

  test("retries on the next scheduled task run when a warmup attempt fails", async () => {
    const sb = createSandbox();
    const resetSec = 1_800_000_000;
    const wakeSec = resetSec + 21_600;

    writeFileSync(
      join(sb.statuslineDir, "quota-alice.tsv"),
      `gemini_weekly\t100\t${resetSec}\n`,
    );

    let shouldFail = true;
    let runCount = 0;
    const runner: CommandRunner = async (argv) => {
      if (!argv.includes("usage")) runCount += 1;
      return { exitCode: shouldFail ? 1 : 0, stdout: "", logText: "" };
    };

    // 第 1 次运行失败：不写入 handled
    const first = await runWarmup(sb.env, {
      now: () => new Date(wakeSec * 1000),
      runner,
    });
    expect(first.actions).toHaveLength(1);
    expect(first.actions[0]!.succeeded).toBe(false);
    expect(runCount).toBe(AGY_POOL_MODELS.gemini.length);

    // 下一轮任务运行网络恢复：立即重试成功并记录 handled
    shouldFail = false;
    const second = await runWarmup(sb.env, {
      now: () => new Date((wakeSec + 300) * 1000),
      runner,
    });
    expect(second.actions).toHaveLength(1);
    expect(second.actions[0]!.succeeded).toBe(true);
    expect(runCount).toBe(AGY_POOL_MODELS.gemini.length + 1);
  });

  test("parseUsageBuckets treats a reset a full window ahead of the query as unopened", () => {
    const nowSec = 2_000_000_000;
    const iso = (sec: number) => new Date(sec * 1000).toISOString();
    const parsed = parseUsageBuckets(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          data: {
            groups: [
              {
                buckets: [
                  // 上游重置后无人使用：重置时间正好是查询时刻加整个窗口，且没有用量
                  {
                    id: "gemini-5h",
                    remaining_fraction: 1,
                    reset_time: iso(nowSec + 5 * 3600),
                  },
                  {
                    id: "gemini-weekly",
                    remaining_fraction: 1,
                    reset_time: iso(nowSec + 7 * 86400),
                  },
                  // 已开窗 40 分钟、用量四舍五入后仍为 0：重置时间不再顺延，照实保留
                  {
                    id: "3p-weekly",
                    remaining_fraction: 1,
                    reset_time: iso(nowSec + 7 * 86400 - 2400),
                  },
                  // 已有用量的窗口即使刚开窗也照实保留
                  {
                    id: "3p-5h",
                    remaining_fraction: 0.99,
                    reset_time: iso(nowSec + 5 * 3600),
                  },
                ],
              },
            ],
          },
        },
      }),
      nowSec,
    );
    expect(parsed).toBeInstanceOf(Map);
    const rows = parsed as Map<string, string>;
    expect(rows.get("gemini_5h")).toBe("gemini_5h\t0\t0");
    expect(rows.get("gemini_weekly")).toBe("gemini_weekly\t0\t0");
    expect(rows.get("3p_weekly")).toBe(
      `3p_weekly\t0\t${nowSec + 7 * 86400 - 2400}`,
    );
    expect(rows.get("3p_5h")).toBe(`3p_5h\t1\t${nowSec + 5 * 3600}`);

    // 重置时间比「查询时刻 + 整周」早 4 分钟仍在 5 分钟误差内，按未开窗处理；早 6 分钟则照实保留。
    const nearBoundary = parseUsageBuckets(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          data: {
            groups: [
              {
                buckets: [
                  {
                    id: "gemini-weekly",
                    remaining_fraction: 1,
                    reset_time: iso(nowSec + 7 * 86400 - 240),
                  },
                  {
                    id: "3p-weekly",
                    remaining_fraction: 1,
                    reset_time: iso(nowSec + 7 * 86400 - 360),
                  },
                ],
              },
            ],
          },
        },
      }),
      nowSec,
    ) as Map<string, string>;
    expect(nearBoundary.get("gemini_weekly")).toBe("gemini_weekly\t0\t0");
    expect(nearBoundary.get("3p_weekly")).toBe(
      `3p_weekly\t0\t${nowSec + 7 * 86400 - 360}`,
    );
  });

  test("parseUsageBuckets and readAgyQuotaTsv preserve unopened 0/0 windows while rejecting invalid rows", () => {
    const sb = createSandbox();
    const futureIso = "2027-01-20T00:00:00.000Z";
    const futureSec = Math.floor(Date.parse(futureIso) / 1000);
    const parsed = parseUsageBuckets(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          data: {
            groups: [
              {
                buckets: [
                  // 缺失 / null / 空串 / 0 / epoch 0 且 remaining_fraction === 1，均保留为 0\t0
                  { id: "gemini-5h", remaining_fraction: 1 },
                  {
                    id: "gemini-weekly",
                    remaining_fraction: 1,
                    reset_time: null,
                  },
                  { id: "3p-5h", remaining_fraction: 1, reset_time: "" },
                  { id: "3p-weekly", remaining_fraction: 1, reset_time: 0 },
                ],
              },
            ],
          },
        },
      }),
    );
    expect(parsed).toBeInstanceOf(Map);
    const rows = parsed as Map<string, string>;
    expect(rows.get("gemini_5h")).toBe("gemini_5h\t0\t0");
    expect(rows.get("gemini_weekly")).toBe("gemini_weekly\t0\t0");
    expect(rows.get("3p_5h")).toBe("3p_5h\t0\t0");
    expect(rows.get("3p_weekly")).toBe("3p_weekly\t0\t0");

    // remaining_fraction < 1 却没有 reset_time、或 reset_time 格式非法时，应丢弃该桶
    const mixed = parseUsageBuckets(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          data: {
            groups: [
              {
                buckets: [
                  { id: "gemini-5h", remaining_fraction: 0.5 },
                  {
                    id: "gemini-weekly",
                    remaining_fraction: 1,
                    reset_time: "not-a-date",
                  },
                  {
                    id: "3p-5h",
                    remaining_fraction: 1,
                    reset_time: "1970-01-01T00:00:00Z",
                  },
                  {
                    id: "3p-weekly",
                    remaining_fraction: 0.005,
                    reset_time: futureIso,
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    expect(mixed).toBeInstanceOf(Map);
    const mixedRows = mixed as Map<string, string>;
    expect(mixedRows.has("gemini_5h")).toBe(false);
    expect(mixedRows.has("gemini_weekly")).toBe(false);
    expect(mixedRows.get("3p_5h")).toBe("3p_5h\t0\t0");
    expect(mixedRows.get("3p_weekly")).toBe(`3p_weekly\t100\t${futureSec}`);

    const tsvPath = join(sb.statuslineDir, "quota-alice.tsv");
    writeFileSync(
      tsvPath,
      [
        "gemini_5h\t\t",
        "gemini_weekly\t50\t0",
        "3p_5h\t0\t0",
        `3p_weekly\t12\t${futureSec}`,
        "plan\tGoogle AI Ultra\t-",
      ].join("\n") + "\n",
    );
    const tsv = readAgyQuotaTsv(tsvPath)!;
    expect(tsv.windows.has("gemini_5h")).toBe(false);
    expect(tsv.windows.has("gemini_weekly")).toBe(false);
    expect(tsv.windows.get("3p_5h")).toEqual({ percent: 0, resetEpoch: 0 });
    expect(tsv.windows.get("3p_weekly")).toEqual({
      percent: 12,
      resetEpoch: futureSec,
    });
  });

  test("warms up resetEpoch === 0 targets even with legacy handled state and writes refreshed resetEpoch", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const nextWeekSec = nowSec + 604_800;

    // 模拟旧版 state.json：handled 已有历史时间戳，绝不能锁死 resetEpoch === 0
    writeFileSync(
      join(sb.stateDir, "state.json"),
      JSON.stringify({ handled: { "agy:alice:3p": nowSec - 86_400 } }),
    );

    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    writeFileSync(
      aliceQuota,
      [
        `gemini_weekly\t10\t${nowSec + 86_400}`,
        "3p_weekly\t0\t0",
        "plan\tGoogle AI Ultra\t-",
      ].join("\n") + "\n",
    );
    const freshMtime = new Date((nowSec - 60) * 1000);
    utimesSync(aliceQuota, freshMtime, freshMtime);

    // bob 保持未到期，避免干扰本用例断言
    const bobQuota = join(sb.statuslineDir, "quota-bob.tsv");
    writeFileSync(
      bobQuota,
      [
        `gemini_weekly\t10\t${nowSec + 86_400}`,
        `3p_weekly\t10\t${nowSec + 86_400}`,
      ].join("\n") + "\n",
    );
    utimesSync(bobQuota, freshMtime, freshMtime);

    const runner: CommandRunner = async (argv) => {
      if (argv.includes("usage")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: {
              data: {
                groups: [
                  {
                    buckets: [
                      {
                        id: "3p-weekly",
                        remaining_fraction: 1,
                        reset_time: new Date(nextWeekSec * 1000).toISOString(),
                      },
                    ],
                  },
                ],
              },
            },
          }),
          logText: "",
        };
      }
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    const report = await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      runner,
    });

    expect(report.actions).toHaveLength(1);
    expect(report.actions[0]).toMatchObject({
      key: "agy:alice:3p",
      windows: ["3p_weekly"],
      resetEpoch: 0,
      succeeded: true,
      refreshedQuota: true,
    });
    expect(readFileSync(aliceQuota, "utf8")).toContain(
      `3p_weekly\t0\t${nextWeekSec}`,
    );
    const savedState = JSON.parse(
      readFileSync(join(sb.stateDir, "state.json"), "utf8"),
    ) as {
      handled: Record<string, number>;
      unopenedWarmupAt: Record<string, number>;
    };
    expect(savedState.handled["agy:alice:3p"]).toBe(nowSec - 86_400);
    expect(savedState.unopenedWarmupAt["agy:alice:3p"]).toBe(nowSec);
  });

  test("applies cooldown to resetEpoch === 0 targets that stay unopened and retries after cooldown expires", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    const bobQuota = join(sb.statuslineDir, "quota-bob.tsv");
    const writeQuotas = (atSec: number) => {
      writeFileSync(
        aliceQuota,
        [`gemini_weekly\t10\t${atSec + 86_400}`, "3p_weekly\t0\t0"].join("\n") +
          "\n",
      );
      writeFileSync(
        bobQuota,
        [
          `gemini_weekly\t10\t${atSec + 86_400}`,
          `3p_weekly\t10\t${atSec + 86_400}`,
        ].join("\n") + "\n",
      );
      const mtime = new Date((atSec - 30) * 1000);
      utimesSync(aliceQuota, mtime, mtime);
      utimesSync(bobQuota, mtime, mtime);
    };
    writeQuotas(nowSec);

    let warmupRuns = 0;
    const runner: CommandRunner = async (argv) => {
      if (argv.includes("usage")) {
        // 上游持续返回未开窗的 0\t0
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: {
              data: {
                groups: [
                  {
                    buckets: [
                      {
                        id: "3p-weekly",
                        remaining_fraction: 1,
                        reset_time: null,
                      },
                    ],
                  },
                ],
              },
            },
          }),
          logText: "",
        };
      }
      warmupRuns += 1;
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    const first = await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      runner,
    });
    expect(first.actions).toHaveLength(1);
    expect(warmupRuns).toBe(1);

    // 5 分钟后仍在冷却期内：跳过，不重复发送预热消息
    const withinCooldownSec = nowSec + 5 * 60;
    utimesSync(
      aliceQuota,
      new Date((withinCooldownSec - 30) * 1000),
      new Date((withinCooldownSec - 30) * 1000),
    );
    utimesSync(
      bobQuota,
      new Date((withinCooldownSec - 30) * 1000),
      new Date((withinCooldownSec - 30) * 1000),
    );
    const second = await runWarmup(sb.env, {
      now: () => new Date(withinCooldownSec * 1000),
      runner,
    });
    expect(second.actions).toHaveLength(0);
    expect(second.skippedHandled).toContain("agy:alice:3p");
    expect(warmupRuns).toBe(1);

    // 30 分钟冷却期满后：允许重试
    const afterCooldownSec = nowSec + UNOPENED_WARMUP_COOLDOWN_SEC;
    utimesSync(
      aliceQuota,
      new Date((afterCooldownSec - 30) * 1000),
      new Date((afterCooldownSec - 30) * 1000),
    );
    utimesSync(
      bobQuota,
      new Date((afterCooldownSec - 30) * 1000),
      new Date((afterCooldownSec - 30) * 1000),
    );
    const third = await runWarmup(sb.env, {
      now: () => new Date(afterCooldownSec * 1000),
      runner,
    });
    expect(third.actions).toHaveLength(1);
    expect(third.actions[0]!.key).toBe("agy:alice:3p");
    expect(warmupRuns).toBe(2);
  });

  test("refreshes stale Antigravity quota cache via read-only /usage to detect mid-cycle resets and throttles repeat probes with jitter", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const minSec = DEFAULT_USAGE_REFRESH_MIN_MINUTES * 60;
    const maxSec = DEFAULT_USAGE_REFRESH_MAX_MINUTES * 60;
    const staleMtime = new Date((nowSec - maxSec - 60) * 1000);
    const freshMtime = new Date((nowSec - 60) * 1000);
    const newWeekSec = nowSec + 604_800;

    // alice 缓存陈旧，本地仍显示未来重置时间，但上游已中途重置为 0\t0
    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    writeFileSync(
      aliceQuota,
      [
        `gemini_weekly\t40\t${nowSec + 259_200}`,
        `3p_weekly\t30\t${nowSec + 259_200}`,
        "plan\tGoogle AI Ultra\t-",
      ].join("\n") + "\n",
    );
    utimesSync(aliceQuota, staleMtime, staleMtime);

    // bob 缓存同样陈旧，但上游未发生重置（仍返回未来重置时间）
    const bobQuota = join(sb.statuslineDir, "quota-bob.tsv");
    writeFileSync(
      bobQuota,
      [
        `gemini_weekly\t20\t${nowSec + 259_200}`,
        `3p_weekly\t10\t${nowSec + 259_200}`,
      ].join("\n") + "\n",
    );
    utimesSync(bobQuota, staleMtime, staleMtime);

    const calls: string[][] = [];
    let aliceWarmed = false;
    const runner: CommandRunner = async (argv) => {
      calls.push(argv);
      const isWork = argv.includes("antigravity-cli-work");
      if (argv.includes("usage")) {
        if (isWork) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: "SUCCESS",
              command: {
                data: {
                  groups: [
                    {
                      buckets: [
                        {
                          id: "gemini-weekly",
                          remaining_fraction: 0.8,
                          reset_time: new Date(
                            (nowSec + 259_200) * 1000,
                          ).toISOString(),
                        },
                        {
                          id: "3p-weekly",
                          remaining_fraction: 0.9,
                          reset_time: new Date(
                            (nowSec + 259_200) * 1000,
                          ).toISOString(),
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            logText: "",
          };
        }
        // 首次 /usage 返回被上游提前重置的 gemini-weekly（remaining=1，无 reset_time）；
        // 预热后第二次 /usage 返回新开启的 7 天周期。
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: {
              data: {
                groups: [
                  {
                    buckets: [
                      aliceWarmed
                        ? {
                            id: "gemini-weekly",
                            remaining_fraction: 1,
                            reset_time: new Date(
                              newWeekSec * 1000,
                            ).toISOString(),
                          }
                        : {
                            id: "gemini-weekly",
                            remaining_fraction: 1,
                            reset_time: null,
                          },
                      {
                        id: "3p-weekly",
                        remaining_fraction: 0.7,
                        reset_time: new Date(
                          (nowSec + 259_200) * 1000,
                        ).toISOString(),
                      },
                    ],
                  },
                ],
              },
            },
          }),
          logText: "",
        };
      }
      aliceWarmed = true;
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    // 显式开启闲置巡检与单轮 2 账号以验证双账号抖动逻辑
    writeFileSync(
      join(sb.stateDir, "config.json"),
      JSON.stringify({ idleUsageRefresh: true, maxPerRound: 2 }),
    );

    // dry-run 不发起任何 /usage 或预热命令
    const dryReport = await runWarmup(sb.env, {
      dryRun: true,
      now: () => new Date(nowSec * 1000),
      runner,
    });
    expect(calls).toHaveLength(0);
    expect(dryReport.refreshedAgyAccounts).toEqual([]);
    expect(dryReport.actions).toHaveLength(0);

    // 正式运行：注入确定性 random，alice 巡检取 min(0)、bob 巡检取中点(0.5=65m)、
    // alice 预热后刷新取 max(1=80m)。
    const rngValues = [0, 0.5, 1];
    const report = await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      random: () => rngValues.shift() ?? 0,
      runner,
    });
    expect(report.refreshedAgyAccounts).toEqual(["alice", "bob"]);
    expect(report.actions).toHaveLength(1);
    expect(report.actions[0]).toMatchObject({
      key: "agy:alice:gemini",
      windows: ["gemini_weekly"],
      resetEpoch: 0,
      succeeded: true,
      refreshedQuota: true,
    });
    expect(readFileSync(aliceQuota, "utf8")).toContain(
      `gemini_weekly\t0\t${newWeekSec}`,
    );
    expect(readFileSync(aliceQuota, "utf8")).toContain(
      "plan\tGoogle AI Ultra\t-",
    );

    const savedState = JSON.parse(
      readFileSync(join(sb.stateDir, "state.json"), "utf8"),
    ) as { nextUsageRefreshAt: Record<string, number> };
    expect(savedState.nextUsageRefreshAt.alice).toBe(nowSec + maxSec);
    expect(savedState.nextUsageRefreshAt.bob).toBe(
      nowSec + Math.round((minSec + maxSec) / 2),
    );

    // 55 分钟后（已超过 min=50m，但未到 bob 的 65m 抖动时间点）：不触发刷新
    const callsAfterFirst = calls.length;
    utimesSync(aliceQuota, freshMtime, freshMtime);
    utimesSync(bobQuota, staleMtime, staleMtime);
    const beforeJitter = await runWarmup(sb.env, {
      now: () => new Date((nowSec + 55 * 60) * 1000),
      random: () => 0,
      runner,
    });
    expect(beforeJitter.refreshedAgyAccounts).toEqual([]);
    expect(calls).toHaveLength(callsAfterFirst);

    // 65 分钟到达 bob 的抖动时间点：仅刷新 bob
    const atJitter = await runWarmup(sb.env, {
      now: () => new Date((nowSec + 65 * 60) * 1000),
      random: () => 1,
      runner,
    });
    expect(atJitter.refreshedAgyAccounts).toEqual(["bob"]);
    expect(calls).toHaveLength(callsAfterFirst + 1);
  });

  test("warms up a window the read-only /usage reports as a full window from the query time", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const staleMtime = new Date(
      (nowSec - DEFAULT_USAGE_REFRESH_MAX_MINUTES * 60 - 60) * 1000,
    );
    const newWeekSec = nowSec + 604_800;
    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    writeFileSync(
      aliceQuota,
      `gemini_weekly\t40\t${nowSec + 259_200}\n3p_weekly\t30\t${nowSec + 259_200}\n`,
    );
    utimesSync(aliceQuota, staleMtime, staleMtime);
    const bobQuota = join(sb.statuslineDir, "quota-bob.tsv");
    writeFileSync(bobQuota, `gemini_weekly\t20\t${nowSec + 259_200}\n`);
    const freshMtime = new Date((nowSec - 60) * 1000);
    utimesSync(bobQuota, freshMtime, freshMtime);

    let warmed = false;
    const runner: CommandRunner = async (argv) => {
      if (!argv.includes("usage")) {
        warmed = true;
        return { exitCode: 0, stdout: "ok\n", logText: "" };
      }
      // 上游提前重置后无人使用：巡检时重置时间是「查询时刻 + 7 天」；预热后是新周期的真实重置时间。
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            data: {
              groups: [
                {
                  buckets: [
                    {
                      id: "gemini-weekly",
                      remaining_fraction: 1,
                      reset_time: new Date(newWeekSec * 1000).toISOString(),
                    },
                    {
                      id: "3p-weekly",
                      remaining_fraction: 0.7,
                      reset_time: new Date(
                        (nowSec + 259_200) * 1000,
                      ).toISOString(),
                    },
                  ],
                },
              ],
            },
          },
        }),
        logText: "",
      };
    };

    const report = await runWarmup(sb.env, {
      idleUsageRefresh: true,
      now: () => new Date(nowSec * 1000),
      random: () => 0,
      runner,
    });
    expect(warmed).toBe(true);
    expect(report.actions).toHaveLength(1);
    expect(report.actions[0]).toMatchObject({
      key: "agy:alice:gemini",
      windows: ["gemini_weekly"],
      resetEpoch: 0,
      succeeded: true,
      refreshedQuota: true,
    });
    expect(readFileSync(aliceQuota, "utf8")).toContain(
      `gemini_weekly\t0\t${newWeekSec}`,
    );

    // 预热开窗后重置时间固定下来，下一次巡检（60 分钟后）不再判为未开窗，也不再预热。
    warmed = false;
    const laterSec = nowSec + 60 * 60;
    const laterStale = new Date(
      (laterSec - DEFAULT_USAGE_REFRESH_MAX_MINUTES * 60 - 60) * 1000,
    );
    utimesSync(aliceQuota, laterStale, laterStale);
    utimesSync(
      bobQuota,
      new Date((laterSec - 60) * 1000),
      new Date((laterSec - 60) * 1000),
    );
    const later = await runWarmup(sb.env, {
      idleUsageRefresh: true,
      now: () => new Date(laterSec * 1000),
      random: () => 0,
      runner,
    });
    expect(later.refreshedAgyAccounts).toEqual(["alice"]);
    expect(later.actions).toHaveLength(0);
    expect(warmed).toBe(false);
  });

  test("backs off failed /usage refresh with custom jitter range and migrates legacy usageRefreshAt state", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const staleMtime = new Date((nowSec - 7200) * 1000);

    // 显式开启闲置巡检，自定义抖动区间 20-40 分钟
    writeFileSync(
      join(sb.stateDir, "config.json"),
      JSON.stringify({
        idleUsageRefresh: true,
        usageRefreshMinutes: { min: 20, max: 40 },
      }),
    );

    // 旧版 state.json 仅有 usageRefreshAt：alice 10 分钟前刷新过（应平滑折算为 +20m=10m 后才允许刷新）
    writeFileSync(
      join(sb.stateDir, "state.json"),
      JSON.stringify({
        handled: {},
        usageRefreshAt: { alice: nowSec - 600 },
      }),
    );

    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    const bobQuota = join(sb.statuslineDir, "quota-bob.tsv");
    for (const file of [aliceQuota, bobQuota]) {
      writeFileSync(
        file,
        [
          `gemini_weekly\t10\t${nowSec + 86_400}`,
          `3p_weekly\t10\t${nowSec + 86_400}`,
        ].join("\n") + "\n",
      );
      utimesSync(file, staleMtime, staleMtime);
    }

    const usageTargets: string[] = [];
    const runner: CommandRunner = async (argv) => {
      usageTargets.push(
        argv.includes("antigravity-cli-work") ? "bob" : "alice",
      );
      return { exitCode: 1, stdout: "", logText: "" };
    };

    // 第 1 轮：alice 仍在旧版 usageRefreshAt + 20m 窗口内被跳过；bob 失败后按 max(40m) 退避
    await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      random: () => 1,
      runner,
    });
    expect(usageTargets).toEqual(["bob"]);

    // 10 分钟后：alice 到达折算的下次刷新点（-10m + 20m = nowSec + 600）；bob 仍在 40m 退避期内
    await runWarmup(sb.env, {
      now: () => new Date((nowSec + 600) * 1000),
      random: () => 0,
      runner,
    });
    expect(usageTargets).toEqual(["bob", "alice"]);

    // 39 分钟后：bob 仍未到 40m；40 分钟后才重试
    await runWarmup(sb.env, {
      now: () => new Date((nowSec + 39 * 60) * 1000),
      random: () => 0,
      runner,
    });
    expect(usageTargets).toEqual(["bob", "alice", "alice"]);

    await runWarmup(sb.env, {
      now: () => new Date((nowSec + 40 * 60) * 1000),
      random: () => 0,
      runner,
    });
    expect(usageTargets).toEqual(["bob", "alice", "alice", "bob"]);
  });

  test("applies per-account, per-pool, and per-window config switches with precedence over CLI flags", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const staleMtime = new Date((nowSec - 7200) * 1000);
    const freshMtime = new Date((nowSec - 60) * 1000);

    // 增加第三个实例 @zoe（账号标签 zoe），用来测试 profile 兜底匹配与 defaults 继承
    const zoeAppData = join(sb.root, "home", ".gemini", "antigravity-cli-zoe");
    mkdirSync(join(zoeAppData, "conversations"), { recursive: true });
    writeFileSync(
      join(zoeAppData, "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: "zoe@example.com" }),
    );
    // 再增加第四个未在 config.accounts 中列出的实例 @extra，用来验证 defaults 继承
    const extraAppData = join(
      sb.root,
      "home",
      ".gemini",
      "antigravity-cli-extra",
    );
    mkdirSync(join(extraAppData, "conversations"), { recursive: true });
    writeFileSync(
      join(extraAppData, "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: "extra@example.com" }),
    );

    const writeAllExpired = (file: string, mtime: Date) => {
      writeFileSync(
        file,
        [
          `gemini_5h\t80\t${nowSec - 60}`,
          `gemini_weekly\t80\t${nowSec - 60}`,
          `3p_5h\t80\t${nowSec - 60}`,
          `3p_weekly\t80\t${nowSec - 60}`,
        ].join("\n") + "\n",
      );
      utimesSync(file, mtime, mtime);
    };

    // alice: gemini 开 5h+7d，3p 关 5h、开 7d（验证池级覆盖）
    writeAllExpired(join(sb.statuslineDir, "quota-alice.tsv"), freshMtime);
    // bob (@work): 通过 profile 兜底键 agy:work 设为 enabled: false，缓存故意设为陈旧验证不触发 /usage
    writeAllExpired(join(sb.statuslineDir, "quota-bob.tsv"), staleMtime);
    // zoe (@zoe): 通过 agy:@zoe 开启 5h、关闭 7d
    writeAllExpired(join(sb.statuslineDir, "quota-zoe.tsv"), freshMtime);
    // extra (@extra): 未列出，继承 defaults（5h: false, 7d: true）
    writeAllExpired(join(sb.statuslineDir, "quota-extra.tsv"), freshMtime);

    // codex: 两个窗口均到期，配置文件明确关 5h、开 7d，即使命令行传入 --codex-5h / --include-5h 也以配置明确项为准
    writeCodexRollout(join(sb.codexSessions, "rollout-1.jsonl"), {
      timestamp: new Date((nowSec - 10) * 1000).toISOString(),
      fiveHourReset: nowSec - 30,
      sevenDayReset: nowSec - 30,
    });

    const customConfigPath = join(sb.root, "custom-warmup-config.json");
    writeFileSync(
      customConfigPath,
      JSON.stringify({
        maxPerRound: 4,
        defaults: { enabled: true, "5h": false, "7d": true },
        accounts: {
          codex: { enabled: true, "5h": false, "7d": true },
          "agy:alice": {
            enabled: true,
            gemini: { "5h": true, "7d": true },
            "3p": { "5h": false, "7d": true },
          },
          "agy:work": { enabled: false },
          "agy:@zoe": { enabled: true, "5h": true, "7d": false },
        },
      }),
    );

    const calls: string[][] = [];
    const runner: CommandRunner = async (argv) => {
      calls.push(argv);
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    const report = await runWarmup(
      { ...sb.env, METERLEAF_WARMUP_CONFIG: customConfigPath },
      {
        includeCodex5h: true,
        now: () => new Date(nowSec * 1000),
        runner,
      },
    );

    // bob 被 enabled: false 禁用：既不做陈旧 /usage 巡检，也不进入 checkedAgyAccounts 与 actions
    expect(report.refreshedAgyAccounts).toEqual([]);
    expect(report.checkedAgyAccounts).toEqual(["alice", "extra", "zoe"]);
    expect(calls.some((argv) => argv.includes("antigravity-cli-work"))).toBe(
      false,
    );

    const byKey = new Map(report.actions.map((a) => [a.key, a.windows]));
    expect(byKey.get("agy:alice:gemini")).toEqual([
      "gemini_weekly",
      "gemini_5h",
    ]);
    expect(byKey.get("agy:alice:3p")).toEqual(["3p_weekly"]);
    expect(byKey.get("agy:zoe:gemini")).toEqual(["gemini_5h"]);
    expect(byKey.get("agy:zoe:3p")).toEqual(["3p_5h"]);
    expect(byKey.get("agy:extra:gemini")).toEqual(["gemini_weekly"]);
    expect(byKey.get("agy:extra:3p")).toEqual(["3p_weekly"]);
    // codex 显式配置 5h: false，覆盖了传入的 includeCodex5h: true
    expect(byKey.get("codex:default")).toEqual(["seven-day"]);

    // 验证精确匹配 agy:<label> 优先于 agy:<profile>，以及 --include-5h 覆盖未列出账号的 defaults["5h"]
    writeFileSync(
      customConfigPath,
      JSON.stringify({
        maxPerRound: 4,
        defaults: { enabled: true, "5h": false, "7d": false },
        accounts: {
          codex: { enabled: false },
          "agy:bob": {
            enabled: true,
            gemini: { enabled: false },
            "3p": { "5h": true, "7d": false },
          },
          "agy:work": { enabled: false },
        },
      }),
    );
    utimesSync(join(sb.statuslineDir, "quota-bob.tsv"), freshMtime, freshMtime);
    // extra 进入新一轮 5h / 7d 到期，避免命中第 1 轮已记录的 handledEpoch
    writeFileSync(
      join(sb.statuslineDir, "quota-extra.tsv"),
      [
        `gemini_5h\t80\t${nowSec + 10}`,
        `gemini_weekly\t80\t${nowSec + 10}`,
        `3p_5h\t80\t${nowSec + 10}`,
        `3p_weekly\t80\t${nowSec + 10}`,
      ].join("\n") + "\n",
    );
    utimesSync(
      join(sb.statuslineDir, "quota-extra.tsv"),
      freshMtime,
      freshMtime,
    );

    const second = await runWarmup(
      { ...sb.env, METERLEAF_WARMUP_CONFIG: customConfigPath },
      {
        dryRun: true,
        include5h: true,
        now: () => new Date((nowSec + 60) * 1000),
        runner,
      },
    );
    expect(second.checkedCodex).toBe(false);
    const secondByKey = new Map(second.actions.map((a) => [a.key, a.windows]));
    // agy:bob 精确匹配胜过 agy:work，且 gemini 池被单独关闭、3p 池开启 5h
    expect(secondByKey.has("agy:bob:gemini")).toBe(false);
    expect(secondByKey.get("agy:bob:3p")).toEqual(["3p_5h"]);
    // 未列出账号（extra）在 --include-5h 下覆盖 defaults["5h"]: false，启用 5h 但保持 7d: false
    expect(secondByKey.get("agy:extra:gemini")).toEqual(["gemini_5h"]);
    expect(secondByKey.get("agy:extra:3p")).toEqual(["3p_5h"]);

    // 损坏的 JSON 配置文件必须明确报错，避免静默忽略用户的停用规则
    const brokenPath = join(sb.root, "broken-config.json");
    writeFileSync(brokenPath, "{ invalid json");
    expect(() => loadWarmupConfig(brokenPath)).toThrow("不是有效 JSON");
  });

  test("rejects symlink/directory tokens and rechecks extra-profile token before post-warmup /usage", async () => {
    const sb = createSandbox();
    const nowSec = Math.floor(
      new Date("2026-11-23T01:00:00Z").getTime() / 1000,
    );
    const expiredSec = nowSec - 600;
    const futureSec = nowSec + 5 * 86400;

    const freshMtime = new Date((nowSec - 60) * 1000);
    // 默认实例未到期，仅用于保持默认目录存在。
    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    writeFileSync(
      aliceQuota,
      [
        `gemini_5h\t10\t${futureSec}`,
        `gemini_weekly\t10\t${futureSec}`,
        `3p_5h\t10\t${futureSec}`,
        `3p_weekly\t10\t${futureSec}`,
      ].join("\n") + "\n",
    );
    utimesSync(aliceQuota, freshMtime, freshMtime);
    // work 实例有真实普通文件令牌，且 gemini_weekly 已到期。
    const bobQuota = join(sb.statuslineDir, "quota-bob.tsv");
    writeFileSync(
      bobQuota,
      [
        `gemini_5h\t10\t${futureSec}`,
        `gemini_weekly\t100\t${expiredSec}`,
        `3p_5h\t10\t${futureSec}`,
        `3p_weekly\t10\t${futureSec}`,
      ].join("\n") + "\n",
    );
    utimesSync(bobQuota, freshMtime, freshMtime);

    // 新增两个非法令牌的额外目录：软链令牌与目录型令牌。
    const geminiDir = join(sb.defaultAppData, "..");
    const symlinkAppDir = join(geminiDir, "antigravity-cli-symlinked");
    const dirTokenAppDir = join(geminiDir, "antigravity-cli-dirtoken");
    const externalToken = join(sb.root, "external-token.json");
    writeFileSync(
      externalToken,
      JSON.stringify({ id_token_email: "symlinked@example.com" }),
    );
    mkdirSync(join(symlinkAppDir, "conversations"), { recursive: true });
    symlinkSync(externalToken, join(symlinkAppDir, "antigravity-oauth-token"));
    mkdirSync(join(dirTokenAppDir, "conversations"), { recursive: true });
    mkdirSync(join(dirTokenAppDir, "antigravity-oauth-token"), {
      recursive: true,
    });
    writeFileSync(
      join(sb.statuslineDir, "current-account-dirtoken"),
      "dirtoken\n",
    );
    writeFileSync(
      join(sb.statuslineDir, "quota-dirtoken.tsv"),
      `gemini_weekly\t100\t${expiredSec}\n`,
    );
    utimesSync(
      join(sb.statuslineDir, "quota-dirtoken.tsv"),
      freshMtime,
      freshMtime,
    );
    writeFileSync(
      join(sb.statuslineDir, "quota-symlinked.tsv"),
      `gemini_weekly\t100\t${expiredSec}\n`,
    );
    utimesSync(
      join(sb.statuslineDir, "quota-symlinked.tsv"),
      freshMtime,
      freshMtime,
    );

    const calls: string[][] = [];
    const runner: CommandRunner = async (argv) => {
      calls.push(argv);
      // 模拟在 work 预热 prompt 执行期间，令牌文件被移除。
      if (argv.includes("antigravity-cli-work") && !argv.includes("usage")) {
        rmSync(join(sb.workAppData, "antigravity-oauth-token"), {
          force: true,
        });
        return { exitCode: 0, stdout: "ok\n", logText: "" };
      }
      return { exitCode: 0, stdout: "", logText: "" };
    };

    const report = await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      runner,
    });

    // 非法令牌目录完全不被发现或调用。
    expect(
      calls.some(
        (argv) =>
          argv.includes("antigravity-cli-symlinked") ||
          argv.includes("antigravity-cli-dirtoken"),
      ),
    ).toBe(false);
    // work 只调用了一次 prompt；由于 prompt 期间令牌被删，紧随其后的 /usage 被拦截未调用。
    const workCalls = calls.filter((argv) =>
      argv.includes("antigravity-cli-work"),
    );
    expect(workCalls).toHaveLength(1);
    expect(workCalls[0]!.includes("usage")).toBe(false);
    const bobAction = report.actions.find((a) => a.key === "agy:bob:gemini");
    expect(bobAction?.succeeded).toBe(true);
    expect(bobAction?.refreshedQuota).toBe(false);
  });

  test("defaults to expiration-only mode (no idle /usage polling), skips active CLI, and supports refreshAfterWarmup: false", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const staleMtime = new Date((nowSec - 7200) * 1000);

    // alice 缓存非常陈旧但未到期；bob 缓存已到期；默认 idleUsageRefresh=false 不应触发任何只读 /usage
    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    writeFileSync(
      aliceQuota,
      `gemini_weekly\t10\t${nowSec + 86_400}\n3p_weekly\t10\t${nowSec + 86_400}\n`,
    );
    utimesSync(aliceQuota, staleMtime, staleMtime);

    const bobQuota = join(sb.statuslineDir, "quota-bob.tsv");
    writeFileSync(
      bobQuota,
      `gemini_weekly\t90\t${nowSec - 60}\n3p_weekly\t10\t${nowSec + 86_400}\n`,
    );
    utimesSync(bobQuota, staleMtime, staleMtime);

    // 让 bob 处于交互式 CLI 活跃（最近 5 分钟内写了 cli-*.log）
    const workLogDir = join(
      sb.root,
      "home",
      ".gemini",
      "antigravity-cli-work",
      "log",
    );
    mkdirSync(workLogDir, { recursive: true });
    const cliLog = join(workLogDir, "cli-1.log");
    writeFileSync(cliLog, "active\n");
    const activeTime = new Date((nowSec - 5 * 60) * 1000);
    utimesSync(cliLog, activeTime, activeTime);

    const calls: string[][] = [];
    const runner: CommandRunner = async (argv) => {
      calls.push(argv);
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    const first = await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      runner,
    });
    expect(first.refreshedAgyAccounts).toEqual([]);
    expect(first.skippedActiveCli).toEqual(["bob"]);
    expect(first.actions).toEqual([]);
    expect(calls).toHaveLength(0);

    // 较新的 acp-server-*.log 说明已切到无头 ACP，恢复允许预热；同时配置 refreshAfterWarmup: false
    const acpLog = join(workLogDir, "acp-server-1.log");
    writeFileSync(acpLog, "acp\n");
    const newerTime = new Date((nowSec - 60) * 1000);
    utimesSync(acpLog, newerTime, newerTime);
    writeFileSync(
      join(sb.stateDir, "config.json"),
      JSON.stringify({
        refreshAfterWarmup: false,
      }),
    );

    const second = await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      runner,
    });
    expect(second.skippedActiveCli).toEqual([]);
    expect(second.actions).toHaveLength(1);
    expect(second.actions[0]).toMatchObject({
      key: "agy:bob:gemini",
      succeeded: true,
      refreshedQuota: false,
    });
    // 仅发了一次模型预热，未紧跟 agy usage --json
    expect(calls).toHaveLength(1);
    expect(calls[0]!.includes("usage")).toBe(false);

    // 下一轮即便 TSV 还没更新，state.handled 已记录，不会重复预热
    const third = await runWarmup(sb.env, {
      now: () => new Date((nowSec + 60) * 1000),
      runner,
    });
    expect(third.actions).toHaveLength(0);
    expect(third.skippedHandled).toContain("agy:bob:gemini");
    expect(calls).toHaveLength(1);
  });

  test("honors excludedDirs from env, parent collector config, and supports agy:default rule", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const freshMtime = new Date((nowSec - 60) * 1000);

    for (const name of ["quota-alice.tsv", "quota-bob.tsv"]) {
      const file = join(sb.statuslineDir, name);
      writeFileSync(file, `gemini_weekly\t90\t${nowSec - 60}\n`);
      utimesSync(file, freshMtime, freshMtime);
    }
    writeCodexRollout(join(sb.codexSessions, "rollout-1.jsonl"), {
      timestamp: new Date((nowSec - 10) * 1000).toISOString(),
      fiveHourReset: nowSec + 3600,
      sevenDayReset: nowSec - 60,
    });

    const calls: string[][] = [];
    const runner: CommandRunner = async (argv) => {
      calls.push(argv);
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    // 通过 METERLEAF_EXCLUDED_DIRS_JSON 排除 work 与 codex，并用 agy:default 关闭默认实例
    const workDir = join(sb.root, "home", ".gemini", "antigravity-cli-work");
    const codexDir = join(sb.root, "home", ".codex");
    writeFileSync(
      join(sb.stateDir, "config.json"),
      JSON.stringify({
        accounts: { "agy:default": { enabled: false } },
      }),
    );

    const r1 = await runWarmup(
      {
        ...sb.env,
        METERLEAF_EXCLUDED_DIRS_JSON: JSON.stringify([workDir, codexDir]),
      },
      { now: () => new Date(nowSec * 1000), runner },
    );
    expect(r1.checkedAgyAccounts).toEqual([]);
    expect(r1.checkedCodex).toBe(false);
    expect(r1.actions).toHaveLength(0);
    expect(calls).toHaveLength(0);

    // 不设 METERLEAF_EXCLUDED_DIRS_JSON 时，自动从上级采集器 config.json 继承 excludedDirs
    const collectorDataDir = join(sb.root, "collector-data");
    const nestedStateDir = join(collectorDataDir, "tasks", "quota-warmup");
    mkdirSync(nestedStateDir, { recursive: true });
    writeFileSync(
      join(collectorDataDir, "config.json"),
      JSON.stringify({ excludedDirs: [workDir] }),
    );
    const r2 = await runWarmup(
      { ...sb.env, METERLEAF_TASK_STATE_DIR: nestedStateDir },
      { dryRun: true, now: () => new Date(nowSec * 1000), runner },
    );
    expect(r2.checkedAgyAccounts).toEqual(["alice"]);
    expect(r2.checkedCodex).toBe(true);
    expect(r2.actions.map((a) => a.key)).toEqual([
      "agy:alice:gemini",
      "codex:default",
    ]);
  });

  test("supports custom models config and extends unopened cooldown to 90m when refreshAfterWarmup is false", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const aliceQuota = join(sb.statuslineDir, "quota-alice.tsv");
    writeFileSync(aliceQuota, "3p_weekly\t0\t0\n");
    writeFileSync(
      join(sb.stateDir, "config.json"),
      JSON.stringify({
        refreshAfterWarmup: false,
        models: {
          "3p": ["claude-sonnet-5-5-medium"],
        },
      }),
    );

    const calls: string[][] = [];
    const runner: CommandRunner = async (argv) => {
      calls.push(argv);
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    const first = await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      runner,
    });
    expect(first.actions).toHaveLength(1);
    expect(first.actions[0]!.model).toBe("claude-sonnet-5-5-medium");
    expect(calls).toHaveLength(1);

    // 45 分钟后（超过普通 30 分钟冷却，但仍在无刷新 90 分钟冷却期内）：不重复预热
    const mid = await runWarmup(sb.env, {
      now: () => new Date((nowSec + 45 * 60) * 1000),
      runner,
    });
    expect(mid.actions).toHaveLength(0);
    expect(mid.skippedHandled).toContain("agy:alice:3p");

    // 90 分钟后若 TSV 仍为 0\t0 才允许再次重试
    const after = await runWarmup(sb.env, {
      now: () => new Date((nowSec + 90 * 60) * 1000),
      runner,
    });
    expect(after.actions).toHaveLength(1);
  });

  test("reads newer Codex rate limits from archived_sessions and works when only archived_sessions exists", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const codexHome = join(sb.root, "home", ".codex");
    const archivedDir = join(codexHome, "archived_sessions");
    mkdirSync(archivedDir, { recursive: true });

    // sessions 中的旧会话 5h 窗口已到期，但 archived_sessions 中有更新的会话显示新 5h 窗口尚未到期
    const stalePath = join(sb.codexSessions, "rollout-stale.jsonl");
    writeCodexRollout(stalePath, {
      timestamp: new Date((nowSec - 7200) * 1000).toISOString(),
      fiveHourReset: nowSec - 600,
      sevenDayReset: nowSec + 500_000,
    });
    const staleTime = new Date((nowSec - 7200) * 1000);
    utimesSync(stalePath, staleTime, staleTime);

    const archivedPath = join(archivedDir, "rollout-archived.jsonl");
    writeCodexRollout(archivedPath, {
      timestamp: new Date((nowSec - 300) * 1000).toISOString(),
      fiveHourReset: nowSec + 14_400,
      sevenDayReset: nowSec + 500_000,
    });
    const freshTime = new Date((nowSec - 300) * 1000);
    utimesSync(archivedPath, freshTime, freshTime);

    const calls: string[][] = [];
    const runner: CommandRunner = async (argv) => {
      calls.push(argv);
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    const activeReport = await runWarmup(sb.env, {
      includeCodex5h: true,
      now: () => new Date(nowSec * 1000),
      runner,
    });
    expect(activeReport.checkedCodex).toBe(true);
    expect(activeReport.actions).toHaveLength(0);
    expect(calls).toHaveLength(0);

    // 仅存在 archived_sessions 且窗口已到期时，仍可正常识别并触发预热
    rmSync(join(codexHome, "sessions"), { recursive: true, force: true });
    writeCodexRollout(archivedPath, {
      timestamp: new Date((nowSec - 18_600) * 1000).toISOString(),
      fiveHourReset: nowSec - 60,
      sevenDayReset: nowSec + 500_000,
    });
    const limits = readLatestCodexLimits(codexHome);
    expect(limits?.windows.get("five-hour")?.resetEpoch).toBe(nowSec - 60);

    const expiredReport = await runWarmup(sb.env, {
      includeCodex5h: true,
      now: () => new Date(nowSec * 1000),
      runner,
    });
    expect(expiredReport.checkedCodex).toBe(true);
    expect(expiredReport.actions.map((a) => [a.key, a.windows])).toEqual([
      ["codex:default", ["five-hour"]],
    ]);
  });

  test("discovers and warms extra AGY profile signed in with antigravity-oauth-token-unified", async () => {
    const sb = createSandbox();
    const nowSec = 1_800_000_000;
    const expiredSec = nowSec - 600;
    const freshMtime = new Date((nowSec - 120) * 1000);

    // 移除旧文件名，仅保留新版 antigravity-oauth-token-unified
    rmSync(join(sb.workAppData, "antigravity-oauth-token"), { force: true });
    writeFileSync(
      join(sb.workAppData, "antigravity-oauth-token-unified"),
      JSON.stringify({
        auth_method: "consumer",
        unified: true,
        id_token_email: "bob@example.com",
      }),
    );
    writeFileSync(
      join(sb.statuslineDir, "quota-bob.tsv"),
      `gemini_weekly\t100\t${expiredSec}\n`,
    );
    utimesSync(join(sb.statuslineDir, "quota-bob.tsv"), freshMtime, freshMtime);

    const calls: string[][] = [];
    const runner: CommandRunner = async (argv) => {
      calls.push(argv);
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    const report = await runWarmup(sb.env, {
      now: () => new Date(nowSec * 1000),
      runner,
    });
    expect(calls.some((argv) => argv.includes("antigravity-cli-work"))).toBe(
      true,
    );
    expect(
      report.actions.find((a) => a.key === "agy:bob:gemini")?.succeeded,
    ).toBe(true);
  });

  test("defers expired targets across ticks using persistent warmupJitterMinutes without consuming maxPerRound", async () => {
    const sb = createSandbox();
    const resetSec = 1_800_000_000;
    const freshMtime = new Date((resetSec - 120) * 1000);

    // alice 与 bob 的周窗口同时在 resetSec 到期，配置 10 分钟随机延迟且每轮最多 1 个 AGY 账号。
    writeFileSync(
      join(sb.statuslineDir, "quota-alice.tsv"),
      `gemini_weekly\t100\t${resetSec}\n`,
    );
    utimesSync(
      join(sb.statuslineDir, "quota-alice.tsv"),
      freshMtime,
      freshMtime,
    );
    writeFileSync(
      join(sb.statuslineDir, "quota-bob.tsv"),
      `gemini_weekly\t100\t${resetSec}\n`,
    );
    utimesSync(join(sb.statuslineDir, "quota-bob.tsv"), freshMtime, freshMtime);
    writeFileSync(
      join(sb.stateDir, "config.json"),
      JSON.stringify({
        maxPerRound: 1,
        refreshAfterWarmup: false,
        warmupJitterMinutes: 10,
      }),
    );

    const calls: string[][] = [];
    const runner: CommandRunner = async (argv) => {
      calls.push(argv);
      return { exitCode: 0, stdout: "ok\n", logText: "" };
    };

    // 第 1 次检查（到期后 180 秒）：alice 随机到 +480s（未到），bob 随机到 +120s（已到），
    // alice 等待抖动不占 maxPerRound，bob 立即在本轮完成预热。
    const rolls = [0.8, 0.2];
    const random = () => rolls.shift() ?? 0.5;
    const first = await runWarmup(sb.env, {
      now: () => new Date((resetSec + 180) * 1000),
      random,
      runner,
    });
    expect(first.deferredJitter).toEqual(["agy:alice:gemini"]);
    expect(first.actions.map((a) => a.key)).toEqual(["agy:bob:gemini"]);

    // 第 2 次检查（到期后 360 秒）：alice 沿用已持久化的 +480s 触发时间，不重新掷骰。
    const second = await runWarmup(sb.env, {
      now: () => new Date((resetSec + 360) * 1000),
      random: () => 0.0,
      runner,
    });
    expect(second.deferredJitter).toEqual(["agy:alice:gemini"]);
    expect(second.actions).toHaveLength(0);

    // 第 3 次检查（到期后 500 秒 >= +480s）：alice 触发预热并清理 scheduledWarmupAt。
    const third = await runWarmup(sb.env, {
      now: () => new Date((resetSec + 500) * 1000),
      random: () => 0.99,
      runner,
    });
    expect(third.deferredJitter).toEqual([]);
    expect(third.actions.map((a) => a.key)).toEqual(["agy:alice:gemini"]);
    const saved = JSON.parse(
      readFileSync(join(sb.stateDir, "state.json"), "utf8"),
    ) as { scheduledWarmupAt?: Record<string, unknown> };
    expect(saved.scheduledWarmupAt).toEqual({});
  });
});
