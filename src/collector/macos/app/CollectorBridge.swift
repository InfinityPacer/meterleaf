import Foundation

struct CollectorCommandOutput: Sendable {
  let exitCode: Int32
  let stdout: String
  let stderr: String
}

/// 区分摘要文件尚未生成与读取/解码失败，避免解析异常静默清空已有界面状态。
enum LocalQuotaSummaryLoadResult: Equatable, Sendable {
  case loaded(LocalQuotaSummary)
  case missing
  case failed(String)
}

/// 与同目录 `meterleaf-collector` 通信的隔离桥接层。
/// 界面进程绝不读取明文 key、绝不打开 state.sqlite，所有状态写操作与网络探测均委托给 CLI。
final class CollectorBridge: Sendable {
  let collectorURL: URL
  let dataDir: URL
  let isDevBundle: Bool
  let previewDir: URL?

  init(dataDir: URL, collectorURL: URL? = nil, isDevBundle: Bool = true) {
    self.dataDir = dataDir
    self.collectorURL = collectorURL
      ?? URL(fileURLWithPath: "/Applications/Meterleaf.app/Contents/MacOS/meterleaf-collector")
    self.isDevBundle = isDevBundle
    self.previewDir = isDevBundle ? dataDir : nil
  }

  init(previewDir: URL? = nil) {
    let bundle = Bundle.main
    let bundleId = bundle.bundleIdentifier ?? ""
    self.isDevBundle = bundleId.hasSuffix(".dev") || bundle.bundleURL.lastPathComponent == "Meterleaf Dev.app"
    self.previewDir = self.isDevBundle ? previewDir : nil

    if let sibling = bundle.executableURL?.deletingLastPathComponent().appendingPathComponent("meterleaf-collector"),
       FileManager.default.isExecutableFile(atPath: sibling.path) {
      self.collectorURL = sibling
    } else {
      self.collectorURL = URL(fileURLWithPath: "/Applications/Meterleaf.app/Contents/MacOS/meterleaf-collector")
    }

    if let preview = self.previewDir {
      self.dataDir = preview
    } else {
      let home = FileManager.default.homeDirectoryForCurrentUser
      self.dataDir = home
        .appendingPathComponent("Library", isDirectory: true)
        .appendingPathComponent("Application Support", isDirectory: true)
        .appendingPathComponent("Meterleaf Collector", isDirectory: true)
    }
  }

  var quotaSummaryURL: URL { dataDir.appendingPathComponent("quota-summary.json") }
  var syncStatusURL: URL { dataDir.appendingPathComponent("sync-status.json") }
  var serviceRegistrationURL: URL { dataDir.appendingPathComponent("service-registration.json") }
  var configURL: URL { dataDir.appendingPathComponent("config.json") }
  var logsDirURL: URL { dataDir.appendingPathComponent("logs", isDirectory: true) }
  var collectorLogURL: URL { logsDirURL.appendingPathComponent("collector.log") }
  var collectorErrLogURL: URL { logsDirURL.appendingPathComponent("collector.err.log") }

  /// 清理从终端继承的覆盖变量，避免图形界面与后台任务来源路径不一致。
  private func scrubbedEnvironment() -> [String: String] {
    var env = ProcessInfo.processInfo.environment
    env.removeValue(forKey: "CLAUDE_CONFIG_DIR")
    env.removeValue(forKey: "METERLEAF_COLLECTOR_HOME")
    env.removeValue(forKey: "METERLEAF_CLAUDE_JSON")
    env.removeValue(forKey: "CODEX_HOME")
    if let preview = previewDir {
      env["METERLEAF_COLLECTOR_HOME"] = preview.path
    }
    return env
  }

  func runCLI(_ arguments: [String], timeoutSeconds: TimeInterval = 30) async -> CollectorCommandOutput {
    let executable = collectorURL
    let env = scrubbedEnvironment()
    return await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        let result = Self.runProcessSync(
          executable: executable,
          arguments: arguments,
          env: env,
          timeoutSeconds: timeoutSeconds
        )
        continuation.resume(returning: result)
      }
    }
  }

  private static func runProcessSync(
    executable: URL,
    arguments: [String],
    env: [String: String],
    timeoutSeconds: TimeInterval
  ) -> CollectorCommandOutput {
    guard FileManager.default.isExecutableFile(atPath: executable.path) else {
      return CollectorCommandOutput(
        exitCode: 127,
        stdout: "",
        stderr: "未找到采集器可执行文件：\(executable.path)"
      )
    }
    let process = Process()
    process.executableURL = executable
    process.arguments = arguments
    process.environment = env

    let stdoutPipe = Pipe()
    let stderrPipe = Pipe()
    process.standardOutput = stdoutPipe
    process.standardError = stderrPipe

    do {
      try process.run()
    } catch {
      return CollectorCommandOutput(
        exitCode: 1,
        stdout: "",
        stderr: error.localizedDescription
      )
    }

    let group = DispatchGroup()
    let lock = NSLock()
    nonisolated(unsafe) var outData = Data()
    nonisolated(unsafe) var errData = Data()

    group.enter()
    DispatchQueue.global(qos: .utility).async {
      let data = stdoutPipe.fileHandleForReading.readDataToEndOfFile()
      lock.lock()
      outData = data
      lock.unlock()
      group.leave()
    }

    group.enter()
    DispatchQueue.global(qos: .utility).async {
      let data = stderrPipe.fileHandleForReading.readDataToEndOfFile()
      lock.lock()
      errData = data
      lock.unlock()
      group.leave()
    }

    let deadline = DispatchTime.now() + timeoutSeconds
    let waiter = DispatchWorkItem {
      if process.isRunning {
        process.terminate()
      }
    }
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: deadline, execute: waiter)

    process.waitUntilExit()
    waiter.cancel()
    group.wait()

    let stdout = String(data: outData, encoding: .utf8) ?? ""
    let stderr = String(data: errData, encoding: .utf8) ?? ""
    return CollectorCommandOutput(
      exitCode: process.terminationStatus,
      stdout: stdout.trimmingCharacters(in: .whitespacesAndNewlines),
      stderr: stderr.trimmingCharacters(in: .whitespacesAndNewlines)
    )
  }

  func loadLocalQuotaSummary() -> LocalQuotaSummaryLoadResult {
    Self.loadLocalQuotaSummary(from: quotaSummaryURL)
  }

  static func loadLocalQuotaSummary(from url: URL) -> LocalQuotaSummaryLoadResult {
    let data: Data
    do {
      data = try Data(contentsOf: url)
    } catch {
      if isMissingFileError(error) {
        return .missing
      }
      return .failed("无法读取本地摘要文件（\(error.localizedDescription)）")
    }
    do {
      let decoded = try JSONDecoder().decode(LocalQuotaSummary.self, from: data)
      return .loaded(decoded)
    } catch {
      return .failed(formatSummaryDecodeError(error))
    }
  }

  func readLocalQuotaSummary() -> LocalQuotaSummary? {
    if case .loaded(let summary) = loadLocalQuotaSummary() {
      return summary
    }
    return nil
  }

  private static func isMissingFileError(_ error: Error) -> Bool {
    let ns = error as NSError
    if ns.domain == NSCocoaErrorDomain && ns.code == CocoaError.fileReadNoSuchFile.rawValue {
      return true
    }
    if ns.domain == NSPOSIXErrorDomain && ns.code == Int(ENOENT) {
      return true
    }
    if let underlying = ns.userInfo[NSUnderlyingErrorKey] as? Error {
      return isMissingFileError(underlying)
    }
    return false
  }

  /// 生成不含私密正文的结构化解析报错，便于在诊断页与脱敏报告中直接定位字段差异。
  private static func formatSummaryDecodeError(_ error: Error) -> String {
    func formatPath(_ path: [CodingKey]) -> String {
      var result = ""
      for key in path {
        if let idx = key.intValue {
          result += "[\(idx)]"
        } else {
          if !result.isEmpty { result += "." }
          result += key.stringValue
        }
      }
      return result
    }

    guard let decoding = error as? DecodingError else {
      return "本地摘要解析失败（\(error.localizedDescription)）"
    }
    switch decoding {
    case .keyNotFound(let key, let ctx):
      let path = formatPath(ctx.codingPath + [key])
      return "本地摘要缺少必需字段：\(path)"
    case .valueNotFound(_, let ctx):
      let path = formatPath(ctx.codingPath)
      return path.isEmpty ? "本地摘要包含意外空值" : "本地摘要字段为空：\(path)"
    case .typeMismatch(_, let ctx):
      let path = formatPath(ctx.codingPath)
      return path.isEmpty ? "本地摘要格式不匹配" : "本地摘要字段类型不匹配：\(path)"
    case .dataCorrupted(let ctx):
      let path = formatPath(ctx.codingPath)
      return path.isEmpty ? "本地摘要 JSON 格式损坏" : "本地摘要字段数据无效：\(path)"
    @unknown default:
      return "本地摘要解析失败"
    }
  }

  func readLocalSyncStatus() -> SyncStatusSnapshot? {
    guard let data = try? Data(contentsOf: syncStatusURL) else { return nil }
    return try? JSONDecoder().decode(SyncStatusSnapshot.self, from: data)
  }

  func readRecentLogs(maxLines: Int = 80) -> [(line: String, isError: Bool)] {
    var entries: [(sortKey: String, display: String, isError: Bool)] = []
    func readTail(_ url: URL, isError: Bool) {
      guard let data = try? Data(contentsOf: url),
            let text = String(data: data, encoding: .utf8) else { return }
      let lines = text
        .split(whereSeparator: \.isNewline)
        .map(String.init)
        .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
      for raw in lines.suffix(maxLines) {
        let sortKey = String(raw.prefix(24))
        let display = Self.formatLogLineLocalTime(raw)
        entries.append((sortKey, display, isError))
      }
    }
    readTail(collectorLogURL, isError: false)
    readTail(collectorErrLogURL, isError: true)
    let sorted = entries.sorted { $0.sortKey < $1.sortKey }
    return sorted.suffix(maxLines).map { ($0.display, $0.isError) }
  }

  /// 将日志行首的 ISO-8601 UTC 时间转为上海本地时间（HH:mm:ss），保持与标题「本地时间」一致。
  private static func formatLogLineLocalTime(_ line: String) -> String {
    guard let spaceIdx = line.firstIndex(of: " ") else { return line }
    let token = String(line[..<spaceIdx])
    guard token.hasSuffix("Z"), let date = MeterleafFormat.parseISO(token) else {
      return line
    }
    let formatter = DateFormatter()
    formatter.timeZone = MeterleafFormat.shanghaiTimeZone
    formatter.dateFormat = "HH:mm:ss"
    let localTime = formatter.string(from: date)
    let rest = line[line.index(after: spaceIdx)...]
    return "\(localTime) \(rest)"
  }

  func watchedFingerprint() -> String {
    let fm = FileManager.default
    let urls = [quotaSummaryURL, syncStatusURL, configURL, serviceRegistrationURL, collectorLogURL, collectorErrLogURL]
    return urls.map { url -> String in
      guard let attrs = try? fm.attributesOfItem(atPath: url.path) else { return "-" }
      let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
      let mod = (attrs[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
      return "\(size):\(Int64(mod * 1000))"
    }.joined(separator: "|")
  }
}

/// 监听数据目录与日志目录变更，过滤 state.sqlite-wal 抖动并防抖回调。
final class DataDirectoryWatcher {
  private let bridge: CollectorBridge
  private let onChange: @MainActor () -> Void
  private var sources: [DispatchSourceFileSystemObject] = []
  private var descriptors: [Int32] = []
  private var debounceWork: DispatchWorkItem?
  private var lastFingerprint: String = ""
  private let queue = DispatchQueue(label: "io.meterleaf.collector.watcher", qos: .utility)

  init(bridge: CollectorBridge, onChange: @escaping @MainActor () -> Void) {
    self.bridge = bridge
    self.onChange = onChange
    self.lastFingerprint = bridge.watchedFingerprint()
  }

  func start() {
    stop()
    let targets = [bridge.dataDir, bridge.logsDirURL]
    for url in targets {
      let fd = open(url.path, O_EVTONLY)
      guard fd >= 0 else { continue }
      descriptors.append(fd)
      let source = DispatchSource.makeFileSystemObjectSource(
        fileDescriptor: fd,
        eventMask: [.write, .rename, .delete, .extend],
        queue: queue
      )
      source.setEventHandler { [weak self] in
        self?.scheduleCheck()
      }
      source.setCancelHandler {
        close(fd)
      }
      source.resume()
      sources.append(source)
    }
  }

  private func scheduleCheck() {
    debounceWork?.cancel()
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      let next = self.bridge.watchedFingerprint()
      guard next != self.lastFingerprint else { return }
      self.lastFingerprint = next
      Task { @MainActor in
        self.onChange()
      }
    }
    debounceWork = work
    queue.asyncAfter(deadline: .now() + 0.30, execute: work)
  }

  func stop() {
    debounceWork?.cancel()
    debounceWork = nil
    for source in sources {
      source.cancel()
    }
    sources.removeAll()
    descriptors.removeAll()
  }

  deinit {
    stop()
  }
}
