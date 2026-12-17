import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  accountFact,
  readClaudeJson,
  readClaudeJsonResult,
  type ClaudeAccount,
} from "./claude-code/account";
import {
  credentialModifiedAt,
  credentialPlanFrom,
  type ClaudeCredentialPlan,
  type CredentialLocation,
  type CredentialTextReader,
  type CredentialVersionReader,
} from "./claude-code/credential";
import { loginMoment } from "./claude-code/login";
import { quotaSnapshot } from "./claude-code/quota";
import type { ClaudeProfile } from "./config";
import { isPathExcluded } from "./excluded-dirs";
import {
  readStatuslineCache,
  statuslineQuotaSnapshot,
} from "./claude-code/statusline-cache";
import { attribute } from "./attribution";
import { modelAccountsDigest, type ModelAccountRule } from "./model-accounts";
import { UNATTRIBUTED_ACCOUNT_ID } from "./claude-code/account";
import {
  mayContainUsage,
  parseApiRequestStart,
  parseLine,
} from "./claude-code/usage";
import type {
  ClaudeSessionSpanInput,
  CollectorState,
  FileCursor,
  FileObservation,
} from "./state";

export interface CollectSources {
  /** Claude Code 会话目录，通常是 ~/.claude/projects。 */
  projectsDir: string;
  claudeJson: string;
  /** 可选：用户状态栏脚本写出的额度缓存 TSV。 */
  statuslineCache?: string | null;
  /** 可选：读取登录凭据中的套餐字段；未提供时只用 .claude.json 中的字段。 */
  credential?: {
    location: CredentialLocation;
    read: CredentialTextReader;
    version: CredentialVersionReader;
  } | null;
  /** 可选：模型到独立账户的映射，见 model-accounts.ts。 */
  modelAccounts?: readonly ModelAccountRule[];
  /** 可选：同一台电脑上通过 CLAUDE_CONFIG_DIR 登录的其他账户。 */
  claudeProfiles?: readonly ClaudeProfile[];
  /** 可选：仅采集该目录下的子目录账号；配置后跳过默认 ~/.claude / ~/.claude.json 及目录外的其他账户。 */
  claudeProfilesDir?: string | null;
  /** 可选：与 claudeProfilesDir 配合使用，按子目录名匹配 `<dir>/<name>.tsv` 作为状态栏额度缓存。 */
  claudeStatuslineCacheDir?: string | null;
  /** 可选：运行期会话归属 Span 分片目录（默认 `<dataDir>/claude-sessions`）。 */
  claudeSessionsDir?: string | null;
  /** 可选：需要排除的绝对目录列表（命中默认目录或额外账号目录时跳过）。 */
  excludedDirs?: readonly string[];
}

/** 额外账户本轮的结果；默认账户仍使用 CollectReport 顶部字段。 */
export interface ProfileReport {
  configDir: string;
  accountUuid: string | null;
  /** 跳过该项的原因；已处理时为 null。 */
  skipped: string | null;
  plan: string | null;
  credentialChecked: boolean;
  credentialPlanPending: boolean;
  pendingPlan: string | null;
  quotaRecorded: boolean;
  quotaSkipped: string | null;
  statuslineQuotaRecorded: boolean;
  statuslineQuotaSkipped: string | null;
  statuslineIgnoredLines: number;
}

export interface CollectReport {
  files: number;
  filesRead: number;
  bytesRead: number;
  rewound: number;
  lines: number;
  malformed: number;
  synthetic: number;
  changedEvents: number;
  reattributed: number;
  /** 本轮是否成功读取 ~/.claude.json；读不到时账户与额度本轮跳过。 */
  claudeJsonRead: boolean;
  accountUuid: string | null;
  /** 本轮是否读取了登录凭据；不需要时沿用已确认的套餐，不访问钥匙串。 */
  credentialChecked: boolean;
  /** 本轮是否采用了登录凭据中当前账户的套餐字段，含沿用此前确认的结果。 */
  credentialPlanRead: boolean;
  /** 本轮读到了套餐字段，但要等下一轮确认登录账户未变才采用。 */
  credentialPlanPending: boolean;
  /** 待确认的凭据换算出的套餐，供 scan 展示；未采用前不上报。 */
  pendingPlan: string | null;
  quotaRecorded: boolean;
  quotaSkipped: string | null;
  statuslineQuotaRecorded: boolean;
  statuslineQuotaSkipped: string | null;
  /** 状态栏额度缓存中被忽略的行数；其余有效行仍会上报。 */
  statuslineIgnoredLines: number;
  /** 额外 Claude 账户的本轮结果。 */
  profiles: ProfileReport[];
  /** 仅采集 profilesDir 时，根目录本身是否成功枚举。 */
  profilesRootReadable: boolean;
  /** 仅采集 profilesDir 时，根目录及子目录枚举是否完整；为 false 时不覆写本轮无法确认的受管 Claude 登录映射。 */
  profilesDiscoveryComplete: boolean;
  /** 根目录可读但单个候选子目录遇到非 ENOENT/ENOTDIR 错误而无法确认状态的路径。 */
  uncertainProfileDirs: string[];
}

const chunkBytes = 4 * 1024 * 1024;
const fingerprintBytes = 64;

const backupSegmentPattern = /(^|[._-])(bak|backup)([._-]|$)/i;

function isAbsentError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** 判断路径是否属于指定 profilesDir 的合法直接受管子目录（排除默认目录、根外路径、隐藏项与备份命名）。 */
export function isManagedProfileDir(
  configDir: string,
  profilesDir: string,
): boolean {
  if (!isAbsolute(configDir)) return false;
  const root = resolve(profilesDir);
  const resolved = resolve(configDir);
  if (dirname(resolved) !== root) return false;
  const name = basename(resolved);
  return (
    name.length > 0 && !name.startsWith(".") && !backupSegmentPattern.test(name)
  );
}

/**
 * 独占根目录本身不可枚举（如 EACCES）时，判断既有摘要中的某条目录是否允许保留：
 * 先按路径剔除默认目录及一切根外/非法命名项；对根内合法路径再做尽力 lstat 核查，
 * 已确认为缺失或软链接的立即剔除，仍遇权限/IO 错误无法确认的予以保留。
 */
export function canPreserveManagedProfileDir(
  configDir: string,
  profilesDir: string,
): boolean {
  if (!isManagedProfileDir(configDir, profilesDir)) return false;
  const resolved = resolve(configDir);
  try {
    if (!lstatSync(resolved).isDirectory()) return false;
  } catch (error) {
    return !isAbsentError(error);
  }
  try {
    if (!lstatSync(join(resolved, ".claude.json")).isFile()) return false;
  } catch (error) {
    return !isAbsentError(error);
  }
  return true;
}

interface ProfileDiscoveryResult {
  profiles: ClaudeProfile[];
  /** 根目录是否成功枚举；失败时不能推断任何子目录已移出。 */
  rootReadable: boolean;
  /** 根目录及所有候选子目录元数据均完整读取时为 true；否则跳过游标清理以避免误删。 */
  complete: boolean;
  /** 元数据读取失败（非 ENOENT/ENOTDIR）的子目录键后缀，清理元信息时保留。 */
  uncertainSuffixes: Set<string>;
  /** 元数据读取失败（非 ENOENT/ENOTDIR）的子目录绝对路径，供摘要合并保留对应受管映射。 */
  uncertainDirs: string[];
}

/**
 * 动态扫描指定根目录下的直接子目录作为 Claude 账号配置目录。
 * 使用 lstat 拒绝账号目录与 `.claude.json` 的软链接越界，忽略隐藏项、备份命名与不含
 * 普通文件 `.claude.json` 的目录；若提供状态栏缓存目录且 `<statuslineCacheDir>/<子目录名>.tsv`
 * 为普通文件，则自动关联该额度缓存。
 */
function scanClaudeProfiles(
  profilesDir: string,
  statuslineCacheDir?: string | null,
  excludedDirs?: readonly string[],
): ProfileDiscoveryResult {
  const root = resolve(profilesDir);
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return {
      profiles: [],
      rootReadable: false,
      complete: false,
      uncertainSuffixes: new Set(),
      uncertainDirs: [],
    };
  }
  const cacheRoot = statuslineCacheDir ? resolve(statuslineCacheDir) : null;
  const profiles: ClaudeProfile[] = [];
  const uncertainSuffixes = new Set<string>();
  const uncertainDirs: string[] = [];
  let complete = true;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || backupSegmentPattern.test(entry.name))
      continue;
    const configDir = join(root, entry.name);
    if (isPathExcluded(configDir, excludedDirs)) continue;
    try {
      // 拒绝账号目录软链接，防止指向 profilesDir 之外的账户。
      if (!lstatSync(configDir).isDirectory()) continue;
    } catch (error) {
      if (!isAbsentError(error)) {
        uncertainSuffixes.add(profileKeySuffix(configDir));
        uncertainDirs.push(configDir);
        complete = false;
      }
      continue;
    }
    try {
      // 拒绝 .claude.json 软链接，只接受该目录内的普通文件。
      if (!lstatSync(join(configDir, ".claude.json")).isFile()) continue;
    } catch (error) {
      if (!isAbsentError(error)) {
        uncertainSuffixes.add(profileKeySuffix(configDir));
        uncertainDirs.push(configDir);
        complete = false;
      }
      continue;
    }
    let statuslineCache: string | undefined;
    if (cacheRoot) {
      const candidate = join(cacheRoot, `${entry.name}.tsv`);
      try {
        if (lstatSync(candidate).isFile()) statuslineCache = candidate;
      } catch {
        // 状态栏缓存尚未生成或不可读时跳过关联。
      }
    }
    profiles.push({
      configDir,
      ...(statuslineCache ? { statuslineCache } : {}),
    });
  }
  return {
    profiles,
    rootReadable: true,
    complete,
    uncertainSuffixes,
    uncertainDirs,
  };
}

export function discoverClaudeProfiles(
  profilesDir: string,
  statuslineCacheDir?: string | null,
  excludedDirs?: readonly string[],
): ClaudeProfile[] {
  return scanClaudeProfiles(profilesDir, statuslineCacheDir, excludedDirs)
    .profiles;
}

function listSessionFilesWithStatus(root: string): {
  files: string[];
  complete: boolean;
} {
  const found: string[] = [];
  let complete = true;
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (!isAbsentError(error)) complete = false;
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith(".jsonl"))
        found.push(path);
    }
  };
  walk(root);
  return { files: found.sort(), complete };
}

/** 汇总指定账号目录各自的 `projects` 会话文件；多个目录软链接到同一位置时按真实路径去重。 */
function listProfileSessionFiles(profiles: readonly ClaudeProfile[]): {
  files: string[];
  complete: boolean;
} {
  const projectDirs = new Set<string>();
  let complete = true;
  for (const profile of profiles) {
    const candidate = join(resolve(profile.configDir), "projects");
    try {
      const real = realpathSync(candidate);
      if (statSync(real).isDirectory()) projectDirs.add(real);
    } catch (error) {
      if (!isAbsentError(error)) complete = false;
    }
  }
  const found = new Set<string>();
  for (const dir of [...projectDirs].sort()) {
    const result = listSessionFilesWithStatus(dir);
    if (!result.complete) complete = false;
    for (const file of result.files) found.add(file);
  }
  return { files: [...found].sort(), complete };
}

/** 递归列出会话 JSONL（含子代理目录）；读取期间被删除的目录直接忽略。 */
export function listSessionFiles(root: string): string[] {
  return listSessionFilesWithStatus(root).files;
}

function fingerprint(fd: number, offset: number): string {
  const length = Math.min(fingerprintBytes, offset);
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const read = readSync(
      fd,
      buffer,
      filled,
      length - filled,
      offset - length + filled,
    );
    if (read <= 0) break;
    filled += read;
  }
  return createHash("sha256").update(buffer.subarray(0, filled)).digest("hex");
}

/**
 * 增量读取一个会话文件。只以只读方式打开；只消费以换行结尾的完整行，
 * 末尾未写完的行留到下一轮。解析结果与新进度在同一事务提交。
 */
export function ingestFile(
  state: CollectorState,
  path: string,
  report: CollectReport,
  onLogin: (at: string) => void = () => {},
  options: { recordLoginHints?: boolean } = {},
) {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return;
    const identity = `${stat.dev}:${stat.ino}:${Math.round(stat.birthtimeMs)}`;
    const previous = state.cursor(path);
    let start = 0;
    if (previous && previous.identity === identity) {
      if (stat.size === previous.offset && stat.mtimeMs === previous.mtimeMs) {
        return;
      }
      if (
        stat.size >= previous.offset &&
        fingerprint(fd, previous.offset) === previous.fingerprint
      ) {
        start = previous.offset;
      } else {
        report.rewound += 1;
      }
    } else if (previous) {
      report.rewound += 1;
    }

    const observations = new Map<string, FileObservation>();
    const requestStarts = new Map<string, number>();
    const maxRequestDurationMs = 3_600_000;
    let lookedBackRequests = start === 0;
    const ensureRequestStartsLookback = () => {
      if (lookedBackRequests) return;
      lookedBackRequests = true;
      // 增量读取恰好落在请求发出与响应完成之间时，向前回看最近 512 KiB 以找回对应的 api-request。
      const lookbackBytes = 512 * 1024;
      const from = Math.max(0, start - lookbackBytes);
      const length = start - from;
      if (length <= 0) return;
      const buf = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const read = readSync(fd, buf, filled, length - filled, from + filled);
        if (read <= 0) break;
        filled += read;
      }
      const text = buf.subarray(0, filled).toString("utf8");
      const firstNewline = from > 0 ? text.indexOf("\n") : -1;
      const slice = firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
      for (const prevLine of slice.split("\n")) {
        const req = parseApiRequestStart(prevLine);
        if (req && !requestStarts.has(req.id))
          requestStarts.set(req.id, req.atMs);
      }
    };
    const handleLine = (raw: string) => {
      report.lines += 1;
      // 登录线索先于本文件的事件入库，本文件中切换前后的事件随即按切换时刻归属。
      if (options.recordLoginHints !== false) {
        const login = loginMoment(raw);
        if (login && state.recordLoginHint({ at: login, source: "transcript" }))
          onLogin(login);
      }
      const apiRequest = parseApiRequestStart(raw);
      if (apiRequest) {
        requestStarts.set(apiRequest.id, apiRequest.atMs);
        return;
      }
      if (!mayContainUsage(raw)) return;
      const result = parseLine(raw);
      if (result.kind === "malformed") report.malformed += 1;
      if (result.kind === "synthetic") report.synthetic += 1;
      if (result.kind !== "usage") return;
      for (const observation of result.observations) {
        let fact = observation.fact;
        let durationMs: number | null = null;
        if (observation.requestRef) {
          if (!requestStarts.has(observation.requestRef))
            ensureRequestStartsLookback();
          const startedAt = requestStarts.get(observation.requestRef);
          if (startedAt !== undefined) {
            const elapsed = Math.round(
              Date.parse(observation.timestamp) - startedAt,
            );
            if (
              Number.isSafeInteger(elapsed) &&
              elapsed > 0 &&
              elapsed <= maxRequestDurationMs
            ) {
              durationMs = elapsed;
              fact = {
                ...fact,
                metadata: { ...fact.metadata, duration_ms: elapsed },
              };
            }
          }
        }
        const seen = observations.get(observation.key);
        if (!seen) {
          observations.set(observation.key, {
            key: observation.key,
            firstTimestamp: observation.timestamp,
            observedAt: observation.timestamp,
            total: observation.total,
            fact,
          });
        } else if (observation.total > seen.total) {
          const previousDuration =
            typeof seen.fact.metadata.duration_ms === "number"
              ? seen.fact.metadata.duration_ms
              : null;
          if (
            previousDuration !== null &&
            (durationMs === null || previousDuration > durationMs)
          ) {
            fact = {
              ...fact,
              metadata: { ...fact.metadata, duration_ms: previousDuration },
            };
          }
          seen.total = observation.total;
          seen.observedAt = observation.timestamp;
          seen.fact = fact;
        } else if (observation.total === seen.total && durationMs !== null) {
          const previousDuration =
            typeof seen.fact.metadata.duration_ms === "number"
              ? seen.fact.metadata.duration_ms
              : null;
          if (previousDuration === null || durationMs > previousDuration) {
            seen.observedAt = observation.timestamp;
            seen.fact = {
              ...seen.fact,
              metadata: { ...seen.fact.metadata, duration_ms: durationMs },
            };
          }
        }
      }
    };

    // 只读到打开时的文件长度，使记录的修改时间与已读内容对应。
    let position = start;
    let consumed = start;
    let carry: Buffer[] = [];
    while (position < stat.size) {
      const length = Math.min(chunkBytes, stat.size - position);
      const chunk = Buffer.allocUnsafe(length);
      const read = readSync(fd, chunk, 0, length, position);
      if (read <= 0) break;
      const chunkStart = position;
      position += read;
      report.bytesRead += read;
      let lineStart = 0;
      for (;;) {
        const newline = chunk.indexOf(10, lineStart);
        if (newline < 0 || newline >= read) break;
        let line = chunk.subarray(lineStart, newline);
        if (carry.length > 0) {
          line = Buffer.concat([...carry, line]);
          carry = [];
        }
        if (line.length > 0) handleLine(line.toString("utf8"));
        consumed = chunkStart + newline + 1;
        lineStart = newline + 1;
      }
      if (lineStart < read) carry.push(chunk.subarray(lineStart, read));
    }

    const cursor: FileCursor = {
      identity,
      offset: consumed,
      fingerprint: fingerprint(fd, consumed),
      mtimeMs: stat.mtimeMs,
    };
    report.filesRead += 1;
    report.changedEvents += state.applyFile(path, cursor, [
      ...observations.values(),
    ]);
  } finally {
    closeSync(fd);
  }
}

export function emptyReport(): CollectReport {
  return {
    files: 0,
    filesRead: 0,
    bytesRead: 0,
    rewound: 0,
    lines: 0,
    malformed: 0,
    synthetic: 0,
    changedEvents: 0,
    reattributed: 0,
    claudeJsonRead: false,
    accountUuid: null,
    credentialChecked: false,
    credentialPlanRead: false,
    credentialPlanPending: false,
    pendingPlan: null,
    quotaRecorded: false,
    quotaSkipped: null,
    statuslineQuotaRecorded: false,
    statuslineQuotaSkipped: null,
    statuslineIgnoredLines: 0,
    profiles: [],
    profilesRootReadable: true,
    profilesDiscoveryComplete: true,
    uncertainProfileDirs: [],
  };
}

const attributionRulesKey = "attribution_rules";
/**
 * 归属规则版本；变化时按新规则重新归属全部事件。2 起不同账户之间的空档按切换时刻分配；
 * 3 起非 Claude 模型按模型映射归入独立账户，映射内容变化也触发重新归属。
 */
const attributionRules = "3";
/**
 * 推送的用量元数据从这一版起带 attribution（model / timeline）。升级时要把已推送事件
 * 重发一次，服务端才能区分模型映射与时间线归属；这与归属规则版本分开记录，
 * 避免只因载荷字段变化就重新计算归属。
 */
const usageMetadataKey = "usage_metadata_version";
const usageMetadataVersion = "1";
const credentialCandidateKey = "credential_plan_candidate";
const credentialCheckKey = "credential_plan_check";
/** 读不到凭据修改标记时，退回按此间隔复查。 */
const credentialFallbackMs = 24 * 60 * 60_000;

/** 最近一次为当前账户读取凭据的结果；plan 是已确认的套餐，读取失败时沿用此前的确认结果。 */
interface CredentialCheck {
  accountUuid: string;
  /** .claude.json 中与套餐相关的字段；变化时立即重新读取。 */
  signals: string;
  /** 读取时凭据的修改标记；凭据未被改写时，其中的套餐不会变。 */
  version: string | null;
  checkedAt: string;
  plan: ClaudeCredentialPlan | null;
}

function credentialSignals(account: ClaudeAccount): string {
  return JSON.stringify([
    account.organizationUuid,
    account.organizationType,
    account.rateLimitTier,
    account.billingType,
    account.seatTier,
  ]);
}

/** 默认账户与每个额外账户分别保存待确认状态，避免切换目录时互相覆盖。 */
interface CredentialReport {
  credentialChecked: boolean;
  credentialPlanPending: boolean;
  pendingPlan: string | null;
}

function readCredentialCheck(
  state: CollectorState,
  key: string,
): CredentialCheck | null {
  const raw = state.getMeta(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CredentialCheck;
  } catch {
    return null;
  }
}

/**
 * 凭据含访问令牌，只在其中的套餐可能变化时读取：登录账户或其套餐字段变化、等待第二轮
 * 确认，或凭据被改写（登录、令牌刷新、套餐变化都会改写）。修改标记只取条目属性，
 * 不读取令牌；读不到标记时每天复查一次。其余轮次沿用已确认的套餐。
 */
function credentialDue(
  state: CollectorState,
  check: CredentialCheck | null,
  account: ClaudeAccount,
  version: string | null,
  now: Date,
  candidateKey: string,
): boolean {
  if (
    !check ||
    check.accountUuid !== account.accountUuid ||
    check.signals !== credentialSignals(account)
  )
    return true;
  const candidate = state.getMeta(candidateKey) ?? "";
  const confirmed = check.plan
    ? JSON.stringify({ accountUuid: check.accountUuid, plan: check.plan })
    : "";
  if (candidate && candidate !== confirmed) return true;
  if (version !== null) return version !== check.version;
  const elapsed = now.getTime() - Date.parse(check.checkedAt);
  // 时钟回拨或记录损坏时按到期处理。
  return !(elapsed >= 0) || elapsed >= credentialFallbackMs;
}

/**
 * 凭据只代表读取时登录的账户，且不带账户 UUID。Claude Code 登录新账户时先写凭据、
 * 后写 .claude.json，这几秒内两者分属不同账户。读取后再确认一次登录账户，并且只采用
 * 连续两轮都对同一账户读到的同一套餐；切换中途读到的组合不会持续到下一轮，
 * 不会把新账户的套餐记到旧账户上。代价是套餐晚一轮出现。等待确认期间沿用此前确认的套餐。
 */
function currentCredentialPlan(
  state: CollectorState,
  sources: Pick<CollectSources, "claudeJson" | "credential">,
  account: ClaudeAccount,
  report: CredentialReport,
  now: Date,
  version: string | null,
  options: { keySuffix?: string; location?: CredentialLocation } = {},
): ClaudeCredentialPlan | null {
  if (!sources.credential) return null;
  const { read } = sources.credential;
  const location = options.location ?? sources.credential.location;
  const suffix = options.keySuffix ? `:${options.keySuffix}` : "";
  const candidateKey = `${credentialCandidateKey}${suffix}`;
  const checkKey = `${credentialCheckKey}${suffix}`;
  const check = readCredentialCheck(state, checkKey);
  const sameAccount =
    check?.accountUuid === account.accountUuid &&
    check.signals === credentialSignals(account);
  const known = sameAccount ? check.plan : null;
  if (!credentialDue(state, check, account, version, now, candidateKey))
    return known;

  report.credentialChecked = true;
  const plan = credentialPlanFrom(read(location));
  const confirmed = readClaudeJson(sources.claudeJson);
  const candidate =
    plan && confirmed?.account?.accountUuid === account.accountUuid
      ? JSON.stringify({ accountUuid: account.accountUuid, plan })
      : "";
  const previous = state.getMeta(candidateKey);
  if (previous !== candidate) state.setMeta(candidateKey, candidate);
  const record = (result: ClaudeCredentialPlan | null) =>
    state.setMeta(
      checkKey,
      JSON.stringify({
        accountUuid: account.accountUuid,
        signals: credentialSignals(account),
        version,
        checkedAt: now.toISOString(),
        plan: result,
      } satisfies CredentialCheck),
    );
  // 读不到时（例如钥匙串拒绝访问）沿用此前的套餐，等凭据下次改写再试。
  if (!candidate) {
    record(known);
    return known;
  }
  if (previous !== candidate) {
    report.credentialPlanPending = true;
    report.pendingPlan = accountFact(account, plan).plan;
    return known;
  }
  record(plan);
  return plan;
}

/**
 * 新版 Claude Code 的 .claude.json 不含组织类型和速率档位，本轮凭据又不可用时，
 * 只能得到不完整的套餐，例如 Team 席位读不出档位。这时沿用此前为该账户记录的套餐与类型，
 * 避免套餐在两次采集之间来回变化；旧版字段齐全或凭据可用时以本轮结果为准。
 */
function stickyAccountFact(
  state: CollectorState,
  account: ClaudeAccount,
  credential: ReturnType<typeof credentialPlanFrom>,
) {
  const fact = accountFact(account, credential);
  if (credential || account.organizationType !== null) return fact;
  const previous = state.account(account.accountUuid);
  if (!previous) return fact;
  return {
    ...fact,
    plan: previous.plan ?? fact.plan,
    kind: fact.kind === "unknown" ? previous.kind : fact.kind,
  };
}

/**
 * 清理已移出采集范围的 Claude 目录遗留状态：
 * 仅采集 profilesDir 时始终清除默认目录的凭据检查、额度摘要、时间线与历史绑定；
 * 子目录元信息仅在根目录成功枚举时清理，并跳过本轮读取出错无法确认状态的子目录键。
 */
function pruneStaleClaudeMeta(
  state: CollectorState,
  discovery: ProfileDiscoveryResult,
) {
  const activeSuffixes = new Set(
    discovery.profiles.map((profile) => profileKeySuffix(profile.configDir)),
  );
  state.clearDefaultTimeline();
  state.write(() => {
    state.deleteMeta(credentialCheckKey);
    state.deleteMeta(credentialCandidateKey);
    state.deleteMeta("last_quota_hash");
    state.deleteMeta("last_quota_hash:statusline");
    if (!discovery.rootReadable) return;
    for (const prefix of [
      `${credentialCheckKey}:`,
      `${credentialCandidateKey}:`,
      "last_quota_hash:claude-json:",
      "last_quota_hash:statusline:",
    ]) {
      for (const row of state.metaByPrefix(prefix)) {
        const suffix = row.key.slice(prefix.length);
        if (
          !activeSuffixes.has(suffix) &&
          !discovery.uncertainSuffixes.has(suffix)
        ) {
          state.deleteMeta(row.key);
        }
      }
    }
  });
}

const claudeSessionShardPattern = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const claudeSessionShardRetentionMs = 7 * 24 * 60 * 60 * 1000;

/**
 * 增量消费包装脚本写出的按日分片运行期会话 Span（`<dataDir>/claude-sessions/YYYY-MM-DD.jsonl`）：
 * - 拒绝软链接文件；
 * - 自动清理超过 7 天的历史日期分片与游标；
 * - 仅绑定当轮已发现且有效的 `resolve(configDir) -> accountUuid` 映射，跳过无效或无匹配行。
 */
function consumeClaudeSessionSpans(
  state: CollectorState,
  sessionsDir: string | null | undefined,
  configDirToAccount: ReadonlyMap<string, string>,
  now: Date,
) {
  if (!sessionsDir) return;
  let entries;
  try {
    entries = readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const nowMs = now.getTime();
  const cutoffMs = nowMs - claudeSessionShardRetentionMs;
  const present = new Set<string>();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.name.endsWith(".jsonl")) continue;
    const filePath = join(sessionsDir, entry.name);
    try {
      if (!lstatSync(filePath).isFile()) continue;
    } catch {
      continue;
    }
    const dayMatch = claudeSessionShardPattern.exec(entry.name);
    if (dayMatch) {
      const dayEndMs = Date.parse(`${dayMatch[1]}T23:59:59.999Z`);
      if (Number.isFinite(dayEndMs) && dayEndMs < cutoffMs) {
        try {
          rmSync(filePath, { force: true });
        } catch {
          // 删除失败不阻断本轮采集。
        }
        continue;
      }
    }
    present.add(filePath);
    let fd: number;
    try {
      fd = openSync(filePath, "r");
    } catch {
      continue;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) continue;
      const identity = `${stat.dev}:${stat.ino}:${Math.round(stat.birthtimeMs)}`;
      const previous = state.claudeSessionFile(filePath);
      if (
        previous &&
        previous.identity === identity &&
        stat.size === previous.offset &&
        stat.mtimeMs === previous.mtimeMs
      ) {
        continue;
      }
      const start =
        previous &&
        previous.identity === identity &&
        stat.size >= previous.offset
          ? previous.offset
          : 0;
      const spans: ClaudeSessionSpanInput[] = [];
      let position = start;
      let consumed = start;
      let carry: Buffer[] = [];
      const handleLine = (raw: string) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          return;
        const item = parsed as Record<string, unknown>;
        if (
          typeof item.sessionId !== "string" ||
          item.sessionId.length === 0 ||
          item.sessionId.length > 128 ||
          typeof item.pid !== "number" ||
          !Number.isSafeInteger(item.pid) ||
          item.pid <= 0 ||
          typeof item.configDir !== "string" ||
          !isAbsolute(item.configDir) ||
          typeof item.ts !== "number" ||
          !Number.isFinite(item.ts) ||
          item.ts <= 0
        ) {
          return;
        }
        const normalizedDir = resolve(item.configDir);
        const accountUuid = configDirToAccount.get(normalizedDir);
        if (!accountUuid) return;
        spans.push({
          sessionId: item.sessionId,
          pid: item.pid,
          configDir: normalizedDir,
          accountUuid,
          tsMs: Math.round(item.ts),
        });
      };
      while (position < stat.size) {
        const length = Math.min(chunkBytes, stat.size - position);
        const chunk = Buffer.allocUnsafe(length);
        const read = readSync(fd, chunk, 0, length, position);
        if (read <= 0) break;
        const chunkStart = position;
        position += read;
        let lineStart = 0;
        for (;;) {
          const newline = chunk.indexOf(10, lineStart);
          if (newline < 0 || newline >= read) break;
          let line = chunk.subarray(lineStart, newline);
          if (carry.length > 0) {
            line = Buffer.concat([...carry, line]);
            carry = [];
          }
          if (line.length > 0) handleLine(line.toString("utf8"));
          consumed = chunkStart + newline + 1;
          lineStart = newline + 1;
        }
        if (lineStart < read) carry.push(chunk.subarray(lineStart, read));
      }
      state.write(() => {
        if (spans.length > 0) state.upsertClaudeSessionSpans(spans, nowMs);
        state.saveClaudeSessionFile({
          path: filePath,
          offset: consumed,
          identity,
          mtimeMs: stat.mtimeMs,
        });
      });
    } finally {
      closeSync(fd);
    }
  }
  state.forgetMissingClaudeSessionFiles(present);
}

/**
 * 一轮采集：先记录当前登录账户并收集各 profile 映射、增量消费运行期会话 Span，
 * 按新时间线修正归属，再读取会话增量并补归属近期未归属事件；最后记录额度快照。
 *
 * 读取期间 Claude Code 仍在写入，晚于开始时刻的记录落在观察区间之外。读完后再确认一次
 * 登录账户：未变化时把区间延长到确认时刻，这些记录与状态栏采样随即归入该账户；
 * 期间切换了账户则保持无法判断。finishedAt 给出确认时刻，测试可固定它。
 */
export function collect(
  state: CollectorState,
  sources: CollectSources,
  now: Date = new Date(),
  finishedAt: () => Date = () => now,
): CollectReport {
  const report = emptyReport();
  const modelAccounts = sources.modelAccounts ?? [];
  state.setModelAccounts(modelAccounts);
  const rules = `${attributionRules}:${modelAccountsDigest(modelAccounts)}`;
  const excludedDirs = sources.excludedDirs;
  const exclusive = Boolean(sources.claudeProfilesDir);
  const defaultExcluded =
    !exclusive &&
    (isPathExcluded(dirname(resolve(sources.projectsDir)), excludedDirs) ||
      isPathExcluded(sources.projectsDir, excludedDirs));
  const skipDefault = exclusive || defaultExcluded;
  const discovery = exclusive
    ? scanClaudeProfiles(
        sources.claudeProfilesDir!,
        sources.claudeStatuslineCacheDir ?? null,
        excludedDirs,
      )
    : null;
  const profiles = discovery
    ? discovery.profiles
    : (sources.claudeProfiles ?? []).filter(
        (profile) => !isPathExcluded(profile.configDir, excludedDirs),
      );
  if (discovery) {
    report.profilesRootReadable = discovery.rootReadable;
    report.profilesDiscoveryComplete = discovery.complete;
    report.uncertainProfileDirs = discovery.uncertainDirs;
    pruneStaleClaudeMeta(state, discovery);
  }

  const snapshot = skipDefault ? null : readClaudeJson(sources.claudeJson);
  const configDirToAccount = new Map<string, string>();
  report.claudeJsonRead = snapshot !== null;
  if (snapshot?.account) {
    report.accountUuid = snapshot.account.accountUuid;
    const defaultConfigDir = resolve(dirname(resolve(sources.projectsDir)));
    try {
      if (lstatSync(defaultConfigDir).isDirectory()) {
        configDirToAccount.set(defaultConfigDir, snapshot.account.accountUuid);
      }
    } catch {
      // 默认目录不存在或不可读时跳过 Span 映射。
    }
    // 先取凭据修改标记再读原文：两者之间凭据被改写时，下一轮标记不同，会再读一次。
    const version = sources.credential
      ? sources.credential.version(sources.credential.location)
      : null;
    const credential = currentCredentialPlan(
      state,
      sources,
      snapshot.account,
      report,
      now,
      version,
    );
    report.credentialPlanRead = credential !== null;
    state.upsertAccount(stickyAccountFact(state, snapshot.account, credential));
    const previous = state.segments().at(-1);
    const modifiedAt = credentialModifiedAt(version);
    // 换了账户时，凭据最近一次改写通常就是这次登录，作为会话记录之外的切换线索。
    if (
      previous &&
      previous.accountUuid !== snapshot.account.accountUuid &&
      modifiedAt
    )
      state.recordLoginHint({ at: modifiedAt, source: "credential" });
    const since = state.observeAccount(
      snapshot.account.accountUuid,
      now.toISOString(),
    );
    report.reattributed += state.reattribute(since);
  }

  // 先收集各 profile 账户映射，再消费运行期会话 Span，最后读取 Claude Code 会话 JSONL。
  for (const profile of profiles) {
    const profileReport = collectProfile(
      state,
      sources,
      profile,
      report.accountUuid,
      now,
      {
        rejectSymlinkCredentialFile: exclusive,
        onReadFailure: exclusive
          ? () => {
              report.profilesDiscoveryComplete = false;
              if (!report.uncertainProfileDirs.includes(profile.configDir)) {
                report.uncertainProfileDirs.push(profile.configDir);
              }
            }
          : undefined,
      },
    );
    report.profiles.push(profileReport);
    if (profileReport.accountUuid) {
      const resolvedDir = resolve(profile.configDir);
      try {
        if (lstatSync(resolvedDir).isDirectory()) {
          configDirToAccount.set(resolvedDir, profileReport.accountUuid);
        }
      } catch {
        // 拒绝软链接或不可访问目录进入 Span 映射。
      }
    }
  }
  consumeClaudeSessionSpans(
    state,
    sources.claudeSessionsDir,
    configDirToAccount,
    now,
  );

  // 规则或模型映射与上次不同（含早期版本把空档记为未归属）时，按现行规则把已有事件重新归属一次。
  if (state.getMeta(attributionRulesKey) !== rules) {
    report.reattributed += state.reattribute(null, {
      preserveTimelineAttribution: exclusive,
    });
    state.setMeta(attributionRulesKey, rules);
  }
  if (state.getMeta(usageMetadataKey) !== usageMetadataVersion) {
    state.requeueUsage();
    state.setMeta(usageMetadataKey, usageMetadataVersion);
  }

  const sessionScan = exclusive
    ? listProfileSessionFiles(profiles)
    : defaultExcluded
      ? { files: [], complete: true }
      : { files: listSessionFiles(sources.projectsDir), complete: true };
  const files = sessionScan.files;
  report.files = files.length;
  let earliestLogin: string | null = null;
  for (const path of files)
    ingestFile(
      state,
      path,
      report,
      (at) => {
        if (!skipDefault && (earliestLogin === null || at < earliestLogin))
          earliestLogin = at;
      },
      { recordLoginHints: !skipDefault },
    );
  // 本轮新读到的登录线索可能改变此前文件里空档事件的归属。
  if (!skipDefault && earliestLogin !== null) {
    const since = state.gapStart(earliestLogin);
    if (since !== null) report.reattributed += state.reattribute(since);
  }
  // 独占模式下仅在目录与会话枚举均完整时清理缺失游标，避免临时权限或 IO 失败导致误清；默认目录被排除时保留既有游标。
  if (
    !defaultExcluded &&
    (!exclusive || (discovery!.complete && sessionScan.complete))
  ) {
    state.forgetMissingFiles(new Set(files));
  }

  // 先读状态栏缓存再确认账户，使采样时刻不晚于确认时刻。
  const cache =
    !skipDefault && sources.statuslineCache
      ? readStatuslineCache(sources.statuslineCache)
      : undefined;
  if (snapshot?.account) {
    const accountUuid = snapshot.account.accountUuid;
    const confirmedAt = finishedAt().toISOString();
    const confirmed = readClaudeJson(sources.claudeJson);
    if (confirmed?.account?.accountUuid === accountUuid) {
      const since = state.observeAccount(accountUuid, confirmedAt);
      report.reattributed += state.reattribute(since);
    }
  }

  if (snapshot?.utilization) {
    const quota = quotaSnapshot(snapshot.utilization);
    if (!quota) {
      report.quotaSkipped = "额度缓存缺少账户或窗口";
    } else if (!state.account(quota.quotas[0]!.accountExternalId)) {
      // 缓存可能来自此前登录的其他账户，未知账户的额度不能挂到当前账户上。
      report.quotaSkipped = "额度缓存属于未观察到的账户";
    } else {
      report.quotaRecorded = state.recordQuota(quota);
    }
  }

  if (cache !== undefined) {
    if (!cache) {
      report.statuslineQuotaSkipped = "状态栏额度缓存不存在或格式无效";
    } else {
      report.statuslineIgnoredLines = cache.ignoredLines;
      // 文件不带账户，按采样时刻所在的登录区间归属；切换前后无法判断时不上报。
      const account = attribute(
        cache.sampledAt,
        state.segments(),
        state.binding(),
      );
      if (account === UNATTRIBUTED_ACCOUNT_ID || !state.account(account)) {
        report.statuslineQuotaSkipped = "无法确定状态栏额度采样时的登录账户";
      } else {
        report.statuslineQuotaRecorded = state.recordQuota(
          statuslineQuotaSnapshot(cache, account),
          "statusline",
        );
      }
    }
  }

  // 本轮末尾再增量消费一次并补归属：消除会话 JSONL 先落盘、运行期会话 Span 分片后刷盘的毫秒竞态。
  consumeClaudeSessionSpans(
    state,
    sources.claudeSessionsDir,
    configDirToAccount,
    now,
  );
  report.reattributed += state.backfillUnattributedBySessionSpans(
    new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
  );

  // 独占多账户目录完整枚举无错误时上报当前活跃账户集合，供服务端自动归档移出账号、恢复重新加入的账号。
  if (
    exclusive &&
    report.profilesRootReadable &&
    report.profilesDiscoveryComplete
  ) {
    const activeUuids = report.profiles
      .map((profile) => profile.accountUuid)
      .filter((uuid): uuid is string => Boolean(uuid));
    state.recordManagedScope("claude-profiles", activeUuids);
  }
  return report;
}

/** 额外账户的本地状态键后缀；默认账户不带后缀，已有安装不必重新确认。 */
function profileKeySuffix(configDir: string): string {
  return createHash("sha256").update(configDir).digest("hex").slice(0, 8);
}

/**
 * 额外账户从自己的 CLAUDE_CONFIG_DIR 读取账户、凭据套餐与额度，但不写入登录时间线：
 * 会话记录只有默认目录，时间线也只代表默认账户。额度归属不靠时间线，
 * 而是凭这个目录自己的 .claude.json 与配置的额度缓存。
 */
function collectProfile(
  state: CollectorState,
  sources: CollectSources,
  profile: ClaudeProfile,
  defaultAccountUuid: string | null,
  now: Date,
  options: {
    rejectSymlinkCredentialFile?: boolean;
    onReadFailure?: () => void;
  } = {},
): ProfileReport {
  const configDir = resolve(profile.configDir);
  const claudeJson = join(configDir, ".claude.json");
  // 钥匙串条目名按用户设置的原始 CLAUDE_CONFIG_DIR 计算，不能用解析后的路径。
  const keySuffix = profileKeySuffix(profile.configDir);
  const result: ProfileReport = {
    configDir: profile.configDir,
    accountUuid: null,
    skipped: null,
    plan: null,
    credentialChecked: false,
    credentialPlanPending: false,
    pendingPlan: null,
    quotaRecorded: false,
    quotaSkipped: null,
    statuslineQuotaRecorded: false,
    statuslineQuotaSkipped: null,
    statuslineIgnoredLines: 0,
  };
  const readResult = readClaudeJsonResult(claudeJson);
  if (readResult.kind !== "ok") {
    if (readResult.kind === "unreadable") options.onReadFailure?.();
    result.skipped = "未能读取 .claude.json 或未登录";
    return result;
  }
  const snapshot = readResult.snapshot;
  if (!snapshot.account) {
    result.skipped = "未能读取 .claude.json 或未登录";
    return result;
  }
  const account = snapshot.account;
  result.accountUuid = account.accountUuid;
  // 同一账户可能同时是默认目录的登录账户，重复上报只会互相覆盖。
  if (defaultAccountUuid && account.accountUuid === defaultAccountUuid) {
    result.skipped = "与默认账户相同";
    return result;
  }
  const location: CredentialLocation = {
    claudeRoot: configDir,
    configDir: profile.configDir,
    ...(options.rejectSymlinkCredentialFile ? { rejectSymlinkFile: true } : {}),
  };
  const version = sources.credential?.version(location) ?? null;
  const credential = currentCredentialPlan(
    state,
    { claudeJson, credential: sources.credential },
    account,
    result,
    now,
    version,
    { keySuffix, location },
  );
  state.upsertAccount(stickyAccountFact(state, account, credential));
  result.plan = state.account(account.accountUuid)?.plan ?? null;

  if (snapshot.utilization) {
    const quota = quotaSnapshot(snapshot.utilization);
    if (!quota) {
      result.quotaSkipped = "额度缓存缺少账户或窗口";
    } else if (quota.quotas[0]!.accountExternalId !== account.accountUuid) {
      result.quotaSkipped = "额度缓存属于其他账户";
    } else {
      result.quotaRecorded = state.recordQuota(
        quota,
        `claude-json:${keySuffix}`,
      );
    }
  }

  if (profile.statuslineCache) {
    const cache = readStatuslineCache(profile.statuslineCache);
    if (!cache) {
      result.statuslineQuotaSkipped = "状态栏额度缓存不存在或格式无效";
    } else {
      result.statuslineIgnoredLines = cache.ignoredLines;
      // 文件不带账户：只有同一目录在读缓存前后仍是同一账户时才归属。
      const confirmed = readClaudeJson(claudeJson);
      if (confirmed?.account?.accountUuid !== account.accountUuid) {
        result.statuslineQuotaSkipped = "读取前后登录账户不一致";
      } else {
        result.statuslineQuotaRecorded = state.recordQuota(
          statuslineQuotaSnapshot(cache, account.accountUuid),
          `statusline:${keySuffix}`,
        );
      }
    }
  }
  return result;
}
