import AnchorCore
import AppKit
import Observation
import os

@MainActor
final class AnchorAppDelegate: NSObject, NSApplicationDelegate {
    private let logger = Logger(subsystem: "dev.sayori.anchor", category: "AppDelegate")
    private var store: AnchorStore!
    private var windowController: FloatingWindowController!
    private var toastController: HudToastController!
    private var isTerminatingGracefully = false

    private var lastBadgeCount: Int?
    private var lastToastSignature: ([String], Bool)?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        installStandardMenus()

        let transport = LiveAnchorTransport()
        let discovery = LoopbackDiscovery(runtimeDir: LoopbackDiscovery.defaultRuntimeDir())
        store = AnchorStore(discovery: discovery, transport: transport, preferences: AppPreferences())

        windowController = FloatingWindowController(store: store)
        windowController.onQuitApp = {
            NSApp.terminate(nil)
        }

        toastController = HudToastController(store: store) { [weak self] toast in
            self?.windowController.openForToast(toast)
        }

        observeStoreChanges()
        store.start()
        windowController.showAndFocus(focusComposer: true)
        logger.info("Anchor macOS app started")
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        windowController?.showAndFocus(focusComposer: true)
        return true
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        windowController?.syncAppActivation(isAppActive: true)
    }

    func applicationDidResignActive(_ notification: Notification) {
        windowController?.syncAppActivation(isAppActive: false)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if isTerminatingGracefully {
            return .terminateLater
        }
        guard let store, store.hasActivePiSessions else {
            return .terminateNow
        }
        isTerminatingGracefully = true
        Task { @MainActor in
            await store.shutdownAllPiSessions()
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        windowController?.teardown()
        if !isTerminatingGracefully {
            store?.stop()
        }
    }

    private func installStandardMenus() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "Anchor")
        let settingsItem = NSMenuItem(title: "设置…", action: #selector(menuToggleSettings), keyEquivalent: ",")
        settingsItem.target = self
        appMenu.addItem(settingsItem)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Anchor", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 Anchor", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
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
        let terminalItem = NSMenuItem(title: "在终端中继续", action: #selector(menuHandoffTerminal), keyEquivalent: "t")
        terminalItem.target = self
        windowMenu.addItem(terminalItem)
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "隐藏窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
    }

    @objc private func menuToggleSettings() {
        windowController?.toggleSettings()
    }

    @objc private func menuHandoffTerminal() {
        windowController?.handoffToTerminal()
    }

    private func observeStoreChanges() {
        withObservationTracking {
            let count = store.totalInboxCount
            let toastIds = store.activeToasts.map(\.id)
            let windowActive = store.isWindowActive

            if lastBadgeCount != count {
                lastBadgeCount = count
                NSApp.dockTile.badgeLabel = count > 0 ? "\(count)" : nil
            }

            let toastSig = (toastIds, windowActive)
            if lastToastSignature == nil || lastToastSignature! != toastSig {
                lastToastSignature = toastSig
                toastController.syncToasts()
            }
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                self?.observeStoreChanges()
            }
        }
    }
}

@main
enum AnchorAppMain {
    static func main() {
        let app = NSApplication.shared
        let delegate = AnchorAppDelegate()
        app.delegate = delegate
        app.run()
    }
}
