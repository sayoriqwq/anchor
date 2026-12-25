import type { AnchorRuntimePaths, AnchorSseEvent, GlobalSseEvent } from '@/wire'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { request as httpRequest } from 'node:http'
import { NodeServices } from '@effect/platform-node'
import { describe, expect, it } from '@effect/vitest'
import { Array, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Queue, Schema, Scope, Stream } from 'effect'
import { OpenApi } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import { makeAnchorDaemonLayer } from '@/daemon/server'
import {
  AnchorPathsEnvLayer,
  AnchorRestApi,
  AskId,
  LoopbackDescriptor,
  makeScopedAnchorLoopbackClient,
  makeScopedAnchorUdsClient,
  OpId,
  Text,
  WorkspaceId,
} from '@/wire'

const decodeWs = Schema.decodeEffect(WorkspaceId)
const decodeAskId = Schema.decodeEffect(AskId)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeText = Schema.decodeEffect(Text)
const decodeLoopback = Schema.decodeUnknownEffect(Schema.fromJsonString(LoopbackDescriptor))

const E2eEnvLayer = Layer.mergeAll(NodeServices.layer, AnchorPathsEnvLayer, Reactivity.layer)

function rawLoopbackHttp(options: {
  readonly port: number
  readonly path: string
  readonly headers?: Readonly<Record<string, string>>
}) {
  return Effect.callback<{ readonly status: number, readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>, readonly body: string }>((resume) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: 'GET',
        headers: options.headers,
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => {
          resume(Effect.succeed({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
          }))
        })
      },
    )
    req.on('error', err => resume(Effect.die(err)))
    req.end()
  })
}

describe('step 6b loopback security, cross-workspace overview, global SSE, and nudge arbitration', () => {
  it.effect('exports compact named OpenAPI 3.1.0 component schemas including /v1/overview without /v1/events', () =>
    Effect.gen(function* () {
      const spec = OpenApi.fromApi(AnchorRestApi)
      const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(spec)
      expect(spec.openapi).toBe('3.1.0')
      expect(serialized).toContain('/v1/overview')
      expect(serialized).not.toContain('/v1/events')
      expect(serialized).not.toContain('x-effect-stream')
      expect(spec.components.schemas.WorkspaceView).toBeDefined()
      expect(spec.components.schemas.OverviewResponse).toBeDefined()
      expect(spec.components.schemas.InboxItem).toBeDefined()
    }))

  it.layer(E2eEnvLayer, { excludeTestServices: true })('verifies on-demand loopback, bearer/origin/host guards, overview, global SSE, nudge arbiter, and wake audit quote', (it) => {
    it.effect('keeps zero loopback descriptor when disabled and enforces strict security + cleanup when enabled', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-s6b-sec-' })

          const offRuntime = path.join(sandbox, 'off-runtime')
          const offPaths: AnchorRuntimePaths = {
            runtimeDir: offRuntime,
            socketPath: path.join(offRuntime, 'anchor.sock'),
            lockPath: path.join(offRuntime, 'daemon.lock'),
            workspacesFile: path.join(offRuntime, 'workspaces.json'),
            loopbackFile: path.join(offRuntime, 'loopback.json'),
          }
          const offScope = yield* Scope.make()
          yield* Layer.buildWithScope(makeAnchorDaemonLayer({ paths: offPaths }), offScope)
          const offExists = yield* fs.exists(offPaths.loopbackFile!)
          expect(offExists).toBe(false)
          yield* Scope.close(offScope, Exit.void)

          const onRuntime = path.join(sandbox, 'on-runtime')
          const onPaths: AnchorRuntimePaths = {
            runtimeDir: onRuntime,
            socketPath: path.join(onRuntime, 'anchor.sock'),
            lockPath: path.join(onRuntime, 'daemon.lock'),
            workspacesFile: path.join(onRuntime, 'workspaces.json'),
            loopbackFile: path.join(onRuntime, 'loopback.json'),
          }
          const onScope = yield* Scope.make()
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({
              paths: onPaths,
              loopback: { enabled: true },
            }),
            onScope,
          )
          const onExists = yield* fs.exists(onPaths.loopbackFile!)
          expect(onExists).toBe(true)
          const stat = yield* fs.stat(onPaths.loopbackFile!)
          expect(stat.mode & 0o777).toBe(0o600)

          const rawDescriptor = yield* fs.readFileString(onPaths.loopbackFile!)
          const descriptor = yield* decodeLoopback(rawDescriptor)
          expect(descriptor.host).toBe('127.0.0.1')
          expect(descriptor.port).toBeGreaterThan(0)
          expect(descriptor.token.length).toBeGreaterThanOrEqual(64)

          const missingBearer = yield* rawLoopbackHttp({
            port: descriptor.port,
            path: '/v1/status',
          })
          expect(missingBearer.status).toBe(401)
          expect(missingBearer.headers['access-control-allow-origin']).toBeUndefined()

          const wrongBearer = yield* rawLoopbackHttp({
            port: descriptor.port,
            path: '/v1/status',
            headers: { authorization: 'Bearer wrong-token' },
          })
          expect(wrongBearer.status).toBe(401)

          const crossOrigin = yield* rawLoopbackHttp({
            port: descriptor.port,
            path: '/v1/status',
            headers: {
              authorization: `Bearer ${descriptor.token}`,
              origin: 'https://evil.example',
            },
          })
          expect(crossOrigin.status).toBe(403)
          expect(crossOrigin.headers['access-control-allow-origin']).toBeUndefined()

          const badHost = yield* rawLoopbackHttp({
            port: descriptor.port,
            path: '/v1/status',
            headers: {
              authorization: `Bearer ${descriptor.token}`,
              host: 'evil.example:80',
            },
          })
          expect(badHost.status).toBe(403)

          const validClient = yield* makeScopedAnchorLoopbackClient({
            baseUrl: `http://127.0.0.1:${descriptor.port}`,
            token: descriptor.token,
            caller: { _tag: 'Board' },
          })
          const status = yield* validClient.rest.status()
          expect(status.ok).toBe(true)
          expect(status.pid).toBe(descriptor.pid)

          yield* Scope.close(onScope, Exit.void)
          const cleanedExists = yield* fs.exists(onPaths.loopbackFile!)
          expect(cleanedExists).toBe(false)
        }),
      ))

    it.effect('aggregates multi-workspace overview with unavailable isolation, streams global SSE + single-presenter nudge arbitration, and persists wake userQuote in audit', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-s6b-agg-' })
          const runtimeDir = path.join(sandbox, 'runtime')
          const paths: AnchorRuntimePaths = {
            runtimeDir,
            socketPath: path.join(runtimeDir, 'anchor.sock'),
            lockPath: path.join(runtimeDir, 'daemon.lock'),
            workspacesFile: path.join(runtimeDir, 'workspaces.json'),
            loopbackFile: path.join(runtimeDir, 'loopback.json'),
          }

          const wsAlphaRoot = path.join(sandbox, 'alpha')
          const wsBetaRoot = path.join(sandbox, 'beta')
          const wsBrokenRoot = path.join(sandbox, 'broken')
          const wsAlphaId = yield* decodeWs('alpha')
          const wsBetaId = yield* decodeWs('beta')
          const wsBrokenId = yield* decodeWs('broken')

          for (const [root, id] of [
            [wsAlphaRoot, wsAlphaId],
            [wsBetaRoot, wsBetaId],
            [wsBrokenRoot, wsBrokenId],
          ] as const) {
            yield* fs.makeDirectory(path.join(root, '.anchor'), { recursive: true })
            yield* fs.writeFileString(path.join(root, '.anchor', 'config.json'), `{"workspaceId":"${id}"}`)
          }

          const daemonScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({
              paths,
              loopback: { enabled: true },
            }),
            daemonScope,
          )

          const rawLoopback = yield* fs.readFileString(paths.loopbackFile!)
          const descriptor = yield* decodeLoopback(rawLoopback)
          const board = yield* makeScopedAnchorLoopbackClient({
            baseUrl: `http://127.0.0.1:${descriptor.port}`,
            token: descriptor.token,
            caller: { _tag: 'Board' },
          })

          yield* board.rest.workspaceOpen({
            payload: { rootPath: yield* decodeText(wsAlphaRoot) },
          })
          yield* board.rest.workspaceOpen({
            payload: { rootPath: yield* decodeText(wsBrokenRoot) },
          })
          yield* fs.remove(path.join(wsBrokenRoot, '.anchor', 'config.json'))

          const lease = yield* board.rest.leaseAcquire({
            params: { workspaceId: wsAlphaId },
            payload: {
              opId: yield* decodeOpId('op-lease-alpha'),
              holderId: yield* decodeText('fm-holder-alpha'),
              takeover: true,
            },
          })
          const fmClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Firstmate', leaseGen: lease.lease.leaseGen },
          })
          yield* fmClient.rest.askOpen({
            params: { workspaceId: wsAlphaId },
            payload: {
              opId: yield* decodeOpId('op-ask-pre'),
              askId: yield* decodeAskId('ask-pre'),
              question: yield* decodeText('Pre-existing question before desktop connects'),
            },
          })

          const overview = yield* board.rest.overview()
          expect(overview.workspaces.length).toBe(2)
          const alphaEntry = Option.getOrUndefined(Array.findFirst(overview.workspaces, w => w.workspaceId === wsAlphaId))
          const brokenEntry = Option.getOrUndefined(Array.findFirst(overview.workspaces, w => w.workspaceId === wsBrokenId))
          expect(alphaEntry?._tag).toBe('Ready')
          if (alphaEntry?._tag === 'Ready')
            expect(alphaEntry.view.inbox.length).toBe(1)
          expect(brokenEntry?._tag).toBe('Unavailable')
          if (brokenEntry?._tag === 'Unavailable')
            expect(brokenEntry.fault.code).toBe('WORKSPACE_UNINITIALIZED')

          const anonDesktopStatus = yield* rawLoopbackHttp({
            port: descriptor.port,
            path: '/v1/events?role=desktop',
            headers: {
              authorization: `Bearer ${descriptor.token}`,
            },
          })
          expect(anonDesktopStatus.status).toBe(400)
          expect(anonDesktopStatus.body).toContain('FORBIDDEN')

          const fmEvents: Array<AnchorSseEvent> = []
          const fmConnected = yield* Deferred.make<void>()
          const fmStream = yield* fmClient.events.subscribe({
            params: { workspaceId: wsAlphaId },
            query: { role: 'firstmate' },
          })
          const fmFiber = yield* Effect.forkScoped(
            Stream.runForEach(fmStream, event =>
              Effect.gen(function* () {
                fmEvents.push(event)
                if (event._tag === 'Connected')
                  yield* Deferred.succeed(fmConnected, undefined)
              })).pipe(Effect.orElseSucceed(() => undefined)),
          )
          yield* Deferred.await(fmConnected)

          const desktopQueue = yield* Queue.unbounded<GlobalSseEvent>()
          const desktopConnected = yield* Deferred.make<void>()
          const desktopScope = yield* Scope.make()
          const desktopClient = yield* makeScopedAnchorLoopbackClient({
            baseUrl: `http://127.0.0.1:${descriptor.port}`,
            token: descriptor.token,
            caller: { _tag: 'Board' },
          }).pipe(Effect.provideService(Scope.Scope, desktopScope))
          const desktopStream = yield* desktopClient.events.subscribeGlobal({
            query: { role: 'desktop' },
          }).pipe(Effect.provideService(Scope.Scope, desktopScope))
          const desktopFiber = yield* Effect.forkIn(
            Stream.runForEach(desktopStream, event =>
              Effect.gen(function* () {
                yield* Queue.offer(desktopQueue, event)
                if (event._tag === 'Connected')
                  yield* Deferred.succeed(desktopConnected, undefined)
              })).pipe(Effect.orElseSucceed(() => undefined)),
            desktopScope,
          )
          yield* Deferred.await(desktopConnected)

          yield* board.rest.workspaceOpen({
            payload: { rootPath: yield* decodeText(wsBetaRoot) },
          })

          yield* fmClient.rest.askOpen({
            params: { workspaceId: wsAlphaId },
            payload: {
              opId: yield* decodeOpId('op-ask-live-1'),
              askId: yield* decodeAskId('ask-live-1'),
              question: yield* decodeText('Choose deployment strategy?'),
            },
          })

          const wakeSent = yield* board.rest.wakeSend({
            params: { workspaceId: wsAlphaId },
            payload: {
              opId: yield* decodeOpId('op-wake-quote-1'),
              target: { _tag: 'Firstmate' },
              userQuote: yield* decodeText('帮我先核对一下回环端口鉴权'),
            },
          })
          yield* Effect.sleep('150 millis')
          yield* fmClient.rest.wakeDone({
            params: { workspaceId: wsAlphaId },
            payload: {
              opId: yield* decodeOpId('op-wake-done-1'),
              wakeId: wakeSent.wake.wakeId,
            },
          })
          const audit = yield* board.rest.auditList({
            params: { workspaceId: wsAlphaId },
            query: {},
          })
          const wakeAudit = Array.findFirst(audit.entries, e => e.verb === 'wake.send')
          expect(Option.isSome(wakeAudit)).toBe(true)
          if (Option.isSome(wakeAudit)) {
            expect((wakeAudit.value.payload as { readonly userQuote?: string }).userQuote).toBe(
              '帮我先核对一下回环端口鉴权',
            )
          }

          yield* Effect.sleep('750 millis')
          const takenDesktop = yield* Queue.takeAll(desktopQueue)
          const collectedDesktop = [...takenDesktop]
          expect(Array.some(collectedDesktop, e => e._tag === 'WorkspaceRegistered' && e.workspaceId === wsBetaId)).toBe(true)
          expect(Array.some(collectedDesktop, e => e._tag === 'WorkspaceInvalidated' && e.workspaceId === wsAlphaId && e.reason === 'store')).toBe(true)

          const desktopNudges = Array.filter(
            collectedDesktop,
            (e): e is Extract<GlobalSseEvent, { readonly _tag: 'NudgeBatch' }> => e._tag === 'NudgeBatch',
          )
          expect(desktopNudges.length).toBe(1)
          expect(desktopNudges[0]?.ids).toEqual(['ask:ask-live-1:v1'])
          expect(desktopNudges[0]?.ids).not.toContain('ask:ask-pre:v1')

          const fmNudgesDuringDesktop = Array.filter(fmEvents, e => e._tag === 'NudgeBatch')
          expect(fmNudgesDuringDesktop.length).toBe(0)

          yield* Fiber.interrupt(desktopFiber)
          yield* Scope.close(desktopScope, Exit.void)
          yield* Effect.sleep('100 millis')

          yield* fmClient.rest.askOpen({
            params: { workspaceId: wsAlphaId },
            payload: {
              opId: yield* decodeOpId('op-ask-after-disconnect'),
              askId: yield* decodeAskId('ask-after-disconnect'),
              question: yield* decodeText('Desktop closed, fallback to terminal nudge?'),
            },
          })

          yield* Effect.sleep('750 millis')
          const fmNudgesAfter = Array.filter(
            fmEvents,
            (e): e is Extract<AnchorSseEvent, { readonly _tag: 'NudgeBatch' }> => e._tag === 'NudgeBatch',
          )
          expect(fmNudgesAfter.length).toBe(1)
          expect(fmNudgesAfter[0]?.ids).toEqual(['ask:ask-after-disconnect:v1'])

          const reconnectScope = yield* Scope.make()
          const reconnectQueue = yield* Queue.unbounded<GlobalSseEvent>()
          const reconnectConnected = yield* Deferred.make<void>()
          const reconnectClient = yield* makeScopedAnchorLoopbackClient({
            baseUrl: `http://127.0.0.1:${descriptor.port}`,
            token: descriptor.token,
            caller: { _tag: 'Board' },
          }).pipe(Effect.provideService(Scope.Scope, reconnectScope))
          const reconnectStream = yield* reconnectClient.events.subscribeGlobal({
            query: { role: 'desktop' },
          }).pipe(Effect.provideService(Scope.Scope, reconnectScope))
          const reconnectFiber = yield* Effect.forkIn(
            Stream.runForEach(reconnectStream, event =>
              Effect.gen(function* () {
                yield* Queue.offer(reconnectQueue, event)
                if (event._tag === 'Connected')
                  yield* Deferred.succeed(reconnectConnected, undefined)
              })).pipe(Effect.orElseSucceed(() => undefined)),
            reconnectScope,
          )
          yield* Deferred.await(reconnectConnected)
          yield* Effect.sleep('650 millis')
          const takenReconnect = yield* Queue.takeAll(reconnectQueue)
          const reconnectEvents = [...takenReconnect]
          const reconnectNudges = Array.filter(reconnectEvents, e => e._tag === 'NudgeBatch')
          expect(reconnectNudges.length).toBe(0)
          yield* Fiber.interrupt(reconnectFiber)
          yield* Scope.close(reconnectScope, Exit.void)

          yield* Fiber.interrupt(fmFiber)
        }),
      ))
  })
})
