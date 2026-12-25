import AnchorCore
import AppKit
import Carbon.HIToolbox
import Observation
import SwiftUI

@Observable
@MainActor
final class WindowViewState {
    var windowHeight: CGFloat = PanelMetrics.defaultWindowSize.height
    var isPinned: Bool = false
    var inlineDecisionMode: InlineDecisionMode = .none
    var hasActiveDecisionTextInput: Bool = false
    var clearDecisionInputToken: UUID = UUID()
    var isComposerFocused: Bool = false
    var focusComposerToken: UUID = UUID()
    var resignComposerToken: UUID = UUID()
    var isConnectingService: Bool = false
    var shortcutEvent: DecisionShortcutEvent?
}

final class AnchorFloatingWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        titleVisibility = .hidden
        titlebarAppearsTransparent = true
        standardWindowButton(.closeButton)?.isHidden = true
        standardWindowButton(.miniaturizeButton)?.isHidden = true
        standardWindowButton(.zoomButton)?.isHidden = true

        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isMovable = true
        isMovableByWindowBackground = false
        isReleasedWhenClosed = false
        minSize = PanelMetrics.minWindowSize
        maxSize = PanelMetrics.maxWindowSize
        animationBehavior = .none
    }
}

@MainActor
final class FloatingWindowController: NSObject, NSWindowDelegate {
    private let store: AnchorStore
    private let windowState = WindowViewState()
    private let window: AnchorFloatingWindow
    private let hostingView: NSHostingView<DotPanelView>

    private var localKeyMonitor: Any?
    private var frameSaveTask: Task<Void, Never>?

    var onQuitApp: (() -> Void)?

    init(store: AnchorStore) {
        self.store = store
        let initialVisible = Self.activeScreenVisibleFrame()
        let initialFrame: NSRect
        if let saved = store.preferences.savedWindowFrame {
            initialFrame = PanelMetrics.clampWindowFrame(saved, in: initialVisible)
        } else {
            initialFrame = PanelMetrics.defaultWindowFrame(in: initialVisible)
        }

        self.window = AnchorFloatingWindow(contentRect: initialFrame)
        self.windowState.windowHeight = initialFrame.height
        self.windowState.isPinned = store.preferences.isWindowPinned

        let placeholderView = DotPanelView(
            store: store,
            windowState: windowState,
            onTogglePinned: { _ in },
            onHandoffTerminal: {},
            onFocusTerminal: {},
            onEnableLoopback: {},
            onRestartDaemon: {},
            onQuitApp: {}
        )
        self.hostingView = NSHostingView(rootView: placeholderView)

        super.init()
        window.delegate = self
        window.contentView = hostingView

        wireRootViewCallbacks()
        applyPinnedBehavior(windowState.isPinned, persist: false)
        installKeyMonitor()
    }

    func showAndFocus(focusComposer: Bool = true) {
        let targetVisible = Self.screenVisibleFrame(containing: window.frame)
        let clamped = PanelMetrics.clampWindowFrame(window.frame, in: targetVisible)
        if clamped != window.frame {
            window.setFrame(clamped, display: true)
            windowState.windowHeight = clamped.height
        }

        // Order window front BEFORE activating so applicationDidBecomeActive sees window.isVisible == true
        // and never re-enters showAndFocus(focusComposer: true) when presenting for a toast.
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        store.isWindowActive = true
        Task { [weak self] in
            await self?.store.reloadHostConfigAsync()
        }
        if focusComposer {
            windowState.focusComposerToken = UUID()
        } else {
            windowState.resignComposerToken = UUID()
            window.makeFirstResponder(nil)
        }
    }

    func toggleSettings() {
        let opening = !store.isSettingsOpen
        store.isIdentityMenuOpen = false
        store.isDecisionDeckExpanded = false
        store.isNowDrawerOpen = false
        store.isSettingsOpen = opening
        if !window.isVisible {
            showAndFocus(focusComposer: !opening)
        }
    }

    func handoffToTerminal() {
        Task { [weak self] in
            guard let self, let plan = await self.store.prepareHandoffToTerminal() else { return }
            do {
                switch plan {
                case .focusExistingTerminal(let workspaceId):
                    try await TerminalBridge.focusTerminalFirstmate(workspaceId: workspaceId)
                case .launchSession(let workspaceId, let sessionFile):
                    try await TerminalBridge.openTerminalSession(
                        workspaceId: workspaceId,
                        sessionFile: sessionFile
                    )
                    await self.store.refreshNow()
                }
            } catch {
                self.store.setErrorBanner(error.localizedDescription)
            }
        }
    }

    func hideWindow() {
        store.isIdentityMenuOpen = false
        store.isSettingsOpen = false
        windowState.inlineDecisionMode = .none
        windowState.hasActiveDecisionTextInput = false
        store.isWindowActive = false
        window.orderOut(nil)
        NSApp.hide(nil)
    }

    func openForToast(_ toast: NudgeToastItem) {
        store.openCardFromToast(toast)
        showAndFocus(focusComposer: false)
    }

    func syncAppActivation(isAppActive: Bool) {
        if isAppActive && !window.isVisible {
            showAndFocus(focusComposer: true)
            return
        }
        if isAppActive && window.isVisible && !window.isKeyWindow {
            window.makeKeyAndOrderFront(nil)
        }
        store.isWindowActive = isAppActive && window.isVisible && window.isKeyWindow
    }

    func teardown() {
        if frameSaveTask != nil {
            frameSaveTask?.cancel()
            frameSaveTask = nil
            store.preferences.savedWindowFrame = window.frame
        }
        if let localKeyMonitor {
            NSEvent.removeMonitor(localKeyMonitor)
            self.localKeyMonitor = nil
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        hideWindow()
        return false
    }

    func windowDidBecomeKey(_ notification: Notification) {
        store.isWindowActive = true
        if !store.isDecisionDeckExpanded
            && !store.isSettingsOpen
            && !store.isIdentityMenuOpen
            && !store.isNowDrawerOpen
        {
            windowState.focusComposerToken = UUID()
        }
    }

    func windowDidResignKey(_ notification: Notification) {
        store.isWindowActive = false
    }

    func windowDidResize(_ notification: Notification) {
        windowState.windowHeight = window.frame.height
        scheduleFrameSave()
    }

    func windowDidMove(_ notification: Notification) {
        scheduleFrameSave()
    }

    private func scheduleFrameSave() {
        frameSaveTask?.cancel()
        let frame = window.frame
        frameSaveTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 150_000_000)
            guard !Task.isCancelled, let self else { return }
            self.store.preferences.savedWindowFrame = frame
        }
    }

    private func applyPinnedBehavior(_ pinned: Bool, persist: Bool) {
        windowState.isPinned = pinned
        if persist {
            store.preferences.isWindowPinned = pinned
        }
        window.level = pinned ? .floating : .normal
        window.collectionBehavior = pinned
            ? [.canJoinAllSpaces, .fullScreenAuxiliary]
            : [.moveToActiveSpace]
    }

    private func wireRootViewCallbacks() {
        hostingView.rootView = DotPanelView(
            store: store,
            windowState: windowState,
            onTogglePinned: { [weak self] pinned in
                self?.applyPinnedBehavior(pinned, persist: true)
            },
            onHandoffTerminal: { [weak self] in
                self?.handoffToTerminal()
            },
            onFocusTerminal: { [weak self] in
                guard let self else { return }
                let wsId = self.store.activeWorkspace?.workspaceId
                Task {
                    do {
                        try await TerminalBridge.focusTerminalFirstmate(workspaceId: wsId)
                    } catch {
                        self.store.setErrorBanner(error.localizedDescription)
                    }
                }
            },
            onEnableLoopback: { [weak self] in
                self?.runServiceConnectionAction(failureHint: "服务已启动，请稍候或重试连接") {
                    try await TerminalBridge.enableDesktopConnectionAndRestart()
                }
            },
            onRestartDaemon: { [weak self] in
                self?.runServiceConnectionAction(failureHint: nil) {
                    try await TerminalBridge.restartService()
                }
            },
            onQuitApp: { [weak self] in
                self?.onQuitApp?()
            }
        )
    }

    private func runServiceConnectionAction(
        failureHint: String?,
        operation: @escaping @Sendable () async throws -> Void
    ) {
        guard !windowState.isConnectingService else { return }
        windowState.isConnectingService = true
        store.setErrorBanner(nil)
        Task { [weak self] in
            guard let self else { return }
            defer { self.windowState.isConnectingService = false }
            do {
                await self.store.shutdownAllPiSessions()
                try await operation()
                for _ in 0..<40 {
                    if await self.store.probeAndSyncOnce() {
                        break
                    }
                    try? await Task.sleep(nanoseconds: 75_000_000)
                }
                if let failureHint, !self.store.connectionState.isConnected {
                    self.store.setErrorBanner(failureHint)
                }
            } catch {
                self.store.setErrorBanner(error.localizedDescription)
            }
        }
    }

    private func installKeyMonitor() {
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.window.isVisible, self.window.isKeyWindow else { return event }
            if event.keyCode == UInt16(kVK_Escape) {
                self.handleEscapeKey()
                return nil
            }
            if self.handleKeyboardCommand(event) {
                return nil
            }
            return event
        }
    }

    private func handleEscapeKey() {
        let hasComposerDraft = windowState.isComposerFocused
            && !store.composerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        let context = EscapeContext(
            isIdentityMenuOpen: store.isIdentityMenuOpen,
            isSettingsOpen: store.isSettingsOpen,
            hasActiveInlineForm: windowState.inlineDecisionMode != .none,
            hasActiveDecisionTextInput: windowState.hasActiveDecisionTextInput,
            isDecisionDeckExpanded: store.isDecisionDeckExpanded,
            isNowDrawerOpen: store.isNowDrawerOpen,
            hasComposerDraft: hasComposerDraft
        )
        switch EscapeStack.resolve(context) {
        case .closeIdentityMenu:
            store.isIdentityMenuOpen = false
        case .closeSettings:
            store.isSettingsOpen = false
        case .cancelInlineForm:
            windowState.inlineDecisionMode = .none
        case .clearDecisionTextInput:
            windowState.clearDecisionInputToken = UUID()
        case .collapseDecisionDeck:
            windowState.inlineDecisionMode = .none
            windowState.hasActiveDecisionTextInput = false
            store.isDecisionDeckExpanded = false
        case .closeNowDrawer:
            store.isNowDrawerOpen = false
        case .clearComposerDraft:
            store.composerDraft = ""
        case .hideWindow:
            hideWindow()
        }
    }

    private func handleKeyboardCommand(_ event: NSEvent) -> Bool {
        guard !store.isSettingsOpen else { return false }
        let modifiers = event.modifierFlags.intersection([.command, .option, .control, .shift])

        if modifiers == .command, event.keyCode == UInt16(kVK_Return) {
            if store.isDecisionDeckExpanded && !store.scopedInboxCards.isEmpty {
                windowState.shortcutEvent = DecisionShortcutEvent(command: .submitPrimary)
                return true
            }
            if windowState.isComposerFocused {
                let hasContent = !store.composerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !store.composerAttachments.isEmpty
                guard store.connectionState.isConnected,
                      store.activeWorkspace != nil,
                      !store.activeOwnership.isTerminalBusy,
                      hasContent
                else { return true }
                Task { [weak self] in
                    await self?.store.sendChatMessage()
                }
                return true
            }
            return false
        }

        guard store.isDecisionDeckExpanded, !store.scopedInboxCards.isEmpty else {
            return false
        }
        let isEditingText = window.firstResponder is NSTextView
        guard !isEditingText, modifiers.isEmpty else {
            return false
        }
        if event.keyCode == UInt16(kVK_LeftArrow) {
            windowState.shortcutEvent = DecisionShortcutEvent(command: .previousCard)
            return true
        }
        if event.keyCode == UInt16(kVK_RightArrow) {
            windowState.shortcutEvent = DecisionShortcutEvent(command: .nextCard)
            return true
        }
        guard let chars = event.charactersIgnoringModifiers?.lowercased() else {
            return false
        }
        switch chars {
        case "1", "2", "3", "4", "5", "6", "7", "8", "9":
            if let digit = Int(chars) {
                windowState.shortcutEvent = DecisionShortcutEvent(command: .selectOption(index: digit - 1))
                return true
            }
            return false
        case "e":
            windowState.shortcutEvent = DecisionShortcutEvent(command: .toggleEvidenceForm)
            return true
        case "x":
            windowState.shortcutEvent = DecisionShortcutEvent(command: .toggleRejectForm)
            return true
        case "c":
            windowState.shortcutEvent = DecisionShortcutEvent(command: .copyRelayMessage)
            return true
        default:
            return false
        }
    }

    private static func screenVisibleFrame(containing frame: NSRect) -> NSRect {
        if let screen = NSScreen.screens.first(where: { $0.frame.intersects(frame) }) {
            return screen.visibleFrame
        }
        return activeScreenVisibleFrame()
    }

    private static func activeScreenVisibleFrame() -> NSRect {
        let mouse = NSEvent.mouseLocation
        if let mouseScreen = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) {
            return mouseScreen.visibleFrame
        }
        return (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    }
}
