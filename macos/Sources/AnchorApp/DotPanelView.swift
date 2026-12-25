import AnchorCore
import SwiftUI

struct DotPanelView: View {
    @Bindable var store: AnchorStore
    @Bindable var windowState: WindowViewState

    var onTogglePinned: (Bool) -> Void
    var onHandoffTerminal: () -> Void
    var onFocusTerminal: () -> Void
    var onEnableLoopback: () -> Void
    var onRestartDaemon: () -> Void
    var onQuitApp: () -> Void

    @FocusState private var composerFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    private func pointerAnimation(duration: Double) -> Animation {
        reduceMotion ? .easeOut(duration: 0.16) : AnchorCurves.easeOut(duration: duration)
    }

    var body: some View {
        ZStack(alignment: .top) {
            LiquidGlassSurface(cornerRadius: AnchorPalette.cornerRadius)

            ChatTranscriptView(
                store: store,
                isConnectingService: windowState.isConnectingService,
                onEnableLoopback: onEnableLoopback
            )

            if store.isDecisionDeckExpanded && !store.scopedInboxCards.isEmpty {
                FrostedBackdropScrim()
                    .padding(.bottom, PanelMetrics.composerReservedHeight)
                    .contentShape(Rectangle())
                    .transition(.opacity)
                    .onTapGesture {
                        windowState.inlineDecisionMode = .none
                        windowState.hasActiveDecisionTextInput = false
                        withAnimation(pointerAnimation(duration: 0.20)) {
                            store.isDecisionDeckExpanded = false
                        }
                    }

                VStack(spacing: 0) {
                    DecisionStackView(
                        store: store,
                        windowState: windowState
                    )
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 14)
                .padding(.top, PanelMetrics.headerReservedHeight + 8)
                .padding(.bottom, PanelMetrics.composerReservedHeight + 10)
                .transition(.anchorSurface(anchor: .topTrailing, reduceMotion: reduceMotion))
            }

            if store.isNowDrawerOpen {
                FrostedBackdropScrim()
                    .padding(.bottom, PanelMetrics.composerReservedHeight)
                    .contentShape(Rectangle())
                    .transition(.opacity)
                    .onTapGesture {
                        withAnimation(pointerAnimation(duration: 0.18)) {
                            store.isNowDrawerOpen = false
                        }
                    }

                TeamNowSheetView(store: store)
                    .padding(.horizontal, 14)
                    .padding(.top, PanelMetrics.headerReservedHeight + 6)
                    .padding(.bottom, PanelMetrics.composerReservedHeight + 10)
                    .transition(.anchorSurface(anchor: .topTrailing, reduceMotion: reduceMotion))
            }

            topHeaderBar

            VStack(spacing: 7) {
                Spacer(minLength: 0)

                if store.needsServiceRestart && store.connectionState.isConnected {
                    warningActionBanner(
                        text: "本地服务需要更新重启",
                        actionTitle: "重启本地服务",
                        action: onRestartDaemon
                    )
                } else if store.connectionState.isConnected && store.activeOwnership.isTerminalBusy {
                    warningActionBanner(
                        text: "Firstmate 正在终端执行中，审批卡片仍可直接处理",
                        actionTitle: "去终端看",
                        action: onFocusTerminal
                    )
                } else if let error = store.errorBanner, store.connectionState.isConnected {
                    transientStatusPill(text: error, isError: true)
                } else if let feedback = store.feedbackBanner {
                    transientStatusPill(text: feedback, isError: false)
                } else if store.connectionState.isConnected,
                          !store.isDecisionDeckExpanded,
                          !store.isNowDrawerOpen,
                          !store.isSettingsOpen,
                          let topCard = store.scopedInboxCards.first
                {
                    collapsedInboxPeekPill(topCard: topCard, totalCount: store.totalInboxCount)
                        .transition(.anchorSurface(anchor: .bottom, reduceMotion: reduceMotion))
                }

                ComposerBarView(
                    store: store,
                    isFocused: $composerFocused
                )
                .padding(.horizontal, 14)
            }
            .padding(.bottom, 14)

            if store.isIdentityMenuOpen {
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture {
                        withAnimation(pointerAnimation(duration: 0.14)) {
                            store.isIdentityMenuOpen = false
                        }
                    }

                HStack {
                    IdentityPopoverView(
                        store: store,
                        onOpenSettings: {
                            store.isIdentityMenuOpen = false
                            store.isDecisionDeckExpanded = false
                            store.isNowDrawerOpen = false
                            withAnimation(pointerAnimation(duration: 0.16)) {
                                store.isSettingsOpen = true
                            }
                        }
                    )
                    Spacer(minLength: 0)
                }
                .padding(.leading, 14)
                .padding(.top, PanelMetrics.headerReservedHeight)
                .transition(.anchorSurface(anchor: .topLeading, reduceMotion: reduceMotion))
            }

            if store.isSettingsOpen {
                Color.black.opacity(colorScheme == .dark ? 0.30 : 0.10)
                    .clipShape(RoundedRectangle(cornerRadius: AnchorPalette.cornerRadius, style: .continuous))
                    .transition(.opacity)
                    .onTapGesture {
                        withAnimation(pointerAnimation(duration: 0.16)) {
                            store.isSettingsOpen = false
                        }
                    }

                SettingsPopoverView(
                    store: store,
                    windowState: windowState,
                    onTogglePinned: onTogglePinned,
                    onRestartDaemon: onRestartDaemon,
                    onQuitApp: onQuitApp
                )
                .padding(.horizontal, 16)
                .padding(.top, PanelMetrics.headerReservedHeight + 4)
                .transition(.anchorSurface(anchor: .top, reduceMotion: reduceMotion))
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: AnchorPalette.cornerRadius, style: .continuous))
        .onChange(of: windowState.focusComposerToken) { _, _ in
            composerFocused = true
        }
        .onChange(of: windowState.resignComposerToken) { _, _ in
            composerFocused = false
        }
        .onChange(of: store.isDecisionDeckExpanded) { _, expanded in
            if expanded {
                composerFocused = false
            }
        }
        .onChange(of: store.isSettingsOpen) { _, open in
            if open {
                composerFocused = false
            }
        }
        .onChange(of: composerFocused) { _, focused in
            windowState.isComposerFocused = focused
        }
        .background {
            keyboardShortcutHelpers
        }
    }

    private var topHeaderBar: some View {
        ZStack {
            WindowDragSurface()

            HStack(spacing: 6) {
                Button {
                    let willOpen = !store.isIdentityMenuOpen
                    store.isSettingsOpen = false
                    withAnimation(pointerAnimation(duration: 0.16)) {
                        store.isIdentityMenuOpen = willOpen
                    }
                } label: {
                    HStack(spacing: 6) {
                        StatusDot(color: workspaceDotColor, size: 6.5)
                        Text(store.activeWorkspace?.workspaceId ?? "Anchor")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                    .padding(.horizontal, 11)
                    .frame(height: 30)
                    .background { FloatingPillSurface() }
                }
                .buttonStyle(TactilePressButtonStyle(scale: 0.97))
                .help("切换工作区、模型预设或设置")

                Spacer(minLength: 10)

                Button {
                    onHandoffTerminal()
                } label: {
                    Image(systemName: "terminal")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(store.activeWorkspace == nil ? .tertiary : .primary)
                        .frame(width: 30, height: 30)
                        .background { FloatingPillSurface() }
                }
                .buttonStyle(TactilePressButtonStyle(scale: 0.97))
                .disabled(store.activeWorkspace == nil)
                .help("在终端中继续（⌘T）")

                Button {
                    let willOpen = !store.isNowDrawerOpen
                    store.isIdentityMenuOpen = false
                    store.isDecisionDeckExpanded = false
                    store.isSettingsOpen = false
                    withAnimation(pointerAnimation(duration: 0.18)) {
                        store.isNowDrawerOpen = willOpen
                    }
                } label: {
                    let activeFg: Color = colorScheme == .dark ? .black : .white
                    HStack(spacing: 4) {
                        Image(systemName: "person.2")
                            .font(.system(size: 11, weight: .medium))
                        Text("团队")
                            .font(.system(size: 12, weight: .medium))
                        if store.activeMateCount > 0 {
                            Text("\(store.activeMateCount)")
                                .font(.system(size: 11, weight: .semibold, design: .rounded).monospacedDigit())
                                .foregroundStyle(store.isNowDrawerOpen ? activeFg.opacity(0.75) : .secondary)
                        }
                    }
                    .foregroundStyle(store.isNowDrawerOpen ? activeFg : .primary)
                    .padding(.horizontal, 10)
                    .frame(height: 30)
                    .background {
                        FloatingPillSurface(
                            tint: store.isNowDrawerOpen ? Color.primary.opacity(0.88) : nil
                        )
                    }
                }
                .buttonStyle(TactilePressButtonStyle(scale: 0.97))
                .help("查看团队与唤醒成员")

                if store.totalInboxCount > 0 {
                    Button {
                        let willOpen = !store.isDecisionDeckExpanded
                        store.isIdentityMenuOpen = false
                        store.isNowDrawerOpen = false
                        store.isSettingsOpen = false
                        if willOpen {
                            composerFocused = false
                        } else {
                            windowState.inlineDecisionMode = .none
                            windowState.hasActiveDecisionTextInput = false
                        }
                        withAnimation(pointerAnimation(duration: 0.20)) {
                            store.isDecisionDeckExpanded = willOpen
                            if willOpen {
                                store.focusedCardId = store.scopedInboxCards.first?.id
                            }
                        }
                    } label: {
                        let activeFg: Color = colorScheme == .dark ? .black : .white
                        HStack(spacing: 4) {
                            Text("待批")
                                .font(.system(size: 12, weight: .semibold))
                            Text("\(store.totalInboxCount)")
                                .font(.system(size: 12, weight: .bold, design: .rounded).monospacedDigit())
                        }
                        .foregroundStyle(
                            store.isDecisionDeckExpanded
                                ? activeFg
                                : (store.hasUrgentInbox ? AnchorPalette.urgent : AnchorPalette.warning)
                        )
                        .padding(.horizontal, 10)
                        .frame(height: 30)
                        .background {
                            FloatingPillSurface(
                                tint: store.isDecisionDeckExpanded ? Color.primary.opacity(0.88) : nil
                            )
                        }
                    }
                    .buttonStyle(TactilePressButtonStyle(scale: 0.97))
                    .help(store.isDecisionDeckExpanded ? "收起审批卡片" : "展开跨工作区待审批卡片")
                }
            }
            .padding(.horizontal, 14)
        }
        .frame(height: PanelMetrics.headerReservedHeight)
    }

    private func collapsedInboxPeekPill(topCard: InboxCard, totalCount: Int) -> some View {
        let tint: Color = switch topCard.payload.kind {
        case .unknownCheck: AnchorPalette.urgent
        case .needsRelay: AnchorPalette.warning
        case .notice: AnchorPalette.accent
        case .ask: Color.indigo
        case .deliver: AnchorPalette.online
        }

        return Button {
            store.isIdentityMenuOpen = false
            store.isNowDrawerOpen = false
            store.isSettingsOpen = false
            composerFocused = false
            withAnimation(reduceMotion ? .easeOut(duration: 0.16) : AnchorCurves.drawer(duration: 0.24)) {
                store.focusedCardId = topCard.id
                store.isDecisionDeckExpanded = true
            }
        } label: {
            HStack(spacing: 8) {
                Text(topCard.payload.kind.badgeLabel)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tint)
                    .padding(.horizontal, 6.5)
                    .padding(.vertical, 2.5)
                    .background(Capsule().fill(tint.opacity(0.13)))

                Text(TextFormatting.singleLine(topCard.payload.peekHeadline))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                if totalCount > 1 {
                    Text("+\(totalCount - 1)")
                        .font(.system(size: 10.5, weight: .semibold, design: .rounded).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.primary.opacity(0.06)))
                }

                Image(systemName: "chevron.up")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 7.5)
            .background {
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .fill(AnchorPalette.surfaceCardFill(for: colorScheme))
                    .overlay {
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .strokeBorder(AnchorPalette.hairlineBorder(for: colorScheme), lineWidth: 0.6)
                    }
                    .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.26 : 0.06), radius: 10, x: 0, y: 3)
            }
        }
        .buttonStyle(TactilePressButtonStyle(scale: 0.985))
        .padding(.horizontal, 14)
    }

    private func warningActionBanner(
        text: String,
        actionTitle: String,
        action: @escaping () -> Void
    ) -> some View {
        HStack(spacing: 8) {
            Text(text)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(AnchorPalette.warning)
                .lineLimit(1)
            Spacer(minLength: 4)
            Button(actionTitle, action: action)
                .buttonStyle(TactilePressButtonStyle())
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Capsule().fill(AnchorPalette.warning))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(AnchorPalette.warning.opacity(colorScheme == .dark ? 0.22 : 0.12))
                .overlay {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(AnchorPalette.warning.opacity(0.30), lineWidth: 0.7)
                }
        }
        .padding(.horizontal, 14)
    }

    private var workspaceDotColor: Color {
        guard store.connectionState.isConnected else { return AnchorPalette.warning }
        if store.activeOwnership.isTerminalBusy || store.isActiveWorkspaceStreaming {
            return AnchorPalette.busy
        }
        return AnchorPalette.online
    }

    private func transientStatusPill(text: String, isError: Bool) -> some View {
        Text(text)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(isError ? AnchorPalette.urgent : .secondary)
            .lineLimit(2)
            .padding(.horizontal, 11)
            .padding(.vertical, 5)
            .background {
                Capsule(style: .continuous)
                    .fill(
                        isError
                            ? AnchorPalette.urgent.opacity(0.12)
                            : AnchorPalette.surfaceCardFill(for: colorScheme)
                    )
                    .overlay {
                        Capsule(style: .continuous)
                            .strokeBorder(
                                isError ? AnchorPalette.urgent.opacity(0.25) : AnchorPalette.hairlineBorder(for: colorScheme),
                                lineWidth: 0.65
                            )
                    }
            }
            .padding(.horizontal, 14)
    }

    private var keyboardShortcutHelpers: some View {
        Group {
            Button("") {
                guard !store.isSettingsOpen else { return }
                composerFocused = true
            }
            .keyboardShortcut("l", modifiers: .command)
            ForEach(1...9, id: \.self) { index in
                Button("") {
                    guard !store.isSettingsOpen else { return }
                    if index - 1 < store.workspaces.count {
                        store.selectWorkspace(store.workspaces[index - 1].workspaceId)
                    }
                }
                .keyboardShortcut(KeyEquivalent(Character("\(index)")), modifiers: .command)
            }
        }
        .opacity(0)
        .frame(width: 0, height: 0)
        .allowsHitTesting(false)
    }
}
