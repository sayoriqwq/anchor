// North@3581870 projects/anchor/wake.md — one pull projection; no business payloads copied into local mail.
import { requireThat as check, type Admission, type Item, type Station, type TrackId } from '../wire/schema.js'
import { activeLease, isActive, preferences, presence, station, type Active, type Actor, type Scope } from './authority.js'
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
  return { ...projected(s, station(a)), generation: a.contact.generation }
}
function projected(s: Scope, who: Station) {
  const { db } = s
  const items: Item[] = []
  const eligible = (t: TrackId) => db.get('tracks', t)?.retired === false
  if (who._tag === 'Mate' && eligible(who.trackId)) {
    items.push(...s.mailbox.letters(who.trackId))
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
    .sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
  return { station: who, queue: unread.filter(i => i.mode === 'queue'),
    steer: unread.filter(i => i.mode === 'steer') }
}
// Persist only coverage, never a second copy of a callback. An interrupted send is not a safe retry.
function outstanding(s: Scope, who: Station) {
  return s.db.all('batches').filter(b => b.status !== 'confirmed' && b.status !== 'retry' && key(b.station, '') === key(who, ''))
}
export function available(s: Scope, who: Station, mode: 'queue' | 'steer') {
  const held = new Set(outstanding(s, who).flatMap(b => b.items))
  return projected(s, who)[mode].filter(i => !held.has(i.id))
}
export function begin(s: Scope, a: Active, mode: 'queue' | 'steer', ids?: readonly string[]) {
  const items = available(s, station(a), mode).filter(i => mode !== 'steer' || !ids || ids.includes(i.id))
  const [head, ...tail] = items.map(i => i.id)
  check(head && (!ids || items.every(i => ids.includes(i.id))), 'BATCH_CHANGED')
  const batch: Row<'batches'> = { batchId: s.id(), station: station(a), daemonId: s.daemonId,
    ...(a.role === 'mate' && a.contact.resourceId && { resourceId: a.contact.resourceId }),
    generation: a.contact.generation, at: s.now, status: 'sending', mode, items: [head, ...tail] }
  s.db.put('batches', batch.batchId, batch)
  return { batch, items }
}
export function review(s: Scope, a: Active, id: string) {
  const batch = outstanding(s, station(a)).find(b => b.batchId === id)
  check(batch, 'NO_BATCH')
  return { batch, items: pull(s, a)[batch.mode].filter(i => batch.items.includes(i.id)) }
}
export function admitted(s: Scope, a: Active, id: string, status: Admission | 'not-sent', reason?: string) {
  const b = s.db.get('batches', id)
  check(b && key(b.station, '') === key(station(a), '') && b.generation === a.contact.generation &&
    b.daemonId === s.daemonId && (a.role !== 'mate' || b.resourceId === a.contact.resourceId), 'STALE_BATCH')
  // A synchronous target tool can have already acknowledged the whole batch during admission.
  if (b.status === 'confirmed') return { status: b.status }
  check(b.status === 'sending', 'STALE_BATCH')
  if (status === 'not-sent') check(a.role === 'mate' && a.contact.terminal && b.mode === 'queue', 'FORBIDDEN')
  s.db.put('batches', id, { ...b, status: status === 'not-sent' ? 'retry' : status, ...(reason && { reason }) })
  return { status }
}
export function acknowledge(s: Scope, a: Active, ids: readonly string[]) {
  const batch = pull(s, a)
  const eligible = new Set([...batch.queue, ...batch.steer].map(i => i.id))
  const given = new Set(ids)
  const covered = new Set<string>()
  for (const b of outstanding(s, batch.station)) {
    if (!b.items.some(id => given.has(id))) continue
    check(b.items.every(id => given.has(id) || !eligible.has(id)), 'PARTIAL_BATCH')
    for (const id of b.items) covered.add(id)
    s.db.put('batches', b.batchId, { ...b, status: 'confirmed' })
  }
  for (const id of given) {
    const k = key(batch.station, id)
    if (s.db.get('confirmations', k)) continue
    check(eligible.has(id) || covered.has(id), 'NOT_DELIVERABLE')
    s.mailbox.confirm(k, { station: batch.station, generation: batch.generation, at: s.now })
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
  const prefs = preferences(s)
  s.db.put('baseline', 'root', { generation, keys: all.map(i => i.id), preferences: prefs })
  const notify = fresh.filter(i => prefs.nudge === 'on' || (prefs.nudge === 'urgent-only' && i.level === 'request'))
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
      ...(bound && b.terminal && !b.suspended && { resource: b.resourceId }),
      awaitingConfirmation: offer?.echo.daemonId === s.daemonId && (offer.issuer === s.operator ||
        (activeLease(s, lease) && lease.claim === offer.issuer)), progress: db.get('progress', id) ?? null,
      waiting: open.filter(p => p.trackId === id), review: review.filter(r => r.trackId === id) }
  })
  const pending = new Map<string, Set<string>>()
  const deliveries = db.degraded ? [] : db.all('batches').filter(b => b.status !== 'retry' && b.status !== 'confirmed')
    .filter(b => {
      if (actor.role === 'mate' && (b.station._tag !== 'Mate' || actor.contact.trackId !== b.station.trackId)) return false
      const target = b.station
      if (target._tag === 'Mate' && db.get('tracks', target.trackId)?.retired) return false
      // The target may have changed, gone offline or become unassigned. Eligibility is station-scoped.
      const address = key(target, b.mode)
      const ids = pending.get(address) ?? new Set(projected(s, target)[b.mode].map(i => i.id))
      pending.set(address, ids)
      return b.items.some(id => ids.has(id))
    }).map(({ resourceId, ...b }) => {
      const current = b.station._tag === 'Firstmate' ? lease : db.get('bindings', b.station.trackId)
      const live = current && ('released' in current ? activeLease(s, current) : !current.suspended && current.resourceId === resourceId)
      return { ...b, reconcile: b.daemonId !== s.daemonId || b.status !== 'accepted' || !live || current.generation !== b.generation }
    })
  const cleanup = db.degraded ? [] : db.all('residuals').map(({ resourceId, trackId, reason }) => ({ resourceId, trackId, reason }))
  return { workspace: s.config.workspace, daemonId: s.daemonId, degraded: db.degraded ?? null, deliveries, cleanup,
    lease: lease && !lease.released ? { holder: lease.holder, generation: lease.generation,
      reconnectRequired: !activeLease(s, lease), presence: presence(s, lease) } : null,
    inbox: inbox(s).map(item => {
      if (item.kind !== 'Return') return item
      const r = item.detail
      const latest = db.get('progress', r.trackId)
      const snapshot = latest?.version === r.reportEventId ? undefined : db.history(r.trackId).find(e => e.id === r.reportEventId)?.fact
      const coverage = (snapshot?._tag === 'Reported' ? snapshot.report : latest?.version === r.reportEventId ? latest.report : undefined)?.coverage
      return coverage ? { ...item, coverage } : item
    }), now, role: actor.role, station: isActive(actor) ? station(actor) : null }
}
