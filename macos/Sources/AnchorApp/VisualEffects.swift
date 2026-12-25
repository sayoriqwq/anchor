import AnchorCore
import AppKit
import SwiftUI

enum AnchorCurves {
    static func easeOut(duration: Double) -> Animation {
        .timingCurve(0.23, 1.0, 0.32, 1.0, duration: duration)
    }

    static func drawer(duration: Double) -> Animation {
        .timingCurve(0.32, 0.72, 0.0, 1.0, duration: duration)
    }
}

enum AnchorPalette {
    static let cornerRadius: CGFloat = 20
    static let cardCornerRadius: CGFloat = 16
    static let pillCornerRadius: CGFloat = 999

    static let online = Color(nsColor: NSColor(srgbRed: 0.10, green: 0.68, blue: 0.43, alpha: 1.0))
    static let busy = Color(nsColor: NSColor(srgbRed: 0.89, green: 0.55, blue: 0.08, alpha: 1.0))
    static let urgent = Color(nsColor: NSColor(srgbRed: 0.85, green: 0.27, blue: 0.23, alpha: 1.0))
    static let warning = Color(nsColor: NSColor(srgbRed: 0.83, green: 0.47, blue: 0.06, alpha: 1.0))
    static let muted = Color(nsColor: .tertiaryLabelColor)
    static let accent = Color(nsColor: NSColor(srgbRed: 0.14, green: 0.45, blue: 0.82, alpha: 1.0))

    static func userBubbleFill(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color.white.opacity(0.11)
            : Color.black.opacity(0.055)
    }

    static func surfaceCardFill(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(nsColor: NSColor(srgbRed: 0.15, green: 0.16, blue: 0.18, alpha: 0.96))
            : Color.white.opacity(0.96)
    }

    static func hairlineBorder(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color.white.opacity(0.12)
            : Color.black.opacity(0.08)
    }

    static func presenceColor(for status: PresenceStatus) -> Color {
        switch status {
        case .online: online
        case .busy: busy
        case .stale: warning
        case .offline: muted
        }
    }
}

struct GlassBackgroundView: NSViewRepresentable {
    var material: NSVisualEffectView.Material
    var blendingMode: NSVisualEffectView.BlendingMode = .behindWindow
    var state: NSVisualEffectView.State = .active
    var cornerRadius: CGFloat = AnchorPalette.cornerRadius

    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = material
        view.blendingMode = blendingMode
        view.state = state
        view.wantsLayer = true
        view.layer?.cornerRadius = cornerRadius
        view.layer?.cornerCurve = .continuous
        view.layer?.masksToBounds = true
        return view
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        if nsView.material != material { nsView.material = material }
        if nsView.blendingMode != blendingMode { nsView.blendingMode = blendingMode }
        if nsView.state != state { nsView.state = state }
        if nsView.layer?.cornerRadius != cornerRadius {
            nsView.layer?.cornerRadius = cornerRadius
            nsView.layer?.cornerCurve = .continuous
        }
    }
}

/// Luminous milk-white frosted surface in Light Mode and crisp deep graphite glass in Dark Mode.
struct LiquidGlassSurface: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorScheme) private var colorScheme
    var cornerRadius: CGFloat = AnchorPalette.cornerRadius

    var body: some View {
        ZStack {
            if reduceTransparency {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(colorScheme == .dark ? Color(nsColor: .windowBackgroundColor) : Color.white)
            } else {
                GlassBackgroundView(
                    material: colorScheme == .dark ? .hudWindow : .popover,
                    cornerRadius: cornerRadius
                )
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(
                        colorScheme == .dark
                            ? Color(white: 0.10).opacity(0.86)
                            : Color.white.opacity(0.84)
                    )
            }
        }
        .overlay {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .strokeBorder(
                    LinearGradient(
                        colors: colorScheme == .dark
                            ? [Color.white.opacity(0.18), Color.white.opacity(0.06)]
                            : [Color.white.opacity(0.95), Color.black.opacity(0.07)],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: 0.5
                )
        }
    }
}

struct FloatingPillSurface: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorScheme) private var colorScheme
    var tint: Color? = nil

    var body: some View {
        Capsule(style: .continuous)
            .fill(fillStyle)
            .overlay {
                Capsule(style: .continuous)
                    .strokeBorder(
                        tint != nil
                            ? Color.clear
                            : (colorScheme == .dark ? Color.white.opacity(0.12) : Color.black.opacity(0.075)),
                        lineWidth: 0.65
                    )
            }
            .shadow(
                color: Color.black.opacity(colorScheme == .dark ? 0.22 : 0.045),
                radius: 4,
                x: 0,
                y: 1.5
            )
    }

    private var fillStyle: AnyShapeStyle {
        if let tint {
            return AnyShapeStyle(tint)
        }
        if reduceTransparency {
            return AnyShapeStyle(colorScheme == .dark ? Color(nsColor: .controlBackgroundColor) : Color.white)
        }
        return colorScheme == .dark
            ? AnyShapeStyle(Color.white.opacity(0.085))
            : AnyShapeStyle(Color.white.opacity(0.94))
    }
}

/// Native window drag surface placed behind top-bar chrome so empty header area drags the window 1:1.
struct WindowDragSurface: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        DraggableWindowRegionView()
    }

    func updateNSView(_ nsView: NSView, context: Context) {}
}

private final class DraggableWindowRegionView: NSView {
    override var mouseDownCanMoveWindow: Bool { true }

    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}

struct TactilePressButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var scale: CGFloat = 0.97

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(reduceMotion ? 1.0 : (configuration.isPressed ? scale : 1.0))
            .opacity(configuration.isPressed ? 0.86 : 1.0)
            .animation(
                AnchorCurves.easeOut(duration: 0.12),
                value: configuration.isPressed
            )
    }
}

struct ProgressiveScrollEdgeMask: View {
    var topHeight: CGFloat = 34
    var bottomHeight: CGFloat = 28

    var body: some View {
        VStack(spacing: 0) {
            LinearGradient(
                colors: [.clear, .black.opacity(0.45), .black],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: topHeight)

            Rectangle().fill(.black)

            LinearGradient(
                colors: [.black, .black.opacity(0.5), .clear],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: bottomHeight)
        }
    }
}

struct ThinkingDotsView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase: Int = 0

    var body: some View {
        HStack(spacing: 5) {
            ForEach(0..<3, id: \.self) { index in
                Circle()
                    .fill(Color.primary.opacity(dotOpacity(for: index)))
                    .frame(width: 5.5, height: 5.5)
                    .scaleEffect(dotScale(for: index))
                    .animation(
                        reduceMotion ? nil : .easeInOut(duration: 0.26),
                        value: phase
                    )
            }
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 4)
        .task(id: reduceMotion) {
            guard !reduceMotion else { return }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 260_000_000)
                if Task.isCancelled { break }
                phase = (phase + 1) % 3
            }
        }
        .accessibilityLabel("Firstmate 正在思考")
    }

    private func dotOpacity(for index: Int) -> Double {
        if reduceMotion { return 0.45 }
        return phase == index ? 0.78 : 0.26
    }

    private func dotScale(for index: Int) -> CGFloat {
        if reduceMotion { return 1.0 }
        return phase == index ? 1.06 : 0.92
    }
}

struct StatusDot: View {
    let color: Color
    var size: CGFloat = 7

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
    }
}

struct KeyCapHint: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.system(size: 10, weight: .medium, design: .rounded).monospacedDigit())
            .foregroundStyle(.secondary)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .fill(Color.primary.opacity(0.06))
            )
    }
}

/// High-blur in-window frosted backdrop scrim that genuinely blurs underlying chat text
/// and fades cleanly with SwiftUI opacity transitions (never using `.behindWindow`).
struct FrostedBackdropScrim: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack {
            if !reduceTransparency {
                Rectangle()
                    .fill(colorScheme == .dark ? .ultraThinMaterial : .regularMaterial)
            }
            Rectangle()
                .fill(
                    colorScheme == .dark
                        ? Color(white: 0.08).opacity(reduceTransparency ? 0.96 : 0.72)
                        : Color.white.opacity(reduceTransparency ? 0.96 : 0.72)
                )
        }
    }
}

struct AnchorSelectOption: Identifiable, Equatable {
    let id: String
    let title: String
    let subtitle: String?
    let badgeText: String?
    let dotColor: Color?

    init(
        id: String,
        title: String,
        subtitle: String? = nil,
        badgeText: String? = nil,
        dotColor: Color? = nil
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.badgeText = badgeText
        self.dotColor = dotColor
    }
}

/// Unified custom native-styled Select component without system blue borders or hard divider lines.
struct AnchorSelectField: View {
    let options: [AnchorSelectOption]
    let selectedId: String?
    let placeholder: String
    var onSelect: (String) -> Void

    @State private var isExpanded = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var selectedOption: AnchorSelectOption? {
        options.first(where: { $0.id == selectedId })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Button {
                withAnimation(reduceMotion ? .easeOut(duration: 0.14) : AnchorCurves.easeOut(duration: 0.16)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    if let dotColor = selectedOption?.dotColor {
                        StatusDot(color: dotColor, size: 6.5)
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(selectedOption?.title ?? placeholder)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if let subtitle = selectedOption?.subtitle, !subtitle.isEmpty {
                            Text(subtitle)
                                .font(.system(size: 10.5))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 6)
                    if let badge = selectedOption?.badgeText, !badge.isEmpty {
                        Text(badge)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(Color.primary.opacity(0.06)))
                    }
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 8)
                .background {
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .fill(Color.primary.opacity(colorScheme == .dark ? 0.065 : 0.042))
                        .overlay {
                            RoundedRectangle(cornerRadius: 11, style: .continuous)
                                .strokeBorder(
                                    isExpanded
                                        ? AnchorPalette.accent.opacity(colorScheme == .dark ? 0.45 : 0.32)
                                        : Color.primary.opacity(colorScheme == .dark ? 0.09 : 0.06),
                                    lineWidth: 0.65
                                )
                        }
                }
            }
            .buttonStyle(TactilePressButtonStyle(scale: 0.99))

            if isExpanded {
                let optionRows = VStack(spacing: 2) {
                    ForEach(options) { option in
                        let isSelected = option.id == selectedId
                        Button {
                            onSelect(option.id)
                            withAnimation(reduceMotion ? .easeOut(duration: 0.14) : AnchorCurves.easeOut(duration: 0.15)) {
                                isExpanded = false
                            }
                        } label: {
                            HStack(spacing: 7) {
                                if let dotColor = option.dotColor {
                                    StatusDot(color: dotColor, size: 6.5)
                                }
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(option.title)
                                        .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
                                        .foregroundStyle(isSelected ? AnchorPalette.accent : .primary)
                                        .lineLimit(1)
                                    if let subtitle = option.subtitle, !subtitle.isEmpty {
                                        Text(subtitle)
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer(minLength: 6)
                                if let badge = option.badgeText, !badge.isEmpty {
                                    Text(badge)
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(.secondary)
                                }
                                if isSelected {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(AnchorPalette.accent)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6.5)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(SelectOptionRowStyle(isSelected: isSelected))
                    }
                }

                ViewThatFits(in: .vertical) {
                    optionRows
                    ScrollView(.vertical, showsIndicators: false) {
                        optionRows
                    }
                }
                .frame(maxHeight: 176)
                .padding(4)
                .background {
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .fill(AnchorPalette.surfaceCardFill(for: colorScheme))
                        .overlay {
                            RoundedRectangle(cornerRadius: 11, style: .continuous)
                                .strokeBorder(AnchorPalette.hairlineBorder(for: colorScheme), lineWidth: 0.5)
                        }
                        .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.28 : 0.08), radius: 10, x: 0, y: 4)
                }
                .clipped()
                .transition(.opacity)
            }
        }
    }
}

private struct SelectOptionRowStyle: ButtonStyle {
    let isSelected: Bool
    @State private var isHovering = false
    @Environment(\.colorScheme) private var colorScheme

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(
                        configuration.isPressed
                            ? Color.primary.opacity(0.09)
                            : (isSelected
                                ? AnchorPalette.accent.opacity(colorScheme == .dark ? 0.18 : 0.09)
                                : (isHovering ? Color.primary.opacity(0.045) : Color.clear))
                    )
            }
            .onHover { hovering in
                isHovering = hovering
            }
            .animation(AnchorCurves.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

extension AnyTransition {
    static func anchorSurface(anchor: UnitPoint, reduceMotion: Bool) -> AnyTransition {
        if reduceMotion {
            return .opacity
        }
        return .asymmetric(
            insertion: .opacity.combined(with: .scale(scale: 0.96, anchor: anchor)),
            removal: .opacity.combined(with: .scale(scale: 0.98, anchor: anchor))
        )
    }
}
