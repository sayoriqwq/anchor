// North@3581870 architecture#client, wake#nudge. No session identity or receipt is inferred from SSE.
import { randomBytes, randomUUID } from 'node:crypto'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FiberHandle from 'effect/FiberHandle'
import * as S from 'effect/Schema'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import {
  Bucket, decode, fault, Fault, FaultCode, LeaseResult, NudgeResult, OperationResult, Pull,
  requireThat as check, ViewSummary, type Item, type Response,
} from '../wire/schema.js'
import { invoke, type Connection } from '../client/tools.js'
import { digest, watch } from '../client/wire.js'

const parseLease = decode(LeaseResult)
const parseNudge = decode(NudgeResult)
const parseOperation = decode(OperationResult)
const parseView = decode(ViewSummary)
const parsePull = decode(Pull)
const parseBucket = decode(Bucket)
const isFaultCode = S.is(FaultCode)
export interface Surface {
  idle(): boolean
  status(state: string): void
  notify(level: string, count: number): void
  inject(batchId: string, items: readonly Item[]): Promise<'accepted' | 'unknown'>
  snapshot?(view: typeof ViewSummary.Type): void
}
function value(result: Response) {
  if (result.state === 'committed' || result.state === 'read') return result.result
  const code = isFaultCode(result.code) ? result.code : 'CLIENT_ERROR'
  throw fault(code, `${result.reason}${result.opId ? ` (${result.opId})` : ''}`)
}
const toFault = (error: unknown) => error instanceof Fault ? error : fault('CLIENT_ERROR', String(error))
function isFatal(error: Fault) {
  return ['STALE_LEASE', 'UNBOUND', 'READ_ONLY'].includes(error.code)
}
export async function connect(operator: Connection, session: string, surface: Surface, takeover?: number) {
  const secret = randomBytes(32).toString('hex')
  const claim = digest(secret)
  const opId = randomUUID()
  let reply = await invoke(operator, 'lease.acquire', { claim, session, host: 'pi', holder: randomUUID(), opId,
    ...(takeover !== undefined && { takeover }) }, true)
  if (reply.state === 'unknown') {
    const lookup = await invoke(operator, 'operation.get', { id: opId }, false)
    if (lookup.state === 'read') {
      const prior = parseOperation(lookup.result)
      if (prior.committed) reply = { state: 'committed', opId, result: prior.result }
    }
  }
  const { role, generation } = parseLease(value(reply))
  // Do not retain the operator connection in any tool or subscription.
  return new Firstmate({ workspace: operator.workspace, access: { socketPath: operator.access.socketPath,
    secret, generation: String(generation) } }, role, surface)
}
export class Firstmate {
  readonly #connection: Connection
  readonly #ui: Surface
  readonly role: 'firstmate' | 'observer'
  readonly #scope = Scope.makeUnsafe()
  #fail: ((error: Fault) => void) | undefined
  #seq = 0
  #online = false
  #state = ''
  #closed = false
  #fatal = false
  constructor(connection: Connection, role: 'firstmate' | 'observer', ui: Surface) {
    this.#connection = connection
    this.#ui = ui
    this.role = role
    Effect.runSync(Effect.forkIn(this.#supervise(), this.#scope))
  }
  current(write: boolean) {
    check(!write || (this.#online && this.role === 'firstmate'), 'NOT_ACTIVE')
    check(!this.#closed && !this.#fatal, 'DISCONNECTED')
    return this.#connection
  }
  async #call(verb: string, fields = {}, write = true, signal?: AbortSignal) {
    return value(await invoke(this.#connection, verb, fields, write, signal))
  }
  async #heartbeat(signal?: AbortSignal) {
    const state = this.#ui.idle() ? 'idle' : 'busy'
    const seq = ++this.#seq
    await this.#call('heartbeat', { seq, state }, true, signal)
    if (seq === this.#seq) this.#state = state
  }
  pulse() {
    if (this.#online && this.role === 'firstmate') {
      const fail = this.#fail
      void this.#heartbeat().catch(e => fail?.(toFault(e)))
    }
  }
  #supervise() {
    const self = this
    const attempt = Effect.scoped(Effect.gen(function* () {
      const attemptScope = yield* Effect.scope
      const failed = yield* Deferred.make<never, Fault>()
      const nudgeHandle = yield* FiberHandle.make()
      const fail = (error: Fault) => { Deferred.doneUnsafe(failed, Effect.fail(error)) }
      self.#fail = fail
      yield* Effect.addFinalizer(() => Effect.sync(() => {
        self.#online = false
        if (self.#fail === fail) self.#fail = undefined
      }))
      if (self.role === 'firstmate') {
        const renew = Effect.sleep('15 seconds').pipe(
          Effect.andThen(Effect.sync(() => self.pulse())),
          Effect.forever,
        )
        yield* Effect.forkIn(renew, attemptScope)
      }
      const stream = Effect.callback<never, Fault>((resume, signal) => {
        void watch(self.#connection.access, self.#connection.workspace, async snapshot => {
          if (signal.aborted) return
          await self.#onSnapshot(snapshot, signal, nudgeHandle)
        }, signal).then(
          () => resume(Effect.fail(fault('WIRE_UNAVAILABLE', 'Subscription closed; resubscribe and reconcile'))),
          error => resume(Effect.fail(toFault(error))),
        )
      })
      return yield* Effect.raceFirst(stream, Deferred.await(failed))
    }))
    return attempt.pipe(
      Effect.tapError(error => Effect.sync(() => {
        self.#online = false
        self.#ui.status(`stale · ${String(error)}`)
      })),
      Effect.retry({ while: error => !self.#closed && !isFatal(error), schedule: Schedule.spaced('400 millis') }),
      Effect.catch(error => Effect.gen(function* () {
        if (isFatal(error)) {
          self.#fatal = true
          yield* Scope.close(self.#scope, Exit.void)
        }
      })),
    )
  }
  async #onSnapshot(snapshot: Response, signal: AbortSignal, nudgeHandle: FiberHandle.FiberHandle) {
    const view = parseView(value(snapshot))
    check(view.role === this.role, 'BAD_SNAPSHOT')
    if (this.role === 'firstmate' && !this.#online) {
      await this.#call('nudge.calibrate', {}, true, signal)
      await this.#heartbeat(signal)
    }
    if (signal.aborted) return
    this.#online = true
    this.#ui.status(`${this.role} · Inbox ${view.inbox.length} · Now ${view.now.length}`)
    this.#ui.snapshot?.(view)
    if (this.role !== 'firstmate') return
    this.#scheduleNudge(nudgeHandle, 210, signal)
    if (this.#state === 'idle' && this.#ui.idle()) await this.#drain(signal)
  }
  #scheduleNudge(handle: FiberHandle.FiberHandle, delayMs: number, signal: AbortSignal) {
    const self = this
    const collect = (wait: number): Effect.Effect<void> =>
      Effect.sleep(wait).pipe(
        Effect.andThen(Effect.tryPromise({ try: () => self.#call('nudge.collect', {}, true, signal), catch: toFault })),
        Effect.flatMap(raw => Effect.try({ try: () => parseNudge(raw), catch: toFault })),
        Effect.flatMap(({ batch, retryAfterMs }) => Effect.gen(function* () {
          if (batch) {
            yield* Effect.try({ try: () => self.#ui.notify(batch.level, batch.keys.length), catch: toFault }).pipe(
              Effect.catch(e => Effect.sync(() => self.#ui.status(`notification unavailable · ${String(e)}`))),
            )
          }
          if (retryAfterMs) yield* collect(retryAfterMs)
        })),
        Effect.catch(error => Effect.sync(() => self.#fail?.(error))),
      )
    Effect.runSync(FiberHandle.run(handle, collect(delayMs), { onlyIfMissing: true }))
  }
  async #drain(signal: AbortSignal) {
    const mail = parsePull(await this.#call('mailbox.pull', {}, false, signal))
    check(mail.station._tag === 'Firstmate' && String(mail.generation) === this.#connection.access.generation, 'STALE_LEASE')
    const ids = mail.queue.map(i => i.id)
    if (!ids.length || signal.aborted || !this.#ui.idle()) return
    let batchId
    try {
      const batch = parseBucket(await this.#call('mailbox.begin', { items: ids }, true, signal))
      batchId = batch.batchId
      const items = mail.queue.filter(i => batch.items.includes(i.id))
      if (signal.aborted) return
      const status = this.#ui.idle() ? await this.#ui.inject(batchId, items) : 'rejected'
      if (!signal.aborted) await this.#call('mailbox.outcome', { batchId, status }, true, signal)
    } catch (e) {
      if (!batchId && e instanceof Fault && ['BATCH_CHANGED', 'NOT_IDLE'].includes(e.code)) return
      if (batchId && !signal.aborted) await this.#call('mailbox.outcome', { batchId, status: 'unknown', reason: String(e) })
      throw e
    }
  }
  async close() {
    if (this.#closed) return
    this.#closed = true
    this.#online = false
    await Effect.runPromise(Scope.close(this.#scope, Exit.void))
    if (this.role === 'firstmate' && !this.#fatal) {
      try { await this.#call('lease.release') }
      catch (e) {
        if (!(e instanceof Fault && ['STALE_LEASE', 'UNBOUND', 'READ_ONLY', 'WIRE_UNAVAILABLE'].includes(e.code))) throw e
      }
    }
  }
}
