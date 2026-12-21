// North@3581870 projects/anchor/architecture.md#wire — clients never open the workspace store.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { isAbsolute, join } from 'node:path'
import * as S from 'effect/Schema'
import * as Sse from 'effect/encoding/Sse'
import { Call, decode, Pull, requireThat as check, Response, StatusResult, version, type FaultCode } from '../wire/schema.js'

export type Access = { socketPath: string; secret?: string; generation?: string }
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export function assertPrivateDir(dir: string, code: FaultCode, create = false) {
  if (create && !existsSync(dir)) mkdirSync(dir, { mode: 0o700, recursive: true })
  const st = lstatSync(dir)
  check(st.isDirectory() && st.uid === process.getuid?.() && !(st.mode & 0o077), code)
  return dir
}
export function assertPrivateFile(file: string, code: FaultCode) {
  const st = lstatSync(file)
  check(st.isFile() && st.uid === process.getuid?.() && !(st.mode & 0o077), code)
  return st
}
export function readSecretFile(file: string, modeCode: FaultCode = 'INSECURE_KEY', formatCode: FaultCode = 'INVALID_KEY') {
  assertPrivateFile(file, modeCode)
  const value = readFileSync(file, 'utf8').trim()
  check(/^[0-9a-f]{64}$/.test(value), formatCode)
  return value
}
export function socketPathFor(runtime: string | undefined) {
  check(runtime && isAbsolute(runtime), 'PRIVATE_RUNTIME_REQUIRED')
  const socketPath = join(runtime, 'control.sock')
  check(Buffer.byteLength(socketPath) < 103, 'SOCKET_PATH_TOO_LONG')
  return socketPath
}
function open(access: Access, path: string, payload?: string, signal?: AbortSignal, timeoutMs?: number): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: access.socketPath, path, signal, method: payload ? 'POST' : 'GET', agent: false,
      headers: { ...(payload && { 'content-type': 'application/json' }),
        ...(access.secret && { authorization: `Bearer ${access.secret}` }),
        ...(access.generation && { 'x-anchor-generation': access.generation }) } }, resolve)
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('Endpoint timeout')))
    req.on('error', reject)
    req.end(payload)
  })
}
const parseResponse = decode(Response)
const parseCall = decode(Call)
const parsePull = decode(Pull)
const isStatus = S.is(StatusResult)
async function response(res: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of res) chunks.push(chunk)
  return parseResponse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}
export async function status(socketPath: string, signal?: AbortSignal) {
  const result = await response(await open({ socketPath }, `/v${version}/status`, undefined, signal, 5000))
  check(result.state === 'read' && isStatus(result.result), 'WIRE_VERSION')
  return result
}
export async function call(access: Access, input: unknown, signal?: AbortSignal): Promise<Response> {
  const body = parseCall(input)
  try {
    const slow = body.command.verb.startsWith('assignment.') || body.command.verb === 'track.retire'
    const result = await response(await open(access, `/v${version}/call`, JSON.stringify(body), signal, slow ? 90_000 : 5000))
    if (body.command.verb === 'mailbox.pull' && result.state === 'read') parsePull(result.result)
    if (result.state === 'unknown' && 'opId' in body) return { ...result, opId: body.opId }
    return result
  } catch (error) {
    return { state: 'unknown', code: 'WIRE_UNAVAILABLE', reason: String(error),
      ...('opId' in body && { opId: body.opId }) }
  }
}
export async function watch(access: Access, workspace: string, update: (value: Response) => void | Promise<void>, signal?: AbortSignal) {
  const res = await open(access, `/v${version}/changes?workspace=${encodeURIComponent(workspace)}`, undefined, signal)
  if (res.statusCode !== 200) { await update(await response(res)); return }
  // The event body is not a cursor. Subscribe first, then refresh once on ready and once per dirty batch.
  res.setEncoding('utf8')
  let dirty = false
  // @effect-diagnostics-next-line unstableApiUsage:off
  const parser = Sse.makeParser(event => {
    if (event._tag === 'Event' && (event.event === 'ready' || event.event === 'change')) dirty = true
  }, { maxEventSize: 64 * 1024 })
  for await (const part of res) {
    const err = parser.feed(part)
    if (err) throw err
    if (!dirty) continue
    dirty = false
    const snapshot = await call(access, { workspace, command: { verb: 'view' } }, signal)
    await update(snapshot)
    if (snapshot.state !== 'read') break
  }
  throw new Error('Subscription closed; resubscribe and reconcile')
}
