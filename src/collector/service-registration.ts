import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import {
  controlService,
  kickstartService,
  printService,
  SERVICE_AGENTS,
  SERVICE_HELPER,
  type ServiceAgent,
  type ServiceStatus,
} from "./launchd";

/**
 * 后台任务登记的核对与重新登记。
 *
 * 系统登记后台任务时会记住注册助手的代码签名。临时签名随助手内容变化（例如更新 Xcode 后
 * 重新构建），旧登记随之失效：launchd 每次启动都失败，SMAppService 却仍报告「已启用」。
 * 因此登记后要向 launchd 确认任务真的启动，并记下登记时的助手内容供下次比较。
 *
 * 注销不会删除系统保存的签名，重新注册时仍沿用旧签名。登记后第一次启动被拒时系统不更新它；
 * 第二次启动被拒（launchd 报 78）后才作废旧记录、按当前助手重建，之后再登记一次才能启动。
 * 若在第二次启动前就注销重来，等待多久都不会恢复。
 */

/** 注销后等待原进程退出，再重新注册。 */
const REREGISTER_DELAY_MS = 5_000;
const REGISTER_ATTEMPTS = 2;
const POLL_INTERVAL_MS = 1_000;
/** launchd 两次启动至少间隔 10 秒，等待上限须大于它。 */
const POLL_LIMIT = 15;

export type LaunchState = "started" | "failed" | "pending" | "missing";

export interface ServiceOps {
  status(agent: ServiceAgent): ServiceStatus;
  control(
    agent: ServiceAgent,
    action: "register" | "unregister",
  ): { ok: boolean; status: ServiceStatus; output: string };
  /** launchctl print 的输出；任务未加载时为 null。 */
  print(agent: ServiceAgent): string | null;
  /** 要求 launchd 立即启动任务，不等下一次定时。 */
  kickstart(agent: ServiceAgent): void;
  sleep(ms: number): void;
}

export function serviceOps(bundle: string): ServiceOps {
  return {
    status: (agent) => controlService(bundle, "status", agent.plistName).status,
    control: (agent, action) => controlService(bundle, action, agent.plistName),
    print: (agent) => printService(agent.label),
    kickstart: (agent) => kickstartService(agent.label),
    sleep: (ms) => Bun.sleepSync(ms),
  };
}

function launchField(output: string, name: string): string | undefined {
  return new RegExp(`^\\t${name} = (.*)$`, "m").exec(output)?.[1]?.trim();
}

/** launchd 报 78 说明系统已作废旧签名并重建记录，但当前这次登记仍带着旧签名。 */
function signatureRefreshed(output: string | null): boolean {
  return (
    output !== null && /^78\b/.test(launchField(output, "last exit code") ?? "")
  );
}

/**
 * 从 launchctl print 判断系统是否允许任务启动，只看任务自身的行（缩进一级）。
 * 采集器自身以非零状态退出（例如服务端不可达）说明已经启动过，不算登记失效。
 */
export function parseLaunchState(output: string | null): LaunchState {
  if (output === null) return "missing";
  const field = (name: string) => launchField(output, name);
  if (field("state") === "running") return "started";
  if (
    field("job state") === "spawn failed" ||
    signatureRefreshed(output) ||
    /^\tlast .*OS_REASON_CODESIGNING/m.test(output)
  ) {
    return "failed";
  }
  return /^\d+/.test(field("last exit code") ?? "") ? "started" : "pending";
}

/** 等待各任务启动，返回未能启动的。连续两次得到同一结果才算数，避免把启动瞬间当作成功。 */
function waitForLaunch(
  agents: readonly ServiceAgent[],
  ops: ServiceOps,
): ServiceAgent[] {
  const previous = new Map<ServiceAgent, LaunchState>();
  const failed: ServiceAgent[] = [];
  let waiting = [...agents];
  for (let poll = 0; poll < POLL_LIMIT && waiting.length > 0; poll += 1) {
    ops.sleep(POLL_INTERVAL_MS);
    waiting = waiting.filter((agent) => {
      const state = parseLaunchState(ops.print(agent));
      const settled =
        state === previous.get(agent) &&
        (state === "started" || state === "failed");
      previous.set(agent, state);
      if (settled && state === "failed") failed.push(agent);
      return !settled;
    });
  }
  return [...failed, ...waiting];
}

/** 让被拒绝的任务再启动一次，等系统按当前助手更新签名。超时也继续，由下一次登记结果判断。 */
function waitForSignatureRefresh(
  agents: readonly ServiceAgent[],
  ops: ServiceOps,
) {
  const stale = () =>
    agents.filter((agent) => !signatureRefreshed(ops.print(agent)));
  let waiting = stale();
  for (const agent of waiting) ops.kickstart(agent);
  for (let poll = 0; poll < POLL_LIMIT && waiting.length > 0; poll += 1) {
    ops.sleep(POLL_INTERVAL_MS);
    waiting = stale();
  }
}

export interface RegistrationResult {
  started: ServiceAgent[];
  needsApproval: ServiceAgent[];
  failed: ServiceAgent[];
}

/** 注销并重新登记，确认系统真的启动了任务；没有启动的等签名更新后再登记一次。 */
export function registerAgents(
  agents: readonly ServiceAgent[],
  ops: ServiceOps,
): RegistrationResult {
  const result: RegistrationResult = {
    started: [],
    needsApproval: [],
    failed: [],
  };
  let remaining = [...agents];
  for (let attempt = 0; attempt < REGISTER_ATTEMPTS; attempt += 1) {
    if (attempt > 0) waitForSignatureRefresh(remaining, ops);
    let unregistered = false;
    for (const agent of remaining) {
      if (ops.status(agent) === "not-registered") continue;
      ops.control(agent, "unregister");
      unregistered = true;
    }
    if (unregistered) ops.sleep(REREGISTER_DELAY_MS);
    const registered: ServiceAgent[] = [];
    // 先登记全部任务再检查结果，一个任务出错时不让其他任务停在已注销状态。
    const errors: string[] = [];
    for (const agent of remaining) {
      const outcome = ops.control(agent, "register");
      if (outcome.status === "requires-approval") {
        result.needsApproval.push(agent);
      } else if (!outcome.ok || outcome.status !== "enabled") {
        errors.push(
          `注册后台任务 ${agent.label} 失败（${outcome.status}）: ${outcome.output}`,
        );
      } else {
        registered.push(agent);
      }
    }
    if (errors.length > 0) throw new Error(errors.join("\n"));
    remaining = waitForLaunch(registered, ops);
    result.started.push(
      ...registered.filter((agent) => !remaining.includes(agent)),
    );
    if (remaining.length === 0) break;
  }
  result.failed = remaining;
  return result;
}

interface RegistrationRecord {
  /** 登记并确认启动时的注册助手内容摘要；未确认时为 null。 */
  helper: string | null;
  /** 已开始重新登记、尚未完成的任务标签；中途被打断时据此恢复。 */
  pending: string[];
}

export function registrationRecordPath(dataDir: string): string {
  return join(dataDir, "service-registration.json");
}

function readRecord(path: string): RegistrationRecord {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      helper?: unknown;
      pending?: unknown;
    } | null;
    return {
      helper: typeof parsed?.helper === "string" ? parsed.helper : null,
      pending: Array.isArray(parsed?.pending)
        ? parsed.pending.filter((item) => typeof item === "string")
        : [],
    };
  } catch {
    return { helper: null, pending: [] };
  }
}

function writeRecord(path: string, record: RegistrationRecord) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/** 主动卸载后清除记录，应用启动时不会把任务重新装回来。 */
export function clearRegistrationRecord(path: string) {
  rmSync(path, { force: true });
}

function helperDigest(bundle: string): string {
  return createHash("sha256")
    .update(readFileSync(join(bundle, "Contents", "MacOS", SERVICE_HELPER)))
    .digest("hex");
}

/** 重新登记指定任务并更新记录。 */
export function registerAndRecord(
  bundle: string,
  recordPath: string,
  agents: readonly ServiceAgent[] = SERVICE_AGENTS,
  ops: ServiceOps = serviceOps(bundle),
): RegistrationResult {
  const helper = helperDigest(bundle);
  writeRecord(recordPath, {
    helper: null,
    pending: agents.map((agent) => agent.label),
  });
  const result = registerAgents(agents, ops);
  writeRecord(recordPath, {
    helper: result.failed.length === 0 ? helper : null,
    pending: [],
  });
  return result;
}

/** 只有装在「应用程序」里的应用才能接管后台任务，直接打开构建产物不会改动登记。 */
export function isInstalledBundle(
  bundle: string,
  home: string = homedir(),
): boolean {
  return ["/Applications", join(home, "Applications")].some((dir) => {
    try {
      return bundle.startsWith(realpathSync(dir) + sep);
    } catch {
      return false;
    }
  });
}

/**
 * 任务是否需要重新登记：系统无法启动已启用的任务，或上次登记中途被打断而停在未登记状态。
 * 用户没有安装或在系统设置里关闭的任务不算。
 */
export function serviceNeedsRepair(
  agent: ServiceAgent,
  status: ServiceStatus,
  recordPath: string,
  ops: Pick<ServiceOps, "print">,
): boolean {
  if (status === "enabled") {
    const state = parseLaunchState(ops.print(agent));
    return state === "failed" || state === "missing";
  }
  return (
    status === "not-registered" &&
    readRecord(recordPath).pending.includes(agent.label)
  );
}

export interface EnsureResult {
  action: "none" | "repaired" | "needs-approval" | "failed";
  message: string;
}

const agentNames = (agents: readonly ServiceAgent[]) =>
  agents.map((agent) => agent.name).join("、");

/**
 * 应用启动时调用：注册助手与上次登记时不同，或任务已登记却无法启动时重新登记。
 * 只处理用户已经启用的任务；没有安装或在系统设置里关闭的保持原样。
 */
export function ensureServices(
  bundle: string,
  recordPath: string,
  ops: ServiceOps = serviceOps(bundle),
): EnsureResult {
  const changed = readRecord(recordPath).helper !== helperDigest(bundle);
  const targets = SERVICE_AGENTS.filter((agent) => {
    const status = ops.status(agent);
    return (
      (changed && status === "enabled") ||
      serviceNeedsRepair(agent, status, recordPath, ops)
    );
  });
  if (targets.length === 0) return { action: "none", message: "后台任务正常" };
  const result = registerAndRecord(bundle, recordPath, targets, ops);
  if (result.failed.length > 0) {
    return {
      action: "failed",
      message: `${agentNames(result.failed)}已重新登记，但系统仍未能启动`,
    };
  }
  if (result.needsApproval.length > 0) {
    return {
      action: "needs-approval",
      message: `${agentNames(result.needsApproval)}需要在「系统设置 → 通用 → 登录项与扩展」中批准`,
    };
  }
  return {
    action: "repaired",
    message: `已自动重新登记${agentNames(result.started)}`,
  };
}
