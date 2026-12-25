import AnchorAPI
import Foundation
import OpenAPIRuntime

public enum WireMapper {
    public static func mapOverview(_ response: Components.Schemas.OverviewResponse) -> OverviewSnapshot {
        let entries = response.workspaces.compactMap { entry -> WorkspaceEntryState? in
            if let ready = entry.value1 {
                return .ready(mapWorkspaceView(ready.view, rootPath: ready.rootPath))
            }
            if let unavailable = entry.value2 {
                return .unavailable(
                    workspaceId: unavailable.workspaceId,
                    rootPath: unavailable.rootPath,
                    code: unavailable.fault.code.rawValue,
                    message: unavailable.fault.message
                )
            }
            return nil
        }
        return OverviewSnapshot(
            daemonPid: response.daemon.pid,
            socketPath: response.daemon.socketPath,
            workspaces: entries
        )
    }

    public static func mapWorkspaceView(
        _ view: Components.Schemas.WorkspaceView,
        rootPath: String
    ) -> WorkspaceSnapshot {
        let asksById = Dictionary(uniqueKeysWithValues: view.asks.map { ($0.askId, $0) })
        let deliversById = Dictionary(uniqueKeysWithValues: view.delivers.map { ($0.deliverId, $0) })
        let noticesById = Dictionary(uniqueKeysWithValues: view.notices.map { ($0.noticeId, $0) })

        let lease = view.firstmateLease.map {
            FirstmateLeaseInfo(
                leaseGen: $0.leaseGen,
                holderId: $0.holderId,
                sessionFile: $0.sessionFile,
                acquiredAt: $0.acquiredAt
            )
        }
        let firstmatePresence = mapPresence(view.firstmatePresence)
        let mates = view.mates.map(mapMateView)
        let inbox = view.inbox.compactMap { item in
            mapInboxItem(
                item,
                workspaceId: view.workspaceId,
                asksById: asksById,
                deliversById: deliversById,
                noticesById: noticesById
            )
        }

        let settledDelivers: [SettledDeliverInfo] = view.delivers.compactMap { deliver in
            if deliver.state.value2 != nil {
                return SettledDeliverInfo(
                    deliverId: deliver.deliverId,
                    trackId: deliver.trackId,
                    mateId: deliver.mateId,
                    body: deliver.body,
                    verdictLabel: "已验收",
                    updatedAt: deliver.updatedAt
                )
            }
            if deliver.state.value3 != nil {
                return SettledDeliverInfo(
                    deliverId: deliver.deliverId,
                    trackId: deliver.trackId,
                    mateId: deliver.mateId,
                    body: deliver.body,
                    verdictLabel: "已退回",
                    updatedAt: deliver.updatedAt
                )
            }
            return nil
        }.sorted { $0.updatedAt > $1.updatedAt }

        return WorkspaceSnapshot(
            workspaceId: view.workspaceId,
            rootPath: rootPath,
            revision: view.revision,
            firstmateLease: lease,
            firstmatePresence: firstmatePresence,
            mates: mates,
            inbox: InboxPrioritySorter.sort(inbox),
            settledDelivers: settledDelivers,
            waitingCount: view.waiting.count,
            reworkCount: view.reworkObligations.count
        )
    }

    public static func mapPresence(_ presence: Components.Schemas.StationPresence?) -> StationPresenceInfo {
        guard let presence else {
            return StationPresenceInfo(status: .offline, lastSeenAt: nil)
        }
        let status = PresenceStatus(rawValue: presence.status.rawValue) ?? .offline
        return StationPresenceInfo(status: status, lastSeenAt: presence.lastSeenAt)
    }

    public static func mapStation(_ station: Components.Schemas.Station) -> StationRef {
        if let mate = station.value2 {
            return .mate(mate.mateId)
        }
        return .firstmate
    }

    public static func makeWireStation(_ station: StationRef) -> Components.Schemas.Station {
        switch station {
        case .firstmate:
            return Components.Schemas.Station(value1: .init(_tag: .Firstmate), value2: nil)
        case .mate(let mateId):
            return Components.Schemas.Station(value1: nil, value2: .init(_tag: .Mate, mateId: mateId))
        }
    }

    public static func mapWakeTarget(_ target: Components.Schemas.WakeTarget) -> WakeTargetInfo {
        if let mate = target.value2 {
            return .mate(mateId: mate.mateId, generation: mate.generation)
        }
        return .firstmate(leaseGen: target.value1?.leaseGen ?? 0)
    }

    private static func mapMateView(_ row: Components.Schemas.WorkspaceMateView) -> MateSummary {
        let activeTrack = row.activeTrack.map { track in
            TrackInfo(
                trackId: track.trackId,
                mateId: track.mateId,
                title: track.title,
                isActive: track.status == .active,
                summary: track.summary
            )
        }
        let continuity = row.mate.continuity.map {
            MateContinuityInfo(summary: $0.summary, refs: $0.refs)
        }
        let assignment = row.assignment.map(mapAssignment)
        return MateSummary(
            mateId: row.mate.mateId,
            mandate: row.mate.mandate,
            standing: row.mate.standing,
            continuity: continuity,
            activeTrack: activeTrack,
            assignment: assignment,
            presence: mapPresence(row.presence),
            pendingWakeCount: row.wakes.count
        )
    }

    private static func mapAssignment(_ assignment: Components.Schemas.Assignment) -> MateAssignmentInfo {
        if let managed = assignment.state.value1 {
            return MateAssignmentInfo(
                generation: assignment.generation,
                isManaged: true,
                preset: managed.preset,
                host: mapCliBinding(managed.handle.binding),
                updatedAt: assignment.updatedAt
            )
        }
        if let companion = assignment.state.value2 {
            return MateAssignmentInfo(
                generation: assignment.generation,
                isManaged: false,
                preset: nil,
                host: mapHostBinding(companion.binding),
                updatedAt: assignment.updatedAt
            )
        }
        let reason = assignment.state.value3?.reason ?? "未绑定"
        return MateAssignmentInfo(
            generation: assignment.generation,
            isManaged: false,
            preset: nil,
            host: .unbound(reason: reason),
            updatedAt: assignment.updatedAt
        )
    }

    private static func mapHostBinding(_ binding: Components.Schemas.HostBinding) -> HostKindInfo {
        if let cli = binding.value1 {
            return mapCliBinding(cli)
        }
        if let app = binding.value2 {
            if let codex = app.value1 {
                return .codexApp(threadId: codex.threadId, cwd: codex.cwd)
            }
            if let agy = app.value2 {
                return .antigravityApp(conversationId: agy.conversationId, workspace: agy.workspace)
            }
        }
        return .unbound(reason: "未知宿主")
    }

    private static func mapCliBinding(_ binding: Components.Schemas.CliHostBinding) -> HostKindInfo {
        if let pi = binding.value1 {
            return .pi(sessionFile: pi.sessionFile, herdrTabId: pi.herdrTabId)
        }
        if let agyCli = binding.value2 {
            return .agyCli(herdrTabId: agyCli.herdrTabId, conversationId: agyCli.conversationId)
        }
        return .unbound(reason: "未知 CLI 宿主")
    }

    private static func mapInboxItem(
        _ item: Components.Schemas.InboxItem,
        workspaceId: String,
        asksById: [String: Components.Schemas.Ask],
        deliversById: [String: Components.Schemas.Deliver],
        noticesById: [String: Components.Schemas.Notice]
    ) -> InboxCard? {
        if let askItem = item.value1 {
            let fullAsk = asksById[askItem.askId]
            let options = (fullAsk?.options ?? []).map {
                AskOptionInfo(id: $0.id, label: $0.label, tradeoff: $0.tradeoff)
            }
            let payload = InboxCardPayload.ask(
                askId: askItem.askId,
                version: fullAsk?.version ?? 1,
                asker: mapStation(askItem.asker),
                trackId: askItem.trackId,
                question: askItem.question,
                options: options
            )
            return InboxCard(workspaceId: workspaceId, payload: payload, timestampMs: fullAsk?.updatedAt ?? 0)
        }

        if let deliverItem = item.value2 {
            let fullDeliver = deliversById[deliverItem.deliverId]
            let payload = InboxCardPayload.deliver(
                deliverId: deliverItem.deliverId,
                trackId: deliverItem.trackId,
                mateId: deliverItem.mateId,
                body: deliverItem.body,
                evidence: fullDeliver?.evidence ?? [],
                assumptions: deliverItem.assumptions,
                reworkOf: fullDeliver?.reworkOf
            )
            return InboxCard(workspaceId: workspaceId, payload: payload, timestampMs: fullDeliver?.updatedAt ?? 0)
        }

        if let relay = item.value3 {
            let payload = InboxCardPayload.needsRelay(
                wakeId: relay.wakeId,
                target: mapWakeTarget(relay.target),
                reason: relay.reason,
                message: relay.message
            )
            return InboxCard(workspaceId: workspaceId, payload: payload, timestampMs: 0)
        }

        if let unknown = item.value4 {
            let payload = InboxCardPayload.unknownCheck(
                wakeId: unknown.wakeId,
                target: mapWakeTarget(unknown.target),
                reason: unknown.reason,
                queueId: unknown.queueId
            )
            return InboxCard(workspaceId: workspaceId, payload: payload, timestampMs: 0)
        }

        if let notice = item.value5 {
            let fullNotice = noticesById[notice.noticeId]
            let payload = InboxCardPayload.notice(
                noticeId: notice.noticeId,
                trackId: notice.trackId,
                kind: notice.kind,
                summary: notice.summary,
                evidence: fullNotice?.evidence ?? ""
            )
            return InboxCard(workspaceId: workspaceId, payload: payload, timestampMs: 0)
        }

        return nil
    }

    public static func mapFault(_ fault: Components.Schemas.FaultEncoded) -> AnchorClientFault {
        AnchorClientFault(code: fault.code.rawValue, message: fault.message)
    }

    public static func makeOpId(prefix: String = "op") -> String {
        "\(prefix)-\(UUID().uuidString.lowercased())"
    }

    public static func makePromotedDecisionId(deliverId: String, index: Int) -> String {
        let shortId = UUID().uuidString.lowercased().prefix(8)
        let safeDeliver = String(deliverId.prefix(40))
        return "dec-\(safeDeliver)-\(index + 1)-\(shortId)"
    }
}
