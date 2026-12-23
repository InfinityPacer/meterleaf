import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { quotaView } from "../src/domain/quota";
import { buildQuotaSummary } from "../src/shared/quota-summary";
import type { LedgerAccount } from "../src/shared/report";

const root = resolve(import.meta.dir, "..");
const appDir = join(root, "src/collector/macos/app");

test.skipIf(process.platform !== "darwin")(
  "macOS Swift decoder accepts null estimate.methods.usd and preserves cached summary on decode failure",
  () => {
    const workDir = mkdtempSync(join(tmpdir(), "meterleaf-swift-decode-"));
    try {
      // 通过真实领域函数构造会输出 methods: { usd: null } 的活跃窗口（例如刚重置到 0% 且无上一周期）。
      const view = quotaView(
        [
          {
            fact: {
              externalId: "q-3p-1",
              sourceId: "mac",
              accountExternalId: "agy-tern",
              window: "seven-day-3p",
              windowMinutes: 10_080,
              percent: 0,
              resetsAt: "2026-12-10T02:51:21.000Z",
              sampledAt: "2026-12-03T09:20:00.000Z",
            },
            collectedAt: "2026-12-03T09:20:01.000Z",
          },
        ],
        [],
        "2026-12-03T09:21:00.000Z",
        true,
      );
      expect(view?.estimate.methods).toEqual({ usd: null });

      const roughView = quotaView(
        [
          {
            fact: {
              externalId: "q-7d-1",
              sourceId: "mac",
              accountExternalId: "agy-tern",
              window: "seven-day",
              windowMinutes: 10_080,
              percent: 10,
              resetsAt: "2026-12-08T11:10:36.000Z",
              sampledAt: "2026-12-03T09:20:00.000Z",
            },
            collectedAt: "2026-12-03T09:20:01.000Z",
          },
        ],
        () => ({ usd: "20", count: 5, tokens: 100_000, cacheRate: 80 }),
        "2026-12-03T09:21:00.000Z",
        true,
      );
      expect(roughView?.estimate.methods).toEqual({ usd: "rough" });

      const accounts: LedgerAccount[] = [
        {
          id: "mac:agy-tern",
          name: "Google Tern",
          plan: "ultra-20x",
          platform: "google",
          kind: "subscription",
          sampledAt: "2026-12-03T09:20:00.000Z",
          fiveHour: null,
          sevenDay: roughView,
          sevenDayThirdParty: view,
        },
        {
          id: "mac:omp-google-ultra-tern",
          name: "Google Tern",
          plan: "Google AI Ultra",
          platform: "google",
          kind: "subscription",
          sampledAt: null,
          fiveHour: null,
          sevenDay: null,
          lifetime: {
            count: 247,
            tokens: 36_150_000,
            usd: "48.9",
            incompleteTokens: 0,
            incompleteUsd: 0,
          },
        },
        {
          id: "mac:omp-google-ultra",
          name: "Google Ultra",
          plan: "Google AI Ultra",
          platform: "google",
          kind: "subscription",
          sampledAt: null,
          fiveHour: null,
          sevenDay: null,
          lifetime: {
            count: 2,
            tokens: null,
            usd: null,
            incompleteTokens: 2,
            incompleteUsd: 2,
          },
        },
      ];

      const summary = buildQuotaSummary(
        "2026-12-03T09:21:00.000Z",
        accounts,
        { archived: [], hidden: [], aliases: {} },
        {
          "mac:agy-tern": ["mac:agy-tern"],
          "mac:omp-google-ultra-tern": ["mac:omp-google-ultra-tern"],
          "mac:omp-google-ultra": ["mac:omp-google-ultra"],
        },
        {
          reportAsOf: "2026-12-03T09:20:55.000Z",
          reportStatus: {
            refreshing: false,
            rebuilding: false,
            lastError: null,
          },
          today: {
            date: "2026-12-03",
            usd: "12.34",
            incompleteUsd: 0,
            tokens: 1_200_000,
            incompleteTokens: 0,
            requests: 42,
            cacheRate: 88.5,
          },
          accountToday: {
            "mac:omp-google-ultra-tern": {
              count: 0,
              tokens: 0,
              usd: "0",
              incompleteTokens: 0,
              incompleteUsd: 0,
            },
            "mac:omp-google-ultra": {
              count: 1,
              tokens: null,
              usd: null,
              incompleteTokens: 1,
              incompleteUsd: 1,
            },
          },
          order: [
            "mac:agy-tern",
            "mac:omp-google-ultra-tern",
            "mac:omp-google-ultra",
          ],
          grouping: false,
        },
      );

      const validPayload = {
        schemaVersion: 1,
        fetchedAt: "2026-12-03T09:21:01.000Z",
        logins: {
          claude: [],
          agy: [
            {
              appDataDir: "/tmp/agy",
              profile: null,
              account: "mac:agy-tern",
            },
          ],
          codex: [],
          omp: [
            {
              channel: "google-ai-ultra",
              account: "mac:omp-google-ultra-tern",
            },
          ],
        },
        summary,
      };

      const fixtureDir = join(workDir, "data");
      const validFile = join(workDir, "valid.json");
      const extraKeyPayload = structuredClone(validPayload) as {
        logins: { omp?: unknown };
        summary: {
          accounts: {
            windows: {
              sevenDay?: { estimate?: { methods?: Record<string, unknown> } };
            };
          }[];
        };
      };
      // 模拟旧格式缓存省略 logins.omp 且 methods 包含未来新增字段，确认解码保持前后兼容。
      delete extraKeyPayload.logins.omp;
      extraKeyPayload.summary.accounts[0]!.windows.sevenDay!.estimate!.methods!.extra = 123;
      const extraFile = join(workDir, "extra.json");
      const brokenFile = join(workDir, "broken.json");
      // Gemini 5h 几天前已过期、Claude 5h 采样确认未开窗，两者都由有效的 7d 保留位置。
      const placeholderPayload = structuredClone(validPayload);
      const placeholderWindows = placeholderPayload.summary.accounts[0]!
        .windows as Record<string, object>;
      placeholderWindows.fiveHour = {
        ...placeholderWindows.sevenDay,
        percent: null,
        state: "expired",
        resetsAt: "2026-12-01T17:13:35.000Z",
      };
      placeholderWindows.fiveHourThirdParty = {
        ...placeholderWindows.sevenDayThirdParty,
        percent: 0,
        state: "unknown",
        resetsAt: null,
        sampledAt: "2026-12-03T09:20:00.000Z",
      };
      const placeholderFile = join(workDir, "placeholder.json");
      writeFileSync(placeholderFile, JSON.stringify(placeholderPayload));

      writeFileSync(validFile, JSON.stringify(validPayload));
      writeFileSync(extraFile, JSON.stringify(extraKeyPayload));
      writeFileSync(
        brokenFile,
        JSON.stringify({
          schemaVersion: 1,
          fetchedAt: "2026-12-03T09:21:01.000Z",
          logins: { claude: [], agy: [], codex: [] },
          summary: { schemaVersion: 1, asOf: "2026-12-03T09:21:00.000Z" },
        }),
      );

      const driverSource = join(workDir, "driver.swift");
      const driverBinary = join(workDir, "driver");
      writeFileSync(
        driverSource,
        `import Foundation

@main
struct DecodeRegressionDriver {
  @MainActor
  static func main() throws {
    let args = CommandLine.arguments
    let fixtureDir = URL(fileURLWithPath: args[1], isDirectory: true)
    let validURL = URL(fileURLWithPath: args[2])
    let extraURL = URL(fileURLWithPath: args[3])
    let brokenURL = URL(fileURLWithPath: args[4])
    let placeholderURL = URL(fileURLWithPath: args[5])

    try FileManager.default.createDirectory(at: fixtureDir, withIntermediateDirectories: true)

    // 1. 缺失文件返回 .missing
    let missing = CollectorBridge.loadLocalQuotaSummary(from: fixtureDir.appendingPathComponent("quota-summary.json"))
    guard case .missing = missing else {
      fputs("expected .missing, got \\(missing)\\n", stderr)
      exit(1)
    }

    // 2. methods.usd == null 与 methods.usd == "rough" 均可正常解码
    let validRes = CollectorBridge.loadLocalQuotaSummary(from: validURL)
    guard case .loaded(let decoded) = validRes else {
      fputs("expected .loaded for valid.json, got \\(validRes)\\n", stderr)
      exit(1)
    }
    guard decoded.summary.accounts.count == 3 else {
      fputs("expected 3 accounts\\n", stderr)
      exit(1)
    }
    let acc = decoded.summary.accounts[0]
    let ompAcc = decoded.summary.accounts[1]
    let unpricedAcc = decoded.summary.accounts[2]
    guard ProviderBrand.resolve(platform: acc.platform, accountId: acc.id) == .antigravity else {
      fputs("expected agy-tern to resolve to .antigravity\\n", stderr)
      exit(1)
    }
    guard ProviderBrand.resolve(platform: ompAcc.platform, accountId: ompAcc.id) == .gemini else {
      fputs("expected omp-google-ultra-tern to resolve to .gemini\\n", stderr)
      exit(1)
    }
    guard ProviderBrand.resolve(platform: unpricedAcc.platform, accountId: unpricedAcc.id) == .gemini else {
      fputs("expected omp-google-ultra to resolve to .gemini\\n", stderr)
      exit(1)
    }
    guard decoded.logins.allAccounts.contains(ompAcc.id) else {
      fputs("expected logins.omp to mark omp-google-ultra-tern as local\\n", stderr)
      exit(1)
    }
    guard let ompLifetime = ompAcc.usage?.lifetime,
          ompLifetime.count == 247,
          MeterleafFormat.formatUsd(ompLifetime.usd) == "$48.90",
          MeterleafFormat.accountUsageVolumeText(ompLifetime) == "36.15M Tokens · 247 次",
          MeterleafFormat.accountUsageIncompleteNote(ompLifetime) == nil else {
      fputs("unexpected omp lifetime formatting\\n", stderr)
      exit(1)
    }
    guard let unpricedToday = unpricedAcc.usage?.today,
          MeterleafFormat.formatUsd(unpricedToday.usd) == "—",
          MeterleafFormat.accountUsageVolumeText(unpricedToday) == "N/A Tokens · 1 次",
          MeterleafFormat.accountUsageIncompleteNote(unpricedToday) == "含 1 次未计价请求 · 含 1 次缺 Token 记录" else {
      fputs("unexpected unpriced usage formatting\\n", stderr)
      exit(1)
    }
    guard let w3p = acc.windows["sevenDayThirdParty"], w3p.estimate?.methods?.usd == nil else {
      fputs("expected sevenDayThirdParty methods.usd == nil\\n", stderr)
      exit(1)
    }
    guard let w7 = acc.windows["sevenDay"], w7.estimate?.methods?.usd == "rough" else {
      fputs("expected sevenDay methods.usd == rough\\n", stderr)
      exit(1)
    }
    let desc = MeterleafFormat.estimateDescription(window: w7, shared: false)
    guard desc.contains("粗估值") else {
      fputs("unexpected estimateDescription: \\(desc)\\n", stderr)
      exit(1)
    }

    // 3. methods 包含未来新增的非字符串字段时保持兼容
    let extraRes = CollectorBridge.loadLocalQuotaSummary(from: extraURL)
    guard case .loaded = extraRes else {
      fputs("expected .loaded for extra.json, got \\(extraRes)\\n", stderr)
      exit(1)
    }

    // 4. 缺少必需字段返回带脱敏路径的 .failed
    let brokenRes = CollectorBridge.loadLocalQuotaSummary(from: brokenURL)
    guard case .failed(let brokenMsg) = brokenRes, brokenMsg.contains("summary.accounts") else {
      fputs("expected .failed with summary.accounts path, got \\(brokenRes)\\n", stderr)
      exit(1)
    }

    // 占位窗口：跨天的重置带日期；5h 未开窗只在采样后 5 小时内展示为 0%，之后退回等待更新
    guard case .loaded(let placeholder) = CollectorBridge.loadLocalQuotaSummary(from: placeholderURL),
          let sampleTime = MeterleafFormat.parseISO("2026-12-03T09:20:00.000Z") else {
      fputs("expected .loaded for placeholder.json\\n", stderr)
      exit(1)
    }
    func placeholderItem(_ key: String, _ now: Date) -> DisplayWindowItem? {
      placeholder.summary.accounts[0].visibleWindows(now: now).primary.first { $0.key == key }
    }
    let fresh = sampleTime.addingTimeInterval(60)
    let aged = sampleTime.addingTimeInterval(5 * 3600)
    guard let ended = placeholderItem("fiveHour", fresh), ended.waiting, !ended.unopened,
          MeterleafFormat.waitingResetLabel(window: ended.window, now: fresh) == "12/02 01:14 已重置",
          MeterleafFormat.waitingResetLabel(
            window: ended.window,
            now: MeterleafFormat.parseISO("2026-12-01T17:20:00.000Z")!
          ) == "01:14 已重置" else {
      fputs("unexpected expired 5h placeholder\\n", stderr)
      exit(1)
    }
    guard let opened = placeholderItem("fiveHourThirdParty", fresh), opened.unopened, !opened.waiting,
          let old = placeholderItem("fiveHourThirdParty", aged), old.waiting, !old.unopened else {
      fputs("unexpected unopened 5h placeholder\\n", stderr)
      exit(1)
    }

    // 后台同步停止判断：15 分钟内正常，超过即停止；没有状态时不误报
    guard !MeterleafFormat.isSyncStalled(updatedAt: "2026-12-03T09:20:00.000Z", now: sampleTime.addingTimeInterval(900)),
          MeterleafFormat.isSyncStalled(updatedAt: "2026-12-03T09:20:00.000Z", now: sampleTime.addingTimeInterval(901)),
          !MeterleafFormat.isSyncStalled(updatedAt: nil, now: sampleTime) else {
      fputs("unexpected sync stall state\\n", stderr)
      exit(1)
    }

    // 后台任务提示由实际状态推导：恢复后消失，待批准引导去系统设置
    func serviceIssue(_ sync: String, _ repair: Bool, _ relay: String) -> ServiceIssue? {
      typealias Agent = ServiceStatusDTO.AgentStateDTO
      return ServiceStatusDTO(
        mode: "app-bundle", bundlePath: nil, isDevBundle: false,
        sync: Agent(status: sync, label: "", needsRepair: repair),
        otelRelay: Agent(status: relay, label: "", needsRepair: nil)
      ).issue
    }
    guard let broken = serviceIssue("enabled", true, "enabled"), !broken.needsApproval,
          broken.text.hasPrefix("同步未能启动"),
          let waiting = serviceIssue("requires-approval", false, "requires-approval"), waiting.needsApproval,
          waiting.text.contains("同步、OTEL 中继"),
          serviceIssue("enabled", false, "enabled") == nil,
          serviceIssue("not-registered", false, "not-registered") == nil,
          serviceIssue("legacy-installed", false, "legacy-installed") == nil else {
      fputs("unexpected service issue\\n", stderr)
      exit(1)
    }

    // 5. AppStore 在单次读取失败时保留上一次成功加载的摘要并记录错误，恢复后自动清除错误
    let targetURL = fixtureDir.appendingPathComponent("quota-summary.json")
    try Data(contentsOf: validURL).write(to: targetURL)
    let bridge = CollectorBridge(dataDir: fixtureDir, isDevBundle: true)
    let store = AppStore(bridge: bridge)
    guard store.quotaSummary?.summary.accounts.count == 3, store.quotaSummaryLoadError == nil else {
      fputs("expected initial load to succeed\\n", stderr)
      exit(1)
    }
    guard store.isLocalAccount(ompAcc) else {
      fputs("expected AppStore.isLocalAccount to recognize logins.omp\\n", stderr)
      exit(1)
    }

    try Data(contentsOf: brokenURL).write(to: targetURL)
    store.loadLocalFiles()
    guard store.quotaSummary?.summary.accounts.count == 3 else {
      fputs("expected cached quotaSummary to be preserved on decode failure\\n", stderr)
      exit(1)
    }
    guard let err = store.quotaSummaryLoadError, err.contains("summary.accounts") else {
      fputs("expected quotaSummaryLoadError to record path, got \\(String(describing: store.quotaSummaryLoadError))\\n", stderr)
      exit(1)
    }

    try Data(contentsOf: validURL).write(to: targetURL)
    store.loadLocalFiles()
    guard store.quotaSummary?.summary.accounts.count == 3, store.quotaSummaryLoadError == nil else {
      fputs("expected recovery to clear quotaSummaryLoadError\\n", stderr)
      exit(1)
    }

    try FileManager.default.removeItem(at: targetURL)
    store.loadLocalFiles()
    guard store.quotaSummary == nil, store.quotaSummaryLoadError == nil else {
      fputs("expected missing file to clear both quotaSummary and loadError\\n", stderr)
      exit(1)
    }

    print("SWIFT_REGRESSION_OK")
  }
}
`,
      );

      const sdk = Bun.spawnSync(
        ["/usr/bin/xcrun", "--sdk", "macosx", "--show-sdk-path"],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(sdk.exitCode).toBe(0);
      const sdkPath = sdk.stdout.toString().trim();
      const arch = process.arch === "arm64" ? "arm64" : "x86_64";

      const compile = Bun.spawnSync(
        [
          "/usr/bin/xcrun",
          "swiftc",
          "-parse-as-library",
          "-target",
          `${arch}-apple-macos26.0`,
          "-sdk",
          sdkPath,
          "-framework",
          "AppKit",
          "-framework",
          "SwiftUI",
          "-framework",
          "ServiceManagement",
          join(appDir, "Models.swift"),
          join(appDir, "Theme.swift"),
          join(appDir, "ProviderIcons.swift"),
          join(appDir, "CollectorBridge.swift"),
          join(appDir, "AppStore.swift"),
          driverSource,
          "-o",
          driverBinary,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      if (compile.exitCode !== 0) {
        throw new Error(
          `swiftc failed: ${compile.stderr.toString()}\n${compile.stdout.toString()}`,
        );
      }

      const run = Bun.spawnSync(
        [
          driverBinary,
          fixtureDir,
          validFile,
          extraFile,
          brokenFile,
          placeholderFile,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      if (run.exitCode !== 0) {
        throw new Error(
          `driver failed (${run.exitCode}): ${run.stderr.toString()}\n${run.stdout.toString()}`,
        );
      }
      expect(run.stdout.toString().trim()).toBe("SWIFT_REGRESSION_OK");
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
  30_000,
);
