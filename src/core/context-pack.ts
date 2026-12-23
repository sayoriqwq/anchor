import type {
  ActiveRejectedDeliver,
  AnsweredAskRef,
  ContextPack,
  Decision,
  DecisionContextItem,
  DecisionId,
  Generation,
  OpenPending,
  Pending,
  PendingId,
  Track,
  WorkspaceId,
} from '@/wire'
import { Array, Effect, Schema } from 'effect'
import { Fault, MAX_TEXT_UTF8_BYTES, Text, utf8ByteLength } from '@/wire'

function deriveActiveHeavyDecisions(decisions: ReadonlyArray<Decision>): Array<Decision> {
  const supersededIds = new Set<DecisionId>()
  for (const decision of decisions) {
    if (decision.supersedes !== undefined)
      supersededIds.add(decision.supersedes)
  }
  return Array.filter(decisions, d => d.heavy && !supersededIds.has(d.decisionId))
}

export function derivePendingProjections(pendings: ReadonlyArray<Pending>): {
  readonly openPendings: Array<OpenPending>
  readonly pendingReworks: Array<ActiveRejectedDeliver>
} {
  const openPendings: Array<OpenPending> = []
  const coveredRejectIds = new Set<PendingId>()

  for (const pending of pendings) {
    if (pending._tag === 'Deliver' && pending.reworkOf !== undefined && pending.state._tag !== 'Cancelled')
      coveredRejectIds.add(pending.reworkOf)
  }

  const pendingReworks: Array<ActiveRejectedDeliver> = []
  for (const pending of pendings) {
    if (pending._tag === 'Ask' && pending.state._tag === 'Open') {
      openPendings.push({ ...pending, state: pending.state })
    }
    else if (pending._tag === 'Deliver' && pending.state._tag === 'Open') {
      openPendings.push({ ...pending, state: pending.state })
    }
    else if (
      pending._tag === 'Deliver'
      && pending.state._tag === 'Rejected'
      && pending.state.disposition === undefined
      && !coveredRejectIds.has(pending.pendingId)
    ) {
      pendingReworks.push({
        ...pending,
        state: {
          _tag: 'Rejected',
          via: pending.state.via,
          judgedBy: pending.state.judgedBy,
          reason: pending.state.reason,
        },
      })
    }
  }

  return { openPendings, pendingReworks }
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
  readonly displayTitle: string | undefined
  readonly displaySummary: string | undefined
  readonly includeTruncationFooter: boolean
}

function formatContextPackMessage(opts: RenderContextPackOptions): string {
  const { pack, handoverNotes, displayTitle, displaySummary, includeTruncationFooter } = opts
  const titleSegment = displayTitle !== undefined && displayTitle.length > 0
    ? ` — ${displayTitle}`
    : ''
  const lines: Array<string> = [
    pack.callbackHint,
    `Track: ${pack.track.trackId}${titleSegment} (${pack.track.status})`,
  ]
  if (displaySummary !== undefined && displaySummary.length > 0)
    lines.push(`Summary: ${displaySummary}`)
  lines.push('', 'Instruction:', pack.instruction)

  if (handoverNotes.length > 0) {
    lines.push('', 'Unhanded Facts (verify before acting):')
    for (const note of handoverNotes)
      lines.push(`- ${note}`)
  }

  if (pack.unhandedAnswers.length > 0) {
    lines.push('', 'Unhanded Answers:')
    for (const ans of pack.unhandedAnswers) {
      const tag = ans.deliveryUncertain ? ' [delivery uncertain — verify]' : ''
      lines.push(`- ${ans.pendingId}${tag}: ${ans.reply}`)
    }
  }

  if (pack.pendingReworks.length > 0) {
    lines.push('', 'Pending Reworks:')
    for (const rw of pack.pendingReworks)
      lines.push(`- ${rw.pendingId}: ${rw.state.reason}`)
  }

  if (pack.openPendings.length > 0) {
    lines.push('', 'Open Pendings:')
    for (const pending of pack.openPendings)
      lines.push(`- [${pending._tag}] ${pending.pendingId} (to=${pending.to}): ${pending.body}`)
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
  readonly track: Track
  readonly generation: Generation
  readonly instruction: Text
  readonly decisions: ReadonlyArray<Decision>
  readonly pendings: ReadonlyArray<Pending>
  readonly unhandedAnswers?: ReadonlyArray<AnsweredAskRef> | undefined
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

  const callbackHint = yield* decodeText(`-w ${input.workspaceId} ${input.track.trackId} --gen ${input.generation}`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Invalid callback hint: ${err.message}` })),
  )

  const activeHeavy = deriveActiveHeavyDecisions(input.decisions)
  const derivedPendings = derivePendingProjections(input.pendings)
  const openPendings = [...derivedPendings.openPendings]
  const pendingReworks = [...derivedPendings.pendingReworks]
  const unhandedAnswers = input.unhandedAnswers !== undefined
    ? [...input.unhandedAnswers]
    : []
  const handoverNotes = input.handoverNotes !== undefined
    ? [...input.handoverNotes]
    : []

  const mandatoryPack: ContextPack = {
    track: input.track,
    callbackHint,
    instruction: input.instruction,
    heavyDecisions: [],
    truncated: false,
    utf8BudgetBytes: budget,
    openPendings: [],
    pendingReworks: [],
    unhandedAnswers: [],
  }
  const minimalMandatory = formatContextPackMessage({
    pack: mandatoryPack,
    handoverNotes,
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
  let displayTitle: string | undefined = input.track.title
  let displaySummary: string | undefined = input.track.summary
  let includeTruncationFooter = true

  const makePack = (): ContextPack => ({
    track: input.track,
    callbackHint,
    instruction: input.instruction,
    heavyDecisions: [...heavyItems],
    truncated,
    utf8BudgetBytes: budget,
    openPendings: [...openPendings],
    pendingReworks: [...pendingReworks],
    unhandedAnswers: [...unhandedAnswers],
  })

  const renderCurrent = () => {
    const pack = makePack()
    const rendered = formatContextPackMessage({
      pack,
      handoverNotes,
      displayTitle,
      displaySummary,
      includeTruncationFooter,
    })
    return { pack, rendered }
  }

  let { pack, rendered } = renderCurrent()

  if (utf8ByteLength(rendered) > budget) {
    const readRef = yield* decodeText(`anchor decision list -w ${input.workspaceId} ${input.track.trackId}`).pipe(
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

  if (utf8ByteLength(rendered) > budget && displaySummary !== undefined) {
    truncated = true
    const withoutSummary = formatContextPackMessage({
      pack: makePack(),
      handoverNotes,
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

  while (openPendings.length > 0 && utf8ByteLength(rendered) > budget) {
    openPendings.pop()
    truncated = true
    ;({ pack, rendered } = renderCurrent())
  }

  while (pendingReworks.length > 0 && utf8ByteLength(rendered) > budget) {
    pendingReworks.pop()
    truncated = true
    ;({ pack, rendered } = renderCurrent())
  }

  while (unhandedAnswers.length > 0 && utf8ByteLength(rendered) > budget) {
    unhandedAnswers.pop()
    truncated = true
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
