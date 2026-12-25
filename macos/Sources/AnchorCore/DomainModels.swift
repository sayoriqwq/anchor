import Foundation

public enum PresenceStatus: String, Sendable, Equatable, Hashable, Codable {
    case online
    case busy
    case stale
    case offline

    public var displayLabel: String {
        switch self {
        case .online: "在线"
        case .busy: "忙碌"
        case .stale: "失联"
        case .offline: "离线"
        }
    }
}

public struct StationPresenceInfo: Sendable, Equatable, Hashable {
    public let status: PresenceStatus
    public let lastSeenAt: Int?

    public init(status: PresenceStatus, lastSeenAt: Int? = nil) {
        self.status = status
        self.lastSeenAt = lastSeenAt
    }
}

public enum StationRef: Sendable, Equatable, Hashable {
    case firstmate
    case mate(String)

    public var displayName: String {
        switch self {
        case .firstmate: "Firstmate"
        case .mate(let id): id
        }
    }

    public var shortTag: String {
        switch self {
        case .firstmate: "大副"
        case .mate(let id): "@\(id)"
        }
    }
}

public enum WakeTargetInfo: Sendable, Equatable, Hashable {
    case firstmate(leaseGen: Int)
    case mate(mateId: String, generation: Int)

    public var displayLabel: String {
        switch self {
        case .firstmate: "Firstmate"
        case .mate(let mateId, _): mateId
        }
    }
}

public enum HostKindInfo: Sendable, Equatable, Hashable {
    case pi(sessionFile: String, herdrTabId: String?)
    case agyCli(herdrTabId: String, conversationId: String?)
    case codexApp(threadId: String, cwd: String)
    case antigravityApp(conversationId: String, workspace: String)
    case unbound(reason: String)

    public var shortName: String {
        switch self {
        case .pi: "Pi"
        case .agyCli: "AGY CLI"
        case .codexApp: "Codex App"
        case .antigravityApp: "Antigravity"
        case .unbound: "未绑定"
        }
    }

    public var isPi: Bool {
        if case .pi = self { return true }
        return false
    }

    public var herdrTabId: String? {
        switch self {
        case .pi(_, let tabId): tabId
        case .agyCli(let tabId, _): tabId
        case .codexApp, .antigravityApp, .unbound: nil
        }
    }
}

public struct MateContinuityInfo: Sendable, Equatable, Hashable {
    public let summary: String
    public let refs: [String]

    public init(summary: String, refs: [String]) {
        self.summary = summary
        self.refs = refs
    }
}

public struct TrackInfo: Sendable, Equatable, Hashable {
    public let trackId: String
    public let mateId: String
    public let title: String
    public let isActive: Bool
    public let summary: String?

    public init(trackId: String, mateId: String, title: String, isActive: Bool, summary: String?) {
        self.trackId = trackId
        self.mateId = mateId
        self.title = title
        self.isActive = isActive
        self.summary = summary
    }
}

public struct MateAssignmentInfo: Sendable, Equatable, Hashable {
    public let generation: Int
    public let isManaged: Bool
    public let preset: String?
    public let host: HostKindInfo
    public let updatedAt: Int

    public init(generation: Int, isManaged: Bool, preset: String?, host: HostKindInfo, updatedAt: Int) {
        self.generation = generation
        self.isManaged = isManaged
        self.preset = preset
        self.host = host
        self.updatedAt = updatedAt
    }
}

public struct MateSummary: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { mateId }
    public let mateId: String
    public let mandate: String
    public let standing: Bool
    public let continuity: MateContinuityInfo?
    public let activeTrack: TrackInfo?
    public let assignment: MateAssignmentInfo?
    public let presence: StationPresenceInfo
    public let pendingWakeCount: Int

    public init(
        mateId: String,
        mandate: String,
        standing: Bool,
        continuity: MateContinuityInfo?,
        activeTrack: TrackInfo?,
        assignment: MateAssignmentInfo?,
        presence: StationPresenceInfo,
        pendingWakeCount: Int
    ) {
        self.mateId = mateId
        self.mandate = mandate
        self.standing = standing
        self.continuity = continuity
        self.activeTrack = activeTrack
        self.assignment = assignment
        self.presence = presence
        self.pendingWakeCount = pendingWakeCount
    }
}

public struct AskOptionInfo: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let label: String
    public let tradeoff: String

    public init(id: String, label: String, tradeoff: String) {
        self.id = id
        self.label = label
        self.tradeoff = tradeoff
    }
}

public enum InboxCardKind: Int, Sendable, Equatable, Hashable, Comparable {
    case unknownCheck = 0
    case needsRelay = 1
    case notice = 2
    case ask = 3
    case deliver = 4

    public static func < (lhs: InboxCardKind, rhs: InboxCardKind) -> Bool {
        lhs.rawValue < rhs.rawValue
    }

    public var isUrgent: Bool {
        switch self {
        case .unknownCheck, .needsRelay, .notice: true
        case .ask, .deliver: false
        }
    }

    public var badgeLabel: String {
        switch self {
        case .unknownCheck: "待核对"
        case .needsRelay: "需转告"
        case .notice: "通知"
        case .ask: "问答"
        case .deliver: "待验收"
        }
    }
}

public enum InboxCardPayload: Sendable, Equatable, Hashable {
    case ask(
        askId: String,
        version: Int,
        asker: StationRef,
        trackId: String?,
        question: String,
        options: [AskOptionInfo]
    )
    case deliver(
        deliverId: String,
        trackId: String,
        mateId: String,
        body: String,
        evidence: [String],
        assumptions: [String],
        reworkOf: String?
    )
    case needsRelay(
        wakeId: String,
        target: WakeTargetInfo,
        reason: String,
        message: String
    )
    case unknownCheck(
        wakeId: String,
        target: WakeTargetInfo,
        reason: String,
        queueId: String?
    )
    case notice(
        noticeId: String,
        trackId: String?,
        kind: String,
        summary: String,
        evidence: String
    )

    public var kind: InboxCardKind {
        switch self {
        case .ask: .ask
        case .deliver: .deliver
        case .needsRelay: .needsRelay
        case .unknownCheck: .unknownCheck
        case .notice: .notice
        }
    }

    /// Enforces North wake.md / surface.md invariant: UnknownCheck MUST NEVER offer raw copy/re-paste.
    public var allowsCopyRawMessage: Bool {
        if case .needsRelay = self { return true }
        return false
    }

    public var rawRelayMessage: String? {
        if case .needsRelay(_, _, _, let message) = self { return message }
        return nil
    }

    public var headline: String {
        switch self {
        case .ask(_, _, _, _, let question, _): question
        case .deliver(_, _, _, let body, _, _, _): body
        case .needsRelay(_, _, let reason, _): reason
        case .unknownCheck(_, _, let reason, _): reason
        case .notice(_, _, _, let summary, _): summary
        }
    }

    public var peekHeadline: String {
        switch self {
        case .ask(_, _, _, _, let question, _): question
        case .deliver(_, _, _, let body, _, _, _): body
        case .needsRelay(_, let target, _, _): "需手动转告给 \(target.displayLabel)"
        case .unknownCheck(_, let target, _, _): "发往 \(target.displayLabel) 的消息待核对"
        case .notice(_, _, _, let summary, _): summary
        }
    }

    public var actorLabel: String {
        switch self {
        case .ask(_, _, let asker, _, _, _): asker.displayName
        case .deliver(_, _, let mateId, _, _, _, _): mateId
        case .needsRelay(_, let target, _, _): target.displayLabel
        case .unknownCheck(_, let target, _, _): target.displayLabel
        case .notice(_, let trackId, _, _, _): trackId ?? ""
        }
    }

    public var contextTag: String? {
        switch self {
        case .ask(_, _, _, let trackId, _, _): trackId
        case .deliver(_, let trackId, _, _, _, _, _): trackId
        case .needsRelay, .unknownCheck: nil
        case .notice(_, let trackId, _, _, _): trackId
        }
    }

    public var isRework: Bool {
        if case .deliver(_, _, _, _, _, _, let reworkOf) = self {
            return reworkOf != nil
        }
        return false
    }

    public var subtitle: String {
        switch self {
        case .ask(_, _, let asker, let trackId, _, _):
            return [asker.displayName, trackId].compactMap { $0 }.joined(separator: " ")
        case .deliver(_, let trackId, let mateId, _, _, _, let reworkOf):
            return [mateId, trackId, reworkOf != nil ? "返工重提" : nil].compactMap { $0 }.joined(separator: " ")
        case .needsRelay(_, let target, _, _):
            return target.displayLabel
        case .unknownCheck(_, let target, _, _):
            return target.displayLabel
        case .notice(_, let trackId, _, _, _):
            return trackId ?? "工作区通知"
        }
    }

    public var stableItemId: String {
        switch self {
        case .ask(let id, _, _, _, _, _): "ask:\(id)"
        case .deliver(let id, _, _, _, _, _, _): "deliver:\(id)"
        case .needsRelay(let id, _, _, _): "relay:\(id)"
        case .unknownCheck(let id, _, _, _): "unknown:\(id)"
        case .notice(let id, _, _, _, _): "notice:\(id)"
        }
    }
}

public struct InboxCard: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { "\(workspaceId):\(payload.stableItemId)" }
    public let workspaceId: String
    public let payload: InboxCardPayload
    public let timestampMs: Int

    public init(workspaceId: String, payload: InboxCardPayload, timestampMs: Int = 0) {
        self.workspaceId = workspaceId
        self.payload = payload
        self.timestampMs = timestampMs
    }

    public var isUrgent: Bool { payload.kind.isUrgent }
}

public struct SettledDeliverInfo: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { deliverId }
    public let deliverId: String
    public let trackId: String
    public let mateId: String
    public let body: String
    public let verdictLabel: String
    public let updatedAt: Int

    public init(
        deliverId: String,
        trackId: String,
        mateId: String,
        body: String,
        verdictLabel: String,
        updatedAt: Int
    ) {
        self.deliverId = deliverId
        self.trackId = trackId
        self.mateId = mateId
        self.body = body
        self.verdictLabel = verdictLabel
        self.updatedAt = updatedAt
    }
}

public struct FirstmateLeaseInfo: Sendable, Equatable, Hashable {
    public let leaseGen: Int
    public let holderId: String
    public let sessionFile: String?
    public let acquiredAt: Int

    public init(leaseGen: Int, holderId: String, sessionFile: String? = nil, acquiredAt: Int) {
        self.leaseGen = leaseGen
        self.holderId = holderId
        self.sessionFile = sessionFile
        self.acquiredAt = acquiredAt
    }
}

public struct WorkspaceSnapshot: Sendable, Equatable, Hashable, Identifiable {
    public var id: String { workspaceId }
    public let workspaceId: String
    public let rootPath: String
    public let revision: Int
    public let firstmateLease: FirstmateLeaseInfo?
    public let firstmatePresence: StationPresenceInfo
    public let mates: [MateSummary]
    public let inbox: [InboxCard]
    public let settledDelivers: [SettledDeliverInfo]
    public let waitingCount: Int
    public let reworkCount: Int

    public init(
        workspaceId: String,
        rootPath: String,
        revision: Int,
        firstmateLease: FirstmateLeaseInfo?,
        firstmatePresence: StationPresenceInfo,
        mates: [MateSummary],
        inbox: [InboxCard],
        settledDelivers: [SettledDeliverInfo] = [],
        waitingCount: Int,
        reworkCount: Int
    ) {
        self.workspaceId = workspaceId
        self.rootPath = rootPath
        self.revision = revision
        self.firstmateLease = firstmateLease
        self.firstmatePresence = firstmatePresence
        self.mates = mates
        self.inbox = inbox
        self.settledDelivers = settledDelivers
        self.waitingCount = waitingCount
        self.reworkCount = reworkCount
    }

    public var isFirstmateOnline: Bool {
        firstmateLease != nil && (firstmatePresence.status == .online || firstmatePresence.status == .busy)
    }
}

public enum WorkspaceEntryState: Sendable, Equatable, Hashable, Identifiable {
    case ready(WorkspaceSnapshot)
    case unavailable(workspaceId: String, rootPath: String, code: String, message: String)

    public var id: String { workspaceId }

    public var workspaceId: String {
        switch self {
        case .ready(let snapshot): snapshot.workspaceId
        case .unavailable(let id, _, _, _): id
        }
    }

    public var rootPath: String {
        switch self {
        case .ready(let snapshot): snapshot.rootPath
        case .unavailable(_, let rootPath, _, _): rootPath
        }
    }

    public var readySnapshot: WorkspaceSnapshot? {
        if case .ready(let snapshot) = self { return snapshot }
        return nil
    }
}

public struct OverviewSnapshot: Sendable, Equatable, Hashable {
    public let daemonPid: Int
    public let socketPath: String
    public let workspaces: [WorkspaceEntryState]

    public init(daemonPid: Int, socketPath: String, workspaces: [WorkspaceEntryState]) {
        self.daemonPid = daemonPid
        self.socketPath = socketPath
        self.workspaces = workspaces
    }
}

public struct NudgeToastItem: Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let workspaceId: String
    public let headline: String
    public let count: Int
    public let urgent: Bool
    public let targetCardId: String?
    public let receivedAt: Date

    public init(
        id: String,
        workspaceId: String,
        headline: String,
        count: Int,
        urgent: Bool,
        targetCardId: String?,
        receivedAt: Date = Date()
    ) {
        self.id = id
        self.workspaceId = workspaceId
        self.headline = headline
        self.count = count
        self.urgent = urgent
        self.targetCardId = targetCardId
        self.receivedAt = receivedAt
    }
}

public enum InvalidationReason: String, Sendable, Equatable, Hashable {
    case store
    case presence
}

public enum GlobalEventsRole: String, Sendable, Equatable, Hashable {
    case desktop
    case observer
}

public enum GlobalEvent: Sendable, Equatable {
    case connected(daemonPid: Int, revisions: [String: Int])
    case workspaceRegistered(workspaceId: String, rootPath: String)
    case workspaceInvalidated(workspaceId: String, revision: Int, reason: InvalidationReason)
    case nudgeBatch(workspaceId: String, ids: [String], urgent: Bool, count: Int, headline: String)
}

public enum ConnectionState: Sendable, Equatable {
    case connecting
    case connected(daemonPid: Int, port: Int)
    case loopbackDisabled(socketPath: String)
    case daemonOffline(runtimeDir: String)
    case error(String)

    public var isConnected: Bool {
        if case .connected = self { return true }
        return false
    }
}

public struct AnchorClientFault: Error, LocalizedError, Sendable, Equatable {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }

    public var errorDescription: String? {
        "[\(code)] \(message)"
    }

    public var userFriendlyMessage: String {
        switch code {
        case "UNAVAILABLE":
            return "本地服务暂时不可用，正在等待恢复"
        case "STALE_GENERATION", "CONFLICT":
            return "状态刚被更新，请刷新后再试"
        case "NOT_FOUND":
            return "该条目已处理或不存在"
        case "FORBIDDEN":
            return "当前没有该操作的权限"
        case "WORKSPACE_UNINITIALIZED":
            return "该工作区尚未初始化"
        case "INVALID_STATE":
            if message.localizedCaseInsensitiveContains("lease") {
                return "当前没有在岗的 Firstmate，请稍候重试"
            }
            return "当前状态无法执行此操作，请刷新后重试"
        default:
            return "操作未能完成，请稍后重试"
        }
    }
}
