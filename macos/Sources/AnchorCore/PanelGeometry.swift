import CoreGraphics
import Foundation

public struct PanelMetrics: Sendable, Equatable {
    public static let defaultWindowSize = CGSize(width: 420, height: 640)
    public static let minWindowSize = CGSize(width: 360, height: 420)
    public static let maxWindowSize = CGSize(width: 680, height: 960)
    public static let headerReservedHeight: CGFloat = 52
    public static let composerReservedHeight: CGFloat = 72
    public static let screenMargin: CGFloat = 16

    public static func defaultWindowFrame(in visibleFrame: CGRect) -> CGRect {
        let maxW = max(minWindowSize.width, min(maxWindowSize.width, visibleFrame.width - screenMargin * 2))
        let maxH = max(minWindowSize.height, min(maxWindowSize.height, visibleFrame.height - screenMargin * 2))
        let width = min(defaultWindowSize.width, maxW)
        let height = min(defaultWindowSize.height, maxH)
        let x = visibleFrame.maxX - width - 28
        let y = visibleFrame.maxY - height - 48
        return clampWindowFrame(CGRect(x: x, y: y, width: width, height: height), in: visibleFrame)
    }

    public static func clampWindowFrame(_ frame: CGRect, in visibleFrame: CGRect) -> CGRect {
        let availW = max(minWindowSize.width, visibleFrame.width - screenMargin * 2)
        let availH = max(minWindowSize.height, visibleFrame.height - screenMargin * 2)
        let width = min(max(frame.width, minWindowSize.width), min(maxWindowSize.width, availW))
        let height = min(max(frame.height, minWindowSize.height), min(maxWindowSize.height, availH))

        let minX = visibleFrame.minX + screenMargin
        let maxX = max(minX, visibleFrame.maxX - width - screenMargin)
        let minY = visibleFrame.minY + screenMargin
        let maxY = max(minY, visibleFrame.maxY - height - screenMargin)

        let clampedX = min(max(frame.origin.x, minX), maxX)
        let clampedY = min(max(frame.origin.y, minY), maxY)
        return CGRect(x: round(clampedX), y: round(clampedY), width: round(width), height: round(height))
    }

    /// Computes the maximum height allowed for the overlay decision card stack so it NEVER
    /// occludes the top workspace bar or the bottom Firstmate composer bar.
    public static func overlayDecisionMaxHeight(windowHeight: CGFloat) -> CGFloat {
        max(0, windowHeight - headerReservedHeight - composerReservedHeight - 16)
    }

    public static func computeHudToastFrame(
        size: CGSize,
        visibleFrame: CGRect
    ) -> CGRect {
        let width = min(size.width, max(280, visibleFrame.width - screenMargin * 2))
        let x = visibleFrame.maxX - width - screenMargin - 6
        let y = visibleFrame.maxY - size.height - screenMargin - 6
        return CGRect(x: round(x), y: round(y), width: round(width), height: round(size.height))
    }
}
