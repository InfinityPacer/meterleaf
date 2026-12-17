import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, resolve } from "node:path";
import { z } from "zod";
import { AGY_EXTRA_DIR_NAME_RE } from "./agy";
import {
  accountProfileConflict,
  channelAccountRuleSchema,
  DEFAULT_CHANNEL_ACCOUNTS,
  type ChannelAccountRule,
} from "./channel-accounts";
import { INGEST_KEY_PREFIX, sourceIdSchema } from "../shared/ingest";
import {
  modelAccountRuleInputSchema,
  type ModelAccountRule,
} from "./model-accounts";
import { taskSchema } from "./tasks";

/** 额外 Claude 订阅账户：各自的 CLAUDE_CONFIG_DIR，以及可选的额度缓存。 */
export const claudeProfileSchema = z
  .object({
    configDir: z.string().startsWith("/"),
    statuslineCache: z.string().startsWith("/").optional(),
  })
  .strict();

export type ClaudeProfile = z.infer<typeof claudeProfileSchema>;

const claudeSourceSchema = z
  .object({
    /** 动态扫描该目录下的直接子目录作为受管的 Claude 账号配置目录；配置后不再读取默认 ~/.claude / ~/.claude.json 及目录外账户。 */
    profilesDir: z.string().startsWith("/").optional(),
    /** 可选：与 profilesDir 配合使用，按子目录名匹配 `<statuslineCacheDir>/<name>.tsv` 作为状态栏额度缓存。 */
    statuslineCacheDir: z.string().startsWith("/").optional(),
  })
  .strict();

/** 新来源在读取器打开路径之前判断，路径缺失只让该来源本轮为空。 */
const codexSourceSchema = z
  .object({
    enabled: z.boolean().default(true),
    home: z.string().startsWith("/").optional(),
  })
  .strict();

const opencodeSourceSchema = z
  .object({
    enabled: z.boolean().default(true),
    database: z.string().startsWith("/").optional(),
  })
  .strict();

const agySourceSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** 是否允许 sync 按需运行 agy usage --json（或 omp usage）刷新 Antigravity 额度缓存；省略或为 false 时关闭。 */
    quotaRefresh: z.boolean().optional(),
    conversationsDir: z.string().startsWith("/").optional(),
    statuslineDir: z.string().startsWith("/").optional(),
    /** 显式指定要采集的 Antigravity 实例目录（appDataDir）列表；配置后不再自动发现默认目录或其他同级目录。 */
    appDataDirs: z
      .array(
        z
          .string()
          .startsWith("/")
          .refine((dir) => AGY_EXTRA_DIR_NAME_RE.test(basename(resolve(dir))), {
            message:
              "目录名必须为 antigravity-cli-<名称>（仅含字母、数字、_ 或 -，且不能是默认目录 antigravity-cli）",
          }),
      )
      .max(50)
      .optional(),
    /** 动态读取账号池清单文件（accounts.json）中启用且就绪的非默认实例目录（始终排除 default / antigravity-cli）。 */
    poolAccountsFile: z.string().startsWith("/").optional(),
    /** 可选：上游未报出精确套餐倍数（如未提供或只报 Google AI Ultra）时的默认套餐。 */
    defaultPlan: z.enum(["plus", "pro", "ultra-5x", "ultra-20x"]).optional(),
  })
  .strict();

const ompSourceSchema = z
  .object({
    enabled: z.boolean().default(true),
    sessionsDir: z.string().startsWith("/").optional(),
  })
  .strict();

/**
 * Command Code 额度读取。默认启用：检测到本地凭据后，sync 至少间隔 4 分钟向 api.commandcode.ai
 * 读取一次只读额度；enabled 为 false 时不发出任何供应商请求。authFile 指定唯一凭据文件，
 * accountId 指定额度挂到哪个 commandcode 平台的账户。
 */
const commandcodeSourceSchema = z
  .object({
    enabled: z.boolean().default(true),
    authFile: z.string().startsWith("/").optional(),
    accountId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,64}$/)
      .optional(),
  })
  .strict();

/**
 * 新来源只上传不早于这一时刻的记录，是各个来源共用的固定起点。
 * 本地记录历史可能比账本接入早，不支持更早的费率与账户推断。
 */
export const SOURCE_START = "2026-09-20T00:00:00.000Z";

/** 本机 OTEL 中继的默认端口；避开其他 OTLP 采集器常用的 4318。 */
export const DEFAULT_OTEL_RELAY_PORT = 4319;

/** 只监听回环地址，因此端口可以自行调整，不需要鉴权。 */
export const otelRelaySchema = z
  .object({
    port: z.number().int().min(1024).max(65535),
  })
  .strict();

export const configSchema = z
  .object({
    server: z.string().url(),
    sourceId: sourceIdSchema,
    key: z.string().startsWith(INGEST_KEY_PREFIX),
    createdAt: z.string(),
    /** 可选额度来源：用户状态栏脚本写出的 rate_limits TSV 绝对路径。 */
    statuslineCache: z.string().startsWith("/").optional(),
    /** 可选：按模型名把用量归入独立账户，按顺序取第一条命中的规则。 */
    modelAccounts: z.array(modelAccountRuleInputSchema).max(50).optional(),
    /** 可选：按「来源加通道」把 Codex、OpenCode 与 omp 的用量归入独立账户。 */
    channelAccounts: z.array(channelAccountRuleSchema).max(50).optional(),
    /** 可选：同一台电脑上通过 CLAUDE_CONFIG_DIR 登录的其他 Claude 账户。 */
    claudeProfiles: z.array(claudeProfileSchema).max(20).optional(),
    /** 可选：Claude Code 来源配置；设置 profilesDir 后只采集该目录下的账号目录，不再读取默认 ~/.claude / ~/.claude.json。 */
    claude: claudeSourceSchema.optional(),
    /** 可选：Codex 本地记录读取器；目录不存在时该来源本轮为空。 */
    codex: codexSourceSchema.optional(),
    /** 可选：OpenCode 本地数据库读取器；数据库不存在时该来源本轮为空。 */
    opencode: opencodeSourceSchema.optional(),
    /** 可选：Antigravity CLI 本地会话库与状态栏额度缓存读取器；目录不存在时该来源本轮为空。 */
    agy: agySourceSchema.optional(),
    /** 可选：omp 会话记录读取器；目录不存在时该来源本轮为空。 */
    omp: ompSourceSchema.optional(),
    /** 可选：Command Code 额度读取；服务端已读取同一账户额度时设 enabled: false。 */
    commandcode: commandcodeSourceSchema.optional(),
    /** 可选：本机 OTEL 中转的监听端口，省略时使用 4319。 */
    otelRelay: otelRelaySchema.optional(),
    /** 可选：需要从采集器中排除的绝对目录列表（对 Claude、Codex、OpenCode、Antigravity、omp 等所有来源生效）。 */
    excludedDirs: z.array(z.string().startsWith("/")).max(50).optional(),
    /** 可选：sync 收尾时按间隔运行的额外任务，按登记顺序执行，名称不能重复。 */
    tasks: z
      .array(taskSchema)
      .max(20)
      .refine(
        (tasks) =>
          new Set(tasks.map((task) => task.name)).size === tasks.length,
        { message: "任务名称不能重复" },
      )
      .optional(),
  })
  .transform((config, context) => {
    const baseChannels = config.channelAccounts ?? DEFAULT_CHANNEL_ACCOUNTS;
    const channelById = new Map<string, ChannelAccountRule>();
    for (const rule of baseChannels) {
      if (!channelById.has(rule.id)) channelById.set(rule.id, rule);
    }
    let resolvedModelAccounts: ModelAccountRule[] | undefined;
    if (config.modelAccounts) {
      resolvedModelAccounts = [];
      for (const [index, raw] of config.modelAccounts.entries()) {
        const inherited = channelById.get(raw.id);
        const name = raw.name ?? inherited?.name;
        const platform = raw.platform ?? inherited?.platform;
        if (name === undefined) {
          context.addIssue({
            code: "custom",
            path: ["modelAccounts", index, "name"],
            message: `账户 ${raw.id} 未匹配任何渠道规则，必须指定 name`,
          });
        }
        if (platform === undefined) {
          context.addIssue({
            code: "custom",
            path: ["modelAccounts", index, "platform"],
            message: `账户 ${raw.id} 未匹配任何渠道规则，必须指定 platform`,
          });
        }
        if (name === undefined || platform === undefined) continue;
        resolvedModelAccounts.push({
          match: raw.match,
          id: raw.id,
          name,
          platform,
          // 命中基础渠道规则时省略 kind/plan 继承渠道定义，不再用默认 unknown 降级内置渠道。
          kind: raw.kind ?? inherited?.kind ?? "unknown",
          plan: raw.plan !== undefined ? raw.plan : (inherited?.plan ?? null),
        });
      }
    }
    // 同一账户 id 由模型映射与渠道规则共同维护时，资料必须完全一致。
    const conflict = accountProfileConflict([
      ...(resolvedModelAccounts ?? []).map((rule) => ({
        id: rule.id,
        name: rule.name,
        platform: rule.platform,
        kind: rule.kind,
        plan: rule.plan,
        label: `模型 ${rule.match}`,
      })),
      ...(config.channelAccounts ?? []).map((rule) => ({
        id: rule.id,
        name: rule.name,
        platform: rule.platform,
        kind: rule.kind,
        plan: rule.plan,
        label: `${rule.source}:${rule.channel}`,
      })),
    ]);
    if (conflict)
      context.addIssue({ code: "custom", path: [], message: conflict });
    const { modelAccounts: _rawModelAccounts, ...rest } = config;
    return {
      ...rest,
      ...(resolvedModelAccounts !== undefined
        ? { modelAccounts: resolvedModelAccounts }
        : {}),
    };
  });

export type CollectorConfig = z.infer<typeof configSchema>;

export function generateKey(): string {
  return `${INGEST_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/** 服务端只保存完整密钥的 SHA-256 十六进制摘要。 */
export function keyDigest(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function defaultSourceId(host: string = hostname()): string {
  const slug = host
    .toLowerCase()
    .replace(/\.local$/, "")
    .split(".")[0]!
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  return `claude-code-${slug || "mac"}`;
}

/** 服务地址只保留协议、主机与可选子路径；凭据、查询和片段一律拒绝。 */
export function normalizeServer(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`无效的服务地址: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("服务地址必须使用 https:// 或 http://");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("服务地址不能包含用户名、密码、查询参数或片段");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function isLoopback(server: string): boolean {
  const host = new URL(server).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

export interface ConfigIssue {
  path: string;
  message: string;
}

export type ConfigInspection =
  | { ok: true; config: CollectorConfig; version: string }
  | {
      ok: false;
      missing: boolean;
      error: string;
      issues: ConfigIssue[];
      version: string | null;
    };

export interface SanitizedCollectorConfig extends Omit<CollectorConfig, "key"> {
  keyDigest: string;
  ingestKeyEnv: string;
}

/** 对原文件字节计算版本哈希，供设置窗口写回时做乐观锁校验。 */
export function configContentVersion(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

/** 剥离明文写入密钥，供原生界面与状态 JSON 安全消费。 */
export function sanitizeConfigForUi(
  config: CollectorConfig,
): SanitizedCollectorConfig {
  const { key, ...rest } = config;
  const digest = keyDigest(key);
  return {
    ...rest,
    keyDigest: digest,
    ingestKeyEnv: `METERLEAF_INGEST_KEYS=${config.sourceId}:${digest}`,
  };
}

/** 读取并校验配置文件，返回结构化结果而不是直接抛错。 */
export function inspectConfig(path: string): ConfigInspection {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") {
      return {
        ok: false,
        missing: true,
        error: "尚未初始化，请先运行 meterleaf-collector init",
        issues: [],
        version: null,
      };
    }
    return {
      ok: false,
      missing: false,
      error: `无法读取配置文件: ${path}`,
      issues: [],
      version: null,
    };
  }
  const version = configContentVersion(raw);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    // 禁止透传解析器原文：手工编辑遗漏引号时，错误文本可能夹带明文写入密钥。
    const message = "配置文件 JSON 语法无效，请检查引号、逗号与括号格式";
    return {
      ok: false,
      missing: false,
      error: message,
      issues: [{ path: "", message }],
      version,
    };
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    const summary = issues
      .map((issue) =>
        issue.path ? `${issue.path}: ${issue.message}` : issue.message,
      )
      .slice(0, 3)
      .join("；");
    return {
      ok: false,
      missing: false,
      error: `配置文件格式无效: ${path}（${summary}）`,
      issues,
      version,
    };
  }
  return { ok: true, config: parsed.data, version };
}

export function loadConfig(path: string): CollectorConfig | null {
  const result = inspectConfig(path);
  if (result.ok) return result.config;
  if (result.missing) return null;
  throw new Error(result.error);
}

/** 原生界面允许修改的配置补丁；绝不允许通过补丁写入或读取 key、rules 或 tasks。 */
export interface CollectorConfigPatch {
  server?: string;
  statuslineCache?: string | null;
  claude?: {
    profilesDir?: string | null;
    statuslineCacheDir?: string | null;
  } | null;
  codex?: { enabled?: boolean; home?: string | null } | null;
  opencode?: { enabled?: boolean; database?: string | null } | null;
  agy?: {
    enabled?: boolean;
    quotaRefresh?: boolean | null;
    conversationsDir?: string | null;
    statuslineDir?: string | null;
    poolAccountsFile?: string | null;
    defaultPlan?: "plus" | "pro" | "ultra-5x" | "ultra-20x" | null;
  } | null;
  omp?: { enabled?: boolean; sessionsDir?: string | null } | null;
  commandcode?: {
    enabled?: boolean;
    authFile?: string | null;
    accountId?: string | null;
  } | null;
  otelRelay?: { port?: number } | null;
}

function cleanObject<T extends Record<string, unknown>>(
  obj: T,
): Partial<T> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== "") out[k] = v;
  }
  return Object.keys(out).length > 0 ? (out as Partial<T>) : undefined;
}

function mergeSection<T extends Record<string, unknown>>(
  current: T | undefined,
  patch: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
  if (patch === undefined) return current;
  if (patch === null) return undefined;
  const merged: Record<string, unknown> = { ...(current ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === "") delete merged[key];
    else if (value !== undefined) merged[key] = value;
  }
  return cleanObject(merged);
}

/** 将原生设置页的高频表单补丁安全合并到现有配置，保留密钥与低频归账规则/任务。 */
export function applyConfigPatch(
  current: CollectorConfig,
  patch: CollectorConfigPatch,
):
  | { ok: true; config: CollectorConfig }
  | { ok: false; error: string; issues: ConfigIssue[] } {
  const draft: Record<string, unknown> = { ...current };
  if (patch.server !== undefined) {
    try {
      draft.server = normalizeServer(patch.server);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: message,
        issues: [{ path: "server", message }],
      };
    }
  }
  if (patch.statuslineCache !== undefined) {
    if (patch.statuslineCache === null || patch.statuslineCache === "") {
      delete draft.statuslineCache;
    } else {
      draft.statuslineCache = patch.statuslineCache;
    }
  }
  for (const section of [
    "claude",
    "codex",
    "opencode",
    "agy",
    "omp",
    "commandcode",
    "otelRelay",
  ] as const) {
    if (patch[section] === undefined) continue;
    const nextSection = mergeSection(
      current[section] as Record<string, unknown> | undefined,
      patch[section] as Record<string, unknown> | null,
    );
    if (nextSection) draft[section] = nextSection;
    else delete draft[section];
  }
  const parsed = configSchema.safeParse(draft);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    const summary = issues
      .map((issue) =>
        issue.path ? `${issue.path}: ${issue.message}` : issue.message,
      )
      .slice(0, 3)
      .join("；");
    return { ok: false, error: summary, issues };
  }
  return { ok: true, config: parsed.data };
}

/** 配置含写入密钥，目录与文件都只允许当前用户访问；覆盖写入采用同目录临时文件原子替换。 */
export function saveConfig(
  dataDir: string,
  path: string,
  config: CollectorConfig,
  overwrite: boolean,
) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const content = `${JSON.stringify(config, null, 2)}\n`;
  if (!overwrite) {
    writeFileSync(path, content, { mode: 0o600, flag: "wx" });
    chmodSync(path, 0o600);
    return;
  }
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
