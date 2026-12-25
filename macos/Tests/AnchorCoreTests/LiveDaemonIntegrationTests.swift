import AnchorAPI
import AnchorCore
import Foundation
import Testing

@Suite("AnchorCore Seam 1 — Live Loopback Daemon Integration", .serialized)
struct LiveDaemonIntegrationTests {
    private static func repoRootURL() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }

    private static func resolveNodePath() throws -> String {
        let candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
        ]
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return path
        }
        return "/usr/bin/env"
    }

    private final class IsolatedDaemonHarness {
        let rootDir: URL
        let runtimeDir: URL
        let wsAlphaDir: URL
        let wsBrokenDir: URL
        let process: Process
        let endpoint: LoopbackEndpoint

        init() async throws {
            let fm = FileManager.default
            let repoRoot = LiveDaemonIntegrationTests.repoRootURL()
            let daemonEntry = repoRoot.appendingPathComponent("dist/entry/daemon.js")
            guard fm.fileExists(atPath: daemonEntry.path) else {
                throw AnchorClientFault(
                    code: "INTERNAL",
                    message: "Missing built daemon at \(daemonEntry.path). Run `pnpm build` first."
                )
            }

            let tempRoot = fm.temporaryDirectory.appendingPathComponent(
                "anchor-swift-e2e-\(UUID().uuidString.prefix(8))",
                isDirectory: true
            )
            self.rootDir = tempRoot
            self.runtimeDir = tempRoot.appendingPathComponent("runtime", isDirectory: true)
            self.wsAlphaDir = tempRoot.appendingPathComponent("ws-alpha", isDirectory: true)
            self.wsBrokenDir = tempRoot.appendingPathComponent("ws-broken", isDirectory: true)

            try fm.createDirectory(at: runtimeDir, withIntermediateDirectories: true)
            try fm.createDirectory(at: wsAlphaDir, withIntermediateDirectories: true)
            try fm.createDirectory(at: wsBrokenDir, withIntermediateDirectories: true)

            let nodePath = try LiveDaemonIntegrationTests.resolveNodePath()
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: nodePath)
            proc.arguments = nodePath == "/usr/bin/env" ? ["node", daemonEntry.path] : [daemonEntry.path]

            var env = ProcessInfo.processInfo.environment
            for key in Array(env.keys) where key.hasPrefix("HERDR_") {
                env.removeValue(forKey: key)
            }
            env["ANCHOR_RUNTIME"] = runtimeDir.path
            env["ANCHOR_LOOPBACK"] = "1"
            env["ANCHOR_LOOPBACK_PORT"] = "0"
            env["ANCHOR_HERDR"] = "0"
            proc.environment = env
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice

            try proc.run()
            self.process = proc

            let discovery = LoopbackDiscovery(runtimeDir: runtimeDir)
            var found: LoopbackEndpoint?
            for _ in 0..<80 {
                if case .ready(let ep) = discovery.probe() {
                    found = ep
                    break
                }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            guard let endpoint = found else {
                proc.terminate()
                throw AnchorClientFault(code: "UNAVAILABLE", message: "Timed out waiting for loopback.json")
            }
            self.endpoint = endpoint
        }

        func shutdown() {
            if process.isRunning {
                process.terminate()
                process.waitUntilExit()
            }
            try? FileManager.default.removeItem(at: rootDir)
        }
    }

    @discardableResult
    private func seedPost(
        endpoint: LoopbackEndpoint,
        path: String,
        callerJson: String?,
        body: [String: Any]
    ) async throws -> [String: Any] {
        guard let url = endpoint.baseURL?.appendingPathComponent(path) else {
            throw AnchorClientFault(code: "INVALID_STATE", message: "Bad URL")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let callerJson {
            request.setValue(callerJson, forHTTPHeaderField: "X-Anchor-Caller")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let text = String(data: data, encoding: .utf8) ?? ""
            throw AnchorClientFault(code: "SEED_FAILED", message: "POST \(path) failed: \(text)")
        }
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    @Test("End-to-end Swift AnchorStore against live Node Daemon: Overview, SSE, Ask, Deliver, Notice & Wake timeline")
    @MainActor
    func fullEndToEndWorkflow() async throws {
        let harness = try await IsolatedDaemonHarness()
        defer { harness.shutdown() }

        let endpoint = harness.endpoint
        let fm = FileManager.default
        let attrs = try fm.attributesOfItem(atPath: LoopbackDiscovery(runtimeDir: harness.runtimeDir).loopbackFileURL.path)
        let posixMode = (attrs[.posixPermissions] as? NSNumber)?.intValue ?? 0
        #expect((posixMode & 0o777) == 0o600)

        let firstmateCaller = #"{"_tag":"Firstmate","leaseGen":1}"#
        let boardCaller = #"{"_tag":"Board"}"#

        for (dir, id) in [(harness.wsAlphaDir, "ws-alpha"), (harness.wsBrokenDir, "ws-broken")] {
            let anchorDir = dir.appendingPathComponent(".anchor", isDirectory: true)
            try fm.createDirectory(at: anchorDir, withIntermediateDirectories: true)
            try Data(#"{"workspaceId":"\#(id)"}"#.utf8).write(to: anchorDir.appendingPathComponent("config.json"))
            try await seedPost(
                endpoint: endpoint,
                path: "v1/workspaces/open",
                callerJson: boardCaller,
                body: ["rootPath": dir.path]
            )
        }
        let brokenAnchorDir = harness.wsBrokenDir.appendingPathComponent(".anchor")
        try fm.removeItem(at: brokenAnchorDir)
        try Data("not-a-directory".utf8).write(to: brokenAnchorDir)

        try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/lease",
            callerJson: boardCaller,
            body: [
                "opId": "op-lease-1",
                "holderId": "fm-holder",
                "sessionFile": "/tmp/anchor-test-fm.jsonl",
                "takeover": false,
            ]
        )
        try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/mates",
            callerJson: firstmateCaller,
            body: ["opId": "op-mate-1", "mateId": "dev-1", "mandate": "Build macOS client", "standing": false]
        )
        let attachResp = try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/mates/dev-1/attach",
            callerJson: firstmateCaller,
            body: [
                "opId": "op-attach-1",
                "binding": ["_tag": "CodexApp", "threadId": "th-1", "cwd": harness.wsAlphaDir.path],
            ]
        )
        let assignmentDict = attachResp["assignment"] as? [String: Any]
        let mateGen = (assignmentDict?["generation"] as? Int) ?? 1
        let mateCaller = #"{"_tag":"Mate","mateId":"dev-1","generation":\#(mateGen)}"#
        try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/tracks",
            callerJson: firstmateCaller,
            body: ["opId": "op-trk-1", "trackId": "trk-ui", "mateId": "dev-1", "title": "Native macOS app"]
        )

        try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/asks",
            callerJson: firstmateCaller,
            body: [
                "opId": "op-ask-1",
                "askId": "ask-design",
                "trackId": "trk-ui",
                "question": "确认面板宽度方案？",
                "options": [
                    ["id": "a", "label": "单栏 408pt", "tradeoff": "最轻巧，贴近 ChatGPT Dot"],
                    ["id": "b", "label": "双栏 720pt", "tradeoff": "信息多但占画面"],
                ],
            ]
        )
        try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/delivers",
            callerJson: mateCaller,
            body: [
                "opId": "op-dlv-1",
                "deliverId": "dlv-accept",
                "trackId": "trk-ui",
                "to": "user",
                "body": "完成菜单栏与浮窗核心",
                "evidence": ["swift test 100% passed"],
                "assumptions": ["默认快捷键使用 Option+Shift+Space"],
            ]
        )
        try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/delivers",
            callerJson: mateCaller,
            body: [
                "opId": "op-dlv-2",
                "deliverId": "dlv-rework",
                "trackId": "trk-ui",
                "to": "user",
                "body": "初版打包脚本",
                "evidence": ["build-app.sh"],
                "assumptions": [],
            ]
        )
        try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/notices",
            callerJson: nil,
            body: [
                "noticeId": "ntc-1",
                "trackId": "trk-ui",
                "kind": "info",
                "summary": "打包脚手架已就绪",
                "evidence": "macos/scripts/build-app.sh",
            ]
        )

        let suiteName = "dev.sayori.anchor.live.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let transport = LiveAnchorTransport()
        let discovery = LoopbackDiscovery(runtimeDir: harness.runtimeDir)
        let store = AnchorStore(discovery: discovery, transport: transport, preferences: AppPreferences(defaults: defaults))

        let synced = await store.probeAndSyncOnce()
        #expect(synced == true)
        #expect(store.connectionState.isConnected)
        #expect(store.readyWorkspaces.count == 1)
        #expect(store.readyWorkspaces.first?.workspaceId == "ws-alpha")
        #expect(store.readyWorkspaces.first?.firstmateLease?.sessionFile == "/tmp/anchor-test-fm.jsonl")
        #expect(store.workspaces.contains(where: {
            if case .unavailable(let id, _, _, _) = $0 { return id == "ws-broken" }
            return false
        }))
        #expect(store.allInboxCards.count == 4)

        var receivedEvents: [GlobalEvent] = []
        let sseTask = Task {
            for try await event in transport.subscribeGlobalEvents(endpoint: endpoint) {
                receivedEvents.append(event)
                if case .nudgeBatch = event {
                    break
                }
            }
        }
        for _ in 0..<40 {
            if receivedEvents.contains(where: { if case .connected = $0 { return true }; return false }) {
                break
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        #expect(receivedEvents.contains(where: { if case .connected = $0 { return true }; return false }))

        try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/asks",
            callerJson: firstmateCaller,
            body: [
                "opId": "op-ask-live",
                "askId": "ask-live",
                "trackId": "trk-ui",
                "question": "实时推送验证？",
                "options": [],
            ]
        )
        for _ in 0..<60 {
            if receivedEvents.contains(where: { if case .nudgeBatch = $0 { return true }; return false }) {
                break
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        sseTask.cancel()
        let invalidatedEvent = receivedEvents.first {
            if case .workspaceInvalidated(let wsId, _, let reason) = $0 {
                return wsId == "ws-alpha" && reason == .store
            }
            return false
        }
        #expect(invalidatedEvent != nil)
        let nudgeEvent = receivedEvents.first {
            if case .nudgeBatch(let wsId, let ids, _, _, _) = $0 {
                return wsId == "ws-alpha" && ids.contains(where: { $0.contains("ask-live") })
            }
            return false
        }
        #expect(nudgeEvent != nil)

        await store.refreshNow()
        #expect(store.allInboxCards.count == 5)

        let noticeCard = try #require(store.allInboxCards.first(where: {
            if case .notice(let id, _, _, _, _) = $0.payload { return id == "ntc-1" }
            return false
        }))
        await store.ackNotice(card: noticeCard)
        #expect(store.errorBanner == nil)
        #expect(!store.allInboxCards.contains(where: { $0.id == noticeCard.id }))

        let askCard = try #require(store.allInboxCards.first(where: {
            if case .ask(let id, _, _, _, _, _) = $0.payload { return id == "ask-design" }
            return false
        }))
        await store.replyToAsk(card: askCard, quote: "单栏 408pt", selectedOptionId: "a")
        #expect(store.errorBanner == nil)
        #expect(!store.allInboxCards.contains(where: { $0.id == askCard.id }))

        let freeTextAsk = try #require(store.allInboxCards.first(where: {
            if case .ask(let id, _, _, _, _, _) = $0.payload { return id == "ask-live" }
            return false
        }))
        await store.replyToAsk(card: freeTextAsk, quote: "确认通过实时推送验证", selectedOptionId: nil)
        #expect(store.errorBanner == nil)
        #expect(!store.allInboxCards.contains(where: { $0.id == freeTextAsk.id }))

        let acceptCard = try #require(store.allInboxCards.first(where: {
            if case .deliver(let id, _, _, _, _, _, _) = $0.payload { return id == "dlv-accept" }
            return false
        }))
        await store.acceptDeliver(
            card: acceptCard,
            note: "视觉和交互很满意",
            promotedAssumptions: ["默认快捷键使用 Option+Shift+Space"]
        )
        #expect(store.errorBanner == nil)
        #expect(!store.allInboxCards.contains(where: { $0.id == acceptCard.id }))

        guard let decisionsUrl = endpoint.baseURL?.appendingPathComponent("v1/workspaces/ws-alpha/decisions") else {
            throw AnchorClientFault(code: "INVALID_STATE", message: "Bad decisions URL")
        }
        var decReq = URLRequest(url: URL(string: "\(decisionsUrl.absoluteString)?heavyOnly=true")!)
        decReq.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        decReq.setValue(boardCaller, forHTTPHeaderField: "X-Anchor-Caller")
        let (decData, _) = try await URLSession.shared.data(for: decReq)
        let decText = String(data: decData, encoding: .utf8) ?? ""
        #expect(decText.contains("Option+Shift+Space"))

        let reworkCard = try #require(store.allInboxCards.first(where: {
            if case .deliver(let id, _, _, _, _, _, _) = $0.payload { return id == "dlv-rework" }
            return false
        }))
        await store.requestDeliverEvidence(card: reworkCard, request: "请补充 codesign --verify 证据")
        #expect(store.errorBanner == nil)
        try await seedPost(
            endpoint: endpoint,
            path: "v1/workspaces/ws-alpha/delivers/dlv-rework/evidence",
            callerJson: mateCaller,
            body: [
                "_tag": "Provide",
                "opId": "op-ev-provide-1",
                "note": "已补充 codesign 输出",
                "evidence": ["codesign --verify ok"],
            ]
        )
        await store.refreshNow()
        let returnedReworkCard = try #require(store.allInboxCards.first(where: {
            if case .deliver(let id, _, _, _, _, _, _) = $0.payload { return id == "dlv-rework" }
            return false
        }))
        await store.rejectDeliver(card: returnedReworkCard, reason: "缺少图标生成步骤，请返工")
        #expect(store.errorBanner == nil)
        #expect(!store.allInboxCards.contains(where: { $0.id == returnedReworkCard.id }))
        #expect(store.readyWorkspaces.first?.settledDelivers.contains(where: { $0.deliverId == "dlv-rework" }) == true)

        await store.reopenDeliver(workspaceId: "ws-alpha", deliverId: "dlv-rework", reason: "补充验证后重新审阅")
        #expect(store.errorBanner == nil)
        #expect(store.allInboxCards.contains(where: {
            if case .deliver(let id, _, _, _, _, _, _) = $0.payload { return id == "dlv-rework" }
            return false
        }))

        let wakeSent = await store.wakeMate(workspaceId: "ws-alpha", mateId: "dev-1", message: "辛苦补齐图标和签名验证")
        #expect(wakeSent == true)
        #expect(store.errorBanner == nil)

        let relayCard = try #require(store.allInboxCards.first(where: {
            if case .needsRelay(_, _, _, let message) = $0.payload {
                return message.contains("辛苦补齐图标和签名验证")
            }
            return false
        }))
        #expect(relayCard.payload.allowsCopyRawMessage == true)

        await store.settleWakeCard(card: relayCard)
        #expect(store.errorBanner == nil)
        #expect(!store.allInboxCards.contains(where: { $0.id == relayCard.id }))
    }

    @Test("Live pi --mode rpc handshake, get_state, get_available_models, and graceful shutdown")
    func livePiRpcHandshake() async throws {
        let piPath = try #require(ProcessPathResolver.resolveExecutable(named: "pi"))
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("anchor-pi-rpc-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let config = PiRpcLaunchConfig(
            workspaceId: "rpc-smoke",
            workspaceRoot: tempDir.path,
            holderId: "anchor-dot-smoke"
        )
        let client = try PiRpcClient(config: config, executablePath: piPath)
        defer {
            Task { await client.shutdownGracefully() }
        }

        let state = try await client.getState()
        #expect(state.isStreaming == false)
        let models = try await client.getAvailableModels()
        #expect(!models.isEmpty)
        await client.shutdownGracefully()
    }
}
