import AnchorCore
import SwiftUI

struct IdentityPopoverView: View {
    @Bindable var store: AnchorStore
    var onOpenSettings: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    private var currentPresetId: String? {
        guard let wsId = store.activeWorkspace?.workspaceId else { return nil }
        return store.activePresetId(for: wsId)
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
        VStack(alignment: .leading, spacing: 10) {
            if !store.workspaces.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    sectionHeader("工作区")

                    VStack(spacing: 2) {
                        ForEach(store.workspaces) { entry in
                            let isSelected = store.activeWorkspace?.workspaceId == entry.workspaceId
                            let ready = entry.readySnapshot
                            let unreadCount = ready?.inbox.count ?? 0
                            let dotColor: Color = {
                                guard let ready else { return AnchorPalette.warning }
                                let own = store.ownership(for: ready)
                                if own.isTerminalBusy || store.isStreamingByWorkspace[entry.workspaceId] == true {
                                    return AnchorPalette.busy
                                }
                                if own.isDotOwned || own.isTerminalIdle {
                                    return AnchorPalette.online
                                }
                                return AnchorPalette.muted
                            }()

                            menuRowButton(
                                title: entry.workspaceId,
                                dotColor: dotColor,
                                checked: isSelected,
                                trailingText: unreadCount > 0 ? "\(unreadCount) 待批" : nil,
                                trailingTint: unreadCount > 0 ? AnchorPalette.warning : nil
                            ) {
                                store.selectWorkspace(entry.workspaceId)
                            }
                        }
                    }
                    .padding(4)
                    .background {
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .fill(Color.primary.opacity(colorScheme == .dark ? 0.055 : 0.036))
                    }
                }
            }

            if !presetSelectOptions.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    sectionHeader("模型预设")

                    AnchorSelectField(
                        options: presetSelectOptions,
                        selectedId: currentPresetId,
                        placeholder: "选择模型预设"
                    ) { presetId in
                        if let preset = store.hostConfig.piPresets.first(where: { $0.id == presetId }) {
                            Task { await store.switchPreset(preset) }
                        }
                    }
                }
            }

            menuRowButton(title: "设置…", trailingText: "⌘,") {
                onOpenSettings()
            }
            .padding(2)
            .background {
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(Color.primary.opacity(colorScheme == .dark ? 0.055 : 0.036))
            }
        }
        .padding(10)
        .frame(width: 256)
        .background {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(AnchorPalette.surfaceCardFill(for: colorScheme))
                .overlay {
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(AnchorPalette.hairlineBorder(for: colorScheme), lineWidth: 0.5)
                }
                .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.42 : 0.14), radius: 22, x: 0, y: 10)
        }
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(.tertiary)
            .padding(.leading, 4)
    }

    private func menuRowButton(
        title: String,
        dotColor: Color? = nil,
        checked: Bool = false,
        trailingText: String? = nil,
        trailingTint: Color? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 7) {
                if let dotColor {
                    StatusDot(color: dotColor, size: 6.5)
                }
                Text(title)
                    .font(.system(size: 12.5, weight: checked ? .semibold : .regular))
                    .foregroundStyle(checked ? AnchorPalette.accent : .primary)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if let trailingText {
                    Text(trailingText)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(trailingTint ?? Color.secondary)
                        .lineLimit(1)
                }
                if checked {
                    Image(systemName: "checkmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(AnchorPalette.accent)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6.5)
            .contentShape(Rectangle())
        }
        .buttonStyle(PopoverRowButtonStyle(isSelected: checked))
    }
}

private struct PopoverRowButtonStyle: ButtonStyle {
    let isSelected: Bool
    @State private var isHovering = false
    @Environment(\.colorScheme) private var colorScheme

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(
                        configuration.isPressed
                            ? Color.primary.opacity(0.09)
                            : (isSelected
                                ? AnchorPalette.accent.opacity(colorScheme == .dark ? 0.18 : 0.09)
                                : (isHovering ? Color.primary.opacity(0.05) : Color.clear))
                    )
            }
            .onHover { hovering in
                isHovering = hovering
            }
            .animation(AnchorCurves.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
