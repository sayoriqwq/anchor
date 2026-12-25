import AnchorCore
import CoreGraphics
import Foundation
import Testing

@Suite("AnchorCore Seam 2 — Window Geometry, EscapeStack, Markdown, Receipts & State Machine")
struct CoreLogicTests {
    @Test("PanelMetrics computes default frame and clamps oversized or off-screen frames inside visible screen")
    func windowGeometryClampsFrames() {
        let smallScreen = CGRect(x: 0, y: 0, width: 1280, height: 720)

        let defaultFrame = PanelMetrics.defaultWindowFrame(in: smallScreen)
        #expect(defaultFrame.width == PanelMetrics.defaultWindowSize.width)
        #expect(defaultFrame.height == PanelMetrics.defaultWindowSize.height)
        #expect(defaultFrame.maxX <= smallScreen.maxX - PanelMetrics.screenMargin)
        #expect(defaultFrame.minX >= smallScreen.minX + PanelMetrics.screenMargin)
        #expect(defaultFrame.minY >= smallScreen.minY + PanelMetrics.screenMargin)
        #expect(defaultFrame.maxY <= smallScreen.maxY - PanelMetrics.screenMargin)

        let offscreenGiant = CGRect(x: 4000, y: -500, width: 1600, height: 1400)
        let clamped = PanelMetrics.clampWindowFrame(offscreenGiant, in: smallScreen)
        #expect(clamped.width <= PanelMetrics.maxWindowSize.width)
        #expect(clamped.height <= smallScreen.height - PanelMetrics.screenMargin * 2)
        #expect(clamped.maxX <= smallScreen.maxX - PanelMetrics.screenMargin)
        #expect(clamped.minY >= smallScreen.minY + PanelMetrics.screenMargin)

        let tiny = CGRect(x: 50, y: 50, width: 100, height: 100)
        let expandedMin = PanelMetrics.clampWindowFrame(tiny, in: smallScreen)
        #expect(expandedMin.width == PanelMetrics.minWindowSize.width)
        #expect(expandedMin.height == PanelMetrics.minWindowSize.height)

        let toast = PanelMetrics.computeHudToastFrame(
            size: CGSize(width: 348, height: 84),
            visibleFrame: smallScreen
        )
        #expect(toast.maxX <= smallScreen.maxX - PanelMetrics.screenMargin)
        #expect(toast.maxY <= smallScreen.maxY - PanelMetrics.screenMargin)
    }

    @Test("Overlay Decision Deck strictly fits between top bar and bottom composer bar")
    func overlayNeverOccludesComposer() {
        for height in [
            PanelMetrics.minWindowSize.height,
            PanelMetrics.defaultWindowSize.height,
            PanelMetrics.maxWindowSize.height,
        ] {
            let maxOverlay = PanelMetrics.overlayDecisionMaxHeight(windowHeight: height)
            let totalReserved = PanelMetrics.headerReservedHeight + PanelMetrics.composerReservedHeight
            #expect(maxOverlay > 0)
            #expect(maxOverlay + totalReserved <= height)
        }
    }

    @Test("EscapeStack unwinds overlay layers before composer draft, then hides window")
    func escapeStackPriorityOrder() {
        #expect(
            EscapeStack.resolve(
                EscapeContext(
                    isIdentityMenuOpen: true,
                    isSettingsOpen: true,
                    hasActiveInlineForm: true,
                    hasActiveDecisionTextInput: true,
                    isDecisionDeckExpanded: true,
                    isNowDrawerOpen: true,
                    hasComposerDraft: true
                )
            ) == .closeIdentityMenu
        )
        #expect(
            EscapeStack.resolve(
                EscapeContext(
                    isSettingsOpen: true,
                    hasActiveInlineForm: true,
                    hasActiveDecisionTextInput: true,
                    isDecisionDeckExpanded: true,
                    hasComposerDraft: true
                )
            ) == .closeSettings
        )
        #expect(
            EscapeStack.resolve(
                EscapeContext(
                    hasActiveInlineForm: true,
                    hasActiveDecisionTextInput: true,
                    isDecisionDeckExpanded: true,
                    hasComposerDraft: true
                )
            ) == .cancelInlineForm
        )
        #expect(
            EscapeStack.resolve(
                EscapeContext(
                    hasActiveInlineForm: false,
                    hasActiveDecisionTextInput: true,
                    isDecisionDeckExpanded: true,
                    hasComposerDraft: true
                )
            ) == .clearDecisionTextInput
        )
        #expect(
            EscapeStack.resolve(
                EscapeContext(
                    isDecisionDeckExpanded: true,
                    isNowDrawerOpen: true,
                    hasComposerDraft: true
                )
            ) == .collapseDecisionDeck
        )
        #expect(
            EscapeStack.resolve(
                EscapeContext(isNowDrawerOpen: true, hasComposerDraft: true)
            ) == .closeNowDrawer
        )
        #expect(
            EscapeStack.resolve(EscapeContext(hasComposerDraft: true)) == .clearComposerDraft
        )
        #expect(EscapeStack.resolve(EscapeContext()) == .hideWindow)
    }

    @Test("MarkdownBlockParser splits headings, lists, blockquotes, dividers, and streaming code blocks")
    func markdownBlockParsing() {
        let md = """
        ## 进展摘要

        已完成基础改造，要点如下：

        - 支持独立浮层窗口
        - 支持画布直排 Markdown

        1. 重启后台服务
        2. 验证流式对话

        > 审批卡片只覆盖历史区。

        ---

        ```swift
        let answer = 42
        ```
        """
        let blocks = MarkdownBlockParser.parse(md)
        #expect(blocks.count == 7)
        #expect(blocks[0] == .heading(level: 2, text: "进展摘要"))
        #expect(blocks[1] == .paragraph(text: "已完成基础改造，要点如下："))
        #expect(blocks[2] == .bulletList(items: ["支持独立浮层窗口", "支持画布直排 Markdown"]))
        #expect(blocks[3] == .orderedList(items: [
            MarkdownOrderedItem(number: 1, text: "重启后台服务"),
            MarkdownOrderedItem(number: 2, text: "验证流式对话"),
        ]))
        #expect(blocks[4] == .blockquote(text: "审批卡片只覆盖历史区。"))
        #expect(blocks[5] == .divider)
        #expect(blocks[6] == .codeBlock(language: "swift", code: "let answer = 42"))

        // Streaming unclosed code fence still renders safely as a code block.
        let streaming = "正在输出：\n```ts\nconst x = 1"
        let streamBlocks = MarkdownBlockParser.parse(streaming)
        #expect(streamBlocks == [
            .paragraph(text: "正在输出："),
            .codeBlock(language: "ts", code: "const x = 1"),
        ])

        // Inline triple-backtick spans, H5, tilde fences, and "- -" must not misparse.
        let edgeCases = """
        ##### 五级标题

        ```let x = 1``` 是一段行内代码

        - -

        + 加号列表项
          续行内容

        ~~~bash
        echo ok
        ~~~
        """
        let edgeBlocks = MarkdownBlockParser.parse(edgeCases)
        #expect(edgeBlocks == [
            .heading(level: 5, text: "五级标题"),
            .paragraph(text: "```let x = 1``` 是一段行内代码"),
            .bulletList(items: ["-"]),
            .bulletList(items: ["加号列表项\n续行内容"]),
            .codeBlock(language: "bash", code: "echo ok"),
        ])
    }

    @Test("Anchor tool labels, real tool schemas, and result strings generate structured AnchorActionReceipt")
    func anchorToolReceiptSummaries() {
        let settleReceipt = PiRpcEventDecoder.parseAnchorReceipt(
            toolName: "anchor_deliver_settle",
            args: ["deliverId": "dlv-42", "action": "Accept", "judgedBy": "user", "quote": "没问题"],
            isRunning: false
        )
        #expect(settleReceipt == AnchorActionReceipt(actionTitle: "已验收交付", target: "dlv-42", detail: "没问题"))
        #expect(settleReceipt?.headline == "已验收交付 dlv-42")

        let refinedSettle = PiRpcEventDecoder.refineAnchorReceipt(
            existing: settleReceipt,
            toolName: "anchor_deliver_settle",
            resultText: #"[Quote Echo · deliver=dlv-42] Accepted by user: "没问题" (decisions=2, rev=9)"#,
            isError: false
        )
        #expect(refinedSettle == AnchorActionReceipt(actionTitle: "已验收交付", target: "dlv-42", detail: "晋升 2 条决定，没问题"))

        let viewZeroReceipt = PiRpcEventDecoder.refineAnchorReceipt(
            existing: nil,
            toolName: "anchor_view",
            resultText: "workspace=sais rev=3 mates=0 inbox=0 waiting=0 delivers=0 reworks=0",
            isError: false
        )
        #expect(viewZeroReceipt == AnchorActionReceipt(actionTitle: "已查看工作区", target: "sais", detail: ""))

        let viewNonZeroReceipt = PiRpcEventDecoder.refineAnchorReceipt(
            existing: nil,
            toolName: "anchor_view",
            resultText: "workspace=demo rev=9 mates=2 inbox=4 waiting=2 delivers=1 reworks=0",
            isError: false
        )
        #expect(viewNonZeroReceipt == AnchorActionReceipt(actionTitle: "已查看工作区", target: "demo", detail: "2 位成员  4 项待批"))

        let heavyBatch = PiRpcEventDecoder.parseAnchorReceipt(
            toolName: "anchor_decision_record",
            args: ["items": [["decisionId": "dec-1", "heavy": true, "quote": "独立浮层 App"]]],
            isRunning: false
        )
        #expect(heavyBatch == AnchorActionReceipt(actionTitle: "已记录重决定", target: "dec-1", detail: "独立浮层 App"))

        let refinedMultiDecision = PiRpcEventDecoder.refineAnchorReceipt(
            existing: nil,
            toolName: "anchor_decision_record",
            resultText: """
            [Quote Echo · decision=d1] Recorded (heavy): "第一条重决定"
            [Quote Echo · decision=d2] Recorded (light): "第二条轻决定" (rev=11)
            """,
            isError: false
        )
        #expect(refinedMultiDecision == AnchorActionReceipt(actionTitle: "已记录重决定", target: "共 2 条", detail: "第一条重决定"))

        let wakeQuoteReceipt = PiRpcEventDecoder.parseAnchorReceipt(
            toolName: "anchor_wake",
            args: ["mateId": "dev-1", "userQuote": "请补充测试"],
            isRunning: true
        )
        #expect(wakeQuoteReceipt == AnchorActionReceipt(actionTitle: "正在派发唤醒", target: "@dev-1", detail: "请补充测试"))

        let refinedWake = PiRpcEventDecoder.refineAnchorReceipt(
            existing: wakeQuoteReceipt,
            toolName: "anchor_wake",
            resultText: "vertical wake sent wake=w-7 to=dev-1 rev=3",
            isError: false
        )
        #expect(refinedWake == AnchorActionReceipt(actionTitle: "已派发唤醒", target: "@dev-1", detail: "请补充测试"))

        let escalateReceipt = PiRpcEventDecoder.parseAnchorReceipt(
            toolName: "anchor_deliver_escalate",
            args: ["deliverId": "dlv-7", "note": "请最终拍板"],
            isRunning: false
        )
        #expect(escalateReceipt == AnchorActionReceipt(actionTitle: "已转交交付审阅", target: "dlv-7", detail: "请最终拍板"))

        let noticeReceipt = PiRpcEventDecoder.parseAnchorReceipt(
            toolName: "anchor_notice_ack",
            args: ["noticeId": "ntc-9"],
            isRunning: false
        )
        #expect(noticeReceipt == AnchorActionReceipt(actionTitle: "已确认通知", target: "ntc-9", detail: ""))

        let coordReceipt = PiRpcEventDecoder.parseAnchorReceipt(
            toolName: "anchor_coord_respond",
            args: ["coordId": "crd-3", "response": "优先修接口"],
            isRunning: false
        )
        #expect(coordReceipt == AnchorActionReceipt(actionTitle: "已回复协作请求", target: "crd-3", detail: "优先修接口"))

        let followupReceipt = PiRpcEventDecoder.parseAnchorReceipt(
            toolName: "anchor_followup_update",
            args: ["followupId": "fup-2", "status": "resolved", "disposition": "已落地"],
            isRunning: false
        )
        #expect(followupReceipt == AnchorActionReceipt(actionTitle: "已完成待接续", target: "fup-2", detail: "已落地"))

        let bgReceipt = PiRpcEventDecoder.parseAnchorReceipt(
            toolName: "anchor_bg_run",
            args: ["command": "pnpm verify"],
            isRunning: true
        )
        #expect(bgReceipt == AnchorActionReceipt(actionTitle: "正在执行后台命令", target: "pnpm verify", detail: ""))

        let anchorTool = ToolActivity(id: "t1", toolName: "anchor_decision_record", summary: "已记录重决定", anchorReceipt: heavyBatch)
        let readTool = ToolActivity(id: "t2", toolName: "read", summary: "已读取文件")
        #expect(anchorTool.isAnchorAction == true)
        #expect(readTool.isAnchorAction == false)
    }

    @Test("UnknownCheck strictly forbids copy-raw-message while NeedsRelay exposes it")
    func unknownCheckNoCopyGuardrail() {
        let relay = InboxCardPayload.needsRelay(
            wakeId: "w-relay",
            target: .mate(mateId: "worker", generation: 1),
            reason: "Companion app requires manual relay",
            message: "Please review PR #42"
        )
        #expect(relay.allowsCopyRawMessage == true)
        #expect(relay.rawRelayMessage == "Please review PR #42")

        let unknown = InboxCardPayload.unknownCheck(
            wakeId: "w-unknown",
            target: .mate(mateId: "worker", generation: 1),
            reason: "Delivery outcome unknown",
            queueId: "q-9981"
        )
        #expect(unknown.allowsCopyRawMessage == false)
        #expect(unknown.rawRelayMessage == nil)
    }

    @Test("InboxPrioritySorter prioritizes urgent kinds and handles 50+ worst-case cards deterministically")
    func inboxSortingAndWorstCaseData() {
        var cards: [InboxCard] = []
        for idx in 0..<55 {
            let payload: InboxCardPayload
            switch idx % 5 {
            case 0:
                payload = .deliver(
                    deliverId: "dlv-\(idx)",
                    trackId: "trk-\(idx)",
                    mateId: "mate-very-long-identifier-\(idx)",
                    body: String(repeating: "超长中文交付描述与unbreakable_token_path/a/b/c/d ", count: 6),
                    evidence: ["/very/deep/unbreakable/path/to/artifact/\(idx)/report.log"],
                    assumptions: ["假设 \(idx)"],
                    reworkOf: nil
                )
            case 1:
                payload = .ask(
                    askId: "ask-\(idx)",
                    version: 1,
                    asker: .firstmate,
                    trackId: nil,
                    question: "问题 \(idx)：是否允许零停机切换？",
                    options: []
                )
            case 2:
                payload = .notice(
                    noticeId: "ntc-\(idx)",
                    trackId: nil,
                    kind: "lease_changed",
                    summary: "通知 \(idx)",
                    evidence: ""
                )
            case 3:
                payload = .needsRelay(
                    wakeId: "rel-\(idx)",
                    target: .firstmate(leaseGen: 2),
                    reason: "需接力 \(idx)",
                    message: "原文 \(idx)"
                )
            default:
                payload = .unknownCheck(
                    wakeId: "unk-\(idx)",
                    target: .mate(mateId: "m1", generation: 3),
                    reason: "未知投递 \(idx)",
                    queueId: "queue-\(idx)"
                )
            }
            cards.append(InboxCard(workspaceId: idx % 2 == 0 ? "sayori" : "sais", payload: payload, timestampMs: idx * 1000))
        }

        let sorted = InboxPrioritySorter.sort(cards)
        #expect(sorted.count == 55)
        for i in 1..<sorted.count {
            #expect(sorted[i - 1].payload.kind <= sorted[i].payload.kind)
        }
        #expect(sorted.first?.payload.kind == .unknownCheck)
        #expect(sorted.last?.payload.kind == .deliver)

        let truncated = TextFormatting.middleTruncate("/Users/sayori/workspace/projects/sayori/anchor/macos/Sources/AnchorApp/DotPanelView.swift", maxCharacters: 32)
        #expect(truncated.count == 32)
        #expect(truncated.contains("…"))

        let over32KB = String(repeating: "汉", count: 12_000)
        #expect(!TextFormatting.isWithinWireBudget(over32KB))
        #expect(!TextFormatting.isWithinWireBudget("   \n\t  "))
        #expect(TextFormatting.isWithinWireBudget("可以，按 A 方案继续"))
    }

    @Test("AppPreferences persists window frame, pinned state, and toast setting in isolated suite")
    func preferencesIsolatedSuite() {
        let suiteName = "dev.sayori.anchor.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let prefs = AppPreferences(defaults: defaults)
        #expect(prefs.savedWindowFrame == nil)
        #expect(prefs.isWindowPinned == false)
        #expect(prefs.hudToastEnabled == true)

        let customFrame = CGRect(x: 320, y: 180, width: 460, height: 680)
        prefs.savedWindowFrame = customFrame
        prefs.isWindowPinned = true
        prefs.hudToastEnabled = false
        prefs.selectedWorkspaceId = "sayori"

        let reloaded = AppPreferences(defaults: defaults)
        #expect(reloaded.savedWindowFrame == customFrame)
        #expect(reloaded.isWindowPinned == true)
        #expect(reloaded.hudToastEnabled == false)
        #expect(reloaded.selectedWorkspaceId == "sayori")
    }

    @Test("LoopbackDiscovery distinguishes offline, UDS-only, invalid descriptor, and live endpoint")
    func loopbackDiscoveryStates() throws {
        let fm = FileManager.default
        let tempDir = fm.temporaryDirectory.appendingPathComponent("anchor-probe-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempDir) }

        let discovery = LoopbackDiscovery(runtimeDir: tempDir)
        #expect(discovery.probe() == .daemonOffline(runtimeDir: tempDir.path))

        fm.createFile(atPath: discovery.socketFileURL.path, contents: Data())
        #expect(discovery.probe() == .daemonOffline(runtimeDir: tempDir.path))

        try Data("{not-json".utf8).write(to: discovery.loopbackFileURL)
        if case .invalidDescriptor = discovery.probe() {
        } else {
            Issue.record("Expected invalidDescriptor")
        }

        let endpoint = LoopbackEndpoint(
            version: "v1",
            host: "127.0.0.1",
            port: 49152,
            token: "test-token-123",
            pid: Int(ProcessInfo.processInfo.processIdentifier)
        )
        try JSONEncoder().encode(endpoint).write(to: discovery.loopbackFileURL)
        #expect(discovery.probe() == .ready(endpoint))
    }

    @Test("GlobalEventDecoder decodes all 4 GlobalSseEvent variants")
    func globalEventDecoderRoundtrip() throws {
        let connected = try GlobalEventDecoder.decode(
            dataLine: #"{"_tag":"Connected","daemonPid":1234,"workspaces":[{"workspaceId":"sayori","revision":7}]}"#
        )
        #expect(connected == .connected(daemonPid: 1234, revisions: ["sayori": 7]))

        let registered = try GlobalEventDecoder.decode(
            dataLine: #"{"_tag":"WorkspaceRegistered","workspaceId":"sais","rootPath":"/tmp/sais"}"#
        )
        #expect(registered == .workspaceRegistered(workspaceId: "sais", rootPath: "/tmp/sais"))

        let invalidated = try GlobalEventDecoder.decode(
            dataLine: #"{"_tag":"WorkspaceInvalidated","workspaceId":"sayori","revision":8,"reason":"store"}"#
        )
        #expect(invalidated == .workspaceInvalidated(workspaceId: "sayori", revision: 8, reason: .store))

        let nudge = try GlobalEventDecoder.decode(
            dataLine: #"{"_tag":"NudgeBatch","workspaceId":"sayori","ids":["ask:a1:v1"],"urgent":false,"count":1,"headline":"Need decision"}"#
        )
        #expect(nudge == .nudgeBatch(workspaceId: "sayori", ids: ["ask:a1:v1"], urgent: false, count: 1, headline: "Need decision"))

        #expect(throws: AnchorClientFault.self) {
            _ = try GlobalEventDecoder.decode(dataLine: #"{"_tag":"UnknownFutureTag"}"#)
        }
    }

    @Test("PiLineSplitter splits strictly on LF and preserves Unicode U+2028/U+2029 inside JSON")
    func piLineSplitterStrictLF() {
        var splitter = PiLineSplitter()
        let lineWithUnicodeSep = "{\"type\":\"message_update\",\"assistantMessageEvent\":{\"type\":\"text_delta\",\"contentIndex\":0,\"delta\":\"hello\u{2028}world\u{2029}!\"}}\r\n{\"type\":\"agent_settled\",\"aborted\":false}\n"
        let bytes = Data(lineWithUnicodeSep.utf8)
        let mid = bytes.count / 2
        let first = splitter.append(bytes[..<mid])
        let second = splitter.append(bytes[mid...])
        let all = first + second
        #expect(all.count == 2)

        let decoded1 = PiRpcEventDecoder.decodeLine(all[0])
        #expect(decoded1 == .textDelta(contentIndex: 0, delta: "hello\u{2028}world\u{2029}!"))
        let decoded2 = PiRpcEventDecoder.decodeLine(all[1])
        #expect(decoded2 == .agentSettled(aborted: false))
    }

    @Test("PiJsonlReader follows active branch, captures model/thinking changes, and attaches toolResult details")
    func piJsonlActiveBranchParsing() {
        let jsonl = """
        {"type":"session","version":3,"id":"sess-1","timestamp":"2026-12-25T10:00:00.000Z","cwd":"/tmp/ws"}
        {"type":"model_change","id":"mc1","parentId":null,"timestamp":"2026-12-25T10:00:00.500Z","provider":"openai","modelId":"gpt-5"}
        {"type":"thinking_level_change","id":"tl1","parentId":"mc1","timestamp":"2026-12-25T10:00:00.800Z","thinkingLevel":"high"}
        {"type":"message","id":"sys1","parentId":"tl1","timestamp":"2026-12-25T10:00:01.000Z","message":{"role":"system","content":"prompt","timestamp":1000}}
        {"type":"message","id":"u1","parentId":"sys1","timestamp":"2026-12-25T10:00:02.000Z","message":{"role":"user","content":"第一句提问","timestamp":2000}}
        {"type":"message","id":"a-abandoned","parentId":"u1","timestamp":"2026-12-25T10:00:03.000Z","message":{"role":"assistant","content":[{"type":"text","text":"被放弃的分支"}],"timestamp":3000}}
        {"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-25T10:00:04.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"tc1","name":"read"},{"type":"toolCall","id":"tc2","name":"anchor_deliver_settle","arguments":{"deliverId":"dlv-9","action":"Accept","judgedBy":"user","quote":"同意验收"}},{"type":"text","text":"主分支回复"}],"timestamp":4000}}
        {"type":"message","id":"tr1","parentId":"a1","timestamp":"2026-12-25T10:00:05.000Z","message":{"role":"toolResult","toolCallId":"tc1","toolName":"read","content":[{"type":"text","text":"ENOENT missing"}],"isError":true,"timestamp":5000}}
        {"type":"message","id":"tr2","parentId":"tr1","timestamp":"2026-12-25T10:00:05.500Z","message":{"role":"toolResult","toolCallId":"tc2","toolName":"anchor_deliver_settle","content":[{"type":"text","text":"[Quote Echo · deliver=dlv-9] Accepted by user: \\"同意验收\\" (decisions=1, rev=4)"}],"isError":false,"timestamp":5500}}
        {"type":"message","id":"u2","parentId":"tr2","timestamp":"2026-12-25T10:00:06.000Z","message":{"role":"user","content":"第二句追问","timestamp":6000}}
        {"type":"message","id":"a2","parentId":"u2","timestamp":"2026-12-25T10:00:07.000Z","message":{"role":"assistant","content":[{"type":"text","text":"收到第二句"}],"timestamp":7000}}
        """
        let snapshot = PiJsonlReader.parseActiveBranchSnapshot(data: Data(jsonl.utf8))
        #expect(snapshot.modelProvider == "openai")
        #expect(snapshot.modelId == "gpt-5")
        #expect(snapshot.thinkingLevel == "high")

        let messages = snapshot.messages
        #expect(messages.count == 4)
        #expect(messages[0].role == .user && messages[0].text == "第一句提问")
        #expect(messages[1].role == .assistant && messages[1].text == "主分支回复")
        #expect(messages[1].tools.count == 2)
        #expect(messages[1].tools[0].isError == true)
        #expect(messages[1].tools[0].detail.contains("ENOENT"))
        #expect(messages[1].tools[1].anchorReceipt == AnchorActionReceipt(actionTitle: "已验收交付", target: "dlv-9", detail: "晋升 1 条决定，同意验收"))
        #expect(!messages[1].tools[1].detail.contains("[Quote Echo"))
        #expect(messages[2].role == .user && messages[2].text == "第二句追问")
        #expect(messages[3].role == .assistant && messages[3].text == "收到第二句")
        #expect(!messages.contains(where: { $0.text.contains("被放弃") }))
    }

    @Test("FirstmateOwnershipResolver enforces single-entrance state transitions")
    func ownershipResolverStates() {
        let idleLease = FirstmateLeaseInfo(leaseGen: 2, holderId: "pi-terminal", sessionFile: "/tmp/s.jsonl", acquiredAt: 100)
        #expect(
            FirstmateOwnershipResolver.resolve(
                lease: nil,
                presence: StationPresenceInfo(status: .offline),
                localHolderId: nil,
                localSessionFile: nil,
                isLocalStarting: false,
                isLocalRunning: false
            ) == .offline
        )
        #expect(
            FirstmateOwnershipResolver.resolve(
                lease: idleLease,
                presence: StationPresenceInfo(status: .online),
                localHolderId: nil,
                localSessionFile: nil,
                isLocalStarting: false,
                isLocalRunning: false
            ) == .terminalIdle(holderId: "pi-terminal", sessionFile: "/tmp/s.jsonl")
        )
        #expect(
            FirstmateOwnershipResolver.resolve(
                lease: idleLease,
                presence: StationPresenceInfo(status: .busy),
                localHolderId: nil,
                localSessionFile: nil,
                isLocalStarting: false,
                isLocalRunning: false
            ) == .terminalBusy(holderId: "pi-terminal", sessionFile: "/tmp/s.jsonl")
        )
        #expect(
            FirstmateOwnershipResolver.resolve(
                lease: FirstmateLeaseInfo(leaseGen: 3, holderId: "anchor-dot-sayori", sessionFile: "/tmp/s.jsonl", acquiredAt: 200),
                presence: StationPresenceInfo(status: .online),
                localHolderId: "anchor-dot-sayori",
                localSessionFile: "/tmp/s.jsonl",
                isLocalStarting: false,
                isLocalRunning: true
            ) == .dotOwned(holderId: "anchor-dot-sayori", sessionFile: "/tmp/s.jsonl")
        )
    }

    @Test("PiPresetLoader reads surface.json and filters Pi presets with default first")
    func piPresetLoaderReadsConfig() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent("anchor-cfg-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }

        try Data(#"{"herdr":{"enabled":true},"loopback":{"enabled":true},"roles":{"firstmate":"gpt-astra"}}"#.utf8)
            .write(to: dir.appendingPathComponent("surface.json"))
        try Data(#"{"presets":{"ds-opencode":{"host":"Pi","provider":"opencode","model":"deepseek","thinkingLevel":"medium"},"gpt-astra":{"host":"Pi","model":"gpt-5","thinkingLevel":"high"},"agy-cli":{"host":"AgyCli","model":"gemini"}}}"#.utf8)
            .write(to: dir.appendingPathComponent("presets.json"))

        let cfg = PiPresetLoader.load(configDir: dir)
        #expect(cfg.herdrEnabled == true)
        #expect(cfg.loopbackEnabled == true)
        #expect(cfg.defaultFirstmatePreset == "gpt-astra")
        #expect(cfg.piPresets.count == 2)
        #expect(cfg.piPresets.first?.id == "gpt-astra")
        #expect(cfg.piPresets.first?.isDefaultFirstmate == true)
    }

    @Test("AnchorClientFault and PiRpcError never expose raw internal error codes or paths")
    func friendlyErrorsHideInternals() {
        let fault = AnchorClientFault(code: "INVALID_STATE", message: "No active Firstmate lease to wake.")
        #expect(!fault.userFriendlyMessage.contains("INVALID_STATE"))
        #expect(!fault.userFriendlyMessage.contains("lease"))

        let rpcErr = PiRpcError.commandFailed(command: "set_model", detail: "Internal EPIPE /Users/secret/path")
        let desc = rpcErr.errorDescription ?? ""
        #expect(!desc.contains("EPIPE"))
        #expect(!desc.contains("/Users/secret"))
    }

    @Test("AnchorStore performs silent idle takeover, keeps chat focus on cross-workspace toasts, wakes Mates, and enforces busy guard")
    @MainActor
    func anchorStoreFirstmateChatLifecycle() async throws {
        let fm = FileManager.default
        let tempDir = fm.temporaryDirectory.appendingPathComponent("anchor-store-chat-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempDir) }

        let sessionPath = tempDir.appendingPathComponent("fm-session.jsonl").path
        try Data("""
        {"type":"session","version":3,"id":"s1","timestamp":"2026-12-25T10:00:00.000Z","cwd":"/tmp"}
        {"type":"message","id":"u0","parentId":null,"timestamp":"2026-12-25T10:00:01.000Z","message":{"role":"user","content":"旧对话","timestamp":1000}}
        {"type":"message","id":"a0","parentId":"u0","timestamp":"2026-12-25T10:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"旧回复"}],"timestamp":2000}}
        """.utf8).write(to: URL(fileURLWithPath: sessionPath))

        let configDir = tempDir.appendingPathComponent("cfg", isDirectory: true)
        try fm.createDirectory(at: configDir, withIntermediateDirectories: true)
        try Data(#"{"herdr":{"enabled":true},"loopback":{"enabled":true},"roles":{"firstmate":"ds-opencode"}}"#.utf8)
            .write(to: configDir.appendingPathComponent("surface.json"))
        try Data(#"{"presets":{"ds-opencode":{"host":"Pi","provider":"opencode","model":"deepseek","thinkingLevel":"medium"},"gpt-astra":{"host":"Pi","model":"gpt-5","thinkingLevel":"high"}}}"#.utf8)
            .write(to: configDir.appendingPathComponent("presets.json"))

        let endpoint = LoopbackEndpoint(
            version: "v1",
            host: "127.0.0.1",
            port: 49999,
            token: "tok",
            pid: Int(ProcessInfo.processInfo.processIdentifier)
        )
        let discovery = LoopbackDiscovery(runtimeDir: tempDir)
        try JSONEncoder().encode(endpoint).write(to: discovery.loopbackFileURL)

        let saisCard = InboxCard(
            workspaceId: "sais",
            payload: .ask(askId: "ask-sais", version: 1, asker: .firstmate, trackId: nil, question: "Sais 确认？", options: []),
            timestampMs: 999
        )
        let fakeTransport = FakeOverviewTransport(
            workspaces: [
                WorkspaceSnapshot(
                    workspaceId: "sayori",
                    rootPath: tempDir.path,
                    revision: 1,
                    firstmateLease: FirstmateLeaseInfo(leaseGen: 2, holderId: "pi-terminal", sessionFile: sessionPath, acquiredAt: 100),
                    firstmatePresence: StationPresenceInfo(status: .online),
                    mates: [],
                    inbox: [],
                    waitingCount: 0,
                    reworkCount: 0
                ),
                WorkspaceSnapshot(
                    workspaceId: "sais",
                    rootPath: tempDir.path,
                    revision: 1,
                    firstmateLease: nil,
                    firstmatePresence: StationPresenceInfo(status: .offline),
                    mates: [],
                    inbox: [saisCard],
                    waitingCount: 1,
                    reworkCount: 0
                ),
            ]
        )
        let fakeLauncher = FakePiLauncher(sessionFile: sessionPath)

        let suite = "dev.sayori.anchor.chat.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = AnchorStore(
            discovery: discovery,
            transport: fakeTransport,
            piLauncher: fakeLauncher,
            configDir: configDir,
            preferences: AppPreferences(defaults: defaults),
            leaseVerificationIntervalNs: 10_000_000
        )

        #expect(await store.probeAndSyncOnce() == true)
        store.selectWorkspace("sayori")
        #expect(store.activeOwnership.isTerminalIdle)
        for _ in 0..<30 {
            if store.activeMessages.count == 2 { break }
            try await Task.sleep(nanoseconds: 15_000_000)
        }
        #expect(store.activeMessages.count == 2)

        // Clicking a cross-workspace toast opens the decision overlay on that card WITHOUT switching active chat workspace.
        let toast = NudgeToastItem(
            id: "sais:ask:ask-sais:v1",
            workspaceId: "sais",
            headline: "Sais 确认？",
            count: 1,
            urgent: false,
            targetCardId: saisCard.id
        )
        store.openCardFromToast(toast)
        #expect(store.isDecisionDeckExpanded == true)
        #expect(store.focusedCardId == saisCard.id)
        #expect(store.activeWorkspace?.workspaceId == "sayori")
        store.isDecisionDeckExpanded = false

        // When terminal already owns Firstmate, handoff focuses existing terminal instead of launching duplicate.
        let focusPlan = await store.prepareHandoffToTerminal()
        #expect(focusPlan == .focusExistingTerminal(workspaceId: "sayori"))

        // Send message -> Dot silently takes over idle terminal session (ZERO system takeover pills!) and streams replies.
        store.composerDraft = "测试双向流式回复"
        await store.sendChatMessage()
        #expect(store.errorBanner == nil)
        #expect(!store.activeMessages.contains(where: { $0.role == .system }))

        let lastConfig = await fakeLauncher.lastLaunchConfig()
        #expect(lastConfig?.forceTakeover == true)
        #expect(lastConfig?.sessionFile == sessionPath)

        let session = try #require(await fakeLauncher.latestSession())
        // Stale Daemon simulation: lease holder never advances to local holder -> triggers needsServiceRestart.
        for _ in 0..<40 {
            if store.needsServiceRestart { break }
            try await Task.sleep(nanoseconds: 15_000_000)
        }
        #expect(store.needsServiceRestart == true)

        // Once Daemon accepts our lease (after service restart), needsServiceRestart clears cleanly.
        await fakeTransport.setLeaseHolder("sayori", holderId: session.holderId)
        await store.refreshNow()
        #expect(store.needsServiceRestart == false)

        await session.emit(.agentStart)
        await session.emit(.messageStart(role: "assistant"))
        // Streaming toolcall_start before messageEnd must decode to nil (never creating an orphaned spinner row).
        let ignoredToolCallStart = PiRpcEventDecoder.decodeLine(
            Data(#"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_start","contentIndex":0,"partial":{"content":[{"type":"toolCall","id":"t1","name":"anchor_deliver_settle"}]}}}"#.utf8)
        )
        #expect(ignoredToolCallStart == nil)
        await session.emit(.messageEnd(role: "assistant", text: "", stopReason: "toolUse", errorMessage: nil))
        let settleStartReceipt = PiRpcEventDecoder.parseAnchorReceipt(
            toolName: "anchor_deliver_settle",
            args: ["deliverId": "dlv-1", "action": "Accept", "judgedBy": "user"],
            isRunning: true
        )
        await session.emit(.toolExecutionStart(toolCallId: "t1", toolName: "anchor_deliver_settle", argsSummary: "dlv-1", anchorReceipt: settleStartReceipt))
        await session.emit(.toolExecutionEnd(
            toolCallId: "t1",
            toolName: "anchor_deliver_settle",
            isError: false,
            durationMs: 12,
            resultSummary: #"[Quote Echo · deliver=dlv-1] Accepted by user (decisions=1, rev=4)"#
        ))
        await session.emit(.textDelta(contentIndex: 0, delta: "收到，"))
        await session.emit(.textDelta(contentIndex: 0, delta: "正在流式回复。"))
        await session.emit(.messageEnd(role: "assistant", text: "收到，正在流式回复。", stopReason: "stop", errorMessage: nil))
        await session.emit(.agentEnd(willRetry: false))
        await session.emit(.messageStart(role: "assistant"))
        await session.emit(.textDelta(contentIndex: 0, delta: "第二段续接回复。"))
        await session.emit(.messageEnd(role: "assistant", text: "第二段续接回复。", stopReason: "stop", errorMessage: nil))
        await session.emit(.agentSettled(aborted: false))

        for _ in 0..<40 {
            if !store.isActiveWorkspaceStreaming,
               store.activeMessages.last?.text == "第二段续接回复。"
            {
                break
            }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        let assistantReplies = store.activeMessages.filter { $0.role == .assistant }
        #expect(assistantReplies.count == 3)
        #expect(assistantReplies[1].text == "收到，正在流式回复。")
        #expect(assistantReplies[1].tools.count == 1)
        #expect(assistantReplies[1].tools[0].isRunning == false)
        #expect(assistantReplies[1].tools[0].isAnchorAction == true)
        #expect(assistantReplies[1].tools[0].anchorReceipt == AnchorActionReceipt(actionTitle: "已验收交付", target: "dlv-1", detail: "晋升 1 条决定"))
        #expect(assistantReplies[2].text == "第二段续接回复。")
        let hasRunningTool = store.activeMessages.flatMap(\.tools).contains { $0.isRunning }
        #expect(hasRunningTool == false)

        // Slash command handled synchronously clears streaming without leaving empty thinking pill.
        await session.setNextDisposition(.handled)
        store.composerDraft = "/compact"
        await store.sendChatMessage()
        #expect(store.isActiveWorkspaceStreaming == false)
        await session.setNextDisposition(.started)

        // Failed prompt restores BOTH draft and attachments and removes ghost user bubble.
        await session.setShouldFailNextPrompt(true)
        let msgCountBeforeFailure = store.activeMessages.count
        store.composerDraft = "失败需要恢复"
        store.addAttachment(ChatAttachment(fileName: "a.txt", filePath: "/tmp/a.txt"))
        await store.sendChatMessage()
        #expect(store.composerDraft == "失败需要恢复")
        #expect(store.composerAttachments.count == 1)
        #expect(store.activeMessages.count == msgCountBeforeFailure)
        store.composerDraft = ""
        store.composerAttachments = []
        await session.setShouldFailNextPrompt(false)

        // Switching preset without explicit provider resolves provider via getAvailableModels().
        let gptPreset = try #require(store.hostConfig.piPresets.first(where: { $0.id == "gpt-astra" }))
        await store.switchPreset(gptPreset)
        #expect(await session.switchedModels() == ["openai/gpt-5"])
        #expect(await session.switchedThinking() == ["high"])

        // Direct Mate wake from Now drawer.
        let woke = await store.wakeMate(workspaceId: "sayori", mateId: "dev-1", message: "核对打包脚本")
        #expect(woke == true)
        #expect(await fakeTransport.wokenMates() == ["sayori:dev-1:核对打包脚本"])

        // When Dot owns Firstmate, handoff stops RPC & launches session.
        let launchPlan = await store.prepareHandoffToTerminal()
        #expect(launchPlan == .launchSession(workspaceId: "sayori", sessionFile: sessionPath))
        #expect(await session.isShutDown() == true)

        // Terminal busy protection blocks sending and prevents spawning a second Pi process.
        await fakeTransport.setLeaseHolder("sayori", holderId: "pi-terminal")
        await fakeTransport.setPresence("sayori", status: .busy)
        await store.refreshNow()
        #expect(store.activeOwnership.isTerminalBusy)
        let launchCountBeforeBusy = await fakeLauncher.launchCount()
        store.composerDraft = "不该抢占"
        await store.sendChatMessage()
        #expect(await fakeLauncher.launchCount() == launchCountBeforeBusy)
        #expect(store.errorBanner != nil)
    }
}

private actor FakeOverviewTransport: AnchorClientTransport {
    private var workspaces: [WorkspaceSnapshot]
    private var sentMateWakes: [String] = []

    init(workspaces: [WorkspaceSnapshot]) {
        self.workspaces = workspaces
    }

    func setPresence(_ workspaceId: String, status: PresenceStatus) {
        guard let idx = workspaces.firstIndex(where: { $0.workspaceId == workspaceId }) else { return }
        let ws = workspaces[idx]
        workspaces[idx] = WorkspaceSnapshot(
            workspaceId: ws.workspaceId,
            rootPath: ws.rootPath,
            revision: ws.revision + 1,
            firstmateLease: ws.firstmateLease,
            firstmatePresence: StationPresenceInfo(status: status),
            mates: ws.mates,
            inbox: ws.inbox,
            settledDelivers: ws.settledDelivers,
            waitingCount: ws.waitingCount,
            reworkCount: ws.reworkCount
        )
    }

    func setLeaseHolder(_ workspaceId: String, holderId: String) {
        guard let idx = workspaces.firstIndex(where: { $0.workspaceId == workspaceId }) else { return }
        let ws = workspaces[idx]
        let old = ws.firstmateLease
        workspaces[idx] = WorkspaceSnapshot(
            workspaceId: ws.workspaceId,
            rootPath: ws.rootPath,
            revision: ws.revision + 1,
            firstmateLease: FirstmateLeaseInfo(
                leaseGen: (old?.leaseGen ?? 0) + 1,
                holderId: holderId,
                sessionFile: old?.sessionFile,
                acquiredAt: (old?.acquiredAt ?? 0) + 100
            ),
            firstmatePresence: ws.firstmatePresence,
            mates: ws.mates,
            inbox: ws.inbox,
            settledDelivers: ws.settledDelivers,
            waitingCount: ws.waitingCount,
            reworkCount: ws.reworkCount
        )
    }

    func wokenMates() -> [String] { sentMateWakes }

    func fetchOverview(endpoint: LoopbackEndpoint) async throws -> OverviewSnapshot {
        OverviewSnapshot(daemonPid: endpoint.pid, socketPath: "/tmp/a.sock", workspaces: workspaces.map { .ready($0) })
    }

    func fetchWorkspaceView(endpoint: LoopbackEndpoint, workspaceId: String, rootPath: String) async throws -> WorkspaceSnapshot {
        workspaces.first(where: { $0.workspaceId == workspaceId }) ?? workspaces[0]
    }

    nonisolated func subscribeGlobalEvents(endpoint: LoopbackEndpoint) -> AsyncThrowingStream<GlobalEvent, Error> {
        AsyncThrowingStream { $0.finish() }
    }
    func replyAsk(endpoint: LoopbackEndpoint, request: AskReplyRequest) async throws {}
    func acceptDeliver(endpoint: LoopbackEndpoint, request: DeliverAcceptRequest) async throws {}
    func rejectDeliver(endpoint: LoopbackEndpoint, request: DeliverRejectRequest) async throws {}
    func requestDeliverEvidence(endpoint: LoopbackEndpoint, request: DeliverEvidenceRequestInput) async throws {}
    func reopenDeliver(endpoint: LoopbackEndpoint, request: DeliverReopenRequest) async throws {}
    func markWakeDone(endpoint: LoopbackEndpoint, workspaceId: String, wakeId: String) async throws {}
    func ackNotice(endpoint: LoopbackEndpoint, workspaceId: String, noticeId: String) async throws {}
    func sendMateWake(endpoint: LoopbackEndpoint, request: MateWakeRequest) async throws {
        sentMateWakes.append("\(request.workspaceId):\(request.mateId):\(request.message)")
    }
}

private actor FakePiSession: PiRpcSessionControlling {
    nonisolated let holderId: String
    nonisolated let events: AsyncStream<PiRpcInboundEvent>
    private let continuation: AsyncStream<PiRpcInboundEvent>.Continuation
    private let sessionFile: String
    private var models: [String] = []
    private var thinking: [String] = []
    private var shutDown = false
    private var nextDisposition: PiPromptDisposition = .started
    private var shouldFailNextPrompt = false

    init(holderId: String, sessionFile: String) {
        self.holderId = holderId
        self.sessionFile = sessionFile
        var captured: AsyncStream<PiRpcInboundEvent>.Continuation?
        self.events = AsyncStream { captured = $0 }
        self.continuation = captured!
    }

    func emit(_ event: PiRpcInboundEvent) {
        continuation.yield(event)
    }

    func setNextDisposition(_ disposition: PiPromptDisposition) {
        nextDisposition = disposition
    }

    func setShouldFailNextPrompt(_ flag: Bool) {
        shouldFailNextPrompt = flag
    }

    func getState() async throws -> PiSessionStateSnapshot {
        PiSessionStateSnapshot(sessionFile: sessionFile, provider: "opencode", modelId: "deepseek", thinkingLevel: "medium", isStreaming: false)
    }

    func getMessages() async throws -> [ChatMessage] { [] }

    func getAvailableModels() async throws -> [PiAvailableModel] {
        [
            PiAvailableModel(provider: "opencode", id: "deepseek"),
            PiAvailableModel(provider: "openai", id: "gpt-5"),
        ]
    }

    func prompt(
        message: String,
        images: [ChatAttachment],
        streamingBehavior: PiStreamingBehavior?
    ) async throws -> PiPromptDisposition {
        if shouldFailNextPrompt {
            throw PiRpcError.commandFailed(command: "prompt", detail: "simulated")
        }
        return nextDisposition
    }

    func abort() async throws {}
    func setModel(provider: String, modelId: String) async throws { models.append("\(provider)/\(modelId)") }
    func setThinkingLevel(_ level: String) async throws { thinking.append(level) }
    func shutdownGracefully() async {
        shutDown = true
        continuation.finish()
    }

    func switchedModels() -> [String] { models }
    func switchedThinking() -> [String] { thinking }
    func isShutDown() -> Bool { shutDown }
}

private actor FakePiLauncher: PiRuntimeLaunching {
    private let sessionFile: String
    private var configs: [PiRpcLaunchConfig] = []
    private var sessions: [FakePiSession] = []

    init(sessionFile: String) {
        self.sessionFile = sessionFile
    }

    func launchSession(config: PiRpcLaunchConfig) async throws -> any PiRpcSessionControlling {
        configs.append(config)
        let session = FakePiSession(holderId: config.holderId, sessionFile: config.sessionFile ?? sessionFile)
        sessions.append(session)
        return session
    }

    func lastLaunchConfig() -> PiRpcLaunchConfig? { configs.last }
    func latestSession() -> FakePiSession? { sessions.last }
    func launchCount() -> Int { configs.count }
}
