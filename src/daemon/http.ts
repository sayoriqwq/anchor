// North@3581870 projects/anchor/architecture.md#wire — no event submission or ambient identity.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import * as Effect from 'effect/Effect'
import * as S from 'effect/Schema'
import { anonymous } from '../core/protocol.js'
import { Call, decode, Fault, requireThat as check, version } from '../wire/schema.js'
import { digest, type Workspaces } from './workspaces.js'

const parse = decode(Call)
function credentials(req: IncomingMessage) {
  const auth = req.headers.authorization
  const gen = req.headers['x-anchor-generation']
  check(!auth || /^Bearer [0-9a-f]{64}$/.test(auth), 'INVALID_CREDENTIAL')
  check(gen === undefined || (typeof gen === 'string' && /^[1-9]\d*$/.test(gen) && Number.isSafeInteger(Number(gen))), 'INVALID_GENERATION')
  return { caller: auth ? digest(auth.slice(7)) : anonymous, generation: gen ? Number(gen) : undefined }
}
function send(res: ServerResponse, status: number, value: unknown) {
  if (res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}
async function body(req: IncomingMessage) {
  check(req.headers['content-type']?.split(';')[0] === 'application/json', 'JSON_REQUIRED')
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req) {
    size += part.length
    check(size <= 262144, 'TOO_LARGE')
    chunks.push(part)
  }
  return parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}
export function http(workspaces: Workspaces) {
  async function dispatch(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    check(url.pathname.startsWith(`/v${version}/`), 'WIRE_VERSION')
    if (req.method === 'GET' && url.pathname === '/v1/status') {
      return send(res, 200, { state: 'read', result: { wire: version, daemonId: workspaces.daemonId, pid: process.pid } })
    }
    if (req.method === 'GET' && url.pathname === '/v1/changes') {
      return workspaces.subscribe(url.searchParams.get('workspace') ?? '', credentials(req), res)
    }
    check(req.method === 'POST' && url.pathname === '/v1/call', 'NO_ROUTE')
    const call = await body(req)
    const auth = call.command.verb === 'notice.emit' ? { caller: anonymous, generation: undefined } : credentials(req)
    return send(res, 200, await workspaces.call(call, auth))
  }
  return createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    const request = Effect.tryPromise({ try: () => dispatch(req, res),
      catch: cause => ({ _tag: 'RequestFailure' as const, cause }) })
    void Effect.runPromise(Effect.match(request, {
      onSuccess: () => undefined,
      onFailure: ({ cause: error }) => {
        if (res.headersSent) return res.destroy()
        if (S.isSchemaError(error) || error instanceof SyntaxError)
          return send(res, 400, { state: 'rejected', code: 'INVALID_SCHEMA', reason: 'Invalid JSON or command fields' })
        const fault = error instanceof Fault ? error : new Fault('STORAGE', String(error))
        const unknown = fault.code === 'COMMIT_UNKNOWN'
        return send(res, unknown ? 500 : 409, { state: unknown ? 'unknown' : 'rejected', code: fault.code, reason: fault.message })
      },
    }))
  })
}
