import Foundation
import Observation
import os

private struct CachedSessionFileStamp: Equatable, Sendable {
    let path: String
    let mtimeNs: Int64
    let size: Int64
}

@Observable
@MainActor
public final class AnchorStore {
    public private(set) var connectionState: ConnectionState = .connecting
    public private(set) var workspaces: [WorkspaceEntryState] = []
    public private(set) var activeToasts: [NudgeToastItem] = []
    public private(set) var isSubmittingAction: Bool = false
    public private(set) var feedbackBanner: String?
    public private(set) var errorBanner: String?
    public private(set) var needsServiceRestartWorkspaces: Set<String> = []

    public private(set) var hostConfig: SurfaceHostConfig = SurfaceHostConfig()
    public private(set) var messagesByWorkspace: [String: [ChatMessage]] = [:]
    public private(set) var isStreamingByWorkspace: [String: Bool] = [:]
    public private(set) var activeSessionFileByWorkspace: [String: String] = [:]
    public private(set) var activeModelLabelByWorkspace: [String: String] = [:]
    public private(set) var startingWorkspaces: Set<String> = []

    public var selectedWorkspaceId: String? {
        didSet {
            preferences.selectedWorkspaceId = selectedWorkspaceId
            hydrateMessagesIfNeeded(for: activeWorkspace)
        }
    }

    public var composerDraft: String = ""
    public var composerAttachments: [ChatAttachment] = []

    public var isIdentityMenuOpen: Bool = false
    public var isDecisionDeckExpanded: Bool = false
    public var focusedCardId: String?
    public var isNowDrawerOpen: Bool = false
    public var isSettingsOpen: Bool = false
    public var isWindowActive: Bool = false {
        didSet {
            if isWindowActive && !activeToasts.isEmpty {
                activeToasts.removeAll()
            }
        }
    }

    private let discovery: LoopbackDiscovery
    private let transport: any AnchorClientTransport
    private let piLauncher: any PiRuntimeLaunching
    private let configDir: URL
    private let leaseVerificationIntervalNs: UInt64
    public let preferences: AppPreferences
    private let logger = Logger(subsystem: "dev.sayori.anchor", category: "AnchorStore")

    private var activeEndpoint: LoopbackEndpoint?
    private var monitorTask: Task<Void, Never>?
    private var bannerClearTask: Task<Void, Never>?

    private var rpcSessionsByWorkspace: [String: any PiRpcSessionControlling] = [:]
    private var rpcEventTasksByWorkspace: [String: Task<Void, Never>] = [:]
    private var leaseVerifyTasksByWorkspace: [String: Task<Void, Never>] = [:]
    private var inFlightLaunchTasks: [String: Task<any PiRpcSessionControlling, Error>] = [:]
    private var localHolderIdByWorkspace: [String: String] = [:]
    private var preLaunchLeaseGenByWorkspace: [String: Int] = [:]
    private var observedOwnLeaseWorkspaces: Set<String> = []
    private var hydratedFileStampByWorkspace: [String: CachedSessionFileStamp] = [:]
    private var hydrationTasksByWorkspace: [String: Task<Void, Never>] = [:]
    private var activeAssistantMessageIdByWorkspace: [String: String] = [:]
    private var activeTextBlocksByWorkspace: [String: [Int: String]] = [:]

    public init(
        discovery: LoopbackDiscovery = LoopbackDiscovery(runtimeDir: LoopbackDiscovery.defaultRuntimeDir()),
        transport: any AnchorClientTransport,
        piLauncher: any PiRuntimeLaunching = LivePiRuntimeLauncher(),
        configDir: URL = PiPresetLoader.defaultConfigDir(),
        preferences: AppPreferences = AppPreferences(),
        leaseVerificationIntervalNs: UInt64 = 350_000_000
    ) {
        self.discovery = discovery
        self.transport = transport
        self.piLauncher = piLauncher
        self.configDir = configDir
        self.preferences = preferences
        self.leaseVerificationIntervalNs = leaseVerificationIntervalNs
        self.selectedWorkspaceId = preferences.selectedWorkspaceId
        self.hostConfig = PiPresetLoader.load(configDir: configDir)
    }

    public var hasActivePiSessions: Bool {
        !rpcSessionsByWorkspace.isEmpty || !inFlightLaunchTasks.isEmpty
    }

    public var needsServiceRestart: Bool {
        guard let wsId = activeWorkspace?.workspaceId else {
            return !needsServiceRestartWorkspaces.isEmpty
        }
        return needsServiceRestartWorkspaces.contains(wsId)
    }

    public var readyWorkspaces: [WorkspaceSnapshot] {
        workspaces.compactMap(\.readySnapshot)
    }

    public var activeWorkspace: WorkspaceSnapshot? {
        if let selectedWorkspaceId,
           let matched = readyWorkspaces.first(where: { $0.workspaceId == selectedWorkspaceId })
        {
            return matched
        }
        return readyWorkspaces.first
    }

    public var allInboxCards: [InboxCard] {
        let cards = readyWorkspaces.flatMap(\.inbox)
        return InboxPrioritySorter.sort(cards)
    }

    /// Prioritizes current workspace Crew cards first while keeping all workspaces immediately actionable.
    public var scopedInboxCards: [InboxCard] {
        guard let activeId = activeWorkspace?.workspaceId else {
            return allInboxCards
        }
        let current = allInboxCards.filter { $0.workspaceId == activeId }
        let others = allInboxCards.filter { $0.workspaceId != activeId }
        return current + others
    }

    public var totalInboxCount: Int {
        allInboxCards.count
    }

    public var activeMateCount: Int {
        readyWorkspaces.reduce(0) { acc, ws in
            acc + ws.mates.filter { $0.presence.status == .online || $0.presence.status == .busy }.count
        }
    }

    public var hasUrgentInbox: Bool {
        allInboxCards.contains(where: \.isUrgent)
    }

    public var activeMessages: [ChatMessage] {
        guard let wsId = activeWorkspace?.workspaceId else { return [] }
        return messagesByWorkspace[wsId] ?? []
    }

    public var isActiveWorkspaceStreaming: Bool {
        guard let wsId = activeWorkspace?.workspaceId else { return false }
        return isStreamingByWorkspace[wsId] ?? false
    }

    public var activeOwnership: FirstmateOwnershipState {
        guard let ws = activeWorkspace else { return .offline }
        return ownership(for: ws)
    }

    public func ownership(for ws: WorkspaceSnapshot) -> FirstmateOwnershipState {
        let wsId = ws.workspaceId
        return FirstmateOwnershipResolver.resolve(
            lease: ws.firstmateLease,
            presence: ws.firstmatePresence,
            localHolderId: localHolderIdByWorkspace[wsId],
            localSessionFile: activeSessionFileByWorkspace[wsId],
            isLocalStarting: startingWorkspaces.contains(wsId) || inFlightLaunchTasks[wsId] != nil,
            isLocalRunning: rpcSessionsByWorkspace[wsId] != nil
        )
    }

    public func activePresetId(for workspaceId: String) -> String? {
        if let override = preferences.presetOverride(for: workspaceId),
           hostConfig.piPresets.contains(where: { $0.id == override })
        {
            return override
        }
        if let defaultId = hostConfig.defaultFirstmatePreset,
           hostConfig.piPresets.contains(where: { $0.id == defaultId })
        {
            return defaultId
        }
        return hostConfig.piPresets.first?.id
    }

    public func activePresetOption(for workspaceId: String) -> PiPresetOption? {
        guard let id = activePresetId(for: workspaceId) else { return nil }
        return hostConfig.piPresets.first(where: { $0.id == id })
    }

    public func reloadHostConfigAsync() async {
        let dir = configDir
        let loaded = await Task.detached(priority: .utility) {
            PiPresetLoader.load(configDir: dir)
        }.value
        hostConfig = loaded
    }

    public func setErrorBanner(_ message: String?) {
        errorBanner = message
    }

    public func start() {
        guard monitorTask == nil else { return }
        monitorTask = Task { [weak self] in
            await self?.reloadHostConfigAsync()
            await self?.runConnectionLoop()
        }
    }

    public func stop() {
        monitorTask?.cancel()
        monitorTask = nil
        bannerClearTask?.cancel()
        bannerClearTask = nil
        for task in hydrationTasksByWorkspace.values {
            task.cancel()
        }
        hydrationTasksByWorkspace.removeAll()
        Task { [weak self] in
            await self?.shutdownAllPiSessions()
        }
    }

    public func shutdownAllPiSessions() async {
        let pendingLaunches = Array(inFlightLaunchTasks.values)
        inFlightLaunchTasks.removeAll()
        startingWorkspaces.removeAll()
        for task in pendingLaunches {
            task.cancel()
        }
        for task in pendingLaunches {
            _ = try? await task.value
        }

        for task in leaseVerifyTasksByWorkspace.values {
            task.cancel()
        }
        leaseVerifyTasksByWorkspace.removeAll()

        for task in rpcEventTasksByWorkspace.values {
            task.cancel()
        }
        rpcEventTasksByWorkspace.removeAll()

        let sessions = Array(rpcSessionsByWorkspace.values)
        rpcSessionsByWorkspace.removeAll()
        localHolderIdByWorkspace.removeAll()
        preLaunchLeaseGenByWorkspace.removeAll()
        observedOwnLeaseWorkspaces.removeAll()
        isStreamingByWorkspace.removeAll()
        activeAssistantMessageIdByWorkspace.removeAll()
        activeTextBlocksByWorkspace.removeAll()
        needsServiceRestartWorkspaces.removeAll()

        await withTaskGroup(of: Void.self) { group in
            for session in sessions {
                group.addTask {
                    await session.shutdownGracefully()
                }
            }
        }
    }

    public func refreshNow() async {
        await reloadHostConfigAsync()
        guard let endpoint = activeEndpoint else {
            await probeAndSyncOnce()
            return
        }
        do {
            try await syncOverview(endpoint: endpoint)
        } catch {
            logger.error("Refresh failed: \(error.localizedDescription, privacy: .public)")
            errorBanner = friendlyError(error)
        }
    }

    @discardableResult
    public func probeAndSyncOnce() async -> Bool {
        let discovery = self.discovery
        let probeResult = await Task.detached(priority: .utility) {
            discovery.probe()
        }.value

        switch probeResult {
        case .ready(let endpoint):
            let daemonChanged = activeEndpoint?.pid != endpoint.pid
            activeEndpoint = endpoint
            if daemonChanged {
                needsServiceRestartWorkspaces.removeAll()
            }
            do {
                try await syncOverview(endpoint: endpoint)
                connectionState = .connected(daemonPid: endpoint.pid, port: endpoint.port)
                errorBanner = nil
                return true
            } catch {
                activeEndpoint = nil
                connectionState = .error(friendlyError(error))
                return false
            }
        case .daemonRunningWithoutLoopback(let socketPath):
            activeEndpoint = nil
            connectionState = .loopbackDisabled(socketPath: socketPath)
            return false
        case .daemonOffline(let runtimeDir):
            activeEndpoint = nil
            connectionState = .daemonOffline(runtimeDir: runtimeDir)
            return false
        case .invalidDescriptor:
            activeEndpoint = nil
            connectionState = .error("本地连接信息已失效，请重新连接")
            return false
        }
    }

    /// Opens the cross-workspace approval overlay directly onto the toast's card without switching the active chat workspace.
    public func openCardFromToast(_ toast: NudgeToastItem) {
        dismissToast(id: toast.id)
        isIdentityMenuOpen = false
        isNowDrawerOpen = false
        isSettingsOpen = false
        guard !scopedInboxCards.isEmpty else { return }
        isDecisionDeckExpanded = true
        if let cardId = toast.targetCardId,
           scopedInboxCards.contains(where: { $0.id == cardId })
        {
            focusedCardId = cardId
        } else if let wsCard = scopedInboxCards.first(where: { $0.workspaceId == toast.workspaceId }) {
            focusedCardId = wsCard.id
        } else {
            focusedCardId = scopedInboxCards.first?.id
        }
    }

    public func dismissToast(id: String) {
        activeToasts.removeAll(where: { $0.id == id })
    }

    public func selectWorkspace(_ workspaceId: String?) {
        selectedWorkspaceId = workspaceId
        isIdentityMenuOpen = false
    }

    public func addAttachment(_ attachment: ChatAttachment) {
        guard composerAttachments.count < 4 else { return }
        if !composerAttachments.contains(where: { $0.filePath == attachment.filePath }) {
            composerAttachments.append(attachment)
        }
    }

    public func removeAttachment(id: String) {
        composerAttachments.removeAll(where: { $0.id == id })
    }

    public func sendChatMessage() async {
        guard let ws = activeWorkspace else {
            errorBanner = "当前没有可用工作区"
            return
        }
        let trimmed = composerDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachments = composerAttachments
        guard !trimmed.isEmpty || !attachments.isEmpty else { return }

        let currentOwnership = ownership(for: ws)
        if currentOwnership.isTerminalBusy {
            errorBanner = "Firstmate 正在终端执行中，请先去终端查看或稍后再发"
            return
        }

        let wsId = ws.workspaceId
        let needsTakeover = currentOwnership.isTerminalIdle
        let takeoverSessionFile = currentOwnership.knownSessionFile

        composerDraft = ""
        composerAttachments = []
        errorBanner = nil

        let imageAttachments = attachments.filter(\.isImage)
        let fileAttachments = attachments.filter { !$0.isImage }
        var finalPrompt = trimmed
        if !fileAttachments.isEmpty {
            let fileRefs = fileAttachments.map { "@\($0.filePath)" }.joined(separator: " ")
            finalPrompt = finalPrompt.isEmpty ? "请查看文件 \(fileRefs)" : "\(finalPrompt)\n\n\(fileRefs)"
        }
        if finalPrompt.isEmpty {
            finalPrompt = "请看附带的图片"
        }

        var appendedUserMessageId: String?
        var didStartTurn = false
        do {
            // Silently take over when offline or terminal is idle — zero takeover banners or noisy system pills.
            let session = try await ensureLocalPiSession(
                for: ws,
                forceTakeover: needsTakeover,
                explicitSessionFile: takeoverSessionFile
            )

            let userBubble = ChatMessage(
                role: .user,
                text: trimmed.isEmpty ? "请看附件" : trimmed,
                attachmentNames: attachments.map(\.fileName)
            )
            appendMessage(userBubble, workspaceId: wsId)
            appendedUserMessageId = userBubble.id

            if isStreamingByWorkspace[wsId] == true {
                let disposition = try await session.prompt(
                    message: finalPrompt,
                    images: imageAttachments,
                    streamingBehavior: .followUp
                )
                if disposition == .queued {
                    showTransientFeedback("已加入排队，本轮结束后自动续接")
                }
                return
            }

            let assistantPlaceholder = ChatMessage(
                role: .assistant,
                text: "",
                isThinking: true,
                isStreaming: true
            )
            appendMessage(assistantPlaceholder, workspaceId: wsId)
            activeAssistantMessageIdByWorkspace[wsId] = assistantPlaceholder.id
            activeTextBlocksByWorkspace[wsId] = [:]
            isStreamingByWorkspace[wsId] = true
            didStartTurn = true

            let disposition = try await session.prompt(
                message: finalPrompt,
                images: imageAttachments,
                streamingBehavior: nil
            )
            if disposition == .handled {
                isStreamingByWorkspace[wsId] = false
                removeTrailingEmptyThinkingBubble(workspaceId: wsId)
                activeAssistantMessageIdByWorkspace.removeValue(forKey: wsId)
                activeTextBlocksByWorkspace.removeValue(forKey: wsId)
                showTransientFeedback("命令已执行")
            }
        } catch {
            if didStartTurn {
                isStreamingByWorkspace[wsId] = false
                removeTrailingEmptyThinkingBubble(workspaceId: wsId)
                activeAssistantMessageIdByWorkspace.removeValue(forKey: wsId)
                activeTextBlocksByWorkspace.removeValue(forKey: wsId)
            }
            if let userId = appendedUserMessageId {
                messagesByWorkspace[wsId]?.removeAll(where: { $0.id == userId })
            }
            if composerDraft.isEmpty {
                composerDraft = trimmed
            }
            if composerAttachments.isEmpty && !attachments.isEmpty {
                composerAttachments = attachments
            }
            errorBanner = friendlyError(error)
            logger.error("sendChatMessage failed for \(wsId, privacy: .public): \(error.localizedDescription, privacy: .public)")
        }
    }

    public func abortActiveChat() async {
        guard let wsId = activeWorkspace?.workspaceId,
              let session = rpcSessionsByWorkspace[wsId]
        else { return }
        do {
            try await session.abort()
            markActiveAssistantStopped(workspaceId: wsId)
        } catch {
            logger.warning("Abort failed: \(error.localizedDescription, privacy: .public)")
            markActiveAssistantStopped(workspaceId: wsId)
        }
    }

    public func switchPreset(_ preset: PiPresetOption) async {
        guard let ws = activeWorkspace else { return }
        let wsId = ws.workspaceId
        preferences.setPresetOverride(preset.id, for: wsId)
        isIdentityMenuOpen = false

        if let session = rpcSessionsByWorkspace[wsId] {
            do {
                if let model = preset.model, !model.isEmpty {
                    let resolvedProvider: String?
                    if let explicit = preset.provider, !explicit.isEmpty {
                        resolvedProvider = explicit
                    } else {
                        let available = try await session.getAvailableModels()
                        resolvedProvider = available.first(where: { $0.id == model })?.provider
                    }
                    if let provider = resolvedProvider {
                        try await session.setModel(provider: provider, modelId: model)
                    } else {
                        throw AnchorClientFault(code: "NOT_FOUND", message: "Model provider not found for \(model)")
                    }
                }
                if let thinking = preset.thinkingLevel, !thinking.isEmpty {
                    try await session.setThinkingLevel(thinking)
                }
                activeModelLabelByWorkspace[wsId] = preset.id
                let detail = [preset.model, preset.thinkingLevel].compactMap { $0 }.joined(separator: " ")
                showTransientFeedback(detail.isEmpty ? "已切换至 \(preset.id)" : "已切换至 \(preset.id)（\(detail)）")
            } catch {
                errorBanner = friendlyError(error)
            }
        } else {
            activeModelLabelByWorkspace[wsId] = preset.id
            showTransientFeedback("已选预设 \(preset.id)")
        }
    }

    /// Resolves whether terminal already owns Firstmate (focus it) or whether Dot should
    /// gracefully release its local Pi RPC session and hand the exact `sessionFile` over to terminal.
    public func prepareHandoffToTerminal() async -> TerminalHandoffPlan? {
        guard let ws = activeWorkspace else { return nil }
        let wsId = ws.workspaceId
        isIdentityMenuOpen = false

        let currentOwnership = ownership(for: ws)
        if currentOwnership.isTerminalIdle || currentOwnership.isTerminalBusy {
            return .focusExistingTerminal(workspaceId: wsId)
        }

        if let pendingLaunch = inFlightLaunchTasks.removeValue(forKey: wsId) {
            pendingLaunch.cancel()
            startingWorkspaces.remove(wsId)
            _ = try? await pendingLaunch.value
        }

        var sessionFile = activeSessionFileByWorkspace[wsId]
            ?? ws.firstmateLease?.sessionFile
            ?? preferences.lastSessionFile(for: wsId)

        if let session = rpcSessionsByWorkspace[wsId] {
            if let liveState = try? await session.getState(), let liveFile = liveState.sessionFile {
                sessionFile = liveFile
            }
            if isStreamingByWorkspace[wsId] == true {
                try? await session.abort()
            }
            clearLocalSessionState(workspaceId: wsId)
            await session.shutdownGracefully()
        }

        if let sessionFile {
            preferences.setLastSessionFile(sessionFile, for: wsId)
        }
        showTransientFeedback("已交棒给终端继续")
        return .launchSession(workspaceId: wsId, sessionFile: sessionFile)
    }

    @discardableResult
    public func wakeMate(workspaceId: String, mateId: String, message: String) async -> Bool {
        guard let endpoint = activeEndpoint else { return false }
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard TextFormatting.isWithinWireBudget(trimmed) else {
            errorBanner = "唤醒内容为空或超出长度上限"
            return false
        }

        return await performMutation(successMessage: "已唤醒 @\(mateId)") {
            try await transport.sendMateWake(
                endpoint: endpoint,
                request: MateWakeRequest(workspaceId: workspaceId, mateId: mateId, message: trimmed)
            )
            await self.refreshWorkspace(endpoint: endpoint, workspaceId: workspaceId, rootPath: self.rootPath(for: workspaceId))
        }
    }

    @discardableResult
    public func replyToAsk(card: InboxCard, quote: String, selectedOptionId: String?) async -> Bool {
        guard case .ask(let askId, let version, _, _, _, _) = card.payload,
              let endpoint = activeEndpoint
        else { return false }
        let trimmed = quote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard TextFormatting.isWithinWireBudget(trimmed) else {
            errorBanner = "答复为空或超出长度上限"
            return false
        }

        return await performMutation(successMessage: "已答复审批") {
            try await transport.replyAsk(
                endpoint: endpoint,
                request: AskReplyRequest(
                    workspaceId: card.workspaceId,
                    askId: askId,
                    expectedVersion: version,
                    quote: trimmed,
                    selectedOptionId: selectedOptionId
                )
            )
            await self.refreshWorkspace(endpoint: endpoint, workspaceId: card.workspaceId, rootPath: self.rootPath(for: card.workspaceId))
        }
    }

    @discardableResult
    public func acceptDeliver(card: InboxCard, note: String?, promotedAssumptions: [String]) async -> Bool {
        guard case .deliver(let deliverId, let trackId, _, _, _, _, _) = card.payload,
              let endpoint = activeEndpoint
        else { return false }
        let cleanNote = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        let finalNote = (cleanNote?.isEmpty == false) ? cleanNote : nil
        let msg = promotedAssumptions.isEmpty
            ? "已验收通过"
            : "已验收通过，并晋升 \(promotedAssumptions.count) 条重决定"

        return await performMutation(successMessage: msg) {
            try await transport.acceptDeliver(
                endpoint: endpoint,
                request: DeliverAcceptRequest(
                    workspaceId: card.workspaceId,
                    deliverId: deliverId,
                    trackId: trackId,
                    note: finalNote,
                    promotedAssumptions: promotedAssumptions
                )
            )
            await self.refreshWorkspace(endpoint: endpoint, workspaceId: card.workspaceId, rootPath: self.rootPath(for: card.workspaceId))
        }
    }

    @discardableResult
    public func rejectDeliver(card: InboxCard, reason: String) async -> Bool {
        guard case .deliver(let deliverId, _, _, _, _, _, _) = card.payload,
              let endpoint = activeEndpoint
        else { return false }
        let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        guard TextFormatting.isWithinWireBudget(trimmed) else {
            errorBanner = "请填写退回返工原因"
            return false
        }

        return await performMutation(successMessage: "已退回返工") {
            try await transport.rejectDeliver(
                endpoint: endpoint,
                request: DeliverRejectRequest(
                    workspaceId: card.workspaceId,
                    deliverId: deliverId,
                    reason: trimmed
                )
            )
            await self.refreshWorkspace(endpoint: endpoint, workspaceId: card.workspaceId, rootPath: self.rootPath(for: card.workspaceId))
        }
    }

    @discardableResult
    public func requestDeliverEvidence(card: InboxCard, request: String) async -> Bool {
        guard case .deliver(let deliverId, _, _, _, _, _, _) = card.payload,
              let endpoint = activeEndpoint
        else { return false }
        let trimmed = request.trimmingCharacters(in: .whitespacesAndNewlines)
        guard TextFormatting.isWithinWireBudget(trimmed) else {
            errorBanner = "请填写需要补充的证据说明"
            return false
        }

        return await performMutation(successMessage: "已要求补充证据") {
            try await transport.requestDeliverEvidence(
                endpoint: endpoint,
                request: DeliverEvidenceRequestInput(
                    workspaceId: card.workspaceId,
                    deliverId: deliverId,
                    request: trimmed
                )
            )
            await self.refreshWorkspace(endpoint: endpoint, workspaceId: card.workspaceId, rootPath: self.rootPath(for: card.workspaceId))
        }
    }

    @discardableResult
    public func reopenDeliver(workspaceId: String, deliverId: String, reason: String) async -> Bool {
        guard let endpoint = activeEndpoint else { return false }
        let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        guard TextFormatting.isWithinWireBudget(trimmed) else {
            errorBanner = "请填写重开交付的原因"
            return false
        }

        return await performMutation(successMessage: "已重开交付") {
            try await transport.reopenDeliver(
                endpoint: endpoint,
                request: DeliverReopenRequest(
                    workspaceId: workspaceId,
                    deliverId: deliverId,
                    reason: trimmed
                )
            )
            await self.refreshWorkspace(endpoint: endpoint, workspaceId: workspaceId, rootPath: self.rootPath(for: workspaceId))
        }
    }

    @discardableResult
    public func settleWakeCard(card: InboxCard) async -> Bool {
        let wakeId: String
        let label: String
        switch card.payload {
        case .needsRelay(let id, _, _, _):
            wakeId = id
            label = "已标记接力完成"
        case .unknownCheck(let id, _, _, _):
            wakeId = id
            label = "已核实并消单"
        default:
            return false
        }
        guard let endpoint = activeEndpoint else { return false }

        return await performMutation(successMessage: label) {
            try await transport.markWakeDone(endpoint: endpoint, workspaceId: card.workspaceId, wakeId: wakeId)
            await self.refreshWorkspace(endpoint: endpoint, workspaceId: card.workspaceId, rootPath: self.rootPath(for: card.workspaceId))
        }
    }

    @discardableResult
    public func ackNotice(card: InboxCard) async -> Bool {
        guard case .notice(let noticeId, _, _, _, _) = card.payload,
              let endpoint = activeEndpoint
        else { return false }

        return await performMutation(successMessage: "已确认通知") {
            try await transport.ackNotice(endpoint: endpoint, workspaceId: card.workspaceId, noticeId: noticeId)
            await self.refreshWorkspace(endpoint: endpoint, workspaceId: card.workspaceId, rootPath: self.rootPath(for: card.workspaceId))
        }
    }

    private func ensureLocalPiSession(
        for ws: WorkspaceSnapshot,
        forceTakeover: Bool,
        explicitSessionFile: String?
    ) async throws -> any PiRpcSessionControlling {
        let wsId = ws.workspaceId
        if let existing = rpcSessionsByWorkspace[wsId] {
            return existing
        }
        if let inFlight = inFlightLaunchTasks[wsId] {
            return try await inFlight.value
        }

        let candidateSession = explicitSessionFile
            ?? activeSessionFileByWorkspace[wsId]
            ?? ws.firstmateLease?.sessionFile
            ?? preferences.lastSessionFile(for: wsId)
        let holderId = "anchor-dot-\(wsId)-\(UUID().uuidString.prefix(8).lowercased())"
        let preset = activePresetOption(for: wsId)
        let runtimeDirPath = discovery.runtimeDir.path
        let launcher = self.piLauncher
        let preLaunchLeaseGen = ws.firstmateLease?.leaseGen ?? 0

        startingWorkspaces.insert(wsId)
        let launchTask = Task<any PiRpcSessionControlling, Error> { @MainActor [weak self] in
            defer {
                self?.inFlightLaunchTasks.removeValue(forKey: wsId)
                self?.startingWorkspaces.remove(wsId)
            }

            try Task.checkCancellation()
            let validSessionFile: String? = await Task.detached(priority: .utility) {
                guard let candidateSession, !candidateSession.isEmpty,
                      FileManager.default.fileExists(atPath: candidateSession)
                else {
                    return nil
                }
                return candidateSession
            }.value

            try Task.checkCancellation()
            let launchConfig = PiRpcLaunchConfig(
                workspaceId: wsId,
                workspaceRoot: ws.rootPath,
                holderId: holderId,
                sessionFile: validSessionFile,
                preset: preset,
                forceTakeover: forceTakeover,
                runtimeDir: runtimeDirPath
            )
            let session = try await launcher.launchSession(config: launchConfig)

            if Task.isCancelled {
                await session.shutdownGracefully()
                throw CancellationError()
            }
            guard let self else {
                await session.shutdownGracefully()
                throw CancellationError()
            }

            self.rpcSessionsByWorkspace[wsId] = session
            self.localHolderIdByWorkspace[wsId] = holderId
            self.preLaunchLeaseGenByWorkspace[wsId] = preLaunchLeaseGen
            self.observedOwnLeaseWorkspaces.remove(wsId)
            self.needsServiceRestartWorkspaces.remove(wsId)

            let eventStream = session.events
            self.rpcEventTasksByWorkspace[wsId]?.cancel()
            self.rpcEventTasksByWorkspace[wsId] = Task { [weak self] in
                for await event in eventStream {
                    if Task.isCancelled { break }
                    await self?.handlePiEvent(event, workspaceId: wsId, holderId: holderId)
                }
            }

            if let state = try? await session.getState() {
                if let file = state.sessionFile, !file.isEmpty {
                    self.activeSessionFileByWorkspace[wsId] = file
                    self.preferences.setLastSessionFile(file, for: wsId)
                    if (self.messagesByWorkspace[wsId] ?? []).isEmpty {
                        let snapshot = await Task.detached(priority: .utility) {
                            PiJsonlReader.readActiveBranchSnapshot(atPath: file)
                        }.value
                        if !snapshot.messages.isEmpty {
                            self.messagesByWorkspace[wsId] = snapshot.messages
                            if let stamp = Self.statFile(path: file) {
                                self.hydratedFileStampByWorkspace[wsId] = stamp
                            }
                        } else if let rpcMessages = try? await session.getMessages(), !rpcMessages.isEmpty {
                            self.messagesByWorkspace[wsId] = rpcMessages
                        }
                    }
                }
                if let modelId = state.modelId {
                    self.activeModelLabelByWorkspace[wsId] = preset?.id ?? modelId
                }
            }

            self.scheduleLeaseAcquisitionVerification(
                workspaceId: wsId,
                rootPath: ws.rootPath,
                expectedHolderId: holderId,
                preLaunchLeaseGen: preLaunchLeaseGen
            )
            return session
        }
        inFlightLaunchTasks[wsId] = launchTask
        return try await launchTask.value
    }

    /// Verifies that `anchor-pi` inside the freshly spawned `pi --mode rpc` successfully registered
    /// its Firstmate lease with the Daemon. Detects stale/incompatible Daemons instead of silently drifting.
    private func scheduleLeaseAcquisitionVerification(
        workspaceId: String,
        rootPath: String,
        expectedHolderId: String,
        preLaunchLeaseGen: Int
    ) {
        leaseVerifyTasksByWorkspace[workspaceId]?.cancel()
        let pollIntervalNs = leaseVerificationIntervalNs
        leaseVerifyTasksByWorkspace[workspaceId] = Task { [weak self] in
            for _ in 0..<8 {
                try? await Task.sleep(nanoseconds: pollIntervalNs)
                guard !Task.isCancelled, let self else { return }
                guard self.localHolderIdByWorkspace[workspaceId] == expectedHolderId else { return }
                if self.observedOwnLeaseWorkspaces.contains(workspaceId) {
                    self.needsServiceRestartWorkspaces.remove(workspaceId)
                    return
                }
                if let endpoint = self.activeEndpoint {
                    await self.refreshWorkspace(endpoint: endpoint, workspaceId: workspaceId, rootPath: rootPath)
                    if self.observedOwnLeaseWorkspaces.contains(workspaceId) {
                        self.needsServiceRestartWorkspaces.remove(workspaceId)
                        return
                    }
                }
            }
            guard !Task.isCancelled, let self else { return }
            guard self.localHolderIdByWorkspace[workspaceId] == expectedHolderId,
                  !self.observedOwnLeaseWorkspaces.contains(workspaceId)
            else { return }
            let latestLeaseGen = self.readyWorkspaces
                .first(where: { $0.workspaceId == workspaceId })?
                .firstmateLease?.leaseGen ?? 0
            if latestLeaseGen <= preLaunchLeaseGen {
                self.needsServiceRestartWorkspaces.insert(workspaceId)
                self.logger.warning("Local Pi RPC failed to acquire Firstmate lease for \(workspaceId, privacy: .public); daemon may be outdated.")
            }
        }
    }

    private func handlePiEvent(_ event: PiRpcInboundEvent, workspaceId: String, holderId: String) async {
        guard localHolderIdByWorkspace[workspaceId] == holderId else { return }

        switch event {
        case .agentStart:
            isStreamingByWorkspace[workspaceId] = true
            ensureActiveAssistantBubble(workspaceId: workspaceId)

        case .messageStart(let role):
            guard role == "assistant" else { return }
            ensureActiveAssistantBubble(workspaceId: workspaceId)

        case .textDelta(let contentIndex, let delta):
            guard !delta.isEmpty else { return }
            let msgId = ensureActiveAssistantBubble(workspaceId: workspaceId)
            var blocks = activeTextBlocksByWorkspace[workspaceId] ?? [:]
            blocks[contentIndex, default: ""] += delta
            activeTextBlocksByWorkspace[workspaceId] = blocks
            let joined = blocks.keys.sorted().compactMap { blocks[$0] }.joined(separator: "\n")
            mutateMessage(workspaceId: workspaceId, id: msgId) { msg in
                msg.isThinking = false
                msg.isStreaming = true
                msg.text = joined
            }

        case .textEnd(let contentIndex, let content):
            guard let msgId = activeAssistantMessageIdByWorkspace[workspaceId] else { return }
            if !content.isEmpty {
                var blocks = activeTextBlocksByWorkspace[workspaceId] ?? [:]
                blocks[contentIndex] = content
                activeTextBlocksByWorkspace[workspaceId] = blocks
                let joined = blocks.keys.sorted().compactMap { blocks[$0] }.joined(separator: "\n")
                mutateMessage(workspaceId: workspaceId, id: msgId) { msg in
                    msg.isThinking = false
                    msg.text = joined
                }
            } else {
                mutateMessage(workspaceId: workspaceId, id: msgId) { msg in
                    msg.isThinking = false
                }
            }

        case .toolExecutionStart(let toolCallId, let toolName, let argsSummary, let anchorReceipt):
            let msgId = ensureActiveAssistantBubble(workspaceId: workspaceId)
            let resolvedSummary = anchorReceipt?.headline ?? PiRpcEventDecoder.friendlyToolLabel(toolName: toolName, isRunning: true)
            let resolvedDetail = anchorReceipt?.detail ?? argsSummary
            mutateMessage(workspaceId: workspaceId, id: msgId) { msg in
                msg.isThinking = false
                if let idx = msg.tools.firstIndex(where: { $0.id == toolCallId }) {
                    msg.tools[idx].summary = resolvedSummary
                    msg.tools[idx].detail = resolvedDetail
                    msg.tools[idx].isRunning = true
                    msg.tools[idx].anchorReceipt = anchorReceipt
                } else {
                    msg.tools.append(
                        ToolActivity(
                            id: toolCallId,
                            toolName: toolName,
                            summary: resolvedSummary,
                            detail: resolvedDetail,
                            isRunning: true,
                            anchorReceipt: anchorReceipt
                        )
                    )
                }
            }

        case .toolExecutionEnd(let toolCallId, let toolName, let isError, let durationMs, let resultSummary):
            func applyCompletion(to tool: inout ToolActivity) {
                tool.isRunning = false
                tool.isError = isError
                tool.durationMs = durationMs
                if tool.isAnchorAction {
                    let refined = PiRpcEventDecoder.refineAnchorReceipt(
                        existing: tool.anchorReceipt,
                        toolName: toolName,
                        resultText: resultSummary,
                        isError: isError
                    )
                    tool.anchorReceipt = refined
                    if let refined {
                        tool.summary = refined.headline
                        tool.detail = refined.detail
                    } else {
                        tool.summary = PiRpcEventDecoder.friendlyToolLabel(toolName: toolName, isRunning: false)
                    }
                } else {
                    tool.summary = PiRpcEventDecoder.friendlyToolLabel(toolName: toolName, isRunning: false)
                    if tool.detail.isEmpty || isError, !resultSummary.isEmpty {
                        tool.detail = resultSummary
                    }
                }
            }

            if var list = messagesByWorkspace[workspaceId],
               let msgIdx = list.lastIndex(where: { $0.role == .assistant && $0.tools.contains(where: { $0.id == toolCallId }) }),
               let toolIdx = list[msgIdx].tools.firstIndex(where: { $0.id == toolCallId })
            {
                applyCompletion(to: &list[msgIdx].tools[toolIdx])
                messagesByWorkspace[workspaceId] = list
            } else {
                let msgId = ensureActiveAssistantBubble(workspaceId: workspaceId)
                let refined = PiRpcEventDecoder.refineAnchorReceipt(
                    existing: nil,
                    toolName: toolName,
                    resultText: resultSummary,
                    isError: isError
                )
                mutateMessage(workspaceId: workspaceId, id: msgId) { msg in
                    msg.isThinking = false
                    msg.tools.append(
                        ToolActivity(
                            id: toolCallId,
                            toolName: toolName,
                            summary: refined?.headline ?? PiRpcEventDecoder.friendlyToolLabel(toolName: toolName, isRunning: false),
                            detail: refined?.detail ?? resultSummary,
                            isRunning: false,
                            isError: isError,
                            durationMs: durationMs,
                            anchorReceipt: refined
                        )
                    )
                }
            }

        case .messageEnd(let role, let text, let stopReason, let errorMessage):
            guard role == "assistant" else { return }
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if stopReason == "toolUse", trimmed.isEmpty {
                activeTextBlocksByWorkspace[workspaceId] = [:]
                return
            }
            let msgId = ensureActiveAssistantBubble(workspaceId: workspaceId)
            mutateMessage(workspaceId: workspaceId, id: msgId) { msg in
                msg.isThinking = false
                msg.isStreaming = false
                if !trimmed.isEmpty {
                    msg.text = trimmed
                }
                if stopReason == "aborted" {
                    msg.isStopped = true
                } else if stopReason == "error" {
                    if msg.text.isEmpty {
                        msg.text = "（本轮回复未能完成）"
                    }
                }
            }
            if stopReason == "error" {
                errorBanner = sanitizeRuntimeMessage(errorMessage)
            }
            activeAssistantMessageIdByWorkspace.removeValue(forKey: workspaceId)
            activeTextBlocksByWorkspace.removeValue(forKey: workspaceId)

            if let session = rpcSessionsByWorkspace[workspaceId],
               let state = try? await session.getState(),
               let file = state.sessionFile,
               !file.isEmpty
            {
                activeSessionFileByWorkspace[workspaceId] = file
                preferences.setLastSessionFile(file, for: workspaceId)
            }

        case .agentSettled(let aborted):
            isStreamingByWorkspace[workspaceId] = false
            finalizeRunningTools(workspaceId: workspaceId)
            if let msgId = activeAssistantMessageIdByWorkspace[workspaceId] {
                mutateMessage(workspaceId: workspaceId, id: msgId) { msg in
                    msg.isThinking = false
                    msg.isStreaming = false
                    if aborted {
                        msg.isStopped = true
                        if msg.text.isEmpty {
                            msg.text = "（已停止生成）"
                        }
                    }
                }
            }
            removeTrailingEmptyThinkingBubble(workspaceId: workspaceId)
            activeAssistantMessageIdByWorkspace.removeValue(forKey: workspaceId)
            activeTextBlocksByWorkspace.removeValue(forKey: workspaceId)

        case .agentEnd:
            break

        case .extensionError(let message):
            logger.warning("Pi extension error: \(message, privacy: .public)")

        case .processExited:
            finalizeRunningTools(workspaceId: workspaceId)
            clearLocalSessionState(workspaceId: workspaceId)
            removeTrailingEmptyThinkingBubble(workspaceId: workspaceId)

        case .response, .thinkingLevelChanged:
            break
        }
    }

    @discardableResult
    private func ensureActiveAssistantBubble(workspaceId: String) -> String {
        if let existingId = activeAssistantMessageIdByWorkspace[workspaceId],
           (messagesByWorkspace[workspaceId] ?? []).contains(where: { $0.id == existingId })
        {
            return existingId
        }
        let bubble = ChatMessage(role: .assistant, text: "", isThinking: true, isStreaming: true)
        appendMessage(bubble, workspaceId: workspaceId)
        activeAssistantMessageIdByWorkspace[workspaceId] = bubble.id
        activeTextBlocksByWorkspace[workspaceId] = [:]
        return bubble.id
    }

    private func appendMessage(_ message: ChatMessage, workspaceId: String) {
        messagesByWorkspace[workspaceId, default: []].append(message)
    }

    private func mutateMessage(workspaceId: String, id: String, mutate: (inout ChatMessage) -> Void) {
        guard var list = messagesByWorkspace[workspaceId],
              let idx = list.firstIndex(where: { $0.id == id })
        else { return }
        mutate(&list[idx])
        messagesByWorkspace[workspaceId] = list
    }

    private func markActiveAssistantStopped(workspaceId: String) {
        isStreamingByWorkspace[workspaceId] = false
        finalizeRunningTools(workspaceId: workspaceId)
        if let msgId = activeAssistantMessageIdByWorkspace[workspaceId] {
            mutateMessage(workspaceId: workspaceId, id: msgId) { msg in
                msg.isThinking = false
                msg.isStreaming = false
                msg.isStopped = true
                if msg.text.isEmpty {
                    msg.text = "（已停止生成）"
                }
            }
        }
        activeAssistantMessageIdByWorkspace.removeValue(forKey: workspaceId)
        activeTextBlocksByWorkspace.removeValue(forKey: workspaceId)
    }

    private func finalizeRunningTools(workspaceId: String) {
        guard var list = messagesByWorkspace[workspaceId] else { return }
        var changed = false
        for msgIdx in list.indices where list[msgIdx].role == .assistant {
            for toolIdx in list[msgIdx].tools.indices where list[msgIdx].tools[toolIdx].isRunning {
                list[msgIdx].tools[toolIdx].isRunning = false
                if list[msgIdx].tools[toolIdx].summary.hasPrefix("正在") {
                    list[msgIdx].tools[toolIdx].summary = "已" + list[msgIdx].tools[toolIdx].summary.dropFirst(2)
                }
                if let existing = list[msgIdx].tools[toolIdx].anchorReceipt,
                   existing.actionTitle.hasPrefix("正在")
                {
                    list[msgIdx].tools[toolIdx].anchorReceipt = AnchorActionReceipt(
                        actionTitle: "已" + existing.actionTitle.dropFirst(2),
                        target: existing.target,
                        detail: existing.detail
                    )
                }
                changed = true
            }
        }
        if changed {
            messagesByWorkspace[workspaceId] = list
        }
    }

    private func removeTrailingEmptyThinkingBubble(workspaceId: String) {
        guard var list = messagesByWorkspace[workspaceId],
              let last = list.last,
              last.role == .assistant,
              last.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              last.tools.isEmpty
        else { return }
        list.removeLast()
        messagesByWorkspace[workspaceId] = list
    }

    private func hydrateMessagesIfNeeded(for ws: WorkspaceSnapshot?) {
        guard let ws else { return }
        let wsId = ws.workspaceId
        if rpcSessionsByWorkspace[wsId] != nil || inFlightLaunchTasks[wsId] != nil {
            return
        }
        let candidate = ws.firstmateLease?.sessionFile ?? preferences.lastSessionFile(for: wsId)
        guard let candidate, !candidate.isEmpty else { return }

        let previousStamp = hydratedFileStampByWorkspace[wsId]
        hydrationTasksByWorkspace[wsId]?.cancel()
        hydrationTasksByWorkspace[wsId] = Task { [weak self] in
            let result = await Task.detached(priority: .utility) { () -> (CachedSessionFileStamp, PiSessionArchiveSnapshot)? in
                guard let stamp = Self.statFile(path: candidate) else { return nil }
                if stamp == previousStamp { return nil }
                let snapshot = PiJsonlReader.readActiveBranchSnapshot(atPath: candidate)
                return (stamp, snapshot)
            }.value

            guard !Task.isCancelled, let self else { return }
            guard self.rpcSessionsByWorkspace[wsId] == nil, self.inFlightLaunchTasks[wsId] == nil else { return }
            guard let (stamp, snapshot) = result else { return }

            self.hydratedFileStampByWorkspace[wsId] = stamp
            if !snapshot.messages.isEmpty {
                self.messagesByWorkspace[wsId] = snapshot.messages
                self.activeSessionFileByWorkspace[wsId] = candidate
            }
            if let modelId = snapshot.modelId, !modelId.isEmpty, self.activeModelLabelByWorkspace[wsId] == nil {
                self.activeModelLabelByWorkspace[wsId] = modelId
            }
        }
    }

    nonisolated private static func statFile(path: String) -> CachedSessionFileStamp? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: path) else { return nil }
        let modDate = (attrs[.modificationDate] as? Date) ?? .distantPast
        let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        let mtimeNs = Int64(modDate.timeIntervalSince1970 * 1_000_000_000)
        return CachedSessionFileStamp(path: path, mtimeNs: mtimeNs, size: size)
    }

    private func runConnectionLoop() async {
        var retryDelayNs: UInt64 = 500_000_000
        while !Task.isCancelled {
            let connected = await probeAndSyncOnce()
            if !connected {
                try? await Task.sleep(nanoseconds: retryDelayNs)
                retryDelayNs = min(retryDelayNs * 2, 3_000_000_000)
                continue
            }

            retryDelayNs = 500_000_000
            guard let endpoint = activeEndpoint else { continue }

            do {
                for try await event in transport.subscribeGlobalEvents(endpoint: endpoint) {
                    if Task.isCancelled { break }
                    await handleGlobalEvent(event, endpoint: endpoint)
                }
            } catch {
                if Task.isCancelled { break }
                logger.warning("Global SSE disconnected: \(error.localizedDescription, privacy: .public)")
            }

            if !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 600_000_000)
            }
        }
    }

    private func handleGlobalEvent(_ event: GlobalEvent, endpoint: LoopbackEndpoint) async {
        switch event {
        case .connected:
            connectionState = .connected(daemonPid: endpoint.pid, port: endpoint.port)
        case .workspaceRegistered:
            try? await syncOverview(endpoint: endpoint)
        case .workspaceInvalidated(let workspaceId, _, _):
            if let existing = workspaces.first(where: { $0.workspaceId == workspaceId }) {
                await refreshWorkspace(endpoint: endpoint, workspaceId: workspaceId, rootPath: existing.rootPath)
            } else {
                try? await syncOverview(endpoint: endpoint)
            }
        case .nudgeBatch(let workspaceId, let ids, let urgent, let count, let headline):
            if let existing = workspaces.first(where: { $0.workspaceId == workspaceId }) {
                await refreshWorkspace(endpoint: endpoint, workspaceId: workspaceId, rootPath: existing.rootPath)
            }
            guard !isWindowActive, preferences.hudToastEnabled else { return }
            let targetCardId = resolveToastCardId(workspaceId: workspaceId, nudgeIds: ids)
            let toast = NudgeToastItem(
                id: "\(workspaceId):\(ids.joined(separator: ","))",
                workspaceId: workspaceId,
                headline: headline,
                count: count,
                urgent: urgent,
                targetCardId: targetCardId
            )
            enqueueToast(toast)
        }
    }

    private func enqueueToast(_ toast: NudgeToastItem) {
        activeToasts.removeAll(where: { $0.id == toast.id })
        activeToasts.insert(toast, at: 0)
        if activeToasts.count > 3 {
            activeToasts = Array(activeToasts.prefix(3))
        }
    }

    private func resolveToastCardId(workspaceId: String, nudgeIds: [String]) -> String? {
        guard let first = nudgeIds.first else { return nil }
        if first.hasPrefix("ask:") {
            let rest = first.dropFirst(4)
            if let range = rest.range(of: ":v", options: .backwards) {
                return "\(workspaceId):ask:\(rest[..<range.lowerBound])"
            }
            return "\(workspaceId):\(first)"
        }
        if first.hasPrefix("deliver:") {
            let rest = first.dropFirst(8)
            if let lastColon = rest.lastIndex(of: ":") {
                return "\(workspaceId):deliver:\(rest[..<lastColon])"
            }
            return "\(workspaceId):\(first)"
        }
        return "\(workspaceId):\(first)"
    }

    private func syncOverview(endpoint: LoopbackEndpoint) async throws {
        let overview = try await transport.fetchOverview(endpoint: endpoint)
        workspaces = overview.workspaces
        if let selectedWorkspaceId, !workspaces.contains(where: { $0.workspaceId == selectedWorkspaceId }) {
            self.selectedWorkspaceId = nil
        }
        syncDeckCollapseInvariant()
        for entry in workspaces {
            if let snapshot = entry.readySnapshot {
                reconcileLocalLease(for: snapshot)
            }
        }
        hydrateMessagesIfNeeded(for: activeWorkspace)
    }

    private func refreshWorkspace(endpoint: LoopbackEndpoint, workspaceId: String, rootPath: String) async {
        do {
            let updated = try await transport.fetchWorkspaceView(
                endpoint: endpoint,
                workspaceId: workspaceId,
                rootPath: rootPath
            )
            if let idx = workspaces.firstIndex(where: { $0.workspaceId == workspaceId }) {
                workspaces[idx] = .ready(updated)
            } else {
                workspaces.append(.ready(updated))
            }
            syncDeckCollapseInvariant()
            reconcileLocalLease(for: updated)

            if activeWorkspace?.workspaceId == workspaceId {
                hydrateMessagesIfNeeded(for: updated)
            }
        } catch {
            logger.warning("Failed to refresh workspace \(workspaceId, privacy: .public): \(error.localizedDescription, privacy: .public)")
        }
    }

    private func reconcileLocalLease(for updated: WorkspaceSnapshot) {
        let workspaceId = updated.workspaceId
        guard let localHolder = localHolderIdByWorkspace[workspaceId] else { return }

        if let lease = updated.firstmateLease {
            if lease.holderId == localHolder {
                observedOwnLeaseWorkspaces.insert(workspaceId)
                needsServiceRestartWorkspaces.remove(workspaceId)
                return
            }
            guard !startingWorkspaces.contains(workspaceId), inFlightLaunchTasks[workspaceId] == nil else { return }
            let preLaunchGen = preLaunchLeaseGenByWorkspace[workspaceId] ?? 0
            let confirmedTakeover = observedOwnLeaseWorkspaces.contains(workspaceId) || (lease.leaseGen > preLaunchGen)
            if confirmedTakeover, let oldSession = rpcSessionsByWorkspace[workspaceId] {
                clearLocalSessionState(workspaceId: workspaceId)
                Task { await oldSession.shutdownGracefully() }
            }
        } else if observedOwnLeaseWorkspaces.contains(workspaceId),
                  !startingWorkspaces.contains(workspaceId),
                  inFlightLaunchTasks[workspaceId] == nil,
                  let oldSession = rpcSessionsByWorkspace[workspaceId]
        {
            clearLocalSessionState(workspaceId: workspaceId)
            Task { await oldSession.shutdownGracefully() }
        }
    }

    private func clearLocalSessionState(workspaceId: String) {
        leaseVerifyTasksByWorkspace.removeValue(forKey: workspaceId)?.cancel()
        rpcEventTasksByWorkspace.removeValue(forKey: workspaceId)?.cancel()
        rpcSessionsByWorkspace.removeValue(forKey: workspaceId)
        localHolderIdByWorkspace.removeValue(forKey: workspaceId)
        preLaunchLeaseGenByWorkspace.removeValue(forKey: workspaceId)
        observedOwnLeaseWorkspaces.remove(workspaceId)
        needsServiceRestartWorkspaces.remove(workspaceId)
        isStreamingByWorkspace[workspaceId] = false
        activeAssistantMessageIdByWorkspace.removeValue(forKey: workspaceId)
        activeTextBlocksByWorkspace.removeValue(forKey: workspaceId)
    }

    private func rootPath(for workspaceId: String) -> String {
        workspaces.first(where: { $0.workspaceId == workspaceId })?.rootPath ?? ""
    }

    private func syncDeckCollapseInvariant() {
        if scopedInboxCards.isEmpty {
            isDecisionDeckExpanded = false
            focusedCardId = nil
        } else if let focusedCardId, !scopedInboxCards.contains(where: { $0.id == focusedCardId }) {
            self.focusedCardId = scopedInboxCards.first?.id
        }
    }

    private func performMutation(
        successMessage: String,
        operation: () async throws -> Void
    ) async -> Bool {
        guard !isSubmittingAction else { return false }
        isSubmittingAction = true
        errorBanner = nil
        defer { isSubmittingAction = false }

        do {
            try await operation()
            showTransientFeedback(successMessage)
            return true
        } catch {
            errorBanner = friendlyError(error)
            return false
        }
    }

    private func friendlyError(_ error: any Error) -> String {
        if let fault = error as? AnchorClientFault {
            return fault.userFriendlyMessage
        }
        if let rpcErr = error as? PiRpcError {
            return rpcErr.errorDescription ?? "Firstmate 暂时未能响应，请稍后重试"
        }
        return "操作未能完成，请稍后重试"
    }

    private func sanitizeRuntimeMessage(_ raw: String?) -> String {
        guard let raw else { return "模型回复失败，请稍后重试" }
        let lower = raw.lowercased()
        if lower.contains("rate limit") || lower.contains("429") || lower.contains("quota") {
            return "模型额度或频率受限，请稍后再试或切换预设"
        }
        if lower.contains("auth") || lower.contains("api key") || lower.contains("401") || lower.contains("403") {
            return "模型凭证未就绪，请检查当前预设的登录状态"
        }
        if lower.contains("timeout") || lower.contains("network") || lower.contains("connection") {
            return "网络连接中断，请稍后重试"
        }
        return "模型本轮回复失败，请稍后重试"
    }

    private func showTransientFeedback(_ message: String) {
        feedbackBanner = message
        bannerClearTask?.cancel()
        bannerClearTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_400_000_000)
            guard !Task.isCancelled else { return }
            self?.feedbackBanner = nil
        }
    }
}
