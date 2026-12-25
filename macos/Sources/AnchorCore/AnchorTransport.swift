import Foundation

public struct AskReplyRequest: Sendable, Equatable {
    public let workspaceId: String
    public let askId: String
    public let expectedVersion: Int
    public let quote: String
    public let selectedOptionId: String?

    public init(
        workspaceId: String,
        askId: String,
        expectedVersion: Int,
        quote: String,
        selectedOptionId: String? = nil
    ) {
        self.workspaceId = workspaceId
        self.askId = askId
        self.expectedVersion = expectedVersion
        self.quote = quote
        self.selectedOptionId = selectedOptionId
    }
}

public struct DeliverAcceptRequest: Sendable, Equatable {
    public let workspaceId: String
    public let deliverId: String
    public let trackId: String
    public let note: String?
    public let promotedAssumptions: [String]

    public init(
        workspaceId: String,
        deliverId: String,
        trackId: String,
        note: String? = nil,
        promotedAssumptions: [String] = []
    ) {
        self.workspaceId = workspaceId
        self.deliverId = deliverId
        self.trackId = trackId
        self.note = note
        self.promotedAssumptions = promotedAssumptions
    }
}

public struct DeliverRejectRequest: Sendable, Equatable {
    public let workspaceId: String
    public let deliverId: String
    public let reason: String

    public init(workspaceId: String, deliverId: String, reason: String) {
        self.workspaceId = workspaceId
        self.deliverId = deliverId
        self.reason = reason
    }
}

public struct DeliverEvidenceRequestInput: Sendable, Equatable {
    public let workspaceId: String
    public let deliverId: String
    public let request: String

    public init(workspaceId: String, deliverId: String, request: String) {
        self.workspaceId = workspaceId
        self.deliverId = deliverId
        self.request = request
    }
}

public struct DeliverReopenRequest: Sendable, Equatable {
    public let workspaceId: String
    public let deliverId: String
    public let reason: String

    public init(workspaceId: String, deliverId: String, reason: String) {
        self.workspaceId = workspaceId
        self.deliverId = deliverId
        self.reason = reason
    }
}

public struct MateWakeRequest: Sendable, Equatable {
    public let workspaceId: String
    public let mateId: String
    public let message: String

    public init(workspaceId: String, mateId: String, message: String) {
        self.workspaceId = workspaceId
        self.mateId = mateId
        self.message = message
    }
}

public protocol AnchorClientTransport: Sendable {
    func fetchOverview(endpoint: LoopbackEndpoint) async throws -> OverviewSnapshot
    func fetchWorkspaceView(endpoint: LoopbackEndpoint, workspaceId: String, rootPath: String) async throws -> WorkspaceSnapshot
    func replyAsk(endpoint: LoopbackEndpoint, request: AskReplyRequest) async throws
    func acceptDeliver(endpoint: LoopbackEndpoint, request: DeliverAcceptRequest) async throws
    func rejectDeliver(endpoint: LoopbackEndpoint, request: DeliverRejectRequest) async throws
    func requestDeliverEvidence(endpoint: LoopbackEndpoint, request: DeliverEvidenceRequestInput) async throws
    func reopenDeliver(endpoint: LoopbackEndpoint, request: DeliverReopenRequest) async throws
    func markWakeDone(endpoint: LoopbackEndpoint, workspaceId: String, wakeId: String) async throws
    func ackNotice(endpoint: LoopbackEndpoint, workspaceId: String, noticeId: String) async throws
    func sendMateWake(endpoint: LoopbackEndpoint, request: MateWakeRequest) async throws
    func subscribeGlobalEvents(endpoint: LoopbackEndpoint) -> AsyncThrowingStream<GlobalEvent, Error>
}
