// North@3581870 architecture#client, wake#nudge. No session identity or receipt is inferred from SSE.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import * as S from 'effect/Schema'
import { decode, Fault, Generation, Id, Pull, requireThat as check, type Item, type Response } from '../wire/schema.js'
import { invoke, type Connection } from '../client/tools.js'
import { watch } from '../client/wire.js'

const lease = decode(S.Struct({ role: S.Literals(['firstmate', 'observer']), generation: Generation }))
const nudge = decode(S.Struct({ batch: S.NullOr(S.Struct({ level: S.Literals(['request', 'done']), keys: S.Array(Id) })),
  retryAfterMs: S.optionalKey(Generation) }))
export interface Surface {
  idle(): boolean
  status(state: string): void
  notify(level: string, count: number): void
  inject(batchId: string, items: readonly Item[]): Promise<'accepted' | 'unknown'>
}
function value(result: Response) {
  if (result.state === 'committed' || result.state === 'read') return result.result
  throw new Fault(result.code, `${result.reason}${result.opId ? ` (${result.opId})` : ''}`)
}
export async function connect(operator: Connection, session: string, surface: Surface, takeover?: number) {
  const secret = randomBytes(32).toString('hex')
  const claim = createHash('sha256').update(secret).digest('hex')
  const opId = randomUUID()
  let reply = await invoke(operator, 'lease.acquire', { claim, session, host: 'pi', holder: randomUUID(), opId,
    ...(takeover !== undefined && { takeover }) }, true)
  if (reply.state === 'unknown') {
    const lookup = await invoke(operator, 'operation.get', { id: opId }, false)
    if (lookup.state === 'read' && lookup.result && typeof lookup.result === 'object' && 'result' in lookup.result)
      reply = { state: 'committed', opId, result: lookup.result.result }
  }
  const { role, generation } = lease(value(reply))
  // Do not retain the operator connection in any tool or subscription.
  return new Firstmate({ workspace: operator.workspace, access: { socketPath: operator.access.socketPath,
    secret, generation: String(generation) } }, role, surface)
}
export class Firstmate {
  readonly #connection: Connection
  readonly #ui: Surface
  readonly role: 'firstmate' | 'observer'
  readonly #stop = new AbortController()
  readonly #renew: NodeJS.Timeout | undefined
  #retry: NodeJS.Timeout | undefined
  #nudge: NodeJS.Timeout | undefined
  #seq = 0
  #epoch = 0
  #online = false
  #state = ''
  constructor(connection: Connection, role: 'firstmate' | 'observer', ui: Surface) {
    this.#connection = connection
    this.#ui = ui
    this.role = role
    this.#subscribe()
    if (role === 'firstmate') this.#renew = setInterval(() => this.pulse(), 15_000).unref()
  }
  current(write: boolean) {
    check(!write || (this.#online && this.role === 'firstmate'), 'NOT_ACTIVE')
    check(!this.#stop.signal.aborted, 'DISCONNECTED')
    return this.#connection
  }
  async #call(verb: string, fields = {}, write = true) {
    return value(await invoke(this.#connection, verb, fields, write))
  }
  #live(epoch: number) { return epoch === this.#epoch && !this.#stop.signal.aborted }
  async #heartbeat() {
    const state = this.#ui.idle() ? 'idle' : 'busy'
    const seq = ++this.#seq
    await this.#call('heartbeat', { seq, state })
    if (seq === this.#seq) this.#state = state
  }
  pulse() {
    if (this.#online && this.role === 'firstmate') {
      const epoch = this.#epoch
      void this.#heartbeat().catch(e => this.#failed(epoch, e))
    }
  }
  #subscription: AbortController | undefined
  #failed(epoch: number, error: unknown) {
    if (!this.#live(epoch)) return
    this.#online = false
    this.#epoch++
    this.#subscription?.abort()
    clearTimeout(this.#nudge)
    this.#nudge = undefined
    this.#ui.status(`stale · ${String(error)}`)
    if (error instanceof Fault && ['STALE_LEASE', 'UNBOUND', 'READ_ONLY'].includes(error.code)) {
      clearInterval(this.#renew)
      this.#stop.abort()
      return
    }
    this.#retry = setTimeout(() => this.#subscribe(), 400).unref()
  }
  #subscribe() {
    const epoch = ++this.#epoch
    const controller = new AbortController()
    this.#subscription = controller
    const { workspace, access } = this.#connection
    void watch(access, workspace, async snapshot => {
      if (!this.#live(epoch)) return
      const view = value(snapshot)
      check(view && typeof view === 'object' && 'role' in view && view.role === this.role &&
        'inbox' in view && Array.isArray(view.inbox) && 'now' in view && Array.isArray(view.now), 'BAD_SNAPSHOT')
      if (this.role === 'firstmate' && !this.#online) {
        await this.#call('nudge.calibrate')
        await this.#heartbeat()
      }
      if (!this.#live(epoch)) return
      this.#online = true
      this.#ui.status(`${this.role} · Inbox ${view.inbox.length} · Now ${view.now.length}`)
      if (this.role !== 'firstmate') return
      this.#schedule(epoch, 210)
      if (this.#state === 'idle' && this.#ui.idle()) await this.#drain(epoch)
    }, controller.signal).catch(e => this.#failed(epoch, e))
  }
  #schedule(epoch: number, delay: number) {
    if (this.#nudge || !this.#live(epoch)) return
    this.#nudge = setTimeout(() => {
      this.#nudge = undefined
      void this.#call('nudge.collect').then(result => {
        if (!this.#live(epoch)) return
        const { batch, retryAfterMs } = nudge(result)
        if (retryAfterMs) this.#schedule(epoch, retryAfterMs)
        if (batch) {
          try { this.#ui.notify(batch.level, batch.keys.length) }
          catch (e) { this.#ui.status(`notification unavailable · ${String(e)}`) }
        }
      }).catch(e => this.#failed(epoch, e))
    }, delay).unref()
  }
  async #drain(epoch: number) {
    const mail = decode(Pull)(await this.#call('mailbox.pull', {}, false))
    check(mail.station._tag === 'Firstmate' && String(mail.generation) === this.#connection.access.generation, 'STALE_LEASE')
    const ids = mail.queue.map(i => i.id)
    if (!ids.length || !this.#live(epoch) || !this.#ui.idle()) return
    let batchId
    try {
      const result = await this.#call('mailbox.begin', { items: ids })
      const batch = decode(S.Struct({ batchId: Id, items: S.Array(Id) }))(result)
      batchId = batch.batchId
      const items = mail.queue.filter(i => batch.items.includes(i.id))
      if (!this.#live(epoch)) return
      const status = this.#ui.idle() ? await this.#ui.inject(batchId, items) : 'rejected'
      if (this.#live(epoch)) await this.#call('mailbox.outcome', { batchId, status })
    } catch (e) {
      if (!batchId && e instanceof Fault && ['BATCH_CHANGED', 'NOT_IDLE'].includes(e.code)) return
      if (batchId && this.#live(epoch)) await this.#call('mailbox.outcome', { batchId, status: 'unknown', reason: String(e) })
      throw e
    }
  }
  async close() {
    if (this.#stop.signal.aborted) return
    this.#stop.abort()
    this.#online = false
    this.#subscription?.abort()
    clearInterval(this.#renew)
    clearTimeout(this.#retry)
    clearTimeout(this.#nudge)
    if (this.role === 'firstmate') await this.#call('lease.release')
  }
}
