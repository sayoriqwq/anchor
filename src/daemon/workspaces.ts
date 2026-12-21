// North@3581870 projects/anchor/consumer.md#domain — no cwd, ambient Station or shared workspace state.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as PubSub from 'effect/PubSub'
import * as Scope from 'effect/Scope'
import { authority, type Scope as CoreScope } from '../core/authority.js'
import { Config } from '../core/model.js'
import { commit, query } from '../core/protocol.js'
import { companion, mailbox, type Managed } from '../core/transport.js'
import { Fleet, lifecycle } from './fleet.js'
import { SqliteStore } from '../storage/sqlite.js'
import { decode, fault, Fault, Id, requireThat as check, TellResult, type Call, type FaultCode } from '../wire/schema.js'

const parseId = decode(Id)
const parseConfig = decode(Config)
const parseTellResult = decode(TellResult)
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export function assertPrivateDir(dir: string, code: FaultCode, create = false) {
  if (create && !existsSync(dir)) mkdirSync(dir, { mode: 0o700, recursive: true })
  const st = lstatSync(dir)
  check(st.isDirectory() && st.uid === process.getuid?.() && !(st.mode & 0o077), code)
  return dir
}
export function readSecretFile(file: string, modeCode: FaultCode, formatCode: FaultCode) {
  const st = lstatSync(file)
  check(st.isFile() && st.uid === process.getuid?.() && !(st.mode & 0o077), modeCode)
  const secret = readFileSync(file, 'utf8').trim()
  check(/^[0-9a-f]{64}$/.test(secret), formatCode)
  return secret
}
export type Credentials = Pick<CoreScope, 'caller' | 'generation'>
export interface Subscription {
  readonly daemonId: string
  readonly changes: PubSub.PubSub<void>
  authorized(): boolean
  release(): void
}
type Workspace = { db: SqliteStore; config: Config; changes: PubSub.PubSub<void>; subscribers: number; fleet: Fleet }
export type Drivers = (root: string, endpoint: string) => Managed
function rootOf(path: string, init: boolean) {
  check(isAbsolute(path), 'ABSOLUTE_WORKSPACE_REQUIRED')
  let root = realpathSync(path)
  check(lstatSync(root).isDirectory(), 'NOT_DIRECTORY')
  if (init) return root
  while (!existsSync(join(root, '.anchor'))) {
    check(dirname(root) !== root, 'NOT_INITIALIZED')
    root = dirname(root)
  }
  return root
}
export class Workspaces {
  readonly #scope = Scope.makeUnsafe()
  readonly #open = new Map<string, Workspace>()
  readonly daemonId = randomUUID()
  readonly runtime: string
  readonly operator: string
  readonly endpoint: string
  readonly #drivers: Drivers | undefined
  #sealed = false
  constructor(runtime: string, operator: string, endpoint: string, drivers?: Drivers) {
    this.#drivers = drivers
    this.runtime = runtime
    this.operator = operator
    this.endpoint = endpoint
  }
  #register(root: string, config: Config, db: SqliteStore) {
    const wsScope = Scope.forkUnsafe(this.#scope)
    Effect.runSync(Scope.addFinalizer(wsScope, Effect.sync(() => db.close())))
    const changes = Effect.runSync(PubSub.sliding<void>(1))
    const workspace: Workspace = { db, config, changes, subscribers: 0, fleet: new Fleet(wsScope, db,
      (auth = { caller: '', generation: undefined }) => this.#scopeOf(workspace, auth),
      this.#drivers?.(root, this.endpoint), () => this.#hint(workspace)) }
    Effect.runSync(Scope.addFinalizer(wsScope, Effect.tryPromise({
      try: () => workspace.fleet.close(),
      catch: e => fault('HOST_FAILURE', String(e)),
    }).pipe(
      Effect.catch(e => Effect.sync(() => console.error(String(e)))),
    )))
    Effect.runSync(Scope.addFinalizer(wsScope, PubSub.shutdown(changes)))
    try {
      workspace.fleet.recover()
      this.#open.set(root, workspace)
      return workspace
    } catch (error) {
      Effect.runFork(Scope.close(wsScope, Exit.void))
      throw error
    }
  }
  #registration(name: string) { return join(this.runtime, `workspace-${digest(parseId(name))}`) }
  #resolve(address: string, init = false) {
    check(!this.#sealed, 'DISCONNECTED')
    const alias = address.startsWith('@')
    check(!init || !alias, 'ABSOLUTE_WORKSPACE_REQUIRED')
    const path = alias ? readFileSync(this.#registration(address.slice(1)), 'utf8') : address
    const root = rootOf(path, init)
    const dir = join(root, '.anchor')
    if (init && !existsSync(dir)) return { root, dir }
    assertPrivateDir(dir, 'UNSAFE_DIRECTORY')
    const file = join(dir, 'config.json')
    check(existsSync(file) && lstatSync(file).isFile(), 'NOT_INITIALIZED')
    const raw = readFileSync(file, 'utf8')
    let config: Config
    try { config = parseConfig(JSON.parse(raw)) }
    catch (e) { throw fault('CORRUPT_CONFIG', `${file}: ${String(e).slice(0, 300)}`) }
    check(!alias || (root === path && config.name === address.slice(1)), 'WORKSPACE_MISMATCH')
    const cached = this.#open.get(root)
    if (cached) {
      check(JSON.stringify(cached.config) === JSON.stringify(config), 'CONFIG_CHANGED')
      return { root, dir, workspace: cached }
    }
    const db = new SqliteStore(dir, config.workspace, false)
    return { root, dir, workspace: this.#register(root, config, db) }
  }
  #at(address: string) {
    const { workspace } = this.#resolve(address)
    check(workspace, 'NOT_INITIALIZED')
    return workspace
  }
  #scopeOf(w: Workspace, auth: Credentials): CoreScope {
    return { ...auth, db: w.db, companion: companion(w.db), mailbox: mailbox(w.db), config: w.config, operator: this.operator,
      daemonId: this.daemonId, endpoint: this.endpoint, now: Date.now(), id: randomUUID }
  }
  #init(call: Extract<Call, { opId: string }>, caller: string, intent: string) {
    const { command, opId } = call
    check(command.verb === 'workspace.init' && caller === this.operator, 'USER_REQUIRED')
    const { root, dir, workspace } = this.#resolve(call.workspace, true)
    const registration = this.#registration(command.name)
    const registered = existsSync(registration)
    check(!registered || readFileSync(registration, 'utf8') === root, 'NAME_TAKEN')
    const config = workspace?.config ?? parseConfig({ name: command.name, initId: opId, intent, workspace: randomUUID(),
      nudge: command.nudge ?? 'on', returns: command.returns ?? 'user' })
    check(config.initId === opId && config.intent === intent, 'ALREADY_INITIALIZED')
    const result = { workspace: config.workspace, name: config.name }
    if (!workspace) {
      mkdirSync(dir, { mode: 0o700 })
      const db = new SqliteStore(dir, config.workspace, true)
      let registeredWs = false
      try {
        db.transaction(() => db.remember(opId, { caller, intent, result }, 'main'))
        writeFileSync(join(dir, 'config.json'), JSON.stringify(config), { mode: 0o600, flag: 'wx', flush: true })
        registeredWs = true
        this.#register(root, config, db)
      } catch (e) { if (!registeredWs) db.close(); throw e }
    }
    try {
      if (!registered) writeFileSync(registration, root, { mode: 0o600, flag: 'wx' })
    } catch (e) { return { ...result, repair: `Registration: ${String(e)}` } }
    return result
  }
  async call(call: Call, auth: Credentials) {
    if (!('opId' in call)) return { state: 'read', result: query(this.#scopeOf(this.#at(call.workspace), auth), call.command) }
    const { command, opId } = call
    const intent = digest(JSON.stringify(command))
    if (command.verb === 'workspace.init') return { state: 'committed', opId, result: this.#init(call, auth.caller, intent) }
    const w = this.#at(call.workspace)
    const trackId = lifecycle(command)
    if (trackId) {
      const result = await w.fleet.run(trackId, call, intent, auth)
      try {
        const followUp = w.db.get('followups', opId)
        return { state: 'committed', opId, result: followUp && result && typeof result === 'object' ? { ...result, followUp } : result }
      } catch (e) { throw fault('COMMIT_UNKNOWN', `Reconcile ${opId}: ${String(e)}`) }
    }
    const scope = this.#scopeOf(w, auth)
    const run = (failure?: string) => w.db.transaction(() => commit(scope, call, intent, failure))
    let outcome
    try { outcome = run() }
    catch (e) {
      if (command.verb !== 'report' || e instanceof Fault) throw e
      outcome = run(String(e))
    }
    if (outcome.changed) {
      this.#hint(w)
      // Delivery is a post-commit action. A probe failure cannot turn the durable write into a rejection.
      try {
        if (command.verb === 'tell' || command.verb === 'pending.resolve' || command.verb === 'accept') {
          w.fleet.kick(command.trackId)
          if (command.verb === 'tell' && command.mode === 'steer') {
            w.fleet.addressSteer(command.trackId, [parseTellResult(outcome.result).item])
          }
        }
        if (command.verb === 'mailbox.retry') {
          const b = w.db.get('batches', command.batchId)
          if (b?.station._tag === 'Mate') {
            w.fleet.kick(b.station.trackId)
            if (b.mode === 'steer') w.fleet.addressSteer(b.station.trackId, b.items)
          }
        }
      } catch (e) { throw fault('COMMIT_UNKNOWN', `Reconcile ${opId}: ${String(e)}`) }
    }
    return { state: 'committed', opId, result: outcome.result }
  }
  subscribe(address: string, credentials: Credentials): Subscription {
    const w = this.#at(address)
    const checkAuth = () => { authority(this.#scopeOf(w, credentials)) }
    checkAuth()
    check(w.subscribers < 64, 'TOO_MANY_STREAMS')
    w.subscribers++
    let released = false
    return {
      daemonId: this.daemonId,
      changes: w.changes,
      authorized() {
        try { checkAuth(); return true } catch { return false }
      },
      release() {
        if (released) return
        released = true
        w.subscribers = Math.max(0, w.subscribers - 1)
      },
    }
  }
  #hint(w: Workspace) {
    Effect.runSync(PubSub.publish(w.changes, undefined))
  }
  async tryStop() {
    const fleets = [...this.#open.values()].map(w => w.fleet)
    const checks = await Promise.all(fleets.map(f => f.probeStop()))
    if (this.#sealed || this.#open.size !== fleets.length || checks.some(valid => !valid())) return false
    // Seal all lanes in one synchronous step. A refused stop leaves every workspace usable.
    this.#sealed = true
    for (const fleet of fleets) fleet.seal()
    return true
  }
  async close() {
    this.#open.clear()
    await Effect.runPromise(Scope.close(this.#scope, Exit.void))
  }
}
