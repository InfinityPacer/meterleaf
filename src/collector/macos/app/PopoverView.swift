import SwiftUI

struct PopoverView: View {
  @Bindable var store: AppStore
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var colors: MeterleafColors {
    MeterleafColors(scheme: scheme, palette: store.palette)
  }

  var body: some View {
    VStack(spacing: 0) {
      headerSection
      accountsSection
      footerSection
    }
    .frame(width: 372)
    .background(colors.glassShell)
    .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 20, style: .continuous)
        .stroke(colors.glassBorder, lineWidth: 0.75)
    )
    .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
  }

  // MARK: - Header

  private var headerSection: some View {
    let today = store.quotaSummary?.summary.today
    let dayShort = MeterleafFormat.shanghaiDayShort(today?.date)
    let isCurrentDay = today == nil || store.isTodaySummaryCurrent
    let eyebrow: String = {
      if !isCurrentDay {
        return "历史缓存 \(dayShort) · API 折算估值 · 等待今日更新"
      }
      return store.reportDelayed
        ? "今天 \(dayShort) · API 折算估值 · 报表刷新延迟"
        : "今天 \(dayShort) · API 折算估值"
    }()

    return HStack(alignment: .top, spacing: 12) {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Text(eyebrow)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(colors.muted)
            .lineLimit(1)
          if store.isDevBundle {
            Text("DEV")
              .font(.system(size: 9.5, weight: .bold))
              .padding(.horizontal, 4)
              .padding(.vertical, 1)
              .foregroundStyle(colors.forecastUrgent)
              .background(colors.warn.opacity(0.14))
              .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
          }
        }

        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(MeterleafFormat.formatUsd(today?.usd))
            .font(.system(size: 27, weight: .semibold).monospacedDigit())
            .foregroundStyle(colors.ink)
            .tracking(-0.6)
        }

        Text(subMetricsText(today: today))
          .font(.system(size: 11.5).monospacedDigit())
          .foregroundStyle(colors.muted)
          .lineLimit(1)
      }

      Spacer(minLength: 4)

      HStack(spacing: 6) {
        GlassCircleButton(
          symbol: "arrow.clockwise",
          help: "立即同步本机并更新摘要",
          spinning: store.syncFeedback == .syncing && !reduceMotion,
          colors: colors
        ) {
          store.triggerManualSync()
        }

        GlassCircleButton(
          symbol: "gearshape",
          help: "打开采集器设置窗口",
          spinning: false,
          colors: colors
        ) {
          store.openSettings()
        }
      }
      .padding(.top, 2)
    }
    .padding(.horizontal, 16)
    .padding(.top, 16)
    .padding(.bottom, 12)
  }

  private func subMetricsText(today: QuotaSummaryToday?) -> String {
    guard let today else {
      if store.isUninitialized { return "尚未初始化采集器配置" }
      if store.hasConfigError { return "配置文件校验失败，请打开设置排查" }
      if store.quotaSummary != nil { return "服务端升级后显示今日估值与明细" }
      return "等待首次取回服务端摘要"
    }
    var parts: [String] = []
    parts.append("\(MeterleafFormat.formatTokens(today.tokens)) Tokens")
    parts.append("\(today.requests) 次请求")
    if store.reportDelayed, let repDate = MeterleafFormat.parseISO(store.quotaSummary?.summary.reportAsOf ?? store.quotaSummary?.fetchedAt) {
      parts.append("采样于 \(MeterleafFormat.shanghaiTimeHHmm(repDate))")
    } else if let hit = today.cacheRate, hit.isFinite {
      parts.append(String(format: "缓存命中 %.1f%%", hit))
    }
    return parts.joined(separator: " · ")
  }

  // MARK: - Accounts List

  private var accountsSection: some View {
    let accounts = store.prioritizedAccounts
    return Group {
      if accounts.isEmpty {
        emptyAccountsCard
          .padding(.horizontal, 12)
          .padding(.vertical, 6)
      } else {
        ScrollView(.vertical, showsIndicators: true) {
          LazyVStack(spacing: 8) {
            ForEach(accounts) { account in
              AccountCardView(
                account: account,
                isLocal: store.isLocalAccount(account),
                expanded: store.expandedAccounts.contains(account.id),
                colors: colors,
                onToggleExpand: {
                  if reduceMotion {
                    store.toggleAccountExpanded(account.id)
                  } else {
                    withAnimation(.spring(duration: 0.24, bounce: 0.08)) {
                      store.toggleAccountExpanded(account.id)
                    }
                  }
                }
              )
            }
          }
          .padding(.horizontal, 12)
          .padding(.top, 2)
          .padding(.bottom, 12)
        }
        .frame(maxHeight: 456)
      }
    }
  }

  private var emptyAccountsCard: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(store.isUninitialized ? "尚未连接到 Meterleaf 服务端" : store.hasConfigError ? "配置文件存在错误" : "暂无可展示的额度账户")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(colors.ink)

      Text(
        store.isUninitialized
          ? "请在终端运行 meterleaf-collector init，或打开设置查看连接状态。"
          : store.hasConfigError
            ? (store.collectorStatus?.configError ?? "请打开「规则与任务」查看详细字段报错。")
            : "点击右上角刷新按钮触发一次同步，或等待下一次后台推送取回摘要。"
      )
      .font(.system(size: 11.5))
      .foregroundStyle(colors.muted)
      .fixedSize(horizontal: false, vertical: true)

      HStack(spacing: 8) {
        if store.hasConfigError {
          Button("前往规则与任务排查") {
            store.openSettings(tab: .rules)
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
        } else {
          Button("立即同步") {
            store.triggerManualSync()
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
        }
        Button("打开设置") {
          store.openSettings(tab: .general)
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
      }
      .padding(.top, 2)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(12)
    .background(colors.cardSurface)
    .overlay(
      RoundedRectangle(cornerRadius: 13, style: .continuous)
        .stroke(colors.line, lineWidth: 0.5)
    )
    .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
  }

  // MARK: - Footer

  private var footerSection: some View {
    let health = footerHealthInfo()
    return HStack(spacing: 10) {
      Button {
        if store.hasConfigError {
          store.openSettings(tab: .rules)
        } else if store.hasSyncFailure {
          store.openSettings(tab: .diagnostics)
        } else {
          store.openSettings(tab: .diagnostics)
        }
      } label: {
        HStack(spacing: 6) {
          Circle()
            .fill(health.dotColor)
            .frame(width: 6, height: 6)
          Text(health.text)
            .font(.system(size: 11.5, weight: health.bold ? .medium : .regular))
            .foregroundStyle(health.textColor)
            .lineLimit(1)
            .truncationMode(.tail)
        }
      }
      .buttonStyle(.plain)

      Spacer(minLength: 4)

      if store.webLedgerURL != nil {
        Button {
          store.openWebLedger()
        } label: {
          HStack(spacing: 3) {
            Text("打开账本")
            Image(systemName: "arrow.up.right")
              .font(.system(size: 10, weight: .semibold))
          }
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(colors.ink)
          .padding(.horizontal, 8)
          .frame(height: 24)
          .background(colors.glassControl)
          .overlay(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
              .stroke(colors.glassBorder, lineWidth: 0.5)
          )
          .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .help("在浏览器打开 Meterleaf 网页账本")
      }
    }
    .padding(.horizontal, 14)
    .padding(.top, 10)
    .padding(.bottom, 12)
    .background(Color.primary.opacity(0.03))
    .overlay(alignment: .top) {
      Rectangle()
        .fill(colors.glassBorder)
        .frame(height: 0.5)
    }
  }

  private func footerHealthInfo() -> (dotColor: Color, textColor: Color, text: String, bold: Bool) {
    switch store.syncFeedback {
    case .syncing:
      return (colors.accent, colors.muted, "正在同步本机并更新摘要…", false)
    case .busy:
      return (colors.warn, colors.forecastUrgent, "后台同步正在运行，稍后自动更新", true)
    case .justNow:
      let otelOk = store.collectorStatus?.services.otelRelay.status == "enabled"
        || store.collectorStatus?.services.otelRelay.status == "legacy-installed"
      return (colors.accent, colors.muted, otelOk ? "刚刚已同步 · OTEL 就绪" : "刚刚已同步", false)
    case .failed(let msg):
      let pendingNote = store.pendingTotal > 0 ? " · 待发送 \(store.pendingTotal) 条" : ""
      return (colors.danger, colors.danger, "\(msg)\(pendingNote) · 点击排查", true)
    case .none:
      break
    }

    if store.hasConfigError {
      return (colors.danger, colors.danger, "配置存在冲突 · 点击排查", true)
    }
    if store.hasSyncFailure {
      let pendingNote = store.pendingTotal > 0 ? " · 待发送 \(store.pendingTotal) 条" : ""
      return (colors.danger, colors.danger, "最近推送失败\(pendingNote) · 点击排查", true)
    }
    let rel = MeterleafFormat.relativeTimeText(from: store.effectiveSyncStatus?.lastSuccessAt ?? store.quotaSummary?.fetchedAt)
    let otelReady = store.collectorStatus?.services.otelRelay.status == "enabled"
      || store.collectorStatus?.services.otelRelay.status == "legacy-installed"
    let suffix = otelReady ? " · OTEL 就绪" : ""
    return (colors.accent, colors.muted, rel == "尚未同步" ? "尚未同步\(suffix)" : "\(rel)已同步\(suffix)", false)
  }
}

// MARK: - Circular Glass Button

private struct GlassCircleButton: View {
  let symbol: String
  let help: String
  let spinning: Bool
  let colors: MeterleafColors
  let action: () -> Void

  @State private var angle: Double = 0

  var body: some View {
    Button(action: action) {
      Image(systemName: symbol)
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(colors.muted)
        .rotationEffect(.degrees(spinning ? angle : 0))
        .frame(width: 28, height: 28)
        .background(colors.glassControl)
        .overlay(
          Circle()
            .stroke(colors.glassBorder, lineWidth: 0.5)
        )
        .clipShape(Circle())
    }
    .buttonStyle(.plain)
    .help(help)
    .onChange(of: spinning) { _, nowSpinning in
      if nowSpinning {
        angle = 0
        withAnimation(.linear(duration: 0.85).repeatForever(autoreverses: false)) {
          angle = 360
        }
      } else {
        angle = 0
      }
    }
  }
}

// MARK: - Account Card (Solid 94% Neutral Surface inside Liquid Glass Shell)

private struct AccountCardView: View {
  let account: QuotaSummaryAccount
  let isLocal: Bool
  let expanded: Bool
  let colors: MeterleafColors
  let onToggleExpand: () -> Void

  var body: some View {
    let now = Date()
    let parts = account.partitionedWindows(now: now)
    let hasCredits = MeterleafFormat.hasVisibleCredits(account.credits)
    let sampledText = sampledFooterText()
    let expandable = !parts.secondary.isEmpty || !sampledText.isEmpty

    VStack(alignment: .leading, spacing: 9) {
      // Account Header
      HStack(spacing: 8) {
        HStack(spacing: 7) {
          Text(account.initialLetter)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(account.kind == "api" ? colors.ink : colors.accent)
            .frame(width: 24, height: 24)
            .background(account.kind == "api" ? colors.soft : colors.accentSoft)
            .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))

          Text(account.name)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(colors.ink)
            .lineLimit(1)
            .truncationMode(.tail)

          if account.shared == true {
            Image(systemName: "person.2")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(colors.faint)
              .help("共享账户（含外部设备消费，不外推整周期金额）")
          }

          if isLocal {
            HStack(spacing: 4) {
              Circle()
                .fill(colors.accent)
                .frame(width: 5, height: 5)
              Text("本机")
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(colors.muted)
            }
          }
        }
        .frame(minWidth: 0, alignment: .leading)

        Spacer(minLength: 4)

        HStack(spacing: 6) {
          PlanChip(
            label: MeterleafFormat.planDisplayLabel(account.plan),
            tier: MeterleafFormat.planTier(plan: account.plan, platform: account.platform),
            colors: colors
          )
          if expandable {
            Image(systemName: "chevron.down")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(colors.faint)
              .rotationEffect(.degrees(expanded ? 180 : 0))
          }
        }
      }

      // Primary Windows
      VStack(spacing: 0) {
        ForEach(Array(parts.primary.enumerated()), id: \.element.id) { index, item in
          if index > 0 {
            Divider()
              .overlay(colors.lineSoft)
              .padding(.vertical, 8)
          }
          WindowRowView(
            item: item,
            platform: account.platform,
            shared: account.shared == true,
            colors: colors,
            now: now
          )
        }

        if hasCredits, let credits = account.credits {
          if !parts.primary.isEmpty {
            Divider()
              .overlay(colors.lineSoft)
              .padding(.vertical, 8)
          }
          HStack(alignment: .firstTextBaseline) {
            Text("额外 Credits · 剩余余额")
              .font(.system(size: 11.5))
              .foregroundStyle(colors.muted)
            Spacer()
            Text(MeterleafFormat.formatCredits(credits))
              .font(.system(size: 12.5, weight: .semibold).monospacedDigit())
              .foregroundStyle(colors.ink)
          }
        }
      }

      // Expanded Secondary Windows & Sampled Meta
      if expanded && expandable {
        VStack(alignment: .leading, spacing: 9) {
          Rectangle()
            .stroke(style: StrokeStyle(lineWidth: 0.5, dash: [3, 3]))
            .foregroundStyle(colors.line)
            .frame(height: 0.5)

          ForEach(Array(parts.secondary.enumerated()), id: \.element.id) { index, item in
            if index > 0 {
              Divider().overlay(colors.lineSoft)
            }
            WindowRowView(
              item: item,
              platform: account.platform,
              shared: account.shared == true,
              colors: colors,
              now: now
            )
          }

          HStack {
            Text(sampledText)
              .font(.system(size: 11).monospacedDigit())
              .foregroundStyle(colors.faint)
              .lineLimit(1)
            Spacer()
            Text("点击收起")
              .font(.system(size: 11))
              .foregroundStyle(colors.faint)
          }
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 11)
    .background(colors.cardSurface)
    .overlay(
      RoundedRectangle(cornerRadius: 13, style: .continuous)
        .stroke(colors.line, lineWidth: 0.5)
    )
    .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
    .contentShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
    .onTapGesture {
      if expandable {
        onToggleExpand()
      }
    }
  }

  private func sampledFooterText() -> String {
    let dates = ([account.sampledAt] + account.windows.values.map { $0.sampledAt })
      .compactMap { MeterleafFormat.parseISO($0) }
    guard let latest = dates.max() else { return "" }
    let time = MeterleafFormat.shanghaiTimeHHmm(latest)
    if account.isThirdPartyPool {
      return "\(time) 采样 · Gemini 与 Claude 双池同卡"
    }
    return "\(time) 采样"
  }
}

// MARK: - Quota Window Row

private struct WindowRowView: View {
  let item: DisplayWindowItem
  let platform: String?
  let shared: Bool
  let colors: MeterleafColors
  let now: Date

  var body: some View {
    if item.waiting {
      waitingView
    } else if item.unopened {
      unopenedView
    } else {
      activeView
    }
  }

  private var waitingView: some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline) {
        HStack(spacing: 5) {
          Text(item.label)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(colors.ink)
          Text("等待更新")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(colors.muted)
        }
        Spacer()
        Text(MeterleafFormat.resetLabel(window: item.window, isShort: item.isShort, now: now))
          .font(.system(size: 11).monospacedDigit())
          .foregroundStyle(colors.muted)
      }
      progressBar(percent: 0)
      HStack {
        Text("—")
          .font(.system(size: 11))
          .foregroundStyle(colors.muted)
        Spacer()
        Text("新周期数据到达后显示")
          .font(.system(size: 11))
          .foregroundStyle(colors.muted)
      }
    }
  }

  private var unopenedView: some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline) {
        HStack(spacing: 5) {
          Text(item.label)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(colors.ink)
          Text("已用 0%")
            .font(.system(size: 12, weight: .medium).monospacedDigit())
            .foregroundStyle(colors.muted)
        }
        Spacer()
        Text("未开始计时")
          .font(.system(size: 11))
          .foregroundStyle(colors.muted)
      }
      progressBar(percent: 0)
      HStack {
        Text("—")
          .font(.system(size: 11))
          .foregroundStyle(colors.muted)
        Spacer()
        Text("首次请求后开始计时")
          .font(.system(size: 11))
          .foregroundStyle(colors.muted)
      }
    }
  }

  private var activeView: some View {
    let pct = MeterleafFormat.effectivePercent(window: item.window, now: now) ?? 0
    let exhausted = pct >= 100
    let usdText = MeterleafFormat.formatUsd(item.window.periodUsd)
    let estUsd: String? = (!shared && !exhausted && item.window.estimate?.reason == "eligible")
      ? item.window.estimate?.usd.map { MeterleafFormat.formatUsd($0) }
      : nil
    let forecast = MeterleafFormat.forecastLine(
      window: item.window,
      isShort: item.isShort,
      now: now
    )
    let note = MeterleafFormat.windowFooterRightNote(
      window: item.window,
      shared: shared,
      now: now
    )
    let cacheRate = item.window.periodCacheRate

    return VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline) {
        HStack(spacing: 5) {
          Text(item.label)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(colors.ink)
          Text("已用 \(MeterleafFormat.percentText(window: item.window, platform: platform, now: now))")
            .font(.system(size: 12, weight: exhausted ? .semibold : .medium).monospacedDigit())
            .foregroundStyle(exhausted ? colors.quotaAlert : colors.muted)
          if let cacheRate, cacheRate.isFinite {
            Text(String(format: "命中 %.1f%%", cacheRate))
              .font(.system(size: 11).monospacedDigit())
              .foregroundStyle(colors.faint)
          }
        }
        Spacer()
        Text(MeterleafFormat.resetLabel(window: item.window, isShort: item.isShort, now: now))
          .font(.system(size: 11).monospacedDigit())
          .foregroundStyle(colors.muted)
      }

      progressBar(percent: pct)

      if let forecast {
        Text(forecast.text)
          .font(.system(size: 11, weight: forecast.urgent ? .medium : .regular).monospacedDigit())
          .foregroundStyle(forecast.urgent ? colors.forecastUrgent : colors.muted)
          .help(forecast.tooltip)
      }

      HStack(alignment: .firstTextBaseline, spacing: 6) {
        HStack(spacing: 0) {
          Text(usdText)
            .font(.system(size: 11, weight: usdText == "—" ? .regular : .medium).monospacedDigit())
            .foregroundStyle(usdText == "—" ? colors.muted : colors.ink)
          if let estUsd, estUsd != "—" {
            Text(" · 预估 \(estUsd)")
              .font(.system(size: 11).monospacedDigit())
              .foregroundStyle(colors.muted)
          }
        }
        Spacer(minLength: 6)
        if !note.text.isEmpty {
          Text(note.text)
            .font(.system(size: 11, weight: note.urgent ? .medium : .regular).monospacedDigit())
            .foregroundStyle(note.urgent ? colors.forecastUrgent : colors.muted)
            .lineLimit(1)
        }
      }
    }
  }

  private func progressBar(percent: Double) -> some View {
    let clamped = min(max(percent, 0), 100)
    return GeometryReader { geo in
      ZStack(alignment: .leading) {
        Capsule()
          .fill(colors.track)
        if clamped > 0 {
          Capsule()
            .fill(colors.quotaFillColor(percent: clamped))
            .frame(width: max(3, geo.size.width * clamped / 100.0))
        }
      }
    }
    .frame(height: 4.5)
  }
}
