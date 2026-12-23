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
  let omp: [OmpLogin]?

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

  struct OmpLogin: Codable, Equatable, Sendable {
    let channel: String
    let account: String
  }

  var allAccounts: Set<String> {
    var set = Set<String>()
    for item in claude { set.insert(item.account) }
    for item in agy { set.insert(item.account) }
    for item in codex { set.insert(item.account) }
    for item in omp ?? [] { set.insert(item.account) }
    return set
  }
}

struct QuotaSummary: Codable, Equatable, Sendable {
  let schemaVersion: Int
  let asOf: String
  let reportAsOf: String?
  let reportStatus: QuotaSummaryReportStatus?
  let today: QuotaSummaryToday?
  let order: [String]?
  let grouping: Bool?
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

struct AccountUsageSummary: Codable, Equatable, Sendable {
  let count: Int
  let tokens: Double?
  let usd: String?
  let incompleteTokens: Int?
  let incompleteUsd: Int?
}

struct QuotaSummaryAccountUsage: Codable, Equatable, Sendable {
  let today: AccountUsageSummary?
  let lifetime: AccountUsageSummary?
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
  let usage: QuotaSummaryAccountUsage?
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
    let methods: Methods?

    /// 对应服务端 `estimate.methods`（`{ usd: QuotaEstimateMethod | null }`），允许字段值为 null 并忽略未知键。
    struct Methods: Codable, Equatable, Sendable {
      let usd: String?
    }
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
    let needsRepair: Bool?
  }

  /// 由每次读取的实际状态推导，恢复、批准或卸载后随之消失，不单独保存。
  var issue: ServiceIssue? {
    let agents = [("同步", sync), ("OTEL 中继", otelRelay)]
    func names(_ matches: (AgentStateDTO) -> Bool) -> String? {
      let found = agents.filter { matches($0.1) }.map { $0.0 }
      return found.isEmpty ? nil : found.joined(separator: "、")
    }
    if let names = names({ $0.needsRepair == true }) {
      return ServiceIssue(text: "\(names)未能启动，重新登记后台任务即可恢复", needsApproval: false)
    }
    if let names = names({ $0.status == "requires-approval" }) {
      return ServiceIssue(text: "\(names)需要在「系统设置 → 通用 → 登录项与扩展」中批准", needsApproval: true)
    }
    return nil
  }
}

struct ServiceIssue: Equatable, Sendable {
  let text: String
  let needsApproval: Bool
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

struct AccountDisplaySyncResult: Codable, Equatable, Sendable {
  let ok: Bool
  let order: [String]?
  let grouping: Bool?
  let error: String?
}

// MARK: - Plan Badge (1:1 Port of src/web/lib/plan.ts)

struct PlanBadgeInfo: Equatable, Sendable {
  let label: String
  let tier: Int? // 1, 2, 3, or nil (untiered)
}

enum PlanCatalog {
  private static let knownPlans: [String: [String: PlanBadgeInfo]] = [
    "anthropic": [
      "pro": PlanBadgeInfo(label: "Pro", tier: 1),
      "max-5x": PlanBadgeInfo(label: "Max", tier: 2),
      "max-20x": PlanBadgeInfo(label: "Ultra", tier: 3),
      "team-standard": PlanBadgeInfo(label: "Team Standard", tier: 1),
      "team-premium": PlanBadgeInfo(label: "Team Premium", tier: 2),
      "max": PlanBadgeInfo(label: "Max", tier: nil),
      "ultra": PlanBadgeInfo(label: "Ultra", tier: 3),
      "team": PlanBadgeInfo(label: "Team", tier: nil),
      "enterprise": PlanBadgeInfo(label: "Enterprise", tier: nil),
    ],
    "openai": [
      "free": PlanBadgeInfo(label: "Free", tier: nil),
      "go": PlanBadgeInfo(label: "Go", tier: nil),
      "plus": PlanBadgeInfo(label: "Plus", tier: 1),
      "prolite": PlanBadgeInfo(label: "Pro 10x", tier: 2),
      "pro": PlanBadgeInfo(label: "Pro 20x", tier: 3),
      "pro500": PlanBadgeInfo(label: "Pro 50x", tier: 3),
      "team": PlanBadgeInfo(label: "Team", tier: nil),
      "business": PlanBadgeInfo(label: "Business", tier: nil),
    ],
    "google": [
      "free": PlanBadgeInfo(label: "Free", tier: nil),
      "individual": PlanBadgeInfo(label: "Free", tier: nil),
      "google ai plus": PlanBadgeInfo(label: "Plus", tier: nil),
      "google ai pro": PlanBadgeInfo(label: "Pro", tier: 1),
      "plus": PlanBadgeInfo(label: "Plus", tier: nil),
      "pro": PlanBadgeInfo(label: "Pro", tier: 1),
      "google ai ultra": PlanBadgeInfo(label: "Ultra", tier: 2),
      "ultra-5x": PlanBadgeInfo(label: "Ultra 5x", tier: 2),
      "ultra-20x": PlanBadgeInfo(label: "Ultra 20x", tier: 3),
      "gemini enterprise": PlanBadgeInfo(label: "Enterprise", tier: nil),
      "gemini enterprise plus": PlanBadgeInfo(label: "Enterprise Plus", tier: nil),
    ],
    "opencode-go": [
      "go": PlanBadgeInfo(label: "Go", tier: nil),
      "go-plus": PlanBadgeInfo(label: "Go Plus", tier: nil),
    ],
    "commandcode": [
      "free": PlanBadgeInfo(label: "Free", tier: nil),
      "pro": PlanBadgeInfo(label: "Pro", tier: nil),
      "max": PlanBadgeInfo(label: "Max", tier: nil),
      "team": PlanBadgeInfo(label: "Team", tier: nil),
      "enterprise": PlanBadgeInfo(label: "Enterprise", tier: nil),
    ],
  ]

  private static func commandCodePlanLabel(_ value: String) -> String {
    let words = value
      .replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .split(whereSeparator: \.isWhitespace)
    return words.map { word in
      let s = String(word)
      return s.prefix(1).uppercased() + s.dropFirst()
    }.joined(separator: " ")
  }

  static func badge(plan: String?, platform: String?, kind: String?) -> PlanBadgeInfo? {
    let value = (plan ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = value.lowercased()
    if value.isEmpty || lower == "unknown" || lower == "未提供" {
      return kind == "api" ? PlanBadgeInfo(label: "API", tier: nil) : nil
    }
    let plat = (platform ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if let known = knownPlans[plat]?[lower] {
      return known
    }
    if plat == "commandcode" {
      return PlanBadgeInfo(label: commandCodePlanLabel(value), tier: nil)
    }
    var normalized = value.replacingOccurrences(
      of: "^max-(\\d+x)$",
      with: "max $1",
      options: [.regularExpression, .caseInsensitive]
    )
    for keyword in ["pro", "plus", "max", "team", "enterprise"] {
      let titled = keyword.prefix(1).uppercased() + keyword.dropFirst()
      normalized = normalized.replacingOccurrences(
        of: "\\b\(keyword)\\b",
        with: titled,
        options: [.regularExpression, .caseInsensitive]
      )
    }
    return PlanBadgeInfo(label: normalized, tier: nil)
  }
}

// MARK: - Platform Grouping (1:1 Port of src/web/lib/account-groups.ts)

struct AccountPlatformGroup: Identifiable, Equatable {
  var id: String { key }
  let key: String
  let label: String
  let isOther: Bool
  let accounts: [QuotaSummaryAccount]
}

enum PlatformGroups {
  static let otherKey = "other"

  private static let knownLabels: [String: String] = [
    "anthropic": "Anthropic",
    "openai": "OpenAI",
    "google": "Google",
    "opencode-go": "OpenCode Go",
    "commandcode": "Command Code",
    "other": "其他",
  ]

  static func normalizeKey(_ platform: String?) -> String {
    let trimmed = (platform ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed.lowercased() == "unknown" {
      return otherKey
    }
    return trimmed.lowercased()
  }

  static func label(for key: String, rawPlatform: String?) -> String {
    let normalized = normalizeKey(key)
    if let known = knownLabels[normalized] {
      return known
    }
    let raw = (rawPlatform ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let fallback = raw.isEmpty ? key.trimmingCharacters(in: .whitespacesAndNewlines) : raw
    if fallback != fallback.lowercased() {
      return fallback
    }
    let parts = fallback
      .replacingOccurrences(of: "[-_]+", with: " ", options: .regularExpression)
      .split(whereSeparator: \.isWhitespace)
    return parts.map { part in
      let s = String(part)
      return s.prefix(1).uppercased() + s.dropFirst()
    }.joined(separator: " ")
  }

  static func group(_ accounts: [QuotaSummaryAccount]) -> [AccountPlatformGroup] {
    var orderKeys: [String] = []
    var rawByKey: [String: String] = [:]
    var hasUpperByKey: [String: Bool] = [:]
    var listByKey: [String: [QuotaSummaryAccount]] = [:]

    for acc in accounts {
      let key = normalizeKey(acc.platform)
      let trimmed = (acc.platform ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let hasUpper = !trimmed.isEmpty && trimmed != trimmed.lowercased()
      if listByKey[key] == nil {
        orderKeys.append(key)
        rawByKey[key] = trimmed
        hasUpperByKey[key] = hasUpper
        listByKey[key] = [acc]
      } else {
        listByKey[key]?.append(acc)
        if hasUpperByKey[key] == false && hasUpper {
          rawByKey[key] = trimmed
          hasUpperByKey[key] = true
        }
      }
    }

    var regular: [AccountPlatformGroup] = []
    var other: AccountPlatformGroup?
    for key in orderKeys {
      guard let items = listByKey[key] else { continue }
      let isOther = key == otherKey
      let grp = AccountPlatformGroup(
        key: key,
        label: label(for: key, rawPlatform: rawByKey[key]),
        isOther: isOther,
        accounts: items
      )
      if isOther { other = grp } else { regular.append(grp) }
    }
    if let other { regular.append(other) }
    return regular
  }
}

// MARK: - Formatting & Display Helpers (1:1 Aligned with report.ts & quota-display.ts)

enum MeterleafFormat {
  static let shanghaiTimeZone = TimeZone(identifier: "Asia/Shanghai")!
  static let weekSeconds: TimeInterval = 7 * 24 * 60 * 60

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

  /// 对齐 src/web/lib/report.ts 的 usdFormat：千分位分隔、低于一美分自动扩位并去尾零、负号在前。
  static func formatUsd(_ raw: String?) -> String {
    guard let raw, let value = Double(raw), value.isFinite else { return "—" }
    return formatUsdNumber(value)
  }

  static func formatUsdNumber(_ value: Double) -> String {
    guard value.isFinite else { return "—" }
    let digits: Int
    if value == 0 {
      digits = 2
    } else {
      let exp = Int(floor(log10(abs(value))))
      digits = min(8, max(2, 2 - exp))
    }
    let formatter = NumberFormatter()
    formatter.locale = Locale(identifier: "en_US")
    formatter.numberStyle = .currency
    formatter.currencyCode = "USD"
    formatter.currencySymbol = "$"
    formatter.minimumFractionDigits = 2
    formatter.maximumFractionDigits = digits
    formatter.roundingMode = .halfUp
    return formatter.string(from: NSNumber(value: value)) ?? String(format: "$%.2f", value)
  }

  static func formatUsdCompactMenubar(_ raw: String?) -> String {
    guard let raw, let value = Double(raw), value.isFinite else { return "—" }
    let rounded = (value * 10.0).rounded(.toNearestOrAwayFromZero) / 10.0
    let formatter = NumberFormatter()
    formatter.locale = Locale(identifier: "en_US")
    formatter.numberStyle = .currency
    formatter.currencyCode = "USD"
    formatter.currencySymbol = "$"
    formatter.minimumFractionDigits = 1
    formatter.maximumFractionDigits = 1
    formatter.roundingMode = .halfUp
    return formatter.string(from: NSNumber(value: rounded)) ?? String(format: "$%.1f", rounded)
  }

  static func formatInteger(_ value: Int) -> String {
    let formatter = NumberFormatter()
    formatter.locale = Locale(identifier: "en_US")
    formatter.numberStyle = .decimal
    return formatter.string(from: NSNumber(value: value)) ?? "\(value)"
  }

  /// 对齐 src/web/lib/report.ts 的 compact：>= 1,000 统一 2 位小数、四舍五入、无 1000.0K 进位溢出、含 T 档。
  static func formatTokens(_ value: Double?) -> String {
    guard let value, value.isFinite else { return "—" }
    let sign = value < 0 ? "-" : ""
    let absVal = abs(value)
    if absVal < 1_000 {
      return "\(sign)\(formatInteger(Int(absVal.rounded(.toNearestOrAwayFromZero))))"
    }
    let units: [(Double, String)] = [
      (1_000, "K"),
      (1_000_000, "M"),
      (1_000_000_000, "B"),
      (1_000_000_000_000, "T"),
    ]
    var idx = 0
    while idx + 1 < units.count && absVal >= units[idx + 1].0 {
      idx += 1
    }
    var scaled = (absVal / units[idx].0 * 100.0).rounded(.toNearestOrAwayFromZero) / 100.0
    if scaled >= 1000.0 && idx + 1 < units.count {
      idx += 1
      scaled = (absVal / units[idx].0 * 100.0).rounded(.toNearestOrAwayFromZero) / 100.0
    }
    let formatter = NumberFormatter()
    formatter.locale = Locale(identifier: "en_US")
    formatter.numberStyle = .decimal
    formatter.minimumFractionDigits = 2
    formatter.maximumFractionDigits = 2
    formatter.roundingMode = .halfUp
    let num = formatter.string(from: NSNumber(value: scaled)) ?? String(format: "%.2f", scaled)
    return "\(sign)\(num)\(units[idx].1)"
  }

  static func formatDecimalOne(_ value: Double) -> String {
    let formatter = NumberFormatter()
    formatter.locale = Locale(identifier: "en_US")
    formatter.numberStyle = .decimal
    formatter.minimumFractionDigits = 1
    formatter.maximumFractionDigits = 1
    formatter.roundingMode = .halfUp
    return formatter.string(from: NSNumber(value: value)) ?? String(format: "%.1f", value)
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
    formatter.roundingMode = .halfUp
    formatter.locale = Locale(identifier: "en_US")
    return formatter.string(from: NSNumber(value: value)) ?? raw
  }

  static func creditsBalanceExact(_ credits: AccountCredits) -> String? {
    guard !credits.unlimited, let raw = credits.balance?.trimmingCharacters(in: .whitespacesAndNewlines),
          !raw.isEmpty, Double(raw) != nil else { return nil }
    if raw.contains(".") {
      return raw.replacingOccurrences(of: "\\.?0+$", with: "", options: .regularExpression)
    }
    return raw
  }

  static func creditsTooltip(_ credits: AccountCredits) -> String {
    if credits.unlimited { return "上游账户 Credits 不限量" }
    if let exact = creditsBalanceExact(credits) {
      return "上游账户 Credits 剩余余额 \(exact)"
    }
    return "上游账户 Credits 剩余余额"
  }

  static func hasVisibleCredits(_ credits: AccountCredits?) -> Bool {
    guard let credits else { return false }
    return credits.unlimited || (credits.hasCredits && credits.balance != nil)
  }

  // MARK: - Quota State & Rules (Aligned with src/web/lib/quota-display.ts)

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

  /// 对齐 quota-display.ts 的 recentlyUnopenedFiveHour：5h 未开窗读数只在采样后 5 小时内可信。
  static func isRecentlyUnopenedFiveHour(window: QuotaSummaryWindow, now: Date = Date()) -> Bool {
    guard isUnopened(window: window, now: now), let sampled = parseISO(window.sampledAt) else { return false }
    return now.timeIntervalSince(sampled) < 5 * 3600
  }

  /// 后台任务每分钟运行一次并更新 sync-status.json，超过 15 分钟没有更新即视为已停止。
  static func isSyncStalled(updatedAt: String?, now: Date = Date()) -> Bool {
    guard let updated = parseISO(updatedAt) else { return false }
    return now.timeIntervalSince(updated) > 15 * 60
  }

  static func recentlyEnded(window: QuotaSummaryWindow, now: Date = Date()) -> Bool {
    guard let endedAt = parseISO(window.resetsAt) else { return false }
    return now.timeIntervalSince(endedAt) < weekSeconds
  }

  static func effectivePercent(window: QuotaSummaryWindow, now: Date = Date()) -> Double? {
    guard effectiveState(window: window, now: now) != "expired",
          let pct = window.percent, pct.isFinite else {
      return nil
    }
    return min(max(pct, 0), 100)
  }

  static func periodKnown(window: QuotaSummaryWindow, now: Date = Date()) -> Bool {
    effectiveState(window: window, now: now) != "expired" &&
      window.startsAt != nil && !(window.startsAt?.isEmpty ?? true)
  }

  static func partialMonthlyVisible(window: QuotaSummaryWindow, now: Date = Date()) -> Bool {
    effectiveState(window: window, now: now) != "expired" &&
      (effectivePercent(window: window, now: now) != nil || !(window.resetsAt ?? "").isEmpty)
  }

  /// 对齐 quota-display.ts 的 quotaLabel / quotaPercentText：
  /// 仅 Command Code 取 1 位小数并把 [99.95, 100) 截为 99.9，其余平台按上游原值显示。
  static func percentRawText(percent: Double, platform: String?) -> String {
    if platform == "commandcode" {
      if percent >= 99.95 && percent < 100 { return "99.9" }
      let rounded = (percent * 10.0).rounded(.toNearestOrAwayFromZero) / 10.0
      return rounded.truncatingRemainder(dividingBy: 1) == 0
        ? "\(Int(rounded))"
        : formatDecimalOne(rounded)
    }
    if percent.truncatingRemainder(dividingBy: 1) == 0 {
      return "\(Int(percent))"
    }
    return String(percent)
  }

  static func percentStatusLabel(window: QuotaSummaryWindow, platform: String?, now: Date = Date()) -> String {
    guard let pct = effectivePercent(window: window, now: now) else { return "N/A" }
    let prefix = window.estimated == true ? "~" : ""
    return "已用 \(prefix)\(percentRawText(percent: pct, platform: platform))%"
  }

  static func menubarPercentText(percent: Double, estimated: Bool, platform: String?) -> String {
    let prefix = estimated ? "~" : ""
    return "\(prefix)\(percentRawText(percent: percent, platform: platform))%"
  }

  /// 对齐 QuotaWindow.tsx：当天仅显示 HH:mm 重置，跨天统一显示 MM/dd HH:mm 重置；缺值显示「重置未知」。
  static func resetLabel(window: QuotaSummaryWindow, now: Date = Date()) -> String {
    guard let resetDate = parseISO(window.resetsAt) else { return "重置未知" }
    let rounded = Date(timeIntervalSince1970: (resetDate.timeIntervalSince1970 / 60.0).rounded() * 60.0)
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = shanghaiTimeZone
    if calendar.isDate(rounded, inSameDayAs: now) {
      return "\(shanghaiTimeHHmm(rounded)) 重置"
    }
    return "\(shanghaiMonthDayTime(rounded)) 重置"
  }

  /// 等待窗口右侧仅在 expired 且 resetsAt 有效时展示「HH:mm 已重置」，跨天带日期，否则省略（对齐 quotaWaitingReset）。
  static func waitingResetLabel(window: QuotaSummaryWindow, now: Date = Date()) -> String? {
    guard effectiveState(window: window, now: now) == "expired",
          let resetDate = parseISO(window.resetsAt) else { return nil }
    let rounded = Date(timeIntervalSince1970: (resetDate.timeIntervalSince1970 / 60.0).rounded() * 60.0)
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = shanghaiTimeZone
    let text = calendar.isDate(rounded, inSameDayAs: now)
      ? shanghaiTimeHHmm(rounded)
      : shanghaiMonthDayTime(rounded)
    return "\(text) 已重置"
  }

  static func estimateDescription(window: QuotaSummaryWindow, shared: Bool) -> String {
    if window.estimate?.reason == "disabled" {
      return shared
        ? "共享账户含未采集的外部消费，不推算整周期金额"
        : "该窗口不按比例外推整周期金额"
    }
    switch window.estimate?.methods?.usd {
    case "rough":
      return "粗估值，按本周期已观测消费与比例加权推算，早期波动较大"
    case "previous-period":
      return "参考上一周期估值，本周期观测仍少"
    case "blended":
      return "综合上一周期与本周期观测，随本周期样本增加逐步调整"
    default:
      return "按同周期多段消费与比例变化的中位数推算，不代表供应商承诺额度"
    }
  }

  /// 对齐 quotaForecastSummary 与 quotaForecastDetailParts。
  static func forecastLine(
    window: QuotaSummaryWindow,
    isShort: Bool,
    now: Date = Date()
  ) -> (text: String, urgent: Bool, tooltip: String, detailHeadline: String, rates: [String])? {
    guard effectiveState(window: window, now: now) == "active",
          let forecast = window.forecast else {
      return nil
    }
    var rates: [String] = []
    if isShort, let rate = forecast.cycleRatePerDay {
      rates.append("本周期 \(formatDecimalOne(rate / 24.0))%/小时")
    } else {
      if let cycle = forecast.cycleRatePerDay {
        rates.append("本周期 \(formatDecimalOne(cycle))%/天")
      }
      if let recent = forecast.recent48hRatePerDay {
        rates.append("近 48h \(formatDecimalOne(recent))%/天")
      }
    }
    let basis = rates.isEmpty ? "" : "按 \(rates.joined(separator: " · ")) 推算"

    if forecast.status == "depleting", let depletesDate = parseISO(forecast.depletesAt) {
      let hours = max(0, depletesDate.timeIntervalSince(now) / 3600.0)
      let urgent = isShort ? hours <= 1.0 : hours <= 12.0
      let text: String
      if hours < 1 {
        text = "预计约 \(max(1, Int((hours * 60.0).rounded(.toNearestOrAwayFromZero)))) 分钟后用完"
      } else if hours < 10 {
        let half = (hours * 2.0).rounded(.toNearestOrAwayFromZero) / 2.0
        let num = half.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(half))" : formatDecimalOne(half)
        text = "预计约 \(num) 小时后用完"
      } else if hours < 48 {
        text = "预计约 \(Int(hours.rounded(.toNearestOrAwayFromZero))) 小时后用完"
      } else {
        let days = ((hours / 24.0) * 2.0).rounded(.toNearestOrAwayFromZero) / 2.0
        let num = days.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(days))" : formatDecimalOne(days)
        text = "预计约 \(num) 天后用完"
      }
      let exact = shanghaiMonthDayTime(depletesDate)
      let tip = basis.isEmpty ? "预计 \(exact) 用完" : "预计 \(exact) 用完 · \(basis)"
      return (text, urgent, tip, text, rates)
    }

    if let rem = forecast.projectedRemainingPercent {
      let clamped = max(0, min(100, Int(rem.rounded(.toNearestOrAwayFromZero))))
      let text = "重置前预计余 \(clamped)%"
      var detailParts = [text]
      if !isShort,
         window.estimate?.reason == "eligible",
         let estRaw = window.estimate?.usd, let estUsd = Double(estRaw),
         let spentRaw = window.periodUsd, let spentUsd = Double(spentRaw),
         let pct = window.percent, pct < 100 {
        let currentRemPct = 100.0 - pct
        if currentRemPct > 0 {
          let leftoverUsd = max(estUsd - spentUsd, 0) * (rem / currentRemPct)
          if leftoverUsd > 0 {
            detailParts.append("约合 \(formatUsdNumber(leftoverUsd)) 额度")
          }
        }
      }
      let tip = basis.isEmpty ? "按当前节奏\(text)" : "按当前节奏\(text) · \(basis)"
      return (text, false, tip, detailParts.joined(separator: "，"), rates)
    }
    return nil
  }

  /// 窗口底栏右侧始终保留 Tokens · 请求数（对齐 QuotaWindow.tsx，不再被共享账户或已达上限覆盖）。
  static func windowVolumeText(window: QuotaSummaryWindow, local: Bool) -> String {
    guard local else { return "N/A Tokens · N/A 次" }
    let tokensStr = window.periodTokens.map { formatTokens($0) } ?? "N/A"
    let reqsStr = window.periodRequests.map { formatInteger($0) } ?? "N/A"
    return "\(tokensStr) Tokens · \(reqsStr) 次"
  }

  /// 无额度窗口账户的用量体积文本；缺少 Token 计数时保持 N/A，不补零。
  static func accountUsageVolumeText(_ usage: AccountUsageSummary) -> String {
    let tokensStr = usage.tokens.map { formatTokens($0) } ?? "N/A"
    let reqsStr = formatInteger(usage.count)
    return "\(tokensStr) Tokens · \(reqsStr) 次"
  }

  /// 存在未计价或缺失 Token 桶记录时的说明文案；全部完整返回 nil。
  static func accountUsageIncompleteNote(_ usage: AccountUsageSummary) -> String? {
    var parts: [String] = []
    if let missingUsd = usage.incompleteUsd, missingUsd > 0 {
      parts.append("含 \(formatInteger(missingUsd)) 次未计价请求")
    }
    if let missingTokens = usage.incompleteTokens, missingTokens > 0 {
      parts.append("含 \(formatInteger(missingTokens)) 次缺 Token 记录")
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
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
  let independent: Bool
}

extension QuotaSummaryAccount {
  var isThirdPartyPool: Bool {
    windows["fiveHourThirdParty"] != nil || windows["sevenDayThirdParty"] != nil
  }

  var planBadge: PlanBadgeInfo? {
    PlanCatalog.badge(plan: plan, platform: platform, kind: kind)
  }

  var initialLetter: String {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let first = trimmed.first else { return "?" }
    return String(first).uppercased()
  }

  /// 1:1 复刻 src/web/lib/quota-display.ts 的 visibleQuotaWindows / withExtraQuotaWindows / accountQuotaWindows。
  func visibleWindows(now: Date = Date()) -> (primary: [DisplayWindowItem], collapsed: [DisplayWindowItem]) {
    let independent = platform == "commandcode"

    func selectPool(
      fiveKey: String,
      fiveLabel: String,
      sevenKey: String,
      sevenLabel: String,
      includeUnopened: Bool
    ) -> (shown: [DisplayWindowItem], hidden: [DisplayWindowItem]) {
      var active: [DisplayWindowItem] = []
      let fiveW = windows[fiveKey]
      let sevenW = windows[sevenKey]

      if let w = fiveW,
         MeterleafFormat.effectiveState(window: w, now: now) == "active",
         MeterleafFormat.effectivePercent(window: w, now: now) != nil {
        active.append(DisplayWindowItem(
          id: "\(id):\(fiveKey)", key: fiveKey, label: fiveLabel,
          window: w, isShort: true, waiting: false, unopened: false, independent: independent
        ))
      }
      if let w = sevenW {
        if MeterleafFormat.effectiveState(window: w, now: now) == "active",
           MeterleafFormat.effectivePercent(window: w, now: now) != nil {
          active.append(DisplayWindowItem(
            id: "\(id):\(sevenKey)", key: sevenKey, label: sevenLabel,
            window: w, isShort: false, waiting: false, unopened: false, independent: independent
          ))
        } else if includeUnopened && MeterleafFormat.isUnopened(window: w, now: now) {
          active.append(DisplayWindowItem(
            id: "\(id):\(sevenKey)", key: sevenKey, label: sevenLabel,
            window: w, isShort: false, waiting: false, unopened: true, independent: independent
          ))
        }
      }

      // 7d 已耗尽时紧凑展示只保留 7d，把 5h 放入展开区
      if let exhaustedWeek = active.first(where: {
        $0.key == sevenKey && !$0.unopened && MeterleafFormat.effectivePercent(window: $0.window, now: now) == 100
      }) {
        let rest = active.filter { $0.key != sevenKey }
        return ([exhaustedWeek], rest)
      }

      // 7d 有效且未用满、上游报过 5h 但暂不可用时保留 5h 占位：近期采样确认未开窗的显示 0%，其余等待更新
      if let week = active.first(where: { $0.key == sevenKey }),
         let w5 = fiveW,
         active.first?.key == sevenKey {
        let unopened5 = includeUnopened && MeterleafFormat.isRecentlyUnopenedFiveHour(window: w5, now: now)
        let placeholder5 = DisplayWindowItem(
          id: "\(id):\(fiveKey)", key: fiveKey, label: fiveLabel,
          window: w5, isShort: true, waiting: !unopened5, unopened: unopened5, independent: independent
        )
        return ([placeholder5, week], [])
      }

      // 5h 有效（非 unopened）且 7d 刚结束不足 7 天时保留 7d 等待占位
      if !active.contains(where: { $0.key == sevenKey }),
         let w7 = sevenW,
         active.contains(where: { !$0.unopened }),
         MeterleafFormat.recentlyEnded(window: w7, now: now) {
        let waiting7 = DisplayWindowItem(
          id: "\(id):\(sevenKey)", key: sevenKey, label: sevenLabel,
          window: w7, isShort: false, waiting: true, unopened: false, independent: independent
        )
        return (active + [waiting7], [])
      }

      return (active, [])
    }

    if isThirdPartyPool {
      let gemini = selectPool(
        fiveKey: "fiveHour", fiveLabel: "Gemini 5h",
        sevenKey: "sevenDay", sevenLabel: "Gemini 7d",
        includeUnopened: true
      )
      let thirdParty = selectPool(
        fiveKey: "fiveHourThirdParty", fiveLabel: "Claude 5h",
        sevenKey: "sevenDayThirdParty", sevenLabel: "Claude 7d",
        includeUnopened: true
      )
      return (gemini.shown + thirdParty.shown, gemini.hidden + thirdParty.hidden)
    }

    let base = selectPool(
      fiveKey: "fiveHour", fiveLabel: "5h",
      sevenKey: "sevenDay", sevenLabel: "7d",
      includeUnopened: false
    )
    var shown = base.shown
    var collapsed = base.hidden

    let exhaustedWeekOnly = shown.count == 1 &&
      shown[0].key == "sevenDay" &&
      MeterleafFormat.effectivePercent(window: shown[0].window, now: now) == 100

    // Fable 周额度（直接展示在主卡片，不折叠；7d 已用尽时让位进折叠区）
    if let fableW = windows["sevenDayFable"] {
      let fableItem: DisplayWindowItem? = {
        if MeterleafFormat.effectiveState(window: fableW, now: now) == "active",
           MeterleafFormat.effectivePercent(window: fableW, now: now) != nil {
          return DisplayWindowItem(
            id: "\(id):sevenDayFable", key: "sevenDayFable", label: "Fable",
            window: fableW, isShort: false, waiting: false, unopened: false, independent: independent
          )
        }
        if MeterleafFormat.recentlyEnded(window: fableW, now: now),
           shown.contains(where: { $0.key == "sevenDay" && !$0.waiting }) {
          return DisplayWindowItem(
            id: "\(id):sevenDayFable", key: "sevenDayFable", label: "Fable",
            window: fableW, isShort: false, waiting: true, unopened: false, independent: independent
          )
        }
        return nil
      }()
      if let fableItem {
        if exhaustedWeekOnly { collapsed.append(fableItem) }
        else { shown.append(fableItem) }
      }
    }

    // 月度 / Command Code 账单周期（永不占位；Command Code 支持独立可见性）
    if let monthW = windows["monthly"] {
      let visible = independent
        ? MeterleafFormat.partialMonthlyVisible(window: monthW, now: now)
        : (MeterleafFormat.effectiveState(window: monthW, now: now) == "active" &&
            MeterleafFormat.effectivePercent(window: monthW, now: now) != nil)
      if visible {
        let label = independent ? "账单周期" : "1m"
        let item = DisplayWindowItem(
          id: "\(id):monthly", key: "monthly", label: label,
          window: monthW, isShort: false, waiting: false, unopened: false, independent: independent
        )
        if exhaustedWeekOnly { collapsed.append(item) }
        else { shown.append(item) }
      }
    }

    return (shown, collapsed)
  }

  /// 最近一次有效采样时刻（覆盖账户、所有窗口及 Codex 额外 Credits）。
  var latestSampledAt: Date? {
    let all = ([sampledAt, credits?.sampledAt] + windows.values.map { $0.sampledAt })
      .compactMap { MeterleafFormat.parseISO($0) }
    return all.max()
  }

  /// 无有效窗口且无 Credits 时的兜底文案（对齐网页版 report.ts:732-736）。
  func emptyQuotaMessage(now: Date = Date()) -> String {
    let hasAnyHistory = !windows.isEmpty
    if hasAnyHistory, let latest = latestSampledAt {
      return "额度数据已过期，最近更新于 \(MeterleafFormat.shanghaiMonthDayTime(latest))"
    }
    return "暂未收到额度数据"
  }
}
