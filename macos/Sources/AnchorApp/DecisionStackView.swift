import AnchorCore
import AppKit
import SwiftUI

enum InlineDecisionMode: Equatable {
    case none
    case deliverEvidence(cardId: String)
    case deliverReject(cardId: String)
}

enum DecisionShortcutCommand: Equatable {
    case selectOption(index: Int)
    case toggleEvidenceForm
    case toggleRejectForm
    case copyRelayMessage
    case submitPrimary
    case previousCard
    case nextCard
}

struct DecisionShortcutEvent: Equatable {
    let id = UUID()
    let command: DecisionShortcutCommand
}

private struct CardDraftState {
    var selectedOptionId: String?
    var askFreeText: String = ""
    var promotedAssumptions: Set<String> = []
    var expandedEvidence: Bool = false
    var expandedAssumptions: Bool = false
}

/// True single-card focused Card Deck (Scheme A): renders one complete card with physical depth
/// edges peeking beneath, zero outer scrolling or clipped text, and clean keyboard/pointer cycling.
struct DecisionStackView: View {
    @Bindable var store: AnchorStore
    @Bindable var windowState: WindowViewState

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    @State private var draftsByCard: [String: CardDraftState] = [:]
    @State private var inlineInputText: String = ""
    @State private var copiedToken: String?
    @State private var copyResetTask: Task<Void, Never>?
    @FocusState private var inlineFieldFocused: Bool

    private var cards: [InboxCard] {
        store.scopedInboxCards
    }

    private var activeIndex: Int {
        guard !cards.isEmpty else { return 0 }
        if let focusedId = store.focusedCardId,
           let idx = cards.firstIndex(where: { $0.id == focusedId })
        {
            return idx
        }
        return 0
    }

    private var activeCard: InboxCard? {
        guard !cards.isEmpty else { return nil }
        return cards[activeIndex]
    }

    private var maxDeckHeight: CGFloat {
        PanelMetrics.overlayDecisionMaxHeight(windowHeight: windowState.windowHeight)
    }

    var body: some View {
        Group {
            if let card = activeCard, store.isDecisionDeckExpanded {
                focusedDeckView(card: card)
            } else {
                EmptyView()
            }
        }
        .onChange(of: store.isDecisionDeckExpanded) { _, expanded in
            if !expanded {
                inlineInputText = ""
                windowState.inlineDecisionMode = .none
                windowState.hasActiveDecisionTextInput = false
            }
        }
        .onDisappear {
            copyResetTask?.cancel()
            copyResetTask = nil
            windowState.inlineDecisionMode = .none
            windowState.hasActiveDecisionTextInput = false
        }
        .onChange(of: windowState.shortcutEvent) { _, event in
            guard let event else { return }
            handleShortcut(event.command)
        }
        .onChange(of: windowState.clearDecisionInputToken) { _, _ in
            clearFocusedTextInput()
        }
        .onChange(of: cards.map(\.id)) { _, liveIds in
            let idSet = Set(liveIds)
            draftsByCard = draftsByCard.filter { idSet.contains($0.key) }
            if let current = store.focusedCardId, !idSet.contains(current) {
                store.focusedCardId = liveIds.first
                windowState.inlineDecisionMode = .none
                inlineInputText = ""
            }
            syncActiveInputFlag()
        }
        .onChange(of: inlineInputText) { _, _ in
            syncActiveInputFlag()
        }
        .onChange(of: store.focusedCardId) { _, _ in
            syncActiveInputFlag()
        }
        .onChange(of: windowState.inlineDecisionMode) { _, mode in
            inlineFieldFocused = (mode != .none)
        }
    }

    private func focusedDeckView(card: InboxCard) -> some View {
        let remaining = max(0, cards.count - 1)
        let depthBottomPad: CGFloat = remaining >= 2 ? 18 : (remaining == 1 ? 10 : 0)
        let cardHeightCap = max(220, maxDeckHeight - depthBottomPad)

        return ZStack(alignment: .bottom) {
            if remaining >= 2 {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(cardBackground(depth: 2))
                    .overlay {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .strokeBorder(AnchorPalette.hairlineBorder(for: colorScheme), lineWidth: 0.5)
                    }
                    .frame(height: 52)
                    .padding(.horizontal, 18)
                    .offset(y: 16)
                    .allowsHitTesting(false)
            }

            if remaining >= 1 {
                Button {
                    advanceCard(delta: 1, animated: true)
                } label: {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(cardBackground(depth: 1))
                        .overlay {
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .strokeBorder(AnchorPalette.hairlineBorder(for: colorScheme), lineWidth: 0.6)
                        }
                        .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.24 : 0.06), radius: 8, x: 0, y: 4)
                        .frame(height: 52)
                        .padding(.horizontal, 9)
                }
                .buttonStyle(.plain)
                .offset(y: 8)
                .help("查看下一张待批卡片")
            }

            decisionCardView(card, maxCardHeight: cardHeightCap)
                .id(card.id)
                .transition(
                    reduceMotion
                        ? .opacity
                        : .asymmetric(
                            insertion: .opacity.combined(with: .scale(scale: 0.97, anchor: .bottom)),
                            removal: .opacity.combined(with: .scale(scale: 0.97, anchor: .top))
                        )
                )
        }
        .padding(.bottom, depthBottomPad)
        .frame(maxHeight: maxDeckHeight, alignment: .top)
    }

    private func advanceCard(delta: Int, animated: Bool) {
        guard cards.count > 1 else { return }
        let nextIndex = (activeIndex + delta + cards.count) % cards.count
        let nextId = cards[nextIndex].id
        windowState.inlineDecisionMode = .none
        inlineInputText = ""
        if animated {
            withAnimation(reduceMotion ? .easeOut(duration: 0.14) : AnchorCurves.easeOut(duration: 0.18)) {
                store.focusedCardId = nextId
            }
        } else {
            store.focusedCardId = nextId
        }
    }

    @ViewBuilder
    private func decisionCardView(_ card: InboxCard, maxCardHeight: CGFloat) -> some View {
        let bodyContent = VStack(alignment: .leading, spacing: 11) {
            cardContentBody(card)
        }
        .frame(maxWidth: .infinity, alignment: .leading)

        VStack(alignment: .leading, spacing: 12) {
            cardHeaderRow(card)
                .fixedSize(horizontal: false, vertical: true)

            ViewThatFits(in: .vertical) {
                bodyContent
                ScrollView(.vertical, showsIndicators: false) {
                    bodyContent
                }
            }

            cardFooterActions(card)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(16)
        .frame(maxHeight: maxCardHeight, alignment: .top)
        .background {
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(cardBackground(depth: 0))
                .overlay {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(
                            card.isUrgent
                                ? AnchorPalette.urgent.opacity(colorScheme == .dark ? 0.45 : 0.30)
                                : AnchorPalette.hairlineBorder(for: colorScheme),
                            lineWidth: card.isUrgent ? 1.0 : 0.65
                        )
                }
                .shadow(
                    color: Color.black.opacity(colorScheme == .dark ? 0.38 : 0.10),
                    radius: 20,
                    x: 0,
                    y: 8
                )
        }
    }

    private func cardHeaderRow(_ card: InboxCard) -> some View {
        HStack(spacing: 6) {
            kindBadge(card.payload.kind)

            Text(card.workspaceId)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 7)
                .padding(.vertical, 2.5)
                .background(Capsule().fill(Color.primary.opacity(0.055)))

            if !card.payload.actorLabel.isEmpty {
                Text(card.payload.actorLabel)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            if card.payload.isRework {
                Text("返工")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(AnchorPalette.warning)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(AnchorPalette.warning.opacity(0.12)))
            }

            Spacer(minLength: 6)

            if cards.count > 1 {
                HStack(spacing: 2) {
                    Button {
                        advanceCard(delta: -1, animated: true)
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .background(Circle().fill(Color.primary.opacity(0.05)))
                    }
                    .buttonStyle(TactilePressButtonStyle())
                    .help("上一张（←）")

                    Text("\(activeIndex + 1)/\(cards.count)")
                        .font(.system(size: 11, weight: .semibold, design: .rounded).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .frame(minWidth: 28)

                    Button {
                        advanceCard(delta: 1, animated: true)
                    } label: {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .background(Circle().fill(Color.primary.opacity(0.05)))
                    }
                    .buttonStyle(TactilePressButtonStyle())
                    .help("下一张（→）")
                }
            }
        }
    }

    @ViewBuilder
    private func cardContentBody(_ card: InboxCard) -> some View {
        switch card.payload {
        case .ask(_, _, _, _, let question, let options):
            askBody(card: card, question: question, options: options)

        case .deliver(_, _, _, let body, let evidence, let assumptions, _):
            deliverBody(card: card, body: body, evidence: evidence, assumptions: assumptions)

        case .needsRelay(_, let target, _, let message):
            needsRelayBody(target: target, message: message)

        case .unknownCheck(_, let target, _, let queueId):
            unknownCheckBody(card: card, target: target, queueId: queueId)

        case .notice(_, _, _, let summary, let evidence):
            noticeBody(card: card, summary: summary, evidence: evidence)
        }
    }

    @ViewBuilder
    private func askBody(card: InboxCard, question: String, options: [AskOptionInfo]) -> some View {
        Text(question)
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(.primary)
            .lineSpacing(3.5)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)

        if !options.isEmpty {
            VStack(spacing: 6) {
                ForEach(Array(options.enumerated()), id: \.element.id) { index, option in
                    let isSelected = draftsByCard[card.id]?.selectedOptionId == option.id
                    Button {
                        var draft = draftsByCard[card.id] ?? CardDraftState()
                        draft.selectedOptionId = isSelected ? nil : option.id
                        draftsByCard[card.id] = draft
                    } label: {
                        HStack(alignment: .top, spacing: 9) {
                            KeyCapHint(text: "\(index + 1)")
                                .padding(.top, 1)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(option.label)
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(.primary)
                                    .fixedSize(horizontal: false, vertical: true)
                                if !option.tradeoff.isEmpty {
                                    Text(option.tradeoff)
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(.secondary)
                                        .lineSpacing(2)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer(minLength: 4)
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .font(.system(size: 14))
                                .foregroundStyle(isSelected ? AnchorPalette.accent : Color.secondary.opacity(0.35))
                                .padding(.top, 1)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8.5)
                        .background {
                            RoundedRectangle(cornerRadius: 11, style: .continuous)
                                .fill(isSelected ? AnchorPalette.accent.opacity(colorScheme == .dark ? 0.20 : 0.10) : Color.primary.opacity(0.036))
                                .overlay {
                                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                                        .strokeBorder(
                                            isSelected ? AnchorPalette.accent.opacity(0.42) : Color.clear,
                                            lineWidth: 0.9
                                        )
                                }
                        }
                    }
                    .buttonStyle(TactilePressButtonStyle(scale: 0.985))
                }
            }
        }
    }

    @ViewBuilder
    private func deliverBody(
        card: InboxCard,
        body: String,
        evidence: [String],
        assumptions: [String]
    ) -> some View {
        Text(body)
            .font(.system(size: 13.5, weight: .regular))
            .foregroundStyle(.primary)
            .lineSpacing(4)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)

        if !evidence.isEmpty || !assumptions.isEmpty {
            let showEvidence = draftsByCard[card.id]?.expandedEvidence ?? false
            let showAssumptions = draftsByCard[card.id]?.expandedAssumptions ?? false
            let promotedCount = draftsByCard[card.id]?.promotedAssumptions.count ?? 0

            HStack(spacing: 6) {
                if !evidence.isEmpty {
                    Button {
                        var draft = draftsByCard[card.id] ?? CardDraftState()
                        draft.expandedEvidence.toggle()
                        draftsByCard[card.id] = draft
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "doc.text")
                                .font(.system(size: 10.5, weight: .medium))
                            Text("依据 \(evidence.count)")
                                .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                        }
                        .foregroundStyle(showEvidence ? AnchorPalette.accent : .secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4.5)
                        .background(
                            Capsule().fill(
                                showEvidence
                                    ? AnchorPalette.accent.opacity(colorScheme == .dark ? 0.20 : 0.10)
                                    : Color.primary.opacity(0.05)
                            )
                        )
                    }
                    .buttonStyle(TactilePressButtonStyle())
                }

                if !assumptions.isEmpty {
                    Button {
                        var draft = draftsByCard[card.id] ?? CardDraftState()
                        draft.expandedAssumptions.toggle()
                        draftsByCard[card.id] = draft
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: promotedCount > 0 ? "checkmark.square.fill" : "checklist")
                                .font(.system(size: 10.5, weight: .medium))
                            Text(promotedCount > 0 ? "关键假设 \(promotedCount)/\(assumptions.count)" : "关键假设 \(assumptions.count)")
                                .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                        }
                        .foregroundStyle(showAssumptions || promotedCount > 0 ? AnchorPalette.accent : .secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4.5)
                        .background(
                            Capsule().fill(
                                showAssumptions || promotedCount > 0
                                    ? AnchorPalette.accent.opacity(colorScheme == .dark ? 0.20 : 0.10)
                                    : Color.primary.opacity(0.05)
                            )
                        )
                    }
                    .buttonStyle(TactilePressButtonStyle())
                }

                Spacer(minLength: 0)
            }

            if showEvidence && !evidence.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(evidence.enumerated()), id: \.offset) { idx, item in
                        copyablePointerRow(text: item, token: "ev:\(card.id):\(idx)")
                    }
                }
                .padding(9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color.primary.opacity(0.038))
                )
            }

            if showAssumptions && !assumptions.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("勾选后将在通过时记为工作区重决定")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                    ForEach(Array(assumptions.enumerated()), id: \.offset) { _, assumption in
                        let isChecked = draftsByCard[card.id]?.promotedAssumptions.contains(assumption) ?? false
                        Button {
                            var draft = draftsByCard[card.id] ?? CardDraftState()
                            if isChecked {
                                draft.promotedAssumptions.remove(assumption)
                            } else {
                                draft.promotedAssumptions.insert(assumption)
                            }
                            draftsByCard[card.id] = draft
                        } label: {
                            HStack(alignment: .top, spacing: 7) {
                                Image(systemName: isChecked ? "checkmark.square.fill" : "square")
                                    .font(.system(size: 13))
                                    .foregroundStyle(isChecked ? AnchorPalette.accent : .secondary)
                                Text(assumption)
                                    .font(.system(size: 12))
                                    .foregroundStyle(.primary)
                                    .multilineTextAlignment(.leading)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 0)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color.primary.opacity(0.038))
                )
            }
        }
    }

    @ViewBuilder
    private func needsRelayBody(target: WakeTargetInfo, message: String) -> some View {
        Text("无法自动送达给 \(target.displayLabel)，请复制下方消息手动转告。")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(.primary)
            .lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)

        Text(message)
            .font(.system(size: 12.5))
            .foregroundStyle(.primary)
            .lineSpacing(3.5)
            .padding(11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(AnchorPalette.warning.opacity(colorScheme == .dark ? 0.14 : 0.08))
            )
            .textSelection(.enabled)
    }

    @ViewBuilder
    private func unknownCheckBody(card: InboxCard, target: WakeTargetInfo, queueId: String?) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 14))
                .foregroundStyle(AnchorPalette.urgent)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 5) {
                Text("发往 \(target.displayLabel) 的消息送达结果不确定")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                Text("请先切去目标应用查看是否已收到，切勿重新粘贴原文以防重复执行。")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                if let queueId {
                    copyablePointerRow(text: queueId, prefix: "队列号", token: "queue:\(card.id)")
                        .padding(.top, 2)
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(AnchorPalette.urgent.opacity(colorScheme == .dark ? 0.16 : 0.08))
        )
    }

    @ViewBuilder
    private func noticeBody(card: InboxCard, summary: String, evidence: String) -> some View {
        Text(summary)
            .font(.system(size: 13.5, weight: .medium))
            .foregroundStyle(.primary)
            .lineSpacing(3.5)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)

        if !evidence.isEmpty {
            copyablePointerRow(text: evidence, token: "notice-ev:\(card.id)")
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color.primary.opacity(0.04))
                )
        }
    }

    @ViewBuilder
    private func cardFooterActions(_ card: InboxCard) -> some View {
        switch card.payload {
        case .ask(_, _, _, _, _, let options):
            let draftBinding = Binding<String>(
                get: { draftsByCard[card.id]?.askFreeText ?? "" },
                set: { newValue in
                    var draft = draftsByCard[card.id] ?? CardDraftState()
                    draft.askFreeText = newValue
                    draftsByCard[card.id] = draft
                    syncActiveInputFlag()
                }
            )
            let selectedId = draftsByCard[card.id]?.selectedOptionId
            let selectedOption = options.first(where: { $0.id == selectedId })
            let canReply = !draftBinding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedOption != nil

            HStack(spacing: 8) {
                TextField(
                    options.isEmpty ? "输入你的决定或答复…" : "补充说明（可选）…",
                    text: draftBinding,
                    axis: .vertical
                )
                .textFieldStyle(.plain)
                .font(.system(size: 12.5))
                .lineLimit(1...3)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color.primary.opacity(0.05))
                )

                Button {
                    submitAsk(card: card, options: options)
                } label: {
                    Text("答复")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 7)
                        .background(
                            Capsule(style: .continuous)
                                .fill(canReply ? AnchorPalette.accent : Color.secondary.opacity(0.30))
                        )
                }
                .buttonStyle(TactilePressButtonStyle())
                .disabled(!canReply || store.isSubmittingAction)
            }

        case .deliver(_, _, _, _, _, let assumptions, _):
            if windowState.inlineDecisionMode == .deliverEvidence(cardId: card.id)
                || windowState.inlineDecisionMode == .deliverReject(cardId: card.id)
            {
                let isReject = windowState.inlineDecisionMode == .deliverReject(cardId: card.id)
                VStack(alignment: .leading, spacing: 8) {
                    TextField(
                        isReject ? "说明需要返工的原因…" : "说明需要补充哪些验证或依据…",
                        text: $inlineInputText,
                        axis: .vertical
                    )
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .lineLimit(1...3)
                    .focused($inlineFieldFocused)
                    .onAppear { inlineFieldFocused = true }
                    .padding(9)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(Color.primary.opacity(0.05))
                    )

                    HStack(spacing: 8) {
                        Spacer()
                        Button("取消") {
                            windowState.inlineDecisionMode = .none
                            inlineInputText = ""
                        }
                        .buttonStyle(TactilePressButtonStyle())
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.secondary)

                        Button {
                            submitDeliverInline(card: card, isReject: isReject)
                        } label: {
                            Text(isReject ? "确认退回" : "发送补证")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(
                                    Capsule().fill(isReject ? AnchorPalette.urgent : AnchorPalette.warning)
                                )
                        }
                        .buttonStyle(TactilePressButtonStyle())
                        .disabled(!TextFormatting.isWithinWireBudget(inlineInputText) || store.isSubmittingAction)
                    }
                }
            } else {
                let promotedCount = draftsByCard[card.id]?.promotedAssumptions.count ?? 0
                HStack(spacing: 7) {
                    Button {
                        submitDeliverAccept(card: card, assumptions: assumptions)
                    } label: {
                        Text(promotedCount > 0 ? "通过并记 \(promotedCount) 条决定" : "通过")
                            .font(.system(size: 12, weight: .semibold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 13)
                            .padding(.vertical, 6.5)
                            .background(Capsule().fill(AnchorPalette.online))
                    }
                    .buttonStyle(TactilePressButtonStyle())
                    .disabled(store.isSubmittingAction)

                    Button {
                        inlineInputText = ""
                        windowState.inlineDecisionMode = .deliverEvidence(cardId: card.id)
                    } label: {
                        Text("补证")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6.5)
                            .background(Capsule().fill(Color.primary.opacity(0.065)))
                    }
                    .buttonStyle(TactilePressButtonStyle())

                    Button {
                        inlineInputText = ""
                        windowState.inlineDecisionMode = .deliverReject(cardId: card.id)
                    } label: {
                        Text("退回")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(AnchorPalette.urgent)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6.5)
                            .background(Capsule().fill(AnchorPalette.urgent.opacity(0.10)))
                    }
                    .buttonStyle(TactilePressButtonStyle())

                    Spacer(minLength: 0)
                }
            }

        case .needsRelay:
            HStack(spacing: 8) {
                if card.payload.allowsCopyRawMessage, let raw = card.payload.rawRelayMessage {
                    let token = "relay:\(card.id)"
                    Button {
                        copyToPasteboard(raw, token: token)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: copiedToken == token ? "checkmark" : "doc.on.doc")
                                .font(.system(size: 11, weight: .semibold))
                            Text(copiedToken == token ? "已复制" : "复制消息")
                                .font(.system(size: 12, weight: .medium))
                        }
                        .foregroundStyle(.primary)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6.5)
                        .background(Capsule().fill(Color.primary.opacity(0.07)))
                    }
                    .buttonStyle(TactilePressButtonStyle())
                }

                Button {
                    Task { await store.settleWakeCard(card: card) }
                } label: {
                    Text("我已转告")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 6.5)
                        .background(Capsule().fill(AnchorPalette.accent))
                }
                .buttonStyle(TactilePressButtonStyle())
                .disabled(store.isSubmittingAction)

                Spacer(minLength: 0)
            }

        case .unknownCheck:
            HStack {
                Button {
                    Task { await store.settleWakeCard(card: card) }
                } label: {
                    Text("已核对")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6.5)
                        .background(Capsule().fill(AnchorPalette.urgent))
                }
                .buttonStyle(TactilePressButtonStyle())
                .disabled(store.isSubmittingAction)
                Spacer(minLength: 0)
            }

        case .notice:
            HStack {
                Button {
                    Task { await store.ackNotice(card: card) }
                } label: {
                    Text("知道了")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6.5)
                        .background(Capsule().fill(AnchorPalette.accent))
                }
                .buttonStyle(TactilePressButtonStyle())
                .disabled(store.isSubmittingAction)
                Spacer(minLength: 0)
            }
        }
    }

    private func syncActiveInputFlag() {
        let hasInline = !inlineInputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let focusedId = activeCard?.id
        let hasAskText = focusedId.flatMap { draftsByCard[$0]?.askFreeText }?
            .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        windowState.hasActiveDecisionTextInput = hasInline || hasAskText
    }

    private func clearFocusedTextInput() {
        if !inlineInputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            inlineInputText = ""
        } else if let focusedId = activeCard?.id,
                  var draft = draftsByCard[focusedId],
                  !draft.askFreeText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        {
            draft.askFreeText = ""
            draftsByCard[focusedId] = draft
        }
        syncActiveInputFlag()
    }

    private func copyToPasteboard(_ text: String, token: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copiedToken = token
        copyResetTask?.cancel()
        copyResetTask = Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled else { return }
            if copiedToken == token {
                copiedToken = nil
            }
        }
    }

    private func handleShortcut(_ command: DecisionShortcutCommand) {
        guard store.isDecisionDeckExpanded, let focused = activeCard, !store.isSubmittingAction else { return }
        store.focusedCardId = focused.id

        switch command {
        case .previousCard:
            advanceCard(delta: -1, animated: false)
            return
        case .nextCard:
            advanceCard(delta: 1, animated: false)
            return
        default:
            break
        }

        switch (command, focused.payload) {
        case (.selectOption(let idx), .ask(_, _, _, _, _, let options)):
            guard idx >= 0, idx < options.count else { return }
            let optionId = options[idx].id
            var draft = draftsByCard[focused.id] ?? CardDraftState()
            draft.selectedOptionId = (draft.selectedOptionId == optionId) ? nil : optionId
            draftsByCard[focused.id] = draft

        case (.toggleEvidenceForm, .deliver):
            inlineInputText = ""
            windowState.inlineDecisionMode = (windowState.inlineDecisionMode == .deliverEvidence(cardId: focused.id))
                ? .none
                : .deliverEvidence(cardId: focused.id)

        case (.toggleRejectForm, .deliver):
            inlineInputText = ""
            windowState.inlineDecisionMode = (windowState.inlineDecisionMode == .deliverReject(cardId: focused.id))
                ? .none
                : .deliverReject(cardId: focused.id)

        case (.copyRelayMessage, .needsRelay):
            guard focused.payload.allowsCopyRawMessage, let raw = focused.payload.rawRelayMessage else { return }
            copyToPasteboard(raw, token: "relay:\(focused.id)")

        case (.submitPrimary, .ask(_, _, _, _, _, let options)):
            submitAsk(card: focused, options: options)

        case (.submitPrimary, .deliver(_, _, _, _, _, let assumptions, _)):
            if windowState.inlineDecisionMode == .deliverEvidence(cardId: focused.id) {
                submitDeliverInline(card: focused, isReject: false)
            } else if windowState.inlineDecisionMode == .deliverReject(cardId: focused.id) {
                submitDeliverInline(card: focused, isReject: true)
            } else {
                submitDeliverAccept(card: focused, assumptions: assumptions)
            }

        case (.submitPrimary, .needsRelay), (.submitPrimary, .unknownCheck):
            Task { await store.settleWakeCard(card: focused) }

        case (.submitPrimary, .notice):
            Task { await store.ackNotice(card: focused) }

        default:
            break
        }
    }

    private func submitAsk(card: InboxCard, options: [AskOptionInfo]) {
        let draft = draftsByCard[card.id]
        let selectedId = draft?.selectedOptionId
        let selectedOption = options.first(where: { $0.id == selectedId })
        let typed = (draft?.askFreeText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let finalQuote: String
        if !typed.isEmpty {
            finalQuote = typed
        } else if let selectedOption {
            finalQuote = selectedOption.label
        } else {
            return
        }
        Task {
            if await store.replyToAsk(card: card, quote: finalQuote, selectedOptionId: selectedId) {
                draftsByCard.removeValue(forKey: card.id)
                syncActiveInputFlag()
            }
        }
    }

    private func submitDeliverAccept(card: InboxCard, assumptions: [String]) {
        let selected = draftsByCard[card.id]?.promotedAssumptions ?? []
        let promoted = assumptions.filter { selected.contains($0) }
        Task {
            if await store.acceptDeliver(card: card, note: nil, promotedAssumptions: promoted) {
                draftsByCard.removeValue(forKey: card.id)
            }
        }
    }

    private func submitDeliverInline(card: InboxCard, isReject: Bool) {
        let text = inlineInputText
        guard TextFormatting.isWithinWireBudget(text) else { return }
        Task {
            let ok: Bool
            if isReject {
                ok = await store.rejectDeliver(card: card, reason: text)
            } else {
                ok = await store.requestDeliverEvidence(card: card, request: text)
            }
            if ok {
                windowState.inlineDecisionMode = .none
                inlineInputText = ""
            }
        }
    }

    private func copyablePointerRow(text: String, prefix: String? = nil, token: String) -> some View {
        HStack(spacing: 6) {
            if let prefix {
                Text(prefix)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
            }
            Text(text)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(.secondary)
                .lineLimit(2)
                .truncationMode(.middle)
                .textSelection(.enabled)
            Spacer(minLength: 4)
            Button {
                copyToPasteboard(text, token: token)
            } label: {
                Image(systemName: copiedToken == token ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(copiedToken == token ? AnchorPalette.online : .secondary)
                    .frame(width: 22, height: 22)
                    .background(Circle().fill(Color.primary.opacity(0.05)))
            }
            .buttonStyle(TactilePressButtonStyle())
            .help("复制")
        }
    }

    private func kindBadge(_ kind: InboxCardKind) -> some View {
        let tint: Color = switch kind {
        case .unknownCheck: AnchorPalette.urgent
        case .needsRelay: AnchorPalette.warning
        case .notice: AnchorPalette.accent
        case .ask: Color.indigo
        case .deliver: AnchorPalette.online
        }
        return Text(kind.badgeLabel)
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(Capsule(style: .continuous).fill(tint.opacity(0.13)))
    }

    private func cardBackground(depth: Int) -> Color {
        if colorScheme == .dark {
            let base = Color(white: 0.145)
            return depth == 0 ? base : base.opacity(depth == 1 ? 0.86 : 0.68)
        }
        return Color.white.opacity(depth == 0 ? 0.99 : (depth == 1 ? 0.92 : 0.78))
    }
}
