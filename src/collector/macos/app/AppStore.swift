import AppKit
import Foundation
import Observation
import ServiceManagement

enum SettingsTab: String, CaseIterable, Identifiable {
  case general
  case sources
  case otel
  case rules
  case diagnostics

  var id: String { rawValue }

  var title: String {
    switch self {
    case .general: return "通用与连接"
    case .sources: return "采集来源"
    case .otel: return "OTEL 中继"
    case .rules: return "规则与任务"
    case .diagnostics: return "状态与日志"
    }
  }

  var toolbarTitle: String {
    switch self {
    case .general: return "通用与连接"
    case .sources: return "采集来源"
    case .otel: return "OTEL 本机中继"
    case .rules: return "归账规则与额外任务"
    case .diagnostics: return "运行状态与日志"
    }
  }

  var symbolName: String {
    switch self {
    case .general: return "gearshape"
    case .sources: return "cylinder.split.1x2"
    case .otel: return "waveform.path.ecg"
    case .rules: return "arrow.triangle.branch"
    case .diagnostics: return "doc.text.magnifyingglass"
    }
  }
}

enum SyncFeedbackState: Equatable {
  case none
  case syncing
  case justNow
  case busy
  case failed(String)
}

@MainActor
@Observable
final class AppStore {
  let bridge: CollectorBridge
  private var watcher: DataDirectoryWatcher?
  private var periodicTimer: Timer?

  // 本地读入的状态
  var quotaSummary: LocalQuotaSummary?
  var syncStatus: SyncStatusSnapshot?
  var collectorStatus: CollectorStatusJSON?
  var recentLogs: [(line: String, isError: Bool)] = []

  // 界面状态与偏好
  var selectedTab: SettingsTab = .general
  var expandedAccounts: Set<String> = []
  var syncFeedback: SyncFeedbackState = .none
  var serverTestMessage: (ok: Bool, text: String)? = nil
  var testingConnection = false
  var savingConfig = false
  var saveBannerMessage: (tone: StatusPillTone, text: String)? = nil
  var restartingOtel = false
  var otelActivePort: Int = 4319
  var otelPortDraft: String = "4319"
  var serverUrlDraft: String = ""
  private var lastLoadedServerUrl: String = ""
  private var lastLoadedOtelPort: Int = 4319
  var taskOutputs: [String: (error: Bool, text: String)] = [:]
  var runningTasks: Set<String> = []
  var scanOutput: (error: Bool, text: String)? = nil
  var runningScan = false
  var runningBindHistory = false
  var bindHistoryMessage: (ok: Bool, text: String)? = nil
  var configValidationBanner: (ok: Bool, text: String)? = nil
  var launchAtLoginEnabled: Bool = false
  var serviceActionBusy = false

  // 菜单栏刷新通知回调（由 StatusBarController 注册）
  var onStatusBarNeedsUpdate: (() -> Void)?
  var onOpenSettingsRequested: ((SettingsTab) -> Void)?

  var menubarMode: MenuBarDisplayMode {
    didSet {
      UserDefaults.standard.set(menubarMode.rawValue, forKey: "meterleaf.menubarMode")
      onStatusBarNeedsUpdate?()
    }
  }

  var palette: AccentPalette {
    didSet {
      UserDefaults.standard.set(palette.rawValue, forKey: "meterleaf.accentPalette")
      onStatusBarNeedsUpdate?()
    }
  }

  var lastValidServer: String? {
    didSet {
      if let lastValidServer {
        UserDefaults.standard.set(lastValidServer, forKey: "meterleaf.lastValidServer")
      }
    }
  }

  var isDevBundle: Bool { bridge.isDevBundle }

  init(bridge: CollectorBridge) {
    self.bridge = bridge
    self.lastValidServer = UserDefaults.standard.string(forKey: "meterleaf.lastValidServer")
    if let raw = UserDefaults.standard.string(forKey: "meterleaf.menubarMode"),
       let mode = MenuBarDisplayMode(rawValue: raw) {
      self.menubarMode = mode
    } else {
      self.menubarMode = .percent
    }
    if let raw = UserDefaults.standard.string(forKey: "meterleaf.accentPalette"),
       let pal = AccentPalette(rawValue: raw) {
      self.palette = pal
    } else {
      self.palette = .jade
    }
    refreshLaunchAtLoginState()
    loadLocalFiles()
  }

  func startMonitoring() {
    watcher = DataDirectoryWatcher(bridge: bridge) { [weak self] in
      self?.handleFilesystemChange()
    }
    watcher?.start()

    periodicTimer?.invalidate()
    periodicTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.loadLocalFiles()
        self?.onStatusBarNeedsUpdate?()
      }
    }

    Task {
      await refreshCollectorStatus()
    }
  }

  func stopMonitoring() {
    watcher?.stop()
    watcher = nil
    periodicTimer?.invalidate()
    periodicTimer = nil
  }

  private func handleFilesystemChange() {
    loadLocalFiles()
    Task {
      await refreshCollectorStatus()
    }
  }

  func loadLocalFiles() {
    self.quotaSummary = bridge.readLocalQuotaSummary()
    self.syncStatus = bridge.readLocalSyncStatus() ?? collectorStatus?.syncStatus
    self.recentLogs = bridge.readRecentLogs(maxLines: 80)
    onStatusBarNeedsUpdate?()
  }

  func refreshCollectorStatus(forceResetDrafts: Bool = false) async {
    let output = await bridge.runCLI(["status", "--json"], timeoutSeconds: 15)
    guard let data = output.stdout.data(using: .utf8),
          let decoded = try? JSONDecoder().decode(CollectorStatusJSON.self, from: data) else {
      return
    }
    self.collectorStatus = decoded
    if let liveSync = decoded.syncStatus {
      self.syncStatus = liveSync
    }
    if let cfg = decoded.config {
      lastValidServer = cfg.server
      // 保留用户正在编辑的未保存草稿，仅在首次加载、未改动或显式保存/重载后同步。
      if forceResetDrafts || serverUrlDraft.isEmpty || serverUrlDraft == lastLoadedServerUrl {
        serverUrlDraft = cfg.server
      }
      lastLoadedServerUrl = cfg.server

      let prevPortText = String(lastLoadedOtelPort)
      otelActivePort = decoded.otelPort
      if forceResetDrafts || otelPortDraft.isEmpty || otelPortDraft == prevPortText {
        otelPortDraft = String(decoded.otelPort)
      }
      lastLoadedOtelPort = decoded.otelPort
    }
    self.recentLogs = bridge.readRecentLogs(maxLines: 80)
    onStatusBarNeedsUpdate?()
  }

  // MARK: - Computed Health & Menu Bar Metrics

  var effectiveSyncStatus: SyncStatusSnapshot? {
    syncStatus ?? collectorStatus?.syncStatus
  }

  var hasConfigError: Bool {
    if let status = collectorStatus, !status.configValid && status.initialized {
      return true
    }
    return effectiveSyncStatus?.outcome == "config-invalid"
  }

  var isUninitialized: Bool {
    if let status = collectorStatus, !status.initialized {
      return true
    }
    return effectiveSyncStatus?.outcome == "uninitialized"
  }

  var hasSyncFailure: Bool {
    guard let s = effectiveSyncStatus else { return false }
    if s.outcome == "push-failed" || s.outcome == "error" || s.outcome == "config-invalid" {
      return true
    }
    if let fail = MeterleafFormat.parseISO(s.lastFailureAt) {
      if let ok = MeterleafFormat.parseISO(s.lastSuccessAt) {
        return fail > ok
      }
      return true
    }
    return false
  }

  var pendingTotal: Int {
    effectiveSyncStatus?.pending.total ?? 0
  }

  var otelPortDirty: Bool {
    guard let parsed = Int(otelPortDraft.trimmingCharacters(in: .whitespaces)),
          parsed >= 1024, parsed <= 65535 else {
      return false
    }
    return parsed != otelActivePort
  }

  var localAccountIds: Set<String> {
    quotaSummary?.logins.allAccounts ?? []
  }

  /// 本机活跃账户集合（成员与本机登录重合优先），无匹配时回退全部摘要账户。
  var prioritizedAccounts: [QuotaSummaryAccount] {
    guard let accounts = quotaSummary?.summary.accounts else { return [] }
    let locals = localAccountIds
    return accounts.sorted { a, b in
      let aLocal = !locals.isDisjoint(with: a.members)
      let bLocal = !locals.isDisjoint(with: b.members)
      if aLocal != bLocal { return aLocal }
      return (a.highestActivePercent ?? -1) > (b.highestActivePercent ?? -1)
    }
  }

  func isLocalAccount(_ account: QuotaSummaryAccount) -> Bool {
    !localAccountIds.isDisjoint(with: account.members)
  }

  var highestMenubarPercent: Double? {
    let now = Date()
    let accounts = prioritizedAccounts
    let locals = accounts.filter { isLocalAccount($0) }
    let target = locals.isEmpty ? accounts : locals
    return target
      .flatMap { $0.windows.values }
      .compactMap { MeterleafFormat.effectivePercent(window: $0, now: now) }
      .max()
  }

  var menubarDualBarPercents: (short: Double?, long: Double?) {
    let now = Date()
    let accounts = prioritizedAccounts
    let locals = accounts.filter { isLocalAccount($0) }
    let target = locals.isEmpty ? accounts : locals
    let shortMax = target
      .flatMap { acc -> [QuotaSummaryWindow] in
        [acc.windows["fiveHour"], acc.windows["fiveHourThirdParty"]].compactMap { $0 }
      }
      .compactMap { MeterleafFormat.effectivePercent(window: $0, now: now) }
      .max()
    let longMax = target
      .flatMap { acc -> [QuotaSummaryWindow] in
        [acc.windows["sevenDay"], acc.windows["sevenDayThirdParty"], acc.windows["monthly"]].compactMap { $0 }
      }
      .compactMap { MeterleafFormat.effectivePercent(window: $0, now: now) }
      .max()
    return (shortMax, longMax)
  }

  var isTodaySummaryCurrent: Bool {
    guard let date = quotaSummary?.summary.today?.date else { return false }
    return date == MeterleafFormat.shanghaiTodayDateString()
  }

  var todayUsdCompact: String {
    guard isTodaySummaryCurrent else { return "—" }
    return MeterleafFormat.formatUsdCompactMenubar(quotaSummary?.summary.today?.usd)
  }

  var reportDelayed: Bool {
    guard let summary = quotaSummary?.summary else { return false }
    if summary.reportStatus?.lastError != nil || summary.reportStatus?.rebuilding == true {
      return true
    }
    let now = Date()
    if let repAsOf = MeterleafFormat.parseISO(summary.reportAsOf ?? quotaSummary?.fetchedAt),
       now.timeIntervalSince(repAsOf) > 10 * 60 {
      return true
    }
    if let asOf = MeterleafFormat.parseISO(summary.asOf),
       let repAsOf = MeterleafFormat.parseISO(summary.reportAsOf),
       asOf.timeIntervalSince(repAsOf) > 360 {
      return true
    }
    return false
  }

  var webLedgerURL: URL? {
    let candidate = collectorStatus?.config?.server ?? lastValidServer
    guard let candidate, let url = URL(string: candidate) else { return nil }
    return url
  }

  // MARK: - User Actions

  func triggerManualSync() {
    guard syncFeedback != .syncing else { return }
    syncFeedback = .syncing
    Task {
      // 交互式手动刷新跳过耗时的额外定时任务，由后台每分钟 sync 继续按计划调度。
      let output = await bridge.runCLI(
        ["sync", "--json", "--refresh-summary", "--skip-tasks"],
        timeoutSeconds: 120
      )
      if let data = output.stdout.data(using: .utf8),
         let decoded = try? JSONDecoder().decode(SyncCommandResult.self, from: data) {
        if let st = decoded.status {
          self.syncStatus = st
        }
        switch decoded.outcome {
        case "ran":
          self.syncFeedback = .justNow
        case "busy":
          self.syncFeedback = .busy
        default:
          self.syncFeedback = .failed(decoded.error ?? "同步失败")
        }
      } else if output.exitCode == 0 {
        self.syncFeedback = .justNow
      } else {
        self.syncFeedback = .failed(output.stderr.isEmpty ? "同步失败（退出码 \(output.exitCode)）" : output.stderr)
      }
      self.loadLocalFiles()
      await self.refreshCollectorStatus()
      // 短暂反馈后恢复常规状态展示
      try? await Task.sleep(for: .seconds(6))
      if self.syncFeedback == .justNow || self.syncFeedback == .busy {
        self.syncFeedback = .none
      }
    }
  }

  func openWebLedger() {
    guard let url = webLedgerURL else { return }
    NSWorkspace.shared.open(url)
  }

  func openSettings(tab: SettingsTab? = nil) {
    if let tab {
      selectedTab = tab
    }
    onOpenSettingsRequested?(selectedTab)
  }

  func toggleAccountExpanded(_ id: String) {
    if expandedAccounts.contains(id) {
      expandedAccounts.remove(id)
    } else {
      expandedAccounts.insert(id)
    }
  }

  func testServerConnection() {
    let trimmed = serverUrlDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    testingConnection = true
    serverTestMessage = nil
    Task {
      let output = await bridge.runCLI(["server", "test", trimmed, "--json"], timeoutSeconds: 15)
      testingConnection = false
      if let data = output.stdout.data(using: .utf8),
         let decoded = try? JSONDecoder().decode(ServerTestResult.self, from: data) {
        if decoded.ok {
          let ms = decoded.latencyMs.map { "\($0) ms" } ?? ""
          serverTestMessage = (true, "连通正常（HTTP \(decoded.httpStatus ?? 200)\(ms.isEmpty ? "" : " · \(ms)")）")
        } else {
          serverTestMessage = (false, decoded.error ?? "连接测试失败")
        }
      } else {
        serverTestMessage = (false, output.stderr.isEmpty ? "连接测试失败" : output.stderr)
      }
    }
  }

  func patchConfig(_ patch: [String: Any], restartOtelIfChanged: Bool = false) {
    guard let jsonData = try? JSONSerialization.data(withJSONObject: patch),
          let patchText = String(data: jsonData, encoding: .utf8) else {
      saveBannerMessage = (.error, "无法序列化配置补丁")
      return
    }
    savingConfig = true
    saveBannerMessage = nil
    let expectedVersion = collectorStatus?.configVersion
    Task {
      var args = ["config", "set", "--json", "--patch", patchText]
      if let expectedVersion, !expectedVersion.isEmpty {
        args.append(contentsOf: ["--expected-version", expectedVersion])
      }
      let output = await bridge.runCLI(args, timeoutSeconds: 15)
      savingConfig = false
      if let data = output.stdout.data(using: .utf8),
         let decoded = try? JSONDecoder().decode(ConfigSetResult.self, from: data) {
        if decoded.ok {
          await refreshCollectorStatus(forceResetDrafts: true)
          if restartOtelIfChanged && decoded.otelPortChanged == true {
            await restartOtelRelay()
          } else {
            saveBannerMessage = (.ok, "配置已校验并原子保存")
          }
        } else if decoded.conflict == true {
          saveBannerMessage = (.warn, "配置文件已被外部修改，已重新加载最新内容")
          await refreshCollectorStatus(forceResetDrafts: true)
        } else {
          saveBannerMessage = (.error, decoded.error ?? "配置保存失败")
        }
      } else {
        saveBannerMessage = (.error, output.stderr.isEmpty ? "配置保存失败" : output.stderr)
      }
    }
  }

  func saveAndRestartOtelRelay() {
    guard let port = Int(otelPortDraft.trimmingCharacters(in: .whitespaces)),
          port >= 1024, port <= 65535 else {
      saveBannerMessage = (.error, "端口必须是 1024 到 65535 之间的整数")
      return
    }
    patchConfig(["otelRelay": ["port": port]], restartOtelIfChanged: true)
  }

  func restartOtelRelay() async {
    if isDevBundle {
      saveBannerMessage = (.warn, "开发包 Meterleaf Dev.app 禁用后台服务重启，端口已写入配置")
      await refreshCollectorStatus()
      return
    }
    restartingOtel = true
    let output = await bridge.runCLI(["otel-relay", "restart", "--json"], timeoutSeconds: 15)
    restartingOtel = false
    if let data = output.stdout.data(using: .utf8),
       let decoded = try? JSONDecoder().decode(OtelRestartResult.self, from: data) {
      if decoded.ok {
        saveBannerMessage = (.ok, "已定向重启 OTEL 本机中继，同步任务未中断")
      } else {
        saveBannerMessage = (.warn, decoded.output)
      }
    } else {
      saveBannerMessage = (.error, output.stderr.isEmpty ? "重启 OTEL 中继失败" : output.stderr)
    }
    await refreshCollectorStatus()
  }

  func validateConfigFile() {
    Task {
      let output = await bridge.runCLI(["config", "validate", "--json"], timeoutSeconds: 10)
      if let data = output.stdout.data(using: .utf8),
         let decoded = try? JSONDecoder().decode(ConfigValidateResult.self, from: data) {
        if decoded.ok {
          configValidationBanner = (true, "配置校验通过，全部规则与任务路径有效，已与后台版本对齐")
        } else {
          configValidationBanner = (false, decoded.error ?? "配置校验失败")
        }
      } else {
        configValidationBanner = (false, output.stderr.isEmpty ? "配置校验失败" : output.stderr)
      }
      await refreshCollectorStatus()
    }
  }

  func runExtraTask(name: String) {
    guard !runningTasks.contains(name) else { return }
    runningTasks.insert(name)
    taskOutputs[name] = (false, "正在运行 \(name)…")
    let configuredTimeout = collectorStatus?.tasks.first(where: { $0.name == name })?.timeoutSeconds ?? 120
    let cliTimeout = TimeInterval(max(30, min(configuredTimeout, 600) + 20))
    Task {
      let output = await bridge.runCLI(["tasks", "run", name, "--json"], timeoutSeconds: cliTimeout)
      runningTasks.remove(name)
      if let data = output.stdout.data(using: .utf8),
         let decoded = try? JSONDecoder().decode(TaskRunResult.self, from: data) {
        if decoded.busy == true {
          taskOutputs[name] = (true, "后台同步正在运行，请稍后重试")
        } else {
          let stamp = MeterleafFormat.shanghaiTimeHHmm(Date())
          let header = decoded.ok
            ? "[\(stamp)] 成功（耗时 \(decoded.durationMs ?? 0) ms）"
            : "[\(stamp)] 失败（\(decoded.summary ?? decoded.error ?? "退出码 \(decoded.exitCode ?? 1)")）"
          let body = (decoded.output ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          taskOutputs[name] = (!decoded.ok, body.isEmpty ? header : "\(header)\n\(body)")
        }
      } else {
        taskOutputs[name] = (true, output.stderr.isEmpty ? "任务运行失败" : output.stderr)
      }
      await refreshCollectorStatus()
    }
  }

  func runDryScan() {
    guard !runningScan else { return }
    runningScan = true
    scanOutput = (false, "正在只读扫描本机来源…")
    Task {
      let output = await bridge.runCLI(["scan"], timeoutSeconds: 45)
      runningScan = false
      let text = output.stdout.isEmpty ? output.stderr : output.stdout
      scanOutput = (output.exitCode != 0, text.isEmpty ? "扫描完成" : text)
    }
  }

  func runBindHistory() {
    guard !runningBindHistory else { return }
    runningBindHistory = true
    bindHistoryMessage = nil
    Task {
      let output = await bridge.runCLI(["bind-history", "--json"], timeoutSeconds: 20)
      runningBindHistory = false
      if let data = output.stdout.data(using: .utf8),
         let decoded = try? JSONDecoder().decode(BindHistoryResult.self, from: data) {
        if decoded.ok {
          bindHistoryMessage = (true, "已绑定当前账户（\(decoded.accountUuid ?? "")），\(decoded.changed ?? 0) 条历史记录更新归属")
        } else {
          bindHistoryMessage = (false, decoded.error ?? "历史绑定失败")
        }
      } else {
        bindHistoryMessage = (false, output.stderr.isEmpty ? "历史绑定失败" : output.stderr)
      }
      await refreshCollectorStatus()
    }
  }

  func installOrReinstallServices() {
    guard !isDevBundle, !serviceActionBusy else { return }
    serviceActionBusy = true
    Task {
      let output = await bridge.runCLI(["install-launchd"], timeoutSeconds: 20)
      serviceActionBusy = false
      if output.exitCode == 0 {
        saveBannerMessage = (.ok, output.stdout.split(separator: "\n").first.map(String.init) ?? "后台任务已注册")
      } else {
        saveBannerMessage = (.error, output.stderr.isEmpty ? output.stdout : output.stderr)
      }
      await refreshCollectorStatus()
    }
  }

  func refreshLaunchAtLoginState() {
    if isDevBundle {
      launchAtLoginEnabled = false
      return
    }
    launchAtLoginEnabled = SMAppService.mainApp.status == .enabled
  }

  func setLaunchAtLogin(_ enabled: Bool) {
    guard !isDevBundle else {
      saveBannerMessage = (.warn, "开发包 Meterleaf Dev.app 禁用登录自启注册")
      launchAtLoginEnabled = false
      return
    }
    do {
      if enabled {
        try SMAppService.mainApp.register()
      } else {
        try SMAppService.mainApp.unregister()
      }
      refreshLaunchAtLoginState()
    } catch {
      saveBannerMessage = (.error, "更新登录自启失败：\(error.localizedDescription)")
      refreshLaunchAtLoginState()
    }
  }

  func openConfigInEditor() {
    let url = bridge.configURL
    if FileManager.default.fileExists(atPath: url.path) {
      NSWorkspace.shared.open(url)
    } else {
      NSWorkspace.shared.activateFileViewerSelecting([bridge.dataDir])
    }
  }

  func revealInFinder(_ path: String) {
    let url = URL(fileURLWithPath: path)
    if FileManager.default.fileExists(atPath: url.path) {
      NSWorkspace.shared.activateFileViewerSelecting([url])
    } else {
      NSWorkspace.shared.activateFileViewerSelecting([url.deletingLastPathComponent()])
    }
  }

  func openLoginItemsSettings() {
    if let url = URL(string: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension") {
      NSWorkspace.shared.open(url)
    }
  }

  func copyToPasteboard(_ text: String, feedback: String? = nil) {
    let pb = NSPasteboard.general
    pb.clearContents()
    pb.setString(text, forType: .string)
    if let feedback {
      saveBannerMessage = (.ok, feedback)
    }
  }

  func copySanitizedDiagnostics() {
    var lines: [String] = []
    lines.append("Meterleaf Collector Diagnostics (Sanitized)")
    lines.append("Version: \(collectorStatus?.version ?? "unknown")")
    lines.append("DevBundle: \(isDevBundle)")
    lines.append("ConfigValid: \(collectorStatus?.configValid ?? false)")
    if let err = collectorStatus?.configError {
      lines.append("ConfigError: \(err)")
    }
    if let svc = collectorStatus?.services {
      lines.append("Services: mode=\(svc.mode) sync=\(svc.sync.status) otel=\(svc.otelRelay.status)")
    }
    if let st = effectiveSyncStatus {
      lines.append("SyncOutcome: \(st.outcome) updatedAt=\(st.updatedAt)")
      lines.append("Pending: usage=\(st.pending.usage) account=\(st.pending.account) quota=\(st.pending.quota) otel=\(st.pending.otel)")
      lines.append("TrackedFiles: total=\(st.trackedFiles.total)")
      if let fail = st.lastFailure {
        lines.append("LastFailure: \(st.lastFailureAt ?? "") \(fail)")
      }
      if let issue = st.quotaSummaryIssue {
        lines.append("QuotaSummaryIssue: \(issue)")
      }
    }
    copyToPasteboard(lines.joined(separator: "\n"), feedback: "已复制脱敏诊断摘要（不含密钥与私密路径）")
  }
}
