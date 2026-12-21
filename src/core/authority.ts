// North@3581870 projects/anchor/{lifecycle,logbook}.md — recheck current binding before every replay or mutation.
import { EventId, fault, requireThat as check, type Station, type TrackId } from '../wire/schema.js'
import type { Config, Contact, Fact, Row, Source, Store, Track } from './model.js'
import type { Companion, Mailbox } from './transport.js'

export interface Scope {
  readonly db: Store
  readonly companion: Companion
  readonly mailbox: Mailbox
  readonly config: Config
  readonly daemonId: string
  readonly endpoint: string
  readonly operator: string
  readonly caller: string
  readonly generation: number | undefined
  readonly now: number
  readonly id: () => string
}
export type Actor = { role: 'operator' } | { role: 'observer' }
  | { role: 'firstmate'; contact: Row<'leases'> }
  | { role: 'mate'; contact: Row<'bindings'>; host: string }
export type Active = Extract<Actor, { contact: Contact }>
export const isActive = (actor: Actor): actor is Active => 'contact' in actor
export function station(a: Active): Station {
  return a.role === 'firstmate' ? { _tag: 'Firstmate' } : { _tag: 'Mate', trackId: a.contact.trackId }
}
export function current(db: Store, id: TrackId): Track {
  const t = db.get('tracks', id)
  check(t && !t.retired, 'NO_ACTIVE_TRACK')
  return t
}
export function preferences(s: Scope) {
  const { nudge, returns } = s.config
  return s.db.get('baseline', 'root')?.preferences ?? { nudge, returns }
}
export const contactWindow = 60_000
export function activeLease(s: Scope, lease: Row<'leases'> | undefined): lease is Row<'leases'> {
  return !!lease && !lease.released && lease.daemonId === s.daemonId && s.now - lease.lastSeen <= contactWindow
}
export function authority(s: Scope): Actor {
  const { caller, db, generation, daemonId } = s
  if (caller === s.operator) return { role: 'operator' }
  const key = db.get('keys', caller)
  check(key, 'UNBOUND')
  switch (key._tag) {
    case 'Observer': return { role: 'observer' }
    case 'Lease': {
      const b = db.get('leases', 'root')
      check(activeLease(s, b) && b.claim === caller && b.generation === generation, 'STALE_LEASE')
      return { role: 'firstmate', contact: b }
    }
    case 'Invitation': throw fault('UNCONFIRMED')
    case 'Managed': case 'Companion': {
      const b = db.get('bindings', key.trackId)
      const a = db.get('assignments', key.trackId)
      check(b && b.claim === caller && b.daemonId === daemonId && b.generation === generation &&
        !b.suspended && a?.mode === (key._tag === 'Managed' ? 'managed' : 'companion') &&
        a.generation === generation && current(db, key.trackId).generation === generation, 'STALE_BINDING')
      return { role: 'mate', contact: b, host: a.host }
    }
  }
}
export function supervisor(a: Actor) {
  check(a.role === 'operator' || a.role === 'firstmate', 'FORBIDDEN')
}
export function owns(a: Actor, id: TrackId): asserts a is Extract<Actor, { role: 'mate' }> {
  check(a.role === 'mate' && a.contact.trackId === id, 'NOT_AUTHOR')
}
export function source(a: Actor): Source {
  if (a.role === 'operator') return { _tag: 'Operator' }
  check(isActive(a), 'READ_ONLY')
  return { _tag: 'Binding', station: station(a), generation: a.contact.generation,
    host: a.role === 'firstmate' ? a.contact.host : a.host }
}
export function record(s: Scope, trackId: TrackId, from: Source, fact: Fact): EventId {
  const id = EventId.make(s.id())
  s.db.append({ version: '1.0.0', trackId, source: from, id, at: s.now, fact })
  return id
}
export function presence(s: Scope, b?: Contact) {
  const stale = !b || b.daemonId !== s.daemonId || s.now - b.lastSeen > contactWindow || ('released' in b && b.released)
  // A current-daemon suspension does not age out like a heartbeat. A previous daemon is never live evidence.
  return { state: b?.daemonId === s.daemonId && 'suspended' in b && b.suspended ? 'suspended' : stale ? 'unknown' : b.state,
    lastSeen: b?.lastSeen ?? null, observedAt: s.now }
}
