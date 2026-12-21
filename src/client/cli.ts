import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import * as S from 'effect/Schema'
import { Fault, Read, requireThat as check, type Response } from '../wire/schema.js'
import { start } from './start.js'
import { call, status, watch, type Access } from './wire.js'

function print(response: Response) {
  console.log(JSON.stringify(response))
  if (response.state === 'unknown' || response.state === 'rejected') process.exitCode = 1
  if (response.state === 'committed' && response.result && typeof response.result === 'object' &&
      'status' in response.result && response.result.status === 'blocked') process.exitCode = 2
}
function secret(file: string) {
  const st = lstatSync(file)
  check(st.isFile() && st.uid === process.getuid?.() && !(st.mode & 0o077), 'INSECURE_KEY')
  const value = readFileSync(file, 'utf8').trim()
  check(/^[0-9a-f]{64}$/.test(value), 'INVALID_KEY')
  return value
}
async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    workspace: { type: 'string', short: 'w' }, op: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } })
  const verb = positionals.join('.')
  if (values.help || !verb) {
    console.log('anchor daemon start|status  ·  anchor key  ·  anchor -w ROOT [--op ID] GROUP VERB < fields.json\n' +
      'Private ANCHOR_RUNTIME required. ANCHOR_AUTH_FILE and ANCHOR_GENERATION select an explicit binding.')
    return
  }
  const file = process.env.ANCHOR_AUTH_FILE
  if (verb === 'key') {
    check(file, 'AUTH_FILE_REQUIRED')
    writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
    print({ state: 'read', result: { claim: createHash('sha256').update(secret(file)).digest('hex') } })
    return
  }
  const runtime = process.env.ANCHOR_RUNTIME
  check(runtime && isAbsolute(runtime), 'PRIVATE_RUNTIME_REQUIRED')
  const socketPath = join(runtime, 'control.sock')
  check(Buffer.byteLength(socketPath) < 103, 'SOCKET_PATH_TOO_LONG')
  if (verb === 'daemon.status') return print(await status(socketPath))
  if (verb === 'daemon.start') return print(await start(runtime))
  const path = values.workspace ?? process.env.ANCHOR_WORKSPACE
  check(path, 'WORKSPACE_REQUIRED')
  const workspace = path.startsWith('@') ? path : resolve(path)
  const generation = process.env.ANCHOR_GENERATION
  const access: Access = verb === 'notice.emit' ? { socketPath } : { socketPath,
    ...(file && { secret: secret(file) }), ...(generation && { generation }) }
  if (verb === 'watch') return watch(access, workspace, print)
  const text = process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim()
  const fields: unknown = text ? JSON.parse(text) : {}
  check(fields && typeof fields === 'object' && !Array.isArray(fields) && !('verb' in fields), 'INVALID_FIELDS')
  const command = verb === 'notice.emit' ? { verb, notice: fields } : { verb, ...fields }
  const read = S.is(Read)(command)
  check(!read || !values.op, 'READ_ONLY')
  const input = { workspace, command, ...(!read && { opId: values.op ?? randomUUID() }) }
  if (verb === 'tell') {
    const result = await call(access, { workspace, command: { verb: 'identity' } })
    if (result.state !== 'read') return print(result)
    const who = result.result
    check(who && typeof who === 'object' && 'station' in who && who.station && typeof who.station === 'object' &&
      '_tag' in who.station && who.station._tag === 'Firstmate', 'VERTICAL_ONLY')
  }
  print(await call(access, input))
}
main().catch(error => {
  const fault = error instanceof Fault ? error : S.isSchemaError(error) || error instanceof SyntaxError
    ? new Fault('INVALID_SCHEMA', 'Invalid JSON or command fields') : new Fault('CLIENT_ERROR', String(error))
  print({ state: 'rejected', code: fault.code, reason: fault.message })
})
