// North@3581870 projects/anchor/architecture.md#wire — clients never open the workspace store.
import { request, type IncomingMessage } from 'node:http'
import { Call, decode, Pull, requireThat as check, Response, version } from '../wire/schema.js'

export type Access = { socketPath: string; secret?: string; generation?: string }
function open(access: Access, path: string, payload?: string, signal?: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: access.socketPath, path, signal, method: payload ? 'POST' : 'GET', agent: false,
      headers: { ...(payload && { 'content-type': 'application/json' }),
        ...(access.secret && { authorization: `Bearer ${access.secret}` }),
        ...(access.generation && { 'x-anchor-generation': access.generation }) } }, resolve)
    req.setTimeout(5000, () => req.destroy(new Error('Endpoint timeout')))
    req.on('error', reject)
    req.end(payload)
  })
}
const parse = decode(Response)
async function response(res: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of res) chunks.push(chunk)
  return parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}
export async function status(socketPath: string) {
  const result = await response(await open({ socketPath }, `/v${version}/status`))
  check(result.state === 'read' && result.result && typeof result.result === 'object' && 'wire' in result.result &&
    result.result.wire === version, 'WIRE_VERSION')
  return result
}
export async function call(access: Access, input: unknown): Promise<Response> {
  const body = decode(Call)(input)
  try {
    const result = await response(await open(access, `/v${version}/call`, JSON.stringify(body)))
    if (body.command.verb === 'mailbox.pull' && result.state === 'read') decode(Pull)(result.result)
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
  res.setTimeout(0)
  // The event body is not a cursor. Subscribe first, then refresh once on ready and once per dirty batch.
  res.setEncoding('utf8')
  let buffer = ''
  for await (const part of res) {
    buffer += part
    const end = buffer.lastIndexOf('\n\n')
    if (end < 0) continue
    buffer = buffer.slice(end + 2)
    const snapshot = await call(access, { workspace, command: { verb: 'view' } })
    await update(snapshot)
    if (snapshot.state !== 'read') break
  }
  throw new Error('Subscription closed; resubscribe and reconcile')
}
