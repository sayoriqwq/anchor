import Foundation

public enum PiStreamingBehavior: String, Sendable, Equatable, Hashable {
    case steer
    case followUp
}

public enum PiPromptDisposition: String, Sendable, Equatable, Hashable {
    case started
    case queued
    case handled
}

public struct PiAvailableModel: Sendable, Equatable, Hashable {
    public let provider: String
    public let id: String

    public init(provider: String, id: String) {
        self.provider = provider
        self.id = id
    }
}

public struct PiPresetOption: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let provider: String?
    public let model: String?
    public let thinkingLevel: String?
    public let isDefaultFirstmate: Bool

    public init(
        id: String,
        provider: String? = nil,
        model: String? = nil,
        thinkingLevel: String? = nil,
        isDefaultFirstmate: Bool = false
    ) {
        self.id = id
        self.provider = provider
        self.model = model
        self.thinkingLevel = thinkingLevel
        self.isDefaultFirstmate = isDefaultFirstmate
    }
}

public struct SurfaceHostConfig: Sendable, Equatable {
    public let herdrEnabled: Bool
    public let loopbackEnabled: Bool
    public let defaultFirstmatePreset: String?
    public let piPresets: [PiPresetOption]

    public init(
        herdrEnabled: Bool = false,
        loopbackEnabled: Bool = false,
        defaultFirstmatePreset: String? = nil,
        piPresets: [PiPresetOption] = []
    ) {
        self.herdrEnabled = herdrEnabled
        self.loopbackEnabled = loopbackEnabled
        self.defaultFirstmatePreset = defaultFirstmatePreset
        self.piPresets = piPresets
    }
}

public struct ChatAttachment: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let fileName: String
    public let filePath: String
    public let mimeType: String?
    public let base64ImageData: String?

    public init(
        id: String = UUID().uuidString,
        fileName: String,
        filePath: String,
        mimeType: String? = nil,
        base64ImageData: String? = nil
    ) {
        self.id = id
        self.fileName = fileName
        self.filePath = filePath
        self.mimeType = mimeType
        self.base64ImageData = base64ImageData
    }

    public var isImage: Bool {
        mimeType != nil && base64ImageData != nil
    }
}

public struct AnchorActionReceipt: Sendable, Equatable, Hashable {
    public let actionTitle: String
    public let target: String
    public let detail: String

    public init(actionTitle: String, target: String = "", detail: String = "") {
        self.actionTitle = actionTitle
        self.target = target
        self.detail = detail
    }

    public var headline: String {
        target.isEmpty ? actionTitle : "\(actionTitle) \(target)"
    }
}

public struct ToolActivity: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let toolName: String
    public var summary: String
    public var detail: String
    public var isRunning: Bool
    public var isError: Bool
    public var durationMs: Int?
    public let isAnchorAction: Bool
    public var anchorReceipt: AnchorActionReceipt?

    public init(
        id: String,
        toolName: String,
        summary: String,
        detail: String = "",
        isRunning: Bool = true,
        isError: Bool = false,
        durationMs: Int? = nil,
        isAnchorAction: Bool? = nil,
        anchorReceipt: AnchorActionReceipt? = nil
    ) {
        self.id = id
        self.toolName = toolName
        self.summary = summary
        self.detail = detail
        self.isRunning = isRunning
        self.isError = isError
        self.durationMs = durationMs
        self.anchorReceipt = anchorReceipt
        self.isAnchorAction = isAnchorAction ?? (anchorReceipt != nil || toolName.hasPrefix("anchor_"))
    }
}

public enum ChatMessageRole: String, Sendable, Equatable, Hashable {
    case user
    case assistant
    case system
}

public struct ChatMessage: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let role: ChatMessageRole
    public var text: String
    public var tools: [ToolActivity]
    public var attachmentNames: [String]
    public var isThinking: Bool
    public var isStreaming: Bool
    public var isStopped: Bool
    public let timestampMs: Int

    public init(
        id: String = UUID().uuidString,
        role: ChatMessageRole,
        text: String,
        tools: [ToolActivity] = [],
        attachmentNames: [String] = [],
        isThinking: Bool = false,
        isStreaming: Bool = false,
        isStopped: Bool = false,
        timestampMs: Int = Int(Date().timeIntervalSince1970 * 1000)
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.tools = tools
        self.attachmentNames = attachmentNames
        self.isThinking = isThinking
        self.isStreaming = isStreaming
        self.isStopped = isStopped
        self.timestampMs = timestampMs
    }
}

public struct PiSessionArchiveSnapshot: Sendable, Equatable {
    public let messages: [ChatMessage]
    public let modelProvider: String?
    public let modelId: String?
    public let thinkingLevel: String?

    public init(
        messages: [ChatMessage],
        modelProvider: String? = nil,
        modelId: String? = nil,
        thinkingLevel: String? = nil
    ) {
        self.messages = messages
        self.modelProvider = modelProvider
        self.modelId = modelId
        self.thinkingLevel = thinkingLevel
    }
}

public enum TerminalHandoffPlan: Sendable, Equatable {
    case focusExistingTerminal(workspaceId: String)
    case launchSession(workspaceId: String, sessionFile: String?)
}

public enum FirstmateOwnershipState: Sendable, Equatable, Hashable {
    case offline
    case starting
    case dotOwned(holderId: String, sessionFile: String?)
    case terminalIdle(holderId: String, sessionFile: String?)
    case terminalBusy(holderId: String, sessionFile: String?)

    public var isDotOwned: Bool {
        if case .dotOwned = self { return true }
        return false
    }

    public var isTerminalBusy: Bool {
        if case .terminalBusy = self { return true }
        return false
    }

    public var isTerminalIdle: Bool {
        if case .terminalIdle = self { return true }
        return false
    }

    public var knownSessionFile: String? {
        switch self {
        case .dotOwned(_, let path), .terminalIdle(_, let path), .terminalBusy(_, let path):
            return path
        case .offline, .starting:
            return nil
        }
    }
}

public enum FirstmateOwnershipResolver {
    public static func resolve(
        lease: FirstmateLeaseInfo?,
        presence: StationPresenceInfo,
        localHolderId: String?,
        localSessionFile: String?,
        isLocalStarting: Bool,
        isLocalRunning: Bool
    ) -> FirstmateOwnershipState {
        if isLocalStarting {
            return .starting
        }
        if isLocalRunning, let localHolderId {
            if let lease, lease.holderId != localHolderId,
               presence.status == .online || presence.status == .busy
            {
                return presence.status == .busy
                    ? .terminalBusy(holderId: lease.holderId, sessionFile: lease.sessionFile)
                    : .terminalIdle(holderId: lease.holderId, sessionFile: lease.sessionFile)
            }
            return .dotOwned(holderId: localHolderId, sessionFile: localSessionFile ?? lease?.sessionFile)
        }

        guard let lease else { return .offline }
        if let localHolderId, lease.holderId == localHolderId {
            return .offline
        }
        switch presence.status {
        case .busy:
            return .terminalBusy(holderId: lease.holderId, sessionFile: lease.sessionFile)
        case .online:
            return .terminalIdle(holderId: lease.holderId, sessionFile: lease.sessionFile)
        case .stale, .offline:
            return .offline
        }
    }
}

public struct PiSessionStateSnapshot: Sendable, Equatable {
    public let sessionFile: String?
    public let sessionId: String?
    public let provider: String?
    public let modelId: String?
    public let thinkingLevel: String?
    public let isStreaming: Bool

    public init(
        sessionFile: String? = nil,
        sessionId: String? = nil,
        provider: String? = nil,
        modelId: String? = nil,
        thinkingLevel: String? = nil,
        isStreaming: Bool = false
    ) {
        self.sessionFile = sessionFile
        self.sessionId = sessionId
        self.provider = provider
        self.modelId = modelId
        self.thinkingLevel = thinkingLevel
        self.isStreaming = isStreaming
    }
}

public enum PiRpcInboundEvent: Sendable, Equatable {
    case response(id: String?, command: String, success: Bool, error: String?, dataJson: String?)
    case agentStart
    case agentEnd(willRetry: Bool)
    case agentSettled(aborted: Bool)
    case messageStart(role: String)
    case textDelta(contentIndex: Int, delta: String)
    case textEnd(contentIndex: Int, content: String)
    case toolExecutionStart(toolCallId: String, toolName: String, argsSummary: String, anchorReceipt: AnchorActionReceipt?)
    case toolExecutionEnd(toolCallId: String, toolName: String, isError: Bool, durationMs: Int?, resultSummary: String)
    case messageEnd(role: String, text: String, stopReason: String?, errorMessage: String?)
    case thinkingLevelChanged(level: String)
    case extensionError(message: String)
    case processExited(status: Int32)
}

public struct PiRpcLaunchConfig: Sendable, Equatable {
    public let workspaceId: String
    public let workspaceRoot: String
    public let holderId: String
    public let sessionFile: String?
    public let preset: PiPresetOption?
    public let forceTakeover: Bool
    public let runtimeDir: String?

    public init(
        workspaceId: String,
        workspaceRoot: String,
        holderId: String,
        sessionFile: String? = nil,
        preset: PiPresetOption? = nil,
        forceTakeover: Bool = false,
        runtimeDir: String? = nil
    ) {
        self.workspaceId = workspaceId
        self.workspaceRoot = workspaceRoot
        self.holderId = holderId
        self.sessionFile = sessionFile
        self.preset = preset
        self.forceTakeover = forceTakeover
        self.runtimeDir = runtimeDir
    }
}

public protocol PiRpcSessionControlling: Sendable {
    var holderId: String { get }
    var events: AsyncStream<PiRpcInboundEvent> { get }
    func getState() async throws -> PiSessionStateSnapshot
    func getMessages() async throws -> [ChatMessage]
    func getAvailableModels() async throws -> [PiAvailableModel]
    @discardableResult
    func prompt(
        message: String,
        images: [ChatAttachment],
        streamingBehavior: PiStreamingBehavior?
    ) async throws -> PiPromptDisposition
    func abort() async throws
    func setModel(provider: String, modelId: String) async throws
    func setThinkingLevel(_ level: String) async throws
    func shutdownGracefully() async
}

public protocol PiRuntimeLaunching: Sendable {
    func launchSession(config: PiRpcLaunchConfig) async throws -> any PiRpcSessionControlling
}
