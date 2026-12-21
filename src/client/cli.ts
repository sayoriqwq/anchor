import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import * as S from 'effect/Schema'
import { fault, Fault, Read, requireThat as check, type Response } from '../wire/schema.js'
import { start } from './start.js'
import { formatViewLines } from './view.js'
import { call, digest, readSecretFile, socketPathFor, status, watch, type Access } from './wire.js'

const isRead = S.is(Read)
const isBlocked = S.is(S.Struct({ status: S.Literal('blocked') }))
function print(response: Response, pretty = false) {
  if (pretty && response.state === 'read') console.log(formatViewLines(response.result).join('\n'))
  else console.log(JSON.stringify(response))
  if (response.state === 'unknown' || response.state === 'rejected') process.exitCode = 1
  if (response.state === 'committed' && isBlocked(response.result)) process.exitCode = 2
}
async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    workspace: { type: 'string', short: 'w' }, op: { type: 'string' },
    pretty: { type: 'boolean', short: 'p' }, help: { type: 'boolean', short: 'h' },
  } })
  const verb = positionals.join('.')
  if (values.help || !verb) {
    console.log('anchor daemon start|status  ·  anchor key  ·  anchor -w ROOT [--op ID] [--pretty] GROUP VERB < fields.json\n' +
      'Private ANCHOR_RUNTIME required. ANCHOR_AUTH_FILE and ANCHOR_GENERATION select an explicit binding.\n' +
      'Use `anchor -w ROOT view --pretty` for readable Inbox/Now, `anchor -w ROOT watch` to stream updates.')
    return
  }
  const file = process.env.ANCHOR_AUTH_FILE
  if (verb === 'key') {
    check(file, 'AUTH_FILE_REQUIRED')
    writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
    print({ state: 'read', result: { claim: digest(readSecretFile(file)) } })
    return
  }
  const runtime = process.env.ANCHOR_RUNTIME
  const socketPath = socketPathFor(runtime)
  if (verb === 'daemon.status') return print(await status(socketPath))
  if (verb === 'daemon.start') return print(await start(runtime!))
  const path = values.workspace ?? process.env.ANCHOR_WORKSPACE
  check(path, 'WORKSPACE_REQUIRED')
  const workspace = path.startsWith('@') ? path : resolve(path)
  const generation = process.env.ANCHOR_GENERATION
  const access: Access = verb === 'notice.emit' ? { socketPath } : { socketPath,
    ...(file && { secret: readSecretFile(file) }), ...(generation && { generation }) }
  if (verb === 'watch') return watch(access, workspace, r => print(r, !!values.pretty))
  const text = process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim()
  const fields: unknown = text ? JSON.parse(text) : {}
  check(fields && typeof fields === 'object' && !Array.isArray(fields) && !('verb' in fields), 'INVALID_FIELDS')
  const command = verb === 'notice.emit' ? { verb, notice: fields } : { verb, ...fields }
  const read = isRead(command)
  check(!read || !values.op, 'READ_ONLY')
  const input = { workspace, command, ...(!read && { opId: values.op ?? randomUUID() }) }
  print(await call(access, input), !!values.pretty && verb === 'view')
}
main().catch(error => {
  const err = error instanceof Fault ? error : S.isSchemaError(error) || error instanceof SyntaxError
    ? fault('INVALID_SCHEMA', 'Invalid JSON or command fields') : fault('CLIENT_ERROR', String(error))
  print({ state: 'rejected', code: err.code, reason: err.message })
})
