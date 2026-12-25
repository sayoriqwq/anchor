import EventSource
import Foundation
import os

private struct RawGlobalWorkspaceRevision: Decodable {
    let workspaceId: String
    let revision: Int
}

private struct RawGlobalSseEvent: Decodable {
    let _tag: String
    let daemonPid: Int?
    let workspaces: [RawGlobalWorkspaceRevision]?
    let workspaceId: String?
    let rootPath: String?
    let revision: Int?
    let reason: String?
    let ids: [String]?
    let urgent: Bool?
    let count: Int?
    let headline: String?
}

public enum GlobalEventDecoder {
    public static func decode(dataLine: String) throws -> GlobalEvent {
        guard let data = dataLine.data(using: .utf8) else {
            throw AnchorClientFault(code: "INVALID_STATE", message: "Non-UTF8 SSE payload")
        }
        let raw = try JSONDecoder().decode(RawGlobalSseEvent.self, from: data)
        switch raw._tag {
        case "Connected":
            var revisions: [String: Int] = [:]
            for item in raw.workspaces ?? [] {
                revisions[item.workspaceId] = item.revision
            }
            return .connected(daemonPid: raw.daemonPid ?? 0, revisions: revisions)
        case "WorkspaceRegistered":
            guard let workspaceId = raw.workspaceId, let rootPath = raw.rootPath else {
                throw AnchorClientFault(code: "INVALID_STATE", message: "Incomplete WorkspaceRegistered event")
            }
            return .workspaceRegistered(workspaceId: workspaceId, rootPath: rootPath)
        case "WorkspaceInvalidated":
            guard let workspaceId = raw.workspaceId, let revision = raw.revision else {
                throw AnchorClientFault(code: "INVALID_STATE", message: "Incomplete WorkspaceInvalidated event")
            }
            return .workspaceInvalidated(
                workspaceId: workspaceId,
                revision: revision,
                reason: InvalidationReason(rawValue: raw.reason ?? "store") ?? .store
            )
        case "NudgeBatch":
            guard let workspaceId = raw.workspaceId, let headline = raw.headline else {
                throw AnchorClientFault(code: "INVALID_STATE", message: "Incomplete NudgeBatch event")
            }
            return .nudgeBatch(
                workspaceId: workspaceId,
                ids: raw.ids ?? [],
                urgent: raw.urgent ?? false,
                count: raw.count ?? (raw.ids?.count ?? 1),
                headline: headline
            )
        default:
            throw AnchorClientFault(code: "INVALID_STATE", message: "Unknown GlobalSseEvent tag: \(raw._tag)")
        }
    }
}

public struct LiveGlobalEventStream: Sendable {
    private static let logger = Logger(subsystem: "dev.sayori.anchor", category: "GlobalEventStream")

    public init() {}

    public func subscribe(
        endpoint: LoopbackEndpoint,
        role: GlobalEventsRole = .desktop,
        callerHeaderValue: String? = #"{"_tag":"Board"}"#
    ) -> AsyncThrowingStream<GlobalEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                guard let baseURL = endpoint.baseURL,
                      var components = URLComponents(url: baseURL.appendingPathComponent("v1/events"), resolvingAgainstBaseURL: false)
                else {
                    continuation.finish(throwing: AnchorClientFault(code: "INVALID_STATE", message: "Invalid loopback URL"))
                    return
                }
                components.queryItems = [URLQueryItem(name: "role", value: role.rawValue)]
                guard let url = components.url else {
                    continuation.finish(throwing: AnchorClientFault(code: "INVALID_STATE", message: "Failed to build SSE URL"))
                    return
                }

                var request = URLRequest(url: url)
                request.httpMethod = "GET"
                request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
                if let callerHeaderValue {
                    request.setValue(callerHeaderValue, forHTTPHeaderField: "X-Anchor-Caller")
                }
                request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
                request.cachePolicy = .reloadIgnoringLocalCacheData

                let eventSource = EventSource(
                    mode: .default,
                    timeoutIntervalForRequest: 600,
                    timeoutIntervalForResource: 86_400 * 7
                )
                let dataTask = eventSource.dataTask(for: request)
                defer { _ = dataTask.readyState }

                for await sseEvent in dataTask.events() {
                    if Task.isCancelled { break }
                    switch sseEvent {
                    case .open:
                        continue
                    case .event(let message):
                        guard let payload = message.data, !payload.isEmpty else { continue }
                        do {
                            let decoded = try GlobalEventDecoder.decode(dataLine: payload)
                            continuation.yield(decoded)
                        } catch {
                            Self.logger.warning("Failed to decode GlobalSseEvent: \(error.localizedDescription, privacy: .public)")
                        }
                    case .error(let error):
                        continuation.finish(throwing: error)
                        return
                    case .closed:
                        continuation.finish()
                        return
                    }
                }
                continuation.finish()
            }

            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }
}
