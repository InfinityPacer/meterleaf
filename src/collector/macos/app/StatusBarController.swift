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
    updateStatusItemAppearance()
  }

  func updateStatusItemAppearance() {
    guard let button = statusItem.button else { return }
    let hasAlert = store.hasMenubarAlert
    let hasWarn = store.hasMenubarWarn
    let isDev = store.isDevBundle
    let mode = store.menubarMode

    // 先重置标题与图像，按当前读数形态绘制高分屏模板矢量
    button.attributedTitle = NSAttributedString(string: "")
    button.title = ""

    switch mode {
    case .icon:
      button.image = renderMenubarImage(
        drawDot: hasAlert ? .alert : (hasWarn ? .warn : .none),
        bars: nil,
        devBadge: isDev
      )
      button.imagePosition = .imageOnly

    case .percent:
      button.image = renderMenubarImage(
        drawDot: hasAlert ? .alert : (hasWarn ? .warn : .none),
        bars: nil,
        devBadge: isDev
      )
      button.imagePosition = .imageLeading
      let text: String
      let tintColor: NSColor?
      if let pct = store.highestMenubarPercent {
        text = " \(Int(pct.rounded()))%"
        if pct >= 95 {
          tintColor = NSColor(srgbRed: 0.937, green: 0.267, blue: 0.267, alpha: 1)
        } else if pct >= 85 {
          tintColor = NSColor(srgbRed: 0.961, green: 0.620, blue: 0.043, alpha: 1)
        } else {
          tintColor = nil
        }
      } else {
        text = " —"
        tintColor = nil
      }
      button.attributedTitle = styledMenubarTitle(text, color: tintColor)

    case .usd:
      button.image = renderMenubarImage(
        drawDot: hasAlert ? .alert : (hasWarn ? .warn : .none),
        bars: nil,
        devBadge: isDev
      )
      button.imagePosition = .imageLeading
      button.attributedTitle = styledMenubarTitle(" \(store.todayUsdCompact)", color: nil)

    case .bars:
      let dual = store.menubarDualBarPercents
      button.image = renderMenubarImage(
        drawDot: hasAlert ? .alert : .none,
        bars: (dual.short, dual.long),
        devBadge: isDev
      )
      button.imagePosition = .imageOnly
    }
  }

  private func styledMenubarTitle(_ text: String, color: NSColor?) -> NSAttributedString {
    var attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium),
    ]
    if let color {
      attrs[.foregroundColor] = color
    }
    return NSAttributedString(string: text, attributes: attrs)
  }

  private enum DotState {
    case none, warn, alert
  }

  private func renderMenubarImage(
    drawDot: DotState,
    bars: (Double?, Double?)?,
    devBadge: Bool
  ) -> NSImage {
    let leafWidth: CGFloat = 16
    let barsGap: CGFloat = bars != nil ? 4 : 0
    let barsWidth: CGFloat = bars != nil ? 20 : 0
    let devGap: CGFloat = devBadge ? 4 : 0
    let devWidth: CGFloat = devBadge ? 26 : 0
    let totalWidth = leafWidth + barsGap + barsWidth + devGap + devWidth
    let height: CGFloat = 18

    let hasColoredElement = drawDot != .none || devBadge || (bars != nil && ((bars?.0 ?? 0) >= 85 || (bars?.1 ?? 0) >= 85))

    let image = NSImage(size: NSSize(width: totalWidth, height: height), flipped: true) { _ in
      let strokeColor: NSColor = hasColoredElement ? NSColor.labelColor : NSColor.black
      self.drawLeaf(in: NSRect(x: 0, y: 1, width: 16, height: 16), color: strokeColor)

      if drawDot != .none {
        let dotColor = drawDot == .alert
          ? NSColor(srgbRed: 0.937, green: 0.267, blue: 0.267, alpha: 1)
          : NSColor(srgbRed: 0.961, green: 0.620, blue: 0.043, alpha: 1)
        dotColor.setFill()
        NSBezierPath(ovalIn: NSRect(x: 11.5, y: 11.5, width: 4.8, height: 4.8)).fill()
      }

      if let bars {
        let x = leafWidth + barsGap
        self.drawMiniBar(rect: NSRect(x: x, y: 5.5, width: barsWidth, height: 2.5), percent: bars.0, baseColor: strokeColor)
        self.drawMiniBar(rect: NSRect(x: x, y: 10.5, width: barsWidth, height: 2.5), percent: bars.1, baseColor: strokeColor)
      }

      if devBadge {
        let x = leafWidth + barsGap + barsWidth + devGap
        let badgeRect = NSRect(x: x, y: 2.5, width: devWidth, height: 13)
        NSColor(srgbRed: 0.961, green: 0.620, blue: 0.043, alpha: 0.18).setFill()
        let bg = NSBezierPath(roundedRect: badgeRect, xRadius: 3.5, yRadius: 3.5)
        bg.fill()
        NSColor(srgbRed: 0.961, green: 0.620, blue: 0.043, alpha: 0.55).setStroke()
        bg.lineWidth = 0.6
        bg.stroke()

        let attrs: [NSAttributedString.Key: Any] = [
          .font: NSFont.systemFont(ofSize: 8.5, weight: .bold),
          .foregroundColor: NSColor(srgbRed: 0.85, green: 0.47, blue: 0.02, alpha: 1),
        ]
        let label = NSAttributedString(string: "DEV", attributes: attrs)
        let size = label.size()
        label.draw(at: NSPoint(x: badgeRect.midX - size.width / 2, y: badgeRect.midY - size.height / 2 - 0.5))
      }

      return true
    }
    image.isTemplate = !hasColoredElement
    return image
  }

  private func drawLeaf(in rect: NSRect, color: NSColor) {
    let sx = rect.width / 64.0
    let sy = rect.height / 64.0
    func pt(_ x: CGFloat, _ y: CGFloat) -> NSPoint {
      NSPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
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
      path.lineWidth = 5.0 * sx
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
    let fillColor: NSColor
    if clamped >= 95 {
      fillColor = NSColor(srgbRed: 0.937, green: 0.267, blue: 0.267, alpha: 1)
    } else if clamped >= 85 {
      fillColor = NSColor(srgbRed: 0.961, green: 0.620, blue: 0.043, alpha: 1)
    } else {
      fillColor = baseColor
    }
    fillColor.setFill()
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

  // MARK: - Floating Liquid Glass Popover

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
    let maxAllowedHeight: CGFloat = 620
    let targetHeight = min(max(fitting.height, 200), maxAllowedHeight)
    let size = NSSize(width: 372, height: targetHeight)

    let origin = computePopoverOrigin(size: size, fallbackTopRight: anchorTopRightFallback)
    panel.setFrame(NSRect(origin: origin, size: size), display: true)
    panel.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: false)
    installDismissMonitors()
  }

  func closePopover() {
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
