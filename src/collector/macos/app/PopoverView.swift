import AppKit
import SwiftUI

/// 放在浮窗顶栏与底栏背景中的原生拖拽层，在无边框 NSPanel 内可靠触发系统窗口拖动，
/// 不拦截前景按钮与卡片点击。
private struct WindowDragSurface: NSViewRepresentable {
  func makeNSView(context: Context) -> NSView {
    DragHandlingView()
  }

  func updateNSView(_ nsView: NSView, context: Context) {}

  private final class DragHandlingView: NSView {
    override var mouseDownCanMoveWindow: Bool { true }

    override func mouseDown(with event: NSEvent) {
      window?.performDrag(with: event)
    }
  }
}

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

  // MARK: - 2-Metric Hero Header (今日金额 + 今日 Tokens)

  private var headerSection: some View {
    let today = store.quotaSummary?.summary.today
    let dayShort = MeterleafFormat.shanghaiDayShort(today?.date)
    let isCurrentDay = today == nil || store.isTodaySummaryCurrent
    let eyebrow: String = {
      if !isCurrentDay {
        return "历史缓存 \(dayShort) · 标准 API 估值"
      }
      return store.reportDelayed
        ? "今天 \(dayShort) · 标准 API 估值 · 刷新延迟"
        : "今天 \(dayShort) · 标准 API 估值"
    }()
    let canReorder = store.orderedAccounts.count > 1

    return VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center, spacing: 6) {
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
        Spacer(minLength: 4)
        HStack(spacing: 5) {
          if canReorder {
            GlassCircleButton(
              symbol: store.isEditingOrder ? "checkmark" : "arrow.up.arrow.down",
              help: store.isEditingOrder ? "完成排序" : "调整账户顺序（跨端同步）",
              spinning: false,
              active: store.isEditingOrder,
              colors: colors
            ) {
              store.isEditingOrder.toggle()
              store.onPopoverLayoutChanged?()
            }
          }

          GlassCircleButton(
            symbol: "arrow.clockwise",
            help: "立即同步本机并更新摘要",
            spinning: store.syncFeedback == .syncing && !reduceMotion,
            active: false,
            colors: colors
          ) {
            store.triggerManualSync()
          }

          GlassCircleButton(
            symbol: "gearshape",
            help: "打开采集器设置窗口",
            spinning: false,
            active: false,
            colors: colors
          ) {
            store.openSettings()
          }
        }
      }

      // 主指标双列：今日费用 + 今日 Tokens
      HStack(alignment: .firstTextBaseline, spacing: 18) {
        VStack(alignment: .leading, spacing: 1) {
          Text(MeterleafFormat.formatUsd(today?.usd))
            .font(.system(size: 26, weight: .semibold).monospacedDigit())
            .foregroundStyle(colors.ink)
            .tracking(-0.6)
            .lineLimit(1)
            .minimumScaleFactor(0.82)
        }

        if today != nil {
          Rectangle()
            .fill(colors.line)
            .frame(width: 0.75, height: 20)
            .offset(y: 2)

          HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text(MeterleafFormat.formatTokens(today?.tokens))
              .font(.system(size: 21, weight: .semibold).monospacedDigit())
              .foregroundStyle(colors.ink)
              .tracking(-0.4)
              .lineLimit(1)
            Text("Tokens")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(colors.muted)
          }
        }
      }

      Text(subMetricsText(today: today))
        .font(.system(size: 11.5).monospacedDigit())
        .foregroundStyle(colors.muted)
        .lineLimit(1)
    }
    .padding(.horizontal, 16)
    .padding(.top, 14)
    .padding(.bottom, 11)
    .background(WindowDragSurface())
  }

  private func subMetricsText(today: QuotaSummaryToday?) -> String {
    guard let today else {
      if store.isUninitialized { return "尚未初始化采集器配置" }
      if store.hasConfigError { return "配置文件校验失败，请打开设置排查" }
      if store.quotaSummary != nil { return "服务端升级后显示今日估值与明细" }
      return "等待首次取回服务端摘要"
    }
    var parts: [String] = []
    parts.append("\(MeterleafFormat.formatInteger(today.requests)) 次请求")
    if let hit = today.cacheRate, hit.isFinite {
      parts.append("缓存命中率 \(MeterleafFormat.formatDecimalOne(hit))%")
    }
    if store.reportDelayed,
       let repDate = MeterleafFormat.parseISO(store.quotaSummary?.summary.reportAsOf ?? store.quotaSummary?.fetchedAt) {
      parts.append("更新于 \(MeterleafFormat.shanghaiTimeHHmm(repDate))")
    }
    return parts.joined(separator: " · ")
  }

  // MARK: - Accounts List (Flat or Platform-Grouped + Server-Synced Reorder)

  private var accountsSection: some View {
    let accounts = store.orderedAccounts
    let now = store.clockNow
    return Group {
      if accounts.isEmpty {
        emptyAccountsCard
          .padding(.horizontal, 12)
          .padding(.vertical, 6)
      } else {
        ScrollView(.vertical, showsIndicators: false) {
          LazyVStack(spacing: 8) {
            if store.isEditingOrder {
              HStack(spacing: 6) {
                Image(systemName: "hand.draw")
                  .font(.system(size: 11))
                  .foregroundStyle(colors.accent)
                Text("拖拽卡片或点上下箭头调整顺序，自动同步到所有端")
                  .font(.system(size: 11))
                  .foregroundStyle(colors.muted)
                Spacer()
              }
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
            }

            if store.effectiveGrouping {
              let groups = store.groupedAccounts
              let movableGroups = groups.filter { !$0.isOther }
              ForEach(groups) { group in
                let groupIds = Set(group.accounts.map(\.id))
                let movableIdx = movableGroups.firstIndex(where: { $0.key == group.key })
                HStack(spacing: 6) {
                  Text(group.label)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(colors.muted)
                  Text("\(group.accounts.count)")
                    .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                    .foregroundStyle(colors.faint)
                  Spacer()
                  if store.isEditingOrder && !group.isOther && movableGroups.count > 1, let idx = movableIdx {
                    HStack(spacing: 4) {
                      reorderMiniButton(symbol: "chevron.up", disabled: idx == 0) {
                        store.movePlatformGroup(groupKey: group.key, direction: -1)
                      }
                      reorderMiniButton(symbol: "chevron.down", disabled: idx == movableGroups.count - 1) {
                        store.movePlatformGroup(groupKey: group.key, direction: 1)
                      }
                    }
                  }
                }
                .padding(.horizontal, 4)
                .padding(.top, 4)

                ForEach(Array(group.accounts.enumerated()), id: \.element.id) { idx, account in
                  accountRowCard(
                    account: account,
                    index: idx,
                    total: group.accounts.count,
                    groupIds: groupIds,
                    now: now
                  )
                }
              }
            } else {
              ForEach(Array(accounts.enumerated()), id: \.element.id) { idx, account in
                accountRowCard(
                  account: account,
                  index: idx,
                  total: accounts.count,
                  groupIds: nil,
                  now: now
                )
              }
            }
          }
          .padding(.horizontal, 12)
          .padding(.top, 2)
          .padding(.bottom, 14)
        }
        .scrollIndicators(.hidden)
        .frame(maxHeight: 468)
        .mask(
          VStack(spacing: 0) {
            Color.black
            if accounts.count > 2 {
              LinearGradient(
                colors: [.black, .black.opacity(0.2)],
                startPoint: .top,
                endPoint: .bottom
              )
              .frame(height: 12)
            }
          }
        )
      }
    }
  }

  private func accountRowCard(
    account: QuotaSummaryAccount,
    index: Int,
    total: Int,
    groupIds: Set<String>?,
    now: Date
  ) -> some View {
    let card = AccountCardView(
      account: account,
      isLocal: store.isLocalAccount(account),
      expanded: !store.isEditingOrder && store.expandedAccounts.contains(account.id),
      editingOrder: store.isEditingOrder,
      canMoveUp: index > 0,
      canMoveDown: index + 1 < total,
      colors: colors,
      now: now,
      onToggleExpand: {
        guard !store.isEditingOrder else { return }
        if reduceMotion {
          store.toggleAccountExpanded(account.id)
        } else {
          withAnimation(.spring(duration: 0.24, bounce: 0.08)) {
            store.toggleAccountExpanded(account.id)
          }
        }
      },
      onMoveUp: {
        store.moveAccountStep(id: account.id, direction: -1, withinGroup: groupIds)
      },
      onMoveDown: {
        store.moveAccountStep(id: account.id, direction: 1, withinGroup: groupIds)
      }
    )

    return Group {
      if store.isEditingOrder {
        card
          .draggable(account.id)
          .dropDestination(for: String.self) { items, _ in
            guard let dragged = items.first, dragged != account.id else { return false }
            store.reorderAccount(activeId: dragged, overId: account.id, withinGroup: groupIds)
            return true
          }
      } else {
        card
      }
    }
  }

  private func reorderMiniButton(symbol: String, disabled: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Image(systemName: symbol)
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(disabled ? colors.faint.opacity(0.4) : colors.muted)
        .frame(width: 20, height: 18)
        .background(colors.soft)
        .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
    }
    .buttonStyle(.plain)
    .disabled(disabled)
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
    .background(WindowDragSurface())
    .background(Color.primary.opacity(0.03))
    .overlay(alignment: .top) {
      Rectangle()
        .fill(colors.glassBorder)
        .frame(height: 0.5)
    }
  }

  private func footerHealthInfo() -> (dotColor: Color, textColor: Color, text: String, bold: Bool) {
    if store.savingAccountDisplay {
      return (colors.accent, colors.muted, "正在同步排序到服务端…", false)
    }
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
    let rel = MeterleafFormat.relativeTimeText(
      from: store.effectiveSyncStatus?.lastSuccessAt ?? store.quotaSummary?.fetchedAt,
      now: store.clockNow
    )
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
  let active: Bool
  let colors: MeterleafColors
  let action: () -> Void

  @State private var angle: Double = 0

  var body: some View {
    Button(action: action) {
      Image(systemName: symbol)
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(active ? colors.accent : colors.muted)
        .rotationEffect(.degrees(spinning ? angle : 0))
        .frame(width: 26, height: 26)
        .background(active ? colors.accentSoft : colors.glassControl)
        .overlay(
          Circle()
            .stroke(active ? colors.accentLine : colors.glassBorder, lineWidth: 0.5)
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
  let editingOrder: Bool
  let canMoveUp: Bool
  let canMoveDown: Bool
  let colors: MeterleafColors
  let now: Date
  let onToggleExpand: () -> Void
  let onMoveUp: () -> Void
  let onMoveDown: () -> Void

  var body: some View {
    let parts = account.visibleWindows(now: now)
    let hasCredits = MeterleafFormat.hasVisibleCredits(account.credits)
    let forecastDetails = collectForecastDetails(windows: parts.primary + parts.collapsed)
    let sampledText = sampledFooterText()
    let expandable = !editingOrder && (!parts.collapsed.isEmpty || !forecastDetails.isEmpty || !sampledText.isEmpty)

    VStack(alignment: .leading, spacing: 9) {
      // Account Header
      HStack(spacing: 8) {
        HStack(spacing: 7) {
          if editingOrder {
            Image(systemName: "line.3.horizontal")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(colors.faint)
          }

          AccountAvatarMark(
            platform: account.platform,
            initial: account.initialLetter,
            iconSize: 13.5
          )
            .foregroundStyle(avatarForeground)
            .frame(width: 24, height: 24)
            .background(avatarBackground)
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
              .help("共享账户 · 含未采集的外部消费，不推算整周期美元金额")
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
          if let badge = account.planBadge {
            PlanChip(label: badge.label, tier: badge.tier, colors: colors)
          }
          if editingOrder {
            HStack(spacing: 3) {
              Button(action: onMoveUp) {
                Image(systemName: "chevron.up")
                  .font(.system(size: 10, weight: .semibold))
                  .foregroundStyle(canMoveUp ? colors.ink : colors.faint.opacity(0.35))
                  .frame(width: 20, height: 20)
                  .background(colors.soft)
                  .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
              }
              .buttonStyle(.plain)
              .disabled(!canMoveUp)

              Button(action: onMoveDown) {
                Image(systemName: "chevron.down")
                  .font(.system(size: 10, weight: .semibold))
                  .foregroundStyle(canMoveDown ? colors.ink : colors.faint.opacity(0.35))
                  .frame(width: 20, height: 20)
                  .background(colors.soft)
                  .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
              }
              .buttonStyle(.plain)
              .disabled(!canMoveDown)
            }
          } else if expandable {
            Image(systemName: "chevron.down")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(colors.faint)
              .rotationEffect(.degrees(expanded ? 180 : 0))
          }
        }
      }

      // Primary Windows or Empty Fallback (1:1 Aligned with Web)
      if parts.primary.isEmpty && !hasCredits {
        Text(account.emptyQuotaMessage(now: now))
          .font(.system(size: 11.5))
          .foregroundStyle(colors.muted)
          .padding(.vertical, 2)
      } else {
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
              HStack(spacing: 4) {
                Text("Credits")
                  .font(.system(size: 12, weight: .semibold))
                  .foregroundStyle(colors.ink)
                Text("· \(credits.unlimited ? "无上限" : "剩余余额")")
                  .font(.system(size: 11.5))
                  .foregroundStyle(colors.muted)
              }
              Spacer()
              Text(MeterleafFormat.formatCredits(credits))
                .font(.system(size: 12.5, weight: .semibold).monospacedDigit())
                .foregroundStyle(colors.ink)
            }
            .help(MeterleafFormat.creditsTooltip(credits))
          }
        }
      }

      // Expanded Details (Collapsed Windows + Forecast Basis + Last Sampled)
      if expanded && expandable {
        VStack(alignment: .leading, spacing: 8) {
          Rectangle()
            .stroke(style: StrokeStyle(lineWidth: 0.5, dash: [3, 3]))
            .foregroundStyle(colors.line)
            .frame(height: 0.5)

          ForEach(Array(parts.collapsed.enumerated()), id: \.element.id) { index, item in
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

          ForEach(forecastDetails, id: \.label) { detail in
            VStack(alignment: .leading, spacing: 2) {
              Text("\(detail.label) \(detail.headline)")
                .font(.system(size: 11, weight: detail.urgent ? .medium : .regular).monospacedDigit())
                .foregroundStyle(detail.urgent ? colors.forecastUrgent : colors.muted)
              if !detail.rates.isEmpty {
                Text(detail.rates.joined(separator: " · "))
                  .font(.system(size: 10.5).monospacedDigit())
                  .foregroundStyle(colors.faint)
              }
            }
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
        .stroke(editingOrder ? colors.accentLine : colors.line, lineWidth: editingOrder ? 0.8 : 0.5)
    )
    .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
    .contentShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
    .onTapGesture {
      if expandable {
        onToggleExpand()
      }
    }
  }

  private var avatarForeground: Color {
    switch account.kind {
    case "subscription": return colors.accent
    case "api": return colors.ink
    default: return colors.muted
    }
  }

  private var avatarBackground: Color {
    account.kind == "subscription" ? colors.accentSoft : colors.soft
  }

  private func collectForecastDetails(
    windows: [DisplayWindowItem]
  ) -> [(label: String, headline: String, rates: [String], urgent: Bool)] {
    var out: [(String, String, [String], Bool)] = []
    for item in windows where !item.waiting && !item.unopened {
      if let line = MeterleafFormat.forecastLine(window: item.window, isShort: item.isShort, now: now),
         (!line.rates.isEmpty || line.detailHeadline != line.text) {
        out.append((item.label, line.detailHeadline, line.rates, line.urgent))
      }
    }
    return out
  }

  private func sampledFooterText() -> String {
    guard let latest = account.latestSampledAt else { return "" }
    return "额度更新于 \(MeterleafFormat.shanghaiMonthDayTime(latest))"
  }
}

// MARK: - Quota Window Row (1:1 Aligned with src/web/components/QuotaWindow.tsx)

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
        if let ended = MeterleafFormat.waitingResetLabel(window: item.window, now: now) {
          Text(ended)
            .font(.system(size: 11).monospacedDigit())
            .foregroundStyle(colors.muted)
        }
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
    let pct = MeterleafFormat.effectivePercent(window: item.window, now: now)
    let usable = pct != nil
    let local = item.independent ? MeterleafFormat.periodKnown(window: item.window, now: now) : usable
    let exhausted = (pct ?? 0) >= 100
    let statusText = MeterleafFormat.percentStatusLabel(window: item.window, platform: platform, now: now)
    let usdText = local ? MeterleafFormat.formatUsd(item.window.periodUsd) : "N/A"
    let isLongWindow = item.key == "sevenDay"
      || item.key == "sevenDayThirdParty"
      || item.key == "sevenDayFable"
      || item.key == "monthly"
    let estUsd: String? = (
      isLongWindow &&
      !shared &&
      usable &&
      !exhausted &&
      item.window.estimate?.reason == "eligible"
    ) ? item.window.estimate?.usd.map { MeterleafFormat.formatUsd($0) } : nil
    let forecast = MeterleafFormat.forecastLine(
      window: item.window,
      isShort: item.isShort,
      now: now
    )
    let cacheRate: Double? = (local && item.window.periodCacheRate?.isFinite == true)
      ? item.window.periodCacheRate
      : nil
    let volumeText = MeterleafFormat.windowVolumeText(window: item.window, local: local)

    return VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline) {
        HStack(spacing: 5) {
          Text(item.label)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(colors.ink)
          Text(statusText)
            .font(.system(size: 12, weight: exhausted ? .semibold : .medium).monospacedDigit())
            .foregroundStyle(exhausted ? colors.quotaAlert : colors.muted)
          if let cacheRate {
            Text("· 命中 \(MeterleafFormat.formatDecimalOne(cacheRate))%")
              .font(.system(size: 11).monospacedDigit())
              .foregroundStyle(colors.faint)
              .help("本周期缓存命中率，即缓存读取占输入的比例")
          }
        }
        Spacer(minLength: 4)
        Text(MeterleafFormat.resetLabel(window: item.window, now: now))
          .font(.system(size: 11).monospacedDigit())
          .foregroundStyle(colors.muted)
      }

      progressBar(percent: pct ?? 0)

      if let forecast {
        Text(forecast.text)
          .font(.system(size: 11, weight: forecast.urgent ? .medium : .regular).monospacedDigit())
          .foregroundStyle(forecast.urgent ? colors.forecastUrgent : colors.muted)
          .help(forecast.tooltip)
      }

      HStack(alignment: .firstTextBaseline, spacing: 6) {
        HStack(spacing: 0) {
          Text(usdText)
            .font(.system(size: 11, weight: (usdText == "—" || usdText == "N/A") ? .regular : .medium).monospacedDigit())
            .foregroundStyle((usdText == "—" || usdText == "N/A") ? colors.muted : colors.ink)
          if let estUsd, estUsd != "—" {
            Text(" · \(estUsd)")
              .font(.system(size: 11).monospacedDigit())
              .foregroundStyle(colors.muted)
              .help("\(item.label) 预估 · \(MeterleafFormat.estimateDescription(window: item.window, shared: shared))")
          }
        }
        Spacer(minLength: 6)
        Text(volumeText)
          .font(.system(size: 11).monospacedDigit())
          .foregroundStyle(colors.muted)
          .lineLimit(1)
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
