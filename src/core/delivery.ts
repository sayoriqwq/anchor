// North@3581870 projects/anchor/wake.md — one pull projection; no business payloads copied into local mail.
import { requireThat as check, type Item, type Station, type TrackId } from '../wire/schema.js'
import { activeLease, isActive, presence, station, type Active, type Actor, type Scope } from './authority.js'
import type { Pending, Row, Submission } from './model.js'

export function approvals(s: Scope, trackId: TrackId, generation: number) {
  return s.db.all('approvals').filter(g => g.trackId === trackId).map(g => ({ ...g,
    status: g.revoked ? 'revoked' : g.approval.onlyGeneration && g.approval.onlyGeneration !== generation
      ? 'out-of-generation' : 'check-scope' }))
}
const key = (who: Station, id: string) => `${who._tag === 'Mate' ? `mate:${who.trackId}` : 'firstmate'}/${id}`
export function waiting(s: Scope, trackId: TrackId) {
  return s.db.all('pendings').filter(p => p.trackId === trackId && (p._tag === 'Open' ||
    (p._tag === 'Resolved' && p.by !== 'self' && !s.db.get('confirmations', key({ _tag: 'Mate', trackId }, p.version)))))
}
export function blockers(s: Scope, trackId: TrackId) {
  return { pendingIds: waiting(s, trackId).map(p => p.pendingId),
    returnIds: s.db.all('submissions').filter(r => r.trackId === trackId && r._tag === 'Submitted').map(r => r.returnId) }
}
export function pull(s: Scope, a: Active) {
  const { db } = s
  const who = station(a)
  const items: Item[] = []
  const eligible = (t: TrackId) => db.get('tracks', t)?.retired === false
  if (who._tag === 'Mate' && eligible(who.trackId)) {
    items.push(...s.transport.letters(who.trackId))
  }
  for (const p of db.all('pendings')) {
    if (!eligible(p.trackId)) continue
    const common = { id: p.version, at: p.at, mode: 'queue' as const, trackId: p.trackId, pendingId: p.pendingId }
    if (p._tag === 'Open' && p.question.target === 'firstmate' && who._tag === 'Firstmate')
      items.push({ ...common, _tag: 'PendingOpen', question: p.question })
    if (p._tag === 'Resolved' && p.by !== 'self' && who._tag === 'Mate' && who.trackId === p.trackId)
      items.push({ ...common, _tag: 'PendingResolved', resolution: p.resolution })
  }
  for (const r of db.all('submissions')) {
    if (!eligible(r.trackId)) continue
    const common = { id: r.version, at: r.at, mode: 'queue' as const, trackId: r.trackId, returnId: r.returnId }
    if (r._tag === 'Submitted' && r.target === 'firstmate' && who._tag === 'Firstmate')
      items.push({ ...common, _tag: 'ReturnSubmitted', message: r.message, reportEventId: r.reportEventId })
    if (r._tag === 'Settled' && r.judgment.outcome === 'rejected' && who._tag === 'Mate' && who.trackId === r.trackId &&
        db.get('tracks', r.trackId)?.lastReturn === r.returnId) {
      const { reason, userBasis, origin } = r.judgment
      items.push({ ...common, _tag: 'ReturnRejected', reason, userBasis, origin })
    }
  }
  const unread = items.filter(i => !db.get('confirmations', key(who, i.id)))
    .sort((x, y) => x.at - y.at || x.id.localeCompare(y.id))
  return { station: who, generation: a.contact.generation, queue: unread.filter(i => i.mode === 'queue'),
    steer: unread.filter(i => i.mode === 'steer') }
}
export function acknowledge(s: Scope, a: Active, ids: readonly string[]) {
  const batch = pull(s, a)
  const eligible = new Set([...batch.queue, ...batch.steer].map(i => i.id))
  for (const id of ids) {
    const k = key(batch.station, id)
    if (s.db.get('confirmations', k)) continue
    check(eligible.has(id), 'NOT_DELIVERABLE')
    s.transport.confirm(k, { station: batch.station, generation: batch.generation, at: s.now })
  }
  return { confirmed: [...new Set(ids)] }
}

type Attention = { id: string; at: number } & (
  | { kind: 'Pending'; level: 'request'; detail: Pending }
  | { kind: 'Return'; level: 'done'; detail: Submission }
  | { kind: 'Notice'; level: 'request'; detail: Row<'alerts'> }
)
function inbox(s: Scope): Attention[] {
  const result: Attention[] = []
  for (const p of s.db.all('pendings')) if (p._tag === 'Open' && p.question.target === 'user')
    result.push({ id: p.version, at: p.at, kind: 'Pending', level: 'request', detail: p })
  for (const r of s.db.all('submissions')) if (r._tag === 'Submitted' && r.target === 'user')
    result.push({ id: r.version, at: r.at, kind: 'Return', level: 'done', detail: r })
  if (!s.db.degraded) for (const n of s.db.all('alerts')) if (!n.acknowledged)
    result.push({ id: n.id, at: n.at, kind: 'Notice', level: 'request', detail: n })
  return result
}
export function nudge(s: Scope, generation: number, calibrate: boolean) {
  const all = inbox(s)
  const last = s.db.get('baseline', 'root')
  const known = new Set(last?.keys)
  const fresh = calibrate || last?.generation !== generation ? [] : all.filter(i => !known.has(i.id))
  if (fresh.length && fresh.every(i => s.now - i.at < 200)) return { batch: null, retryAfterMs: 200 }
  s.db.put('baseline', 'root', { generation, keys: all.map(i => i.id) })
  const notify = fresh.filter(i => s.config.nudge === 'on' || (s.config.nudge === 'urgent-only' && i.level === 'request'))
  return { batch: notify.length ? { level: notify.some(i => i.level === 'request') ? 'request' : 'done',
    keys: notify.map(i => i.id) } : null }
}
export function view(s: Scope, actor: Actor) {
  const { db } = s
  const lease = db.degraded ? undefined : db.get('leases', 'root')
  const group = { active: 0, done: 1, parked: 2 }
  const open = db.all('pendings').filter(p => p._tag === 'Open')
  const review = db.all('submissions').filter(r => r._tag === 'Submitted')
  const now = db.all('tracks').filter(t => !t.retired).sort((x, y) => group[x.status] - group[y.status]).map(t => {
    const id = t.trackId
    const assignment = db.get('assignments', id)
    const b = db.degraded ? undefined : db.get('bindings', id)
    const offer = db.degraded ? undefined : db.get('offers', id)
    const bound = b && b.daemonId === s.daemonId && b.generation === assignment?.generation
    return { ...t, owner: { _tag: 'Mate', trackId: id }, assignment: assignment ?? null, presence: presence(s, b),
      connection: bound ? 'bound' : assignment ? 'rebind-required' : 'unbound',
      awaitingConfirmation: offer?.echo.daemonId === s.daemonId && (offer.issuer === s.operator ||
        (activeLease(s, lease) && lease.claim === offer.issuer)), progress: db.get('progress', id) ?? null,
      waiting: open.filter(p => p.trackId === id), review: review.filter(r => r.trackId === id) }
  })
  return { workspace: s.config.workspace, daemonId: s.daemonId, degraded: db.degraded ?? null,
    lease: lease && !lease.released ? { holder: lease.holder, generation: lease.generation,
      reconnectRequired: !activeLease(s, lease), presence: presence(s, lease) } : null,
    inbox: inbox(s), now, role: actor.role, station: isActive(actor) ? station(actor) : null }
}
