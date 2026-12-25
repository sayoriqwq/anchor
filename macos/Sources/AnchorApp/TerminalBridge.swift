import AnchorCore
import AppKit
import Foundation
import os

enum TerminalBridge {
    nonisolated private static let logger = Logger(subsystem: "dev.sayori.anchor", category: "TerminalBridge")
    nonisolated private static let cachedPathsLock = OSAllocatedUnfairLock<[String]?>(initialState: nil)

    nonisolated static func resolveAnchorCLIPath() -> String? {
        let fm = FileManager.default
        for dir in resolvedSearchPaths() {
            let candidate = "\(dir)/anchor"
            if fm.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    nonisolated private static func resolvedSearchPaths() -> [String] {
        if let cached = cachedPathsLock.withLock({ $0 }) {
            return cached
        }
        let basePaths = ProcessPathResolver.buildSearchPaths(
            existingPath: ProcessInfo.processInfo.environment["PATH"]
        )
        let resolved = resolveLoginShellPathIfNeeded(basePaths: basePaths)
        cachedPathsLock.withLock { $0 = resolved }
        return resolved
    }

    nonisolated private static func resolveLoginShellPathIfNeeded(basePaths: [String]) -> [String] {
        let fm = FileManager.default
        let hasNode = basePaths.contains { fm.isExecutableFile(atPath: "\($0)/node") }
        guard !hasNode else { return basePaths }

        let shell = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh"
        let probe = Process()
        probe.executableURL = URL(fileURLWithPath: shell)
        probe.arguments = ["-ilc", "printf '__ANCHOR_PATH__%s__ANCHOR_PATH__' \"$PATH\""]
        let outPipe = Pipe()
        probe.standardOutput = outPipe
        probe.standardError = FileHandle.nullDevice
        probe.standardInput = FileHandle.nullDevice

        do {
            try probe.run()
            try? outPipe.fileHandleForWriting.close()
            let timeout = DispatchWorkItem {
                if probe.isRunning {
                    probe.terminate()
                }
            }
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 3.0, execute: timeout)
            let data = outPipe.fileHandleForReading.readDataToEndOfFile()
            probe.waitUntilExit()
            timeout.cancel()
            if probe.terminationStatus == 0,
               let text = String(data: data, encoding: .utf8),
               let startRange = text.range(of: "__ANCHOR_PATH__"),
               let endRange = text.range(of: "__ANCHOR_PATH__", range: startRange.upperBound..<text.endIndex)
            {
                let shellPath = String(text[startRange.upperBound..<endRange.lowerBound])
                var merged = shellPath.split(separator: ":").map(String.init)
                merged.append(contentsOf: basePaths)
                var seen = Set<String>()
                return merged.filter { !$0.isEmpty && seen.insert($0).inserted }
            }
        } catch {
            logger.debug("Login shell PATH probe skipped: \(error.localizedDescription, privacy: .public)")
        }
        return basePaths
    }

    static func readHostConfigAsync() async -> SurfaceHostConfig {
        await Task.detached(priority: .utility) {
            PiPresetLoader.load()
        }.value
    }

    /// Focuses an existing terminal Firstmate pane (when terminal already holds Firstmate).
    static func focusTerminalFirstmate(workspaceId: String?) async throws {
        let hostConfig = await readHostConfigAsync()
        if hostConfig.herdrEnabled {
            guard let cliPath = resolveAnchorCLIPath() else {
                throw friendlyError("未找到本地 Anchor 命令行工具，请先确认已安装")
            }
            var args = ["home"]
            if let workspaceId, !workspaceId.isEmpty {
                args.append(contentsOf: ["-w", workspaceId])
            }
            _ = try await runProcess(executablePath: cliPath, arguments: args)
        }
        activateTerminalAppIfRunning()
    }

    /// Hands off the active Firstmate session (same `sessionFile`) into the configured terminal surface.
    static func openTerminalSession(workspaceId: String, sessionFile: String?) async throws {
        guard let cliPath = resolveAnchorCLIPath() else {
            throw friendlyError("未找到本地 Anchor 命令行工具，请先确认已安装")
        }
        let hostConfig = await readHostConfigAsync()
        if hostConfig.herdrEnabled {
            var args = ["open", workspaceId, "--no-attach"]
            if let sessionFile, !sessionFile.isEmpty {
                args.append(contentsOf: ["--session", sessionFile])
            }
            _ = try await runProcess(executablePath: cliPath, arguments: args)
            activateTerminalAppIfRunning()
            return
        }

        var commandParts = [shellQuote(cliPath), "open", shellQuote(workspaceId)]
        if let sessionFile, !sessionFile.isEmpty {
            commandParts.append(contentsOf: ["--session", shellQuote(sessionFile)])
        }
        let commandString = commandParts.joined(separator: " ")
        _ = try await runProcess(
            executablePath: "/usr/bin/osascript",
            arguments: [
                "-e", "on run argv",
                "-e", "tell application \"Terminal\"",
                "-e", "activate",
                "-e", "do script (item 1 of argv)",
                "-e", "end tell",
                "-e", "end run",
                "--",
                commandString,
            ]
        )
    }

    static func setDefaultFirstmatePreset(_ presetId: String) async throws {
        guard let cliPath = resolveAnchorCLIPath() else {
            throw friendlyError("未找到本地 Anchor 命令行工具")
        }
        _ = try await runProcess(executablePath: cliPath, arguments: ["config", "role", "firstmate", presetId])
    }

    static func enableDesktopConnectionAndRestart() async throws {
        guard let cliPath = resolveAnchorCLIPath() else {
            throw friendlyError("未找到本地 Anchor 命令行工具，请先确认已安装")
        }
        _ = try await runProcess(executablePath: cliPath, arguments: ["config", "loopback", "on"])
        try await restartService()
    }

    static func restartService() async throws {
        guard let cliPath = resolveAnchorCLIPath() else {
            throw friendlyError("未找到本地 Anchor 命令行工具")
        }
        _ = try? await runProcess(executablePath: cliPath, arguments: ["daemon", "stop"])
        for _ in 0..<12 {
            try await Task.sleep(nanoseconds: 150_000_000)
            let alive = (try? await runProcess(executablePath: cliPath, arguments: ["daemon", "status"], timeoutSeconds: 2.0)) != nil
            if !alive { break }
        }
        _ = try await runProcess(executablePath: cliPath, arguments: ["daemon", "start"])
    }

    private static func activateTerminalAppIfRunning() {
        let candidates = ["Herdr", "Ghostty", "WezTerm", "iTerm2", "Terminal"]
        for name in candidates {
            if let app = NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == name }) {
                app.activate(options: [])
                return
            }
        }
    }

    nonisolated private static func shellQuote(_ raw: String) -> String {
        "'\(raw.replacingOccurrences(of: "'", with: "'\\''"))'"
    }

    nonisolated private static func friendlyError(_ message: String, code: Int = 1) -> NSError {
        NSError(domain: "AnchorTerminalBridge", code: code, userInfo: [NSLocalizedDescriptionKey: message])
    }

    @discardableResult
    nonisolated private static func runProcess(
        executablePath: String,
        arguments: [String],
        timeoutSeconds: Double = 10.0
    ) async throws -> String {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: executablePath)
                process.arguments = arguments

                var env = ProcessInfo.processInfo.environment
                env["PATH"] = resolvedSearchPaths().joined(separator: ":")
                process.environment = env

                let stdoutPipe = Pipe()
                let stderrPipe = Pipe()
                process.standardOutput = stdoutPipe
                process.standardError = stderrPipe
                process.standardInput = FileHandle.nullDevice

                let settled = OSAllocatedUnfairLock<Bool>(initialState: false)
                func finish(_ result: Result<String, Error>) {
                    let shouldResume = settled.withLock { done -> Bool in
                        guard !done else { return false }
                        done = true
                        return true
                    }
                    guard shouldResume else { return }
                    continuation.resume(with: result)
                }

                let timeoutWork = DispatchWorkItem {
                    if process.isRunning {
                        process.terminate()
                    }
                    finish(.failure(friendlyError("本地服务响应超时，请稍后重试", code: -1)))
                }

                do {
                    try process.run()
                    try? stdoutPipe.fileHandleForWriting.close()
                    try? stderrPipe.fileHandleForWriting.close()

                    DispatchQueue.global(qos: .utility).asyncAfter(
                        deadline: .now() + timeoutSeconds,
                        execute: timeoutWork
                    )

                    let group = DispatchGroup()
                    final class BufferBox: @unchecked Sendable {
                        var data = Data()
                    }
                    let outBox = BufferBox()
                    let errBox = BufferBox()

                    group.enter()
                    DispatchQueue.global(qos: .utility).async {
                        outBox.data = stdoutPipe.fileHandleForReading.readDataToEndOfFile()
                        group.leave()
                    }
                    group.enter()
                    DispatchQueue.global(qos: .utility).async {
                        errBox.data = stderrPipe.fileHandleForReading.readDataToEndOfFile()
                        group.leave()
                    }

                    group.wait()
                    process.waitUntilExit()
                    timeoutWork.cancel()

                    let outText = String(data: outBox.data, encoding: .utf8) ?? ""
                    let errText = String(data: errBox.data, encoding: .utf8) ?? ""
                    if process.terminationStatus == 0 {
                        finish(.success(outText))
                    } else {
                        let detail = errText.trimmingCharacters(in: .whitespacesAndNewlines)
                        logger.error("CLI failed (\(arguments.joined(separator: " "), privacy: .public)): \(detail, privacy: .public)")
                        let humanMessage: String
                        if detail.contains("node: not found") || detail.contains("node: command not found") {
                            humanMessage = "未检测到本机 Node 运行环境，请确认 Node 已安装"
                        } else {
                            humanMessage = "操作本地服务失败，请稍后重试"
                        }
                        finish(.failure(friendlyError(humanMessage, code: Int(process.terminationStatus))))
                    }
                } catch {
                    timeoutWork.cancel()
                    logger.error("Failed to launch CLI: \(error.localizedDescription, privacy: .public)")
                    finish(.failure(friendlyError("无法启动本地 Anchor 服务，请稍后重试")))
                }
            }
        }
    }
}
