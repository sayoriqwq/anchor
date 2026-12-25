import AnchorCore
import AppKit
import SwiftUI

struct ChatTranscriptView: View {
    @Bindable var store: AnchorStore
    let isConnectingService: Bool
    var onEnableLoopback: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var expandedToolIds: Set<String> = []
    @State private var copiedBlockKey: String?
    @State private var copyResetTask: Task<Void, Never>?

    var body: some View {
        switch store.connectionState {
        case .loopbackDisabled:
            connectionSetupCard(
                title: "开启桌面端连接",
                detail: "Anchor 后台服务正在运行，但尚未开放桌面端接入。点击下方按钮即可完成本地连接。",
                buttonLabel: "连接 Anchor",
                action: onEnableLoopback
            )
        case .daemonOffline:
            connectionSetupCard(
                title: "Anchor 服务未启动",
                detail: "启动本地后台服务后，即可随时与 Firstmate 对话、查看团队并处理审批。",
                buttonLabel: "启动并连接",
                action: onEnableLoopback
            )
        case .error(let message):
            connectionSetupCard(
                title: "暂时无法连接到 Anchor",
                detail: message.isEmpty ? (store.errorBanner ?? "请确认本地服务正常运行后重试。") : message,
                buttonLabel: "重试连接",
                action: { Task { await store.probeAndSyncOnce() } }
            )
        case .connecting:
            VStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text("正在连接 Anchor…")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.top, PanelMetrics.headerReservedHeight)
            .padding(.bottom, PanelMetrics.composerReservedHeight)
        case .connected:
            conversationScrollView
        }
    }

    private var conversationScrollView: some View {
        ScrollViewReader { proxy in
            ScrollView(.vertical, showsIndicators: false) {
                LazyVStack(alignment: .leading, spacing: 18) {
                    unavailableWorkspaceBanners

                    if store.activeMessages.isEmpty {
                        if scopedUnavailableWorkspaces.isEmpty {
                            emptyChatPrompt
                        }
                    } else {
                        ForEach(store.activeMessages) { msg in
                            messageRow(msg)
                                .id(msg.id)
                        }
                    }

                    Color.clear
                        .frame(height: 1)
                        .id("chat-bottom")
                }
                .padding(.horizontal, 18)
                .padding(.top, PanelMetrics.headerReservedHeight + 14)
                .padding(.bottom, PanelMetrics.composerReservedHeight + 28)
            }
            .mask {
                ProgressiveScrollEdgeMask(topHeight: 42, bottomHeight: 32)
            }
            .onAppear {
                proxy.scrollTo("chat-bottom", anchor: .bottom)
            }
            .onChange(of: store.activeMessages.count) { _, _ in
                proxy.scrollTo("chat-bottom", anchor: .bottom)
            }
            .onChange(of: store.activeMessages.last?.text.count ?? 0) { _, _ in
                proxy.scrollTo("chat-bottom", anchor: .bottom)
            }
            .onDisappear {
                copyResetTask?.cancel()
                copyResetTask = nil
            }
        }
    }

    private var emptyChatPrompt: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let ws = store.activeWorkspace {
                Text(ws.workspaceId)
                    .font(.system(size: 17, weight: .semibold))
                    .tracking(-0.2)
                    .foregroundStyle(.primary)
                Text("直接输入即可与 Firstmate 对话；右上角随时跳转终端、查看团队或处理审批。")
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
                    .lineSpacing(3)
            } else {
                Text("暂无已注册工作区")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.primary)
                Text("在项目目录运行 anchor init 后即可出现在此处。")
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 28)
    }

    @ViewBuilder
    private func messageRow(_ msg: ChatMessage) -> some View {
        switch msg.role {
        case .system:
            HStack {
                Spacer(minLength: 16)
                Text(msg.text)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                Spacer(minLength: 16)
            }
            .padding(.vertical, 2)

        case .user:
            HStack {
                Spacer(minLength: 56)
                VStack(alignment: .leading, spacing: 5) {
                    if !msg.attachmentNames.isEmpty {
                        HStack(spacing: 5) {
                            ForEach(msg.attachmentNames, id: \.self) { name in
                                HStack(spacing: 3) {
                                    Image(systemName: "paperclip")
                                        .font(.system(size: 9.5))
                                    Text(name)
                                        .font(.system(size: 11, weight: .medium))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2.5)
                                .background(Capsule().fill(Color.primary.opacity(0.06)))
                            }
                        }
                    }
                    Text(msg.text)
                        .font(.system(size: 13.8, weight: .regular))
                        .foregroundStyle(.primary)
                        .lineSpacing(3.5)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(AnchorPalette.userBubbleFill(for: colorScheme))
                }
            }

        case .assistant:
            // True Dot editorial layout: assistant replies render directly on the luminous canvas without white boxes.
            VStack(alignment: .leading, spacing: 9) {
                if msg.isThinking && msg.text.isEmpty && msg.tools.isEmpty {
                    ThinkingDotsView()
                } else {
                    let anchorActions = msg.tools.filter(\.isAnchorAction)
                    let codeTools = msg.tools.filter { !$0.isAnchorAction }

                    if !anchorActions.isEmpty {
                        anchorReceiptsSection(actions: anchorActions)
                    }

                    if !codeTools.isEmpty {
                        codeToolsSummarySection(msgId: msg.id, tools: codeTools)
                    }

                    if !msg.text.isEmpty {
                        markdownDocumentView(msgId: msg.id, raw: msg.text)
                    } else if msg.isStreaming {
                        ThinkingDotsView()
                    }

                    if msg.isStopped {
                        Text("已停止生成")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.tertiary)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func anchorReceiptsSection(actions: [ToolActivity]) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(actions) { action in
                let actionTitle = action.anchorReceipt?.actionTitle ?? action.summary
                let targetTag = action.anchorReceipt?.target ?? ""
                let detail = action.anchorReceipt?.detail ?? action.detail

                HStack(alignment: .center, spacing: 7) {
                    if action.isRunning {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Circle()
                            .fill(action.isError ? AnchorPalette.urgent : AnchorPalette.accent)
                            .frame(width: 5.5, height: 5.5)
                    }
                    Text(actionTitle)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(action.isError ? AnchorPalette.urgent : .primary)
                        .lineLimit(1)
                    if !targetTag.isEmpty {
                        Text(targetTag)
                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                Capsule().fill(Color.primary.opacity(colorScheme == .dark ? 0.08 : 0.055))
                            )
                            .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    if !detail.isEmpty {
                        Text(detail)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6.5)
                .background {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(
                            action.isError
                                ? AnchorPalette.urgent.opacity(0.08)
                                : AnchorPalette.accent.opacity(colorScheme == .dark ? 0.13 : 0.055)
                        )
                }
            }
        }
    }

    @ViewBuilder
    private func codeToolsSummarySection(msgId: String, tools: [ToolActivity]) -> some View {
        let isExpanded = expandedToolIds.contains(msgId)
        let runningTool = tools.last(where: \.isRunning)
        let label: String = if let runningTool {
            runningTool.summary
        } else if tools.count == 1, let only = tools.first {
            only.summary
        } else {
            "已执行 \(tools.count) 项工具"
        }

        VStack(alignment: .leading, spacing: 5) {
            Button {
                if isExpanded {
                    expandedToolIds.remove(msgId)
                } else {
                    expandedToolIds.insert(msgId)
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                    if runningTool != nil {
                        ProgressView()
                            .controlSize(.mini)
                    }
                    Text(label)
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                }
                .foregroundStyle(.secondary)
                .padding(.vertical, 2)
            }
            .buttonStyle(.plain)

            if isExpanded {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(tools) { tool in
                        HStack(alignment: .top, spacing: 6) {
                            Text(tool.isError ? "×" : (tool.isRunning ? "…" : "✓"))
                                .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                .foregroundStyle(tool.isError ? AnchorPalette.urgent : .secondary)
                            Text(tool.detail.isEmpty ? tool.toolName : tool.detail)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                                .textSelection(.enabled)
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color.primary.opacity(0.035))
                )
            }
        }
    }

    @ViewBuilder
    private func markdownDocumentView(msgId: String, raw: String) -> some View {
        let blocks = MarkdownBlockParser.parse(raw)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { idx, block in
                switch block {
                case .heading(let level, let text):
                    inlineMarkdownText(text)
                        .font(.system(size: level == 1 ? 16 : (level == 2 ? 15 : 14), weight: .semibold))
                        .tracking(level <= 2 ? -0.2 : -0.1)
                        .foregroundStyle(.primary)
                        .padding(.top, idx == 0 ? 0 : 4)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)

                case .paragraph(let text):
                    inlineMarkdownText(text)
                        .font(.system(size: 13.8, weight: .regular))
                        .foregroundStyle(.primary)
                        .lineSpacing(4.5)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)

                case .bulletList(let items):
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text("•")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(.secondary)
                                inlineMarkdownText(item)
                                    .font(.system(size: 13.8, weight: .regular))
                                    .foregroundStyle(.primary)
                                    .lineSpacing(4)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                        }
                    }

                case .orderedList(let items):
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                            HStack(alignment: .firstTextBaseline, spacing: 7) {
                                Text("\(item.number).")
                                    .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                                    .foregroundStyle(.secondary)
                                    .frame(minWidth: 16, alignment: .trailing)
                                inlineMarkdownText(item.text)
                                    .font(.system(size: 13.8, weight: .regular))
                                    .foregroundStyle(.primary)
                                    .lineSpacing(4)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                        }
                    }

                case .blockquote(let text):
                    HStack(alignment: .top, spacing: 10) {
                        RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                            .fill(Color.primary.opacity(0.20))
                            .frame(width: 2.5)
                        inlineMarkdownText(text)
                            .font(.system(size: 13.2))
                            .foregroundStyle(.secondary)
                            .lineSpacing(3.5)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    .padding(.vertical, 2)

                case .codeBlock(let language, let code):
                    let blockKey = "\(msgId):code:\(idx)"
                    VStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Text(language?.isEmpty == false ? language! : "代码")
                                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button {
                                copyCodeBlock(code, key: blockKey)
                            } label: {
                                HStack(spacing: 3.5) {
                                    Image(systemName: copiedBlockKey == blockKey ? "checkmark" : "doc.on.doc")
                                        .font(.system(size: 9.5, weight: .semibold))
                                    Text(copiedBlockKey == blockKey ? "已复制" : "复制")
                                        .font(.system(size: 10.5, weight: .medium))
                                }
                                .foregroundStyle(copiedBlockKey == blockKey ? AnchorPalette.online : .secondary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(Capsule().fill(Color.primary.opacity(0.05)))
                            }
                            .buttonStyle(TactilePressButtonStyle())
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.primary.opacity(0.03))

                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(code)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(.primary)
                                .lineSpacing(3)
                                .textSelection(.enabled)
                                .padding(10)
                        }
                    }
                    .background(
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .fill(colorScheme == .dark ? Color.black.opacity(0.28) : Color.black.opacity(0.032))
                            .overlay {
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .strokeBorder(AnchorPalette.hairlineBorder(for: colorScheme), lineWidth: 0.6)
                            }
                    )

                case .divider:
                    Divider()
                        .padding(.vertical, 4)
                }
            }
        }
    }

    private func inlineMarkdownText(_ raw: String) -> Text {
        if let attributed = try? AttributedString(
            markdown: raw,
            options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            return Text(attributed)
        }
        return Text(raw)
    }

    private func copyCodeBlock(_ code: String, key: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(code, forType: .string)
        copiedBlockKey = key
        copyResetTask?.cancel()
        copyResetTask = Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled else { return }
            if copiedBlockKey == key {
                copiedBlockKey = nil
            }
        }
    }

    private var scopedUnavailableWorkspaces: [(String, String)] {
        store.workspaces.compactMap { entry -> (String, String)? in
            if case .unavailable(let id, _, let code, let message) = entry {
                let isSelected = store.selectedWorkspaceId == id
                if !isSelected && store.activeWorkspace != nil {
                    return nil
                }
                let friendly = AnchorClientFault(code: code, message: message).userFriendlyMessage
                return (id, friendly)
            }
            return nil
        }
    }

    @ViewBuilder
    private var unavailableWorkspaceBanners: some View {
        if !scopedUnavailableWorkspaces.isEmpty {
            VStack(spacing: 6) {
                ForEach(scopedUnavailableWorkspaces, id: \.0) { wsId, message in
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(AnchorPalette.warning)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("工作区 \(wsId) 暂时无法打开")
                                .font(.system(size: 12, weight: .semibold))
                            Text(message)
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(10)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(AnchorPalette.warning.opacity(0.10))
                    )
                }
            }
        }
    }

    private func connectionSetupCard(
        title: String,
        detail: String,
        buttonLabel: String,
        action: @escaping () -> Void
    ) -> some View {
        VStack(alignment: .leading, spacing: 11) {
            Text(title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.primary)
            Text(detail)
                .font(.system(size: 13))
                .foregroundStyle(.secondary)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
            Button(action: action) {
                HStack(spacing: 6) {
                    if isConnectingService {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(.white)
                    }
                    Text(isConnectingService ? "正在连接…" : buttonLabel)
                        .font(.system(size: 12.5, weight: .semibold))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(Capsule().fill(isConnectingService ? AnchorPalette.accent.opacity(0.65) : AnchorPalette.accent))
            }
            .buttonStyle(TactilePressButtonStyle())
            .disabled(isConnectingService)

            if let error = store.errorBanner, !isConnectingService {
                Text(error)
                    .font(.system(size: 12))
                    .foregroundStyle(AnchorPalette.urgent)
                    .lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 18)
        .padding(.top, PanelMetrics.headerReservedHeight + 24)
        .padding(.bottom, PanelMetrics.composerReservedHeight + 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct TeamNowSheetView: View {
    @Bindable var store: AnchorStore
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var wakingMateKey: String?
    @State private var wakeMessage: String = ""
    @State private var reopeningDeliverKey: String?
    @State private var reopenReason: String = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack {
                Text("团队")
                    .font(.system(size: 14, weight: .semibold))
                Spacer()
                Button("收起") {
                    withAnimation(reduceMotion ? .easeOut(duration: 0.16) : AnchorCurves.easeOut(duration: 0.18)) {
                        store.isNowDrawerOpen = false
                    }
                }
                .buttonStyle(TactilePressButtonStyle())
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(Capsule().fill(Color.primary.opacity(0.06)))
            }

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 12) {
                    if store.readyWorkspaces.isEmpty {
                        Text("暂无已注册工作区")
                            .font(.system(size: 12.5))
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(store.readyWorkspaces) { ws in
                            workspaceSection(ws)
                        }
                    }
                }
            }
        }
        .padding(14)
        .background {
            RoundedRectangle(cornerRadius: AnchorPalette.cardCornerRadius, style: .continuous)
                .fill(AnchorPalette.surfaceCardFill(for: colorScheme))
                .overlay {
                    RoundedRectangle(cornerRadius: AnchorPalette.cardCornerRadius, style: .continuous)
                        .strokeBorder(AnchorPalette.hairlineBorder(for: colorScheme), lineWidth: 0.75)
                }
                .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.36 : 0.12), radius: 18, x: 0, y: 8)
        }
    }

    private func workspaceSection(_ ws: WorkspaceSnapshot) -> some View {
        let fmState = store.ownership(for: ws)
        let fmLiveTag: String? = switch fmState {
        case .terminalBusy: "忙碌"
        case .starting: "启动中"
        case .dotOwned, .terminalIdle, .offline: nil
        }

        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Text(ws.workspaceId)
                    .font(.system(size: 12, weight: .semibold))
                if ws.inbox.count > 0 {
                    Text("\(ws.inbox.count) 待批")
                        .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                        .foregroundStyle(AnchorPalette.warning)
                }
                Spacer()
                if ws.waitingCount > 0 {
                    Text("等待 \(ws.waitingCount)")
                        .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 8) {
                StatusDot(
                    color: fmState.isTerminalBusy
                        ? AnchorPalette.busy
                        : (fmState.isDotOwned || fmState.isTerminalIdle ? AnchorPalette.online : AnchorPalette.muted)
                )
                Text("Firstmate")
                    .font(.system(size: 12.5, weight: .semibold))
                if let fmLiveTag {
                    Text(fmLiveTag)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(fmState.isTerminalBusy ? AnchorPalette.busy : .secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(
                            Capsule().fill(
                                fmState.isTerminalBusy
                                    ? AnchorPalette.busy.opacity(0.12)
                                    : Color.primary.opacity(0.06)
                            )
                        )
                }
                Spacer()
                if let preset = store.activePresetId(for: ws.workspaceId) {
                    Text(preset)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(Color.primary.opacity(0.038)))

            ForEach(ws.mates) { mate in
                let wakeKey = "\(ws.workspaceId):\(mate.mateId)"
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        StatusDot(color: AnchorPalette.presenceColor(for: mate.presence.status))
                        Text(mate.mateId)
                            .font(.system(size: 12.5, weight: .semibold))
                        if let host = mate.assignment?.host {
                            Text(host.shortName)
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(Capsule().fill(Color.primary.opacity(0.06)))
                        }
                        Spacer()
                        Text(mate.presence.status.displayLabel)
                            .font(.system(size: 10.5))
                            .foregroundStyle(.secondary)
                        Button(wakingMateKey == wakeKey ? "取消" : "唤醒") {
                            wakeMessage = ""
                            wakingMateKey = (wakingMateKey == wakeKey) ? nil : wakeKey
                        }
                        .buttonStyle(TactilePressButtonStyle())
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(AnchorPalette.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(AnchorPalette.accent.opacity(0.10)))
                    }
                    Text(mate.activeTrack?.summary ?? mate.activeTrack?.title ?? mate.mandate)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(2)

                    if wakingMateKey == wakeKey {
                        HStack(spacing: 6) {
                            TextField("给 @\(mate.mateId) 发一条唤醒说明…", text: $wakeMessage)
                                .textFieldStyle(.plain)
                                .font(.system(size: 12))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.05)))
                            Button("发送") {
                                let msg = wakeMessage
                                Task {
                                    if await store.wakeMate(workspaceId: ws.workspaceId, mateId: mate.mateId, message: msg) {
                                        wakingMateKey = nil
                                        wakeMessage = ""
                                    }
                                }
                            }
                            .buttonStyle(TactilePressButtonStyle())
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(AnchorPalette.accent))
                            .disabled(!TextFormatting.isWithinWireBudget(wakeMessage) || store.isSubmittingAction)
                        }
                        .padding(.top, 2)
                    }
                }
                .padding(9)
                .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(Color.primary.opacity(0.038)))
            }

            if !ws.settledDelivers.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    Text("近期已处理的交付")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .padding(.top, 2)
                    ForEach(ws.settledDelivers.prefix(3)) { deliver in
                        let key = "\(ws.workspaceId):\(deliver.deliverId)"
                        VStack(alignment: .leading, spacing: 5) {
                            HStack(spacing: 6) {
                                Text(deliver.verdictLabel)
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(deliver.verdictLabel == "已验收" ? AnchorPalette.online : AnchorPalette.urgent)
                                Text(deliver.mateId)
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                Text(deliver.trackId)
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 5.5)
                                    .padding(.vertical, 1.5)
                                    .background(Capsule().fill(Color.primary.opacity(0.055)))
                                    .lineLimit(1)
                                Spacer()
                                Button("重开") {
                                    reopenReason = ""
                                    reopeningDeliverKey = (reopeningDeliverKey == key) ? nil : key
                                }
                                .buttonStyle(TactilePressButtonStyle())
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(AnchorPalette.accent)
                            }
                            Text(TextFormatting.singleLine(deliver.body))
                                .font(.system(size: 11.5))
                                .lineLimit(2)
                            if reopeningDeliverKey == key {
                                HStack(spacing: 6) {
                                    TextField("重开原因…", text: $reopenReason)
                                        .textFieldStyle(.plain)
                                        .font(.system(size: 12))
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 5)
                                        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.05)))
                                    Button("确认") {
                                        let reason = reopenReason
                                        Task {
                                            if await store.reopenDeliver(workspaceId: ws.workspaceId, deliverId: deliver.deliverId, reason: reason) {
                                                reopeningDeliverKey = nil
                                                reopenReason = ""
                                            }
                                        }
                                    }
                                    .buttonStyle(TactilePressButtonStyle())
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(Capsule().fill(AnchorPalette.accent))
                                    .disabled(!TextFormatting.isWithinWireBudget(reopenReason) || store.isSubmittingAction)
                                }
                            }
                        }
                        .padding(8)
                        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.primary.opacity(0.032)))
                    }
                }
            }
        }
    }
}
