import AnchorAPI
import Foundation
import OpenAPIRuntime

public final class LiveAnchorTransport: AnchorClientTransport, Sendable {
    private let eventStream: LiveGlobalEventStream
    private let session: URLSession
    private let ownsSession: Bool

    public init(eventStream: LiveGlobalEventStream = LiveGlobalEventStream(), session: URLSession? = nil) {
        self.eventStream = eventStream
        if let session {
            self.session = session
            self.ownsSession = false
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 15
            config.timeoutIntervalForResource = 30
            config.waitsForConnectivity = false
            self.session = URLSession(configuration: config)
            self.ownsSession = true
        }
    }

    deinit {
        if ownsSession {
            session.finishTasksAndInvalidate()
        }
    }

    private func makeClient(endpoint: LoopbackEndpoint) throws -> Client {
        guard let baseURL = endpoint.baseURL else {
            throw AnchorClientFault(code: "INVALID_STATE", message: "Invalid loopback base URL")
        }
        return AnchorAPIClientFactory.makeClient(
            baseURL: baseURL,
            bearerToken: endpoint.token,
            session: session
        )
    }

    private func httpFault(_ action: String, status: Int) -> AnchorClientFault {
        AnchorClientFault(code: "HTTP_\(status)", message: "\(action) failed with HTTP \(status)")
    }

    public func fetchOverview(endpoint: LoopbackEndpoint) async throws -> OverviewSnapshot {
        let client = try makeClient(endpoint: endpoint)
        switch try await client.rest_period_overview(.init()) {
        case .ok(let ok):
            return WireMapper.mapOverview(try ok.body.json)
        case .badRequest(let bad):
            throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _):
            throw httpFault("Overview", status: status)
        }
    }

    public func fetchWorkspaceView(
        endpoint: LoopbackEndpoint,
        workspaceId: String,
        rootPath: String
    ) async throws -> WorkspaceSnapshot {
        let client = try makeClient(endpoint: endpoint)
        switch try await client.rest_period_view(.init(path: .init(workspaceId: workspaceId))) {
        case .ok(let ok):
            return WireMapper.mapWorkspaceView(try ok.body.json, rootPath: rootPath)
        case .badRequest(let bad):
            throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _):
            throw httpFault("Workspace view", status: status)
        }
    }

    public func replyAsk(endpoint: LoopbackEndpoint, request: AskReplyRequest) async throws {
        let client = try makeClient(endpoint: endpoint)
        let output = try await client.rest_period_askReply(
            .init(
                path: .init(workspaceId: request.workspaceId, askId: request.askId),
                body: .json(
                    .init(
                        opId: WireMapper.makeOpId(prefix: "ask"),
                        expectedVersion: request.expectedVersion,
                        quote: request.quote,
                        origin: "macos-app",
                        selectedOptionId: request.selectedOptionId
                    )
                )
            )
        )
        switch output {
        case .ok: return
        case .badRequest(let bad): throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _): throw httpFault("Ask reply", status: status)
        }
    }

    public func acceptDeliver(endpoint: LoopbackEndpoint, request: DeliverAcceptRequest) async throws {
        let client = try makeClient(endpoint: endpoint)
        let promotedDecisions: [Components.Schemas.DecisionDraft]? = request.promotedAssumptions.isEmpty
            ? nil
            : request.promotedAssumptions.enumerated().map { index, assumption in
                Components.Schemas.DecisionDraft(
                    decisionId: WireMapper.makePromotedDecisionId(deliverId: request.deliverId, index: index),
                    trackId: request.trackId,
                    mateId: nil,
                    quote: assumption,
                    note: "Promoted from deliver \(request.deliverId)",
                    heavy: true,
                    supersedes: nil
                )
            }

        let acceptPayload = Operations.rest_period_deliverSettle.Input.Body.jsonPayload.verdictPayload.Value1Payload(
            _tag: .Accept,
            judgedBy: .user,
            quote: request.note,
            note: request.note
        )
        let output = try await client.rest_period_deliverSettle(
            .init(
                path: .init(workspaceId: request.workspaceId, deliverId: request.deliverId),
                body: .json(
                    .init(
                        opId: WireMapper.makeOpId(prefix: "dlv-acc"),
                        verdict: .init(value1: acceptPayload, value2: nil),
                        decisions: promotedDecisions
                    )
                )
            )
        )
        switch output {
        case .ok: return
        case .badRequest(let bad): throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _): throw httpFault("Deliver accept", status: status)
        }
    }

    public func rejectDeliver(endpoint: LoopbackEndpoint, request: DeliverRejectRequest) async throws {
        let client = try makeClient(endpoint: endpoint)
        let rejectPayload = Operations.rest_period_deliverSettle.Input.Body.jsonPayload.verdictPayload.Value2Payload(
            _tag: .Reject,
            judgedBy: .user,
            reason: request.reason,
            quote: request.reason
        )
        let output = try await client.rest_period_deliverSettle(
            .init(
                path: .init(workspaceId: request.workspaceId, deliverId: request.deliverId),
                body: .json(
                    .init(
                        opId: WireMapper.makeOpId(prefix: "dlv-rej"),
                        verdict: .init(value1: nil, value2: rejectPayload),
                        decisions: nil
                    )
                )
            )
        )
        switch output {
        case .ok: return
        case .badRequest(let bad): throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _): throw httpFault("Deliver reject", status: status)
        }
    }

    public func requestDeliverEvidence(endpoint: LoopbackEndpoint, request: DeliverEvidenceRequestInput) async throws {
        let client = try makeClient(endpoint: endpoint)
        let reqPayload = Operations.rest_period_deliverEvidence.Input.Body.jsonPayload.Value1Payload(
            _tag: .Request,
            opId: WireMapper.makeOpId(prefix: "dlv-ev"),
            request: request.request,
            quote: request.request
        )
        let output = try await client.rest_period_deliverEvidence(
            .init(
                path: .init(workspaceId: request.workspaceId, deliverId: request.deliverId),
                body: .json(.init(value1: reqPayload, value2: nil))
            )
        )
        switch output {
        case .ok: return
        case .badRequest(let bad): throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _): throw httpFault("Deliver evidence", status: status)
        }
    }

    public func reopenDeliver(endpoint: LoopbackEndpoint, request: DeliverReopenRequest) async throws {
        let client = try makeClient(endpoint: endpoint)
        let output = try await client.rest_period_deliverReopen(
            .init(
                path: .init(workspaceId: request.workspaceId, deliverId: request.deliverId),
                body: .json(
                    .init(
                        opId: WireMapper.makeOpId(prefix: "dlv-reopen"),
                        reason: request.reason,
                        quote: request.reason
                    )
                )
            )
        )
        switch output {
        case .ok: return
        case .badRequest(let bad): throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _): throw httpFault("Deliver reopen", status: status)
        }
    }

    public func markWakeDone(endpoint: LoopbackEndpoint, workspaceId: String, wakeId: String) async throws {
        let client = try makeClient(endpoint: endpoint)
        let output = try await client.rest_period_wakeDone(
            .init(
                path: .init(workspaceId: workspaceId),
                body: .json(.init(opId: WireMapper.makeOpId(prefix: "wake-done"), wakeId: wakeId))
            )
        )
        switch output {
        case .ok: return
        case .badRequest(let bad): throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _): throw httpFault("Wake done", status: status)
        }
    }

    public func ackNotice(endpoint: LoopbackEndpoint, workspaceId: String, noticeId: String) async throws {
        let client = try makeClient(endpoint: endpoint)
        let output = try await client.rest_period_noticeAck(
            .init(
                path: .init(workspaceId: workspaceId, noticeId: noticeId),
                body: .json(.init(opId: WireMapper.makeOpId(prefix: "notice-ack")))
            )
        )
        switch output {
        case .ok: return
        case .badRequest(let bad): throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _): throw httpFault("Notice ack", status: status)
        }
    }

    public func sendMateWake(endpoint: LoopbackEndpoint, request: MateWakeRequest) async throws {
        let client = try makeClient(endpoint: endpoint)
        let output = try await client.rest_period_wakeSend(
            .init(
                path: .init(workspaceId: request.workspaceId),
                body: .json(
                    .init(
                        opId: WireMapper.makeOpId(prefix: "wake-mate"),
                        target: WireMapper.makeWireStation(.mate(request.mateId)),
                        agentStatement: nil,
                        userQuote: request.message,
                        quoteOrigin: "macos-app",
                        urgent: false
                    )
                )
            )
        )
        switch output {
        case .ok: return
        case .badRequest(let bad): throw WireMapper.mapFault(try bad.body.json)
        case .undocumented(let status, _): throw httpFault("Mate wake", status: status)
        }
    }

    public func subscribeGlobalEvents(endpoint: LoopbackEndpoint) -> AsyncThrowingStream<GlobalEvent, Error> {
        eventStream.subscribe(endpoint: endpoint, role: .desktop)
    }
}
