import type { StationKey } from '@/core/keys'
import type { Nat, StationPresence } from '@/wire'
import { Clock, Effect, Schema } from 'effect'
import { Nat as NatSchema } from '@/wire'

const DEFAULT_STALE_MS = 60_000
const decodeNatOption = Schema.decodeUnknownOption(NatSchema)

interface PresenceEntry {
  readonly status: 'online' | 'busy'
  readonly lastSeenAt: number
  readonly connections: number
}

export interface PresenceMap {
  readonly markConnected: (key: StationKey) => Effect.Effect<void>
  readonly markDisconnected: (key: StationKey) => Effect.Effect<void>
  readonly report: (key: StationKey, status: 'online' | 'busy') => Effect.Effect<StationPresence>
  readonly get: (key: StationKey) => Effect.Effect<StationPresence>
  readonly version: Effect.Effect<number>
}

export function makePresenceMap(staleAfterMs = DEFAULT_STALE_MS): PresenceMap {
  const entries = new Map<StationKey, PresenceEntry>()
  let changeVersion = 0

  const toNat = (ms: number): Nat => {
    const floored = Math.max(0, Math.floor(ms))
    const opt = decodeNatOption(floored)
    return opt._tag === 'Some'
      ? opt.value
      : (0 as Nat)
  }

  return {
    markConnected: key =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const prev = entries.get(key)
        entries.set(key, {
          status: prev?.status ?? 'online',
          lastSeenAt: now,
          connections: (prev?.connections ?? 0) + 1,
        })
        changeVersion += 1
      }),

    markDisconnected: key =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const prev = entries.get(key)
        if (prev === undefined)
          return
        const nextConnections = Math.max(0, prev.connections - 1)
        if (nextConnections === 0)
          entries.delete(key)
        else
          entries.set(key, { ...prev, lastSeenAt: now, connections: nextConnections })
        changeVersion += 1
      }),

    report: (key, status) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const prev = entries.get(key)
        entries.set(key, {
          status,
          lastSeenAt: now,
          connections: prev?.connections ?? 0,
        })
        changeVersion += 1
        return {
          status,
          lastSeenAt: toNat(now),
        }
      }),

    version: Effect.sync(() => changeVersion),

    get: key =>
      Effect.gen(function* () {
        const prev = entries.get(key)
        if (prev === undefined)
          return { status: 'offline' as const }
        const now = yield* Clock.currentTimeMillis
        const isStale = prev.connections === 0 && (now - prev.lastSeenAt > staleAfterMs)
        return {
          status: isStale
            ? ('stale' as const)
            : prev.status,
          lastSeenAt: toNat(prev.lastSeenAt),
        }
      }),
  }
}
