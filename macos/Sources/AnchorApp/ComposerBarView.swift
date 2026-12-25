import AnchorCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

struct ComposerBarView: View {
    @Bindable var store: AnchorStore
    var isFocused: FocusState<Bool>.Binding

    @Environment(\.colorScheme) private var colorScheme

    private var isDisabled: Bool {
        !store.connectionState.isConnected
            || store.activeWorkspace == nil
            || store.activeOwnership.isTerminalBusy
    }

    private var hasContent: Bool {
        !store.composerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !store.composerAttachments.isEmpty
    }

    private var canSend: Bool {
        !isDisabled && hasContent
    }

    private var placeholderText: String {
        if !store.connectionState.isConnected {
            return "连接 Anchor 后即可对话…"
        }
        if store.activeOwnership.isTerminalBusy {
            return "终端执行中，审批卡片仍可处理…"
        }
        guard let ws = store.activeWorkspace else {
            return "暂无可用工作区…"
        }
        return "发给 \(ws.workspaceId) Firstmate…"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !store.composerAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(store.composerAttachments) { item in
                            HStack(spacing: 5) {
                                Image(systemName: item.isImage ? "photo" : "doc")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(.secondary)
                                Text(item.fileName)
                                    .font(.system(size: 11.5))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .frame(maxWidth: 140)
                                Button {
                                    store.removeAttachment(id: item.id)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 9, weight: .bold))
                                        .foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(Color.primary.opacity(0.055))
                            )
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.top, 8)
                    .padding(.bottom, 2)
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                Button {
                    pickAttachment()
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 28, height: 28)
                        .background(Circle().fill(Color.primary.opacity(0.001)))
                }
                .buttonStyle(TactilePressButtonStyle(scale: 0.97))
                .disabled(isDisabled)
                .help("附加图片或文件")

                TextField(placeholderText, text: $store.composerDraft, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13.8, weight: .regular))
                    .lineLimit(1...5)
                    .focused(isFocused)
                    .disabled(isDisabled)
                    .padding(.vertical, 5)
                    .onSubmit {
                        guard canSend else { return }
                        Task {
                            await store.sendChatMessage()
                        }
                    }
                    .accessibilityLabel("与 Firstmate 对话")

                actionButton
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
        }
        .background {
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .fill(
                    colorScheme == .dark
                        ? Color.white.opacity(isFocused.wrappedValue ? 0.11 : 0.08)
                        : Color.white.opacity(isFocused.wrappedValue ? 0.98 : 0.92)
                )
                .overlay {
                    RoundedRectangle(cornerRadius: 22, style: .continuous)
                        .strokeBorder(
                            isFocused.wrappedValue
                                ? Color.primary.opacity(colorScheme == .dark ? 0.28 : 0.18)
                                : AnchorPalette.hairlineBorder(for: colorScheme),
                            lineWidth: isFocused.wrappedValue ? 1.0 : 0.75
                        )
                }
                .shadow(
                    color: Color.black.opacity(colorScheme == .dark ? 0.22 : 0.05),
                    radius: 8,
                    x: 0,
                    y: 2
                )
        }
    }

    @ViewBuilder
    private var actionButton: some View {
        if store.isActiveWorkspaceStreaming {
            Button {
                Task { await store.abortActiveChat() }
            } label: {
                Image(systemName: "stop.fill")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(colorScheme == .dark ? .black : .white)
                    .frame(width: 28, height: 28)
                    .background(Circle().fill(Color.primary))
            }
            .buttonStyle(TactilePressButtonStyle(scale: 0.97))
            .help("停止生成")
        } else {
            Button {
                guard canSend else { return }
                Task {
                    await store.sendChatMessage()
                }
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(canSend ? (colorScheme == .dark ? .black : .white) : Color.secondary.opacity(0.6))
                    .frame(width: 28, height: 28)
                    .background(
                        Circle()
                            .fill(canSend ? Color.primary : Color.primary.opacity(0.08))
                    )
            }
            .buttonStyle(TactilePressButtonStyle(scale: 0.97))
            .disabled(!canSend)
            .help("发送消息（↩）")
        }
    }

    private func pickAttachment() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowedContentTypes = [.image, .plainText, .sourceCode, .json, .pdf, .data]
        guard panel.runModal() == .OK, let url = panel.url else { return }

        let ext = url.pathExtension.lowercased()
        let imageMimes: [String: String] = [
            "png": "image/png",
            "jpg": "image/jpeg",
            "jpeg": "image/jpeg",
            "webp": "image/webp",
            "gif": "image/gif",
        ]
        if let mime = imageMimes[ext] {
            Task {
                let result = await Task.detached(priority: .userInitiated) { () -> (base64: String?, oversized: Bool) in
                    if let fileSize = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                       fileSize > 8_000_000
                    {
                        return (nil, true)
                    }
                    guard let data = try? Data(contentsOf: url) else {
                        return (nil, false)
                    }
                    guard data.count <= 8_000_000 else {
                        return (nil, true)
                    }
                    return (data.base64EncodedString(), false)
                }.value

                if let base64 = result.base64 {
                    store.addAttachment(
                        ChatAttachment(
                            fileName: url.lastPathComponent,
                            filePath: url.path,
                            mimeType: mime,
                            base64ImageData: base64
                        )
                    )
                } else {
                    store.addAttachment(
                        ChatAttachment(
                            fileName: url.lastPathComponent,
                            filePath: url.path
                        )
                    )
                    if result.oversized {
                        store.setErrorBanner("图片超过 8 MB，已改为文件路径引用")
                    }
                }
            }
        } else {
            store.addAttachment(
                ChatAttachment(
                    fileName: url.lastPathComponent,
                    filePath: url.path
                )
            )
        }
    }
}
