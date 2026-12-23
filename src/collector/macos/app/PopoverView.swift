import AppKit
import SwiftUI

/// 放在浮窗顶栏与底栏背景中的原生拖拽层，在禁用全局背景拖拽的无边框 NSPanel 内
/// 通过 performDrag 显式触发系统窗口拖动，既不拦截前景按钮，也不干扰卡片排序拖拽。
private struct WindowDragSurface: NSViewRepresentable {
  func makeNSView(context: Context) -> NSView {
    DragHandlingView()
  }

  func updateNSView(_ nsView: NSView, context: Context) {}

  private final class DragHandlingView: NSView {
    override var mouseDownCanMoveWindow: Bool { false }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
      window?.performDrag(with: event)
    }
  }
}

/// 排序拖拽期间在列表上下边缘 60Hz 驱动外层 NSScrollView 平滑滚动，并在滚动推进后回调更新卡片位置与换位。
@MainActor
final class DragAutoScroller {
  weak var scrollView: NSScrollView?
  private var timer: Timer?
  private var onScrollTick: (() -> Void)?
  var pointerViewportY: CGFloat = 0
  var viewportHeight: CGFloat = 0

  var currentScrollY: CGFloat {
    guard let sv = scrollView else { return 0 }
    return max(0, sv.documentVisibleRect.origin.y)
  }

  func start(onScrollTick: @escaping () -> Void) {
    stop()
    self.onScrollTick = onScrollTick
    let t = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.tick()
      }
    }
    RunLoop.main.add(t, forMode: .common)
    timer = t
  }

  func stop() {
    timer?.invalidate()
    timer = nil
    onScrollTick = nil
  }

  /// 执行单帧边缘滚动计算；暴露给集成测试验证滚动方向与边界钳位。
  @discardableResult
  func stepScrollOnce() -> Bool {
    guard let sv = scrollView,
          let doc = sv.documentView else {
      return false
    }
    let visibleRect = sv.documentVisibleRect
    let maxY = max(0, doc.bounds.height - visibleRect.height)
    guard maxY > 1 else { return false }

    let vh = viewportHeight > 0 ? viewportHeight : visibleRect.height
    let edgeZone = min(64, vh * 0.24)
    guard edgeZone > 1 else { return false }

    let deltaY: CGFloat
    if pointerViewportY < edgeZone {
      let ratio = min(max((edgeZone - pointerViewportY) / edgeZone, 0), 1.5)
      let step = 3.0 + ratio * 10.0
      deltaY = doc.isFlipped ? -step : step
    } else if pointerViewportY > vh - edgeZone {
      let ratio = min(max((pointerViewportY - (vh - edgeZone)) / edgeZone, 0), 1.5)
      let step = 3.0 + ratio * 10.0
      deltaY = doc.isFlipped ? step : -step
    } else {
      return false
    }

    let nextY = min(max(visibleRect.origin.y + deltaY, 0), maxY)
    guard abs(nextY - visibleRect.origin.y) > 0.25 else { return false }
    sv.contentView.scroll(to: NSPoint(x: visibleRect.origin.x, y: nextY))
    sv.reflectScrolledClipView(sv.contentView)
    return true
  }

  private func tick() {
    if stepScrollOnce() {
      onScrollTick?()
    }
  }
}

private struct ScrollViewFinder: NSViewRepresentable {
  let scroller: DragAutoScroller

  func makeNSView(context: Context) -> NSView {
    let view = PassthroughView()
    DispatchQueue.main.async { [weak view] in
      if let sv = view?.enclosingScrollView {
        scroller.scrollView = sv
      }
    }
    return view
  }

  func updateNSView(_ nsView: NSView, context: Context) {
    DispatchQueue.main.async { [weak nsView] in
      if let sv = nsView?.enclosingScrollView, scroller.scrollView !== sv {
        scroller.scrollView = sv
      }
    }
  }

  private final class PassthroughView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
  }
}

private extension View {
  @ViewBuilder
  func onTapIf(_ enabled: Bool, perform action: @escaping () -> Void) -> some View {
    if enabled {
      self.onTapGesture(perform: action)
    } else {
      self
    }
  }
}

struct PopoverView: View {
  @Bindable var store: AppStore
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  // 排序拖拽状态（保持 VStack 布局静止，邻居卡片用 offset 让位，彻底消除换位跳动与光标错位）
  @State private var draggingAccountId: String? = nil
  @State private var draggingGroupIds: Set<String>? = nil
  @State private var dragMovableIds: [String] = []
  @State private var dragSourceIndex: Int = 0
  @State private var dragTargetIndex: Int = 0
  @State private var dragStartPointerViewportY: CGFloat = 0
  @State private var dragStartScrollY: CGFloat = 0
  @State private var dragVisualOffsetY: CGFloat = 0
  @State private var isSettlingDrag: Bool = false
  @State private var settleWorkItem: DispatchWorkItem? = nil
  @State private var pendingCommitOrder: [String]? = nil
  @State private var cardFrames: [String: CGRect] = [:]
  @State private var autoScroller = DragAutoScroller()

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
    .onChange(of: store.isEditingOrder) { _, editing in
      if !editing {
        flushPendingCommitAndReset()
      }
    }
    .onDisappear {
      flushPendingCommitAndReset()
    }
  }

  private func flushPendingCommitAndReset() {
    settleWorkItem?.cancel()
    settleWorkItem = nil
    autoScroller.stop()
    let pending = pendingCommitOrder
    pendingCommitOrder = nil
    var tx = Transaction()
    tx.disablesAnimations = true
    withTransaction(tx) {
      if let pending {
        store.applyVisibleAccountOrder(pending)
      }
      draggingAccountId = nil
      draggingGroupIds = nil
      dragMovableIds = []
      dragSourceIndex = 0
      dragTargetIndex = 0
      dragStartPointerViewportY = 0
      dragStartScrollY = 0
      dragVisualOffsetY = 0
      isSettlingDrag = false
    }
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
        .allowsHitTesting(false)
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
      .allowsHitTesting(false)

      Text(subMetricsText(today: today))
        .font(.system(size: 11.5).monospacedDigit())
        .foregroundStyle(colors.muted)
        .lineLimit(1)
        .allowsHitTesting(false)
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
      if store.quotaSummaryLoadError != nil { return "本地摘要解析失败，请打开状态与日志排查" }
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
          VStack(spacing: 8) {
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
          .coordinateSpace(name: "accountListContent")
          .background(ScrollViewFinder(scroller: autoScroller))
        }
        .scrollIndicators(.hidden)
        .frame(maxHeight: 468)
        .coordinateSpace(name: "accountScrollViewport")
        .onGeometryChange(for: CGFloat.self) { proxy in
          proxy.size.height
        } action: { height in
          autoScroller.viewportHeight = height
        }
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
    let isDragging = store.isEditingOrder && draggingAccountId == account.id
    let lifted = isDragging && !isSettlingDrag
    let todaySummary = store.quotaSummary?.summary.today
    let todayLabel: String = {
      guard let todaySummary else { return "今日" }
      return store.isTodaySummaryCurrent ? "今日" : MeterleafFormat.shanghaiDayShort(todaySummary.date)
    }()
    let card = AccountCardView(
      account: account,
      isLocal: store.isLocalAccount(account),
      todayLabel: todayLabel,
      expanded: !store.isEditingOrder && store.expandedAccounts.contains(account.id),
      editingOrder: store.isEditingOrder,
      isDragging: lifted,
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
        let shiftY = neighborShiftY(for: account.id)
        let visualOffsetY = isDragging ? dragVisualOffsetY : shiftY
        card
          .onGeometryChange(for: CGRect.self) { proxy in
            proxy.frame(in: .named("accountListContent"))
          } action: { rect in
            if draggingAccountId == nil {
              cardFrames[account.id] = rect
            }
          }
          .scaleEffect(lifted ? 1.015 : 1.0)
          .shadow(
            color: lifted ? Color.black.opacity(scheme == .dark ? 0.42 : 0.16) : .clear,
            radius: lifted ? 14 : 0,
            y: lifted ? 6 : 0
          )
          .gesture(
            DragGesture(minimumDistance: 4, coordinateSpace: .named("accountScrollViewport"))
              .onChanged { value in
                handleCardDragChanged(accountId: account.id, groupIds: groupIds, value: value)
              }
              .onEnded { _ in
                handleCardDragEnded(accountId: account.id)
              }
          )
          .offset(y: visualOffsetY)
          .zIndex(isDragging ? 10 : 0)
      } else {
        card
      }
    }
  }

  /// 拖拽期间静止的邻居卡片根据目标槽位做纯视觉让位，绝不改写 VStack 顺序。
  private func neighborShiftY(for accountId: String) -> CGFloat {
    guard let activeId = draggingAccountId,
          activeId != accountId,
          let activeFrame = cardFrames[activeId],
          let idx = dragMovableIds.firstIndex(of: accountId) else {
      return 0
    }
    let stride = activeFrame.height + 8
    if dragSourceIndex < dragTargetIndex {
      if idx > dragSourceIndex && idx <= dragTargetIndex {
        return -stride
      }
    } else if dragSourceIndex > dragTargetIndex {
      if idx >= dragTargetIndex && idx < dragSourceIndex {
        return stride
      }
    }
    return 0
  }

  /// 计算当被拖卡片落到第 targetIdx 位时，该槽位在内容坐标系中的顶边 Y。
  private func landingSlotTop(for targetIdx: Int, activeId: String) -> CGFloat {
    guard let firstId = dragMovableIds.first,
          let baseTop = cardFrames[firstId]?.minY else {
      return cardFrames[activeId]?.minY ?? 0
    }
    let others = dragMovableIds.filter { $0 != activeId }
    let clamped = min(max(targetIdx, 0), others.count)
    var y = baseTop
    for i in 0..<clamped {
      let h = cardFrames[others[i]]?.height ?? 0
      y += h + 8
    }
    return y
  }

  /// 用 closest-center 策略在所有候选落位中挑选距离被拖卡片中心最近的索引，严格单调、零抖动。
  private func computeTargetIndex(visualMidY: CGFloat, activeId: String, activeHeight: CGFloat) -> Int {
    guard let firstId = dragMovableIds.first,
          let baseTop = cardFrames[firstId]?.minY else {
      return dragSourceIndex
    }
    let others = dragMovableIds.filter { $0 != activeId }
    var bestIdx = 0
    var bestDist = CGFloat.greatestFiniteMagnitude
    var y = baseTop
    for k in 0...others.count {
      let center = y + activeHeight / 2
      let dist = abs(visualMidY - center)
      if dist < bestDist {
        bestDist = dist
        bestIdx = k
      }
      if k < others.count {
        y += (cardFrames[others[k]]?.height ?? 0) + 8
      }
    }
    return bestIdx
  }

  private func handleCardDragChanged(
    accountId: String,
    groupIds: Set<String>?,
    value: DragGesture.Value
  ) {
    if isSettlingDrag {
      flushPendingCommitAndReset()
    }

    autoScroller.pointerViewportY = value.location.y

    if draggingAccountId != accountId {
      let allIds = store.orderedAccounts.map(\.id)
      let movable = groupIds == nil ? allIds : allIds.filter { groupIds!.contains($0) }
      guard let srcIdx = movable.firstIndex(of: accountId) else { return }

      draggingAccountId = accountId
      draggingGroupIds = groupIds
      dragMovableIds = movable
      dragSourceIndex = srcIdx
      dragTargetIndex = srcIdx
      dragStartPointerViewportY = value.startLocation.y
      dragStartScrollY = autoScroller.currentScrollY
      isSettlingDrag = false
      autoScroller.start {
        syncDraggedCardPosition()
      }
    }

    syncDraggedCardPosition()
  }

  private func syncDraggedCardPosition() {
    guard let activeId = draggingAccountId,
          !isSettlingDrag,
          let activeFrame = cardFrames[activeId],
          activeFrame.height > 0 else {
      return
    }

    let mouseDeltaDown = autoScroller.pointerViewportY - dragStartPointerViewportY
    let scrollDeltaDown = autoScroller.currentScrollY - dragStartScrollY
    var nextOffsetY = mouseDeltaDown + scrollDeltaDown

    if let firstId = dragMovableIds.first,
       let lastId = dragMovableIds.last,
       let firstFrame = cardFrames[firstId],
       let lastFrame = cardFrames[lastId] {
      let minOffsetY = (firstFrame.minY - 8) - activeFrame.minY
      let maxOffsetY = (lastFrame.maxY - activeFrame.height + 8) - activeFrame.minY
      if maxOffsetY >= minOffsetY {
        nextOffsetY = min(max(nextOffsetY, minOffsetY), maxOffsetY)
      }
    }

    // 被拖卡片的偏移不做弹簧动画，确保 1:1 严格锁死在鼠标下方。
    dragVisualOffsetY = nextOffsetY

    let visualMidY = activeFrame.midY + nextOffsetY
    let nextTarget = computeTargetIndex(
      visualMidY: visualMidY,
      activeId: activeId,
      activeHeight: activeFrame.height
    )
    if nextTarget != dragTargetIndex {
      if reduceMotion {
        dragTargetIndex = nextTarget
      } else {
        withAnimation(.spring(duration: 0.22, bounce: 0.06)) {
          dragTargetIndex = nextTarget
        }
      }
    }
  }

  private func handleCardDragEnded(accountId: String) {
    guard draggingAccountId == accountId, !isSettlingDrag else { return }
    autoScroller.stop()

    let finalTarget = dragTargetIndex
    let sourceIdx = dragSourceIndex
    let activeFrame = cardFrames[accountId]
    let targetOffsetY: CGFloat = {
      guard let activeFrame else { return 0 }
      return landingSlotTop(for: finalTarget, activeId: accountId) - activeFrame.minY
    }()

    var nextVisibleOrder: [String]? = nil
    if finalTarget != sourceIdx {
      var visible = store.orderedAccounts.map(\.id)
      let allowed: (String) -> Bool = { id in
        draggingGroupIds == nil || draggingGroupIds!.contains(id)
      }
      var slotIndices: [Int] = []
      var slotIds: [String] = []
      for (i, id) in visible.enumerated() where allowed(id) {
        slotIndices.append(i)
        slotIds.append(id)
      }
      if let from = slotIds.firstIndex(of: accountId),
         finalTarget >= 0, finalTarget < slotIds.count {
        let moved = slotIds.remove(at: from)
        slotIds.insert(moved, at: finalTarget)
        for (i, slotIdx) in slotIndices.enumerated() {
          visible[slotIdx] = slotIds[i]
        }
        nextVisibleOrder = visible
      }
    }
    pendingCommitOrder = nextVisibleOrder

    if reduceMotion {
      flushPendingCommitAndReset()
      return
    }

    isSettlingDrag = true
    withAnimation(.spring(duration: 0.16, bounce: 0.0)) {
      dragVisualOffsetY = targetOffsetY
    }
    let work = DispatchWorkItem {
      flushPendingCommitAndReset()
    }
    settleWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.17, execute: work)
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
    let summaryLoadError = (!store.isUninitialized && !store.hasConfigError) ? store.quotaSummaryLoadError : nil
    return VStack(alignment: .leading, spacing: 8) {
      Text(
        store.isUninitialized
          ? "尚未连接到 Meterleaf 服务端"
          : store.hasConfigError
            ? "配置文件存在错误"
            : summaryLoadError != nil
              ? "本地摘要解析失败"
              : "暂无可展示的额度账户"
      )
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(colors.ink)

      Text(
        store.isUninitialized
          ? "请在终端运行 meterleaf-collector init，或打开设置查看连接状态。"
          : store.hasConfigError
            ? (store.collectorStatus?.configError ?? "请打开「规则与任务」查看详细字段报错。")
            : summaryLoadError
              ?? "点击右上角刷新按钮触发一次同步，或等待下一次后台推送取回摘要。"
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
        } else if summaryLoadError != nil {
          Button("立即同步") {
            store.triggerManualSync()
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          Button("查看状态与日志") {
            store.openSettings(tab: .diagnostics)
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
        if summaryLoadError == nil {
          Button("打开设置") {
            store.openSettings(tab: .general)
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
        }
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
      if store.quotaSummaryLoadError != nil {
        return (colors.warn, colors.forecastUrgent, "摘要解析失败 · 点击排查", true)
      }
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
    if store.serviceIssue != nil {
      return (colors.warn, colors.forecastUrgent, "后台任务需要处理 · 点击排查", true)
    }
    if store.isSyncStalled {
      let rel = MeterleafFormat.relativeTimeText(from: store.effectiveSyncStatus?.updatedAt, now: store.clockNow)
      return (colors.warn, colors.forecastUrgent, "后台同步停于 \(rel) · 点击排查", true)
    }
    if store.hasSyncFailure {
      let pendingNote = store.pendingTotal > 0 ? " · 待发送 \(store.pendingTotal) 条" : ""
      return (colors.danger, colors.danger, "最近推送失败\(pendingNote) · 点击排查", true)
    }
    if store.quotaSummaryLoadError != nil {
      return (colors.warn, colors.forecastUrgent, "摘要解析失败 · 点击排查", true)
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
  let todayLabel: String
  let expanded: Bool
  let editingOrder: Bool
  let isDragging: Bool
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
            accountId: account.id,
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
                .lineLimit(1)
            }
            .fixedSize()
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

      // Primary Windows, No-Quota Usage Summary, or Empty Fallback (Aligned with Web)
      if parts.primary.isEmpty && !hasCredits {
        if account.windows.isEmpty, let usage = account.usage {
          AccountUsageBodyView(
            usage: usage,
            todayLabel: todayLabel,
            colors: colors
          )
        } else {
          Text(account.emptyQuotaMessage(now: now))
            .font(.system(size: 11.5))
            .foregroundStyle(colors.muted)
            .padding(.vertical, 2)
        }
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
        .stroke(
          isDragging ? colors.accent : (editingOrder ? colors.accentLine : colors.line),
          lineWidth: isDragging ? 1.4 : (editingOrder ? 0.8 : 0.5)
        )
    )
    .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
    .contentShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
    .onTapIf(expandable) {
      onToggleExpand()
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

// MARK: - No-Quota Account Usage Body (Aligned with Web No-Quota Account Row)

private struct AccountUsageBodyView: View {
  let usage: QuotaSummaryAccountUsage
  let todayLabel: String
  let colors: MeterleafColors

  var body: some View {
    let today = usage.today
    let lifetime = usage.lifetime
    let hasToday = (today?.count ?? 0) > 0
    let hasLifetime = (lifetime?.count ?? 0) > 0

    if hasToday, let today {
      VStack(spacing: 0) {
        usageRow(label: todayLabel, item: today)
        if hasLifetime, let lifetime {
          Divider()
            .overlay(colors.lineSoft)
            .padding(.vertical, 6)
          usageRow(label: "累计", item: lifetime)
        }
      }
    } else if hasLifetime, let lifetime {
      let usdText = MeterleafFormat.formatUsd(lifetime.usd)
      let note = MeterleafFormat.accountUsageIncompleteNote(lifetime)
      VStack(alignment: .leading, spacing: 4) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text("累计用量")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(colors.muted)
          Spacer(minLength: 6)
          if today != nil {
            Text("\(todayLabel)无请求")
              .font(.system(size: 11))
              .foregroundStyle(colors.faint)
          }
        }
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(usdText)
            .font(.system(size: 12, weight: usdText == "—" ? .regular : .semibold).monospacedDigit())
            .foregroundStyle(usdText == "—" ? colors.muted : colors.ink)
          Spacer(minLength: 6)
          Text(MeterleafFormat.accountUsageVolumeText(lifetime))
            .font(.system(size: 11).monospacedDigit())
            .foregroundStyle(colors.muted)
            .lineLimit(1)
            .minimumScaleFactor(0.9)
        }
      }
      .help(note ?? "")
    } else {
      Text("暂无用量数据")
        .font(.system(size: 11.5))
        .foregroundStyle(colors.muted)
        .padding(.vertical, 2)
    }
  }

  private func usageRow(label: String, item: AccountUsageSummary) -> some View {
    let usdText = MeterleafFormat.formatUsd(item.usd)
    let note = MeterleafFormat.accountUsageIncompleteNote(item)
    return HStack(alignment: .firstTextBaseline, spacing: 6) {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Text(label)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(colors.muted)
          .frame(minWidth: 34, alignment: .leading)
        Text(usdText)
          .font(.system(size: 12, weight: usdText == "—" ? .regular : .semibold).monospacedDigit())
          .foregroundStyle(usdText == "—" ? colors.muted : colors.ink)
      }
      Spacer(minLength: 6)
      Text(MeterleafFormat.accountUsageVolumeText(item))
        .font(.system(size: 11).monospacedDigit())
        .foregroundStyle(colors.muted)
        .lineLimit(1)
        .minimumScaleFactor(0.9)
    }
    .help(note ?? "")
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
