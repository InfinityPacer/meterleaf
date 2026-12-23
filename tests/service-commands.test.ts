import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../src/collector/config";
import {
  OTEL_RELAY_LABEL,
  SERVICE_LABEL,
  type ServiceStatus,
} from "../src/collector/launchd";
import {
  runEnsureServices,
  runInstall,
  runRestartOtelRelay,
  runUninstall,
  structuredServiceStatus,
  type ServiceHost,
} from "../src/collector/main";
import { resolvePaths } from "../src/collector/paths";
import { registrationRecordPath } from "../src/collector/service-registration";

const pathVariables = [
  "METERLEAF_COLLECTOR_HOME",
  "CLAUDE_CONFIG_DIR",
  "METERLEAF_CLAUDE_JSON",
] as const;
const originalEnv = pathVariables.map(
  (name) => [name, process.env[name]] as const,
);
const running = "x = {\n\tstate = running\n}";
const spawnFailed =
  "x = {\n\tstate = not running\n\tlast exit code = 78: EX_CONFIG\n\tjob state = spawn failed\n}";

let root: string;
let paths: ReturnType<typeof resolvePaths>;
let record: string;
let calls: string[];
let statuses: Record<string, ServiceStatus>;
let output: string;
let out: ReturnType<typeof spyOn<Console, "log">>;
let err: ReturnType<typeof spyOn<Console, "error">>;

const logged = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map((args) => args.join(" ")).join("\n");
const lastJson = () => JSON.parse(String(out.mock.calls.at(-1)![0]));

/** 全部系统操作都是替身，不触碰本机 launchd。 */
function host(overrides: Partial<ServiceHost> = {}): ServiceHost {
  return {
    bundle: join(root, "Meterleaf.app"),
    installed: true,
    legacy: [LEGACY_SYNC, OTEL_RELAY_LABEL].map((label) => ({
      label,
      path: join(root, "LaunchAgents", `${label}.plist`),
    })),
    ops: {
      status: (agent) => statuses[agent.label] ?? "not-registered",
      control: (agent, action) => {
        calls.push(`${action} ${agent.label}`);
        statuses[agent.label] =
          action === "register" ? "enabled" : "not-registered";
        return { ok: true, status: statuses[agent.label]!, output: "" };
      },
      print: () => output,
      kickstart: () => {},
      sleep: () => {},
    },
    removeLegacy: (agent) => {
      calls.push(`remove-legacy ${agent.label}`);
    },
    installLaunchd: (plans) => {
      calls.push("install-legacy");
      return plans.map((plan) => `已写入 ${plan.plistPath}`);
    },
    uninstallLaunchd: () => {
      calls.push("uninstall");
      return ["已注销"];
    },
    restartOtelRelay: () => {
      calls.push("restart");
      return { ok: true, method: "launchctl-kickstart", output: "已重启" };
    },
    ...overrides,
  };
}
const LEGACY_SYNC = "io.meterleaf.collector";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meterleaf-service-commands-"));
  for (const name of pathVariables) delete process.env[name];
  // 路径只指向临时目录；环境变量本身保持未设置，否则会被当作自定义路径。
  paths = resolvePaths({
    METERLEAF_COLLECTOR_HOME: join(root, "data"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
  });
  record = registrationRecordPath(paths.dataDir);
  mkdirSync(join(root, "Meterleaf.app", "Contents", "MacOS"), {
    recursive: true,
  });
  writeFileSync(
    join(root, "Meterleaf.app", "Contents", "MacOS", "meterleaf-service"),
    "helper",
  );
  mkdirSync(join(root, "LaunchAgents"));
  saveConfig(
    paths.dataDir,
    paths.configFile,
    {
      server: "http://127.0.0.1:4318",
      sourceId: "test",
      key: `mlk_${"k".repeat(43)}`,
      createdAt: "2026-12-23T00:00:00.000Z",
    },
    false,
  );
  calls = [];
  statuses = { [SERVICE_LABEL]: "enabled", [OTEL_RELAY_LABEL]: "enabled" };
  output = running;
  out = spyOn(console, "log").mockImplementation(() => {});
  err = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  out.mockRestore();
  err.mockRestore();
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

test("ensure-launchd re-registers from an installed app and records the helper", () => {
  expect(runEnsureServices(paths, undefined, host())).toBe(0);
  expect(lastJson().action).toBe("repaired");
  expect(calls).toContain(`register ${SERVICE_LABEL}`);
  expect(JSON.parse(readFileSync(record, "utf8")).helper).toBeString();
});

test("ensure-launchd leaves registrations alone outside a standard installed app", () => {
  const untouched = (
    overrides: Partial<ServiceHost> = {},
    claudeJson?: string,
  ) => {
    expect(runEnsureServices(paths, claudeJson, host(overrides))).toBe(0);
    expect(lastJson().action).toBe("none");
    expect(calls).toEqual([]);
    expect(existsSync(record)).toBe(false);
  };
  // 命令行版本，以及开发包或不在「应用程序」里的应用。
  untouched({ bundle: null, ops: null, installed: false });
  untouched({ installed: false });
  // 自定义路径无法由包内任务携带。
  untouched({}, join(root, "claude.json"));
  for (const name of pathVariables) {
    process.env[name] = join(root, "custom");
    untouched();
    delete process.env[name];
  }
  const legacyPlist = host().legacy[0]!.path;
  writeFileSync(legacyPlist, "");
  untouched();
  rmSync(legacyPlist);
  // 配置损坏与尚未初始化。
  writeFileSync(paths.configFile, "{broken");
  untouched();
  rmSync(paths.configFile);
  untouched();
});

test("ensure-launchd reports launches the system keeps rejecting", () => {
  output = spawnFailed;
  expect(runEnsureServices(paths, undefined, host())).toBe(1);
  expect(lastJson().action).toBe("failed");
});

test("install-launchd succeeds only after the system starts both agents", () => {
  expect(runInstall(paths, undefined, host())).toBe(0);
  expect(calls.slice(0, 2)).toEqual([
    `remove-legacy ${LEGACY_SYNC}`,
    `remove-legacy ${OTEL_RELAY_LABEL}`,
  ]);
  expect(logged(out)).toContain(`已注册后台任务 ${SERVICE_LABEL}`);
  expect(err).not.toHaveBeenCalled();

  output = spawnFailed;
  out.mockClear();
  expect(runInstall(paths, undefined, host())).toBe(1);
  expect(logged(out)).not.toContain("已注册后台任务");
  expect(logged(err)).toContain(SERVICE_LABEL);
  expect(logged(err)).toContain(OTEL_RELAY_LABEL);
});

test("legacy install and uninstall drop the registration record", () => {
  writeFileSync(record, "{}");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  // 旧式安装失败时保留记录。
  expect(() =>
    runInstall(
      paths,
      undefined,
      host({
        installLaunchd: () => {
          throw new Error("bootstrap failed");
        },
      }),
    ),
  ).toThrow("bootstrap failed");
  expect(existsSync(record)).toBe(true);
  expect(runInstall(paths, undefined, host())).toBe(0);
  expect(calls).toEqual(["install-legacy"]);
  expect(existsSync(record)).toBe(false);

  writeFileSync(record, "{}");
  expect(runUninstall(paths, host())).toBe(0);
  expect(logged(out)).toContain("已注销");
  expect(existsSync(record)).toBe(false);
});

test("commands that change registrations exclude each other", () => {
  const lock = join(paths.dataDir, "service-registration.lock");
  writeFileSync(lock, `${process.pid}\n`);
  expect(runEnsureServices(paths, undefined, host())).toBe(0);
  expect(lastJson().action).toBe("none");
  expect(runInstall(paths, undefined, host())).toBe(1);
  expect(runUninstall(paths, host())).toBe(1);
  expect(runRestartOtelRelay(paths, true, host())).toBe(1);
  expect(lastJson()).toMatchObject({ ok: false, method: "busy" });
  expect(calls).toEqual([]);

  rmSync(lock);
  expect(runRestartOtelRelay(paths, true, host())).toBe(0);
  expect(calls).toEqual(["restart"]);
  expect(existsSync(lock)).toBe(false);
});

test("status reports rejected launches from live state and clears on recovery", () => {
  output = spawnFailed;
  const status = () => structuredServiceStatus(paths, host());
  expect(status().sync).toMatchObject({ status: "enabled", needsRepair: true });
  output = running;
  expect(status().sync.needsRepair).toBe(false);

  // 登记中途被打断的需要修复；用户没有安装或已关闭的不算。
  statuses = {
    [SERVICE_LABEL]: "not-registered",
    [OTEL_RELAY_LABEL]: "requires-approval",
  };
  expect(status().sync.needsRepair).toBe(false);
  expect(status().otelRelay.needsRepair).toBe(false);
  writeFileSync(
    record,
    JSON.stringify({ helper: null, pending: [SERVICE_LABEL] }),
  );
  expect(status().sync.needsRepair).toBe(true);
});
