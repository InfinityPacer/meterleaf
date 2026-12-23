import AppKit
import SwiftUI

struct SettingsWindowView: View {
  @Bindable var store: AppStore
  @Environment(\.colorScheme) private var scheme

  private var colors: MeterleafColors {
    MeterleafColors(scheme: scheme, palette: store.palette)
  }

  var body: some View {
    HStack(spacing: 0) {
      sidebarPane
      detailPane
    }
    .ignoresSafeArea(.container, edges: .top)
    .frame(width: 820, height: 564)
    .background(colors.canvas.opacity(0.92))
    .onAppear {
      Task { await store.refreshCollectorStatus() }
    }
  }

  // MARK: - Floating Translucent Tahoe Sidebar

  private var sidebarPane: some View {
    VStack(alignment: .leading, spacing: 4) {
      Spacer().frame(height: 36)

      ForEach(SettingsTab.allCases) { tab in
        sidebarButton(tab)
      }

      Spacer()

      Divider()
        .overlay(colors.line)
        .padding(.vertical, 8)

      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Text("Meterleaf \(store.collectorStatus?.version ?? "")")
            .font(.system(size: 11))
            .foregroundStyle(colors.faint)
            .lineLimit(1)
          if store.isDevBundle {
            Text("DEV")
              .font(.system(size: 9, weight: .bold))
              .padding(.horizontal, 4)
              .padding(.vertical, 1)
              .foregroundStyle(colors.forecastUrgent)
              .background(colors.warn.opacity(0.14))
              .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
          }
        }
        Text("数据目录权限 0700")
          .font(.system(size: 11))
          .foregroundStyle(colors.faint)
      }
      .padding(.horizontal, 8)
      .padding(.bottom, 4)
    }
    .padding(.horizontal, 12)
    .padding(.top, 10)
    .padding(.bottom, 12)
    .frame(width: 210)
    .frame(maxHeight: .infinity)
    .background(colors.sidebar)
    .overlay(alignment: .trailing) {
      Rectangle()
        .fill(colors.line)
        .frame(width: 0.5)
    }
  }

  private func sidebarButton(_ tab: SettingsTab) -> some View {
    let active = store.selectedTab == tab
    let dotTone = sidebarDotTone(tab)
    return Button {
      store.selectedTab = tab
      NSApp.keyWindow?.makeFirstResponder(nil)
    } label: {
      HStack(spacing: 9) {
        Image(systemName: tab.symbolName)
          .font(.system(size: 13.5, weight: .medium))
          .frame(width: 16)
        Text(tab.title)
          .font(.system(size: 13, weight: active ? .semibold : .medium))
        Spacer()
        if let dotTone {
          Circle()
            .fill(dotTone == .error ? colors.danger : colors.warn)
            .frame(width: 6, height: 6)
        }
      }
      .foregroundStyle(active ? colors.accent : colors.muted)
      .padding(.horizontal, 10)
      .frame(height: 34)
      .background(active ? colors.accentSoft : Color.clear)
      .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
    .buttonStyle(.plain)
  }

  private func sidebarDotTone(_ tab: SettingsTab) -> StatusPillTone? {
    switch tab {
    case .otel:
      return store.otelPortDirty ? .warn : nil
    case .rules:
      return store.hasConfigError ? .error : nil
    case .diagnostics:
      return store.hasSyncFailure ? .error : nil
    case .general, .sources:
      return nil
    }
  }

  // MARK: - Detail Pane

  private var detailPane: some View {
    let badge = toolbarStatusPill()
    return VStack(spacing: 0) {
      HStack {
        Text(store.selectedTab.toolbarTitle)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(colors.ink)
        Spacer()
        StatusPill(text: badge.text, tone: badge.tone, colors: colors)
      }
      .padding(.horizontal, 22)
      .frame(height: 52)
      .overlay(alignment: .bottom) {
        Rectangle()
          .fill(colors.line)
          .frame(height: 0.5)
      }

      ScrollView(.vertical) {
        VStack(alignment: .leading, spacing: 16) {
          if let banner = store.saveBannerMessage {
            InlineBanner(text: banner.text, tone: banner.tone, colors: colors)
          }

          switch store.selectedTab {
          case .general:
            GeneralSettingsTab(store: store, colors: colors)
          case .sources:
            SourcesSettingsTab(store: store, colors: colors)
          case .otel:
            OtelSettingsTab(store: store, colors: colors)
          case .rules:
            RulesAndTasksSettingsTab(store: store, colors: colors)
          case .diagnostics:
            DiagnosticsSettingsTab(store: store, colors: colors)
          }
        }
        .padding(.horizontal, 22)
        .padding(.top, 18)
        .padding(.bottom, 26)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func toolbarStatusPill() -> (text: String, tone: StatusPillTone) {
    switch store.selectedTab {
    case .general:
      if store.isUninitialized { return ("尚未初始化", .warn) }
      if store.hasSyncFailure { return ("服务端暂不可达", .error) }
      return ("配置已校验生效", .ok)
    case .sources:
      let h = store.collectorStatus?.sourceHealth
      let activeCount = [
        true,
        h?.codexEnabled ?? false,
        h?.opencodeEnabled ?? false,
        h?.agyEnabled ?? false,
        h?.ompEnabled ?? false,
      ].filter { $0 }.count
      return ("已启用 \(activeCount) 个来源", .ok)
    case .otel:
      if store.otelPortDirty {
        return ("端口变更待重启中继", .warn)
      }
      let running = store.collectorStatus?.services.otelRelay.status == "enabled"
        || store.collectorStatus?.services.otelRelay.status == "legacy-installed"
      return (running ? "运行中 · 端口 \(store.otelActivePort)" : "端口 \(store.otelActivePort) · 未注册后台", running ? .ok : .muted)
    case .rules:
      if store.hasConfigError {
        let count = max(1, store.collectorStatus?.configIssues.count ?? 1)
        return ("配置存在 \(count) 处问题", .error)
      }
      return ("只读展示 · 外部编辑校验", .muted)
    case .diagnostics:
      if store.serviceIssue != nil { return ("后台任务需要处理", .error) }
      if store.isSyncStalled { return ("后台同步已停止", .error) }
      if store.hasSyncFailure {
        let n = store.pendingTotal
        return (n > 0 ? "推送失败 · 积压 \(n) 条" : "最近推送失败", .error)
      }
      let n = store.pendingTotal
      return (n > 0 ? "待发送 \(n) 条" : "后台队列已清空", n > 0 ? .warn : .ok)
    }
  }
}

// MARK: - Form Building Blocks

private struct SettingsSectionGroup<Content: View>: View {
  let title: String
  let colors: MeterleafColors
  @ViewBuilder let content: Content

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(title)
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(colors.muted)
        .padding(.leading, 2)

      VStack(spacing: 0) {
        content
      }
      .background(colors.cardSurface)
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .stroke(colors.line, lineWidth: 0.5)
      )
      .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
  }
}

private struct SettingsRow<Control: View>: View {
  let title: String
  let subtitle: String
  var subtitleColor: Color? = nil
  let colors: MeterleafColors
  @ViewBuilder let control: Control

  var body: some View {
    HStack(alignment: .center, spacing: 14) {
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(colors.ink)
        Text(subtitle)
          .font(.system(size: 11.5))
          .foregroundStyle(subtitleColor ?? colors.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 8)
      control
        .fixedSize(horizontal: true, vertical: false)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 11)
    .frame(minHeight: 46)
  }
}

private func pickPath(directories: Bool, existing: String?) -> String? {
  let panel = NSOpenPanel()
  panel.canChooseFiles = !directories
  panel.canChooseDirectories = directories
  panel.allowsMultipleSelection = false
  panel.showsHiddenFiles = true
  if let existing, !existing.isEmpty {
    panel.directoryURL = URL(fileURLWithPath: existing).deletingLastPathComponent()
  }
  return panel.runModal() == .OK ? panel.url?.path : nil
}

// MARK: - Tab 1: 通用与连接

private struct GeneralSettingsTab: View {
  @Bindable var store: AppStore
  let colors: MeterleafColors

  var body: some View {
    let config = store.collectorStatus?.config
    let serverChanged = config != nil &&
      store.serverUrlDraft.trimmingCharacters(in: .whitespacesAndNewlines) != config?.server

    SettingsSectionGroup(title: "服务端连接", colors: colors) {
      SettingsRow(
        title: "服务地址",
        subtitle: store.serverTestMessage?.text ?? "修改地址后无需改动服务端配置",
        subtitleColor: store.serverTestMessage.map { $0.ok ? colors.accent : colors.danger },
        colors: colors
      ) {
        HStack(spacing: 8) {
          TextField("https://meterleaf.example.com", text: $store.serverUrlDraft)
            .textFieldStyle(.roundedBorder)
            .font(.system(size: 11.5, design: .monospaced))
            .frame(width: serverChanged ? 192 : 228)
            .disabled(config == nil)

          if serverChanged {
            Button("保存") {
              store.patchConfig(["server": store.serverUrlDraft.trimmingCharacters(in: .whitespacesAndNewlines)])
            }
            .buttonStyle(AccentPrimaryButtonStyle(colors: colors))
            .disabled(store.savingConfig)
          }

          Button(store.testingConnection ? "测试中…" : "测试连通") {
            store.testServerConnection()
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          .disabled(store.testingConnection || config == nil)
        }
      }

      Divider().overlay(colors.lineSoft)

      SettingsRow(
        title: "来源标识与服务端摘要",
        subtitle: "明文密钥仅存于本机，界面仅展示 SHA-256 摘要",
        colors: colors
      ) {
        HStack(spacing: 8) {
          if let config {
            let shortDigest = "\(config.sourceId):\(config.keyDigest.prefix(4))…\(config.keyDigest.suffix(4))"
            Text(shortDigest)
              .font(.system(size: 11.5, design: .monospaced))
              .foregroundStyle(colors.muted)
              .lineLimit(1)
            Button("复制环境变量") {
              store.copyToPasteboard(config.ingestKeyEnv, feedback: "已复制 METERLEAF_INGEST_KEYS 摘要环境变量")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
          } else {
            Text("尚未初始化")
              .font(.system(size: 12))
              .foregroundStyle(colors.muted)
          }
        }
      }
    }

    SettingsSectionGroup(title: "后台守护与自启（SMAppService）", colors: colors) {
      let syncStatus = store.collectorStatus?.services.sync.status ?? ""
      let otelStatus = store.collectorStatus?.services.otelRelay.status ?? ""
      let syncActive = syncStatus == "enabled" || syncStatus == "legacy-installed"
      let otelActive = otelStatus == "enabled" || otelStatus == "legacy-installed"
      let enabledCount = (syncActive ? 1 : 0) + (otelActive ? 1 : 0)
      let needsApproval = syncStatus == "requires-approval" || otelStatus == "requires-approval"
      let pillText = store.isDevBundle
        ? "开发包未注册"
        : (needsApproval ? "等待登录项批准" : "\(enabledCount) 项已启用")
      let pillTone: StatusPillTone = store.isDevBundle
        ? .muted
        : (needsApproval ? .warn : (enabledCount == 2 ? .ok : .muted))

      SettingsRow(
        title: "每分钟同步任务与 OTEL 常驻中继",
        subtitle: store.isDevBundle
          ? "开发包不注册后台任务，避免接管正式版"
          : "由包内助手独立托管，退出界面不影响采集",
        colors: colors
      ) {
        HStack(spacing: 8) {
          StatusPill(text: pillText, tone: pillTone, colors: colors)
          if !store.isDevBundle && enabledCount < 2 {
            Button(store.serviceActionBusy ? "处理中…" : "安装后台任务") {
              store.installOrReinstallServices()
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(store.serviceActionBusy || config == nil)
          }
          Button("登录项设置") {
            store.openLoginItemsSettings()
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
        }
      }

      Divider().overlay(colors.lineSoft)

      SettingsRow(
        title: "登录时打开状态栏界面",
        subtitle: "开机自动驻留顶部菜单栏，不占程序坞图标",
        colors: colors
      ) {
        Toggle("", isOn: Binding(
          get: { store.launchAtLoginEnabled },
          set: { store.setLaunchAtLogin($0) }
        ))
        .labelsHidden()
        .toggleStyle(.switch)
        .tint(colors.accent)
        .disabled(store.isDevBundle)
      }
    }

    SettingsSectionGroup(title: "外观与展示偏好", colors: colors) {
      SettingsRow(
        title: "菜单栏读数形态",
        subtitle: "纯图标、最高比例、今日估值与双微条四选一",
        colors: colors
      ) {
        SegmentedPillPicker(
          options: MenuBarDisplayMode.allCases,
          selection: $store.menubarMode,
          label: { $0.title },
          colors: colors
        )
      }

      Divider().overlay(colors.lineSoft)

      SettingsRow(
        title: "外观模式",
        subtitle: "支持跟随系统自动切换或固定浅色、深色",
        colors: colors
      ) {
        SegmentedPillPicker(
          options: AppearanceMode.allCases,
          selection: $store.appearanceMode,
          label: { $0.title },
          colors: colors
        )
      }

      Divider().overlay(colors.lineSoft)

      SettingsRow(
        title: "强调色方案",
        subtitle: "与网页账本共用翠绿、靛蓝、黑白三套配色",
        colors: colors
      ) {
        SegmentedPillPicker(
          options: AccentPalette.allCases,
          selection: $store.palette,
          label: { $0.title },
          colors: colors
        )
      }

      Divider().overlay(colors.lineSoft)

      SettingsRow(
        title: "按平台分组展示账户",
        subtitle: "服务端统一保存，桌面网页、手机网页与菜单栏同步",
        colors: colors
      ) {
        Toggle("", isOn: Binding(
          get: { store.accountGrouping },
          set: { store.setAccountGrouping($0) }
        ))
        .labelsHidden()
        .toggleStyle(.switch)
        .tint(colors.accent)
        .disabled(store.savingAccountDisplay)
      }
    }
  }
}

// MARK: - Tab 2: 采集来源

private enum ClaudeDiscoveryMode: String, CaseIterable, Identifiable {
  case standard
  case exclusive

  var id: String { rawValue }
  var title: String {
    switch self {
    case .standard: return "默认 + 额外账户"
    case .exclusive: return "独占账号目录"
    }
  }
}

private struct SourcesSettingsTab: View {
  @Bindable var store: AppStore
  let colors: MeterleafColors
  @State private var showOtherPaths = false
  @State private var profilesDirDraft = ""
  @State private var statuslineCacheDirDraft = ""
  @State private var statuslineCacheFileDraft = ""
  @State private var discoveryMode: ClaudeDiscoveryMode = .standard
  @State private var initializedDrafts = false

  var body: some View {
    let config = store.collectorStatus?.config
    let health = store.collectorStatus?.sourceHealth

    Group {
      SettingsSectionGroup(title: "Claude Code", colors: colors) {
        SettingsRow(
          title: "账户发现模式",
          subtitle: "独占目录模式仅扫描指定目录下的子账号，不再读取默认 ~/.claude",
          colors: colors
        ) {
          SegmentedPillPicker(
            options: ClaudeDiscoveryMode.allCases,
            selection: $discoveryMode,
            label: { $0.title },
            colors: colors
          )
          .onChange(of: discoveryMode) { _, mode in
            if mode == .standard && config?.claude?.profilesDir != nil {
              store.patchConfig(["claude": NSNull()])
            }
          }
        }

        if discoveryMode == .exclusive {
          Divider().overlay(colors.lineSoft)
          let found = store.collectorStatus?.claudeDiscoveredProfiles ?? []
          SettingsRow(
            title: "账号配置根目录（claude.profilesDir）",
            subtitle: found.isEmpty
              ? "选择存放受管 Claude 账号子目录的根目录"
              : "已发现 \(found.count) 个账户目录（\(found.joined(separator: "、"))）",
            subtitleColor: found.isEmpty ? nil : colors.accent,
            colors: colors
          ) {
            HStack(spacing: 6) {
              pathDisplayPill(
                value: profilesDirDraft,
                placeholder: "未配置根目录",
                colors: colors
              )
              Button("选取…") {
                if let picked = pickPath(directories: true, existing: profilesDirDraft) {
                  profilesDirDraft = picked
                  store.patchConfig(["claude": ["profilesDir": picked]])
                }
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
            }
          }

          Divider().overlay(colors.lineSoft)
          SettingsRow(
            title: "状态栏额度缓存目录",
            subtitle: "按子目录名匹配 <名称>.tsv，留空则只读 .claude.json",
            colors: colors
          ) {
            HStack(spacing: 6) {
              pathDisplayPill(
                value: statuslineCacheDirDraft,
                placeholder: "未配置（可选）",
                colors: colors
              )
              Button("选取…") {
                if let picked = pickPath(directories: true, existing: statuslineCacheDirDraft) {
                  statuslineCacheDirDraft = picked
                  store.patchConfig(["claude": ["statuslineCacheDir": picked]])
                }
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
            }
          }
        } else {
          Divider().overlay(colors.lineSoft)
          SettingsRow(
            title: "默认目录状态栏额度缓存",
            subtitle: "读取状态栏脚本写出的 TSV 缓存，获取更新额度",
            colors: colors
          ) {
            HStack(spacing: 6) {
              pathDisplayPill(
                value: statuslineCacheFileDraft,
                placeholder: "未启用（可选）",
                colors: colors
              )
              Button("选取…") {
                if let picked = pickPath(directories: false, existing: statuslineCacheFileDraft) {
                  statuslineCacheFileDraft = picked
                  store.patchConfig(["statuslineCache": picked])
                }
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
            }
          }

          Divider().overlay(colors.lineSoft)
          SettingsRow(
            title: "历史用量归属绑定（bind-history）",
            subtitle: store.bindHistoryMessage?.text ?? "将首次运行前的历史记录归入当前默认登录账户",
            subtitleColor: store.bindHistoryMessage.map { $0.ok ? colors.accent : colors.danger },
            colors: colors
          ) {
            Button(store.runningBindHistory ? "绑定中…" : "绑定当前账户") {
              store.runBindHistory()
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(store.runningBindHistory || config == nil)
          }
        }
      }

      SettingsSectionGroup(title: "Antigravity（agy）", colors: colors) {
        let agyEnabled = config?.agy?.enabled ?? true
        let agyRefresh = config?.agy?.quotaRefresh ?? false
        let agyInstances = store.collectorStatus?.agyDiscoveredInstances ?? []

        SettingsRow(
          title: "启用 Antigravity 采集",
          subtitle: "只读解析本地会话数据库与状态栏缓存，默认不主动联网",
          colors: colors
        ) {
          Toggle("", isOn: Binding(
            get: { agyEnabled },
            set: { store.patchConfig(["agy": ["enabled": $0]]) }
          ))
          .labelsHidden()
          .toggleStyle(.switch)
          .tint(colors.accent)
          .disabled(config == nil)
        }

        Divider().overlay(colors.lineSoft)

        SettingsRow(
          title: "按需后台刷新额度（quotaRefresh）",
          subtitle: "开启后仅在产生新用量时按 50–75 分钟随机冷却单账号刷新，CLI 活跃时跳过，不探测套餐",
          colors: colors
        ) {
          Toggle("", isOn: Binding(
            get: { agyRefresh },
            set: { store.patchConfig(["agy": ["quotaRefresh": $0]]) }
          ))
          .labelsHidden()
          .toggleStyle(.switch)
          .tint(colors.accent)
          .disabled(config == nil || !agyEnabled)
        }

        Divider().overlay(colors.lineSoft)

        let planLabel = config?.agy?.defaultPlan.map {
          PlanCatalog.badge(plan: $0, platform: "google", kind: "subscription")?.label ?? $0
        } ?? "自动识别"
        let agyPoolSummary = agyInstances.isEmpty
          ? (config?.agy?.poolAccountsFile ?? "未指定账号池清单 · 回退套餐 \(planLabel)")
          : "已就绪 \(agyInstances.count) 个池实例 · 回退套餐 \(planLabel)"

        SettingsRow(
          title: "账号池清单（poolAccountsFile）与默认套餐",
          subtitle: agyPoolSummary,
          subtitleColor: agyInstances.isEmpty ? nil : colors.accent,
          colors: colors
        ) {
          HStack(spacing: 6) {
            Button("选取清单…") {
              if let picked = pickPath(directories: false, existing: config?.agy?.poolAccountsFile) {
                store.patchConfig(["agy": ["poolAccountsFile": picked]])
              }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(config == nil || !agyEnabled)

            Menu(planLabel) {
              Button("自动识别（清除回退）") {
                store.patchConfig(["agy": ["defaultPlan": NSNull()]])
              }
              Divider()
              ForEach(["plus", "pro", "ultra-5x", "ultra-20x"], id: \.self) { plan in
                Button(PlanCatalog.badge(plan: plan, platform: "google", kind: "subscription")?.label ?? plan) {
                  store.patchConfig(["agy": ["defaultPlan": plan]])
                }
              }
            }
            .controlSize(.small)
            .disabled(config == nil || !agyEnabled)
          }
        }
      }

      SettingsSectionGroup(title: "其他本机工具", colors: colors) {
        let codexOn = config?.codex?.enabled ?? true
        let openCodeOn = config?.opencode?.enabled ?? true
        let ompOn = config?.omp?.enabled ?? true
        let enabledCount = [codexOn, openCodeOn, ompOn].filter { $0 }.count
        let subtitleParts = [
          "Codex（\(health?.codexExists == true ? "已检测到目录" : "目录未就绪")）",
          "OpenCode（\(health?.opencodeExists == true ? "数据库可读" : "未检测到")）",
          "omp（\(health?.ompExists == true ? "已检测到会话" : "未检测到")）",
        ].joined(separator: " · ")

        SettingsRow(
          title: "Codex · OpenCode · omp",
          subtitle: subtitleParts,
          colors: colors
        ) {
          HStack(spacing: 8) {
            StatusPill(text: "\(enabledCount) 项已启用", tone: enabledCount > 0 ? .ok : .muted, colors: colors)
            Button(showOtherPaths ? "收起路径" : "展开路径") {
              showOtherPaths.toggle()
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
          }
        }

        if showOtherPaths {
          Divider().overlay(colors.lineSoft)
          SettingsRow(
            title: "Codex",
            subtitle: health?.codexPath ?? "~/.codex",
            colors: colors
          ) {
            Toggle("", isOn: Binding(
              get: { codexOn },
              set: { store.patchConfig(["codex": ["enabled": $0]]) }
            ))
            .labelsHidden()
            .toggleStyle(.switch)
            .tint(colors.accent)
            .disabled(config == nil)
          }

          Divider().overlay(colors.lineSoft)
          SettingsRow(
            title: "OpenCode",
            subtitle: health?.opencodePath ?? "~/.local/share/opencode/opencode.db",
            colors: colors
          ) {
            Toggle("", isOn: Binding(
              get: { openCodeOn },
              set: { store.patchConfig(["opencode": ["enabled": $0]]) }
            ))
            .labelsHidden()
            .toggleStyle(.switch)
            .tint(colors.accent)
            .disabled(config == nil)
          }

          Divider().overlay(colors.lineSoft)
          SettingsRow(
            title: "omp",
            subtitle: health?.ompPath ?? "~/.omp/agent/sessions",
            colors: colors
          ) {
            Toggle("", isOn: Binding(
              get: { ompOn },
              set: { store.patchConfig(["omp": ["enabled": $0]]) }
            ))
            .labelsHidden()
            .toggleStyle(.switch)
            .tint(colors.accent)
            .disabled(config == nil)
          }
        }

        Divider().overlay(colors.lineSoft)

        SettingsRow(
          title: "Command Code 本机额度轮询",
          subtitle: "若 Meterleaf 服务端已配置同一账户轮询，请在此关闭避免重复请求",
          colors: colors
        ) {
          Toggle("", isOn: Binding(
            get: { config?.commandcode?.enabled ?? true },
            set: { store.patchConfig(["commandcode": ["enabled": $0]]) }
          ))
          .labelsHidden()
          .toggleStyle(.switch)
          .tint(colors.accent)
          .disabled(config == nil)
        }
      }
    }
    .onAppear { syncDrafts() }
    .onChange(of: store.collectorStatus?.configVersion) { _, _ in syncDrafts() }
  }

  private func pathDisplayPill(value: String, placeholder: String, colors: MeterleafColors) -> some View {
    let display = value.isEmpty ? placeholder : value
    return Text(display)
      .font(.system(size: 11.5, design: value.isEmpty ? .default : .monospaced))
      .foregroundStyle(value.isEmpty ? colors.faint : colors.ink)
      .lineLimit(1)
      .truncationMode(.middle)
      .padding(.horizontal, 9)
      .frame(width: 212, height: 26, alignment: .leading)
      .background(colors.surface)
      .overlay(
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .stroke(colors.controlLine, lineWidth: 0.5)
      )
      .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
      .help(value.isEmpty ? placeholder : value)
  }

  private func syncDrafts() {
    guard let config = store.collectorStatus?.config else { return }
    if !initializedDrafts || profilesDirDraft.isEmpty {
      discoveryMode = config.claude?.profilesDir != nil ? .exclusive : .standard
      profilesDirDraft = config.claude?.profilesDir ?? ""
      statuslineCacheDirDraft = config.claude?.statuslineCacheDir ?? ""
      statuslineCacheFileDraft = config.statuslineCache ?? ""
      initializedDrafts = true
    }
  }
}

// MARK: - Tab 3: OTEL 中继

private struct OtelSettingsTab: View {
  @Bindable var store: AppStore
  let colors: MeterleafColors

  var body: some View {
    let activePort = store.otelActivePort
    let pendingOtel = store.effectiveSyncStatus?.pending.otel ?? 0
    let claudeSnippet = """
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_METRICS_EXPORTER": "none",
    "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://127.0.0.1:\(activePort)/v1/logs"
  }
}
"""
    let codexSnippet = """
[otel]
log_user_prompt = false
[otel.exporter.otlp-http]
endpoint = "http://127.0.0.1:\(activePort)/v1/logs"
protocol = "json"
"""

    if store.otelPortDirty {
      InlineBanner(
        text: "监听端口拟从 \(activePort) 改为 \(store.otelPortDraft)，点击右侧后仅定向重启中继，不打断同步",
        tone: .warn,
        colors: colors,
        actionTitle: store.restartingOtel ? "重启中…" : "保存并重启中继"
      ) {
        store.saveAndRestartOtelRelay()
      }
    } else {
      InlineBanner(
        text: "OTEL 本机中继监听 127.0.0.1:\(activePort)，下方客户端片段已同步为当前生效端口",
        tone: .ok,
        colors: colors,
        actionTitle: store.restartingOtel ? "重启中…" : "重启中继"
      ) {
        Task { await store.restartOtelRelay() }
      }
    }

    SettingsSectionGroup(title: "中继监听设置", colors: colors) {
      SettingsRow(
        title: "回环监听端口（127.0.0.1）",
        subtitle: "仅接受本机请求，不暴露到局域网，范围 1024 到 65535",
        colors: colors
      ) {
        HStack(spacing: 8) {
          StatusPill(
            text: "待推送 \(pendingOtel) 条",
            tone: pendingOtel > 0 ? .warn : .ok,
            colors: colors
          )
          TextField("4319", text: $store.otelPortDraft)
            .textFieldStyle(.roundedBorder)
            .font(.system(size: 12, design: .monospaced))
            .multilineTextAlignment(.trailing)
            .frame(width: 82)
        }
      }
    }

    SettingsSectionGroup(
      title: "客户端一键配置片段（当前生效端口 \(activePort)\(store.otelPortDirty ? "，重启中继后将切换至 \(store.otelPortDraft)" : "")）",
      colors: colors
    ) {
      snippetRow(title: "Claude Code（~/.claude/settings.json）", code: claudeSnippet)
      Divider().overlay(colors.lineSoft)
      snippetRow(title: "Codex（~/.codex/config.toml）", code: codexSnippet)
    }
  }

  private func snippetRow(title: String, code: String) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(title)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(colors.ink)
        Spacer()
        Button("复制片段") {
          store.copyToPasteboard(code, feedback: "已复制 \(title) 配置片段")
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
      }
      Text(code)
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(colors.ink)
        .textSelection(.enabled)
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.soft)
        .overlay(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .stroke(colors.line, lineWidth: 0.5)
        )
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
    .padding(14)
  }
}

// MARK: - Tab 4: 规则与任务

private struct RulesAndTasksSettingsTab: View {
  @Bindable var store: AppStore
  let colors: MeterleafColors

  var body: some View {
    let status = store.collectorStatus

    if store.hasConfigError {
      let issueDesc = status?.configIssues.first.map { issue in
        issue.path.isEmpty ? issue.message : "\(issue.path) — \(issue.message)"
      } ?? status?.configError ?? "配置校验失败"
      InlineBanner(
        text: "配置校验失败——\(issueDesc)，后台同步已暂停采用新规则",
        tone: .error,
        colors: colors,
        actionTitle: "打开 config.json"
      ) {
        store.openConfigInEditor()
      }
    } else if let validation = store.configValidationBanner {
      InlineBanner(
        text: validation.text,
        tone: validation.ok ? .ok : .error,
        colors: colors,
        actionTitle: "重新校验"
      ) {
        store.validateConfigFile()
      }
    } else {
      HStack(spacing: 12) {
        Text("归账规则与任务命令支持外部编辑完整 config.json，保存后自动由采集器校验")
          .font(.system(size: 12))
          .foregroundStyle(colors.ink)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        Button("校验配置") {
          store.validateConfigFile()
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        Button("打开 config.json") {
          store.openConfigInEditor()
        }
        .buttonStyle(AccentPrimaryButtonStyle(colors: colors))
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
      .background(colors.soft)
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .stroke(colors.line, lineWidth: 0.75)
      )
      .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    // Read-only rules table
    let modelRules = status?.config?.modelAccounts ?? []
    let channelRules = status?.effectiveChannelAccounts ?? []

    SettingsSectionGroup(title: "生效中的渠道与模型映射（只读）", colors: colors) {
      HStack {
        Text("规则类型").frame(width: 82, alignment: .leading)
        Text("匹配条件").frame(maxWidth: .infinity, alignment: .leading)
        Text("归属账户").frame(width: 140, alignment: .leading)
        Text("来源").frame(width: 72, alignment: .trailing)
      }
      .font(.system(size: 11, weight: .semibold))
      .foregroundStyle(colors.muted)
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
      .background(colors.soft)

      ForEach(modelRules, id: \.match) { rule in
        Divider().overlay(colors.lineSoft)
        ruleRow(type: "模型映射", match: rule.match, account: rule.name, origin: "自定义")
      }
      ForEach(channelRules, id: \.stableKey) { rule in
        Divider().overlay(colors.lineSoft)
        ruleRow(
          type: "渠道规则",
          match: "\(rule.source):\(rule.channel)",
          account: rule.name,
          origin: rule.builtIn == true ? "内置默认" : "自定义"
        )
      }
    }

    // Extra Tasks
    let tasks = status?.tasks ?? []
    SettingsSectionGroup(title: "额外定时任务（\(tasks.count) 项已登记）", colors: colors) {
      if tasks.isEmpty {
        SettingsRow(
          title: "尚未登记额外任务",
          subtitle: "可通过 meterleaf-collector tasks add 或编辑 config.json 登记定时脚本",
          colors: colors
        ) {
          Button("打开 config.json") {
            store.openConfigInEditor()
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
        }
      } else {
        ForEach(Array(tasks.enumerated()), id: \.element.id) { index, task in
          if index > 0 {
            Divider().overlay(colors.lineSoft)
          }
          let isRunning = store.runningTasks.contains(task.name)
          SettingsRow(
            title: task.name,
            subtitle: taskSubtitle(task),
            colors: colors
          ) {
            HStack(spacing: 6) {
              Button("状态目录") {
                store.revealInFinder(task.stateDir)
              }
              .buttonStyle(.bordered)
              .controlSize(.small)

              Button(isRunning ? "运行中…" : "立即运行") {
                store.runExtraTask(name: task.name)
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
              .disabled(isRunning)
            }
          }

          if let out = store.taskOutputs[task.name] {
            Text(out.text)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(out.error ? colors.danger : colors.muted)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, 14)
              .padding(.vertical, 10)
              .background(colors.canvas)
          }
        }
      }
    }
  }

  private func ruleRow(type: String, match: String, account: String, origin: String) -> some View {
    HStack {
      Text(type)
        .font(.system(size: 12))
        .foregroundStyle(colors.ink)
        .frame(width: 82, alignment: .leading)
      Text(match)
        .font(.system(size: 11.5, design: .monospaced))
        .foregroundStyle(colors.ink)
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
      Text(account)
        .font(.system(size: 12))
        .foregroundStyle(colors.ink)
        .lineLimit(1)
        .frame(width: 140, alignment: .leading)
      Text(origin)
        .font(.system(size: 11.5))
        .foregroundStyle(colors.muted)
        .frame(width: 72, alignment: .trailing)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
  }

  private func taskSubtitle(_ task: TaskStatusDTO) -> String {
    let base = "每 \(task.everyMinutes) 分钟 · 限时 \(task.timeoutSeconds) 秒"
    guard let last = task.lastResult else { return "\(base) · 尚未运行" }
    let time = MeterleafFormat.parseISO(last.startedAt).map { MeterleafFormat.shanghaiTimeHHmm($0) } ?? ""
    if last.timedOut == true {
      return "\(base) · 上次超时于 \(time)"
    }
    if let code = last.exitCode, code != 0 {
      return "\(base) · 上次失败于 \(time)（退出码 \(code)）"
    }
    if let err = last.error, !err.isEmpty {
      return "\(base) · 上次出错于 \(time)"
    }
    let sec = String(format: "%.1f", Double(last.durationMs) / 1000.0)
    return "\(base) · 上次成功于 \(time)（耗时 \(sec) 秒）"
  }
}

// MARK: - Tab 5: 状态与日志

private struct DiagnosticsSettingsTab: View {
  @Bindable var store: AppStore
  let colors: MeterleafColors

  var body: some View {
    let sync = store.effectiveSyncStatus

    if let issue = store.serviceIssue {
      InlineBanner(
        text: issue.text,
        tone: .error,
        colors: colors,
        actionTitle: issue.needsApproval ? "登录项设置" : "重新登记"
      ) {
        if issue.needsApproval {
          store.openLoginItemsSettings()
        } else {
          store.installOrReinstallServices()
        }
      }
    } else if store.isSyncStalled {
      let rel = MeterleafFormat.relativeTimeText(from: sync?.updatedAt, now: store.clockNow)
      InlineBanner(
        text: "后台同步停于 \(rel)，用量与额度不再更新。替换应用后登记可能失效，重新登记后台任务即可恢复",
        tone: .error,
        colors: colors,
        actionTitle: store.serviceActionBusy ? "处理中…" : "重新登记"
      ) {
        store.installOrReinstallServices()
      }
    }

    if store.hasSyncFailure {
      let failTime = MeterleafFormat.parseISO(sync?.lastFailureAt).map { MeterleafFormat.shanghaiTimeHHmm($0) } ?? ""
      let reason = sync?.lastFailure ?? sync?.configError ?? "推送失败"
      let pendingDesc = store.pendingTotal > 0 ? "，\(store.pendingTotal) 条待发送记录保留在本机队列，恢复连通后自动补发" : ""
      InlineBanner(
        text: "最近一次推送失败\(failTime.isEmpty ? "" : "于 \(failTime)") · \(reason)\(pendingDesc)",
        tone: .error,
        colors: colors,
        actionTitle: store.syncFeedback == .syncing ? "重试中…" : "重试同步"
      ) {
        store.triggerManualSync()
      }
    }

    SettingsSectionGroup(title: "本机同步与队列概览", colors: colors) {
      let titleText = store.hasSyncFailure ? "最近一次推送失败" : "最近一次同步成功"
      let timestampISO = store.hasSyncFailure ? sync?.lastFailureAt : sync?.lastSuccessAt
      let timestamp = MeterleafFormat.parseISO(timestampISO).map { MeterleafFormat.shanghaiFullTimestamp($0) } ?? "尚未同步"
      let files = sync?.trackedFiles.total ?? 0
      let pending = sync?.pending
      let queueText: String = {
        guard let pending, pending.total > 0 else { return "待发送队列已清空" }
        return "待发送 \(pending.total) 条（用量 \(pending.usage)，额度 \(pending.quota)，OTEL \(pending.otel)）"
      }()

      SettingsRow(
        title: titleText,
        subtitle: "\(timestamp) · 已跟踪 \(files) 个文件 · \(queueText)",
        colors: colors
      ) {
        HStack(spacing: 6) {
          Button(store.runningScan ? "扫描中…" : "本地扫描试跑") {
            store.runDryScan()
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          .disabled(store.runningScan)

          Button(store.syncFeedback == .syncing ? "同步中…" : "立即同步") {
            store.triggerManualSync()
          }
          .buttonStyle(AccentPrimaryButtonStyle(colors: colors))
          .disabled(store.syncFeedback == .syncing)
        }
      }

      if let scanOut = store.scanOutput {
        Divider().overlay(colors.lineSoft)
        ScrollView(.vertical) {
          Text(scanOut.text)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(scanOut.error ? colors.danger : colors.muted)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
        }
        .frame(maxHeight: 140)
        .background(colors.canvas)
      }

      Divider().overlay(colors.lineSoft)

      let summaryTime = MeterleafFormat.parseISO(sync?.quotaSummaryFetchedAt ?? store.quotaSummary?.fetchedAt)
        .map { MeterleafFormat.shanghaiTimeHHmm($0) }
      let refreshParts: [String] = [
        sync?.agyRefreshLines.first,
        sync?.commandCodeStatus.map { "Command Code：\($0)" },
        store.quotaSummaryLoadError ?? sync?.quotaSummaryIssue ?? summaryTime.map { "额度摘要取回于 \($0)" },
      ].compactMap { $0 }

      SettingsRow(
        title: "最近一次按需刷新",
        subtitle: refreshParts.isEmpty ? "尚无按需刷新记录" : refreshParts.joined(separator: " · "),
        colors: colors
      ) {
        Button("复制脱敏诊断") {
          store.copySanitizedDiagnostics()
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
      }
    }

    SettingsSectionGroup(title: "采集日志（本地时间 · collector.log）", colors: colors) {
      VStack(spacing: 0) {
        if store.recentLogs.isEmpty {
          Text("暂无日志记录（后台任务运行后会写入 logs/collector.log）")
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(colors.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(colors.canvas)
        } else {
          ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 3) {
              ForEach(Array(store.recentLogs.enumerated()), id: \.offset) { _, entry in
                Text(entry.line)
                  .font(.system(size: 11, design: .monospaced))
                  .foregroundStyle(entry.isError ? colors.danger : colors.muted)
                  .textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
              }
            }
            .padding(12)
          }
          .frame(height: 178)
          .background(colors.canvas)
        }

        Divider().overlay(colors.lineSoft)

        HStack {
          Text(store.bridge.logsDirURL.path)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(colors.faint)
            .lineLimit(1)
            .truncationMode(.middle)
          Spacer()
          Button("在访达中打开日志目录") {
            store.revealInFinder(store.bridge.logsDirURL.path)
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
      }
    }
  }
}
