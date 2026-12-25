import Foundation

public enum EscapeAction: Sendable, Equatable {
    case closeIdentityMenu
    case closeSettings
    case cancelInlineForm
    case clearDecisionTextInput
    case collapseDecisionDeck
    case closeNowDrawer
    case clearComposerDraft
    case hideWindow
}

public struct EscapeContext: Sendable, Equatable {
    public let isIdentityMenuOpen: Bool
    public let isSettingsOpen: Bool
    public let hasActiveInlineForm: Bool
    public let hasActiveDecisionTextInput: Bool
    public let isDecisionDeckExpanded: Bool
    public let isNowDrawerOpen: Bool
    public let hasComposerDraft: Bool

    public init(
        isIdentityMenuOpen: Bool = false,
        isSettingsOpen: Bool = false,
        hasActiveInlineForm: Bool = false,
        hasActiveDecisionTextInput: Bool = false,
        isDecisionDeckExpanded: Bool = false,
        isNowDrawerOpen: Bool = false,
        hasComposerDraft: Bool = false
    ) {
        self.isIdentityMenuOpen = isIdentityMenuOpen
        self.isSettingsOpen = isSettingsOpen
        self.hasActiveInlineForm = hasActiveInlineForm
        self.hasActiveDecisionTextInput = hasActiveDecisionTextInput
        self.isDecisionDeckExpanded = isDecisionDeckExpanded
        self.isNowDrawerOpen = isNowDrawerOpen
        self.hasComposerDraft = hasComposerDraft
    }
}

public enum EscapeStack {
    /// Reverse-stack progressive Escape unwinding:
    /// identity menu -> settings -> decision inline form/text -> decision deck -> Now drawer -> composer draft -> hide window.
    public static func resolve(_ context: EscapeContext) -> EscapeAction {
        if context.isIdentityMenuOpen {
            return .closeIdentityMenu
        }
        if context.isSettingsOpen {
            return .closeSettings
        }
        if context.isDecisionDeckExpanded {
            if context.hasActiveInlineForm {
                return .cancelInlineForm
            }
            if context.hasActiveDecisionTextInput {
                return .clearDecisionTextInput
            }
            return .collapseDecisionDeck
        }
        if context.isNowDrawerOpen {
            return .closeNowDrawer
        }
        if context.hasComposerDraft {
            return .clearComposerDraft
        }
        return .hideWindow
    }
}

public enum InboxPrioritySorter {
    public static func sort(_ cards: [InboxCard]) -> [InboxCard] {
        cards.sorted { lhs, rhs in
            if lhs.payload.kind != rhs.payload.kind {
                return lhs.payload.kind < rhs.payload.kind
            }
            if lhs.timestampMs != rhs.timestampMs {
                return lhs.timestampMs > rhs.timestampMs
            }
            if lhs.workspaceId != rhs.workspaceId {
                return lhs.workspaceId.localizedStandardCompare(rhs.workspaceId) == .orderedAscending
            }
            return lhs.id < rhs.id
        }
    }
}

public enum TextFormatting {
    public static let maxWireUtf8Bytes = 32_768

    public static func singleLine(_ raw: String) -> String {
        raw
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func middleTruncate(_ raw: String, maxCharacters: Int) -> String {
        guard maxCharacters >= 5, raw.count > maxCharacters else { return raw }
        let headCount = (maxCharacters - 1) / 2
        let tailCount = maxCharacters - 1 - headCount
        let head = raw.prefix(headCount)
        let tail = raw.suffix(tailCount)
        return "\(head)…\(tail)"
    }

    public static func isWithinWireBudget(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return text.utf8.count <= maxWireUtf8Bytes
    }
}
