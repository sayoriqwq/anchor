import AnchorCore
import AppKit
import Observation
import QuartzCore
import SwiftUI

final class NonActivatingToastPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        isFloatingPanel = true
        level = .statusBar
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        hidesOnDeactivate = false
        animationBehavior = .none
    }
}

@Observable
@MainActor
private final class ToastViewState {
    var toasts: [NudgeToastItem] = []
}

private struct HudToastStackView: View {
    @Bindable var state: ToastViewState
    var topHeadroom: CGFloat
    var onOpen: (NudgeToastItem) -> Void
    var onDismiss: (String) -> Void
    var onHoverChanged: (Bool) -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(spacing: 8) {
            ForEach(state.toasts) { toast in
                HStack(alignment: .top, spacing: 10) {
                    StatusDot(color: toast.urgent ? AnchorPalette.urgent : AnchorPalette.accent, size: 8)
                        .padding(.top, 4)

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 5) {
                            Text(toast.workspaceId)
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(.secondary)
                            if toast.count > 1 {
                                Text("\(toast.count) 项待处理")
                                    .font(.system(size: 10.5, weight: .semibold, design: .rounded).monospacedDigit())
                                    .foregroundStyle(toast.urgent ? AnchorPalette.urgent : AnchorPalette.accent)
                            }
                            Spacer(minLength: 4)
                        }
                        Text(TextFormatting.singleLine(toast.headline))
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }

                    Button {
                        onDismiss(toast.id)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(.secondary)
                            .frame(width: 20, height: 20)
                            .background(Circle().fill(Color.primary.opacity(0.06)))
                    }
                    .buttonStyle(TactilePressButtonStyle())
                }
                .padding(.horizontal, 13)
                .padding(.vertical, 11)
                .background {
                    LiquidGlassSurface(cornerRadius: 16)
                        .overlay {
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(
                                    toast.urgent
                                        ? AnchorPalette.urgent.opacity(0.45)
                                        : AnchorPalette.hairlineBorder(for: colorScheme),
                                    lineWidth: toast.urgent ? 1.1 : 0.75
                                )
                        }
                }
                .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                .onTapGesture {
                    onOpen(toast)
                }
            }
        }
        .padding(.top, topHeadroom)
        .padding(.horizontal, 4)
        .padding(.bottom, 4)
        .onHover { hovering in
            onHoverChanged(hovering)
        }
    }
}

@MainActor
final class HudToastController {
    private let store: AnchorStore
    private let toastState = ToastViewState()
    private let panel: NonActivatingToastPanel
    private let hostingView: NSHostingView<HudToastStackView>
    private var dismissTask: Task<Void, Never>?
    private var isHovered = false
    private var hideGeneration: Int = 0
    private var isAnimatingHide = false
    private var onOpenToast: (NudgeToastItem) -> Void

    // Non-flipped AppKit CALayer uses +Y as upward; topHeadroom reserves room inside the transparent panel
    // so translating +10pt upward on enter/exit never clips the top edge of the toast card.
    private static let verticalSlideOffset: CGFloat = 10
    private static let topHeadroom: CGFloat = 14
    private static let toastWidth: CGFloat = 348

    init(store: AnchorStore, onOpenToast: @escaping (NudgeToastItem) -> Void) {
        self.store = store
        self.onOpenToast = onOpenToast
        let initialRect = NSRect(x: 0, y: 0, width: Self.toastWidth, height: 96)
        self.panel = NonActivatingToastPanel(contentRect: initialRect)
        self.hostingView = NSHostingView(
            rootView: HudToastStackView(
                state: toastState,
                topHeadroom: Self.topHeadroom,
                onOpen: { _ in },
                onDismiss: { _ in },
                onHoverChanged: { _ in }
            )
        )
        let container = NSView(frame: initialRect)
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor.clear.cgColor
        hostingView.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(hostingView)
        NSLayoutConstraint.activate([
            hostingView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            hostingView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            hostingView.topAnchor.constraint(equalTo: container.topAnchor),
            hostingView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
        panel.contentView = container

        hostingView.rootView = HudToastStackView(
            state: toastState,
            topHeadroom: Self.topHeadroom,
            onOpen: { [weak self] toast in
                self?.hide()
                self?.onOpenToast(toast)
            },
            onDismiss: { [weak self] id in
                self?.store.dismissToast(id: id)
                self?.syncToasts()
            },
            onHoverChanged: { [weak self] hovering in
                guard let self else { return }
                self.isHovered = hovering
                if hovering {
                    self.dismissTask?.cancel()
                } else {
                    self.scheduleAutoDismiss(urgent: self.store.activeToasts.contains(where: \.urgent))
                }
            }
        )
    }

    func syncToasts() {
        let toasts = store.activeToasts
        guard !toasts.isEmpty, !store.isWindowActive else {
            hide()
            return
        }

        let wasHiding = isAnimatingHide
        let wasVisible = panel.isVisible
        let interruptedTransform = wasHiding
            ? (panel.contentView?.layer?.presentation()?.transform ?? panel.contentView?.layer?.transform)
            : nil

        hideGeneration += 1
        isAnimatingHide = false
        toastState.toasts = toasts

        hostingView.frame = NSRect(x: 0, y: 0, width: Self.toastWidth, height: 10)
        hostingView.layoutSubtreeIfNeeded()
        let measuredHeight = min(max(hostingView.fittingSize.height, 76 + Self.topHeadroom), 360)

        let visibleFrame = activeVisibleFrame()
        let frame = PanelMetrics.computeHudToastFrame(
            size: CGSize(width: Self.toastWidth, height: ceil(measuredHeight)),
            visibleFrame: visibleFrame
        )

        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        panel.contentView?.layer?.removeAllAnimations()
        panel.contentView?.layer?.transform = CATransform3DIdentity
        panel.setFrame(frame, display: true)

        if !wasVisible || wasHiding {
            let startAlpha: CGFloat = wasHiding ? panel.alphaValue : 0.0
            panel.alphaValue = startAlpha
            panel.orderFrontRegardless()
            if !reduceMotion, let layer = panel.contentView?.layer {
                let fromTransform = interruptedTransform
                    ?? CATransform3DMakeTranslation(0, Self.verticalSlideOffset, 0)
                layer.transform = CATransform3DIdentity
                let slide = CABasicAnimation(keyPath: "transform")
                slide.fromValue = NSValue(caTransform3D: fromTransform)
                slide.toValue = NSValue(caTransform3D: CATransform3DIdentity)
                slide.duration = 0.22
                slide.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1.0, 0.32, 1.0)
                layer.add(slide, forKey: "anchorToastEnter")
            }
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = reduceMotion ? 0.16 : 0.22
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1.0, 0.32, 1.0)
                panel.animator().alphaValue = 1.0
            }
        } else {
            panel.alphaValue = 1.0
            panel.orderFrontRegardless()
        }

        if !isHovered {
            scheduleAutoDismiss(urgent: toasts.contains(where: \.urgent))
        }
    }

    func hide() {
        dismissTask?.cancel()
        dismissTask = nil
        isHovered = false
        guard panel.isVisible else { return }

        hideGeneration += 1
        let token = hideGeneration
        isAnimatingHide = true
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

        if !reduceMotion, let layer = panel.contentView?.layer {
            let currentTransform = layer.presentation()?.transform ?? layer.transform
            let targetTransform = CATransform3DMakeTranslation(0, Self.verticalSlideOffset, 0)
            layer.removeAllAnimations()
            layer.transform = targetTransform
            let slideOut = CABasicAnimation(keyPath: "transform")
            slideOut.fromValue = NSValue(caTransform3D: currentTransform)
            slideOut.toValue = NSValue(caTransform3D: targetTransform)
            slideOut.duration = 0.16
            slideOut.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1.0, 0.32, 1.0)
            layer.add(slideOut, forKey: "anchorToastExit")
        }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.16
            ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1.0, 0.32, 1.0)
            panel.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.hideGeneration == token, self.isAnimatingHide else { return }
                self.panel.orderOut(nil)
                self.panel.alphaValue = 1.0
                self.panel.contentView?.layer?.removeAllAnimations()
                self.panel.contentView?.layer?.transform = CATransform3DIdentity
                self.isAnimatingHide = false
            }
        })
    }

    private func scheduleAutoDismiss(urgent: Bool) {
        dismissTask?.cancel()
        let durationNs: UInt64 = urgent ? 8_500_000_000 : 5_500_000_000
        dismissTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: durationNs)
            guard !Task.isCancelled, let self, !self.isHovered else { return }
            for toast in self.store.activeToasts {
                self.store.dismissToast(id: toast.id)
            }
            self.hide()
        }
    }

    private func activeVisibleFrame() -> NSRect {
        let mouse = NSEvent.mouseLocation
        if let matched = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) {
            return matched.visibleFrame
        }
        return (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    }
}
