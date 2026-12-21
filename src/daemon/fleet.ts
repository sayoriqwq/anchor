// North@3581870 architecture#daemon, lifecycle#dispatch, wake#delivery.
// One lane per workspace/Track for host work. Tool calls, ACKs and governance never wait on that lane.
import { createHash } from 'node:crypto'
import * as Effect from 'effect/Effect'
import * as FiberMap from 'effect/FiberMap'
import * as RcMap from 'effect/RcMap'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { authority, supervisor, type Active, type Scope as CoreScope } from '../core/authority.js'
import { admitted, available, begin } from '../core/delivery.js'
import { boundary, install, launch, plan, starts, type Ready, type Start } from '../core/managed.js'
import type { Row } from '../core/model.js'
import { commit, preflight } from '../core/protocol.js'
import type { Managed, Session } from '../core/transport.js'
import { fault, Fault, requireThat as check, type Call, type TrackId, type Write } from '../wire/schema.js'
import type { SqliteStore } from '../storage/sqlite.js'

type Operation = Extract<Call, { opId: string }>
type Binding = Row<'bindings'>
type Follow = Row<'followups'>
type ScopeOf = (auth?: Pick<CoreScope, 'caller' | 'generation'>) => CoreScope
const reason = (e: unknown) => String(e).slice(0, 1000) || 'Unspecified failure'
const toFault = (e: unknown) => e instanceof Fault ? e : fault('HOST_FAILURE', reason(e))
export function lifecycle(c: Write) {
  switch (c.verb) {
    case 'assignment.confirm': return c.echo.trackId
    case 'assignment.refresh': case 'assignment.attach': case 'assignment.dispatch': case 'assignment.handover': case 'assignment.revoke':
    case 'assignment.cleanup': case 'assignment.suspend': case 'assignment.resume': case 'track.retire': return c.trackId
    default: return undefined
  }
}
export class Fleet {
  readonly #lanes: RcMap.RcMap<TrackId, Semaphore.Semaphore>
  readonly #scheduled: FiberMap.FiberMap<TrackId>
  readonly #inFlight = new Set<Promise<unknown>>()
  readonly #sessions = new Map<string, Session>()
  readonly #steers = new Map<string, string>()
  readonly #db: SqliteStore
  readonly #scope: ScopeOf
  readonly #driver: Managed | undefined
  readonly #hint: () => void
  #closing = false
  constructor(scope: Scope.Scope, db: SqliteStore, coreScope: ScopeOf, driver: Managed | undefined, hint: () => void) {
    this.#db = db
    this.#scope = coreScope
    this.#driver = driver
    this.#hint = hint
    this.#lanes = Effect.runSync(RcMap.make({ lookup: (_id: TrackId) => Semaphore.make(1) }).pipe(Scope.provide(scope)))
    this.#scheduled = Effect.runSync(FiberMap.make<TrackId>().pipe(Scope.provide(scope)))
    if (driver && !db.degraded) {
      const poll = Effect.sleep('20 seconds').pipe(
        Effect.andThen(Effect.sync(() => {
          for (const session of this.#sessions.values()) this.kick(session.evidence.trackId)
        })),
        Effect.forever,
      )
      Effect.runSync(Effect.forkIn(poll, scope))
    }
  }
  #serial<T>(id: TrackId, run: () => Promise<T>): Promise<T> {
    const lanes = this.#lanes
    const task = Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const sem = yield* RcMap.get(lanes, id)
      return yield* sem.withPermit(Effect.tryPromise({ try: run, catch: toFault }))
    })))
    this.#inFlight.add(task)
    return task.finally(() => { this.#inFlight.delete(task) })
  }
  get busy() {
    return this.#inFlight.size > 0 || [...this.#sessions.values()].some(session => session.observe().state === 'busy')
  }
  async close() {
    this.#closing = true
    await Effect.runPromise(FiberMap.clear(this.#scheduled))
    if (this.#inFlight.size) await Promise.allSettled([...this.#inFlight])
    for (const session of this.#sessions.values()) {
      if (session.observe().state !== 'idle') continue
      try {
        await session.release()
        const b = this.#binding(session.evidence.trackId)
        if (b?.resourceId === session.evidence.resourceId)
          this.#db.transaction(() => this.#db.put('bindings', b.trackId, { ...b, suspended: true, state: 'unknown' }))
      } catch (e) { console.error(reason(e)) }
    }
  }
  recover() {
    if (this.#db.degraded) return
    for (const b of this.#db.all('bindings')) {
      if (!b.resourceId || b.suspended || b.daemonId === this.#scope().daemonId) continue
      const t = this.#db.get('tracks', b.trackId)
      if (!t || t.retired || t.status !== 'active' || this.#db.all('pendings').some(p => p.trackId === b.trackId && p._tag === 'Open')) continue
      const latest = t.lastReturn && this.#db.get('submissions', t.lastReturn)
      if (latest && (latest._tag === 'Submitted' || latest.judgment.outcome === 'accepted')) continue
      this.#notice(b.trackId, 'contact-lost', `Previous daemon ${b.daemonId}; verify side effects before resuming`)
    }
  }
  #binding(id: TrackId) { return this.#db.get('bindings', id) }
  #session(b?: Binding) { return b?.resourceId && !b.suspended ? this.#sessions.get(b.resourceId) : undefined }
  #idle(b?: Binding, takeover = false) {
    if (!b?.resourceId || b.suspended || b.daemonId !== this.#scope().daemonId) return
    const observed = this.#session(b)?.observe()
    check(observed?.state !== 'busy', 'MANAGED_BUSY')
    check(observed?.state === 'idle' || (observed?.state === 'unknown' && (observed.missing || (takeover && !b.terminal))), 'PRESENCE_UNKNOWN')
  }
  #target(b: Binding): [CoreScope, Active] {
    const s = this.#scope({ caller: b.claim, generation: b.generation })
    const actor = authority(s)
    check(actor.role === 'mate' && actor.contact.resourceId === b.resourceId, 'STALE_BINDING')
    return [s, actor]
  }
  #notice(id: TrackId, code: string, cause: unknown) {
    const s = this.#scope()
    const generation = this.#binding(id)?.generation ?? 0
    const noticeId = `managed:${generation}:${code}:${createHash('sha256').update(`${id}/${this.#binding(id)?.resourceId}`).digest('hex')}`
    if (s.db.get('alerts', noticeId)) return
    this.#db.transaction(() => s.db.put('alerts', noticeId, { id: s.id(), at: s.now, source: 'Notice',
      authority: 'Context-Only', acknowledged: false, notice: { noticeId, workspace: s.config.workspace, trackId: id,
        kind: code, summary: `Managed ${id}: ${code}; check delivery before retrying`, evidence: reason(cause) } }))
    this.#hint()
  }
  async #prepare(c: Start, s: CoreScope) {
    const driver = this.#driver
    check(driver, 'MANAGED_UNAVAILABLE')
    const request = plan(s, c)
    const intent = launch(s, c, driver.resolve(request))
    const session = await driver.prepare(structuredClone(intent), signal => {
      if (this.#closing) return
      try {
        const current = this.#binding(c.trackId)
        if (current?.resourceId !== intent.resourceId || current.suspended) return
        if (signal && 'pressure' in signal) this.#db.transaction(() => boundary(this.#scope(), c.trackId, 'context-pressure'))
        if (signal && 'failure' in signal) this.#notice(c.trackId, 'host-failure', signal.failure)
        this.kick(c.trackId)
      } catch (e) { console.error(reason(e)) }
    })
    return { intent, session, evidence: session.evidence }
  }
  #retained(b: Binding) {
    if (!b.resourceId || !this.#session(b)) return undefined
    const { resourceId, generation, trackId, resumeHandle, daemonId } = b
    this.#db.put('residuals', resourceId, { resourceId, trackId, generation, resumeHandle, daemonId, reason: 'Release pending' })
    return resourceId
  }
  async #release(resourceId: string) {
    const r = this.#db.get('residuals', resourceId)
    const owned = this.#sessions.get(resourceId)
    check(r && owned && r.daemonId === this.#scope().daemonId, 'UNOWNED_HANDLE')
    try {
      await owned.refresh?.()
      check(owned.observe().state === 'idle' || (owned.refresh && owned.observe().state === 'unknown'), 'NOT_IDLE')
      await owned.release()
      this.#sessions.delete(resourceId)
      this.#db.transaction(() => this.#db.remove('residuals', resourceId))
    } catch (e) {
      this.#db.transaction(() => this.#db.put('residuals', resourceId, { ...r, reason: reason(e) }))
      throw e
    }
  }
  async #abandon(prepared: Ready & { session: Session }) {
    const { intent, session } = prepared
    try { await (session.abandon ? session.abandon() : session.release()) }
    catch (e) {
      const { resourceId, generation, trackId, daemonId } = intent
      this.#sessions.set(resourceId, session)
      this.#db.transaction(() => this.#db.put('residuals', resourceId, { resourceId, generation, trackId, daemonId,
        resumeHandle: session.evidence.resumeHandle, reason: reason(e) }))
      this.#hint()
      throw fault('PREPARE_CLEANUP_REQUIRED', reason(e))
    }
  }
  run(id: TrackId, call: Operation, intent: string, auth: Pick<CoreScope, 'caller' | 'generation'>) {
    return this.#serial(id, async () => {
      const { command: c, opId } = call
      const s = this.#scope(auth)
      const { actor, prior } = preflight(s, call, intent)
      if (prior) return prior.result
      if (c.verb !== 'assignment.confirm' && c.verb !== 'assignment.refresh') supervisor(actor)
      const old = this.#binding(id)
      const takeover = c.verb === 'assignment.confirm' ? !!this.#db.get('offers', id)?.basis : c.verb === 'assignment.handover'
      if (starts(c)) {
        check(this.#driver, 'MANAGED_UNAVAILABLE')
        plan(s, c)
      }
      const changing = starts(c) || c.verb === 'assignment.confirm' || c.verb === 'assignment.suspend' ||
        c.verb === 'assignment.revoke' || c.verb === 'track.retire'
      if (changing && old?.terminal && !old.suspended && old.daemonId !== s.daemonId) {
        check(this.#driver?.reconcile, 'PRESENCE_UNKNOWN')
        await this.#driver.reconcile(old.terminal)
      }
      if (changing) {
        await this.#session(old)?.refresh?.()
        this.#idle(old, takeover)
      }
      const prepared = starts(c) ? await this.#prepare(c, s) : undefined
      let result
      let follow: Follow | undefined
      try {
        if (prepared) await Promise.all([this.#session(old)?.refresh?.(), prepared.session.refresh?.()])
        if (changing) this.#idle(old, takeover)
        if (prepared) check(prepared.session.observe().state === 'idle', 'NOT_READY')
        result = this.#db.transaction(() => {
          const fresh = this.#scope(auth)
          const outcome = commit(fresh, call, intent, undefined, prepared)
          check(outcome.changed, 'OPERATION_CONFLICT')
          const resourceId = c.verb === 'assignment.cleanup' ? c.resourceId : changing && old ? this.#retained(old) : undefined
          if (prepared || resourceId) {
            const generation = prepared?.intent.generation ?? (resourceId && this.#db.get('residuals', resourceId)?.generation)
            check(generation, 'MISSING_GENERATION')
            follow = { opId, trackId: id, generation,
              status: 'pending', ...(resourceId && { resourceId }) }
            this.#db.put('followups', opId, follow)
          }
          return outcome.result
        })
      } catch (e) {
        if (prepared && !(e instanceof Fault && e.code === 'COMMIT_UNKNOWN')) await this.#abandon(prepared)
        throw e
      }
      if (prepared) this.#sessions.set(prepared.intent.resourceId, prepared.session)
      this.#hint()
      if (follow) await this.#finish(follow, !!prepared)
      return result
    })
  }
  async #finish(follow: Follow, drain: boolean) {
    const issues: string[] = []
    if (follow.resourceId) await this.#release(follow.resourceId).catch(e => issues.push(reason(e)))
    let batchId
    if (drain) {
      try { batchId = await this.#drain(follow.trackId, false) }
      catch (e) { issues.push(reason(e)) }
    }
    try {
      const update: Follow = { ...follow, ...(batchId && { batchId }), status: issues.length ? 'repair' : 'ready',
        ...(issues.length && { reason: issues.join('; ') }) }
      this.#db.transaction(() => this.#db.put('followups', follow.opId, update))
      if (update.reason) this.#notice(follow.trackId, 'repair-required', update.reason)
      this.#hint()
    } catch (e) { throw fault('COMMIT_UNKNOWN', `Reconcile ${follow.opId}: ${reason(e)}`) }
  }
  // A steer is tied to the actual turn at arrival, never to the next convenient turn.
  addressSteer(id: TrackId, items: readonly string[]) {
    const target = this.#session(this.#binding(id))
    const observation = target?.observe()
    if (target && observation?.state === 'busy' && observation.turn) {
      for (const item of items) this.#steers.set(item, `${target.evidence.resourceId}/${observation.turn}`)
    }
  }
  // Coalesce hint bursts. The per-Track RcMap semaphore, not the debounce fiber, is the single-consumer guard.
  kick(id: TrackId) {
    if (this.#closing || !this.#driver) return
    const fire = Effect.sleep('15 millis').pipe(
      Effect.andThen(Effect.sync(() => {
        if (this.#closing) return
        void this.#serial(id, () => this.#drain(id, true)).catch(e => {
          try { this.#notice(id, 'delivery-failed', e) } catch (error) { console.error(reason(error)) }
        })
      })),
    )
    Effect.runSync(FiberMap.run(this.#scheduled, id, fire, { onlyIfMissing: true }))
  }
  async #lazy(b: Binding, c: Start) {
    const prepared = await this.#prepare(c, this.#scope())
    let release
    try {
      await Promise.all([this.#session(b)?.refresh?.(), prepared.session.refresh?.()])
      this.#idle(b)
      check(prepared.session.observe().state === 'idle', 'NOT_READY')
      release = this.#db.transaction(() => {
        const s = this.#scope()
        const current = this.#binding(b.trackId)
        check(current && current.resourceId === b.resourceId, 'STALE_BINDING')
        check(current.rotate === b.rotate && this.#hasWork(b), 'BATCH_CHANGED')
        install(s, c, { _tag: 'Mechanism', trigger: b.rotate ?? 'resume-on-mail' }, prepared)
        return this.#retained(b)
      })
    } catch (e) {
      if (!(e instanceof Fault && e.code === 'COMMIT_UNKNOWN')) await this.#abandon(prepared)
      if (e instanceof Fault && e.code === 'BATCH_CHANGED') return
      throw e
    }
    this.#sessions.set(prepared.intent.resourceId, prepared.session)
    this.#hint()
    if (release) await this.#release(release).catch(e => this.#notice(b.trackId, 'cleanup-failed', e))
    return this.#drain(b.trackId, false)
  }
  #rotate(b: Binding) {
    const assignment = this.#db.get('assignments', b.trackId)
    check(b.rotate && assignment?.mode === 'managed', 'STALE_BINDING')
    const { generation: expectedGeneration, ...profile } = assignment
    return this.#lazy(b, { ...profile, verb: 'assignment.handover', expectedGeneration, takeoverBasis: b.rotate })
  }
  #hasWork(b: Binding) {
    return available(this.#scope(), { _tag: 'Mate', trackId: b.trackId }, 'queue').length > 0
  }
  async #drain(id: TrackId, lazy: boolean): Promise<string | undefined> {
    const b = this.#binding(id)
    if (!b?.resourceId || b.daemonId !== this.#scope().daemonId) return
    const expectedGeneration = b.generation
    if (b.suspended) {
      if (!lazy || !this.#hasWork(b)) return
      if (b.rotate) return this.#rotate(b)
      return this.#lazy(b, { verb: 'assignment.resume', trackId: id, expectedGeneration, basis: 'Queued work' })
    }
    const session = this.#session(b)
    check(session, 'PRESENCE_UNKNOWN')
    await session.refresh?.()
    const current = this.#binding(id)
    check(current && current.resourceId === b.resourceId, 'STALE_BINDING')
    const observation = session.observe()
    const s = this.#scope()
    if (b.state !== observation.state || s.now - b.lastSeen >= 15_000) {
      this.#db.transaction(() => this.#db.put('bindings', id, { ...current, state: observation.state, lastSeen: s.now, seq: current.seq + 1 }))
      this.#hint()
    }
    if (observation.state === 'unknown') {
      this.#notice(id, 'contact-lost', observation.reason)
      if (!lazy) throw fault('PRESENCE_UNKNOWN', observation.reason)
      return
    }
    if (lazy && b.rotate && observation.state === 'idle' && this.#hasWork(b)) return this.#rotate(b)
    const who = { _tag: 'Mate', trackId: id } as const
    const turn = observation.state === 'busy' ? observation.turn : undefined
    const steer = available(s, who, 'steer')
    const missed = steer.filter(i => !turn || this.#steers.get(i.id) !== `${b.resourceId}/${turn}`).map(i => i.id)
    if (missed.length) {
      this.#db.transaction(() => {
        const { batch } = begin(...this.#target(b), 'steer', missed)
        admitted(...this.#target(b), batch.batchId, 'rejected', 'No matching active turn; review before retrying')
      })
      this.#hint()
    }
    for (const item of steer) this.#steers.delete(item.id)
    const mode = observation.state === 'idle' ? 'queue' : 'steer'
    if (!available(s, who, mode).length) return
    const { batch, items } = this.#db.transaction(() => begin(...this.#target(b), mode))
    const { batchId } = batch
    let reply
    try {
      reply = await session.deliver(observation.state === 'idle' ? { batchId, items, mode: 'queue' } :
        { batchId, items, mode: 'steer', turn: observation.turn! })
    } catch (e) { reply = { status: 'unknown' as const, reason: reason(e) } }
    this.#db.transaction(() => admitted(...this.#target(b), batchId, reply.status, reply.reason))
    this.#hint()
    if (reply.status !== 'accepted') throw fault('DELIVERY_UNCERTAIN', `${batchId}: ${reply.reason ?? reply.status}`)
    return batchId
  }
}
