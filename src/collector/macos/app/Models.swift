import Foundation

// MARK: - Quota Summary (quota-summary.json)

struct LocalQuotaSummary: Codable, Equatable, Sendable {
  let schemaVersion: Int
  let fetchedAt: String
  let logins: LocalLogins
  let summary: QuotaSummary
}

struct LocalLogins: Codable, Equatable, Sendable {
  let claude: [ClaudeLogin]
  let agy: [AgyLogin]
  let codex: [CodexLogin]

  struct ClaudeLogin: Codable, Equatable, Sendable {
    let configDir: String
    let account: String
  }

  struct AgyLogin: Codable, Equatable, Sendable {
    let appDataDir: String
    let profile: String?
    let account: String
  }

  struct CodexLogin: Codable, Equatable, Sendable {
    let channel: String
    let account: String
  }

  var allAccounts: Set<String> {
    var set = Set<String>()
    for item in claude { set.insert(item.account) }
    for item in agy { set.insert(item.account) }
    for item in codex { set.insert(item.account) }
    return set
  }
}

struct QuotaSummary: Codable, Equatable, Sendable {
  let schemaVersion: Int
  let asOf: String
  let reportAsOf: String?
  let reportStatus: QuotaSummaryReportStatus?
  let today: QuotaSummaryToday?
  let accounts: [QuotaSummaryAccount]
}

struct QuotaSummaryReportStatus: Codable, Equatable, Sendable {
  let refreshing: Bool
  let rebuilding: Bool?
  let lastError: SafeErrorSummary?

  struct SafeErrorSummary: Codable, Equatable, Sendable {
    let kind: String
    let code: String?
  }
}

struct QuotaSummaryToday: Codable, Equatable, Sendable {
  let date: String
  let usd: String?
  let incompleteUsd: Int
  let tokens: Double?
  let incompleteTokens: Int
  let requests: Int
  let cacheRate: Double?
}

struct QuotaSummaryAccount: Codable, Equatable, Identifiable, Sendable {
  let id: String
  let name: String
  let plan: String
  let platform: String?
  let kind: String?
  let shared: Bool?
  let sampledAt: String?
  let members: [String]
  let windows: [String: QuotaSummaryWindow]
  let credits: AccountCredits?
}

struct AccountCredits: Codable, Equatable, Sendable {
  let hasCredits: Bool
  let unlimited: Bool
  let balance: String?
  let sampledAt: String?
}

struct QuotaSummaryWindow: Codable, Equatable, Sendable {
  let percent: Double?
  let resetsAt: String?
  let sampledAt: String?
  let state: String
  let remaining: Remaining
  let startsAt: String?
  let stale: Bool?
  let periodUsd: String?
  let periodRequests: Int?
  let periodTokens: Double?
  let periodCacheRate: Double?
  let estimate: QuotaEstimate?
  let forecast: QuotaForecast?
  let estimated: Bool?

  struct Remaining: Codable, Equatable, Sendable {
    let usd: String?
  }

  struct QuotaEstimate: Codable, Equatable, Sendable {
    let usd: String?
    let deltaPercent: Double?
    let reason: String?
  }

  struct QuotaForecast: Codable, Equatable, Sendable {
    let status: String
    let depletesAt: String?
    let projectedRemainingPercent: Double?
    let cycleRatePerDay: Double?
    let recent48hRatePerDay: Double?
    let method: String?
  }
}

// MARK: - Sync Status (sync-status.json)

struct SyncStatusSnapshot: Codable, Equatable, Sendable {
  let schemaVersion: Int
  let updatedAt: String
  let outcome: String
  let lastSuccessAt: String?
  let lastFailureAt: String?
  let lastFailure: String?
  let configError: String?
  let quotaSummaryFetchedAt: String?
  let quotaSummaryIssue: String?
  let pending: PendingCounts
  let trackedFiles: TrackedFiles
  let lastSources: String?
  let agyRefreshLines: [String]
  let commandCodeStatus: String?

  struct PendingCounts: Codable, Equatable, Sendable {
    let usage: Int
    let account: Int
    let quota: Int
    let otel: Int
    let total: Int
  }

  struct TrackedFiles: Codable, Equatable, Sendable {
    let claude: Int
    let codex: Int
    let agy: Int
    let omp: Int
    let total: Int
  }
}

// MARK: - Collector CLI JSON Contracts

struct CollectorStatusJSON: Codable, Equatable, Sendable {
  let schemaVersion: Int
  let version: String
  let dataDir: String
  let configFile: String
  let logDir: String
  let initialized: Bool
  let configValid: Bool
  let configVersion: String?
  let configError: String?
  let configIssues: [ConfigIssue]
  let config: SanitizedCollectorConfig?
  let otelPort: Int
  let effectiveChannelAccounts: [ChannelAccountRuleDTO]
  let claudeDiscoveredProfiles: [String]
  let agyDiscoveredInstances: [AgyInstanceDTO]
  let sourceHealth: SourceHealthDTO
  let services: ServiceStatusDTO
  let syncStatus: SyncStatusSnapshot?
  let tasks: [TaskStatusDTO]
}

struct ConfigIssue: Codable, Equatable, Sendable {
  let path: String
  let message: String
}

struct SanitizedCollectorConfig: Codable, Equatable, Sendable {
  let server: String
  let sourceId: String
  let keyDigest: String
  let ingestKeyEnv: String
  let createdAt: String
  let statuslineCache: String?
  let modelAccounts: [ModelAccountRuleDTO]?
  let channelAccounts: [ChannelAccountRuleDTO]?
  let claudeProfiles: [ClaudeProfileDTO]?
  let claude: ClaudeSourceDTO?
  let codex: CodexSourceDTO?
  let opencode: OpenCodeSourceDTO?
  let agy: AgySourceDTO?
  let omp: OmpSourceDTO?
  let commandcode: CommandCodeSourceDTO?
  let otelRelay: OtelRelayDTO?
  let tasks: [TaskDefDTO]?
}

struct ModelAccountRuleDTO: Codable, Equatable, Sendable, Identifiable {
  let match: String
  let id: String
  let name: String
  let platform: String
  let kind: String
  let plan: String?
}

struct ChannelAccountRuleDTO: Codable, Equatable, Sendable, Identifiable {
  let source: String
  let channel: String
  let id: String
  let name: String
  let platform: String
  let kind: String
  let plan: String?
  let builtIn: Bool?

  var stableKey: String { "\(source):\(channel):\(id)" }
}

struct ClaudeProfileDTO: Codable, Equatable, Sendable {
  let configDir: String
  let statuslineCache: String?
}

struct ClaudeSourceDTO: Codable, Equatable, Sendable {
  let profilesDir: String?
  let statuslineCacheDir: String?
}

struct CodexSourceDTO: Codable, Equatable, Sendable {
  let enabled: Bool?
  let home: String?
}

struct OpenCodeSourceDTO: Codable, Equatable, Sendable {
  let enabled: Bool?
  let database: String?
}

struct AgySourceDTO: Codable, Equatable, Sendable {
  let enabled: Bool?
  let quotaRefresh: Bool?
  let conversationsDir: String?
  let statuslineDir: String?
  let appDataDirs: [String]?
  let poolAccountsFile: String?
  let defaultPlan: String?
}

struct OmpSourceDTO: Codable, Equatable, Sendable {
  let enabled: Bool?
  let sessionsDir: String?
}

struct CommandCodeSourceDTO: Codable, Equatable, Sendable {
  let enabled: Bool?
  let authFile: String?
  let accountId: String?
}

struct OtelRelayDTO: Codable, Equatable, Sendable {
  let port: Int
}

struct TaskDefDTO: Codable, Equatable, Sendable {
  let name: String
  let command: [String]
  let everyMinutes: Int
  let timeoutSeconds: Int
}

struct AgyInstanceDTO: Codable, Equatable, Sendable {
  let name: String
  let appDataDir: String
  let hasAccount: Bool
}

struct SourceHealthDTO: Codable, Equatable, Sendable {
  let codexEnabled: Bool
  let codexPath: String?
  let codexExists: Bool
  let opencodeEnabled: Bool
  let opencodePath: String?
  let opencodeExists: Bool
  let agyEnabled: Bool
  let agyPath: String?
  let agyExists: Bool
  let ompEnabled: Bool
  let ompPath: String?
  let ompExists: Bool
  let commandCodeEnabled: Bool
}

struct ServiceStatusDTO: Codable, Equatable, Sendable {
  let mode: String
  let bundlePath: String?
  let isDevBundle: Bool
  let sync: AgentStateDTO
  let otelRelay: AgentStateDTO

  struct AgentStateDTO: Codable, Equatable, Sendable {
    let status: String
    let label: String
  }
}

struct TaskStatusDTO: Codable, Equatable, Sendable, Identifiable {
  var id: String { name }
  let name: String
  let everyMinutes: Int
  let timeoutSeconds: Int
  let command: [String]
  let stateDir: String
  let lastResult: TaskRunRecordDTO?

  struct TaskRunRecordDTO: Codable, Equatable, Sendable {
    let startedAt: String
    let durationMs: Int
    let exitCode: Int?
    let timedOut: Bool?
    let error: String?
  }
}

struct SyncCommandResult: Codable, Equatable, Sendable {
  let outcome: String // "ran" | "busy" | "failed"
  let exitCode: Int
  let status: SyncStatusSnapshot?
  let error: String?
}

struct ConfigSetResult: Codable, Equatable, Sendable {
  let ok: Bool
  let conflict: Bool?
  let version: String?
  let otelPortChanged: Bool?
  let config: SanitizedCollectorConfig?
  let error: String?
  let issues: [ConfigIssue]?
}

struct ConfigValidateResult: Codable, Equatable, Sendable {
  let ok: Bool
  let missing: Bool?
  let version: String?
  let error: String?
  let issues: [ConfigIssue]
}

struct ServerTestResult: Codable, Equatable, Sendable {
  let ok: Bool
  let server: String?
  let httpStatus: Int?
  let latencyMs: Int?
  let error: String?
}

struct OtelRestartResult: Codable, Equatable, Sendable {
  let ok: Bool
  let method: String
  let output: String
}

struct TaskRunResult: Codable, Equatable, Sendable {
  let ok: Bool
  let busy: Bool?
  let name: String
  let startedAt: String?
  let durationMs: Int?
  let exitCode: Int?
  let timedOut: Bool?
  let output: String?
  let summary: String?
  let error: String?
}

struct BindHistoryResult: Codable, Equatable, Sendable {
  let ok: Bool
  let accountUuid: String?
  let before: String?
  let changed: Int?
  let replaced: Bool?
  let error: String?
}

// MARK: - Formatting & Display Helpers (Aligned with quota-display.ts & DESIGN.md)

enum MeterleafFormat {
  static let shanghaiTimeZone = TimeZone(identifier: "Asia/Shanghai")!

  nonisolated(unsafe) static let isoWithFractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()

  nonisolated(unsafe) static let isoBasic: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
  }()

  static func parseISO(_ raw: String?) -> Date? {
    guard let raw, !raw.isEmpty else { return nil }
    return isoWithFractional.date(from: raw) ?? isoBasic.date(from: raw)
  }

  static func shanghaiTodayDateString(now: Date = Date()) -> String {
    let formatter = DateFormatter()
    formatter.timeZone = shanghaiTimeZone
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter.string(from: now)
  }

  static func shanghaiDayShort(_ dateString: String?) -> String {
    guard let dateString, dateString.count >= 10 else {
      let formatter = DateFormatter()
      formatter.timeZone = shanghaiTimeZone
      formatter.dateFormat = "MM-dd"
      return formatter.string(from: Date())
    }
    return String(dateString.dropFirst(5).prefix(5))
  }

  static func shanghaiTimeHHmm(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.timeZone = shanghaiTimeZone
    formatter.dateFormat = "HH:mm"
    return formatter.string(from: date)
  }

  static func shanghaiMonthDayTime(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.timeZone = shanghaiTimeZone
    formatter.dateFormat = "MM/dd HH:mm"
    return formatter.string(from: date)
  }

  static func shanghaiMonthDay(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.timeZone = shanghaiTimeZone
    formatter.dateFormat = "MM/dd"
    return formatter.string(from: date)
  }

  static func shanghaiFullTimestamp(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.timeZone = shanghaiTimeZone
    formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
    return formatter.string(from: date)
  }

  static func relativeTimeText(from iso: String?, now: Date = Date()) -> String {
    guard let date = parseISO(iso) else { return "尚未同步" }
    let seconds = max(0, Int(now.timeIntervalSince(date)))
    if seconds < 45 { return "刚刚" }
    if seconds < 3600 { return "\(max(1, seconds / 60)) 分钟前" }
    if seconds < 86400 { return "\(seconds / 3600) 小时前" }
    return "\(seconds / 86400) 天前"
  }

  static func formatUsd(_ raw: String?) -> String {
    guard let raw, let value = Double(raw), value.isFinite else { return "—" }
    return formatUsdNumber(value)
  }

  static func formatUsdNumber(_ value: Double) -> String {
    guard value.isFinite else { return "—" }
    if value == 0 { return "$0.00" }
    let absVal = abs(value)
    if absVal >= 100 {
      return String(format: "$%.2f", value)
    }
    if absVal >= 0.01 {
      return String(format: "$%.2f", value)
    }
    return String(format: "$%.4f", value)
  }

  static func formatUsdCompactMenubar(_ raw: String?) -> String {
    guard let raw, let value = Double(raw), value.isFinite else { return "—" }
    let rounded = (value * 10).rounded() / 10
    return String(format: "$%.1f", rounded)
  }

  static func formatUsdRoundedWhole(_ raw: String?) -> String? {
    guard let raw, let value = Double(raw), value.isFinite else { return nil }
    if value >= 10 {
      return String(format: "$%.0f", value.rounded())
    }
    return String(format: "$%.1f", value)
  }

  static func formatTokens(_ value: Double?) -> String {
    guard let value, value.isFinite else { return "—" }
    let absVal = abs(value)
    if absVal >= 1_000_000_000 { return String(format: "%.2fB", value / 1_000_000_000) }
    if absVal >= 1_000_000 { return String(format: "%.1fM", value / 1_000_000) }
    if absVal >= 1_000 { return String(format: "%.1fK", value / 1_000) }
    return "\(Int(value.rounded()))"
  }

  static func formatCredits(_ credits: AccountCredits) -> String {
    if credits.unlimited { return "不限量" }
    guard credits.hasCredits, let raw = credits.balance, let value = Double(raw), value.isFinite else {
      return "—"
    }
    let formatter = NumberFormatter()
    formatter.numberStyle = .decimal
    formatter.minimumFractionDigits = 2
    formatter.maximumFractionDigits = 2
    formatter.locale = Locale(identifier: "en_US")
    return formatter.string(from: NSNumber(value: value)) ?? raw
  }

  static func hasVisibleCredits(_ credits: AccountCredits?) -> Bool {
    guard let credits else { return false }
    return credits.unlimited || (credits.hasCredits && credits.balance != nil)
  }

  /// 三档套餐视觉强度：3 = 最高档实底强调、2 = 中高档浅底强调、1 = 常规灰描边。
  static func planTier(plan: String, platform: String?) -> Int {
    let lower = plan.lowercased()
    if lower.contains("20x") || lower == "ultra" || lower.contains("max 20") || lower.contains("pro 200") {
      return 3
    }
    if lower.contains("5x") || lower.contains("max") || lower.contains("ultra") || lower.contains("team") {
      return 2
    }
    return 1
  }

  static func planDisplayLabel(_ plan: String) -> String {
    let lower = plan.lowercased()
    switch lower {
    case "max-20x": return "Max 20x"
    case "max-5x": return "Max 5x"
    case "ultra-20x": return "Ultra 20x"
    case "ultra-5x": return "Ultra 5x"
    case "prolite": return "Pro"
    case "go": return "Go"
    case "plus": return "Plus"
    case "pro": return "Pro"
    case "api": return "API"
    default: return plan.isEmpty ? "订阅" : plan
    }
  }

  static func effectiveState(window: QuotaSummaryWindow, now: Date = Date()) -> String {
    if let reset = parseISO(window.resetsAt), reset <= now {
      return "expired"
    }
    if window.state == "active" || window.state == "expired" || window.state == "unknown" {
      return window.state
    }
    return window.percent == nil ? "unknown" : "active"
  }

  static func isUnopened(window: QuotaSummaryWindow, now: Date = Date()) -> Bool {
    effectiveState(window: window, now: now) == "unknown" &&
      (window.resetsAt == nil || window.resetsAt?.isEmpty == true) &&
      window.percent == 0
  }

  static func effectivePercent(window: QuotaSummaryWindow, now: Date = Date()) -> Double? {
    guard effectiveState(window: window, now: now) != "expired", let pct = window.percent, pct.isFinite else {
      return nil
    }
    return min(max(pct, 0), 100)
  }

  static func percentText(window: QuotaSummaryWindow, platform: String?, now: Date = Date()) -> String {
    guard let pct = effectivePercent(window: window, now: now) else { return "—" }
    let prefix = window.estimated == true ? "~" : ""
    if platform == "commandcode" {
      if pct >= 99.95 && pct < 100 { return "\(prefix)99.9%" }
      let rounded = (pct * 10).rounded() / 10
      return rounded.truncatingRemainder(dividingBy: 1) == 0
        ? "\(prefix)\(Int(rounded))%"
        : "\(prefix)\(String(format: "%.1f", rounded))%"
    }
    return "\(prefix)\(Int(pct.rounded()))%"
  }

  static func resetLabel(window: QuotaSummaryWindow, isShort: Bool, now: Date = Date()) -> String {
    guard let resetDate = parseISO(window.resetsAt) else { return "未知重置" }
    // 取整到最近分钟，避免 15:59 与 16:00 抖动
    let rounded = Date(timeIntervalSince1970: (resetDate.timeIntervalSince1970 / 60.0).rounded() * 60.0)
    if effectiveState(window: window, now: now) == "expired" {
      return "\(shanghaiTimeHHmm(rounded)) 已重置"
    }
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = shanghaiTimeZone
    if calendar.isDate(rounded, inSameDayAs: now) {
      return "\(shanghaiTimeHHmm(rounded)) 重置"
    }
    if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now),
       calendar.isDate(rounded, inSameDayAs: tomorrow) {
      return "明天 \(shanghaiTimeHHmm(rounded)) 重置"
    }
    return isShort
      ? "\(shanghaiMonthDayTime(rounded)) 重置"
      : "\(shanghaiMonthDay(rounded)) 重置"
  }

  /// 与网页版 QuotaWindow.tsx 对齐的节奏预测行（预计用完时间 / 重置前预计余量 + 悬停速率说明）。
  static func forecastLine(
    window: QuotaSummaryWindow,
    isShort: Bool,
    now: Date = Date()
  ) -> (text: String, urgent: Bool, tooltip: String)? {
    guard effectiveState(window: window, now: now) == "active",
          let forecast = window.forecast else {
      return nil
    }
    let basis: String = {
      if isShort, let rate = forecast.cycleRatePerDay {
        return String(format: "按本周期均速 %.1f%%/小时推算", rate / 24.0)
      }
      if forecast.method == "blended-48h",
         let cycle = forecast.cycleRatePerDay,
         let recent = forecast.recent48hRatePerDay {
        return String(format: "按本周期 %.1f%%/天 与近 48h %.1f%%/天 混合推算", cycle, recent)
      }
      if let cycle = forecast.cycleRatePerDay {
        return String(format: "按本周期均速 %.1f%%/天 推算", cycle)
      }
      return ""
    }()

    if forecast.status == "depleting", let depletesDate = parseISO(forecast.depletesAt) {
      let hours = max(0, depletesDate.timeIntervalSince(now) / 3600.0)
      let urgent = isShort ? hours <= 1.0 : hours <= 12.0
      let text: String
      if hours < 1 {
        text = "预计约 \(max(1, Int((hours * 60).rounded()))) 分钟后用完"
      } else if hours < 10 {
        let half = (hours * 2).rounded() / 2
        let num = half.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(half))" : String(format: "%.1f", half)
        text = "预计约 \(num) 小时后用完"
      } else if hours < 48 {
        text = "预计约 \(Int(hours.rounded())) 小时后用完"
      } else {
        let days = ((hours / 24.0) * 2).rounded() / 2
        let num = days.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(days))" : String(format: "%.1f", days)
        text = "预计约 \(num) 天后用完"
      }
      let exact = shanghaiMonthDayTime(depletesDate)
      let tip = basis.isEmpty ? "预计 \(exact) 用完" : "预计 \(exact) 用完 · \(basis)"
      return (text, urgent, tip)
    }

    if let rem = forecast.projectedRemainingPercent {
      let clamped = max(0, min(100, Int(rem.rounded())))
      let text = "重置前预计余 \(clamped)%"
      let tip = basis.isEmpty ? "按当前节奏\(text)" : "按当前节奏\(text) · \(basis)"
      return (text, false, tip)
    }
    return nil
  }

  /// 窗口底栏右侧量级或状态信息（对齐网页版 Tokens · 请求数，同时兼容旧服务端仅提供 remaining.usd）。
  static func windowFooterRightNote(
    window: QuotaSummaryWindow,
    shared: Bool,
    now: Date = Date()
  ) -> (text: String, urgent: Bool) {
    if let pct = effectivePercent(window: window, now: now), pct >= 100 {
      return ("已达上限", true)
    }
    if shared {
      return ("共享账户", false)
    }
    if let tokens = window.periodTokens, let reqs = window.periodRequests {
      return ("\(formatTokens(tokens)) Tokens · \(reqs) 次", false)
    }
    if let reqs = window.periodRequests, reqs > 0 {
      return ("\(reqs) 次请求", false)
    }
    if let tokens = window.periodTokens, tokens > 0 {
      return ("\(formatTokens(tokens)) Tokens", false)
    }
    if let remUsd = formatUsdRoundedWhole(window.remaining.usd) {
      return ("剩余约 \(remUsd)", false)
    }
    return ("", false)
  }
}

struct DisplayWindowItem: Identifiable, Equatable {
  let id: String
  let key: String
  let label: String
  let window: QuotaSummaryWindow
  let isShort: Bool
  let waiting: Bool
  let unopened: Bool
}

extension QuotaSummaryAccount {
  var isThirdPartyPool: Bool {
    windows["fiveHourThirdParty"] != nil || windows["sevenDayThirdParty"] != nil
  }

  private func makeDisplayItem(key: String, label: String, isShort: Bool, now: Date) -> DisplayWindowItem? {
    guard let w = windows[key] else { return nil }
    let st = MeterleafFormat.effectiveState(window: w, now: now)
    let unopened = MeterleafFormat.isUnopened(window: w, now: now)
    let waiting = st == "expired" || (st == "unknown" && !unopened && w.percent == nil)
    return DisplayWindowItem(
      id: "\(id):\(key)",
      key: key,
      label: label,
      window: w,
      isShort: isShort,
      waiting: waiting,
      unopened: unopened
    )
  }

  /// 按网页版 quota-display.ts 规则划分主展示窗口与展开区次级窗口：
  /// 双池账户按池独立折叠已用尽周额度对应的 5h 窗口，保证活跃池的 7d 直接可见。
  func partitionedWindows(now: Date = Date()) -> (primary: [DisplayWindowItem], secondary: [DisplayWindowItem]) {
    if isThirdPartyPool {
      var primary: [DisplayWindowItem] = []
      var secondary: [DisplayWindowItem] = []

      let g5 = makeDisplayItem(key: "fiveHour", label: "Gemini 5h", isShort: true, now: now)
      let g7 = makeDisplayItem(key: "sevenDay", label: "Gemini 7d", isShort: false, now: now)
      let c5 = makeDisplayItem(key: "fiveHourThirdParty", label: "Claude 5h", isShort: true, now: now)
      let c7 = makeDisplayItem(key: "sevenDayThirdParty", label: "Claude 7d", isShort: false, now: now)

      let g7Exhausted = g7.flatMap { MeterleafFormat.effectivePercent(window: $0.window, now: now) } == 100
      let c7Exhausted = c7.flatMap { MeterleafFormat.effectivePercent(window: $0.window, now: now) } == 100

      if g7Exhausted {
        if let g7 { primary.append(g7) }
        if let g5 { secondary.append(g5) }
      } else {
        if let g5, !g5.waiting { primary.append(g5) }
        if let g7 { primary.append(g7) }
        if let g5, g5.waiting { secondary.append(g5) }
      }

      if c7Exhausted {
        if let c7 { primary.append(c7) }
        if let c5 { secondary.append(c5) }
      } else {
        if let c5, !c5.waiting { primary.append(c5) }
        if let c7 { primary.append(c7) }
        if let c5, c5.waiting { secondary.append(c5) }
      }

      if primary.isEmpty {
        return (secondary, [])
      }
      return (primary, secondary)
    }

    var primary: [DisplayWindowItem] = []
    var secondary: [DisplayWindowItem] = []
    let w5 = makeDisplayItem(key: "fiveHour", label: "5 小时", isShort: true, now: now)
    let w7 = makeDisplayItem(key: "sevenDay", label: "7 天", isShort: false, now: now)
    let wm = makeDisplayItem(key: "monthly", label: platform == "commandcode" ? "账单周期" : "月度", isShort: false, now: now)
    let wf = makeDisplayItem(key: "sevenDayFable", label: "Fable 周额度", isShort: false, now: now)

    let w7Exhausted = w7.flatMap { MeterleafFormat.effectivePercent(window: $0.window, now: now) } == 100
    if w7Exhausted {
      if let w7 { primary.append(w7) }
      if let w5 { secondary.append(w5) }
      if let wm { secondary.append(wm) }
      if let wf { secondary.append(wf) }
    } else {
      if let w5 { primary.append(w5) }
      if let w7 { primary.append(w7) }
      if let wm { primary.append(wm) }
      if let wf { secondary.append(wf) }
    }
    return (primary, secondary)
  }

  var highestActivePercent: Double? {
    let now = Date()
    return windows.values
      .compactMap { MeterleafFormat.effectivePercent(window: $0, now: now) }
      .max()
  }

  var initialLetter: String {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let first = trimmed.first else { return "M" }
    return String(first).uppercased()
  }
}
