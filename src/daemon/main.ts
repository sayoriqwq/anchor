// North@3581870 projects/anchor/architecture.md#daemon — locks outlive the listener and all workspace handles.
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import * as Effect from 'effect/Effect'
import { exclusive } from '../storage/sqlite.js'
import { configured } from '../managed/drivers.js'
import { requireThat as check } from '../wire/schema.js'
import { http } from './http.js'
import { assertPrivateDir, digest, readSecretFile, Workspaces } from './workspaces.js'

process.umask(0o077)
function privateRoot() {
  const path = process.env.ANCHOR_RUNTIME || join(homedir(), '.local', 'state', 'anchor')
  check(isAbsolute(path), 'PRIVATE_RUNTIME_REQUIRED')
  return realpathSync(assertPrivateDir(path, 'UNSAFE_RUNTIME', true))
}
function operator(root: string) {
  const file = join(root, 'operator.key')
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
  return digest(readSecretFile(file, 'INSECURE_OPERATOR_KEY', 'INVALID_OPERATOR_KEY'))
}
function identity(file: string) {
  const st = lstatSync(file, { bigint: true })
  check(st.isSocket() && Number(st.uid) === process.getuid?.(), 'FOREIGN_SOCKET')
  return `${st.dev}:${st.ino}`
}
async function recover(socket: string, marker: string) {
  if (!existsSync(socket)) return
  const owned = readFileSync(marker, 'utf8')
  check(identity(socket) === owned, 'FOREIGN_SOCKET')
  const refused = await new Promise<boolean>(resolve => {
    const probe = createConnection(socket)
    probe.once('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'ECONNREFUSED'))
    const live = () => { probe.destroy(); resolve(false) }
    probe.once('connect', live).setTimeout(1000, live)
  })
  check(refused && identity(socket) === owned, 'SOCKET_BUSY')
  unlinkSync(socket)
}
const program = Effect.scoped(Effect.gen(function* () {
  const root = privateRoot()
  const endpoint = join(root, 'control.sock')
  const marker = join(root, 'socket.owner')
  check(Buffer.byteLength(endpoint) < 103, 'SOCKET_PATH_TOO_LONG')
  yield* Effect.acquireRelease(Effect.sync(() => exclusive(join(root, 'daemon.lock.sqlite'))), close => Effect.sync(close))
  yield* Effect.promise(() => recover(endpoint, marker))
  const driver = configured(root)
  const workspaces = yield* Effect.acquireRelease(
    Effect.sync(() => new Workspaces(root, operator(root), endpoint, driver)), ws => Effect.promise(() => ws.close()))
  const server = http(workspaces)
  yield* Effect.acquireRelease(Effect.callback<void, Error>(resume => {
    const onError = (err: Error) => resume(Effect.fail(err))
    server.once('error', onError)
    server.listen(endpoint, () => { server.off('error', onError); resume(Effect.void) })
  }), () => Effect.promise(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
  chmodSync(endpoint, 0o600)
  writeFileSync(marker, identity(endpoint), { mode: 0o600, flush: true })
  yield* Effect.callback<void>(resume => {
    let checking = false
    function stop() {
      if (checking) return
      checking = true
      void workspaces.tryStop().then(ready => {
        if (!ready) { console.error('Stop deferred: check managed presence and AGY registration, then retry'); return }
        process.off('SIGTERM', stop)
        process.off('SIGINT', stop)
        resume(Effect.void)
      }).catch(error => console.error(String(error))).finally(() => { checking = false })
    }
    process.on('SIGTERM', stop)
    process.on('SIGINT', stop)
    return Effect.sync(() => {
      process.off('SIGTERM', stop)
      process.off('SIGINT', stop)
    })
  })
}))
Effect.runPromise(program).catch(error => { console.error(String(error)); process.exitCode = 1 })
