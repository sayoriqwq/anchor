import type { Duration } from 'effect'
import type { NudgePreference } from '@/wire'
import { Array, Stream } from 'effect'

export interface NudgeCandidate {
  readonly id: string
  readonly urgent: boolean
  readonly summary: string
}

export interface CoalescedNudge {
  readonly ids: ReadonlyArray<string>
  readonly urgent: boolean
  readonly count: number
  readonly headline: string
}

export function coalesceNudgeStream(
  input: Stream.Stream<NudgeCandidate>,
  options: {
    readonly preference: NudgePreference
    readonly baselineIds?: ReadonlySet<string> | undefined
    readonly window?: Duration.Input | undefined
    readonly maxBatchSize?: number | undefined
  },
): Stream.Stream<CoalescedNudge> {
  if (options.preference === 'off')
    return Stream.empty

  const urgentOnly = options.preference === 'urgent-only'

  return Stream.suspend(() => {
    const seen = new Set<string>(options.baselineIds ?? [])
    return input.pipe(
      Stream.filter((item) => {
        if (seen.has(item.id))
          return false
        seen.add(item.id)
        if (urgentOnly && !item.urgent)
          return false
        return true
      }),
      Stream.groupedWithin(options.maxBatchSize ?? 16, options.window ?? '500 millis'),
      Stream.filter(chunk => chunk.length > 0),
      Stream.map((chunk): CoalescedNudge => {
        const items = [...chunk]
        const ids = Array.map(items, i => i.id)
        const urgent = Array.some(items, i => i.urgent)
        const first = items[0]!
        const headline = items.length === 1
          ? first.summary
          : `${first.summary} (+${items.length - 1} more)`
        return {
          ids,
          urgent,
          count: items.length,
          headline,
        }
      }),
    )
  })
}
