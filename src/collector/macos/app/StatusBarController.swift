import AppKit
import SwiftUI

private final class FloatingPopoverPanel: NSPanel {
  var onEscape: (() -> Void)?

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }

  override func cancelOperation(_ sender: Any?) {
    onEscape?()
  }

  override func keyDown(with event: NSEvent) {
    if event.keyCode == 53 { // Escape
      onEscape?()
      return
    }
    super.keyDown(with: event)
  }
}

@MainActor
final class StatusBarController: NSObject {
  private let store: AppStore
  private let statusItem: NSStatusItem
  private var panel: FloatingPopoverPanel?
  private var hostingView: NSHostingView<PopoverView>?
  private var globalMonitor: Any?
  private var localMonitor: Any?

  var activePopoverWindow: NSWindow? { panel }

  init(store: AppStore) {
    self.store = store
    self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    super.init()

    if let button = statusItem.button {
      button.target = self
      button.action = #selector(handleStatusItemClick(_:))
      button.sendAction(on: [.leftMouseUp, .rightMouseUp])
      button.imagePosition = .imageLeading
    }

    store.onStatusBarNeedsUpdate = { [weak self] in
      self?.updateStatusItemAppearance()
    }
    store.onPopoverLayoutChanged = { [weak self] in
      self?.resizePopoverKeepingTop()
    }
    updateStatusItemAppearance()
  }

  func updateStatusItemAppearance() {
    guard let button = statusItem.button else { return }
    let isDev = store.isDevBundle
    let mode = store.menubarMode

    // 菜单栏常驻保持克制单色模板风格，不亮红点或染告警色，避免持续制造视觉焦虑。
    button.attributedTitle = NSAttributedString(string: "")
    button.title = ""

    switch mode {
    case .icon:
      button.image = renderMenubarImage(bars: nil, devBadge: isDev)
      button.imagePosition = .imageOnly

    case .percent:
      button.image = renderMenubarImage(bars: nil, devBadge: isDev)
      button.imagePosition = .imageLeading
      let text: String
      if let best = store.highestMenubarWindow {
        text = " \(MeterleafFormat.menubarPercentText(percent: best.percent, estimated: best.estimated, platform: best.platform))"
      } else {
        text = " —"
      }
      button.attributedTitle = styledMenubarTitle(text)

    case .usd:
      button.image = renderMenubarImage(bars: nil, devBadge: isDev)
      button.imagePosition = .imageLeading
      button.attributedTitle = styledMenubarTitle(" \(store.todayUsdCompact)")

    case .bars:
      let dual = store.menubarDualBarPercents
      button.image = renderMenubarImage(bars: (dual.short, dual.long), devBadge: isDev)
      button.imagePosition = .imageOnly
    }
  }

  private func styledMenubarTitle(_ text: String) -> NSAttributedString {
    let attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium),
    ]
    return NSAttributedString(string: text, attributes: attrs)
  }

  private func renderMenubarImage(
    bars: (Double?, Double?)?,
    devBadge: Bool
  ) -> NSImage {
    // 叶片矢量裁紧边界并撑满 17.5pt 视觉高度，与 Wi-Fi / Dropbox / Paseo 保持同一光学尺寸。
    let leafWidth: CGFloat = 18
    let barsGap: CGFloat = bars != nil ? 4 : 0
    let barsWidth: CGFloat = bars != nil ? 20 : 0
    let devGap: CGFloat = devBadge ? 4 : 0
    let devWidth: CGFloat = devBadge ? 26 : 0
    let totalWidth = leafWidth + barsGap + barsWidth + devGap + devWidth
    let height: CGFloat = 18

    let image = NSImage(size: NSSize(width: totalWidth, height: height), flipped: true) { _ in
      let strokeColor: NSColor = devBadge ? NSColor.labelColor : NSColor.black
      self.drawLeaf(in: NSRect(x: 0.5, y: 0.5, width: 17, height: 17), color: strokeColor)

      if let bars {
        let x = leafWidth + barsGap
        self.drawMiniBar(rect: NSRect(x: x, y: 5.5, width: barsWidth, height: 2.5), percent: bars.0, baseColor: strokeColor)
        self.drawMiniBar(rect: NSRect(x: x, y: 10.5, width: barsWidth, height: 2.5), percent: bars.1, baseColor: strokeColor)
      }

      if devBadge {
        let x = leafWidth + barsGap + barsWidth + devGap
        let badgeRect = NSRect(x: x, y: 2.5, width: devWidth, height: 13)
        NSColor.labelColor.withAlphaComponent(0.10).setFill()
        let bg = NSBezierPath(roundedRect: badgeRect, xRadius: 3.5, yRadius: 3.5)
        bg.fill()
        NSColor.labelColor.withAlphaComponent(0.32).setStroke()
        bg.lineWidth = 0.6
        bg.stroke()

        let attrs: [NSAttributedString.Key: Any] = [
          .font: NSFont.systemFont(ofSize: 8.5, weight: .semibold),
          .foregroundColor: NSColor.labelColor.withAlphaComponent(0.75),
        ]
        let label = NSAttributedString(string: "DEV", attributes: attrs)
        let size = label.size()
        label.draw(at: NSPoint(x: badgeRect.midX - size.width / 2, y: badgeRect.midY - size.height / 2 - 0.5))
      }

      return true
    }
    image.isTemplate = !devBadge
    return image
  }

  /// 将 public/favicon.svg 的叶片实际包围盒（12..52）等比映射到目标区域，消除四周冗余留白。
  private func drawLeaf(in rect: NSRect, color: NSColor) {
    let pad: CGFloat = 1.1
    let inner = rect.insetBy(dx: pad, dy: pad)
    let minCoord: CGFloat = 12.0
    let span: CGFloat = 40.0
    func pt(_ x: CGFloat, _ y: CGFloat) -> NSPoint {
      NSPoint(
        x: inner.minX + ((x - minCoord) / span) * inner.width,
        y: inner.minY + ((y - minCoord) / span) * inner.height
      )
    }

    let contour = NSBezierPath()
    contour.move(to: pt(18, 41))
    contour.curve(to: pt(28, 21), controlPoint1: pt(11, 32), controlPoint2: pt(18, 22))
    contour.curve(to: pt(51, 13), controlPoint1: pt(38, 20), controlPoint2: pt(44, 19))
    contour.curve(to: pt(39, 44), controlPoint1: pt(48, 24), controlPoint2: pt(49, 36))
    contour.curve(to: pt(20, 45), controlPoint1: pt(32, 49), controlPoint2: pt(24, 48))

    let vein = NSBezierPath()
    vein.move(to: pt(13, 52))
    vein.curve(to: pt(51, 13), controlPoint1: pt(22, 37), controlPoint2: pt(38, 31))

    color.setStroke()
    for path in [contour, vein] {
      path.lineWidth = 1.65
      path.lineCapStyle = .round
      path.lineJoinStyle = .round
      path.stroke()
    }
  }

  private func drawMiniBar(rect: NSRect, percent: Double?, baseColor: NSColor) {
    baseColor.withAlphaComponent(0.22).setFill()
    NSBezierPath(roundedRect: rect, xRadius: 1.25, yRadius: 1.25).fill()

    guard let percent, percent > 0 else { return }
    let clamped = min(max(percent, 0), 100)
    baseColor.setFill()
    let fillWidth = max(2.5, rect.width * CGFloat(clamped / 100.0))
    let fillRect = NSRect(x: rect.minX, y: rect.minY, width: fillWidth, height: rect.height)
    NSBezierPath(roundedRect: fillRect, xRadius: 1.25, yRadius: 1.25).fill()
  }

  // MARK: - Click & Context Menu

  @objc private func handleStatusItemClick(_ sender: Any?) {
    guard let event = NSApp.currentEvent else {
      togglePopover()
      return
    }
    if event.type == .rightMouseUp || event.modifierFlags.contains(.control) {
      closePopover()
      showContextMenu()
    } else {
      togglePopover()
    }
  }

  private func showContextMenu() {
    let menu = NSMenu()
    let syncItem = NSMenuItem(title: "立即同步", action: #selector(menuTriggerSync), keyEquivalent: "r")
    syncItem.target = self
    menu.addItem(syncItem)

    let settingsItem = NSMenuItem(title: "采集器设置…", action: #selector(menuOpenSettings), keyEquivalent: ",")
    settingsItem.target = self
    menu.addItem(settingsItem)

    let webItem = NSMenuItem(title: "打开网页账本", action: #selector(menuOpenWeb), keyEquivalent: "")
    webItem.target = self
    webItem.isEnabled = store.webLedgerURL != nil
    menu.addItem(webItem)

    menu.addItem(.separator())

    let quitItem = NSMenuItem(title: "退出 Meterleaf", action: #selector(menuQuit), keyEquivalent: "q")
    quitItem.target = self
    menu.addItem(quitItem)

    statusItem.menu = menu
    statusItem.button?.performClick(nil)
    statusItem.menu = nil
  }

  @objc private func menuTriggerSync() { store.triggerManualSync() }
  @objc private func menuOpenSettings() { store.openSettings() }
  @objc private func menuOpenWeb() { store.openWebLedger() }
  @objc private func menuQuit() { NSApp.terminate(nil) }

  // MARK: - Draggable Floating Liquid Glass Popover (Click Outside or Esc Dismisses)

  func togglePopover() {
    if panel?.isVisible == true {
      closePopover()
    } else {
      showPopover()
    }
  }

  func showPopover(anchorTopRightFallback: Bool = false) {
    store.loadLocalFiles()
    Task { await store.refreshCollectorStatus() }

    if panel == nil {
      let hosting = NSHostingView(rootView: PopoverView(store: store))
      hosting.translatesAutoresizingMaskIntoConstraints = true
      let p = FloatingPopoverPanel(
        contentRect: NSRect(x: 0, y: 0, width: 372, height: 520),
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
      )
      p.isOpaque = false
      p.backgroundColor = .clear
      p.hasShadow = true
      // 浮窗仅由顶栏与底栏的 WindowDragSurface 主动触发 performDrag，
      // 禁用全局背景拖拽，避免拦截账户卡片的拖拽排序手势。
      p.isMovable = true
      p.isMovableByWindowBackground = false
      p.level = .statusBar
      p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
      p.contentView = hosting
      p.onEscape = { [weak self] in
        self?.closePopover()
      }
      self.hostingView = hosting
      self.panel = p
    }

    guard let panel, let hostingView else { return }
    hostingView.layoutSubtreeIfNeeded()
    let fitting = hostingView.fittingSize
    let maxAllowedHeight: CGFloat = 640
    let targetHeight = min(max(fitting.height, 200), maxAllowedHeight)
    let size = NSSize(width: 372, height: targetHeight)

    let origin = computePopoverOrigin(size: size, fallbackTopRight: anchorTopRightFallback)
    panel.setFrame(NSRect(origin: origin, size: size), display: true)
    panel.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: false)
    installDismissMonitors()
  }

  /// 展开/收起卡片或切换分组时保持顶边不动，平滑向下调整浮窗高度。
  func resizePopoverKeepingTop() {
    guard let panel, panel.isVisible, hostingView != nil else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, let panel = self.panel, panel.isVisible, let hostingView = self.hostingView else { return }
      hostingView.layoutSubtreeIfNeeded()
      let maxAllowedHeight: CGFloat = 640
      let targetHeight = min(max(hostingView.fittingSize.height, 200), maxAllowedHeight)
      let current = panel.frame
      guard abs(targetHeight - current.height) > 1.5 else { return }
      let screen = panel.screen ?? NSScreen.main
      let minY = (screen?.visibleFrame.minY ?? 0) + 8
      let topY = current.maxY
      let newY = max(minY, topY - targetHeight)
      panel.setFrame(NSRect(x: current.minX, y: newY, width: 372, height: targetHeight), display: true, animate: false)
    }
  }

  func closePopover() {
    store.isEditingOrder = false
    panel?.orderOut(nil)
    removeDismissMonitors()
  }

  private func computePopoverOrigin(size: NSSize, fallbackTopRight: Bool) -> NSPoint {
    let screen = statusItem.button?.window?.screen ?? NSScreen.main
    let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

    if !fallbackTopRight,
       let button = statusItem.button,
       let buttonWindow = button.window {
      let rectInWindow = button.convert(button.bounds, to: nil)
      let screenRect = buttonWindow.convertToScreen(rectInWindow)
      let idealX = screenRect.midX - size.width / 2
      let clampedX = min(max(idealX, visible.minX + 8), visible.maxX - size.width - 8)
      let y = screenRect.minY - size.height - 6
      return NSPoint(x: clampedX, y: max(visible.minY + 8, y))
    }

    return NSPoint(
      x: visible.maxX - size.width - 16,
      y: visible.maxY - size.height - 8
    )
  }

  private func installDismissMonitors() {
    removeDismissMonitors()
    globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.closePopover()
      }
    }
    localMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
      guard let self, let panel = self.panel, panel.isVisible else { return event }
      let clickedWindow = event.window
      if clickedWindow === panel || clickedWindow === self.statusItem.button?.window {
        return event
      }
      self.closePopover()
      return event
    }
  }

  private func removeDismissMonitors() {
    if let globalMonitor {
      NSEvent.removeMonitor(globalMonitor)
      self.globalMonitor = nil
    }
    if let localMonitor {
      NSEvent.removeMonitor(localMonitor)
      self.localMonitor = nil
    }
  }
}
