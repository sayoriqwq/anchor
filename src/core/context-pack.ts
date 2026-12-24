import type {
  Ask,
  ContextPack,
  Coordination,
  Decision,
  DecisionContextItem,
  Deliver,
  Followup,
  Generation,
  Mate,
  Track,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Schema } from 'effect'
import { Fault, MAX_TEXT_UTF8_BYTES, Text, utf8ByteLength } from '@/wire'
import { deriveActiveDecisions } from './projections'

function deriveActiveHeavyDecisions(decisions: ReadonlyArray<Decision>): Array<Decision> {
  return Array.filter(deriveActiveDecisions(decisions), d => d.heavy)
}

function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0)
    return ''
  if (utf8ByteLength(input) <= maxBytes)
    return input
  const ellipsis = '…'
  const ellipsisBytes = utf8ByteLength(ellipsis)
  const useEllipsis = maxBytes >= ellipsisBytes
  const targetBytes = useEllipsis
    ? maxBytes - ellipsisBytes
    : maxBytes
  let out = ''
  let used = 0
  for (const ch of input) {
    const chBytes = utf8ByteLength(ch)
    if (used + chBytes > targetBytes)
      break
    out += ch
    used += chBytes
  }
  return useEllipsis
    ? `${out}${ellipsis}`
    : out
}

interface RenderContextPackOptions {
  readonly pack: ContextPack
  readonly handoverNotes: ReadonlyArray<Text>
  readonly askQuestionById: ReadonlyMap<string, Text>
  readonly displayMandate: string | undefined
  readonly displayContinuitySummary: string | undefined
  readonly displayContinuityRefs: ReadonlyArray<string>
  readonly displayTitle: string | undefined
  readonly displaySummary: string | undefined
  readonly includeTruncationFooter: boolean
}

function formatContextPackMessage(opts: RenderContextPackOptions): string {
  const {
    pack,
    handoverNotes,
    askQuestionById,
    displayMandate,
    displayContinuitySummary,
    displayContinuityRefs,
    displayTitle,
    displaySummary,
    includeTruncationFooter,
  } = opts
  const roleKind = pack.mate.standing ? 'standing' : 'temporary'
  const mandateSegment = displayMandate !== undefined && displayMandate.length > 0
    ? ` — ${displayMandate}`
    : ''
  const lines: Array<string> = [
    pack.callbackHint,
    `Mate: ${pack.mate.mateId}${mandateSegment} (${roleKind})`,
  ]

  if (pack.track !== undefined) {
    const titleSegment = displayTitle !== undefined && displayTitle.length > 0
      ? ` — ${displayTitle}`
      : ''
    lines.push(`Track: ${pack.track.trackId}${titleSegment} (${pack.track.status})`)
    if (displaySummary !== undefined && displaySummary.length > 0)
      lines.push(`Summary: ${displaySummary}`)
  }

  if (displayContinuitySummary !== undefined && displayContinuitySummary.length > 0) {
    lines.push('', 'Continuity:', displayContinuitySummary)
    for (const ref of displayContinuityRefs)
      lines.push(`- ref: ${ref}`)
  }
  else if (displayContinuityRefs.length > 0) {
    lines.push('', 'Continuity Refs:')
    for (const ref of displayContinuityRefs)
      lines.push(`- ${ref}`)
  }

  lines.push('', 'Instruction:', pack.instruction)

  if (handoverNotes.length > 0) {
    lines.push('', 'Unhanded Facts (verify before acting):')
    for (const note of handoverNotes)
      lines.push(`- ${note}`)
  }

  if (pack.unresolvedFollowups.length > 0) {
    lines.push('', 'Unresolved Followups (from user replies):')
    for (const f of pack.unresolvedFollowups) {
      const origQ = askQuestionById.get(f.askId)
      const qPart = origQ !== undefined
        ? ` | Ask: "${origQ}"`
        : ''
      lines.push(`- ${f.followupId} [${f.status}] (ask=${f.askId}${qPart}) | User reply: "${f.replyQuote}" -> ${f.summary}`)
    }
  }

  if (pack.openAsks.length > 0) {
    lines.push('', 'Open Asks (waiting on user):')
    for (const ask of pack.openAsks)
      lines.push(`- ${ask.askId} (v${ask.version}): ${ask.question}`)
  }

  if (pack.openCoords.length > 0) {
    lines.push('', 'Open Coordinations (waiting on Firstmate):')
    for (const coord of pack.openCoords)
      lines.push(`- ${coord.coordId}: ${coord.summary}`)
  }

  if (pack.openDelivers.length > 0) {
    lines.push('', 'Open Delivers:')
    for (const d of pack.openDelivers) {
      const turn = d.state._tag === 'Open'
        ? d.state.currentTurn
        : d.state._tag
      lines.push(`- ${d.deliverId} (turn=${turn}): ${d.body}`)
    }
  }

  if (pack.reworkObligations.length > 0) {
    lines.push('', 'Active Rework Obligations:')
    for (const d of pack.reworkObligations) {
      const reason = d.state._tag === 'Rejected'
        ? d.state.reason
        : ''
      lines.push(`- reworkOf=${d.deliverId}: ${reason}`)
    }
  }

  if (pack.heavyDecisions.length > 0) {
    lines.push('', 'Heavy Decisions:')
    for (const item of pack.heavyDecisions) {
      if (item._tag === 'Full') {
        const noteSuffix = item.decision.note !== undefined
          ? ` (${item.decision.note})`
          : ''
        lines.push(`- ${item.decision.decisionId}: "${item.decision.quote}"${noteSuffix}`)
      }
      else {
        lines.push(`- ${item.decisionId}: ${item.summary} [read: ${item.readRef}]`)
      }
    }
  }

  if (pack.truncated && includeTruncationFooter)
    lines.push('', '[Context truncated to UTF-8 byte budget]')

  return Array.join(lines, '\n')
}

export interface BuildContextPackInput {
  readonly workspaceId: WorkspaceId
  readonly mate: Mate
  readonly track?: Track | undefined
  readonly generation: Generation
  readonly instruction: Text
  readonly decisions: ReadonlyArray<Decision>
  readonly openAsks?: ReadonlyArray<Ask> | undefined
  readonly unresolvedFollowups?: ReadonlyArray<Followup> | undefined
  readonly openCoords?: ReadonlyArray<Coordination> | undefined
  readonly openDelivers?: ReadonlyArray<Deliver> | undefined
  readonly reworkObligations?: ReadonlyArray<Deliver> | undefined
  readonly askQuestionById?: ReadonlyMap<string, Text> | undefined
  readonly handoverNotes?: ReadonlyArray<Text> | undefined
  readonly utf8BudgetBytes?: number | undefined
}

interface BuiltContextPack {
  readonly contextPack: ContextPack
  readonly message: Text
}

const decodeText = Schema.decodeEffect(Text)

export const buildContextPack = Effect.fn('core/context-pack/buildContextPack')(function* (
  input: BuildContextPackInput,
) {
  const budget = Math.min(
    MAX_TEXT_UTF8_BYTES,
    Math.max(1, Math.floor(input.utf8BudgetBytes ?? MAX_TEXT_UTF8_BYTES)),
  )

  const hintRaw = input.track !== undefined
    ? `-w ${input.workspaceId} --mate ${input.mate.mateId} --gen ${input.generation} --track ${input.track.trackId}`
    : `-w ${input.workspaceId} --mate ${input.mate.mateId} --gen ${input.generation}`
  const callbackHint = yield* decodeText(hintRaw).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Invalid callback hint: ${err.message}` })),
  )

  const activeHeavy = deriveActiveHeavyDecisions(input.decisions)
  const handoverNotes = input.handoverNotes !== undefined
    ? [...input.handoverNotes]
    : []
  const askQuestionById = input.askQuestionById ?? new Map<string, Text>()
  const openAsks: Array<Ask> = input.openAsks !== undefined
    ? [...input.openAsks]
    : []
  const unresolvedFollowups: Array<Followup> = input.unresolvedFollowups !== undefined
    ? [...input.unresolvedFollowups]
    : []
  const openCoords: Array<Coordination> = input.openCoords !== undefined
    ? [...input.openCoords]
    : []
  const openDelivers: Array<Deliver> = input.openDelivers !== undefined
    ? [...input.openDelivers]
    : []
  const reworkObligations: Array<Deliver> = input.reworkObligations !== undefined
    ? [...input.reworkObligations]
    : []

  const mandatoryPack: ContextPack = input.track !== undefined
    ? {
        mate: input.mate,
        track: input.track,
        callbackHint,
        instruction: input.instruction,
        heavyDecisions: [],
        openAsks: [],
        unresolvedFollowups: [],
        openCoords: [],
        openDelivers: [],
        reworkObligations: [],
        truncated: false,
        utf8BudgetBytes: budget,
      }
    : {
        mate: input.mate,
        callbackHint,
        instruction: input.instruction,
        heavyDecisions: [],
        openAsks: [],
        unresolvedFollowups: [],
        openCoords: [],
        openDelivers: [],
        reworkObligations: [],
        truncated: false,
        utf8BudgetBytes: budget,
      }
  const minimalMandatory = formatContextPackMessage({
    pack: mandatoryPack,
    handoverNotes,
    askQuestionById,
    displayMandate: undefined,
    displayContinuitySummary: undefined,
    displayContinuityRefs: [],
    displayTitle: undefined,
    displaySummary: undefined,
    includeTruncationFooter: false,
  })
  if (utf8ByteLength(minimalMandatory) > budget) {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: `Mandatory callback hint, instruction, and handover verification notes require ${utf8ByteLength(minimalMandatory)} UTF-8 bytes, exceeding budget ${budget}.`,
    })
  }

  const heavyItems: Array<DecisionContextItem> = Array.map(activeHeavy, decision => ({
    _tag: 'Full' as const,
    decision,
  }))
  let truncated = false
  let displayMandate: string | undefined = input.mate.mandate
  let displayContinuitySummary: string | undefined = input.mate.continuity?.summary
  const displayContinuityRefs: Array<string> = input.mate.continuity !== undefined
    ? [...input.mate.continuity.refs]
    : []
  let displayTitle: string | undefined = input.track?.title
  let displaySummary: string | undefined = input.track?.summary
  let includeTruncationFooter = true

  const makePack = (): ContextPack =>
    input.track !== undefined
      ? {
          mate: input.mate,
          track: input.track,
          callbackHint,
          instruction: input.instruction,
          heavyDecisions: [...heavyItems],
          openAsks: [...openAsks],
          unresolvedFollowups: [...unresolvedFollowups],
          openCoords: [...openCoords],
          openDelivers: [...openDelivers],
          reworkObligations: [...reworkObligations],
          truncated,
          utf8BudgetBytes: budget,
        }
      : {
          mate: input.mate,
          callbackHint,
          instruction: input.instruction,
          heavyDecisions: [...heavyItems],
          openAsks: [...openAsks],
          unresolvedFollowups: [...unresolvedFollowups],
          openCoords: [...openCoords],
          openDelivers: [...openDelivers],
          reworkObligations: [...reworkObligations],
          truncated,
          utf8BudgetBytes: budget,
        }

  const renderCurrent = () => {
    const pack = makePack()
    const rendered = formatContextPackMessage({
      pack,
      handoverNotes,
      askQuestionById,
      displayMandate,
      displayContinuitySummary,
      displayContinuityRefs,
      displayTitle,
      displaySummary,
      includeTruncationFooter,
    })
    return { pack, rendered }
  }

  let { pack, rendered } = renderCurrent()

  if (utf8ByteLength(rendered) > budget) {
    const readRefRaw = input.track !== undefined
      ? `anchor decision list -w ${input.workspaceId} --track ${input.track.trackId}`
      : `anchor decision list -w ${input.workspaceId} --mate ${input.mate.mateId}`
    const readRef = yield* decodeText(readRefRaw).pipe(
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Invalid readRef: ${err.message}` })),
    )
    for (let i = 0; i < heavyItems.length && utf8ByteLength(rendered) > budget; i++) {
      const current = heavyItems[i]
      if (current === undefined || current._tag === 'Summary')
        continue
      const compactSummary = yield* decodeText(truncateUtf8(current.decision.quote, 96)).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Invalid summary: ${err.message}` })),
      )
      heavyItems[i] = {
        _tag: 'Summary',
        decisionId: current.decision.decisionId,
        summary: compactSummary,
        readRef,
      }
      truncated = true
      ;({ pack, rendered } = renderCurrent())
    }
  }

  while (heavyItems.length > 0 && utf8ByteLength(rendered) > budget) {
    heavyItems.shift()
    truncated = true
    ;({ pack, rendered } = renderCurrent())
  }

  while (openCoords.length > 0 && utf8ByteLength(rendered) > budget) {
    openCoords.pop()
    truncated = true
    ;({ pack, rendered } = renderCurrent())
  }

  while (openDelivers.length > 0 && utf8ByteLength(rendered) > budget) {
    openDelivers.pop()
    truncated = true
    ;({ pack, rendered } = renderCurrent())
  }

  while (reworkObligations.length > 0 && utf8ByteLength(rendered) > budget) {
    reworkObligations.pop()
    truncated = true
    ;({ pack, rendered } = renderCurrent())
  }

  while (openAsks.length > 0 && utf8ByteLength(rendered) > budget) {
    openAsks.pop()
    truncated = true
    ;({ pack, rendered } = renderCurrent())
  }

  while (unresolvedFollowups.length > 0 && utf8ByteLength(rendered) > budget) {
    unresolvedFollowups.pop()
    truncated = true
    ;({ pack, rendered } = renderCurrent())
  }

  while (displayContinuityRefs.length > 0 && utf8ByteLength(rendered) > budget) {
    displayContinuityRefs.pop()
    truncated = true
    ;({ pack, rendered } = renderCurrent())
  }

  if (utf8ByteLength(rendered) > budget && displayContinuitySummary !== undefined) {
    truncated = true
    const withoutContinuity = formatContextPackMessage({
      pack: makePack(),
      handoverNotes,
      askQuestionById,
      displayMandate,
      displayContinuitySummary: undefined,
      displayContinuityRefs,
      displayTitle,
      displaySummary,
      includeTruncationFooter,
    })
    const overhead = utf8ByteLength('\n\nContinuity:\n')
    const remaining = budget - utf8ByteLength(withoutContinuity) - overhead
    displayContinuitySummary = remaining >= 8
      ? truncateUtf8(displayContinuitySummary, remaining)
      : undefined
    ;({ pack, rendered } = renderCurrent())
  }

  if (utf8ByteLength(rendered) > budget && displaySummary !== undefined) {
    truncated = true
    const withoutSummary = formatContextPackMessage({
      pack: makePack(),
      handoverNotes,
      askQuestionById,
      displayMandate,
      displayContinuitySummary,
      displayContinuityRefs,
      displayTitle,
      displaySummary: undefined,
      includeTruncationFooter,
    })
    const summaryOverhead = utf8ByteLength('\nSummary: ')
    const remainingForSummary = budget - utf8ByteLength(withoutSummary) - summaryOverhead
    displaySummary = remainingForSummary >= 8
      ? truncateUtf8(displaySummary, remainingForSummary)
      : undefined
    ;({ pack, rendered } = renderCurrent())
  }

  if (utf8ByteLength(rendered) > budget && displayTitle !== undefined) {
    truncated = true
    const withoutTitle = formatContextPackMessage({
      pack: makePack(),
      handoverNotes,
      askQuestionById,
      displayMandate,
      displayContinuitySummary,
      displayContinuityRefs,
      displayTitle: undefined,
      displaySummary,
      includeTruncationFooter,
    })
    const titleOverhead = utf8ByteLength(' — ')
    const remainingForTitle = budget - utf8ByteLength(withoutTitle) - titleOverhead
    displayTitle = remainingForTitle >= 8
      ? truncateUtf8(displayTitle, remainingForTitle)
      : undefined
    ;({ pack, rendered } = renderCurrent())
  }

  if (utf8ByteLength(rendered) > budget && displayMandate !== undefined) {
    truncated = true
    const withoutMandate = formatContextPackMessage({
      pack: makePack(),
      handoverNotes,
      askQuestionById,
      displayMandate: undefined,
      displayContinuitySummary,
      displayContinuityRefs,
      displayTitle,
      displaySummary,
      includeTruncationFooter,
    })
    const mandateOverhead = utf8ByteLength(' — ')
    const remainingForMandate = budget - utf8ByteLength(withoutMandate) - mandateOverhead
    displayMandate = remainingForMandate >= 8
      ? truncateUtf8(displayMandate, remainingForMandate)
      : undefined
    ;({ pack, rendered } = renderCurrent())
  }

  if (utf8ByteLength(rendered) > budget && includeTruncationFooter) {
    includeTruncationFooter = false
    ;({ pack, rendered } = renderCurrent())
  }

  const message = yield* decodeText(rendered).pipe(
    Effect.mapError(
      err =>
        Fault.make({
          code: 'INVALID_STATE',
          message: `Rendered context pack failed Text budget validation: ${err.message}`,
        }),
    ),
  )

  return {
    contextPack: pack,
    message,
  } satisfies BuiltContextPack
})
