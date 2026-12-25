import AnchorCore
import LaunchAtLogin
import SwiftUI

struct SettingsPopoverView: View {
    @Bindable var store: AnchorStore
    @Bindable var windowState: WindowViewState
    var onTogglePinned: (Bool) -> Void
    var onRestartDaemon: () -> Void
    var onQuitApp: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hudToastEnabled: Bool
    @State private var defaultPresetId: String

    init(
        store: AnchorStore,
        windowState: WindowViewState,
        onTogglePinned: @escaping (Bool) -> Void,
        onRestartDaemon: @escaping () -> Void,
        onQuitApp: @escaping () -> Void
    ) {
        self.store = store
        self.windowState = windowState
        self.onTogglePinned = onTogglePinned
        self.onRestartDaemon = onRestartDaemon
        self.onQuitApp = onQuitApp
        _hudToastEnabled = State(initialValue: store.preferences.hudToastEnabled)
        _defaultPresetId = State(initialValue: store.hostConfig.defaultFirstmatePreset ?? store.hostConfig.piPresets.first?.id ?? "")
    }

    private var presetSelectOptions: [AnchorSelectOption] {
        store.hostConfig.piPresets.map { preset in
            AnchorSelectOption(
                id: preset.id,
                title: preset.id,
                subtitle: preset.model,
                badgeText: preset.thinkingLevel
            )
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("设置")
                    .font(.system(size: 14, weight: .semibold))
                Spacer()
                Button {
                    withAnimation(reduceMotion ? .easeOut(duration: 0.16) : AnchorCurves.easeOut(duration: 0.16)) {
                        store.isSettingsOpen = false
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                        .background(Circle().fill(Color.primary.opacity(0.06)))
                }
                .buttonStyle(TactilePressButtonStyle())
            }

            if !presetSelectOptions.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    sectionTitle("默认 Firstmate 预设")

                    AnchorSelectField(
                        options: presetSelectOptions,
                        selectedId: defaultPresetId,
                        placeholder: "选择默认模型预设"
                    ) { presetId in
                        selectDefaultPreset(presetId)
                    }
                }
                .onChange(of: store.hostConfig.defaultFirstmatePreset) { _, updated in
                    let synced = updated ?? store.hostConfig.piPresets.first?.id ?? ""
                    if !synced.isEmpty && synced != defaultPresetId {
                        defaultPresetId = synced
                    }
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                sectionTitle("窗口与通知")

                VStack(spacing: 6) {
                    toggleTile(
                        title: "置顶浮窗",
                        subtitle: "在全屏应用上方保持可见"
                    ) {
                        Toggle(
                            "",
                            isOn: Binding(
                                get: { windowState.isPinned },
                                set: { onTogglePinned($0) }
                            )
                        )
                        .labelsHidden()
                        .toggleStyle(.switch)
                        .controlSize(.small)
                    }

                    toggleTile(
                        title: "桌面提醒",
                        subtitle: "窗口未聚焦时轻推待批事项"
                    ) {
                        Toggle("", isOn: $hudToastEnabled)
                            .labelsHidden()
                            .toggleStyle(.switch)
                            .controlSize(.small)
                            .onChange(of: hudToastEnabled) { _, newValue in
                                store.preferences.hudToastEnabled = newValue
                            }
                    }

                    toggleTile(title: "开机自动启动") {
                        LaunchAtLogin.Toggle { EmptyView() }
                            .labelsHidden()
                            .toggleStyle(.switch)
                            .controlSize(.small)
                    }
                }
            }

            HStack(spacing: 8) {
                StatusDot(color: store.connectionState.isConnected ? AnchorPalette.online : AnchorPalette.warning)
                Text(connectionSummary)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 6)

                Button("重启服务") {
                    onRestartDaemon()
                }
                .buttonStyle(TactilePressButtonStyle())
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(.primary)
                .padding(.horizontal, 9)
                .padding(.vertical, 4.5)
                .background(Capsule().fill(Color.primary.opacity(0.065)))

                Button("退出") {
                    onQuitApp()
                }
                .buttonStyle(TactilePressButtonStyle())
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(AnchorPalette.urgent)
                .padding(.horizontal, 9)
                .padding(.vertical, 4.5)
                .background(Capsule().fill(AnchorPalette.urgent.opacity(0.10)))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9.5)
            .background(tileSurface)
            .help(connectionDiagnosticTooltip)
        }
        .padding(16)
        .background {
            RoundedRectangle(cornerRadius: AnchorPalette.cardCornerRadius, style: .continuous)
                .fill(AnchorPalette.surfaceCardFill(for: colorScheme))
                .overlay {
                    RoundedRectangle(cornerRadius: AnchorPalette.cardCornerRadius, style: .continuous)
                        .strokeBorder(AnchorPalette.hairlineBorder(for: colorScheme), lineWidth: 0.5)
                }
                .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.42 : 0.15), radius: 22, x: 0, y: 10)
        }
    }

    private func sectionTitle(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(.secondary)
            .padding(.leading, 4)
    }

    private var tileSurface: some View {
        RoundedRectangle(cornerRadius: 11, style: .continuous)
            .fill(Color.primary.opacity(colorScheme == .dark ? 0.055 : 0.036))
    }

    private func toggleTile<Control: View>(
        title: String,
        subtitle: String? = nil,
        @ViewBuilder control: () -> Control
    ) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 1.5) {
                Text(title)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(.primary)
                if let subtitle {
                    Text(subtitle)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            control()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(tileSurface)
    }

    private func selectDefaultPreset(_ presetId: String) {
        guard !presetId.isEmpty, presetId != defaultPresetId else { return }
        let previous = defaultPresetId
        defaultPresetId = presetId
        Task {
            do {
                try await TerminalBridge.setDefaultFirstmatePreset(presetId)
                await store.reloadHostConfigAsync()
            } catch {
                if defaultPresetId == presetId {
                    defaultPresetId = store.hostConfig.defaultFirstmatePreset ?? previous
                }
                store.setErrorBanner(error.localizedDescription)
            }
        }
    }

    private var connectionSummary: String {
        switch store.connectionState {
        case .connected: "本地服务已连接"
        case .connecting: "正在连接本地服务…"
        case .loopbackDisabled: "等待开启桌面接入"
        case .daemonOffline: "本地服务未运行"
        case .error: "连接异常"
        }
    }

    private var connectionDiagnosticTooltip: String {
        switch store.connectionState {
        case .connected(let pid, let port): "本地服务已就绪（端口 \(port)，进程 \(pid)）"
        case .connecting: "正在连接本地服务"
        case .loopbackDisabled: "后台服务运行中，尚未开放桌面端连接"
        case .daemonOffline: "本地后台服务未运行"
        case .error(let msg): msg
        }
    }
}
