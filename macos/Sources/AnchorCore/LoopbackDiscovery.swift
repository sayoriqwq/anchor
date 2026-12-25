import Darwin
import Foundation

public struct LoopbackEndpoint: Sendable, Equatable, Hashable, Codable {
    public let version: String
    public let host: String
    public let port: Int
    public let token: String
    public let pid: Int

    public init(version: String, host: String, port: Int, token: String, pid: Int) {
        self.version = version
        self.host = host
        self.port = port
        self.token = token
        self.pid = pid
    }

    public var baseURL: URL? {
        URL(string: "http://\(host):\(port)")
    }
}

public enum LoopbackDiscoveryResult: Sendable, Equatable {
    case ready(LoopbackEndpoint)
    case daemonRunningWithoutLoopback(socketPath: String)
    case daemonOffline(runtimeDir: String)
    case invalidDescriptor(String)
}

public struct LoopbackDiscovery: Sendable {
    public let runtimeDir: URL

    public init(runtimeDir: URL) {
        self.runtimeDir = runtimeDir
    }

    public static func defaultRuntimeDir(environment: [String: String] = ProcessInfo.processInfo.environment) -> URL {
        if let override = environment["ANCHOR_RUNTIME"], !override.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        if let xdgState = environment["XDG_STATE_HOME"], !xdgState.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return URL(fileURLWithPath: xdgState, isDirectory: true).appendingPathComponent("anchor", isDirectory: true)
        }
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home
            .appendingPathComponent(".local", isDirectory: true)
            .appendingPathComponent("state", isDirectory: true)
            .appendingPathComponent("anchor", isDirectory: true)
    }

    public var loopbackFileURL: URL {
        runtimeDir.appendingPathComponent("loopback.json", isDirectory: false)
    }

    public var socketFileURL: URL {
        runtimeDir.appendingPathComponent("anchor.sock", isDirectory: false)
    }

    public func probe() -> LoopbackDiscoveryResult {
        let fm = FileManager.default
        if fm.fileExists(atPath: loopbackFileURL.path) {
            do {
                let data = try Data(contentsOf: loopbackFileURL)
                let endpoint = try JSONDecoder().decode(LoopbackEndpoint.self, from: data)
                guard endpoint.version == "v1", endpoint.host == "127.0.0.1", (1...65535).contains(endpoint.port), !endpoint.token.isEmpty else {
                    return .invalidDescriptor("Invalid fields in \(loopbackFileURL.path)")
                }
                if Self.isProcessAlive(pid: pid_t(endpoint.pid)) {
                    return .ready(endpoint)
                }
                return .daemonOffline(runtimeDir: runtimeDir.path)
            } catch {
                return .invalidDescriptor("Failed to decode \(loopbackFileURL.path): \(error.localizedDescription)")
            }
        }

        if fm.fileExists(atPath: socketFileURL.path), Self.isUnixSocketListening(path: socketFileURL.path) {
            return .daemonRunningWithoutLoopback(socketPath: socketFileURL.path)
        }
        return .daemonOffline(runtimeDir: runtimeDir.path)
    }

    public static func isUnixSocketListening(path: String) -> Bool {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
        let bytes = Array(path.utf8)
        guard bytes.count < maxLen else { return false }

        withUnsafeMutableBytes(of: &addr.sun_path) { rawBuf in
            for i in 0..<bytes.count {
                rawBuf[i] = bytes[i]
            }
            rawBuf[bytes.count] = 0
        }

        let connectResult = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        return connectResult == 0
    }

    public static func isProcessAlive(pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        if kill(pid, 0) == 0 {
            return true
        }
        return errno == EPERM
    }
}
