import CoreGraphics
import Foundation
import os

public final class AppPreferences: @unchecked Sendable {
    private let defaults: UserDefaults
    private let lock = OSAllocatedUnfairLock<Void>(initialState: ())

    private enum Key {
        static let windowFrame = "anchor.macos.window.frame"
        static let windowPinned = "anchor.macos.window.pinned"
        static let hudToastEnabled = "anchor.macos.nudge.hudToastEnabled"
        static let selectedWorkspaceId = "anchor.macos.workspace.selectedId"
        static let lastSessionsByWorkspace = "anchor.macos.pi.lastSessions"
        static let presetOverridesByWorkspace = "anchor.macos.pi.presetOverrides"
    }

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public var savedWindowFrame: CGRect? {
        get {
            guard let values = defaults.array(forKey: Key.windowFrame) as? [Double],
                  values.count == 4,
                  values[2] > 0,
                  values[3] > 0
            else {
                return nil
            }
            return CGRect(x: values[0], y: values[1], width: values[2], height: values[3])
        }
        set {
            if let frame = newValue, frame.width > 0, frame.height > 0 {
                defaults.set(
                    [Double(frame.origin.x), Double(frame.origin.y), Double(frame.width), Double(frame.height)],
                    forKey: Key.windowFrame
                )
            } else {
                defaults.removeObject(forKey: Key.windowFrame)
            }
        }
    }

    public var isWindowPinned: Bool {
        get { defaults.bool(forKey: Key.windowPinned) }
        set { defaults.set(newValue, forKey: Key.windowPinned) }
    }

    public var hudToastEnabled: Bool {
        get {
            if defaults.object(forKey: Key.hudToastEnabled) == nil {
                return true
            }
            return defaults.bool(forKey: Key.hudToastEnabled)
        }
        set {
            defaults.set(newValue, forKey: Key.hudToastEnabled)
        }
    }

    public var selectedWorkspaceId: String? {
        get { defaults.string(forKey: Key.selectedWorkspaceId) }
        set {
            if let newValue {
                defaults.set(newValue, forKey: Key.selectedWorkspaceId)
            } else {
                defaults.removeObject(forKey: Key.selectedWorkspaceId)
            }
        }
    }

    public func lastSessionFile(for workspaceId: String) -> String? {
        lock.withLock {
            let map = defaults.dictionary(forKey: Key.lastSessionsByWorkspace) as? [String: String]
            return map?[workspaceId]
        }
    }

    public func setLastSessionFile(_ sessionFile: String?, for workspaceId: String) {
        lock.withLock {
            var map = (defaults.dictionary(forKey: Key.lastSessionsByWorkspace) as? [String: String]) ?? [:]
            if let sessionFile, !sessionFile.isEmpty {
                map[workspaceId] = sessionFile
            } else {
                map.removeValue(forKey: workspaceId)
            }
            defaults.set(map, forKey: Key.lastSessionsByWorkspace)
        }
    }

    public func presetOverride(for workspaceId: String) -> String? {
        lock.withLock {
            let map = defaults.dictionary(forKey: Key.presetOverridesByWorkspace) as? [String: String]
            return map?[workspaceId]
        }
    }

    public func setPresetOverride(_ presetId: String?, for workspaceId: String) {
        lock.withLock {
            var map = (defaults.dictionary(forKey: Key.presetOverridesByWorkspace) as? [String: String]) ?? [:]
            if let presetId, !presetId.isEmpty {
                map[workspaceId] = presetId
            } else {
                map.removeValue(forKey: workspaceId)
            }
            defaults.set(map, forKey: Key.presetOverridesByWorkspace)
        }
    }
}
