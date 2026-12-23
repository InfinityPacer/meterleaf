#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  agyInstanceAccounts,
  hasPendingAgyRefresh,
  inspectExplicitAgyOutOfScope,
  isAgyExplicitScope,
  maybeRefreshAgyQuota,
  readAgy,
  type AgyReaderReport,
  type AgyReaderSources,
} from "./agy";
import { readClaudeJson } from "./claude-code/account";
import {
  readCredentialText,
  readCredentialVersion,
} from "./claude-code/credential";
import { readStatuslineCache } from "./claude-code/statusline-cache";
import {
  collect,
  discoverClaudeProfiles,
  type CollectReport,
  type ProfileReport,
} from "./collect";
import {
  DEFAULT_CHANNEL_ACCOUNTS,
  effectiveChannelAccounts,
} from "./channel-accounts";
import {
  COMMAND_CODE_STATUS_META,
  commandCodeStatusText,
  markCommandCodeStorageError,
  maybeRefreshCommandCodeQuota,
} from "./commandcode";
import { readCodex, type CodexReaderSources } from "./codex";
import {
  applyConfigPatch,
  configContentVersion,
  DEFAULT_OTEL_RELAY_PORT,
  defaultSourceId,
  generateKey,
  inspectConfig,
  isLoopback,
  keyDigest,
  loadConfig,
  normalizeServer,
  sanitizeConfigForUi,
  saveConfig,
  SOURCE_START,
  type CollectorConfig,
  type CollectorConfigPatch,
} from "./config";
import { isPathExcluded } from "./excluded-dirs";
import {
  appBundleOf,
  appendLog,
  installLaunchd,
  legacyAgents,
  removeLegacy,
  OTEL_RELAY_LABEL,
  otelRelayProgramArguments,
  restartOtelRelayService,
  SERVICE_AGENTS,
  SERVICE_LABEL,
  serviceStatus,
  syncProgramArguments,
  uninstallLaunchd,
  type LegacyAgent,
} from "./launchd";
import {
  clearRegistrationRecord,
  ensureServices,
  isInstalledBundle,
  registerAndRecord,
  registrationRecordPath,
  serviceNeedsRepair,
  serviceOps,
  type ServiceOps,
} from "./service-registration";
import { acquireLock } from "./lock";
import type { OpenCodeReaderSources } from "./opencode";
import { readOpenCode } from "./opencode";
import { ompLoginAccounts, readOmp, type OmpReaderSources } from "./omp";
import { startOtelRelay, type OtelRelay } from "./otel-relay";
import { resolvePaths, type CollectorPaths } from "./paths";
import { COLLECTOR_VERSION, pushOutbox } from "./push";
import {
  QUOTA_SUMMARY_FILE,
  fetchQuotaSummary,
  localLogins,
  readExistingClaudeQuotaSummaryLogins,
  refreshClaudeQuotaSummaryLogins,
  resolveExclusiveClaudeLogins,
  writeQuotaSummary,
} from "./quota-summary";
import {
  COLLECTOR_ACCOUNT_DISPLAY_PATH,
  QUOTA_SUMMARY_PATH,
  type AttributionIssues,
} from "../shared/quota-summary";
import type { SourceReaderReport } from "./sources";
import { CollectorState, type UsageTotals } from "./state";
import {
  emptyPendingCounts,
  emptyTrackedFiles,
  readSyncStatus,
  SYNC_STATUS_FILE,
  SYNC_STATUS_SCHEMA_VERSION,
  writeSyncStatus,
  type SyncStatusOutcome,
  type SyncStatusSnapshot,
} from "./sync-status";
import {
  checkExecutable,
  DEFAULT_TASK_EVERY_MINUTES,
  DEFAULT_TASK_TIMEOUT_SECONDS,
  describeResult,
  lastTaskResult,
  recordTaskResult,
  runDueTasks,
  runTask,
  taskSchema,
  taskSucceeded,
  type CollectorTask,
} from "./tasks";

const help = `Meterleaf Collector ${COLLECTOR_VERSION}
读取本机 Claude Code、Codex、OpenCode、Antigravity 与 omp 的本地用量记录，推送到 Meterleaf 账本。

用法: meterleaf-collector <命令> [选项]

命令:
  init --server <url> [--source-id <id>] [--force]
                      生成写入密钥与配置，并输出服务端需要添加的密钥摘要
  server <url>        更换服务地址，写入密钥与来源 ID 保持不变
  bind-history        声明首次观察之前的历史用量属于当前登录账户
  statusline-cache <path>|off
                      （可选）读取状态栏脚本写出的额度缓存 TSV，获得比 .claude.json 更新的额度
  claude-profiles <configDir>[=<statuslineCache>] ... | off
                      登记同一台电脑上其他 Claude 账户的 CLAUDE_CONFIG_DIR，
                      读取各自的账户、套餐与额度；off 清除
  otel-headers        直连服务端时输出 otelHeadersHelper 所需的鉴权请求头（JSON 一行）；
                      推荐改用 otel-relay，直连配置仍然可用
  otel-relay          在 127.0.0.1:4319 常驻接收 Claude Code 的 OTEL 日志并排队，
                      由 sync 随用量一起推送；后台任务会自动启动
  scan [--json]       只在本地解析并汇总，不联网、不改变同步进度
  sync                增量采集并推送，再运行到期的额外任务；供后台任务每分钟运行，
                      已有实例运行时直接退出
  tasks [list]        列出额外任务及最近一次结果
  tasks add <name> [--every <分钟>] [--timeout <秒>] [--force] -- <绝对路径> [参数...]
                      登记额外任务，默认每 ${DEFAULT_TASK_EVERY_MINUTES} 分钟运行一次、限时 ${DEFAULT_TASK_TIMEOUT_SECONDS} 秒；--force 覆盖同名任务
  tasks remove <name> 删除额外任务
  tasks run <name>    立即运行一次额外任务并显示输出
  status              查看同步进度、待发送数量与最近结果（不显示密钥）
  install-launchd     安装 macOS 后台任务：每分钟低优先级运行 sync，并常驻运行 OTEL 中继
                      从 Meterleaf.app 运行时以应用身份注册，登录项中显示 Meterleaf
  uninstall-launchd   停止并删除 macOS 后台任务

通用选项:
  --claude-json <path>  指定 .claude.json 位置（默认 ~/.claude.json，也可用 METERLEAF_CLAUDE_JSON）
  --log                 输出追加到数据目录 logs 下的日志文件，供后台任务使用

对 Claude Code 的保证:
  - 只以只读方式打开 ~/.claude/projects 下的 JSONL，以及默认目录和已登记额外账户
    目录中的 .claude.json。不在 Claude Code 目录内写入、改名、加锁或修改权限，
    也不改设置、hooks 或状态栏。
  - 只在登录凭据（macOS 钥匙串或 .credentials.json）被改写或登录账户变化时读取，
    只取订阅类型和速率档位。OAuth 令牌不解析、不保存、不上传，不调用任何
    Anthropic 接口。
  - 只上传计量数字、模型、时间、套餐、账户 UUID 与会话 ID（开启 OTEL 转发时另有请求 ID
    与组织 UUID）；不上传对话内容、工具输出、文件路径、工作目录、Git 分支、邮箱、
    显示名或组织名。

对 Codex、OpenCode、Antigravity 与 omp 的保证:
  - 只以只读方式打开 ~/.codex（或 CODEX_HOME）下的会话记录、OpenCode 本地数据库
    ~/.local/share/opencode/opencode.db、Antigravity 默认与额外实例会话库
    ~/.gemini/antigravity-cli*/conversations/*.db 以及 omp 会话记录
    ~/.omp/agent/sessions 与账号库 ~/.omp/agent/agent.db。不修改这些原文件。
  - Antigravity 后台额度刷新默认关闭，采集器只读取本地会话库与状态栏额度缓存。
    在 config.json 设 "agy": { "quotaRefresh": true } 后，sync 才会在发现新的
    Antigravity 用量时按需运行本机 agy usage --json 刷新 ~/.cache/agy-statusline
    （单账号按 50–75 分钟随机冷却、单轮最多刷 1 个账号、
    交互式 CLI 活跃时自动跳过，不探测闲置账号的缺失缓存或过期窗口，也不顺带运行 agy acp）。
    除下文的 Command Code 额度外，采集器本身不调用任何上游接口，scan 绝不触发。
  - 只上传计量数字、模型、推理档位、时间、套餐和账户标识（Google 账号用邮箱前缀）。
    识别账号时会读取 Antigravity 令牌文件或日志、omp 账号库里的邮箱，会话记录按行解析时
    正文也会进入内存，但令牌、完整邮箱、消息内容、会话标识与路径都不上传。
  - 新来源只上传发生时间不早于 ${SOURCE_START.slice(0, 10)} 的记录，更早的历史在读取时丢弃。
  - 以上保证只针对采集器本身。用 tasks add 登记的额外任务由登记者负责，
    采集器只按时运行它们，不检查它们读写什么。

Command Code 额度（默认启用）:
  - sync 在检测到本地凭据（COMMAND_CODE_API_KEY、COMMANDCODE_API_KEY，或 ~/.commandcode、
    ~/.pi/agent、~/.omp/agent 下的 auth.json）时，即使没有新的 omp 用量，也会至少间隔 4 分钟
    以 Bearer 凭据向 https://api.commandcode.ai 读取一次只读额度。凭据文件只读，不改写。
  - 只上传额度百分比、重置时间、套餐与组织的单向摘要；登录名、组织 ID 与凭据不上传。
  - 在 config.json 设 "commandcode": { "enabled": false } 停用；scan 与 status 从不联网。

数据目录: $METERLEAF_COLLECTOR_HOME，默认 ~/Library/Application Support/Meterleaf Collector
`;

const integer = new Intl.NumberFormat("en-US");

function format(value: number): string {
  return integer.format(value);
}

function shortId(id: string): string {
  return id === "unattributed" ? id : `${id.slice(0, 8)}…`;
}

/** 任何会重新归属事件的命令都必须带上模型映射，否则映射账户的用量会被改归「其他模型」。 */
function openState(paths: CollectorPaths): CollectorState {
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  const state = new CollectorState(paths.stateFile);
  state.setModelAccounts(loadConfig(paths.configFile)?.modelAccounts ?? []);
  return state;
}

function printTotals(totals: UsageTotals[]) {
  const sum = totals.reduce(
    (acc, row) => ({
      events: acc.events + row.events,
      input: acc.input + row.input,
      output: acc.output + row.output,
      cacheRead: acc.cacheRead + row.cacheRead,
      cacheWrite: acc.cacheWrite + row.cacheWrite,
      reasoning: acc.reasoning + row.reasoning,
    }),
    {
      events: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    },
  );
  const rows = [
    ...totals.map((row) => ({ ...row, label: row.model })),
    { ...sum, label: "合计" },
  ];
  console.log(
    ["模型", "事件", "输入", "输出", "缓存读取", "缓存写入", "四桶合计"].join(
      "\t",
    ),
  );
  for (const row of rows) {
    console.log(
      [
        row.label,
        format(row.events),
        format(row.input),
        format(row.output),
        format(row.cacheRead),
        format(row.cacheWrite),
        format(row.input + row.output + row.cacheRead + row.cacheWrite),
      ].join("\t"),
    );
  }
}

/** 额度与额外账户的异常合成一行；没有异常时为空字符串。 */
function quotaIssueText(report: CollectReport) {
  const profileIssues = report.profiles.flatMap((profile) => {
    if (profile.skipped)
      return [`额外账户 ${profile.configDir}: ${profile.skipped}`];
    return [
      profile.quotaSkipped &&
        `额外账户 ${profile.configDir} 额度: ${profile.quotaSkipped}`,
      profile.statuslineQuotaSkipped &&
        `额外账户 ${profile.configDir} 状态栏额度: ${profile.statuslineQuotaSkipped}`,
      profile.statuslineIgnoredLines > 0 &&
        `额外账户 ${profile.configDir} 状态栏额度: 忽略 ${profile.statuslineIgnoredLines} 行`,
    ].filter(Boolean);
  });
  return [
    report.quotaSkipped && `额度: ${report.quotaSkipped}`,
    report.statuslineQuotaSkipped &&
      `状态栏额度: ${report.statuslineQuotaSkipped}`,
    report.statuslineIgnoredLines > 0 &&
      `状态栏额度: 忽略 ${report.statuslineIgnoredLines} 行无法识别的内容`,
    ...profileIssues,
  ]
    .filter(Boolean)
    .join("；");
}

/** scan 与 status 共用的额外账户摘要；只说明账户、套餐与额度是否读到。 */
function profileSummary(profile: {
  configDir: string;
  skipped?: string | null;
  accountUuid?: string | null;
  plan?: string | null;
  credentialPlanPending?: boolean;
  pendingPlan?: string | null;
  quotaRecorded?: boolean;
  quotaSkipped?: string | null;
  statuslineQuotaRecorded?: boolean;
  statuslineQuotaSkipped?: string | null;
}) {
  if (profile.skipped) return `${profile.configDir}: ${profile.skipped}`;
  const parts = [
    `账户 ${profile.accountUuid ? shortId(profile.accountUuid) : "未知"}`,
    `套餐 ${profile.plan ?? "未识别"}`,
  ];
  if (profile.credentialPlanPending)
    parts.push(
      `凭据套餐待确认${profile.pendingPlan ? `（${profile.pendingPlan}）` : ""}`,
    );
  if (profile.quotaSkipped) parts.push(`额度: ${profile.quotaSkipped}`);
  else if (profile.quotaRecorded) parts.push("额度已记录");
  if (profile.statuslineQuotaSkipped)
    parts.push(`状态栏额度: ${profile.statuslineQuotaSkipped}`);
  else if (profile.statuslineQuotaRecorded) parts.push("状态栏额度已记录");
  return `${profile.configDir}: ${parts.join("，")}`;
}

function printReport(report: CollectReport) {
  console.log(
    `文件 ${format(report.files)}（读取 ${format(report.filesRead)}，重读 ${format(report.rewound)}），` +
      `行 ${format(report.lines)}，损坏行 ${format(report.malformed)}，合成行 ${format(report.synthetic)}，` +
      `读取 ${format(report.bytesRead)} 字节`,
  );
}

function runInit(paths: CollectorPaths, values: Record<string, unknown>) {
  const server = values.server;
  if (typeof server !== "string") {
    throw new Error(
      `缺少 --server。例如: meterleaf-collector init --server https://meterleaf.example.com --source-id ${defaultSourceId()}`,
    );
  }
  const existing = loadConfig(paths.configFile);
  if (existing && values.force !== true) {
    throw new Error(
      `已存在配置 ${paths.configFile}。重新生成会使旧密钥失效，确认后加 --force`,
    );
  }
  const normalized = normalizeServer(server);
  const sourceId =
    typeof values["source-id"] === "string"
      ? values["source-id"]
      : defaultSourceId();
  const key = generateKey();
  saveConfig(
    paths.dataDir,
    paths.configFile,
    { server: normalized, sourceId, key, createdAt: new Date().toISOString() },
    existing !== null,
  );
  console.log(`已创建配置 ${paths.configFile}（仅当前用户可读）`);
  console.log(`来源 ID: ${sourceId}`);
  console.log(`服务地址: ${normalized}`);
  if (normalized.startsWith("http:") && !isLoopback(normalized)) {
    console.log("警告: 服务地址未使用 HTTPS，写入密钥与用量将以明文传输。");
  }
  console.log("");
  console.log(
    "请让 Meterleaf 管理员在服务端环境变量中加入下面这一项，然后重启服务:",
  );
  console.log(`  METERLEAF_INGEST_KEYS=${sourceId}:${keyDigest(key)}`);
  console.log(
    "这是写入密钥的 SHA-256 摘要，可以安全转交；完整密钥只保存在本机配置文件中。",
  );
  console.log("");
  console.log("下一步:");
  console.log("  meterleaf-collector scan            先在本地核对解析结果");
  console.log(
    "  meterleaf-collector bind-history    （可选）把首次运行前的历史归属到当前账户",
  );
  console.log("  meterleaf-collector sync            推送一次");
  console.log("  meterleaf-collector install-launchd 安装每分钟运行的后台任务");
}

/** 只换服务地址，写入密钥与来源 ID 不变，服务端无需改配置。 */
function runServer(paths: CollectorPaths, value: string | undefined) {
  const config = loadConfig(paths.configFile);
  if (!config) {
    console.error("尚未初始化，请先运行 meterleaf-collector init");
    return 2;
  }
  if (!value) {
    console.error(
      `用法: meterleaf-collector server <url>\n当前: ${config.server}`,
    );
    return 2;
  }
  const normalized = normalizeServer(value);
  saveConfig(
    paths.dataDir,
    paths.configFile,
    { ...config, server: normalized },
    true,
  );
  console.log(`服务地址: ${config.server} → ${normalized}`);
  if (normalized.startsWith("http:") && !isLoopback(normalized)) {
    console.log("警告: 服务地址未使用 HTTPS，写入密钥与用量将以明文传输。");
  }
  console.log(
    "写入密钥不变。运行 meterleaf-collector sync 确认新地址可以推送。",
  );
  return 0;
}

/** 用本机配置里的密钥验证指定或当前服务地址的连通性与鉴权；明文密钥不出 CLI。 */
async function runServerTest(
  paths: CollectorPaths,
  candidateUrl: string | undefined,
  json: boolean,
): Promise<number> {
  const inspected = inspectConfig(paths.configFile);
  const emit = (payload: {
    ok: boolean;
    server?: string;
    httpStatus?: number | null;
    latencyMs?: number;
    error?: string;
  }) => {
    if (json) {
      console.log(JSON.stringify(payload));
    } else if (payload.ok) {
      console.log(
        `连通正常: ${payload.server}（HTTP ${payload.httpStatus}，${payload.latencyMs} ms）`,
      );
    } else {
      console.error(`连通失败: ${payload.error ?? "未知错误"}`);
    }
    return payload.ok ? 0 : 1;
  };
  if (!inspected.ok) {
    return emit({ ok: false, error: inspected.error });
  }
  let target: string;
  try {
    target = candidateUrl
      ? normalizeServer(candidateUrl)
      : inspected.config.server;
  } catch (error) {
    return emit({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const started = Date.now();
  try {
    const response = await fetch(`${target}${QUOTA_SUMMARY_PATH}`, {
      headers: { authorization: `Bearer ${inspected.config.key}` },
      signal: AbortSignal.timeout(10_000),
    });
    const latencyMs = Date.now() - started;
    if (response.status === 200 || response.status === 202) {
      return emit({
        ok: true,
        server: target,
        httpStatus: response.status,
        latencyMs,
      });
    }
    if (response.status === 401 || response.status === 403) {
      return emit({
        ok: false,
        server: target,
        httpStatus: response.status,
        latencyMs,
        error: `鉴权失败（HTTP ${response.status}），请确认服务端 METERLEAF_INGEST_KEYS 与本机摘要一致`,
      });
    }
    return emit({
      ok: false,
      server: target,
      httpStatus: response.status,
      latencyMs,
      error: `服务端返回 HTTP ${response.status}`,
    });
  } catch (error) {
    return emit({
      ok: false,
      server: target,
      httpStatus: null,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 经由采集器向服务端同步账户展示顺序与平台分组偏好，明文密钥不出 CLI，并同步更新本地 quota-summary.json。 */
async function runAccountDisplay(
  paths: CollectorPaths,
  values: {
    order?: string;
    grouping?: string;
    json?: boolean;
  },
): Promise<number> {
  const json = values.json === true;
  const emit = (payload: {
    ok: boolean;
    order?: string[];
    grouping?: boolean;
    error?: string;
  }) => {
    if (json) console.log(JSON.stringify(payload));
    else if (payload.ok) console.log("已同步账户展示偏好");
    else console.error(payload.error ?? "同步账户展示偏好失败");
    return payload.ok ? 0 : 1;
  };
  const inspected = inspectConfig(paths.configFile);
  if (!inspected.ok) return emit({ ok: false, error: inspected.error });

  const body: { order?: string[]; grouping?: boolean } = {};
  if (values.order !== undefined) {
    try {
      const parsed = JSON.parse(values.order) as unknown;
      if (
        !Array.isArray(parsed) ||
        !parsed.every((item) => typeof item === "string")
      ) {
        throw new Error("order 必须是字符串数组");
      }
      body.order = parsed;
    } catch (error) {
      return emit({
        ok: false,
        error: `无效的 --order: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  if (values.grouping !== undefined) {
    if (values.grouping === "true") body.grouping = true;
    else if (values.grouping === "false") body.grouping = false;
    else return emit({ ok: false, error: "--grouping 只能是 true 或 false" });
  }
  if (body.order === undefined && body.grouping === undefined) {
    return emit({ ok: false, error: "至少提供 --order 或 --grouping 之一" });
  }

  try {
    const response = await fetch(
      `${inspected.config.server}${COLLECTOR_ACCOUNT_DISPLAY_PATH}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${inspected.config.key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) {
      return emit({
        ok: false,
        error: `服务端返回 HTTP ${response.status}`,
      });
    }
    const result = (await response.json()) as {
      order?: string[];
      grouping?: boolean;
    };
    // 在与后台同步共用的运行锁保护下同步更新本地 quota-summary.json，避免覆盖并发同步刚写出的新额度。
    await patchLocalQuotaSummaryDisplay(paths, {
      order: result.order ?? body.order,
      grouping: result.grouping ?? body.grouping,
    });
    return emit({
      ok: true,
      order: result.order ?? body.order,
      grouping: result.grouping ?? body.grouping,
    });
  } catch (error) {
    return emit({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 持同步锁补丁本地 quota-summary.json 的展示顺序与分组；锁被长时间占用时放弃覆盖，留给正在运行的同步写回最新摘要。 */
export async function patchLocalQuotaSummaryDisplay(
  paths: Pick<CollectorPaths, "dataDir" | "lockFile">,
  patch: { order?: string[]; grouping?: boolean },
  options: { maxAttempts?: number; retryDelayMs?: number } = {},
): Promise<boolean> {
  const maxAttempts = options.maxAttempts ?? 40;
  const retryDelayMs = options.retryDelayMs ?? 50;
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  let release: (() => void) | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    release = acquireLock(paths.lockFile);
    if (release) break;
    await Bun.sleep(retryDelayMs);
  }
  if (!release) return false;
  try {
    const summaryPath = join(paths.dataDir, QUOTA_SUMMARY_FILE);
    const existing = JSON.parse(readFileSync(summaryPath, "utf8")) as {
      schemaVersion: 1;
      fetchedAt: string;
      logins: {
        claude: { configDir: string; account: string }[];
        agy: {
          appDataDir: string;
          profile: string | null;
          account: string;
        }[];
        codex: { channel: string; account: string }[];
      };
      summary: {
        schemaVersion: 1;
        asOf: string;
        order?: string[];
        grouping?: boolean;
        accounts: { id: string }[];
        [k: string]: unknown;
      };
    };
    if (existing?.schemaVersion === 1 && existing.summary?.accounts) {
      const nextOrder = patch.order ?? existing.summary.order;
      const nextGrouping = patch.grouping ?? existing.summary.grouping;
      if (nextOrder) {
        existing.summary.order = nextOrder;
        const rank = new Map(nextOrder.map((id, idx) => [id, idx]));
        existing.summary.accounts.sort(
          (a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity),
        );
      }
      if (nextGrouping !== undefined) {
        existing.summary.grouping = nextGrouping;
      }
      writeQuotaSummary(summaryPath, existing as never);
      return true;
    }
    return false;
  } catch {
    // 本地摘要暂不存在或解析失败不影响服务端保存成功。
    return false;
  } finally {
    release();
  }
}

/** 供原生设置窗口安全读写与校验 config.json；输出始终剥离明文写入密钥。 */
async function runConfigCommand(
  paths: CollectorPaths,
  args: string[],
  values: {
    json?: boolean;
    "expected-version"?: string;
    patch?: string;
  },
): Promise<number> {
  const action = args[0] ?? "get";
  const inspected = inspectConfig(paths.configFile);
  if (action === "get") {
    if (!inspected.ok) {
      console.log(
        JSON.stringify({
          ok: false,
          missing: inspected.missing,
          version: inspected.version,
          error: inspected.error,
          issues: inspected.issues,
        }),
      );
      return inspected.missing ? 2 : 1;
    }
    console.log(
      JSON.stringify({
        ok: true,
        version: inspected.version,
        config: sanitizeConfigForUi(inspected.config),
      }),
    );
    return 0;
  }
  if (action === "validate") {
    if (!inspected.ok) {
      console.log(
        JSON.stringify({
          ok: false,
          missing: inspected.missing,
          version: inspected.version,
          error: inspected.error,
          issues: inspected.issues,
        }),
      );
      return 1;
    }
    console.log(
      JSON.stringify({
        ok: true,
        version: inspected.version,
        issues: [],
      }),
    );
    return 0;
  }
  if (action === "set") {
    // 先收齐完整补丁再加锁重读与校验版本，避免等待 stdin 期间覆盖外部保存的更改。
    let rawPatch = values.patch;
    if (rawPatch === undefined) {
      rawPatch = await new Response(Bun.stdin.stream()).text();
    }
    let patch: CollectorConfigPatch;
    try {
      const parsed = JSON.parse(rawPatch) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("配置补丁必须是 JSON 对象");
      }
      patch = parsed as CollectorConfigPatch;
    } catch (error) {
      console.log(
        JSON.stringify({
          ok: false,
          error: `配置补丁格式无效: ${error instanceof Error ? error.message : String(error)}`,
        }),
      );
      return 2;
    }
    mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    const configLockPath = join(paths.dataDir, "config.lock");
    let releaseConfigLock: (() => void) | null = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      releaseConfigLock = acquireLock(configLockPath);
      if (releaseConfigLock) break;
      await Bun.sleep(50);
    }
    if (!releaseConfigLock) {
      console.log(
        JSON.stringify({
          ok: false,
          conflict: true,
          error: "配置正在被另一进程修改，请稍后重试",
        }),
      );
      return 1;
    }
    try {
      const current = inspectConfig(paths.configFile);
      if (!current.ok) {
        console.log(
          JSON.stringify({
            ok: false,
            missing: current.missing,
            error: current.error,
            issues: current.issues,
          }),
        );
        return 1;
      }
      const expected = values["expected-version"];
      if (expected && expected !== current.version) {
        console.log(
          JSON.stringify({
            ok: false,
            conflict: true,
            version: current.version,
            error: "配置文件已被外部修改，请重新加载后再保存",
          }),
        );
        return 1;
      }
      const merged = applyConfigPatch(current.config, patch);
      if (!merged.ok) {
        console.log(
          JSON.stringify({
            ok: false,
            error: merged.error,
            issues: merged.issues,
          }),
        );
        return 1;
      }
      const previousPort =
        current.config.otelRelay?.port ?? DEFAULT_OTEL_RELAY_PORT;
      const nextPort = merged.config.otelRelay?.port ?? DEFAULT_OTEL_RELAY_PORT;
      saveConfig(paths.dataDir, paths.configFile, merged.config, true);
      const savedRaw = readFileSync(paths.configFile, "utf8");
      const newVersion = configContentVersion(savedRaw);
      console.log(
        JSON.stringify({
          ok: true,
          version: newVersion,
          otelPortChanged: previousPort !== nextPort,
          config: sanitizeConfigForUi(merged.config),
        }),
      );
      return 0;
    } finally {
      releaseConfigLock();
    }
  }
  console.error(
    "用法: meterleaf-collector config get|validate|set [--expected-version <hash>] [--patch <json>]",
  );
  return 2;
}

function runStatuslineCache(paths: CollectorPaths, value: string | undefined) {
  const config = loadConfig(paths.configFile);
  if (!config) {
    console.error("尚未初始化，请先运行 meterleaf-collector init");
    return 2;
  }
  if (!value) {
    console.error(
      "用法: meterleaf-collector statusline-cache <绝对路径>|off\n" +
        `当前: ${config.statuslineCache ?? "未启用"}`,
    );
    return 2;
  }
  const next = { ...config };
  if (value === "off") {
    delete next.statuslineCache;
  } else {
    if (!isAbsolute(value)) {
      console.error("请提供绝对路径");
      return 2;
    }
    next.statuslineCache = value;
  }
  saveConfig(paths.dataDir, paths.configFile, next, true);
  if (value === "off") {
    console.log("已停用状态栏额度缓存。");
    return 0;
  }
  const cache = readStatuslineCache(value);
  console.log(`已启用状态栏额度缓存: ${value}`);
  console.log(
    cache
      ? `当前内容可读取，采样于 ${cache.sampledAt}。`
      : "警告: 文件暂不存在或格式无效，下次状态栏更新后再试。",
  );
  console.log(
    "每行为「窗口名<TAB>已用百分比<TAB>重置时间 Unix 秒」，窗口名为 five_hour 或 seven_day；采样时间取文件修改时间。",
  );
  return 0;
}

/**
 * 登记额外账户。每项是 CLAUDE_CONFIG_DIR 的绝对路径，可选用 `=` 接该账户的状态栏额度缓存。
 * 目录不能是默认 Claude 目录本身，否则会和默认账户重复读取同一份数据。
 */
function runClaudeProfiles(paths: CollectorPaths, args: string[]): number {
  const config = loadConfig(paths.configFile);
  if (!config) {
    console.error("尚未初始化，请先运行 meterleaf-collector init");
    return 2;
  }
  const current = (config.claudeProfiles ?? [])
    .map(
      (profile) =>
        `${profile.configDir}${
          profile.statuslineCache ? `=${profile.statuslineCache}` : ""
        }`,
    )
    .join(" ");
  if (args.length === 0) {
    console.error(
      "用法: meterleaf-collector claude-profiles <configDir>[=<statuslineCache>] ... | off\n" +
        `当前: ${current || "未配置"}`,
    );
    return 2;
  }
  const next = { ...config };
  if (args.length === 1 && args[0] === "off") {
    delete next.claudeProfiles;
  } else {
    // 默认目录取用户主目录下的 .claude，而不是当前 shell 的 CLAUDE_CONFIG_DIR：
    // 用户切换账户时可能在 shell 里先导出这个变量，后台任务仍以主目录为默认账户。
    const defaultDir = resolve(process.env.HOME || homedir(), ".claude");
    const profiles: NonNullable<CollectorConfig["claudeProfiles"]> = [];
    const seen = new Set<string>();
    for (const arg of args) {
      if (arg === "off") {
        console.error("off 只能单独使用");
        return 2;
      }
      const separator = arg.indexOf("=");
      const configDir = separator >= 0 ? arg.slice(0, separator) : arg;
      const statuslineCache =
        separator >= 0 ? arg.slice(separator + 1) : undefined;
      if (!isAbsolute(configDir)) {
        console.error(`请提供绝对路径: ${configDir}`);
        return 2;
      }
      if (resolve(configDir) === defaultDir) {
        console.error("额外账户不能使用默认 Claude 配置目录");
        return 2;
      }
      if (statuslineCache !== undefined && !isAbsolute(statuslineCache)) {
        console.error(`请提供额度缓存的绝对路径: ${statuslineCache}`);
        return 2;
      }
      const key = resolve(configDir);
      if (seen.has(key)) {
        console.error(`重复的配置目录: ${configDir}`);
        return 2;
      }
      seen.add(key);
      profiles.push({
        configDir,
        ...(statuslineCache ? { statuslineCache } : {}),
      });
    }
    if (profiles.length > 20) {
      console.error("最多登记 20 个额外账户");
      return 2;
    }
    next.claudeProfiles = profiles;
  }
  saveConfig(paths.dataDir, paths.configFile, next, true);
  if (args.length === 1 && args[0] === "off") {
    console.log("已清除额外 Claude 账户。");
    return 0;
  }
  console.log("已配置额外 Claude 账户:");
  for (const profile of next.claudeProfiles ?? []) {
    console.log(
      `  ${profile.configDir}${
        profile.statuslineCache
          ? `（状态栏额度: ${profile.statuslineCache}）`
          : ""
      }`,
    );
  }
  return 0;
}

/** Claude Code 的 otelHeadersHelper 直接读取这一行 JSON，不作为其他输出。 */
function runOtelHeaders(paths: CollectorPaths): number {
  const config = loadConfig(paths.configFile);
  if (!config) {
    console.error("尚未初始化，请先运行 meterleaf-collector init");
    return 2;
  }
  console.log(JSON.stringify({ Authorization: `Bearer ${config.key}` }));
  return 0;
}

/**
 * 常驻接收 Claude Code 的 OTEL 日志。只监听回环地址，不与 sync 争用同步锁；
 * 两个进程通过 WAL 和 busy_timeout 并发读写同一个状态库。
 */
async function runOtelRelay(paths: CollectorPaths): Promise<number> {
  const config = loadConfig(paths.configFile);
  if (!config) {
    console.error("尚未初始化，请先运行 meterleaf-collector init");
    return 2;
  }
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  const state = openState(paths);
  const port = config.otelRelay?.port ?? DEFAULT_OTEL_RELAY_PORT;
  let relay: OtelRelay;
  try {
    relay = startOtelRelay(state, { port });
  } catch (error) {
    state.close();
    const message = error instanceof Error ? error.message : String(error);
    const inUse =
      (error as { code?: unknown }).code === "EADDRINUSE" ||
      /in use|address already/i.test(message);
    console.error(
      inUse
        ? `无法启动 OTEL 本机中转: 127.0.0.1:${port} 已被占用。可修改 config.json 的 otelRelay.port，或停止占用该端口的程序。`
        : `无法启动 OTEL 本机中转: ${message}`,
    );
    return 1;
  }
  console.log(`OTEL 本机中转已启动: http://127.0.0.1:${relay.port}/v1/logs`);
  // 长时间保持运行，收到停止信号后先关闭监听与数据库再退出。
  return await new Promise<number>((resolve) => {
    let stopping = false;
    const shutdown = (signal: NodeJS.Signals) => {
      if (stopping) return;
      stopping = true;
      console.log(
        `${new Date().toISOString()} 收到 ${signal}，正在停止 OTEL 本机中转`,
      );
      void relay.stop().finally(() => {
        state.close();
        resolve(0);
      });
    };
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  });
}

function collectSources(
  paths: CollectorPaths,
  config: Pick<
    CollectorConfig,
    | "statuslineCache"
    | "modelAccounts"
    | "claudeProfiles"
    | "claude"
    | "excludedDirs"
  > | null,
) {
  return {
    ...paths,
    statuslineCache: config?.statuslineCache ?? null,
    modelAccounts: config?.modelAccounts ?? [],
    claudeProfiles: config?.claudeProfiles ?? [],
    claudeProfilesDir: config?.claude?.profilesDir ?? null,
    claudeStatuslineCacheDir: config?.claude?.statuslineCacheDir ?? null,
    ...(config?.excludedDirs?.length
      ? { excludedDirs: config.excludedDirs }
      : {}),
    credential: {
      location: {
        claudeRoot: paths.claudeRoot,
        configDir: process.env.CLAUDE_CONFIG_DIR || null,
      },
      read: readCredentialText,
      version: readCredentialVersion,
    },
  };
}

/** 每个来源一份读取器配置；路径缺失或命中 excludedDirs 只让该来源本轮为空，不报错。 */
export function codexReaderConfig(
  config: CollectorConfig | null,
): CodexReaderSources | null {
  if (config?.codex?.enabled === false) return null;
  const home = resolve(
    config?.codex?.home ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  );
  if (isPathExcluded(home, config?.excludedDirs)) return null;
  return {
    home,
    start: SOURCE_START,
    channelAccounts: effectiveChannelAccounts(config),
  };
}

export function opencodeReaderConfig(
  config: CollectorConfig | null,
): OpenCodeReaderSources | null {
  if (config?.opencode?.enabled === false) return null;
  const database = resolve(
    config?.opencode?.database ??
      join(homedir(), ".local", "share", "opencode", "opencode.db"),
  );
  if (isPathExcluded(database, config?.excludedDirs)) return null;
  return {
    database,
    start: SOURCE_START,
    channelAccounts: effectiveChannelAccounts(config),
  };
}

/** Antigravity 状态栏额度缓存目录。 */
function agyStatuslineDir(config: CollectorConfig | null): string {
  const home = process.env.HOME || homedir();
  const cacheHome = process.env.XDG_CACHE_HOME || join(home, ".cache");
  return resolve(
    config?.agy?.statuslineDir ?? join(cacheHome, "agy-statusline"),
  );
}

export function ompReaderConfig(
  config: CollectorConfig | null,
): OmpReaderSources | null {
  if (config?.omp?.enabled === false) return null;
  const sessionsDir = resolve(
    config?.omp?.sessionsDir ??
      join(process.env.HOME || homedir(), ".omp", "agent", "sessions"),
  );
  if (isPathExcluded(sessionsDir, config?.excludedDirs)) return null;
  return {
    sessionsDir,
    credentialsDb: join(dirname(sessionsDir), "agent.db"),
    start: SOURCE_START,
    channelAccounts: effectiveChannelAccounts(config),
  };
}

export function agyReaderConfig(
  config: CollectorConfig | null,
): AgyReaderSources | null {
  if (config?.agy?.enabled === false) return null;
  const home = process.env.HOME || homedir();
  const defaultGeminiDir = resolve(join(home, ".gemini"));
  return {
    conversationsDir: resolve(
      config?.agy?.conversationsDir ??
        join(defaultGeminiDir, "antigravity-cli", "conversations"),
    ),
    statuslineDir: agyStatuslineDir(config),
    start: SOURCE_START,
    quotaRefresh: config?.agy?.quotaRefresh === true,
    defaultGeminiDir,
    ...(config?.agy?.appDataDirs
      ? { appDataDirs: config.agy.appDataDirs }
      : {}),
    ...(config?.agy?.poolAccountsFile
      ? { poolAccountsFile: resolve(config.agy.poolAccountsFile) }
      : {}),
    ...(config?.agy?.defaultPlan
      ? { defaultPlan: config.agy.defaultPlan }
      : {}),
    ...(config?.excludedDirs?.length
      ? { excludedDirs: config.excludedDirs }
      : {}),
  };
}

/**
 * 一轮同步里的新来源读取；来源停用或入口缺失时为空。
 *
 * 仅当配置显式开启 agy.quotaRefresh 且允许刷新（sync）时，发现新的 Antigravity 用量
 * （来自 agy 会话库或 omp）才在同一轮按需刷新额度缓存，刷新成功后重读一次，让新额度和
 * 因缺少账号而暂缓的 omp 请求随这一批一起上传。默认关闭，scan 承诺只读且绝不触发刷新。
 */
export async function readNewSources(
  state: CollectorState,
  config: CollectorConfig | null,
  options: { allowQuotaRefresh?: boolean } = {},
): Promise<SourceReaderReport[]> {
  const codex = codexReaderConfig(config);
  const codexReport = codex ? await readCodex(state, codex) : null;
  const opencode = opencodeReaderConfig(config);
  const opencodeReport = opencode ? readOpenCode(state, opencode) : null;
  const agy = agyReaderConfig(config);
  const omp = ompReaderConfig(config);
  let agyReport = agy ? readAgy(state, agy) : null;
  const ompReport = omp ? await readOmp(state, omp) : null;
  if (options.allowQuotaRefresh && agy?.quotaRefresh) {
    // agy 仅在自身产生新用量、存在待归账用量或顺延待刷队列非空时单账号刷新，
    // 不探测闲置账号的缺失缓存或过期窗口，也不顺带跑 agy acp 套餐探测。
    const agyMissing = (agyReport?.skipped["(缺失账户)"] ?? 0) > 0;
    const hasPendingAgy = hasPendingAgyRefresh(state);
    const agyRefresh =
      (agyReport?.recorded ?? 0) > 0 || agyMissing || hasPendingAgy
        ? await maybeRefreshAgyQuota(state, agy)
        : null;
    if (agyRefresh?.refreshed) {
      const again = readAgy(state, agy);
      agyReport = settleAgy(agyReport!, again);
    }
    if (agyReport && agyRefresh) {
      agyReport.quotaRefreshed = Boolean(agyRefresh.refreshed);
      agyReport.quotaRefreshError = agyRefresh.error ?? null;
    }
  }
  return [codexReport, opencodeReport, agyReport, ompReport].filter(
    (report) => report !== null,
  );
}

/** 刷新额度后的重读只补充新入队的额度和之前暂缓的记录，候选数沿用第一遍。 */
function settleAgy(first: AgyReaderReport, again: AgyReaderReport) {
  return {
    ...first,
    recorded: first.recorded + again.recorded,
    skipped: again.skipped,
    quotas: first.quotas + again.quotas,
    activeAccount: again.activeAccount,
    missingQuotaProfiles: again.missingQuotaProfiles,
    skippedOutOfScopeShared: again.skippedOutOfScopeShared,
  };
}

/** 同步报告里的来源摘要行；没有活动时省略。 */
export function sourceReportText(
  reports: readonly SourceReaderReport[],
): string {
  return reports
    .map((report) => {
      const parts = [`读取 ${report.read}`, `入账 ${report.recorded}`];
      const skipped = Object.entries(report.skipped);
      if (skipped.length > 0)
        parts.push(
          `跳过 ${skipped.map(([key, count]) => `${key} ${count}`).join("、")}`,
        );
      if (report.invalid > 0) parts.push(`无效 ${report.invalid}`);
      return `${report.source}: ${parts.join("，")}`;
    })
    .join("；");
}

async function runScan(paths: CollectorPaths, json: boolean) {
  // 配置文件不存在时返回 null（未初始化允许本地 scan）；已存在但损坏或格式无效时直接报错，避免静默回退到默认目录。
  const config = loadConfig(paths.configFile);
  const state = new CollectorState(":memory:");
  try {
    const report = collect(
      state,
      collectSources(paths, config),
      new Date(),
      () => new Date(),
    );
    // scan 只跑一轮：先解析 Claude Code，再按来源读取 Codex、OpenCode、Antigravity 与 omp。
    const sources = await readNewSources(state, config, {
      allowQuotaRefresh: false,
    });
    const totals = state.usageTotals();
    const quotas = state
      .pending<{
        account?: string;
        window: string;
        percent: number | null;
        sampledAt: string;
      }>("quota", 50)
      .map((item) => item.payload);
    if (json) {
      console.log(
        JSON.stringify(
          {
            report,
            sources,
            totals,
            quotas,
            pending: state.pendingCounts(),
            bySource: state.sourcePendingCounts(),
          },
          null,
          2,
        ),
      );
      return;
    }
    printReport(report);
    if (config?.claude?.profilesDir) {
      console.log(
        `当前账户: 仅采集 ${config.claude.profilesDir}（已跳过默认目录）`,
      );
    } else {
      console.log(
        report.accountUuid
          ? `当前账户: ${shortId(report.accountUuid)}`
          : report.claudeJsonRead
            ? "当前账户: 未登录订阅账户"
            : "当前账户: 未能读取 .claude.json",
      );
    }
    if (report.accountUuid) {
      // scan 只跑一轮，凭据套餐总是待确认；显示换算结果，同步时连续两轮一致才上报。
      const plan =
        report.pendingPlan ??
        state.account(report.accountUuid)?.plan ??
        "未识别";
      console.log(
        `套餐: ${plan}（${
          report.credentialPlanRead
            ? "来自登录凭据"
            : report.credentialPlanPending
              ? "来自登录凭据，同步时连续两轮一致后采用"
              : "未读到登录凭据"
        }）`,
      );
    }
    for (const item of sources) {
      const skipped = Object.entries(item.skipped);
      console.log(
        `来源 ${item.source}: 读取 ${format(item.read)}，入账 ${format(item.recorded)}，` +
          (skipped.length
            ? `跳过 ${skipped.map(([key, count]) => `${key} ${format(count)}`).join("、")}，`
            : "") +
          `无效 ${format(item.invalid)}`,
      );
    }
    const pendingBySource = state.sourcePendingCounts();
    console.log(
      `新来源待发送: codex ${format(pendingBySource.codex)}，opencode ${format(pendingBySource.opencode)}，agy ${format(pendingBySource.agy)}，omp ${format(pendingBySource.omp)}`,
    );
    for (const quota of quotas) {
      const accountPrefix = quota.account ? `${quota.account} ` : "";
      console.log(
        `额度 ${accountPrefix}${quota.window}: ${quota.percent ?? "未知"}%（采样于 ${quota.sampledAt}）`,
      );
    }
    const quotaIssue = quotaIssueText(report);
    if (quotaIssue) console.log(quotaIssue);
    const profileLabel = config?.claude?.profilesDir
      ? "Claude 账户"
      : "额外账户";
    for (const profile of report.profiles)
      console.log(`${profileLabel} ${profileSummary(profile)}`);
    console.log("");
    printTotals(totals);
    console.log("");
    console.log("scan 只读取本地文件，不联网，也不改变同步进度。");
  } finally {
    state.close();
  }
}

function readQuotaSummaryFetchedAt(summaryPath: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(summaryPath, "utf8")) as {
      fetchedAt?: unknown;
    };
    return typeof parsed?.fetchedAt === "string" ? parsed.fetchedAt : null;
  } catch {
    return null;
  }
}

function normalizeAttributionIssues(value: unknown): AttributionIssues | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<AttributionIssues>;
  if (
    !Array.isArray(candidate.otherModels) ||
    !Array.isArray(candidate.unattributed24h)
  ) {
    return null;
  }
  const sanitize = (items: unknown[]) =>
    items.filter(
      (item): item is { model: string; count: number; latestAt: string } =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as { model?: unknown }).model === "string" &&
        typeof (item as { count?: unknown }).count === "number" &&
        typeof (item as { latestAt?: unknown }).latestAt === "string",
    );
  return {
    otherModels: sanitize(candidate.otherModels),
    unattributed24h: sanitize(candidate.unattributed24h),
  };
}

function hasAnyAttributionIssues(
  issues: AttributionIssues | null | undefined,
): issues is AttributionIssues {
  return Boolean(
    issues &&
    (issues.otherModels.length > 0 || issues.unattributed24h.length > 0),
  );
}

/** 从本地 quota-summary.json 读取服务端归属异常摘要；文件不存在或损坏返回 null。 */
function readQuotaSummaryAttributionIssues(
  summaryPath: string,
): AttributionIssues | null {
  try {
    const parsed = JSON.parse(readFileSync(summaryPath, "utf8")) as {
      schemaVersion?: unknown;
      summary?: { attributionIssues?: unknown };
    };
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schemaVersion !== 1 ||
      !parsed.summary ||
      typeof parsed.summary !== "object"
    ) {
      return null;
    }
    if (parsed.summary.attributionIssues === undefined) {
      return { otherModels: [], unattributed24h: [] };
    }
    return normalizeAttributionIssues(parsed.summary.attributionIssues);
  } catch {
    return null;
  }
}

/** status 诊断用归属异常：优先采用服务端最新 quota-summary / sync-status，离线回退本地状态库。 */
function resolveAttributionIssues(
  paths: CollectorPaths,
  state: CollectorState | null,
): AttributionIssues {
  const fromSummary = readQuotaSummaryAttributionIssues(
    join(paths.dataDir, QUOTA_SUMMARY_FILE),
  );
  if (fromSummary !== null) return fromSummary;
  const syncStatus = readSyncStatus(join(paths.dataDir, SYNC_STATUS_FILE));
  if (syncStatus?.attributionIssues !== undefined) {
    const normalized = normalizeAttributionIssues(syncStatus.attributionIssues);
    if (normalized) return normalized;
  }
  if (state) return state.localAttributionIssues();
  return { otherModels: [], unattributed24h: [] };
}

function buildSyncStatusSnapshot(
  paths: CollectorPaths,
  config: CollectorConfig | null,
  state: CollectorState | null,
  outcome: SyncStatusOutcome,
  options: {
    now?: string;
    configError?: string | null;
    failureMessage?: string | null;
  } = {},
): SyncStatusSnapshot {
  const updatedAt = options.now ?? new Date().toISOString();
  const previous = readSyncStatus(join(paths.dataDir, SYNC_STATUS_FILE));
  const summaryPath = join(paths.dataDir, QUOTA_SUMMARY_FILE);
  const summaryFetchedAt = readQuotaSummaryFetchedAt(summaryPath);
  const summaryAttributionIssues =
    readQuotaSummaryAttributionIssues(summaryPath);
  if (!state) {
    const attributionIssues =
      summaryAttributionIssues !== null
        ? summaryAttributionIssues
        : previous?.attributionIssues;
    return {
      schemaVersion: SYNC_STATUS_SCHEMA_VERSION,
      updatedAt,
      outcome,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      lastFailureAt:
        outcome === "ok"
          ? (previous?.lastFailureAt ?? null)
          : (previous?.lastFailureAt ?? updatedAt),
      lastFailure:
        options.failureMessage ??
        (outcome === "ok" ? null : (previous?.lastFailure ?? null)),
      configError: options.configError ?? null,
      quotaSummaryFetchedAt:
        summaryFetchedAt ?? previous?.quotaSummaryFetchedAt ?? null,
      quotaSummaryIssue: previous?.quotaSummaryIssue ?? null,
      pending: previous?.pending ?? emptyPendingCounts(),
      trackedFiles: previous?.trackedFiles ?? emptyTrackedFiles(),
      lastSources: previous?.lastSources ?? null,
      agyRefreshLines: previous?.agyRefreshLines ?? [],
      commandCodeStatus: previous?.commandCodeStatus ?? null,
      ...(hasAnyAttributionIssues(attributionIssues)
        ? { attributionIssues }
        : {}),
    };
  }
  const pendingRaw = state.pendingCounts();
  const pending = {
    usage: pendingRaw.usage,
    account: pendingRaw.account,
    quota: pendingRaw.quota,
    otel: pendingRaw.otel,
    total:
      pendingRaw.usage +
      pendingRaw.account +
      pendingRaw.quota +
      pendingRaw.otel,
  };
  const claudeFiles = state.cursors().length;
  const codexFiles = state.codexFilePaths().length;
  const agyFiles = state.agyFilePaths().length;
  const ompFiles = state.ompFilePaths().length;
  const agyForRefresh = agyReaderConfig(config);
  const agyRefreshLines = agyForRefresh?.quotaRefresh
    ? formatAgyRefreshLines(state, agyForRefresh)
    : [];
  const commandCodeStatus =
    config?.commandcode?.enabled !== false
      ? commandCodeStatusText(state.getMeta(COMMAND_CODE_STATUS_META))
      : null;
  const quotaSummaryIssueRaw = state.getMeta("last_quota_summary_issue") ?? "";
  return {
    schemaVersion: SYNC_STATUS_SCHEMA_VERSION,
    updatedAt,
    outcome,
    lastSuccessAt: state.getMeta("last_success_at") ?? null,
    lastFailureAt: state.getMeta("last_failure_at") ?? null,
    lastFailure:
      options.failureMessage ?? state.getMeta("last_failure") ?? null,
    configError: options.configError ?? null,
    quotaSummaryFetchedAt: summaryFetchedAt,
    quotaSummaryIssue: quotaSummaryIssueRaw || null,
    pending,
    trackedFiles: {
      claude: claudeFiles,
      codex: codexFiles,
      agy: agyFiles,
      omp: ompFiles,
      total: claudeFiles + codexFiles + agyFiles + ompFiles,
    },
    lastSources: state.getMeta("last_sources") || null,
    agyRefreshLines,
    commandCodeStatus: commandCodeStatus || null,
    ...(hasAnyAttributionIssues(summaryAttributionIssues)
      ? { attributionIssues: summaryAttributionIssues }
      : {}),
  };
}

function persistSyncStatusSafe(
  paths: CollectorPaths,
  snapshot: SyncStatusSnapshot,
) {
  try {
    writeSyncStatus(join(paths.dataDir, SYNC_STATUS_FILE), snapshot);
  } catch {
    // 运行态快照写入失败不覆盖 sync 本身的结果。
  }
}

async function runSync(
  paths: CollectorPaths,
  options: {
    json?: boolean;
    refreshSummary?: boolean;
    skipTasks?: boolean;
  } = {},
): Promise<number> {
  const json = options.json === true;
  const emitJson = (payload: {
    outcome: "ran" | "busy" | "failed";
    exitCode: number;
    status?: SyncStatusSnapshot;
    error?: string;
  }) => {
    if (json) console.log(JSON.stringify(payload));
    return payload.exitCode;
  };
  const logOut = (line: string) => {
    if (!json) console.log(line);
  };
  const logErr = (line: string) => {
    if (!json) console.error(line);
  };

  const inspected = inspectConfig(paths.configFile);
  if (!inspected.ok) {
    const status = buildSyncStatusSnapshot(
      paths,
      null,
      null,
      inspected.missing ? "uninitialized" : "config-invalid",
      { configError: inspected.error, failureMessage: inspected.error },
    );
    persistSyncStatusSafe(paths, status);
    if (json) {
      return emitJson({
        outcome: "failed",
        exitCode: 2,
        status,
        error: inspected.error,
      });
    }
    if (inspected.missing) {
      console.error("尚未初始化，请先运行 meterleaf-collector init");
      return 2;
    }
    throw new Error(inspected.error);
  }
  const config = inspected.config;
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  const release = acquireLock(paths.lockFile);
  if (!release) {
    if (json) {
      const previous =
        readSyncStatus(join(paths.dataDir, SYNC_STATUS_FILE)) ?? undefined;
      return emitJson({ outcome: "busy", exitCode: 0, status: previous });
    }
    return 0;
  }
  let state: CollectorState | null = null;
  let finalOutcome: SyncStatusOutcome = "error";
  let finalError: string | null = null;
  let finalExitCode = 1;
  try {
    state = openState(paths);
    const report = collect(
      state,
      collectSources(paths, config),
      new Date(),
      () => new Date(),
    );
    // 新来源读取：Claude Code 之后处理 Codex、OpenCode、Antigravity 与 omp，最后统一上传。
    const sources = await readNewSources(state, config, {
      allowQuotaRefresh: true,
    });
    const now = new Date().toISOString();
    // 额度来源的问题与推送无关，每轮都会重复，只在情况变化时记一行，恢复时也记一行。
    const quotaIssue = quotaIssueText(report);
    if (quotaIssue !== (state.getMeta("last_quota_issue") ?? "")) {
      state.setMeta("last_quota_issue", quotaIssue);
      logOut(`${now} ${quotaIssue || "额度来源已恢复正常"}`);
    }
    // status 不运行采集，保留本轮结果供它显示额外账户与各来源的状态。
    const profileState = JSON.stringify(report.profiles);
    if (profileState !== (state.getMeta("last_profiles") ?? ""))
      state.setMeta("last_profiles", profileState);
    const summary = sourceReportText(sources);
    if (summary !== (state.getMeta("last_sources") ?? ""))
      state.setMeta("last_sources", summary);
    // 额度读取失败只记状态，不影响本轮用量推送。本地状态库读写抛错时记为 storage-error，
    // 不保留上一次的 ok；日志只写错误类名。
    const syncState = state;
    const logCommandCodeDiagnostic = (line: string) => {
      try {
        logErr(line);
      } catch {
        // 后台日志追加失败不能阻断后续普通用量推送。
      }
    };
    const commandCode = await maybeRefreshCommandCodeQuota(
      syncState,
      config,
    ).catch((error: unknown) => {
      markCommandCodeStorageError(syncState);
      logCommandCodeDiagnostic(
        `${now} Command Code 额度状态写入失败: ${error instanceof Error ? error.name : "unknown"}`,
      );
      return null;
    });
    if (commandCode?.attempted && commandCode.status !== "ok")
      logCommandCodeDiagnostic(
        `${now} Command Code 额度读取失败: ${commandCodeStatusText(commandCode.status) ?? commandCode.status}`,
      );
    const result = await pushOutbox(state, config);
    if (result.error) {
      state.setMeta("last_failure_at", now);
      state.setMeta("last_failure", result.error.message);
      // 推送失败或离线时，独占目录模式仍须同步本地额度摘要里的 Claude 登录映射，防止旧目录滞留。
      syncExclusiveClaudeSummaryLogins(paths, config, report);
      logErr(
        `${now} 推送失败（${result.error.kind}）: ${result.error.message}`,
      );
      finalOutcome = "push-failed";
      finalError = result.error.message;
      finalExitCode = 1;
      return finalExitCode;
    }
    state.setMeta("last_success_at", now);
    // 摘要只供本机会话与菜单栏参考，取回或写入出任何问题都不影响本轮推送的结果。
    await refreshQuotaSummary(paths, config, state, report, {
      activeRefresh: options.refreshSummary === true,
      quiet: json,
    }).catch((error: unknown) =>
      logErr(
        `${new Date().toISOString()} 额度摘要处理失败: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    );
    if (
      result.batches > 0 ||
      report.rewound > 0 ||
      report.malformed > 0 ||
      sources.some((item) => item.read > 0)
    ) {
      logOut(
        `${now} 已推送 ${result.batches} 批: 用量 ${result.usage}，账户 ${result.accounts}，额度 ${result.quotas}，OTEL ${result.otel}` +
          (summary ? `；来源 ${summary}` : "") +
          (report.rewound > 0 ? `；重读文件 ${report.rewound}` : "") +
          (report.malformed > 0 ? `；损坏行 ${report.malformed}` : ""),
      );
    }
    finalOutcome = "ok";
    finalError = null;
    finalExitCode = 0;
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state?.setMeta("last_failure_at", new Date().toISOString());
    state?.setMeta("last_failure", message);
    logErr(`${new Date().toISOString()} 同步失败: ${message}`);
    finalOutcome = "error";
    finalError = message;
    finalExitCode = 1;
    return 1;
  } finally {
    if (state && !options.skipTasks) {
      try {
        await runDueTasks(
          state,
          paths,
          config.tasks ?? [],
          claudeConfigDirs(paths, config),
          () => new Date(),
          json
            ? {
                log: (line) => console.error(line),
                error: (line) => console.error(line),
              }
            : console,
          config.excludedDirs ?? [],
        );
      } catch (error) {
        logErr(
          `${new Date().toISOString()} 额外任务调度失败: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    const snapshot = buildSyncStatusSnapshot(
      paths,
      config,
      state,
      finalOutcome,
      {
        failureMessage: finalError,
      },
    );
    persistSyncStatusSafe(paths, snapshot);
    state?.close();
    release();
    if (json) {
      emitJson({
        outcome: finalExitCode === 0 ? "ran" : "failed",
        exitCode: finalExitCode,
        status: snapshot,
        ...(finalError ? { error: finalError } : {}),
      });
    }
  }
}

/**
 * 独占 Claude 目录模式下，推送失败或额度接口暂不可用时仅同步已有 quota-summary.json 的
 * `logins.claude`，保留原服务端摘要、取回时间及非 Claude 登录映射；本地读写错误返回原因供日志记录。
 */
function syncExclusiveClaudeSummaryLogins(
  paths: CollectorPaths,
  config: CollectorConfig,
  report: CollectReport,
): string | null {
  const profilesDir = config.claude?.profilesDir;
  if (!profilesDir) return null;
  const summaryPath = join(paths.dataDir, QUOTA_SUMMARY_FILE);
  const computedClaude = localLogins(config.sourceId, {
    claude: report.profiles,
    agy: [],
    codexChannels: [],
  }).claude;
  try {
    refreshClaudeQuotaSummaryLogins(summaryPath, (existingClaude) =>
      resolveExclusiveClaudeLogins(
        profilesDir,
        computedClaude,
        existingClaude,
        report,
      ),
    );
    return null;
  } catch (error) {
    const reason = `额度摘要 Claude 登录映射更新失败: ${error instanceof Error ? error.message : String(error)}`;
    console.error(`${new Date().toISOString()} ${reason}`);
    return reason;
  }
}

/**
 * 推送成功后取回服务端的订阅额度摘要，写给本机会话判断该用哪个账户。取不到时保留上一份，
 * 原因只在变化时记一行，与额度来源问题的记法一致。
 */
async function refreshQuotaSummary(
  paths: CollectorPaths,
  config: CollectorConfig,
  state: CollectorState,
  report: CollectReport,
  options: { activeRefresh?: boolean; quiet?: boolean } = {},
) {
  const summaryPath = join(paths.dataDir, QUOTA_SUMMARY_FILE);
  const result = await fetchQuotaSummary(config, {
    activeRefresh: options.activeRefresh,
  });
  let issue = "";
  if ("summary" in result) {
    const agy = agyReaderConfig(config);
    const omp = ompReaderConfig(config);
    const computed = localLogins(config.sourceId, {
      claude: [
        ...(config.claude?.profilesDir
          ? []
          : [
              {
                configDir: paths.claudeRoot,
                accountUuid: report.accountUuid,
              },
            ]),
        ...report.profiles,
      ],
      agy: agy ? agyInstanceAccounts(agy) : [],
      codexChannels: effectiveChannelAccounts(config).filter(
        (rule) => rule.source === "codex",
      ),
      ompChannels: omp ? ompLoginAccounts(omp) : [],
    });
    try {
      // 独占目录枚举不完整时（如临时 EACCES 或账户文件不可读），仅保留当前 profilesDir 范围内无法确认的既有映射，
      // 同时剔除默认目录或其他明确排除的路径；若既有摘要本身存在但不可读，则抛出并保留原文件不覆盖。
      const logins =
        config.claude?.profilesDir && !report.profilesDiscoveryComplete
          ? {
              ...computed,
              claude: resolveExclusiveClaudeLogins(
                config.claude.profilesDir,
                computed.claude,
                readExistingClaudeQuotaSummaryLogins(summaryPath),
                report,
              ),
            }
          : computed;
      writeQuotaSummary(summaryPath, {
        schemaVersion: 1,
        fetchedAt: new Date().toISOString(),
        logins,
        summary: result.summary,
      });
    } catch (error) {
      issue = `额度摘要写入失败: ${error instanceof Error ? error.message : String(error)}`;
    }
  } else {
    issue = result.issue;
    const localError = syncExclusiveClaudeSummaryLogins(paths, config, report);
    if (localError) issue = `${issue}；${localError}`;
  }
  if (issue !== (state.getMeta("last_quota_summary_issue") ?? "")) {
    state.setMeta("last_quota_summary_issue", issue);
    if (!options.quiet) {
      console.log(`${new Date().toISOString()} ${issue || "额度摘要已恢复"}`);
    }
  }
}

/** 传给额外任务的 Claude 配置目录：配置了 profilesDir 时只传该目录下的账号，否则默认目录在前，均过滤 excludedDirs。 */
function claudeConfigDirs(
  paths: CollectorPaths,
  config: Pick<CollectorConfig, "claude" | "claudeProfiles" | "excludedDirs">,
): string[] {
  if (config.claude?.profilesDir) {
    return discoverClaudeProfiles(
      config.claude.profilesDir,
      config.claude.statuslineCacheDir ?? null,
      config.excludedDirs,
    ).map((profile) => profile.configDir);
  }
  return [
    paths.claudeRoot,
    ...(config.claudeProfiles ?? []).map((profile) => profile.configDir),
  ].filter((dir) => !isPathExcluded(dir, config.excludedDirs));
}

function parseTaskNumber(
  raw: string | undefined,
  fallback: number,
  label: string,
): number | string {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) ? value : `${label}必须是整数: ${raw}`;
}

async function runTasks(
  paths: CollectorPaths,
  args: string[],
  command: string[] | null,
  values: {
    every?: string;
    timeout?: string;
    force?: boolean;
    json?: boolean;
  },
): Promise<number> {
  const json = values.json === true;
  const inspected = inspectConfig(paths.configFile);
  if (!inspected.ok) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: inspected.error }));
      return 2;
    }
    if (inspected.missing) {
      console.error("尚未初始化，请先运行 meterleaf-collector init");
      return 2;
    }
    throw new Error(inspected.error);
  }
  const config = inspected.config;
  const tasks = config.tasks ?? [];
  const action = args[0] ?? "list";
  const name = args[1];
  const usage =
    "用法: meterleaf-collector tasks [list] | add <name> [--every <分钟>] [--timeout <秒>] [--force] -- <绝对路径> [参数...] | remove <name> | run <name>";
  if (action === "list") {
    if (tasks.length === 0) {
      console.log("额外任务: 未配置");
      return 0;
    }
    const state = existsSync(paths.stateFile)
      ? new CollectorState(paths.stateFile)
      : null;
    try {
      for (const task of tasks) {
        const last = state ? lastTaskResult(state, task.name) : null;
        console.log(
          `${task.name}: 每 ${task.everyMinutes} 分钟，限时 ${task.timeoutSeconds} 秒\n` +
            `  命令: ${task.command.join(" ")}\n` +
            `  最近一次: ${
              last
                ? `${last.startedAt} ${describeResult({ ...last, output: "" })}`
                : "尚未运行"
            }`,
        );
      }
    } finally {
      state?.close();
    }
    return 0;
  }
  if (!name || args.length > 2) {
    console.error(usage);
    return 2;
  }
  if (action === "add") {
    if (!command || command.length === 0) {
      console.error(`缺少要运行的命令，命令写在 -- 之后。\n${usage}`);
      return 2;
    }
    const everyMinutes = parseTaskNumber(
      values.every,
      DEFAULT_TASK_EVERY_MINUTES,
      "--every ",
    );
    const timeoutSeconds = parseTaskNumber(
      values.timeout,
      DEFAULT_TASK_TIMEOUT_SECONDS,
      "--timeout ",
    );
    if (
      typeof everyMinutes === "string" ||
      typeof timeoutSeconds === "string"
    ) {
      console.error(
        [everyMinutes, timeoutSeconds]
          .filter((v) => typeof v === "string")
          .join("\n"),
      );
      return 2;
    }
    const parsed = taskSchema.safeParse({
      name,
      command,
      everyMinutes,
      timeoutSeconds,
    });
    if (!parsed.success) {
      console.error(
        `任务无效: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "命令"} ${issue.message}`).join("；")}\n` +
          "名称只能用小写字母、数字和 -；间隔 1 到 1440 分钟；限时 1 到 600 秒。",
      );
      return 2;
    }
    const missing = checkExecutable(command[0]!);
    if (missing) {
      console.error(missing);
      return 2;
    }
    const exists = tasks.some((task) => task.name === name);
    if (exists && !values.force) {
      console.error(`已有同名任务 ${name}，用 --force 覆盖`);
      return 2;
    }
    if (!exists && tasks.length >= 20) {
      console.error("最多登记 20 个额外任务");
      return 2;
    }
    const next: CollectorTask[] = exists
      ? tasks.map((task) => (task.name === name ? parsed.data : task))
      : [...tasks, parsed.data];
    saveConfig(
      paths.dataDir,
      paths.configFile,
      { ...config, tasks: next },
      true,
    );
    console.log(
      `已登记任务 ${name}: 每 ${everyMinutes} 分钟，限时 ${timeoutSeconds} 秒，下一次 sync 开始运行。`,
    );
    return 0;
  }
  const task = tasks.find((item) => item.name === name);
  if (!task) {
    console.error(`没有名为 ${name} 的任务`);
    return 2;
  }
  if (action === "remove") {
    const rest = tasks.filter((item) => item.name !== name);
    const next = { ...config };
    if (rest.length) next.tasks = rest;
    else delete next.tasks;
    saveConfig(paths.dataDir, paths.configFile, next, true);
    console.log(
      `已删除任务 ${name}，它在数据目录 tasks/${name} 下留下的状态未删除。`,
    );
    return 0;
  }
  if (action === "run") {
    mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    // 与后台 sync 共用运行锁，手动运行不会与同一任务的定时运行重叠。
    const release = acquireLock(paths.lockFile);
    if (!release) {
      if (json) {
        console.log(
          JSON.stringify({
            ok: false,
            busy: true,
            name: task.name,
            error: "后台同步正在运行，稍后再试",
          }),
        );
      } else {
        console.error("后台同步正在运行，稍后再试");
      }
      return 1;
    }
    let state: CollectorState | null = null;
    try {
      state = openState(paths);
      const result = await runTask(
        paths,
        task,
        claudeConfigDirs(paths, config),
        () => new Date(),
        config.excludedDirs ?? [],
      );
      recordTaskResult(state, task.name, result);
      const ok = taskSucceeded(result);
      if (json) {
        console.log(
          JSON.stringify({
            ok,
            name: task.name,
            startedAt: result.startedAt,
            durationMs: result.durationMs,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            output: result.output,
            summary: describeResult(result),
          }),
        );
      } else {
        if (result.output) console.log(result.output);
        console.log(`任务 ${task.name}: ${describeResult(result)}`);
      }
      return ok ? 0 : 1;
    } finally {
      state?.close();
      release();
    }
  }
  console.error(usage);
  return 2;
}

function runBindHistory(paths: CollectorPaths, json = false): number {
  const emitErr = (error: string) => {
    if (json) console.log(JSON.stringify({ ok: false, error }));
    else console.error(error);
    return 1;
  };
  const config = loadConfig(paths.configFile);
  if (config?.claude?.profilesDir) {
    return emitErr(
      `当前配置仅采集 ${config.claude.profilesDir} 中的 Claude 账号目录，不读取默认 .claude.json，无需执行 bind-history。`,
    );
  }
  const snapshot = readClaudeJson(paths.claudeJson);
  if (!snapshot?.account) {
    return emitErr("未能从 .claude.json 读取当前登录账户，无法绑定历史。");
  }
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  const release = acquireLock(paths.lockFile);
  if (!release) {
    return emitErr("sync 正在运行，请稍后重试。");
  }
  const state = openState(paths);
  try {
    const accountUuid = snapshot.account.accountUuid;
    state.observeAccount(accountUuid, new Date().toISOString());
    const before = state.segments()[0]!.firstSeen;
    const previous = state.binding();
    state.setBinding({ accountUuid, before });
    const changed = state.reattribute(null);
    if (json) {
      console.log(
        JSON.stringify({
          ok: true,
          accountUuid: shortId(accountUuid),
          before,
          changed,
          replaced: Boolean(previous),
        }),
      );
    } else {
      if (previous) {
        console.log(
          `已替换原有绑定（${shortId(previous.accountUuid)}，${previous.before} 之前）。`,
        );
      }
      console.log(
        `已声明 ${before} 之前的历史用量属于当前账户 ${shortId(accountUuid)}。`,
      );
      console.log(
        `${changed} 条已采集事件改变归属，下次 sync 时上传；尚未采集的历史会在读取时按此归属。`,
      );
    }
    return 0;
  } finally {
    state.close();
    release();
  }
}

const DEV_BUNDLE_NAME = "Meterleaf Dev.app";

const serviceStatusLabels = {
  enabled: "已启用（Meterleaf.app）",
  "requires-approval": "等待在「登录项与扩展」中批准",
  "not-registered": "未安装",
  "not-found": "应用包内缺少后台任务",
  unknown: "状态未知",
} as const;

function backgroundTaskStatus(): string {
  const legacy = new Map(
    legacyAgents().map((agent) => [agent.label, agent.path]),
  );
  const bundle = process.platform === "darwin" ? appBundleOf() : null;
  return SERVICE_AGENTS.map((agent) => {
    const legacyPath = legacy.get(agent.label);
    const status =
      legacyPath && existsSync(legacyPath)
        ? "已安装（旧式 LaunchAgent）"
        : bundle
          ? serviceStatusLabels[serviceStatus(bundle, agent.plistName)]
          : "未安装";
    return `${agent.name} ${status}`;
  }).join("，");
}

/** 自定义路径只能通过环境变量传给后台任务，应用包内的固定 plist 无法携带。 */
function customEnvironment(
  paths: CollectorPaths,
  claudeJsonOption: string | undefined,
): Record<string, string> | null {
  const environment: Record<string, string> = {};
  if (process.env.METERLEAF_COLLECTOR_HOME) {
    environment.METERLEAF_COLLECTOR_HOME = paths.dataDir;
  }
  if (process.env.CLAUDE_CONFIG_DIR) {
    // 绝对路径保留原值，钥匙串条目名按原值计算；相对路径在后台任务里无法按原工作目录解析。
    environment.CLAUDE_CONFIG_DIR = isAbsolute(process.env.CLAUDE_CONFIG_DIR)
      ? process.env.CLAUDE_CONFIG_DIR
      : paths.claudeRoot;
  }
  if (claudeJsonOption || process.env.METERLEAF_CLAUDE_JSON) {
    environment.METERLEAF_CLAUDE_JSON = paths.claudeJson;
  }
  return Object.keys(environment).length > 0 ? environment : null;
}

/** 后台任务命令依赖的系统环境；测试中替换，避免改动本机真实登记。 */
export interface ServiceHost {
  bundle: string | null;
  /** 应用位于「应用程序」文件夹且不是开发包。 */
  installed: boolean;
  legacy: LegacyAgent[];
  ops: ServiceOps | null;
  removeLegacy: typeof removeLegacy;
  installLaunchd: typeof installLaunchd;
  uninstallLaunchd: typeof uninstallLaunchd;
  restartOtelRelay: typeof restartOtelRelayService;
}

function systemServiceHost(): ServiceHost {
  const bundle = process.platform === "darwin" ? appBundleOf() : null;
  return {
    bundle,
    installed:
      bundle !== null &&
      isInstalledBundle(bundle) &&
      basename(bundle) !== DEV_BUNDLE_NAME,
    legacy: legacyAgents(),
    ops: bundle ? serviceOps(bundle) : null,
    removeLegacy,
    installLaunchd,
    uninstallLaunchd,
    restartOtelRelay: restartOtelRelayService,
  };
}

/** 改动后台任务登记的命令互斥，避免在注销后的等待期内被另一条命令提前注册。 */
function withServiceLock<T>(
  paths: CollectorPaths,
  run: () => T,
): { result: T } | null {
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  const release = acquireLock(join(paths.dataDir, "service-registration.lock"));
  if (!release) return null;
  try {
    return { result: run() };
  } finally {
    release();
  }
}

const SERVICES_BUSY = "另一个后台任务操作正在进行，请稍后重试";

export function runInstall(
  paths: CollectorPaths,
  claudeJsonOption: string | undefined,
  host: ServiceHost = systemServiceHost(),
): number {
  if (!loadConfig(paths.configFile)) {
    throw new Error("尚未初始化，请先运行 meterleaf-collector init");
  }
  mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
  const locked = withServiceLock(paths, () =>
    installServices(paths, customEnvironment(paths, claudeJsonOption), host),
  );
  if (!locked) {
    console.error(SERVICES_BUSY);
    return 1;
  }
  return locked.result;
}

function installServices(
  paths: CollectorPaths,
  environment: Record<string, string> | null,
  { bundle, legacy, ops, ...host }: ServiceHost,
): number {
  const steps: string[] = [];
  const failed: string[] = [];
  if (bundle && ops && !environment) {
    for (const agent of legacy) host.removeLegacy(agent, steps);
    const result = registerAndRecord(
      bundle,
      registrationRecordPath(paths.dataDir),
      SERVICE_AGENTS,
      ops,
    );
    for (const agent of result.started) {
      steps.push(`已注册后台任务 ${agent.label}，${agent.summary}`);
    }
    for (const agent of result.needsApproval) {
      steps.push(
        `后台任务 ${agent.label} 已登记，等待批准: 请在「系统设置 → 通用 → 登录项与扩展」中打开 Meterleaf`,
      );
    }
    for (const agent of result.failed) failed.push(agent.label);
  } else {
    if (bundle) {
      console.log(
        "使用了自定义路径，改为安装旧式 LaunchAgent；登录项中会显示为可执行文件名。",
      );
    }
    steps.push(
      ...host.installLaunchd([
        {
          plistPath: legacy[0]!.path,
          programArguments: syncProgramArguments(),
          environment: environment ?? {},
        },
        {
          plistPath: legacy[1]!.path,
          programArguments: otelRelayProgramArguments(),
          environment: environment ?? {},
          label: legacy[1]!.label,
          keepAlive: true,
        },
      ]),
    );
    clearRegistrationRecord(registrationRecordPath(paths.dataDir));
  }
  for (const step of steps) console.log(step);
  console.log(`日志: ${paths.logDir}`);
  if (failed.length > 0) {
    console.error(
      `后台任务已登记，但系统未能启动: ${failed.join("、")}。请稍后重新运行 install-launchd`,
    );
    return 1;
  }
  return 0;
}

/**
 * 供菜单栏应用启动时调用，核对并在需要时重新登记后台任务。
 * 尚未初始化、使用旧式 LaunchAgent 或应用不在「应用程序」里时不处理。
 */
export function runEnsureServices(
  paths: CollectorPaths,
  claudeJsonOption: string | undefined,
  host: ServiceHost = systemServiceHost(),
): number {
  const { bundle, ops } = host;
  const applicable =
    bundle !== null &&
    ops !== null &&
    host.installed &&
    !customEnvironment(paths, claudeJsonOption) &&
    !host.legacy.some((agent) => existsSync(agent.path)) &&
    inspectConfig(paths.configFile).ok;
  if (!applicable) {
    console.log(JSON.stringify({ action: "none", message: "无需处理" }));
    return 0;
  }
  let result: ReturnType<typeof ensureServices>;
  try {
    result = withServiceLock(paths, () =>
      ensureServices(bundle, registrationRecordPath(paths.dataDir), ops),
    )?.result ?? { action: "none", message: SERVICES_BUSY };
  } catch (error) {
    result = {
      action: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  console.log(JSON.stringify(result));
  return result.action === "failed" ? 1 : 0;
}

export function runUninstall(
  paths: CollectorPaths,
  host: ServiceHost = systemServiceHost(),
): number {
  const locked = withServiceLock(paths, () => {
    const steps = host.uninstallLaunchd(host.bundle, host.legacy);
    clearRegistrationRecord(registrationRecordPath(paths.dataDir));
    return steps;
  });
  if (!locked) {
    console.error(SERVICES_BUSY);
    return 1;
  }
  for (const step of locked.result) console.log(step);
  return 0;
}

export function runRestartOtelRelay(
  paths: CollectorPaths,
  json: boolean,
  host: ServiceHost = systemServiceHost(),
): number {
  const result = withServiceLock(paths, () =>
    host.restartOtelRelay(host.bundle, host.legacy),
  )?.result ?? { ok: false, method: "busy", output: SERVICES_BUSY };
  if (json) console.log(JSON.stringify(result));
  else if (result.ok) console.log(result.output);
  else console.error(result.output);
  return result.ok ? 0 : 1;
}

/** 后台任务没有终端，把标准输出与错误分别追加到日志目录。 */
function redirectToLog(paths: CollectorPaths) {
  mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
  const out = `${paths.logDir}/collector.log`;
  const err = `${paths.logDir}/collector.err.log`;
  const text = (items: unknown[]) => items.map(String).join(" ");
  console.log = (...items: unknown[]) => appendLog(out, text(items));
  console.error = (...items: unknown[]) => appendLog(err, text(items));
}

/** status 来源栏里的 Antigravity 描述；同时配置池清单与显式目录时两者均展示。 */
export function formatAgySourceDesc(
  agy: AgyReaderSources | null,
  instances?: readonly {
    appDataDir: string;
    profile: string | null;
    key: string | null;
    account: string | null;
  }[],
): string {
  if (!agy) return "Antigravity 已停用";
  if (isAgyExplicitScope(agy)) {
    const resolved = instances ?? agyInstanceAccounts(agy);
    const names = resolved
      .map((item) => item.key ?? item.profile ?? item.appDataDir)
      .join("、");
    const originParts: string[] = [];
    if (agy.poolAccountsFile) originParts.push(`池 ${agy.poolAccountsFile}`);
    if (agy.appDataDirs !== undefined) {
      originParts.push(
        agy.poolAccountsFile
          ? `显式目录 (${agy.appDataDirs.length})`
          : "显式目录",
      );
    }
    const origin = originParts.join(" + ");
    const outOfScope = inspectExplicitAgyOutOfScope(agy);
    const skippedSuffix = outOfScope.outOfScopeUnreadable
      ? `，目录不可读，已暂缓 ${outOfScope.skippedShared} 个库`
      : outOfScope.skippedShared > 0
        ? `，跳过范围外共享库 ${outOfScope.skippedShared} 个`
        : "";
    return `Antigravity（${origin}，${resolved.length} 个实例${names ? `：${names}` : ""}，额度 ${agy.statuslineDir}${skippedSuffix}）`;
  }
  return `Antigravity（${agy.conversationsDir}，额度 ${agy.statuslineDir}）`;
}

/** status 的 Antigravity 额度刷新状态行；显式/池模式下仅显示当前生效范围内的实例。 */
export function formatAgyRefreshLines(
  state: CollectorState,
  agy: AgyReaderSources | null,
  instances?: readonly { key: string | null }[],
): string[] {
  const formatRefreshStatus = (status: string) =>
    status.startsWith("error:") ? `失败，${status.slice(6)}` : "成功";
  const explicitScope = agy ? isAgyExplicitScope(agy) : false;
  const scoped = explicitScope || Boolean(agy?.excludedDirs?.length);
  const resolvedInstances = scoped
    ? (instances ?? agyInstanceAccounts(agy!))
    : null;
  const activeKeys = resolvedInstances
    ? new Set(
        resolvedInstances
          .map((item) => item.key)
          .filter((key): key is string => key !== null),
      )
    : null;
  const hasDefault = resolvedInstances
    ? resolvedInstances.some((item) => item.key === null)
    : true;
  const lines: string[] = [];
  if (hasDefault) {
    const refreshAt = state.getMeta("agy_quota_refresh_at");
    if (refreshAt) {
      const refreshStatus = state.getMeta("agy_quota_refresh_status") ?? "";
      lines.push(
        `Antigravity 额度刷新: 最近尝试 ${refreshAt}（${formatRefreshStatus(refreshStatus)}）`,
      );
    }
  }
  for (const row of state.metaByPrefix("agy_quota_refresh_at:")) {
    const key = row.key.slice("agy_quota_refresh_at:".length);
    if (activeKeys && !activeKeys.has(key)) continue;
    const refreshStatus =
      state.getMeta(`agy_quota_refresh_status:${key}`) ?? "";
    lines.push(
      `Antigravity 额度刷新 (${key}): 最近尝试 ${row.value}（${formatRefreshStatus(refreshStatus)}）`,
    );
  }
  return lines;
}

export function structuredServiceStatus(
  paths: Pick<CollectorPaths, "dataDir">,
  { bundle, legacy, ops }: ServiceHost = systemServiceHost(),
) {
  const recordPath = registrationRecordPath(paths.dataDir);
  const resolveAgent = (label: string) => {
    const agent = SERVICE_AGENTS.find((item) => item.label === label)!;
    const legacyPath = legacy.find((item) => item.label === label)?.path;
    if (legacyPath && existsSync(legacyPath)) {
      return {
        status: "legacy-installed",
        label: "已安装（旧式 LaunchAgent）",
        needsRepair: false,
      };
    }
    if (ops) {
      const status = ops.status(agent);
      return {
        status,
        label: serviceStatusLabels[status],
        // 系统无法启动时登记状态仍是「已启用」，需要单独向 launchd 确认。
        needsRepair: serviceNeedsRepair(agent, status, recordPath, ops),
      };
    }
    return { status: "not-registered", label: "未安装", needsRepair: false };
  };
  const sync = resolveAgent(SERVICE_LABEL);
  const otelRelay = resolveAgent(OTEL_RELAY_LABEL);
  const hasLegacy =
    sync.status === "legacy-installed" ||
    otelRelay.status === "legacy-installed";
  const mode = hasLegacy ? "legacy" : bundle ? "app-bundle" : "none";
  return {
    mode,
    bundlePath: bundle,
    isDevBundle: Boolean(bundle && basename(bundle) === DEV_BUNDLE_NAME),
    sync,
    otelRelay,
  };
}

function runStatusJson(paths: CollectorPaths) {
  const inspected = inspectConfig(paths.configFile);
  const config = inspected.ok ? inspected.config : null;
  const services = structuredServiceStatus(paths);
  const discoveredProfiles = config?.claude?.profilesDir
    ? discoverClaudeProfiles(
        config.claude.profilesDir,
        config.claude.statuslineCacheDir ?? null,
        config.excludedDirs,
      )
    : null;
  const codex = codexReaderConfig(config);
  const opencode = opencodeReaderConfig(config);
  const agy = agyReaderConfig(config);
  const omp = ompReaderConfig(config);
  const agyInstances =
    agy && isAgyExplicitScope(agy) ? agyInstanceAccounts(agy) : [];

  const isCustomChannels = Boolean(config?.channelAccounts);
  const channelRules = (
    config?.channelAccounts ?? DEFAULT_CHANNEL_ACCOUNTS
  ).map((rule) => ({
    source: rule.source,
    channel: rule.channel,
    id: rule.id,
    name: rule.name,
    platform: rule.platform,
    kind: rule.kind,
    plan: rule.plan ?? null,
    builtIn: !isCustomChannels,
  }));

  let syncStatus = readSyncStatus(join(paths.dataDir, SYNC_STATUS_FILE));
  const taskItems: {
    name: string;
    everyMinutes: number;
    timeoutSeconds: number;
    command: string[];
    stateDir: string;
    lastResult: ReturnType<typeof lastTaskResult>;
  }[] = [];

  let state: CollectorState | null = null;
  let attributionIssues: AttributionIssues = {
    otherModels: [],
    unattributed24h: [],
  };
  if (existsSync(paths.stateFile)) {
    try {
      state = new CollectorState(paths.stateFile);
      attributionIssues = resolveAttributionIssues(paths, state);
      const outcome: SyncStatusOutcome = !inspected.ok
        ? inspected.missing
          ? "uninitialized"
          : "config-invalid"
        : (syncStatus?.outcome ??
          (state.getMeta("last_failure_at") &&
          (!state.getMeta("last_success_at") ||
            Date.parse(state.getMeta("last_failure_at")!) >
              Date.parse(state.getMeta("last_success_at")!))
            ? "push-failed"
            : state.getMeta("last_success_at")
              ? "ok"
              : "ok"));
      syncStatus = buildSyncStatusSnapshot(paths, config, state, outcome, {
        now: syncStatus?.updatedAt ?? new Date().toISOString(),
        configError: inspected.ok ? null : inspected.error,
      });
      for (const task of config?.tasks ?? []) {
        taskItems.push({
          name: task.name,
          everyMinutes: task.everyMinutes,
          timeoutSeconds: task.timeoutSeconds,
          command: task.command,
          stateDir: join(paths.dataDir, "tasks", task.name),
          lastResult: lastTaskResult(state, task.name),
        });
      }
    } finally {
      state?.close();
    }
  } else {
    for (const task of config?.tasks ?? []) {
      taskItems.push({
        name: task.name,
        everyMinutes: task.everyMinutes,
        timeoutSeconds: task.timeoutSeconds,
        command: task.command,
        stateDir: join(paths.dataDir, "tasks", task.name),
        lastResult: null,
      });
    }
    if (!inspected.ok && !syncStatus) {
      syncStatus = buildSyncStatusSnapshot(
        paths,
        null,
        null,
        inspected.missing ? "uninitialized" : "config-invalid",
        { configError: inspected.error, failureMessage: inspected.error },
      );
    }
    attributionIssues = resolveAttributionIssues(paths, null);
  }

  console.log(
    JSON.stringify({
      schemaVersion: 1,
      version: COLLECTOR_VERSION,
      dataDir: paths.dataDir,
      configFile: paths.configFile,
      logDir: paths.logDir,
      initialized: inspected.ok || !inspected.missing,
      configValid: inspected.ok,
      configVersion: inspected.version,
      configError: inspected.ok ? null : inspected.error,
      configIssues: inspected.ok ? [] : inspected.issues,
      config: config ? sanitizeConfigForUi(config) : null,
      otelPort: config?.otelRelay?.port ?? DEFAULT_OTEL_RELAY_PORT,
      effectiveChannelAccounts: channelRules,
      claudeDiscoveredProfiles: (discoveredProfiles ?? []).map((profile) =>
        basename(profile.configDir),
      ),
      agyDiscoveredInstances: agyInstances.map((item) => ({
        name: item.key ?? item.profile ?? basename(item.appDataDir),
        appDataDir: item.appDataDir,
        hasAccount: Boolean(item.account),
      })),
      sourceHealth: {
        codexEnabled: codex !== null,
        codexPath: codex?.home ?? null,
        codexExists: codex ? existsSync(codex.home) : false,
        opencodeEnabled: opencode !== null,
        opencodePath: opencode?.database ?? null,
        opencodeExists: opencode ? existsSync(opencode.database) : false,
        agyEnabled: agy !== null,
        agyPath: agy?.conversationsDir ?? null,
        agyExists: agy
          ? Boolean(
              existsSync(agy.conversationsDir) ||
              (agy.poolAccountsFile && existsSync(agy.poolAccountsFile)) ||
              (agy.appDataDirs && agy.appDataDirs.some((d) => existsSync(d))),
            )
          : false,
        ompEnabled: omp !== null,
        ompPath: omp?.sessionsDir ?? null,
        ompExists: omp ? existsSync(omp.sessionsDir) : false,
        commandCodeEnabled: config?.commandcode?.enabled !== false,
      },
      services,
      syncStatus,
      attributionIssues,
      tasks: taskItems,
    }),
  );
}

function runStatus(paths: CollectorPaths, json = false) {
  if (json) {
    runStatusJson(paths);
    return;
  }
  const config = loadConfig(paths.configFile);
  console.log(`数据目录: ${paths.dataDir}`);
  if (config) {
    console.log(`服务地址: ${config.server}`);
    console.log(`来源 ID: ${config.sourceId}`);
    console.log(
      `服务端密钥摘要: METERLEAF_INGEST_KEYS=${config.sourceId}:${keyDigest(config.key)}`,
    );
  } else {
    console.log("配置: 尚未初始化");
  }
  const discoveredProfiles = config?.claude?.profilesDir
    ? discoverClaudeProfiles(
        config.claude.profilesDir,
        config.claude.statuslineCacheDir ?? null,
        config.excludedDirs,
      )
    : null;
  if (config) {
    console.log(`状态栏额度缓存: ${config.statuslineCache ?? "未启用"}`);
    const rules = config.modelAccounts ?? [];
    console.log(
      `模型账户映射: ${
        rules.length
          ? rules.map((rule) => `${rule.match} → ${rule.name}`).join("，")
          : "未配置（非 claude- 模型归入「其他模型」）"
      }`,
    );
    const channels = config.channelAccounts;
    console.log(
      `渠道账户规则: ${
        channels
          ? channels
              .map(
                (rule) =>
                  `${rule.source}:${rule.channel} → ${rule.name} (${rule.platform})`,
              )
              .join("，")
          : "未配置（使用内置默认：codex:openai → Codex，codex:go、opencode:opencode-go 与 omp:opencode-go → OpenCode Go，omp、opencode 与 codex 的 commandcode → Command Code）"
      }`,
    );
    const codex = codexReaderConfig(config);
    const opencode = opencodeReaderConfig(config);
    const agy = agyReaderConfig(config);
    const omp = ompReaderConfig(config);
    const agyInstances =
      agy && (isAgyExplicitScope(agy) || Boolean(agy.excludedDirs?.length))
        ? agyInstanceAccounts(agy)
        : undefined;
    const agyDesc = formatAgySourceDesc(agy, agyInstances);
    console.log(
      `读取来源: ${
        codex ? `Codex（${codex.home}）` : "Codex 已停用"
      }，${opencode ? `OpenCode（${opencode.database}）` : "OpenCode 已停用"}，${agyDesc}，${omp ? `omp（${omp.sessionsDir}）` : "omp 已停用"}`,
    );
    if (config.excludedDirs?.length) {
      console.log(`排除目录: ${config.excludedDirs.join("，")}`);
    }
    if (agy) {
      console.log(
        agy.quotaRefresh
          ? "Antigravity 额度刷新: 已启用（sync 仅在产生新用量时按 50–75 分钟随机冷却单账号运行 agy usage --json）"
          : "Antigravity 额度刷新: 已关闭（仅读取本地状态栏缓存，可在 config.json 设 agy.quotaRefresh 为 true 启用）",
      );
    }
    console.log(
      config.commandcode?.enabled === false
        ? "Command Code 额度: 已停用"
        : "Command Code 额度: 已启用（检测到本地凭据时由 sync 至少间隔 4 分钟读取一次）",
    );
    if (config.claude?.profilesDir && discoveredProfiles) {
      const names = discoveredProfiles
        .map((profile) => basename(profile.configDir))
        .join("、");
      const cacheDesc = config.claude.statuslineCacheDir
        ? `，状态栏额度目录 ${config.claude.statuslineCacheDir}`
        : "";
      console.log(
        `Claude 目录: 仅采集 ${config.claude.profilesDir}（${discoveredProfiles.length} 个账户${names ? `：${names}` : ""}${cacheDesc}）`,
      );
    } else {
      const profiles = config.claudeProfiles ?? [];
      console.log(
        `额外 Claude 账户: ${
          profiles.length
            ? profiles
                .map(
                  (profile) =>
                    `${profile.configDir}${
                      profile.statuslineCache
                        ? `=${profile.statuslineCache}`
                        : ""
                    }`,
                )
                .join("，")
            : "未配置"
        }`,
      );
    }
  }
  if (config) {
    const tasks = config.tasks ?? [];
    console.log(
      `额外任务: ${
        tasks.length
          ? tasks
              .map((task) => `${task.name}（每 ${task.everyMinutes} 分钟）`)
              .join("，")
          : "未配置"
      }`,
    );
  }
  console.log(`后台任务: ${backgroundTaskStatus()}`);
  if (!existsSync(paths.stateFile)) {
    console.log("同步状态: 尚未运行 sync");
    return;
  }
  const state = new CollectorState(paths.stateFile);
  try {
    const cursors = state.cursors();
    const pending = state.pendingCounts();
    const codexPending = state.codexFilePaths().length;
    const agyPending = state.agyFilePaths().length;
    const ompPending = state.ompFilePaths().length;
    console.log(
      `已跟踪文件: ${cursors.length}（另有 Codex ${codexPending}，Antigravity ${agyPending}，omp ${ompPending}），已读取 ${format(cursors.reduce((sum, row) => sum + row.offset, 0))} 字节`,
    );
    const bySource = state.sourcePendingCounts();
    console.log(
      `待发送: 用量 ${pending.usage}（Claude ${pending.usage - bySource.codex - bySource.opencode - bySource.agy - bySource.omp}，Codex ${bySource.codex}，OpenCode ${bySource.opencode}，Antigravity ${bySource.agy}，omp ${bySource.omp}），账户 ${pending.account}，额度 ${pending.quota}，OTEL ${pending.otel}`,
    );
    console.log(`最近成功: ${state.getMeta("last_success_at") ?? "无"}`);
    const failureAt = state.getMeta("last_failure_at");
    if (failureAt) {
      console.log(
        `最近失败: ${failureAt} ${state.getMeta("last_failure") ?? ""}`,
      );
    }
    const lastSources = state.getMeta("last_sources");
    if (lastSources) console.log(`上轮来源: ${lastSources}`);
    const agyForRefresh = agyReaderConfig(config);
    if (agyForRefresh?.quotaRefresh) {
      for (const line of formatAgyRefreshLines(state, agyForRefresh)) {
        console.log(line);
      }
    }
    if (config?.commandcode?.enabled !== false) {
      const commandCodeStatus = commandCodeStatusText(
        state.getMeta(COMMAND_CODE_STATUS_META),
      );
      const refreshedAt = Number(
        state.getMeta("commandcode_quota_refresh_at") ?? "",
      );
      if (commandCodeStatus)
        console.log(
          `Command Code 额度: ${commandCodeStatus}${
            Number.isFinite(refreshedAt) && refreshedAt > 0
              ? `（最近尝试 ${new Date(refreshedAt).toISOString()}）`
              : ""
          }`,
        );
    }
    for (const segment of state.segments()) {
      console.log(
        `账户区间: ${shortId(segment.accountUuid)} ${segment.firstSeen} → ${segment.lastSeen}`,
      );
    }
    const binding = state.binding();
    if (binding) {
      console.log(
        `历史绑定: ${binding.before} 之前归 ${shortId(binding.accountUuid)}`,
      );
    }
    for (const row of state.eventsByAccount()) {
      console.log(`事件归属: ${shortId(row.account)} ${format(row.events)}`);
    }
    const attributionIssues = resolveAttributionIssues(paths, state);
    if (attributionIssues.otherModels.length > 0) {
      console.log(
        `其他模型待映射: ${attributionIssues.otherModels
          .map((item) => `${item.model} (${format(item.count)})`)
          .join("，")}`,
      );
    }
    if (attributionIssues.unattributed24h.length > 0) {
      console.log(
        `近 24 小时未归属: ${attributionIssues.unattributed24h
          .map((item) => `${item.model} (${format(item.count)})`)
          .join("，")}`,
      );
    }
    const lastProfiles = state.getMeta("last_profiles");
    if (lastProfiles) {
      const profileLabel = config?.claude?.profilesDir
        ? "Claude 账户"
        : "额外账户";
      const allowedDirs = discoveredProfiles
        ? new Set(discoveredProfiles.map((profile) => profile.configDir))
        : null;
      try {
        for (const profile of JSON.parse(lastProfiles) as ProfileReport[]) {
          if (allowedDirs && !allowedDirs.has(profile.configDir)) continue;
          console.log(`${profileLabel} ${profileSummary(profile)}`);
        }
      } catch {
        // 旧版本或损坏的记录不影响其他状态输出。
      }
    }
  } finally {
    state.close();
  }
}

export async function main(argv: string[]): Promise<number> {
  // tasks add 的命令写在 -- 之后，原样保存，不当作采集器自己的选项解析。
  const separator = argv.indexOf("--");
  const trailing = separator >= 0 ? argv.slice(separator + 1) : null;
  const { positionals, values } = parseArgs({
    args: separator >= 0 ? argv.slice(0, separator) : argv,
    allowPositionals: true,
    options: {
      server: { type: "string" },
      "source-id": { type: "string" },
      force: { type: "boolean" },
      json: { type: "boolean" },
      "refresh-summary": { type: "boolean" },
      "skip-tasks": { type: "boolean" },
      "expected-version": { type: "string" },
      patch: { type: "string" },
      order: { type: "string" },
      grouping: { type: "string" },
      "claude-json": { type: "string" },
      log: { type: "boolean" },
      every: { type: "string" },
      timeout: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (!command || values.help || command === "help") {
    console.log(help);
    return 0;
  }
  const paths = resolvePaths(process.env, {
    claudeJson: values["claude-json"],
  });
  if (values.log) redirectToLog(paths);
  switch (command) {
    case "init":
      runInit(paths, values);
      return 0;
    case "server":
      if (positionals[1] === "test") {
        return await runServerTest(paths, positionals[2], values.json === true);
      }
      return runServer(paths, positionals[1]);
    case "config":
      return await runConfigCommand(paths, positionals.slice(1), values);
    case "account-display":
      return await runAccountDisplay(paths, values);
    case "statusline-cache":
      return runStatuslineCache(paths, positionals[1]);
    case "claude-profiles":
      return runClaudeProfiles(paths, positionals.slice(1));
    case "otel-headers":
      return runOtelHeaders(paths);
    case "otel-relay":
      if (positionals[1] === "restart") {
        return runRestartOtelRelay(paths, values.json === true);
      }
      return await runOtelRelay(paths);
    case "bind-history":
      return runBindHistory(paths, values.json === true);
    case "scan":
      await runScan(paths, values.json === true);
      return 0;
    case "sync":
      return runSync(paths, {
        json: values.json === true,
        refreshSummary: values["refresh-summary"] === true,
        skipTasks: values["skip-tasks"] === true,
      });
    case "status":
      runStatus(paths, values.json === true);
      return 0;
    case "tasks":
      return await runTasks(paths, positionals.slice(1), trailing, values);
    case "install-launchd":
      return runInstall(paths, values["claude-json"]);
    // 应用内部使用，不列入帮助。
    case "ensure-launchd":
      return runEnsureServices(paths, values["claude-json"]);
    case "uninstall-launchd":
      return runUninstall(paths);
    default:
      console.error(`未知命令: ${command}\n`);
      console.error(help);
      return 2;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
