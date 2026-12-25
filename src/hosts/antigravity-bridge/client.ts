import type { HttpClient } from 'effect/http'
import type { ChildProcessSpawner } from 'effect/process'
import type { Socket } from 'node:net'
import type { AntigravityConversationApi } from './conversation-api'
import type {
  BridgeClientMessage,
  BridgeCreateConversationParams,
  BridgeDaemonRequest,
  BridgeDeliverWakeParams,
  BridgeSidecarResponse,
} from '@/wire'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as nodePath from 'node:path'
import { Deferred, Duration, Effect, Exit, Option, Predicate, Queue, Schedule, Schema, String as Str, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import {
  decodeBridgeDaemonRequestOption,
  encodeBridgeClientMessageOption,
  Fault,
  formatHostWakeEnvelopeParts,
  Text,
} from '@/wire'
import { makeHttpConversationApi, resolveAntigravityProjectIdForWorkspace } from './conversation-api'
import { SeenWakeStore } from './seen-wakes'

const MAX_BRIDGE_LINE_BYTES = 1024 * 1024
const decodeTextOption = Schema.decodeUnknownOption(Text)

function toSafeText(raw: string, fallback: string): Text {
  const trimmed = Str.trim(raw)
  const candidate = trimmed.length > 0
    ? Str.slice(0, 4_000)(trimmed)
    : fallback
  const opt = decodeTextOption(candidate)
  if (Option.isSome(opt))
    return opt.value
  return Option.getOrThrow(decodeTextOption(fallback))
}

interface AgentApiSendResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly spawnCode?: string | undefined
}

type AgentApiSendRunner = (
  args: ReadonlyArray<string>,
) => Effect.Effect<AgentApiSendResult>

function makeSpawnerAgentApiRunner(
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  agentapiBin: string,
): AgentApiSendRunner {
  return args =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make(agentapiBin, [...args]))
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: 'unbounded' },
        )
        return {
          exitCode: Number(exitCode),
          stdout,
          stderr,
        }
      }),
    ).pipe(
      Effect.timeoutOption('20 seconds'),
      Effect.map(opt =>
        Option.isSome(opt)
          ? opt.value
          : {
              exitCode: 1,
              stdout: '',
              stderr: `Command "${agentapiBin}" timed out after 20 seconds`,
              spawnCode: 'ETIMEDOUT',
            },
      ),
      Effect.catch((err) => {
        const message = Str.trim(err.message ?? globalThis.String(err))
        const cause = Predicate.isObject(err) && 'cause' in err && Predicate.isObject(err.cause)
          ? (err.cause as { readonly code?: unknown })
          : undefined
        const spawnCode = typeof cause?.code === 'string'
          ? cause.code
          : Str.includes('ENOENT')(message)
            ? 'ENOENT'
            : undefined
        return Effect.succeed<AgentApiSendResult>({
          exitCode: 1,
          stdout: '',
          stderr: message,
          ...(spawnCode !== undefined
            ? { spawnCode }
            : {}),
        })
      }),
    )
}

export interface AntigravityBridgeClientOptions {
  readonly bridgeSocketPath: string
  readonly lsAddress?: string | undefined
  readonly csrfToken?: string | undefined
  readonly projectsDir?: string | undefined
  readonly dataDir?: string | undefined
  readonly agentapiBin?: string | undefined
  readonly httpClient?: HttpClient.HttpClient | undefined
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner['Service'] | undefined
  readonly conversationApi?: AntigravityConversationApi | undefined
  readonly agentApiRunner?: AgentApiSendRunner | undefined
  readonly onConnected?: (() => void) | undefined
}

interface AntigravityBridgeHandler {
  readonly handle: (req: BridgeDaemonRequest) => Effect.Effect<BridgeSidecarResponse>
}

function makeAntigravityBridgeHandler(
  options: Omit<AntigravityBridgeClientOptions, 'bridgeSocketPath' | 'onConnected'>,
): AntigravityBridgeHandler {
  const lsAddress = Str.trim(options.lsAddress ?? '')
  const csrfToken = Str.trim(options.csrfToken ?? '')
  const conversationApi = options.conversationApi ?? (
    options.httpClient !== undefined && lsAddress.length > 0 && csrfToken.length > 0
      ? makeHttpConversationApi(options.httpClient, lsAddress, csrfToken)
      : undefined
  )
  const agentapiBin = options.agentapiBin ?? 'agentapi'
  const runAgentApi: AgentApiSendRunner = options.agentApiRunner ?? (
    options.spawner !== undefined
      ? makeSpawnerAgentApiRunner(options.spawner, agentapiBin)
      : () =>
          Effect.succeed<AgentApiSendResult>({
            exitCode: 1,
            stdout: '',
            stderr: 'Antigravity sidecar ChildProcessSpawner is not configured.',
            spawnCode: 'ENOENT',
          })
  )
  const projectsDir = options.projectsDir ?? nodePath.join(homedir(), '.gemini', 'config', 'projects')
  const seenWakes = new SeenWakeStore(options.dataDir)

  const handleCreate = (
    requestId: Text,
    params: BridgeCreateConversationParams,
  ): Effect.Effect<BridgeSidecarResponse> =>
    Effect.gen(function* () {
      if (conversationApi === undefined) {
        return {
          _tag: 'Error' as const,
          requestId,
          code: 'UNAVAILABLE' as const,
          message: 'Antigravity ConversationService client is not configured (missing LS address or CSRF token).',
        }
      }
      const projectId = resolveAntigravityProjectIdForWorkspace(params.workspaceRoot, projectsDir)
      const created = yield* conversationApi.createConversation({
        projectId,
        title: params.title,
        model: params.model,
        tags: params.tags,
      })
      if (!created.ok) {
        return {
          _tag: 'Error' as const,
          requestId,
          code: created.status === 400
            ? ('INVALID_STATE' as const)
            : ('UNAVAILABLE' as const),
          message: created.message,
        }
      }
      const validId = decodeTextOption(Str.trim(created.conversationId))
      if (Option.isNone(validId)) {
        return {
          _tag: 'Error' as const,
          requestId,
          code: 'INTERNAL' as const,
          message: 'Antigravity CreateConversation returned an invalid conversationId.',
        }
      }
      return {
        _tag: 'CreateConversationOk' as const,
        requestId,
        conversationId: validId.value,
      }
    })

  const handleDelete = (
    requestId: Text,
    conversationId: Text,
  ): Effect.Effect<BridgeSidecarResponse> =>
    Effect.gen(function* () {
      if (conversationApi === undefined) {
        return {
          _tag: 'Error' as const,
          requestId,
          code: 'UNAVAILABLE' as const,
          message: 'Antigravity ConversationService client is not configured.',
        }
      }
      const deleted = yield* conversationApi.deleteConversation(conversationId)
      if (!deleted.ok) {
        return {
          _tag: 'Error' as const,
          requestId,
          code: deleted.status === 404
            ? ('NOT_FOUND' as const)
            : ('UNAVAILABLE' as const),
          message: deleted.message,
        }
      }
      return { _tag: 'DeleteConversationOk' as const, requestId }
    })

  const handleDeliver = (
    requestId: Text,
    params: BridgeDeliverWakeParams,
  ): Effect.Effect<BridgeSidecarResponse> =>
    Effect.gen(function* () {
      const dedupKey = `${params.conversationId}:${params.wakeId}`
      if (seenWakes.has(dedupKey)) {
        return {
          _tag: 'DeliverWakeOk' as const,
          requestId,
          outcome: { _tag: 'Delivered' as const },
        }
      }

      if (conversationApi === undefined) {
        return {
          _tag: 'DeliverWakeOk' as const,
          requestId,
          outcome: {
            _tag: 'Relay' as const,
            reason: toSafeText('Antigravity ConversationService client unavailable.', 'ls_unavailable'),
          },
        }
      }

      const meta = yield* conversationApi.getConversation(params.conversationId)
      if (!meta.ok) {
        if (meta.notFound) {
          return {
            _tag: 'DeliverWakeOk' as const,
            requestId,
            outcome: {
              _tag: 'Relay' as const,
              reason: toSafeText(
                `Antigravity conversation ${params.conversationId} not found (${meta.message}).`,
                'conversation_not_found',
              ),
            },
          }
        }
        return {
          _tag: 'DeliverWakeOk' as const,
          requestId,
          outcome: {
            _tag: 'Relay' as const,
            reason: toSafeText(
              `Antigravity language server rejected metadata lookup before send: ${meta.message}`,
              'ls_unavailable',
            ),
          },
        }
      }

      if (meta.archived) {
        return {
          _tag: 'DeliverWakeOk' as const,
          requestId,
          outcome: {
            _tag: 'Relay' as const,
            reason: toSafeText(
              `Antigravity conversation ${params.conversationId} is archived; unarchive or handover.`,
              'conversation_archived',
            ),
          },
        }
      }

      const isZeroTurn = !meta.hasHistory
      const message = formatHostWakeEnvelopeParts(
        params,
        isZeroTurn
          ? 'user-wrapped'
          : 'host-system',
      )
      const args = isZeroTurn
        ? [
            'send-message',
            '--as-user',
            params.conversationId,
            message,
          ]
        : ['send-message', params.conversationId, message]

      const res = yield* runAgentApi(args)
      if (res.exitCode === 0) {
        seenWakes.record(dedupKey)
        return {
          _tag: 'DeliverWakeOk' as const,
          requestId,
          outcome: { _tag: 'Delivered' as const },
        }
      }

      if (res.spawnCode === 'ENOENT') {
        return {
          _tag: 'DeliverWakeOk' as const,
          requestId,
          outcome: {
            _tag: 'Relay' as const,
            reason: toSafeText(
              `agentapi binary "${agentapiBin}" not found in sidecar PATH (not sent).`,
              'agentapi_not_found',
            ),
          },
        }
      }

      const detail = Str.trim(res.stderr.length > 0
        ? res.stderr
        : res.stdout)
      return {
        _tag: 'DeliverWakeOk' as const,
        requestId,
        outcome: {
          _tag: 'Unknown' as const,
          reason: toSafeText(
            `agentapi send-message exited ${res.exitCode} without confirmation: ${detail.length > 0
              ? detail
              : `exit ${res.exitCode}`}`,
            'agentapi_send_unknown',
          ),
        },
      }
    })

  return {
    handle: (req) => {
      switch (req._tag) {
        case 'CreateConversation':
          return handleCreate(req.requestId, req.params)
        case 'DeleteConversation':
          return handleDelete(req.requestId, req.params.conversationId)
        case 'DeliverWake':
          return handleDeliver(req.requestId, req.params)
      }
    },
  }
}

function sendClientMessage(socket: Socket, msg: BridgeClientMessage): void {
  if (socket.destroyed || !socket.writable)
    return
  const encoded = encodeBridgeClientMessageOption(msg)
  if (Option.isSome(encoded)) {
    try {
      socket.write(`${encoded.value}\n`)
    }
    catch {
      if (!socket.destroyed)
        socket.destroy()
    }
  }
}

function connectOnce(
  options: AntigravityBridgeClientOptions,
  handler: AntigravityBridgeHandler,
): Effect.Effect<void, Fault> {
  return Effect.scoped(
    Effect.gen(function* () {
      const reqQueue = yield* Queue.unbounded<BridgeDaemonRequest>()
      const closed = yield* Deferred.make<void, Fault>()

      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => createConnection({ path: options.bridgeSocketPath })),
        sock =>
          Effect.sync(() => {
            if (!sock.destroyed)
              sock.destroy()
          }),
      )

      let buffer = ''
      const failClosed = (message: string) => {
        Deferred.doneUnsafe(closed, Exit.fail(Fault.make({ code: 'UNAVAILABLE', message })))
        if (!socket.destroyed)
          socket.destroy()
      }

      socket.setEncoding('utf8')

      socket.on('connect', () => {
        sendClientMessage(socket, { _tag: 'Hello', host: 'AntigravityApp', version: 1 })
        options.onConnected?.()
      })

      socket.on('data', (chunk: string) => {
        buffer += chunk
        if (buffer.length > MAX_BRIDGE_LINE_BYTES) {
          failClosed('Antigravity bridge frame exceeded 1 MiB limit.')
          return
        }
        let nl = Str.indexOf('\n')(buffer)
        while (Option.isSome(nl)) {
          const line = Str.trim(Str.slice(0, nl.value)(buffer))
          buffer = Str.slice(nl.value + 1)(buffer)
          if (line.length > 0) {
            const decoded = decodeBridgeDaemonRequestOption(line)
            if (Option.isSome(decoded)) {
              Queue.offerUnsafe(reqQueue, decoded.value)
            }
            else {
              failClosed('Received malformed NDJSON request from Anchor daemon.')
              return
            }
          }
          nl = Str.indexOf('\n')(buffer)
        }
      })

      socket.on('error', (err) => {
        failClosed(`Antigravity bridge UDS error: ${err.message}`)
      })

      socket.on('close', () => {
        failClosed('Antigravity bridge UDS closed.')
      })

      yield* Effect.gen(function* () {
        const req = yield* Queue.take(reqQueue)
        yield* Effect.forkScoped(
          handler.handle(req).pipe(
            Effect.flatMap(resp =>
              Effect.sync(() => {
                sendClientMessage(socket, resp)
              }),
            ),
            Effect.catchCause(cause =>
              Effect.sync(() => {
                sendClientMessage(socket, {
                  _tag: 'Error',
                  requestId: req.requestId,
                  code: 'INTERNAL',
                  message: String(cause),
                })
              }),
            ),
          ),
        )
      }).pipe(Effect.forever, Effect.forkScoped)

      return yield* Deferred.await(closed)
    }),
  )
}

const reconnectSchedule = Schedule.exponential('200 millis').pipe(
  Schedule.modifyDelay(meta => Effect.succeed(Duration.min(meta.duration, Duration.seconds(2)))),
)

export function runAntigravityBridgeClient(
  options: AntigravityBridgeClientOptions,
): Effect.Effect<void> {
  const handler = makeAntigravityBridgeHandler(options)
  return connectOnce(options, handler).pipe(
    Effect.retry(reconnectSchedule),
    Effect.orElseSucceed(() => undefined),
  )
}
