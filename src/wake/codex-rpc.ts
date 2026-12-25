import type { Duration } from 'effect'
import type { Socket } from 'node:net'
import { Buffer } from 'node:buffer'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash, randomBytes } from 'node:crypto'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { realpathSync } from 'node:fs'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { request as httpRequest } from 'node:http'
import { Effect, Option, Predicate, Schema, String as Str } from 'effect'

const WS_ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_WS_FRAME_BYTES = 64 * 1024 * 1024

export class CodexRpcError extends Schema.TaggedError<CodexRpcError, { readonly brand: unique symbol }>()(
  'CodexRpcError',
  {
    kind: Schema.Literals([
      'ConnectFailed',
      'Disconnected',
      'Timeout',
      'RpcError',
      'ProtocolError',
    ]),
    message: Schema.String,
    code: Schema.optionalKey(Schema.String),
    rpcCode: Schema.optionalKey(Schema.Finite),
  },
) {}

export interface CodexRpcSession {
  readonly threadStart: (input: {
    readonly cwd: string
    readonly model?: string | undefined
    readonly developerInstructions: string
  }) => Effect.Effect<{ readonly threadId: string }, CodexRpcError>
  readonly threadNameSet: (input: {
    readonly threadId: string
    readonly name: string
  }) => Effect.Effect<void, CodexRpcError>
  readonly threadQueueAdd: (input: {
    readonly threadId: string
    readonly clientUserMessageId: string
    readonly text: string
  }) => Effect.Effect<{ readonly queueId: string }, CodexRpcError>
  readonly threadResume: (input: {
    readonly threadId: string
    readonly cwd?: string | undefined
    readonly developerInstructions: string
  }) => Effect.Effect<void, CodexRpcError>
  readonly threadDelete: (input: {
    readonly threadId: string
  }) => Effect.Effect<void, CodexRpcError>
}

export type CodexRpcConnector = <A, E>(
  socketPath: string,
  use: (session: CodexRpcSession) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | CodexRpcError>

const JsonRpcErrorPayloadSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.Finite),
  message: Schema.optionalKey(Schema.String),
})

const JsonRpcResponseSchema = Schema.Struct({
  id: Schema.Finite,
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(JsonRpcErrorPayloadSchema),
})

const decodeJsonRpcResponseOption = Schema.decodeUnknownOption(Schema.fromJsonString(JsonRpcResponseSchema))
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const ThreadStartResultSchema = Schema.Struct({
  thread: Schema.Struct({
    id: Schema.String,
  }),
})

const ThreadQueueAddResultSchema = Schema.Struct({
  queuedSubmission: Schema.Struct({
    id: Schema.String,
  }),
})

const decodeThreadStartResult = Schema.decodeUnknownEffect(ThreadStartResultSchema)
const decodeThreadQueueAddResult = Schema.decodeUnknownEffect(ThreadQueueAddResultSchema)

interface WsFrame {
  readonly fin: boolean
  readonly opcode: number
  readonly payload: Buffer
}

type FrameReadResult
  = | { readonly _tag: 'Incomplete' }
    | { readonly _tag: 'Frame', readonly frame: WsFrame, readonly rest: Buffer }
    | { readonly _tag: 'TooLarge', readonly size: bigint }

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4)
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(6)
    header[0] = 0x80 | (opcode & 0x0F)
    header[1] = 0x80 | len
    mask.copy(header, 2)
  }
  else if (len < 65_536) {
    header = Buffer.alloc(8)
    header[0] = 0x80 | (opcode & 0x0F)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    mask.copy(header, 4)
  }
  else {
    header = Buffer.alloc(14)
    header[0] = 0x80 | (opcode & 0x0F)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    mask.copy(header, 10)
  }
  const masked = Buffer.alloc(len)
  for (let i = 0; i < len; i++)
    masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0)
  return Buffer.concat([header, masked])
}

function tryReadFrame(buf: Buffer): FrameReadResult {
  if (buf.length < 2)
    return { _tag: 'Incomplete' }
  const first = buf[0] ?? 0
  const second = buf[1] ?? 0
  const fin = (first & 0x80) !== 0
  const opcode = first & 0x0F
  const masked = (second & 0x80) !== 0
  let len = second & 0x7F
  let offset = 2
  if (len === 126) {
    if (buf.length < 4)
      return { _tag: 'Incomplete' }
    len = buf.readUInt16BE(2)
    offset = 4
  }
  else if (len === 127) {
    if (buf.length < 10)
      return { _tag: 'Incomplete' }
    const bigLen = buf.readBigUInt64BE(2)
    if (bigLen > BigInt(MAX_WS_FRAME_BYTES))
      return { _tag: 'TooLarge', size: bigLen }
    len = Number(bigLen)
    offset = 10
  }
  const maskLen = masked ? 4 : 0
  if (buf.length < offset + maskLen + len)
    return { _tag: 'Incomplete' }
  const rawPayload = buf.subarray(offset + maskLen, offset + maskLen + len)
  let payload: Buffer
  if (masked) {
    const mask = buf.subarray(offset, offset + 4)
    payload = Buffer.alloc(len)
    for (let i = 0; i < len; i++)
      payload[i] = (rawPayload[i] ?? 0) ^ (mask[i & 3] ?? 0)
  }
  else {
    payload = Buffer.from(rawPayload)
  }
  return {
    _tag: 'Frame',
    frame: { fin, opcode, payload },
    rest: Buffer.from(buf.subarray(offset + maskLen + len)),
  }
}

function resolveCodexSocketEndpoint(raw: string): Effect.Effect<string, CodexRpcError> {
  return Effect.try({
    try: () => {
      const rawPath = Str.startsWith('unix://')(raw)
        ? Str.slice('unix://'.length)(raw)
        : raw
      return realpathSync(rawPath)
    },
    catch: (err) => {
      const code = Predicate.isObject(err) && 'code' in err && typeof err.code === 'string'
        ? err.code
        : undefined
      return CodexRpcError.make({
        kind: 'ConnectFailed',
        message: `Failed to resolve Codex app-server socket "${raw}": ${err instanceof Error
          ? err.message
          : String(err)}`,
        ...(code !== undefined
          ? { code }
          : {}),
      })
    },
  })
}

interface RawWsConnection {
  readonly socket: Socket
  readonly call: (method: string, params: unknown, timeout: Duration.Input) => Effect.Effect<unknown, CodexRpcError>
  readonly notify: (method: string, params: unknown) => Effect.Effect<void, CodexRpcError>
  readonly close: () => void
}

function openWsConnection(
  socketPath: string,
  connectTimeout: Duration.Input,
): Effect.Effect<RawWsConnection, CodexRpcError> {
  const connectEffect = Effect.callback<RawWsConnection, CodexRpcError>((resume) => {
    const key = randomBytes(16).toString('base64')
    const expectedAccept = createHash('sha1').update(`${key}${WS_ACCEPT_GUID}`).digest('base64')
    const req = httpRequest({
      socketPath,
      path: '/',
      headers: {
        'Host': 'localhost',
        'Upgrade': 'websocket',
        'Connection': 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    })

    let settled = false

    req.on('error', (err: NodeJS.ErrnoException) => {
      if (settled)
        return
      settled = true
      resume(Effect.fail(CodexRpcError.make({
        kind: 'ConnectFailed',
        message: `Failed to connect to Codex app-server: ${err.message}`,
        ...(err.code !== undefined
          ? { code: err.code }
          : {}),
      })))
    })

    req.on('response', (res) => {
      if (settled)
        return
      settled = true
      res.resume()
      resume(Effect.fail(CodexRpcError.make({
        kind: 'ConnectFailed',
        message: `Codex app-server rejected WebSocket upgrade with HTTP ${res.statusCode ?? 0}.`,
      })))
    })

    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        socket.destroy()
        return
      }
      const actualAccept = res.headers['sec-websocket-accept']
      if (actualAccept !== expectedAccept) {
        settled = true
        socket.destroy()
        resume(Effect.fail(CodexRpcError.make({
          kind: 'ConnectFailed',
          message: 'Codex app-server returned invalid Sec-WebSocket-Accept header.',
        })))
        return
      }
      settled = true

      let nextId = 1
      let closed = false
      let rxBuf: Buffer = head.length > 0
        ? Buffer.from(head)
        : Buffer.alloc(0)
      let fragmentChunks: Array<Buffer> | undefined
      let fragmentBytes = 0
      const pending = new Map<number, {
        readonly resolve: (value: unknown) => void
        readonly reject: (err: CodexRpcError) => void
      }>()

      const failAndDestroy = (err: CodexRpcError) => {
        closed = true
        for (const entry of pending.values())
          entry.reject(err)
        pending.clear()
        if (!socket.destroyed)
          socket.destroy()
      }

      const handleTextMessage = (rawText: string) => {
        const parsedOpt = decodeJsonRpcResponseOption(rawText)
        if (Option.isNone(parsedOpt))
          return
        const parsed = parsedOpt.value
        const waiter = pending.get(parsed.id)
        if (waiter === undefined)
          return
        pending.delete(parsed.id)

        if (parsed.error !== undefined) {
          waiter.reject(CodexRpcError.make({
            kind: 'RpcError',
            message: parsed.error.message ?? 'Codex app-server JSON-RPC error',
            ...(parsed.error.code !== undefined
              ? { rpcCode: parsed.error.code }
              : {}),
          }))
          return
        }
        waiter.resolve(parsed.result)
      }

      const drainFrames = () => {
        while (true) {
          if (closed)
            break
          const next = tryReadFrame(rxBuf)
          if (next._tag === 'Incomplete')
            break
          if (next._tag === 'TooLarge') {
            failAndDestroy(CodexRpcError.make({
              kind: 'ProtocolError',
              message: `Codex app-server WebSocket frame exceeded ${MAX_WS_FRAME_BYTES} byte limit (${next.size}).`,
            }))
            break
          }
          rxBuf = next.rest
          const { frame } = next
          if (frame.opcode === 0x9) {
            try {
              if (!closed && !socket.destroyed)
                socket.write(encodeClientFrame(0xA, frame.payload))
            }
            catch (err) {
              failAndDestroy(CodexRpcError.make({
                kind: 'Disconnected',
                message: `Failed writing WebSocket pong: ${err instanceof Error
                  ? err.message
                  : String(err)}`,
              }))
              break
            }
          }
          else if (frame.opcode === 0x8) {
            failAndDestroy(CodexRpcError.make({
              kind: 'Disconnected',
              message: 'Codex app-server closed WebSocket connection.',
            }))
            break
          }
          else if (frame.opcode === 0x1) {
            if (frame.fin) {
              handleTextMessage(frame.payload.toString('utf8'))
            }
            else {
              fragmentChunks = [frame.payload]
              fragmentBytes = frame.payload.length
            }
          }
          else if (frame.opcode === 0x0 && fragmentChunks !== undefined) {
            fragmentBytes += frame.payload.length
            if (fragmentBytes > MAX_WS_FRAME_BYTES) {
              failAndDestroy(CodexRpcError.make({
                kind: 'ProtocolError',
                message: `Codex app-server fragmented WebSocket message exceeded ${MAX_WS_FRAME_BYTES} byte limit.`,
              }))
              break
            }
            fragmentChunks.push(frame.payload)
            if (frame.fin) {
              const full = Buffer.concat(fragmentChunks).toString('utf8')
              fragmentChunks = undefined
              fragmentBytes = 0
              handleTextMessage(full)
            }
          }
        }
      }

      socket.on('data', (chunk: Buffer) => {
        rxBuf = rxBuf.length > 0
          ? Buffer.concat([rxBuf, chunk])
          : Buffer.from(chunk)
        drainFrames()
      })

      socket.on('error', (err: NodeJS.ErrnoException) => {
        failAndDestroy(CodexRpcError.make({
          kind: 'Disconnected',
          message: `Codex app-server socket error: ${err.message}`,
          ...(err.code !== undefined
            ? { code: err.code }
            : {}),
        }))
      })

      socket.on('close', () => {
        failAndDestroy(CodexRpcError.make({
          kind: 'Disconnected',
          message: 'Codex app-server connection closed before reply.',
        }))
      })

      drainFrames()

      const notify = (method: string, params: unknown) =>
        encodeUnknownJson({ jsonrpc: '2.0', method, params }).pipe(
          Effect.mapError(err =>
            CodexRpcError.make({
              kind: 'ProtocolError',
              message: `Failed encoding Codex notification ${method}: ${err.message}`,
            }),
          ),
          Effect.flatMap(encoded =>
            Effect.try({
              try: () => {
                if (closed || socket.destroyed)
                  throw new Error('socket already closed')
                socket.write(encodeClientFrame(0x1, Buffer.from(encoded, 'utf8')))
              },
              catch: err =>
                CodexRpcError.make({
                  kind: 'Disconnected',
                  message: `Failed sending Codex notification ${method}: ${err instanceof Error
                    ? err.message
                    : String(err)}`,
                }),
            }),
          ),
        )

      const call = (method: string, params: unknown, timeout: Duration.Input) => {
        const rawCall = Effect.gen(function* () {
          const id = nextId
          nextId += 1
          const encoded = yield* encodeUnknownJson({ jsonrpc: '2.0', id, method, params }).pipe(
            Effect.mapError(err =>
              CodexRpcError.make({
                kind: 'ProtocolError',
                message: `Failed encoding Codex RPC ${method}: ${err.message}`,
              }),
            ),
          )
          return yield* Effect.callback<unknown, CodexRpcError>((done) => {
            if (closed || socket.destroyed) {
              done(Effect.fail(CodexRpcError.make({
                kind: 'Disconnected',
                message: `Codex app-server disconnected before ${method}.`,
              })))
              return
            }

            pending.set(id, {
              resolve: value => done(Effect.succeed(value)),
              reject: err => done(Effect.fail(err)),
            })

            try {
              socket.write(encodeClientFrame(0x1, Buffer.from(encoded, 'utf8')), (err) => {
                if (err != null) {
                  const waiter = pending.get(id)
                  if (waiter !== undefined) {
                    pending.delete(id)
                    waiter.reject(CodexRpcError.make({
                      kind: 'Disconnected',
                      message: `Failed flushing Codex RPC ${method}: ${err.message}`,
                    }))
                  }
                }
              })
            }
            catch (err) {
              pending.delete(id)
              done(Effect.fail(CodexRpcError.make({
                kind: 'Disconnected',
                message: `Failed writing Codex RPC ${method}: ${err instanceof Error
                  ? err.message
                  : String(err)}`,
              })))
            }

            return Effect.sync(() => {
              pending.delete(id)
            })
          })
        })

        return rawCall.pipe(
          Effect.timeoutOption(timeout),
          Effect.flatMap(opt =>
            Effect.fromOption(opt).pipe(
              Effect.mapError(() =>
                CodexRpcError.make({
                  kind: 'Timeout',
                  code: 'ETIMEDOUT',
                  message: `Codex app-server RPC "${method}" timed out.`,
                }),
              ),
            ),
          ),
        )
      }

      const close = () => {
        if (!closed) {
          closed = true
          const closeErr = CodexRpcError.make({
            kind: 'Disconnected',
            message: 'Codex app-server session closed.',
          })
          for (const entry of pending.values())
            entry.reject(closeErr)
          pending.clear()
          try {
            if (!socket.destroyed && socket.writable)
              socket.write(encodeClientFrame(0x8, Buffer.alloc(0)))
          }
          catch {
            if (!socket.destroyed)
              socket.destroy()
            return
          }
          if (!socket.destroyed) {
            socket.destroySoon()
            socket.unref()
          }
        }
        else if (!socket.destroyed) {
          socket.destroy()
        }
      }

      resume(Effect.succeed({ socket, call, notify, close }))
    })

    req.end()

    return Effect.sync(() => {
      if (!settled) {
        settled = true
        req.destroy()
      }
    })
  })

  return connectEffect.pipe(
    Effect.timeoutOption(connectTimeout),
    Effect.flatMap(opt =>
      Effect.fromOption(opt).pipe(
        Effect.mapError(() =>
          CodexRpcError.make({
            kind: 'ConnectFailed',
            code: 'ETIMEDOUT',
            message: 'Timed out connecting to Codex app-server.',
          }),
        ),
      ),
    ),
  )
}

export function makeCodexWsRpcConnector(options?: {
  readonly connectTimeout?: Duration.Input | undefined
  readonly rpcTimeout?: Duration.Input | undefined
}): CodexRpcConnector {
  const connectTimeout = options?.connectTimeout ?? '5 seconds'
  const rpcTimeout = options?.rpcTimeout ?? '15 seconds'

  return (endpointRaw, use) =>
    Effect.scoped(
      Effect.gen(function* () {
        const socketPath = yield* resolveCodexSocketEndpoint(endpointRaw)
        const conn = yield* Effect.acquireRelease(
          openWsConnection(socketPath, connectTimeout),
          c => Effect.sync(() => c.close()),
        )

        yield* conn.call('initialize', {
          clientInfo: { name: 'anchor-daemon', version: '0.2.0' },
          capabilities: { experimentalApi: true },
        }, rpcTimeout).pipe(
          Effect.andThen(conn.notify('initialized', {})),
          Effect.mapError(err =>
            CodexRpcError.make({
              kind: 'ConnectFailed',
              message: `Codex app-server handshake failed before request: ${err.message}`,
              ...(err.code !== undefined
                ? { code: err.code }
                : {}),
              ...(err.rpcCode !== undefined
                ? { rpcCode: err.rpcCode }
                : {}),
            }),
          ),
        )

        const session: CodexRpcSession = {
          threadStart: input =>
            conn.call('thread/start', {
              cwd: input.cwd,
              ...(input.model !== undefined
                ? { model: input.model }
                : {}),
              developerInstructions: input.developerInstructions,
            }, rpcTimeout).pipe(
              Effect.flatMap(raw =>
                decodeThreadStartResult(raw).pipe(
                  Effect.mapBoth({
                    onSuccess: res => ({ threadId: res.thread.id }),
                    onFailure: err =>
                      CodexRpcError.make({
                        kind: 'ProtocolError',
                        message: `Unexpected thread/start response from Codex app-server: ${err.message}`,
                      }),
                  }),
                ),
              ),
            ),

          threadNameSet: input =>
            conn.call('thread/name/set', {
              threadId: input.threadId,
              name: input.name,
            }, rpcTimeout).pipe(Effect.as(undefined)),

          threadQueueAdd: input =>
            conn.call('thread/queue/add', {
              threadId: input.threadId,
              clientUserMessageId: input.clientUserMessageId,
              input: [
                { type: 'text', text: input.text },
              ],
            }, rpcTimeout).pipe(
              Effect.flatMap(raw =>
                decodeThreadQueueAddResult(raw).pipe(
                  Effect.mapBoth({
                    onSuccess: res => ({ queueId: res.queuedSubmission.id }),
                    onFailure: err =>
                      CodexRpcError.make({
                        kind: 'ProtocolError',
                        message: `Unexpected thread/queue/add response from Codex app-server: ${err.message}`,
                      }),
                  }),
                ),
              ),
            ),

          threadResume: input =>
            conn.call('thread/resume', {
              threadId: input.threadId,
              ...(input.cwd !== undefined
                ? { cwd: input.cwd }
                : {}),
              developerInstructions: input.developerInstructions,
            }, rpcTimeout).pipe(Effect.as(undefined)),

          threadDelete: input =>
            conn.call('thread/delete', {
              threadId: input.threadId,
            }, rpcTimeout).pipe(Effect.as(undefined)),
        }

        return yield* use(session)
      }),
    )
}
