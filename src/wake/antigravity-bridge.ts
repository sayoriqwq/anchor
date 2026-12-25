import type { Duration, Scope } from 'effect'
import type { Server, Socket } from 'node:net'
import type { DeliveryOutcome } from './ports'
import type {
  BridgeCreateConversationParams,
  BridgeDaemonRequest,
  BridgeDeliverWakeParams,
  BridgeSidecarResponse,
  RetryableDeliveryError,
} from '@/wire'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { dirname } from 'node:path'
import { Effect, Option, Schema, String as Str } from 'effect'
import {
  decodeBridgeClientMessageOption,
  encodeBridgeDaemonRequest,
  Fault,
  Text,
} from '@/wire'

const MAX_BRIDGE_LINE_BYTES = 1024 * 1024
const decodeText = Schema.decodeEffect(Text)

export interface AntigravityBridgeHandle {
  readonly isConnected: Effect.Effect<boolean>
  readonly createConversation: (
    params: BridgeCreateConversationParams,
  ) => Effect.Effect<{ readonly conversationId: Text }, Fault>
  readonly deleteConversation: (
    conversationId: Text,
  ) => Effect.Effect<void, Fault>
  readonly deliverWake: (
    params: BridgeDeliverWakeParams,
  ) => Effect.Effect<DeliveryOutcome, RetryableDeliveryError>
}

export interface DeferredAntigravityBridge {
  readonly handle: AntigravityBridgeHandle
  readonly listen: (socketPath: string) => Effect.Effect<void, Fault, Scope.Scope>
}

interface PendingEntry {
  readonly resolve: (resp: BridgeSidecarResponse) => void
  readonly reject: (reason: string) => void
}

export function makeDeferredAntigravityBridge(
  options?: { readonly requestTimeout?: Duration.Input | undefined },
): DeferredAntigravityBridge {
  const requestTimeout = options?.requestTimeout ?? '30 seconds'
  let activeSocket: Socket | undefined
  let seq = 0
  const pending = new Map<string, PendingEntry>()
  const allSockets = new Set<Socket>()

  const failPendingForDisconnect = (reason: string) => {
    for (const entry of pending.values())
      entry.reject(reason)
    pending.clear()
  }

  const sendRequest = (
    buildRequest: (requestId: Text) => BridgeDaemonRequest,
  ): Effect.Effect<BridgeSidecarResponse, { readonly kind: 'Offline' | 'Transport', readonly reason: string }> =>
    Effect.gen(function* () {
      const sock = activeSocket
      if (sock === undefined || sock.destroyed || !sock.writable) {
        return yield* Effect.fail({
          kind: 'Offline' as const,
          reason: 'Antigravity App bridge sidecar is offline; open Antigravity App with anchor-antigravity-bridge enabled.',
        })
      }
      seq += 1
      const requestId = yield* decodeText(`ag-req-${seq}`).pipe(
        Effect.mapError(err => ({ kind: 'Transport' as const, reason: err.message })),
      )
      const request = buildRequest(requestId)
      const encoded = yield* encodeBridgeDaemonRequest(request).pipe(
        Effect.mapError(err => ({ kind: 'Transport' as const, reason: `Failed encoding bridge request: ${err.message}` })),
      )

      const rawCall = Effect.callback<BridgeSidecarResponse, { readonly kind: 'Offline' | 'Transport', readonly reason: string }>((resume) => {
        if (activeSocket !== sock || sock.destroyed || !sock.writable) {
          resume(Effect.fail({
            kind: 'Offline',
            reason: 'Antigravity App bridge sidecar disconnected before request dispatch.',
          }))
          return
        }

        pending.set(requestId, {
          resolve: resp => resume(Effect.succeed(resp)),
          reject: reason => resume(Effect.fail({ kind: 'Transport', reason })),
        })

        try {
          sock.write(`${encoded}\n`, (err) => {
            if (err != null) {
              const waiter = pending.get(requestId)
              if (waiter !== undefined) {
                pending.delete(requestId)
                waiter.reject(`Failed flushing request to Antigravity bridge socket: ${err.message}`)
              }
            }
          })
        }
        catch (err) {
          pending.delete(requestId)
          resume(Effect.fail({
            kind: 'Transport',
            reason: `Failed writing to Antigravity bridge socket: ${err instanceof Error
              ? err.message
              : String(err)}`,
          }))
        }

        return Effect.sync(() => {
          pending.delete(requestId)
        })
      })

      return yield* rawCall.pipe(
        Effect.timeoutOption(requestTimeout),
        Effect.flatMap(opt =>
          Effect.fromOption(opt).pipe(
            Effect.mapError(() => ({
              kind: 'Transport' as const,
              reason: `Antigravity bridge request ${requestId} timed out.`,
            })),
          ),
        ),
      )
    })

  const listen = (socketPath: string): Effect.Effect<void, Fault, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.callback<Server, Fault>((resume) => {
        try {
          mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
          rmSync(socketPath, { force: true })
        }
        catch (err) {
          resume(Effect.fail(Fault.make({
            code: 'INTERNAL',
            message: `Failed preparing Antigravity bridge socket dir for ${socketPath}: ${err instanceof Error
              ? err.message
              : String(err)}`,
          })))
          return
        }

        const srv = createServer((socket) => {
          allSockets.add(socket)
          let authenticated = false
          let buffer = ''

          const handleLine = (line: string) => {
            const trimmed = Str.trim(line)
            if (trimmed.length === 0)
              return
            const decoded = decodeBridgeClientMessageOption(trimmed)
            if (Option.isNone(decoded)) {
              socket.destroy()
              return
            }
            const msg = decoded.value
            if (msg._tag === 'Hello') {
              authenticated = true
              if (activeSocket !== undefined && activeSocket !== socket) {
                const previous = activeSocket
                activeSocket = socket
                failPendingForDisconnect('Antigravity bridge sidecar reconnected before reply.')
                previous.destroy()
              }
              else {
                activeSocket = socket
              }
              return
            }
            if (!authenticated || activeSocket !== socket)
              return
            const waiter = pending.get(msg.requestId)
            if (waiter !== undefined) {
              pending.delete(msg.requestId)
              waiter.resolve(msg)
            }
          }

          socket.setEncoding('utf8')
          socket.on('data', (chunk: string) => {
            buffer += chunk
            if (buffer.length > MAX_BRIDGE_LINE_BYTES) {
              socket.destroy()
              return
            }
            let nl = Str.indexOf('\n')(buffer)
            while (Option.isSome(nl)) {
              const line = Str.slice(0, nl.value)(buffer)
              buffer = Str.slice(nl.value + 1)(buffer)
              handleLine(line)
              if (socket.destroyed)
                return
              nl = Str.indexOf('\n')(buffer)
            }
          })

          const onDrop = () => {
            allSockets.delete(socket)
            if (activeSocket === socket) {
              activeSocket = undefined
              failPendingForDisconnect('Antigravity bridge sidecar disconnected before reply.')
            }
          }
          socket.on('close', onDrop)
          socket.on('error', onDrop)
        })

        let settled = false
        const cleanupBind = () => {
          srv.close()
          try {
            rmSync(socketPath, { force: true })
          }
          catch {
            return undefined
          }
          return undefined
        }

        srv.on('error', (err) => {
          if (!settled) {
            settled = true
            resume(Effect.fail(Fault.make({
              code: 'INTERNAL',
              message: `Failed to listen on Antigravity bridge socket ${socketPath}: ${err.message}`,
            })))
          }
        })

        srv.listen(socketPath, () => {
          try {
            chmodSync(socketPath, 0o600)
          }
          catch (err) {
            if (!settled) {
              settled = true
              cleanupBind()
              resume(Effect.fail(Fault.make({
                code: 'INTERNAL',
                message: `Failed to chmod Antigravity bridge socket 0600: ${err instanceof Error
                  ? err.message
                  : String(err)}`,
              })))
            }
            return
          }
          if (!settled) {
            settled = true
            resume(Effect.succeed(srv))
          }
        })

        return Effect.sync(() => {
          if (!settled) {
            settled = true
            cleanupBind()
          }
        })
      }),
      srv =>
        Effect.sync(() => {
          failPendingForDisconnect('Anchor daemon shutting down Antigravity bridge.')
          activeSocket = undefined
          for (const sock of allSockets)
            sock.destroy()
          allSockets.clear()
          srv.close()
          try {
            rmSync(socketPath, { force: true })
          }
          catch {
            return undefined
          }
          return undefined
        }),
    ).pipe(Effect.as(undefined))

  const handle: AntigravityBridgeHandle = {
    isConnected: Effect.sync(() => activeSocket !== undefined && !activeSocket.destroyed && activeSocket.writable),

    createConversation: params =>
      sendRequest(requestId => ({
        _tag: 'CreateConversation',
        requestId,
        params,
      })).pipe(
        Effect.mapError(err =>
          Fault.make({
            code: 'UNAVAILABLE',
            message: err.reason,
          }),
        ),
        Effect.flatMap((resp) => {
          if (resp._tag === 'CreateConversationOk')
            return Effect.succeed({ conversationId: resp.conversationId })
          if (resp._tag === 'Error') {
            return Effect.fail(Fault.make({
              code: resp.code,
              message: `Antigravity CreateConversation failed: ${resp.message}`,
            }))
          }
          return Effect.fail(Fault.make({
            code: 'INTERNAL',
            message: `Unexpected Antigravity bridge response ${resp._tag} for CreateConversation.`,
          }))
        }),
      ),

    deleteConversation: conversationId =>
      sendRequest(requestId => ({
        _tag: 'DeleteConversation',
        requestId,
        params: { conversationId },
      })).pipe(
        Effect.mapError(err => Fault.make({ code: 'UNAVAILABLE', message: err.reason })),
        Effect.flatMap((resp) => {
          if (resp._tag === 'DeleteConversationOk')
            return Effect.void
          if (resp._tag === 'Error') {
            return Effect.fail(Fault.make({
              code: resp.code,
              message: `Antigravity DeleteConversation failed: ${resp.message}`,
            }))
          }
          return Effect.fail(Fault.make({
            code: 'INTERNAL',
            message: `Unexpected Antigravity bridge response ${resp._tag} for DeleteConversation.`,
          }))
        }),
      ),

    deliverWake: params =>
      sendRequest(requestId => ({
        _tag: 'DeliverWake',
        requestId,
        params,
      })).pipe(
        Effect.map((resp): DeliveryOutcome => {
          if (resp._tag === 'DeliverWakeOk') {
            if (resp.outcome._tag === 'Delivered')
              return { _tag: 'Delivered' }
            if (resp.outcome._tag === 'Relay')
              return { _tag: 'Relay', reason: resp.outcome.reason }
            return { _tag: 'Unknown', reason: resp.outcome.reason }
          }
          if (resp._tag === 'Error') {
            if (resp.code === 'NOT_FOUND' || resp.code === 'UNAVAILABLE')
              return { _tag: 'Relay', reason: `Antigravity bridge rejected wake: ${resp.message}` }
            return { _tag: 'Unknown', reason: `Antigravity bridge error: ${resp.message}` }
          }
          return {
            _tag: 'Unknown',
            reason: `Unexpected Antigravity bridge response ${resp._tag} for DeliverWake.`,
          }
        }),
        Effect.catch((err) => {
          if (err.kind === 'Offline') {
            return Effect.succeed<DeliveryOutcome>({
              _tag: 'Relay',
              reason: `${err.reason} Copy wake content to conversation ${params.conversationId}.`,
            })
          }
          return Effect.succeed<DeliveryOutcome>({
            _tag: 'Unknown',
            reason: err.reason,
          })
        }),
      ),
  }

  return { handle, listen }
}
