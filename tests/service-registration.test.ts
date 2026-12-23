import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OTEL_RELAY_LABEL,
  SERVICE_AGENTS,
  SERVICE_LABEL,
  type ServiceStatus,
} from "../src/collector/launchd";
import {
  clearRegistrationRecord,
  ensureServices,
  isInstalledBundle,
  parseLaunchState,
  registerAgents,
  registerAndRecord,
  registrationRecordPath,
  type ServiceOps,
} from "../src/collector/service-registration";

const print = (...fields: string[]) =>
  [
    "gui/501/io.meterleaf.collector.background = {",
    "\tactive count = 0",
    ...fields.map((field) => `\t${field}`),
    "\tresource coalition = {",
    "\t\tstate = active",
    "\t}",
    "}",
  ].join("\n");
const running = print(
  "state = running",
  "runs = 1",
  "pid = 65774",
  "last exit code = (never exited)",
  "job state = running",
);
const exited = print(
  "state = not running",
  "runs = 2",
  "last exit code = 0",
  "job state = exited",
);
const spawnFailed = print(
  "state = spawn scheduled",
  "runs = 3",
  "last exit code = 78: EX_CONFIG",
  "job state = spawn failed",
);

test("launch state separates rejected launches from collector failures", () => {
  expect(parseLaunchState(running)).toBe("started");
  expect(parseLaunchState(exited)).toBe("started");
  expect(parseLaunchState(spawnFailed)).toBe("failed");
  expect(parseLaunchState(null)).toBe("missing");
  // 采集器自身失败（服务端不可达等）说明系统已允许启动，不需要重新登记。
  expect(
    parseLaunchState(
      print("state = not running", "last exit code = 1", "job state = exited"),
    ),
  ).toBe("started");
  expect(
    parseLaunchState(
      print("state = not running", "last exit code = (never exited)"),
    ),
  ).toBe("pending");
  // 之前失败过、现在已恢复运行的不算失败；嵌套块里的 state 不参与判断。
  expect(
    parseLaunchState(
      print("state = running", "last exit code = 78: EX_CONFIG"),
    ),
  ).toBe("started");
});

describe("service registration", () => {
  let home: string;
  let bundle: string;
  let record: string;
  const setHelper = (content: string) =>
    writeFileSync(
      join(bundle, "Contents", "MacOS", "meterleaf-service"),
      content,
    );

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "meterleaf-services-")));
    bundle = join(home, "Applications", "Meterleaf.app");
    mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
    record = registrationRecordPath(join(home, "data"));
    setHelper("helper-v1");
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  /** 模拟系统登记；outputs 按每次登记后的启动结果依次取用，用完后保持最后一个。 */
  function fakeSystem(
    statuses: Record<string, ServiceStatus>,
    outputs: Record<string, (string | null)[]> = {},
  ) {
    const calls: string[] = [];
    const registrations: Record<string, number> = {};
    const ops: ServiceOps = {
      status: (agent) => statuses[agent.label] ?? "not-registered",
      control: (agent, action) => {
        calls.push(`${action} ${agent.label}`);
        if (action === "unregister") statuses[agent.label] = "not-registered";
        else {
          statuses[agent.label] = "enabled";
          registrations[agent.label] = (registrations[agent.label] ?? 0) + 1;
        }
        return { ok: true, status: statuses[agent.label]!, output: "" };
      },
      print: (agent) => {
        const list = outputs[agent.label] ?? [running];
        const index = Math.max(0, (registrations[agent.label] ?? 0) - 1);
        return list[Math.min(index, list.length - 1)]!;
      },
      sleep: (ms) => {
        if (ms > 1_000) calls.push(`sleep ${ms}`);
      },
    };
    return { ops, calls, statuses };
  }
  const bothEnabled = (): Record<string, ServiceStatus> => ({
    [SERVICE_LABEL]: "enabled",
    [OTEL_RELAY_LABEL]: "enabled",
  });

  test("waits between unregistering and registering, then retries only the rejected agent", () => {
    // 实际遇到过：同步恢复而中继仍被拒绝启动，单独注销并等待后才恢复。
    const { ops, calls } = fakeSystem(bothEnabled(), {
      [OTEL_RELAY_LABEL]: [spawnFailed, running],
    });
    const result = registerAgents(SERVICE_AGENTS, ops);
    expect(result.started.map((agent) => agent.label)).toEqual([
      SERVICE_LABEL,
      OTEL_RELAY_LABEL,
    ]);
    expect(result.failed).toEqual([]);
    expect(calls).toEqual([
      `unregister ${SERVICE_LABEL}`,
      `unregister ${OTEL_RELAY_LABEL}`,
      "sleep 5000",
      `register ${SERVICE_LABEL}`,
      `register ${OTEL_RELAY_LABEL}`,
      `unregister ${OTEL_RELAY_LABEL}`,
      "sleep 10000",
      `register ${OTEL_RELAY_LABEL}`,
    ]);
  });

  test("first install registers without waiting", () => {
    const { ops, calls } = fakeSystem({});
    registerAndRecord(bundle, record, SERVICE_AGENTS, ops);
    expect(calls).toEqual([
      `register ${SERVICE_LABEL}`,
      `register ${OTEL_RELAY_LABEL}`,
    ]);
  });

  test("app launch leaves healthy registrations alone until the helper changes", () => {
    const { ops, calls } = fakeSystem(bothEnabled());
    // 升级前没有记录，无法判断旧登记是否对应当前助手，先重新登记一次。
    expect(ensureServices(bundle, record, ops).action).toBe("repaired");
    calls.length = 0;
    expect(ensureServices(bundle, record, ops).action).toBe("none");
    expect(calls).toEqual([]);

    setHelper("helper-v2");
    expect(ensureServices(bundle, record, ops).action).toBe("repaired");
    expect(calls).toContain(`register ${SERVICE_LABEL}`);
    expect(calls).toContain(`register ${OTEL_RELAY_LABEL}`);
  });

  test("app launch repairs only the agent the system refuses to start", () => {
    registerAndRecord(
      bundle,
      record,
      SERVICE_AGENTS,
      fakeSystem(bothEnabled()).ops,
    );
    for (const broken of [spawnFailed, null]) {
      let repaired = false;
      const { ops, calls } = fakeSystem(bothEnabled());
      const control = ops.control;
      ops.control = (agent, action) => {
        if (action === "register") repaired = true;
        return control(agent, action);
      };
      ops.print = (agent) =>
        agent.label === SERVICE_LABEL && !repaired ? broken : running;
      expect(ensureServices(bundle, record, ops).action).toBe("repaired");
      expect(calls).toEqual([
        `unregister ${SERVICE_LABEL}`,
        "sleep 5000",
        `register ${SERVICE_LABEL}`,
      ]);
    }
  });

  test("persistent failures are reported and retried on the next launch", () => {
    const { ops } = fakeSystem(bothEnabled(), {
      [SERVICE_LABEL]: [spawnFailed],
    });
    const result = ensureServices(bundle, record, ops);
    expect(result.action).toBe("failed");
    expect(result.message).toContain("同步");
    expect(result.message).not.toContain("OTEL");
    expect(
      ensureServices(bundle, record, fakeSystem(bothEnabled()).ops).action,
    ).toBe("repaired");
  });

  test("never enables agents the user has not installed or has switched off", () => {
    for (const status of ["not-registered", "requires-approval"] as const) {
      const { ops, calls } = fakeSystem({
        [SERVICE_LABEL]: status,
        [OTEL_RELAY_LABEL]: status,
      });
      expect(ensureServices(bundle, record, ops).action).toBe("none");
      expect(calls).toEqual([]);
    }
  });

  test("resumes a registration that was interrupted after unregistering", () => {
    const system = fakeSystem(bothEnabled());
    const sleep = system.ops.sleep;
    system.ops.sleep = () => {
      throw new Error("terminated");
    };
    expect(() => ensureServices(bundle, record, system.ops)).toThrow();
    expect(system.statuses[SERVICE_LABEL]).toBe("not-registered");
    system.ops.sleep = sleep;
    expect(ensureServices(bundle, record, system.ops).action).toBe("repaired");
    expect(system.statuses).toEqual(bothEnabled());

    // 主动卸载会清除记录，之后不再恢复。
    writeFileSync(
      record,
      JSON.stringify({ helper: null, pending: [SERVICE_LABEL] }),
    );
    clearRegistrationRecord(record);
    expect(existsSync(record)).toBe(false);
    expect(ensureServices(bundle, record, fakeSystem({}).ops).action).toBe(
      "none",
    );
  });

  test("reports pending approval and tolerates a damaged record", () => {
    mkdirSync(join(home, "data"), { recursive: true });
    writeFileSync(record, "{broken");
    const { ops } = fakeSystem(bothEnabled());
    const control = ops.control;
    ops.control = (agent, action) =>
      action === "register"
        ? { ok: true, status: "requires-approval", output: "" }
        : control(agent, action);
    const result = ensureServices(bundle, record, ops);
    expect(result.action).toBe("needs-approval");
    expect(result.message).toContain("登录项与扩展");
    expect(JSON.parse(readFileSync(record, "utf8")).pending).toEqual([]);
  });

  test("only an app inside an Applications folder may take over background tasks", () => {
    expect(isInstalledBundle(bundle, home)).toBe(true);
    expect(isInstalledBundle(join(home, "dist", "Meterleaf.app"), home)).toBe(
      false,
    );
  });
});
