import Darwin
import Foundation
import os

public enum PiRpcError: Error, LocalizedError, Sendable, Equatable {
    case binaryNotFound
    case processExited(Int32)
    case commandFailed(command: String, detail: String)
    case timedOut(command: String)
    case invalidState(String)

    public var errorDescription: String? {
        switch self {
        case .binaryNotFound:
            return "未检测到本机 Pi 运行环境，请先确认已安装 pi"
        case .processExited:
            return "Firstmate 会话已断开，再次发送将自动重连"
        case .commandFailed(let command, let detail):
            let lowered = detail.lowercased()
            if command == "set_model" || lowered.contains("model not found") || lowered.contains("auth") {
                return "当前预设对应的模型不可用或未完成鉴权，请在终端核对配置"
            }
            if command == "set_thinking_level" {
                return "当前模型不支持该思考强度"
            }
            if lowered.contains("already") || lowered.contains("streaming") {
                return "Firstmate 正在回复中，请稍候再试"
            }
            return "Firstmate 暂时未能响应，请稍后重试"
        case .timedOut:
            return "Firstmate 响应超时，请稍后重试"
        case .invalidState:
            return "当前会话状态暂不支持该操作，请稍后重试"
        }
    }
}

private struct PiCommandResult: Sendable {
    let success: Bool
    let error: String?
    let dataJson: String?
}

private struct PendingCommandEntry {
    let continuation: CheckedContinuation<PiCommandResult, any Error>
    let timeoutTask: Task<Void, Never>
}

public actor PiRpcClient: PiRpcSessionControlling {
    public let holderId: String
    public let events: AsyncStream<PiRpcInboundEvent>

    private let process: Process
    private let stdinHandle: FileHandle
    private let stdoutHandle: FileHandle
    private let stderrHandle: FileHandle
    private let stdinQueue = DispatchQueue(label: "dev.sayori.anchor.pirpc.stdin", qos: .userInitiated)
    private let eventContinuation: AsyncStream<PiRpcInboundEvent>.Continuation
    private let chunkContinuation: AsyncStream<Data>.Continuation
    private let logger = Logger(subsystem: "dev.sayori.anchor", category: "PiRpcClient")

    private var splitter = PiLineSplitter()
    private var nextRequestSeq = 0
    private var pendingResponses: [String: PendingCommandEntry] = [:]
    private var stdoutDrained = false
    private var terminatedStatus: Int32?
    private var isClosed = false

    public init(config: PiRpcLaunchConfig, executablePath: String? = nil) throws {
        guard let piPath = executablePath ?? ProcessPathResolver.resolveExecutable(named: "pi") else {
            throw PiRpcError.binaryNotFound
        }

        self.holderId = config.holderId

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: piPath)

        var args: [String] = ["--mode", "rpc"]
        if let sessionFile = config.sessionFile,
           !sessionFile.isEmpty,
           FileManager.default.fileExists(atPath: sessionFile)
        {
            args.append(contentsOf: ["--session", sessionFile])
        }
        if let preset = config.preset {
            if let provider = preset.provider, !provider.isEmpty,
               let model = preset.model, !model.isEmpty
            {
                args.append(contentsOf: ["--provider", provider, "--model", model])
            } else if let model = preset.model, !model.isEmpty {
                args.append(contentsOf: ["--model", model])
            }
            if let thinking = preset.thinkingLevel, !thinking.isEmpty {
                args.append(contentsOf: ["--thinking", thinking])
            }
        }
        proc.arguments = args
        proc.currentDirectoryURL = URL(fileURLWithPath: config.workspaceRoot, isDirectory: true)

        var env = ProcessInfo.processInfo.environment
        env["PATH"] = ProcessPathResolver.buildSearchPaths(existingPath: env["PATH"]).joined(separator: ":")
        env["ANCHOR_WORKSPACE"] = config.workspaceId
        env["ANCHOR_ROLE"] = "firstmate"
        env["ANCHOR_HOLDER_ID"] = config.holderId
        if config.forceTakeover {
            env["ANCHOR_TAKEOVER"] = "1"
        } else {
            env.removeValue(forKey: "ANCHOR_TAKEOVER")
        }
        if let runtimeDir = config.runtimeDir, !runtimeDir.isEmpty {
            env["ANCHOR_RUNTIME"] = runtimeDir
        }
        // Strip inherited Herdr pane vars so desktop Pi never reports labels into a terminal pane.
        for key in env.keys where key.hasPrefix("HERDR_") {
            env.removeValue(forKey: key)
        }
        proc.environment = env

        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        proc.standardInput = stdinPipe
        proc.standardOutput = stdoutPipe
        proc.standardError = stderrPipe

        var capturedEventCont: AsyncStream<PiRpcInboundEvent>.Continuation?
        self.events = AsyncStream<PiRpcInboundEvent> { capturedEventCont = $0 }
        self.eventContinuation = capturedEventCont!

        var capturedChunkCont: AsyncStream<Data>.Continuation?
        let chunkStream = AsyncStream<Data> { capturedChunkCont = $0 }
        let chunkCont = capturedChunkCont!
        self.chunkContinuation = chunkCont

        self.process = proc
        self.stdinHandle = stdinPipe.fileHandleForWriting
        self.stdoutHandle = stdoutPipe.fileHandleForReading
        self.stderrHandle = stderrPipe.fileHandleForReading

        let weakSelfBox = WeakPiRpcBox(client: nil)
        weakSelfBox.client = self

        // Drain stderr continuously so the pipe buffer can never block Pi.
        stderrPipe.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
            }
        }

        // Feed stdout chunks synchronously into a serial AsyncStream to preserve strict FIFO framing.
        stdoutPipe.fileHandleForReading.readabilityHandler = { handle in
            let chunk = handle.availableData
            if chunk.isEmpty {
                handle.readabilityHandler = nil
                chunkCont.finish()
                return
            }
            chunkCont.yield(chunk)
        }

        proc.terminationHandler = { terminated in
            let status = terminated.terminationStatus
            Task { await weakSelfBox.client?.handleProcessTerminated(status: status) }
        }

        do {
            try proc.run()
        } catch {
            stdoutPipe.fileHandleForReading.readabilityHandler = nil
            stderrPipe.fileHandleForReading.readabilityHandler = nil
            chunkCont.finish()
            try? stdinPipe.fileHandleForWriting.close()
            try? stdoutPipe.fileHandleForReading.close()
            try? stderrPipe.fileHandleForReading.close()
            eventContinuation.finish()
            throw error
        }

        // Close child-side pipe ends in parent so EOF propagates cleanly on exit.
        try? stdinPipe.fileHandleForReading.close()
        try? stdoutPipe.fileHandleForWriting.close()
        try? stderrPipe.fileHandleForWriting.close()

        Task {
            for await chunk in chunkStream {
                await weakSelfBox.client?.consumeStdoutChunk(chunk)
            }
            await weakSelfBox.client?.consumeStdoutEOF()
        }
    }

    public func getState() async throws -> PiSessionStateSnapshot {
        let result = try await sendCommand(command: "get_state", payload: [:])
        return PiRpcEventDecoder.decodeStateSnapshot(fromDataJson: result.dataJson)
    }

    public func getMessages() async throws -> [ChatMessage] {
        let result = try await sendCommand(command: "get_messages", payload: [:])
        return PiRpcEventDecoder.decodeRpcMessages(fromDataJson: result.dataJson)
    }

    public func getAvailableModels() async throws -> [PiAvailableModel] {
        let result = try await sendCommand(command: "get_available_models", payload: [:])
        return PiRpcEventDecoder.decodeAvailableModels(fromDataJson: result.dataJson)
    }

    @discardableResult
    public func prompt(
        message: String,
        images: [ChatAttachment] = [],
        streamingBehavior: PiStreamingBehavior? = nil
    ) async throws -> PiPromptDisposition {
        var payload: [String: Any] = ["message": message]
        if let streamingBehavior {
            payload["streamingBehavior"] = streamingBehavior.rawValue
        }
        let encodedImages: [[String: Any]] = images.compactMap { item in
            guard let mime = item.mimeType, let base64 = item.base64ImageData else { return nil }
            return [
                "type": "image",
                "data": base64,
                "mimeType": mime,
            ]
        }
        if !encodedImages.isEmpty {
            payload["images"] = encodedImages
        }
        let result = try await sendCommand(command: "prompt", payload: payload)
        return PiRpcEventDecoder.decodePromptDisposition(fromDataJson: result.dataJson)
    }

    public func abort() async throws {
        _ = try await sendCommand(command: "abort", payload: [:], timeoutSeconds: 8)
    }

    public func setModel(provider: String, modelId: String) async throws {
        _ = try await sendCommand(
            command: "set_model",
            payload: ["provider": provider, "modelId": modelId]
        )
    }

    public func setThinkingLevel(_ level: String) async throws {
        _ = try await sendCommand(
            command: "set_thinking_level",
            payload: ["level": level]
        )
    }

    public func shutdownGracefully() async {
        guard !isClosed else { return }
        isClosed = true

        // Close stdin serially after any queued writes while keeping stdout draining so Pi never stalls on pipe backpressure.
        let writeHandle = stdinHandle
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            stdinQueue.async {
                try? writeHandle.close()
                done.resume()
            }
        }

        let proc = process
        let pid = proc.processIdentifier
        if proc.isRunning {
            await Task.detached(priority: .utility) {
                let clock = ContinuousClock()
                let eofDeadline = clock.now + .milliseconds(1500)
                while proc.isRunning && clock.now < eofDeadline {
                    try? await clock.sleep(for: .milliseconds(50))
                }
                if proc.isRunning {
                    proc.terminate()
                    let termDeadline = clock.now + .milliseconds(600)
                    while proc.isRunning && clock.now < termDeadline {
                        try? await clock.sleep(for: .milliseconds(50))
                    }
                }
                if proc.isRunning && pid > 0 {
                    kill(pid, SIGKILL)
                }
            }.value
        }

        stdoutHandle.readabilityHandler = nil
        stderrHandle.readabilityHandler = nil
        chunkContinuation.finish()
        try? stdoutHandle.close()
        try? stderrHandle.close()
        failAllPending(with: PiRpcError.processExited(proc.isRunning ? -1 : proc.terminationStatus))
        eventContinuation.finish()
    }

    private func sendCommand(
        command: String,
        payload: [String: Any],
        timeoutSeconds: Double = 15
    ) async throws -> PiCommandResult {
        guard !isClosed, process.isRunning else {
            throw PiRpcError.processExited(process.isRunning ? 0 : process.terminationStatus)
        }
        nextRequestSeq += 1
        let requestId = "req-\(nextRequestSeq)"

        var envelope = payload
        envelope["id"] = requestId
        envelope["type"] = command

        var mutableData = try JSONSerialization.data(withJSONObject: envelope, options: [])
        mutableData.append(0x0A)
        let payloadData = mutableData

        let writeHandle = stdinHandle
        let result: PiCommandResult = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                let timeoutTask = Task { [weak self] in
                    let ns = UInt64(max(1.0, timeoutSeconds) * 1_000_000_000)
                    try? await Task.sleep(nanoseconds: ns)
                    guard !Task.isCancelled else { return }
                    await self?.timeoutPending(requestId: requestId, command: command)
                }
                pendingResponses[requestId] = PendingCommandEntry(continuation: continuation, timeoutTask: timeoutTask)

                stdinQueue.async { [weak self] in
                    do {
                        try writeHandle.write(contentsOf: payloadData)
                    } catch {
                        Task { await self?.failPending(requestId: requestId, error: PiRpcError.processExited(-1)) }
                    }
                }
            }
        } onCancel: {
            Task { [weak self] in
                await self?.failPending(requestId: requestId, error: CancellationError())
            }
        }

        if result.success {
            return result
        }
        throw PiRpcError.commandFailed(command: command, detail: result.error ?? "")
    }

    private func timeoutPending(requestId: String, command: String) {
        if let entry = pendingResponses.removeValue(forKey: requestId) {
            entry.continuation.resume(throwing: PiRpcError.timedOut(command: command))
        }
    }

    private func failPending(requestId: String, error: any Error) {
        if let entry = pendingResponses.removeValue(forKey: requestId) {
            entry.timeoutTask.cancel()
            entry.continuation.resume(throwing: error)
        }
    }

    private func consumeStdoutChunk(_ chunk: Data) {
        let lines = splitter.append(chunk)
        for line in lines {
            dispatchDecodedLine(line)
        }
    }

    private func consumeStdoutEOF() {
        if let trailing = splitter.flushTrailing() {
            dispatchDecodedLine(trailing)
        }
        stdoutDrained = true
        if let status = terminatedStatus {
            finalizeTermination(status: status)
        }
    }

    private func dispatchDecodedLine(_ line: Data) {
        guard let event = PiRpcEventDecoder.decodeLine(line) else { return }
        if case .response(let id, _, let success, let error, let dataJson) = event,
           let id,
           let entry = pendingResponses.removeValue(forKey: id)
        {
            entry.timeoutTask.cancel()
            entry.continuation.resume(returning: PiCommandResult(success: success, error: error, dataJson: dataJson))
            return
        }
        eventContinuation.yield(event)
    }

    private func handleProcessTerminated(status: Int32) {
        terminatedStatus = status
        if stdoutDrained {
            finalizeTermination(status: status)
        }
    }

    private func finalizeTermination(status: Int32) {
        guard !isClosed else { return }
        isClosed = true
        stdoutHandle.readabilityHandler = nil
        stderrHandle.readabilityHandler = nil
        let writeHandle = stdinHandle
        stdinQueue.async {
            try? writeHandle.close()
        }
        try? stdoutHandle.close()
        try? stderrHandle.close()
        logger.info("Pi RPC process exited with status \(status, privacy: .public)")
        failAllPending(with: PiRpcError.processExited(status))
        eventContinuation.yield(.processExited(status: status))
        eventContinuation.finish()
    }

    private func failAllPending(with error: any Error) {
        let pending = pendingResponses
        pendingResponses.removeAll()
        for (_, entry) in pending {
            entry.timeoutTask.cancel()
            entry.continuation.resume(throwing: error)
        }
    }
}

private final class WeakPiRpcBox: @unchecked Sendable {
    weak var client: PiRpcClient?
    init(client: PiRpcClient?) {
        self.client = client
    }
}

public struct LivePiRuntimeLauncher: PiRuntimeLaunching {
    private let executablePath: String?

    public init(executablePath: String? = nil) {
        self.executablePath = executablePath
    }

    public func launchSession(config: PiRpcLaunchConfig) async throws -> any PiRpcSessionControlling {
        try PiRpcClient(config: config, executablePath: executablePath)
    }
}
