// North@3581870 projects/anchor/consumer.md#domain — no cwd, ambient Station or shared workspace state.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { ServerResponse } from 'node:http'
import { authority, type Scope } from '../core/authority.js'
import { Config } from '../core/model.js'
import { commit, query } from '../core/protocol.js'
import { companion } from '../core/transport.js'
import { SqliteStore } from '../storage/sqlite.js'
import { decode, Fault, Id, requireThat as check, type Call } from '../wire/schema.js'

export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
type Credentials = Pick<Scope, 'caller' | 'generation'>
type Stream = { response: ServerResponse; credentials: Credentials }
type Workspace = { db: SqliteStore; config: Config; streams: Set<Stream> }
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
function validDir(dir: string) {
  const st = lstatSync(dir)
  check(st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0, 'UNSAFE_DIRECTORY')
}
export class Workspaces {
  readonly #open = new Map<string, Workspace>()
  readonly daemonId = randomUUID()
  readonly runtime: string
  readonly operator: string
  readonly endpoint: string
  constructor(runtime: string, operator: string, endpoint: string) {
    this.runtime = runtime
    this.operator = operator
    this.endpoint = endpoint
  }
  #registration(name: string) { return join(this.runtime, `workspace-${digest(decode(Id)(name))}`) }
  #resolve(address: string, init = false) {
    const alias = address.startsWith('@')
    check(!init || !alias, 'ABSOLUTE_WORKSPACE_REQUIRED')
    const path = alias ? readFileSync(this.#registration(address.slice(1)), 'utf8') : address
    const root = rootOf(path, init)
    const dir = join(root, '.anchor')
    if (init && !existsSync(dir)) return { root, dir }
    validDir(dir)
    const file = join(dir, 'config.json')
    check(existsSync(file) && lstatSync(file).isFile(), 'NOT_INITIALIZED')
    const raw = readFileSync(file, 'utf8')
    let config: Config
    try { config = decode(Config)(JSON.parse(raw)) }
    catch (e) { throw new Fault('CORRUPT_CONFIG', `${file}: ${String(e).slice(0, 300)}`) }
    check(!alias || (root === path && config.name === address.slice(1)), 'WORKSPACE_MISMATCH')
    const cached = this.#open.get(root)
    if (cached) {
      check(JSON.stringify(cached.config) === JSON.stringify(config), 'CONFIG_CHANGED')
      return { root, dir, workspace: cached }
    }
    const workspace: Workspace = { db: new SqliteStore(dir, config.workspace, false), config, streams: new Set() }
    this.#open.set(root, workspace)
    return { root, dir, workspace }
  }
  #at(address: string) {
    const { workspace } = this.#resolve(address)
    check(workspace, 'NOT_INITIALIZED')
    return workspace
  }
  #scope(w: Workspace, auth: Credentials): Scope {
    return { ...auth, db: w.db, transport: companion(w.db), config: w.config, operator: this.operator,
      daemonId: this.daemonId, endpoint: this.endpoint, now: Date.now(), id: randomUUID }
  }
  #init(call: Extract<Call, { opId: string }>, caller: string, intent: string) {
    const { command, opId } = call
    check(command.verb === 'workspace.init' && caller === this.operator, 'USER_REQUIRED')
    const { root, dir, workspace } = this.#resolve(call.workspace, true)
    const registration = this.#registration(command.name)
    const registered = existsSync(registration)
    check(!registered || readFileSync(registration, 'utf8') === root, 'NAME_TAKEN')
    const config = workspace?.config ?? decode(Config)({ name: command.name, initId: opId, intent, workspace: randomUUID(),
      nudge: command.nudge ?? 'on', returns: command.returns ?? 'user' })
    check(config.initId === opId && config.intent === intent, 'ALREADY_INITIALIZED')
    const result = { workspace: config.workspace, name: config.name }
    if (!workspace) {
      mkdirSync(dir, { mode: 0o700 })
      const db = new SqliteStore(dir, config.workspace, true)
      try {
        db.transaction(() => db.remember(opId, { caller, intent, result }, 'main'))
        writeFileSync(join(dir, 'config.json'), JSON.stringify(config), { mode: 0o600, flag: 'wx', flush: true })
        this.#open.set(root, { db, config, streams: new Set() })
      } catch (e) { db.close(); throw e }
    }
    try {
      if (!registered) writeFileSync(registration, root, { mode: 0o600, flag: 'wx' })
    } catch (e) { return { ...result, repair: `Registration: ${String(e)}` } }
    return result
  }
  call(call: Call, auth: Credentials) {
    if (!('opId' in call)) return { state: 'read', result: query(this.#scope(this.#at(call.workspace), auth), call.command) }
    const { command, opId } = call
    const intent = digest(JSON.stringify(command))
    if (command.verb === 'workspace.init') return { state: 'committed', opId, result: this.#init(call, auth.caller, intent) }
    const w = this.#at(call.workspace)
    const scope = this.#scope(w, auth)
    const run = (failure?: string) => w.db.transaction(() => commit(scope, call, intent, failure))
    let outcome
    try { outcome = run() }
    catch (e) {
      if (command.verb !== 'report' || e instanceof Fault) throw e
      outcome = run(String(e))
    }
    if (outcome.changed) this.#hint(w)
    return { state: 'committed', opId, result: outcome.result }
  }
  subscribe(address: string, credentials: Credentials, response: ServerResponse) {
    const w = this.#at(address)
    authority(this.#scope(w, credentials))
    check(w.streams.size < 64, 'TOO_MANY_STREAMS')
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    const stream = { credentials, response }
    w.streams.add(stream)
    response.on('close', () => w.streams.delete(stream))
    response.write(`event: ready\ndata: ${JSON.stringify({ daemonId: this.daemonId })}\n\n`)
  }
  #hint(w: Workspace) {
    for (const { credentials, response } of w.streams) {
      try {
        authority(this.#scope(w, credentials))
        if (!response.write('event: change\ndata: {}\n\n')) response.destroy()
      } catch { response.destroy() }
    }
  }
  close() {
    for (const w of this.#open.values()) {
      for (const stream of w.streams) stream.response.destroy()
      w.db.close()
    }
    this.#open.clear()
  }
}
