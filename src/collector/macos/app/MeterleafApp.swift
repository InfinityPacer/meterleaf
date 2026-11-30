import AppKit
import SwiftUI

private struct LaunchOptions {
  var previewDir: URL?
  var openPopover = false
  var openSettingsTab: SettingsTab?
  var forcedAppearance: NSAppearance.Name?
  var forcedPalette: AccentPalette?
  var forcedMenubarMode: MenuBarDisplayMode?
  var dumpWindowInfoPath: String?
  var snapshotOutPath: String?

  static func parse(_ args: [String]) -> LaunchOptions {
    var opts = LaunchOptions()
    var i = 1
    while i < args.count {
      switch args[i] {
      case "--preview-dir":
        if i + 1 < args.count {
          opts.previewDir = URL(fileURLWithPath: args[i + 1], isDirectory: true)
          i += 1
        }
      case "--open-popover":
        opts.openPopover = true
      case "--open-settings":
        if i + 1 < args.count {
          opts.openSettingsTab = SettingsTab(rawValue: args[i + 1]) ?? .general
          i += 1
        } else {
          opts.openSettingsTab = .general
        }
      case "--appearance":
        if i + 1 < args.count {
          let val = args[i + 1].lowercased()
          opts.forcedAppearance = val == "dark" ? .darkAqua : .aqua
          i += 1
        }
      case "--palette":
        if i + 1 < args.count {
          opts.forcedPalette = AccentPalette(rawValue: args[i + 1].lowercased())
          i += 1
        }
      case "--menubar-mode":
        if i + 1 < args.count {
          opts.forcedMenubarMode = MenuBarDisplayMode(rawValue: args[i + 1].lowercased())
          i += 1
        }
      case "--dump-windows":
        if i + 1 < args.count {
          opts.dumpWindowInfoPath = args[i + 1]
          i += 1
        }
      case "--snapshot-out":
        if i + 1 < args.count {
          opts.snapshotOutPath = args[i + 1]
          i += 1
        }
      default:
        break
      }
      i += 1
    }
    return opts
  }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
  private var store: AppStore!
  private var statusBar: StatusBarController!
  private var settingsWindow: NSWindow?
  private let launchOptions = LaunchOptions.parse(CommandLine.arguments)

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    setupMainMenu()

    let bridge = CollectorBridge(previewDir: launchOptions.previewDir)
    store = AppStore(bridge: bridge)

    // 仅开发包支持预览外观/形态参数，用于自动化截图验收，不影响正式包用户偏好。
    if bridge.isDevBundle {
      if let appearanceName = launchOptions.forcedAppearance {
        store.appearanceOverrideLocked = true
        NSApp.appearance = NSAppearance(named: appearanceName)
      }
      if let pal = launchOptions.forcedPalette {
        store.palette = pal
      }
      if let mode = launchOptions.forcedMenubarMode {
        store.menubarMode = mode
      }
    }

    store.onOpenSettingsRequested = { [weak self] tab in
      self?.statusBar?.closePopover()
      self?.showSettingsWindow(tab: tab)
    }

    statusBar = StatusBarController(store: store)
    store.startMonitoring()

    if bridge.isDevBundle {
      if let tab = launchOptions.openSettingsTab {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) { [weak self] in
          self?.showSettingsWindow(tab: tab)
          self?.dumpWindowIdsIfNeeded()
          self?.captureSnapshotIfNeeded()
        }
      } else if launchOptions.openPopover {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) { [weak self] in
          self?.statusBar.showPopover(anchorTopRightFallback: false)
          self?.dumpWindowIdsIfNeeded()
          self?.captureSnapshotIfNeeded()
        }
      }
    }
  }

  func applicationWillTerminate(_ notification: Notification) {
    store?.stopMonitoring()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    false
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag {
      statusBar?.showPopover()
    }
    return true
  }

  func windowWillClose(_ notification: Notification) {
    if let closed = notification.object as? NSWindow, closed === settingsWindow {
      // 关闭设置窗口后立即切回无程序坞的纯菜单栏模式。
      NSApp.setActivationPolicy(.accessory)
    }
  }

  private func showSettingsWindow(tab: SettingsTab) {
    store.selectedTab = tab
    if settingsWindow == nil {
      let contentView = SettingsWindowView(store: store)
      let hosting = NSHostingController(rootView: contentView)
      let window = NSWindow(contentViewController: hosting)
      window.title = "Meterleaf 设置"
      window.styleMask = [.titled, .closable, .miniaturizable, .fullSizeContentView]
      window.titlebarAppearsTransparent = true
      window.titleVisibility = .hidden
      window.isMovableByWindowBackground = true
      window.isReleasedWhenClosed = false
      window.hidesOnDeactivate = false
      window.setContentSize(NSSize(width: 820, height: 564))
      window.center()
      window.delegate = self
      self.settingsWindow = window
    }
    guard let window = settingsWindow else { return }
    // 打开设置窗口期间切为常规激活策略，跳转系统设置后关闭能自动回到设置窗口，不会被压到其他窗口后面。
    if launchOptions.snapshotOutPath == nil {
      NSApp.setActivationPolicy(.regular)
    }
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(nil)
    NSApp.activate(ignoringOtherApps: true)
    DispatchQueue.main.async {
      window.makeFirstResponder(nil)
    }
  }

  /// LSUIElement 应用默认不带系统主菜单，显式提供编辑菜单确保设置输入框 ⌘C/⌘V/⌘A/⌘Z 正常。
  private func setupMainMenu() {
    let mainMenu = NSMenu()

    let appMenuItem = NSMenuItem()
    let appMenu = NSMenu(title: "Meterleaf")
    appMenu.addItem(
      withTitle: "关于 Meterleaf",
      action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
      keyEquivalent: ""
    )
    appMenu.addItem(.separator())
    let settingsItem = NSMenuItem(title: "设置…", action: #selector(openSettingsShortcut), keyEquivalent: ",")
    settingsItem.target = self
    appMenu.addItem(settingsItem)
    appMenu.addItem(.separator())
    appMenu.addItem(
      withTitle: "退出 Meterleaf",
      action: #selector(NSApplication.terminate(_:)),
      keyEquivalent: "q"
    )
    appMenuItem.submenu = appMenu
    mainMenu.addItem(appMenuItem)

    let editMenuItem = NSMenuItem()
    let editMenu = NSMenu(title: "编辑")
    editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
    editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
    editMenu.addItem(.separator())
    editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editMenuItem.submenu = editMenu
    mainMenu.addItem(editMenuItem)

    let windowMenuItem = NSMenuItem()
    let windowMenu = NSMenu(title: "窗口")
    windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    windowMenuItem.submenu = windowMenu
    mainMenu.addItem(windowMenuItem)

    NSApp.mainMenu = mainMenu
  }

  @objc private func openSettingsShortcut() {
    showSettingsWindow(tab: store.selectedTab)
  }

  private func captureSnapshotIfNeeded() {
    guard let outPath = launchOptions.snapshotOutPath else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.85) { [weak self] in
      guard let self else { return }
      let targetWindow: NSWindow? = self.settingsWindow ?? self.statusBar?.activePopoverWindow
      guard let targetWindow, let contentView = targetWindow.contentView else {
        fputs("snapshot error: missing targetWindow or contentView\n", stderr)
        NSApp.terminate(nil)
        return
      }
      contentView.layoutSubtreeIfNeeded()
      let bounds = contentView.bounds
      guard bounds.width > 0, bounds.height > 0,
            let rep = contentView.bitmapImageRepForCachingDisplay(in: bounds) else {
        fputs("snapshot error: invalid bounds \(bounds)\n", stderr)
        NSApp.terminate(nil)
        return
      }
      contentView.cacheDisplay(in: bounds, to: rep)
      if let png = rep.representation(using: .png, properties: [:]) {
        do {
          try png.write(to: URL(fileURLWithPath: outPath))
        } catch {
          fputs("snapshot write error: \(error)\n", stderr)
        }
      } else {
        fputs("snapshot error: png representation nil\n", stderr)
      }
      NSApp.terminate(nil)
    }
  }

  private func dumpWindowIdsIfNeeded() {
    guard let path = launchOptions.dumpWindowInfoPath else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
      let info = NSApp.windows
        .filter { $0.isVisible && $0.frame.width >= 300 }
        .map { w -> [String: Any] in
          [
            "windowNumber": w.windowNumber,
            "title": w.title,
            "width": Int(w.frame.width),
            "height": Int(w.frame.height),
          ]
        }
      if let data = try? JSONSerialization.data(withJSONObject: info, options: .prettyPrinted) {
        try? data.write(to: URL(fileURLWithPath: path))
      }
    }
  }
}

@main
struct MeterleafMain {
  static func main() {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
  }
}
