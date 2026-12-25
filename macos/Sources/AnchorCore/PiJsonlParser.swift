import Foundation

/// Strict LF-only JSONL frame splitter per Pi RPC protocol specification.
/// Never splits on Unicode U+2028/U+2029 line/paragraph separators, which are valid inside JSON strings.
public struct PiLineSplitter: Sendable {
    private var buffer = Data()

    public init() {}

    public mutating func append(_ chunk: Data) -> [Data] {
        guard !chunk.isEmpty else { return [] }
        buffer.append(chunk)
        var lines: [Data] = []
        var searchStart = buffer.startIndex

        while let lfIndex = buffer[searchStart...].firstIndex(of: 0x0A) {
            var lineEnd = lfIndex
            if lineEnd > searchStart && buffer[buffer.index(before: lineEnd)] == 0x0D {
                lineEnd = buffer.index(before: lineEnd)
            }
            if lineEnd > searchStart {
                lines.append(Data(buffer[searchStart..<lineEnd]))
            }
            searchStart = buffer.index(after: lfIndex)
        }

        if searchStart > buffer.startIndex {
            buffer.removeSubrange(buffer.startIndex..<searchStart)
        }
        return lines
    }

    public mutating func flushTrailing() -> Data? {
        guard !buffer.isEmpty else { return nil }
        var lineEnd = buffer.endIndex
        if lineEnd > buffer.startIndex && buffer[buffer.index(before: lineEnd)] == 0x0D {
            lineEnd = buffer.index(before: lineEnd)
        }
        let trailing = lineEnd > buffer.startIndex ? Data(buffer[buffer.startIndex..<lineEnd]) : nil
        buffer.removeAll(keepingCapacity: false)
        return trailing
    }
}

public enum PiRpcEventDecoder {
    public static func decodeLine(_ data: Data) -> PiRpcInboundEvent? {
        guard let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = raw["type"] as? String
        else {
            return nil
        }

        switch type {
        case "response":
            let id = raw["id"] as? String
            let command = (raw["command"] as? String) ?? ""
            let success = (raw["success"] as? Bool) ?? false
            let error = raw["error"] as? String
            var dataJson: String?
            if let dataObj = raw["data"],
               JSONSerialization.isValidJSONObject(dataObj),
               let encoded = try? JSONSerialization.data(withJSONObject: dataObj),
               let str = String(data: encoded, encoding: .utf8)
            {
                dataJson = str
            }
            return .response(id: id, command: command, success: success, error: error, dataJson: dataJson)

        case "agent_start":
            return .agentStart

        case "agent_end":
            let willRetry = (raw["willRetry"] as? Bool) ?? false
            return .agentEnd(willRetry: willRetry)

        case "agent_settled":
            let aborted = (raw["aborted"] as? Bool) ?? false
            return .agentSettled(aborted: aborted)

        case "message_start":
            let msg = raw["message"] as? [String: Any]
            let role = (msg?["role"] as? String) ?? "assistant"
            return .messageStart(role: role)

        case "message_update":
            guard let inner = raw["assistantMessageEvent"] as? [String: Any],
                  let innerType = inner["type"] as? String
            else {
                return nil
            }
            let contentIndex = (inner["contentIndex"] as? Int) ?? 0
            switch innerType {
            case "text_delta":
                return .textDelta(contentIndex: contentIndex, delta: (inner["delta"] as? String) ?? "")
            case "text_end":
                return .textEnd(contentIndex: contentIndex, content: (inner["content"] as? String) ?? "")
            default:
                return nil
            }

        case "tool_execution_start":
            let toolCallId = (raw["toolCallId"] as? String) ?? UUID().uuidString
            let toolName = (raw["toolName"] as? String) ?? "tool"
            let receipt = parseAnchorReceipt(toolName: toolName, args: raw["args"], isRunning: true)
            let argsSummary = summarizeToolArgs(toolName: toolName, args: raw["args"])
            return .toolExecutionStart(
                toolCallId: toolCallId,
                toolName: toolName,
                argsSummary: argsSummary,
                anchorReceipt: receipt
            )

        case "tool_execution_end":
            let toolCallId = (raw["toolCallId"] as? String) ?? ""
            let toolName = (raw["toolName"] as? String) ?? "tool"
            let isError = (raw["isError"] as? Bool) ?? false
            let durationMs = raw["durationMs"] as? Int
            let resultSummary = extractToolResultSummary(raw["result"], preserveLines: toolName.hasPrefix("anchor_"))
            return .toolExecutionEnd(
                toolCallId: toolCallId,
                toolName: toolName,
                isError: isError,
                durationMs: durationMs,
                resultSummary: resultSummary
            )

        case "message_end":
            guard let msg = raw["message"] as? [String: Any],
                  let role = msg["role"] as? String
            else {
                return nil
            }
            let text = extractMessageText(from: msg["content"])
            let stopReason = msg["stopReason"] as? String
            let errorMessage = msg["errorMessage"] as? String
            return .messageEnd(role: role, text: text, stopReason: stopReason, errorMessage: errorMessage)

        case "thinking_level_changed":
            guard let level = raw["level"] as? String else { return nil }
            return .thinkingLevelChanged(level: level)

        case "extension_error":
            let err = (raw["error"] as? String) ?? "扩展处理发生异常"
            return .extensionError(message: err)

        default:
            return nil
        }
    }

    public static func decodeStateSnapshot(fromDataJson json: String?) -> PiSessionStateSnapshot {
        guard let json,
              let data = json.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return PiSessionStateSnapshot()
        }
        let modelDict = dict["model"] as? [String: Any]
        return PiSessionStateSnapshot(
            sessionFile: dict["sessionFile"] as? String,
            sessionId: dict["sessionId"] as? String,
            provider: modelDict?["provider"] as? String,
            modelId: modelDict?["id"] as? String,
            thinkingLevel: dict["thinkingLevel"] as? String,
            isStreaming: (dict["isStreaming"] as? Bool) ?? false
        )
    }

    public static func decodePromptDisposition(fromDataJson json: String?) -> PiPromptDisposition {
        guard let json,
              let data = json.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let raw = dict["disposition"] as? String,
              let parsed = PiPromptDisposition(rawValue: raw)
        else {
            return .started
        }
        return parsed
    }

    public static func decodeAvailableModels(fromDataJson json: String?) -> [PiAvailableModel] {
        guard let json,
              let data = json.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = dict["models"] as? [[String: Any]]
        else {
            return []
        }
        return list.compactMap { item in
            guard let provider = item["provider"] as? String,
                  let id = item["id"] as? String
            else {
                return nil
            }
            return PiAvailableModel(provider: provider, id: id)
        }
    }

    public static func decodeRpcMessages(fromDataJson json: String?) -> [ChatMessage] {
        guard let json,
              let data = json.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawMessages = dict["messages"] as? [[String: Any]]
        else {
            return []
        }
        var out: [ChatMessage] = []
        for (idx, msg) in rawMessages.enumerated() {
            guard let role = msg["role"] as? String else { continue }
            let ts = (msg["timestamp"] as? Int) ?? 0
            switch role {
            case "user":
                let text = extractMessageText(from: msg["content"]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty {
                    out.append(ChatMessage(id: "rpc-msg-\(idx)", role: .user, text: text, timestampMs: ts))
                }
            case "assistant":
                let text = extractMessageText(from: msg["content"]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty {
                    out.append(ChatMessage(id: "rpc-msg-\(idx)", role: .assistant, text: text, timestampMs: ts))
                }
            default:
                continue
            }
        }
        return out
    }

    static func extractMessageText(from rawContent: Any?) -> String {
        if let str = rawContent as? String {
            return str
        }
        guard let blocks = rawContent as? [[String: Any]] else {
            return ""
        }
        var parts: [String] = []
        for block in blocks {
            if (block["type"] as? String) == "text", let text = block["text"] as? String {
                parts.append(text)
            }
        }
        return parts.joined(separator: "\n")
    }

    public static func friendlyToolLabel(toolName: String, isRunning: Bool) -> String {
        let verb = isRunning ? "正在" : "已"
        switch toolName {
        case "read": return "\(verb)读取文件"
        case "bash": return "\(verb)运行命令"
        case "edit", "write": return "\(verb)修改文件"
        case "grep", "find", "ls": return "\(verb)检索项目"
        case "anchor_view": return "\(verb)查看工作区状态"
        case "anchor_deliver_settle": return "\(verb)结案交付"
        case "anchor_deliver_evidence_request": return "\(verb)发起补证要求"
        case "anchor_deliver_escalate": return "\(verb)转交交付审阅"
        case "anchor_deliver_reopen": return "\(verb)重开交付"
        case "anchor_deliver_cancel": return "\(verb)取消待返工义务"
        case "anchor_decision_record": return "\(verb)记录决策"
        case "anchor_ask_open": return "\(verb)发起待答问题"
        case "anchor_ask_reply": return "\(verb)代录问题答复"
        case "anchor_ask_reopen": return "\(verb)重开问题"
        case "anchor_track_summary": return "\(verb)更新任务进展"
        case "anchor_track_retire": return "\(verb)撤除任务"
        case "anchor_followup_update": return "\(verb)更新待接续事项"
        case "anchor_coord_respond": return "\(verb)回复协作请求"
        case "anchor_wake": return "\(verb)唤醒成员"
        case "anchor_notice_ack": return "\(verb)确认通知"
        case "anchor_bg_run": return "\(verb)执行后台命令"
        case let name where name.hasPrefix("anchor_"):
            return "\(verb)执行工作区协作"
        default:
            return "\(verb)调用 \(toolName)"
        }
    }

    public static func summarizeToolArgs(toolName: String, args: Any?) -> String {
        if let receipt = parseAnchorReceipt(toolName: toolName, args: args, isRunning: false) {
            if !receipt.target.isEmpty && !receipt.detail.isEmpty {
                return "\(receipt.target) \(receipt.detail)"
            }
            return !receipt.target.isEmpty ? receipt.target : receipt.detail
        }
        guard let dict = args as? [String: Any] else { return toolName }
        if let path = dict["path"] as? String {
            return "\(toolName): \(URL(fileURLWithPath: path).lastPathComponent)"
        }
        if let command = dict["command"] as? String {
            let trimmed = TextFormatting.singleLine(command)
            return "\(toolName): \(String(trimmed.prefix(72)))"
        }
        if let pattern = dict["pattern"] as? String {
            return "\(toolName): \(pattern)"
        }
        let keys = dict.keys.sorted().prefix(3).joined(separator: ", ")
        return keys.isEmpty ? toolName : "\(toolName)(\(keys))"
    }

    public static func parseAnchorReceipt(
        toolName: String,
        args: Any?,
        isRunning: Bool
    ) -> AnchorActionReceipt? {
        guard toolName.hasPrefix("anchor_") else { return nil }
        let dict = (args as? [String: Any]) ?? [:]
        let verb = isRunning ? "正在" : "已"

        func clip(_ value: String?, limit: Int = 52) -> String {
            guard let value else { return "" }
            let single = TextFormatting.singleLine(value)
            guard !single.isEmpty else { return "" }
            return single.count > limit ? String(single.prefix(limit)) + "…" : single
        }

        switch toolName {
        case "anchor_deliver_settle":
            let id = (dict["deliverId"] as? String) ?? ""
            let action = ((dict["action"] as? String) ?? "").lowercased()
            let title: String
            switch action {
            case "accept": title = "\(verb)验收交付"
            case "reject": title = "\(verb)退回交付"
            default: title = "\(verb)结案交付"
            }
            let detail = clip((dict["reason"] as? String) ?? (dict["quote"] as? String))
            return AnchorActionReceipt(actionTitle: title, target: id, detail: detail)

        case "anchor_decision_record":
            if let items = dict["items"] as? [[String: Any]], !items.isEmpty {
                let hasHeavy = items.contains { ($0["heavy"] as? Bool) == true }
                let title = hasHeavy ? "\(verb)记录重决定" : "\(verb)记录决定"
                let firstQuote = clip(items.first?["quote"] as? String)
                if items.count == 1 {
                    let id = (items.first?["decisionId"] as? String) ?? ""
                    return AnchorActionReceipt(actionTitle: title, target: id, detail: firstQuote)
                }
                return AnchorActionReceipt(actionTitle: title, target: "共 \(items.count) 条", detail: firstQuote)
            }
            let isHeavy = (dict["heavy"] as? Bool) == true
            let title = isHeavy ? "\(verb)记录重决定" : "\(verb)记录决定"
            let id = (dict["decisionId"] as? String) ?? ""
            let quote = clip(dict["quote"] as? String)
            return AnchorActionReceipt(actionTitle: title, target: id, detail: quote)

        case "anchor_wake":
            let mateId = (dict["mateId"] as? String) ?? ""
            let urgent = (dict["urgent"] as? Bool) == true
            let title = urgent ? "\(verb)紧急唤醒" : "\(verb)派发唤醒"
            let target = mateId.isEmpty ? "" : "@\(mateId)"
            let detail = clip((dict["userQuote"] as? String) ?? (dict["agentStatement"] as? String))
            return AnchorActionReceipt(actionTitle: title, target: target, detail: detail)

        case "anchor_deliver_evidence_request":
            return AnchorActionReceipt(
                actionTitle: "\(verb)要求补证",
                target: (dict["deliverId"] as? String) ?? "",
                detail: clip(dict["request"] as? String)
            )

        case "anchor_deliver_escalate":
            return AnchorActionReceipt(
                actionTitle: "\(verb)转交交付审阅",
                target: (dict["deliverId"] as? String) ?? "",
                detail: clip(dict["note"] as? String)
            )

        case "anchor_deliver_reopen":
            return AnchorActionReceipt(
                actionTitle: "\(verb)重开交付",
                target: (dict["deliverId"] as? String) ?? "",
                detail: clip(dict["reason"] as? String)
            )

        case "anchor_deliver_cancel":
            let mode = (dict["mode"] as? String) ?? ""
            let title = mode == "WaiveRework" ? "\(verb)豁免返工" : "\(verb)撤回交付"
            return AnchorActionReceipt(
                actionTitle: title,
                target: (dict["deliverId"] as? String) ?? "",
                detail: clip(dict["reason"] as? String)
            )

        case "anchor_deliver_submit":
            return AnchorActionReceipt(
                actionTitle: "\(verb)提交交付",
                target: (dict["deliverId"] as? String) ?? "",
                detail: clip(dict["body"] as? String)
            )

        case "anchor_deliver_evidence_provide":
            return AnchorActionReceipt(
                actionTitle: "\(verb)补充交付证据",
                target: (dict["deliverId"] as? String) ?? "",
                detail: clip(dict["note"] as? String)
            )

        case "anchor_ask_open":
            return AnchorActionReceipt(
                actionTitle: "\(verb)发起问题",
                target: (dict["askId"] as? String) ?? "",
                detail: clip(dict["question"] as? String)
            )

        case "anchor_ask_reply":
            return AnchorActionReceipt(
                actionTitle: "\(verb)代录答复",
                target: (dict["askId"] as? String) ?? "",
                detail: clip(dict["quote"] as? String)
            )

        case "anchor_ask_reopen":
            return AnchorActionReceipt(
                actionTitle: "\(verb)重开问题",
                target: (dict["askId"] as? String) ?? "",
                detail: clip(dict["reason"] as? String)
            )

        case "anchor_track_summary":
            return AnchorActionReceipt(
                actionTitle: "\(verb)更新任务进展",
                target: (dict["trackId"] as? String) ?? "",
                detail: clip(dict["summary"] as? String)
            )

        case "anchor_track_retire":
            return AnchorActionReceipt(
                actionTitle: "\(verb)撤除任务",
                target: (dict["trackId"] as? String) ?? "",
                detail: ""
            )

        case "anchor_followup_update":
            let status = (dict["status"] as? String) ?? ""
            let title = status == "resolved" ? "\(verb)完成待接续" : "\(verb)更新待接续"
            return AnchorActionReceipt(
                actionTitle: title,
                target: (dict["followupId"] as? String) ?? "",
                detail: clip(dict["disposition"] as? String)
            )

        case "anchor_coord_open":
            return AnchorActionReceipt(
                actionTitle: "\(verb)发起协作请求",
                target: (dict["coordId"] as? String) ?? "",
                detail: clip(dict["summary"] as? String)
            )

        case "anchor_coord_respond":
            return AnchorActionReceipt(
                actionTitle: "\(verb)回复协作请求",
                target: (dict["coordId"] as? String) ?? "",
                detail: clip(dict["response"] as? String)
            )

        case "anchor_notice_ack":
            return AnchorActionReceipt(
                actionTitle: "\(verb)确认通知",
                target: (dict["noticeId"] as? String) ?? "",
                detail: ""
            )

        case "anchor_bg_run":
            return AnchorActionReceipt(
                actionTitle: "\(verb)执行后台命令",
                target: clip(dict["command"] as? String, limit: 36),
                detail: ""
            )

        case "anchor_mate_update":
            return AnchorActionReceipt(
                actionTitle: "\(verb)更新成员摘要",
                target: "",
                detail: clip(dict["summary"] as? String)
            )

        case "anchor_view":
            return AnchorActionReceipt(actionTitle: "\(verb)查看工作区状态")

        default:
            let target = (dict["deliverId"] as? String)
                ?? (dict["trackId"] as? String)
                ?? (dict["askId"] as? String)
                ?? (dict["mateId"] as? String)
                ?? (dict["noticeId"] as? String)
                ?? (dict["coordId"] as? String)
                ?? (dict["followupId"] as? String)
                ?? ""
            return AnchorActionReceipt(actionTitle: "\(verb)执行工作区协作", target: target)
        }
    }

    public static func refineAnchorReceipt(
        existing: AnchorActionReceipt?,
        toolName: String,
        resultText: String,
        isError: Bool
    ) -> AnchorActionReceipt? {
        guard toolName.hasPrefix("anchor_") else { return existing }
        let baseTitle = (existing?.actionTitle ?? friendlyToolLabel(toolName: toolName, isRunning: false))
            .replacingOccurrences(of: "正在", with: "已")
        let baseTarget = existing?.target ?? ""
        let baseDetail = existing?.detail ?? ""

        let trimmedResult = TextFormatting.singleLine(resultText)
        if isError {
            let failTitle = baseTitle.hasPrefix("已") ? String(baseTitle.dropFirst()) + "失败" : baseTitle + "失败"
            let cleanErr = trimmedResult.isEmpty ? baseDetail : String(trimmedResult.prefix(96))
            return AnchorActionReceipt(actionTitle: failTitle, target: baseTarget, detail: cleanErr)
        }

        func tokenValue(_ key: String, in text: String) -> String? {
            let prefix = "\(key)="
            guard let range = text.range(of: prefix) else { return nil }
            let tail = text[range.upperBound...]
            let end = tail.firstIndex(where: { $0 == " " || $0 == "]" || $0 == ")" || $0 == "," }) ?? tail.endIndex
            let val = String(tail[..<end])
            return val.isEmpty ? nil : val
        }

        func quotedText(in text: String) -> String? {
            guard let start = text.firstIndex(of: "\""),
                  let end = text[text.index(after: start)...].lastIndex(of: "\"")
            else { return nil }
            let val = String(text[text.index(after: start)..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
            return val.isEmpty ? nil : val
        }

        switch toolName {
        case "anchor_deliver_settle":
            let id = tokenValue("deliver", in: trimmedResult) ?? baseTarget
            if trimmedResult.contains("Accepted by user") {
                var detail = baseDetail
                if let countStr = tokenValue("decisions", in: trimmedResult), let count = Int(countStr), count > 0 {
                    let badge = "晋升 \(count) 条决定"
                    detail = detail.isEmpty ? badge : "\(badge)，\(detail)"
                }
                return AnchorActionReceipt(actionTitle: "已验收交付", target: id, detail: detail)
            }
            if trimmedResult.contains("Rejected") {
                return AnchorActionReceipt(actionTitle: "已退回交付", target: id, detail: baseDetail)
            }
            return AnchorActionReceipt(actionTitle: baseTitle, target: id, detail: baseDetail)

        case "anchor_decision_record":
            let lines = resultText
                .components(separatedBy: .newlines)
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { $0.contains("Recorded (") }
            let isHeavy = trimmedResult.contains("Recorded (heavy)") || baseTitle.contains("重决定")
            let title = isHeavy ? "已记录重决定" : "已记录决定"
            let target: String
            if lines.count > 1 {
                target = "共 \(lines.count) 条"
            } else {
                target = tokenValue("decision", in: trimmedResult) ?? baseTarget
            }
            let quote = quotedText(in: lines.first ?? trimmedResult).map { String($0.prefix(52)) } ?? baseDetail
            return AnchorActionReceipt(actionTitle: title, target: target, detail: quote)

        case "anchor_wake":
            let toMate = tokenValue("to", in: trimmedResult).map { "@\($0)" } ?? baseTarget
            return AnchorActionReceipt(actionTitle: baseTitle, target: toMate, detail: baseDetail)

        case "anchor_ask_reply":
            let id = tokenValue("ask", in: trimmedResult) ?? baseTarget
            let quote = quotedText(in: trimmedResult).map { String($0.prefix(52)) } ?? baseDetail
            return AnchorActionReceipt(actionTitle: "已代录答复", target: id, detail: quote)

        case "anchor_ask_open", "anchor_ask_reopen",
             "anchor_deliver_evidence_request", "anchor_deliver_escalate",
             "anchor_deliver_reopen", "anchor_deliver_submit",
             "anchor_deliver_evidence_provide", "anchor_notice_ack",
             "anchor_coord_open", "anchor_coord_respond":
            let id = tokenValue("id", in: trimmedResult) ?? baseTarget
            return AnchorActionReceipt(actionTitle: baseTitle, target: id, detail: baseDetail)

        case "anchor_deliver_cancel":
            let id = tokenValue("id", in: trimmedResult) ?? baseTarget
            let title = trimmedResult.contains("rework waived") ? "已豁免返工"
                : (trimmedResult.contains("withdrawn") ? "已撤回交付" : baseTitle)
            return AnchorActionReceipt(actionTitle: title, target: id, detail: baseDetail)

        case "anchor_followup_update":
            let id = tokenValue("id", in: trimmedResult) ?? baseTarget
            let title = tokenValue("status", in: trimmedResult) == "resolved" ? "已完成待接续" : baseTitle
            return AnchorActionReceipt(actionTitle: title, target: id, detail: baseDetail)

        case "anchor_track_summary", "anchor_track_retire":
            let id = tokenValue("track", in: trimmedResult) ?? baseTarget
            return AnchorActionReceipt(actionTitle: baseTitle, target: id, detail: baseDetail)

        case "anchor_bg_run":
            if let jobId = tokenValue("job", in: trimmedResult) {
                return AnchorActionReceipt(actionTitle: "已转入后台执行", target: baseTarget.isEmpty ? jobId : baseTarget, detail: "任务 \(jobId)")
            }
            return AnchorActionReceipt(actionTitle: baseTitle, target: baseTarget, detail: baseDetail)

        case "anchor_view":
            let ws = tokenValue("workspace", in: trimmedResult) ?? baseTarget
            let matesCount = tokenValue("mates", in: trimmedResult).flatMap(Int.init) ?? 0
            let inboxCount = tokenValue("inbox", in: trimmedResult).flatMap(Int.init) ?? 0
            let parts = [
                matesCount > 0 ? "\(matesCount) 位成员" : nil,
                inboxCount > 0 ? "\(inboxCount) 项待批" : nil,
            ].compactMap { $0 }
            return AnchorActionReceipt(
                actionTitle: "已查看工作区",
                target: ws,
                detail: parts.joined(separator: "  ")
            )

        default:
            return AnchorActionReceipt(actionTitle: baseTitle, target: baseTarget, detail: baseDetail)
        }
    }

    private static func extractToolResultSummary(_ rawResult: Any?, preserveLines: Bool = false) -> String {
        guard let dict = rawResult as? [String: Any] else { return "" }
        let text = extractMessageText(from: dict["content"]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return "" }
        if preserveLines {
            return String(text.prefix(600))
        }
        let single = TextFormatting.singleLine(text)
        return String(single.prefix(160))
    }
}

/// Read-only parser for Pi's standard `.jsonl` session tree format (`session-format.md`).
public enum PiJsonlReader {
    private struct RawEntry {
        let id: String
        let parentId: String?
        let type: String
        let timestampMs: Int
        let payload: [String: Any]
    }

    public static func readActiveBranch(atPath path: String, limit: Int = 60) -> [ChatMessage] {
        readActiveBranchSnapshot(atPath: path, limit: limit).messages
    }

    public static func readActiveBranchSnapshot(atPath path: String, limit: Int = 60) -> PiSessionArchiveSnapshot {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)), !data.isEmpty else {
            return PiSessionArchiveSnapshot(messages: [])
        }
        return parseActiveBranchSnapshot(data: data, limit: limit)
    }

    public static func parseActiveBranch(data: Data, limit: Int = 60) -> [ChatMessage] {
        parseActiveBranchSnapshot(data: data, limit: limit).messages
    }

    public static func parseActiveBranchSnapshot(data: Data, limit: Int = 60) -> PiSessionArchiveSnapshot {
        var splitter = PiLineSplitter()
        var lines = splitter.append(data)
        if let trailing = splitter.flushTrailing() {
            lines.append(trailing)
        }

        var entriesById: [String: RawEntry] = [:]
        var orderedEntries: [RawEntry] = []

        for line in lines {
            guard let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
                  let type = obj["type"] as? String,
                  type != "session",
                  let id = obj["id"] as? String
            else {
                continue
            }
            let parentId = obj["parentId"] as? String
            let ts = parseTimestampMs(obj["timestamp"])
            let entry = RawEntry(id: id, parentId: parentId, type: type, timestampMs: ts, payload: obj)
            entriesById[id] = entry
            orderedEntries.append(entry)
        }

        guard let leaf = orderedEntries.last else {
            return PiSessionArchiveSnapshot(messages: [])
        }

        var branch: [RawEntry] = []
        var visited = Set<String>()
        var cursor: RawEntry? = leaf
        while let current = cursor, !visited.contains(current.id) {
            visited.insert(current.id)
            branch.append(current)
            if let parentId = current.parentId {
                cursor = entriesById[parentId]
            } else {
                cursor = nil
            }
        }
        branch.reverse()

        var messages: [ChatMessage] = []
        var pendingTools: [ToolActivity] = []
        var latestProvider: String?
        var latestModelId: String?
        var latestThinkingLevel: String?

        for entry in branch {
            switch entry.type {
            case "model_change":
                latestProvider = entry.payload["provider"] as? String
                latestModelId = entry.payload["modelId"] as? String

            case "thinking_level_change":
                latestThinkingLevel = entry.payload["thinkingLevel"] as? String

            case "message":
                guard let msg = entry.payload["message"] as? [String: Any],
                      let role = msg["role"] as? String
                else {
                    continue
                }
                let msgTs = (msg["timestamp"] as? Int) ?? entry.timestampMs
                switch role {
                case "user":
                    if !pendingTools.isEmpty {
                        messages.append(
                            ChatMessage(
                                id: "tools-\(entry.id)",
                                role: .assistant,
                                text: "",
                                tools: pendingTools,
                                timestampMs: msgTs
                            )
                        )
                        pendingTools.removeAll()
                    }
                    let text = PiRpcEventDecoder.extractMessageText(from: msg["content"]).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty {
                        messages.append(
                            ChatMessage(
                                id: entry.id,
                                role: .user,
                                text: text,
                                timestampMs: msgTs
                            )
                        )
                    }
                case "assistant":
                    let text = PiRpcEventDecoder.extractMessageText(from: msg["content"]).trimmingCharacters(in: .whitespacesAndNewlines)
                    let blockTools = extractToolCalls(from: msg["content"])
                    if !blockTools.isEmpty {
                        pendingTools.append(contentsOf: blockTools)
                    }
                    if !text.isEmpty {
                        messages.append(
                            ChatMessage(
                                id: entry.id,
                                role: .assistant,
                                text: text,
                                tools: pendingTools,
                                timestampMs: msgTs
                            )
                        )
                        pendingTools.removeAll()
                    }
                case "toolResult":
                    let toolName = (msg["toolName"] as? String) ?? "tool"
                    let toolCallId = (msg["toolCallId"] as? String) ?? entry.id
                    let isError = (msg["isError"] as? Bool) ?? false
                    let resultText = PiRpcEventDecoder.extractMessageText(from: msg["content"]).trimmingCharacters(in: .whitespacesAndNewlines)
                    let detail = String(TextFormatting.singleLine(resultText).prefix(160))

                    func applyResult(to tool: inout ToolActivity) {
                        tool.isRunning = false
                        tool.isError = isError
                        if tool.isAnchorAction {
                            let refined = PiRpcEventDecoder.refineAnchorReceipt(
                                existing: tool.anchorReceipt,
                                toolName: tool.toolName,
                                resultText: resultText,
                                isError: isError
                            )
                            tool.anchorReceipt = refined
                            if let refined {
                                tool.summary = refined.headline
                                tool.detail = refined.detail
                            }
                        } else if !detail.isEmpty {
                            tool.detail = detail
                        }
                    }

                    if let idx = pendingTools.firstIndex(where: { $0.id == toolCallId }) {
                        applyResult(to: &pendingTools[idx])
                    } else if let msgIdx = messages.lastIndex(where: { m in
                        m.role == .assistant && m.tools.contains(where: { $0.id == toolCallId })
                    }), let toolIdx = messages[msgIdx].tools.firstIndex(where: { $0.id == toolCallId }) {
                        applyResult(to: &messages[msgIdx].tools[toolIdx])
                    } else {
                        let refined = PiRpcEventDecoder.refineAnchorReceipt(
                            existing: nil,
                            toolName: toolName,
                            resultText: resultText,
                            isError: isError
                        )
                        pendingTools.append(
                            ToolActivity(
                                id: toolCallId,
                                toolName: toolName,
                                summary: refined?.headline ?? PiRpcEventDecoder.friendlyToolLabel(toolName: toolName, isRunning: false),
                                detail: refined?.detail ?? detail,
                                isRunning: false,
                                isError: isError,
                                anchorReceipt: refined
                            )
                        )
                    }
                default:
                    continue
                }

            case "custom_message":
                guard (entry.payload["display"] as? Bool) ?? true else { continue }
                let text = PiRpcEventDecoder.extractMessageText(from: entry.payload["content"]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty {
                    messages.append(
                        ChatMessage(
                            id: entry.id,
                            role: .user,
                            text: text,
                            timestampMs: entry.timestampMs
                        )
                    )
                }

            default:
                continue
            }
        }

        if !pendingTools.isEmpty {
            messages.append(
                ChatMessage(
                    id: "tools-tail",
                    role: .assistant,
                    text: "",
                    tools: pendingTools,
                    timestampMs: leaf.timestampMs
                )
            )
        }

        let trimmedMessages = messages.count > limit ? Array(messages.suffix(limit)) : messages
        return PiSessionArchiveSnapshot(
            messages: trimmedMessages,
            modelProvider: latestProvider,
            modelId: latestModelId,
            thinkingLevel: latestThinkingLevel
        )
    }

    private static func extractToolCalls(from rawContent: Any?) -> [ToolActivity] {
        guard let blocks = rawContent as? [[String: Any]] else { return [] }
        var out: [ToolActivity] = []
        for block in blocks where (block["type"] as? String) == "toolCall" {
            let id = (block["id"] as? String) ?? UUID().uuidString
            let name = (block["name"] as? String) ?? "tool"
            let receipt = PiRpcEventDecoder.parseAnchorReceipt(toolName: name, args: block["arguments"], isRunning: false)
            let detail = receipt?.detail ?? PiRpcEventDecoder.summarizeToolArgs(toolName: name, args: block["arguments"])
            out.append(
                ToolActivity(
                    id: id,
                    toolName: name,
                    summary: receipt?.headline ?? PiRpcEventDecoder.friendlyToolLabel(toolName: name, isRunning: false),
                    detail: detail,
                    isRunning: false,
                    isError: false,
                    anchorReceipt: receipt
                )
            )
        }
        return out
    }

    private static func parseTimestampMs(_ raw: Any?) -> Int {
        if let intVal = raw as? Int { return intVal }
        guard let str = raw as? String else { return 0 }
        if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(str) {
            return Int(date.timeIntervalSince1970 * 1000)
        }
        if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: false).parse(str) {
            return Int(date.timeIntervalSince1970 * 1000)
        }
        return 0
    }
}

public enum PiPresetLoader {
    public static func defaultConfigDir(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        if let xdg = environment["XDG_CONFIG_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !xdg.isEmpty
        {
            return URL(fileURLWithPath: xdg, isDirectory: true).appendingPathComponent("anchor", isDirectory: true)
        }
        return homeDirectory
            .appendingPathComponent(".config", isDirectory: true)
            .appendingPathComponent("anchor", isDirectory: true)
    }

    public static func load(configDir: URL = defaultConfigDir()) -> SurfaceHostConfig {
        let surfaceURL = configDir.appendingPathComponent("surface.json", isDirectory: false)
        var herdrEnabled = false
        var loopbackEnabled = false
        var defaultFirstmatePreset: String?

        if let data = try? Data(contentsOf: surfaceURL),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        {
            if let herdr = obj["herdr"] as? [String: Any] {
                herdrEnabled = (herdr["enabled"] as? Bool) ?? false
            }
            if let loopback = obj["loopback"] as? [String: Any] {
                loopbackEnabled = (loopback["enabled"] as? Bool) ?? false
            }
            if let roles = obj["roles"] as? [String: Any] {
                defaultFirstmatePreset = roles["firstmate"] as? String
            }
        }

        var piPresets: [PiPresetOption] = []
        let presetsURL = configDir.appendingPathComponent("presets.json", isDirectory: false)
        if let data = try? Data(contentsOf: presetsURL),
           let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let map = root["presets"] as? [String: Any]
        {
            for (presetId, rawValue) in map {
                guard let entry = rawValue as? [String: Any],
                      let host = entry["host"] as? String,
                      host == "Pi"
                else {
                    continue
                }
                piPresets.append(
                    PiPresetOption(
                        id: presetId,
                        provider: entry["provider"] as? String,
                        model: entry["model"] as? String,
                        thinkingLevel: entry["thinkingLevel"] as? String,
                        isDefaultFirstmate: presetId == defaultFirstmatePreset
                    )
                )
            }
        }

        piPresets.sort { lhs, rhs in
            if lhs.isDefaultFirstmate != rhs.isDefaultFirstmate {
                return lhs.isDefaultFirstmate
            }
            return lhs.id.localizedStandardCompare(rhs.id) == .orderedAscending
        }

        return SurfaceHostConfig(
            herdrEnabled: herdrEnabled,
            loopbackEnabled: loopbackEnabled,
            defaultFirstmatePreset: defaultFirstmatePreset,
            piPresets: piPresets
        )
    }
}

public enum ProcessPathResolver {
    public static func buildSearchPaths(
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        userName: String = NSUserName(),
        existingPath: String? = ProcessInfo.processInfo.environment["PATH"]
    ) -> [String] {
        let fm = FileManager.default
        var paths: [String] = [
            "\(home)/.local/bin",
            "\(home)/.pi/agent/bin",
            "\(home)/.local/share/mise/shims",
            "\(home)/.local/share/mise/installs/node/latest/bin",
        ]

        for parent in ["\(home)/.local/share/mise/installs/node", "\(home)/.nvm/versions/node"] {
            if let entries = try? fm.contentsOfDirectory(atPath: parent) {
                for entry in entries.sorted().reversed() {
                    let binDir = "\(parent)/\(entry)/bin"
                    var isDir: ObjCBool = false
                    if fm.fileExists(atPath: binDir, isDirectory: &isDir), isDir.boolValue {
                        paths.append(binDir)
                    }
                }
            }
        }

        paths.append(contentsOf: [
            "\(home)/.volta/bin",
            "\(home)/.asdf/shims",
            "\(home)/.fnm/current/bin",
            "\(home)/.local/share/fnm/aliases/default/bin",
            "\(home)/.nix-profile/bin",
            "/etc/profiles/per-user/\(userName)/bin",
            "/run/current-system/sw/bin",
            "/nix/var/nix/profiles/default/bin",
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ])

        if let existingPath, !existingPath.isEmpty {
            paths.append(contentsOf: existingPath.split(separator: ":").map(String.init))
        }

        var seen = Set<String>()
        return paths.filter { dir in
            guard !dir.isEmpty, !seen.contains(dir) else { return false }
            seen.insert(dir)
            return true
        }
    }

    public static func resolveExecutable(
        named name: String,
        existingPath: String? = ProcessInfo.processInfo.environment["PATH"]
    ) -> String? {
        let fm = FileManager.default
        for dir in buildSearchPaths(existingPath: existingPath) {
            let candidate = "\(dir)/\(name)"
            if fm.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }
}
