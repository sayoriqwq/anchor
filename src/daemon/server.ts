import type { Scope } from 'effect'
import type { PresetMap } from './presets'
import type { AppProvisionPort, DeliveryPort, ManagedLifecyclePort } from '@/wake/ports'
import type { AnchorRuntimePaths } from '@/wire'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { randomBytes, timingSafeEqual } from 'node:crypto'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from 'node:http'
import { pid } from 'node:process'
import { NodeHttpServer } from '@effect/platform-node'
import { Effect, FileSystem, Layer, Option, Path, Schema, String as Str } from 'effect'
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import {
  ANCHOR_LOOPBACK_FILENAME,
  AnchorDaemonApi,
  Fault,
  LoopbackDescriptor,
  Nat,
  Text,
} from '@/wire'
import { EventsHandlersLive } from './events'
import { acquireDaemonLock } from './lock'
import { NudgeArbiterLive } from './nudge-arbiter'
import { layerPresetResolver } from './presets'
import { AppProvisionService, CallerAuthLive, DaemonRuntimeInfo, ManagedLifecycleService, RestHandlersLive } from './rest'
import { layerWorkspaceRegistry } from './workspaces'

interface LoopbackServerOptions {
  readonly enabled: boolean
  readonly port?: number | undefined
}

export interface StartAnchorDaemonOptions {
  readonly paths: AnchorRuntimePaths
  readonly configDir?: string | undefined
  readonly presets?: PresetMap | undefined
  readonly lifecyclePort?: ManagedLifecyclePort | undefined
  readonly appProvisionPort?: AppProvisionPort | undefined
  readonly deliveryPort?: DeliveryPort | undefined
  readonly startAntigravityBridge?: Effect.Effect<void, Fault, Scope.Scope> | undefined
  readonly loopback?: LoopbackServerOptions | undefined
}

const LoopbackDescriptorJson = Schema.fromJsonString(LoopbackDescriptor)
const encodeLoopbackDescriptor = Schema.encodeEffect(LoopbackDescriptorJson)
const encodeFaultJson = Schema.encodeEffect(Schema.fromJsonString(Fault))
const decodeNat = Schema.decodeEffect(Nat)
const decodeText = Schema.decodeEffect(Text)
const utf8Encoder = new TextEncoder()

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = utf8Encoder.encode(provided)
  const b = utf8Encoder.encode(expected)
  if (a.byteLength !== b.byteLength)
    return false
  return timingSafeEqual(a, b)
}

function loopbackFaultResponse(status: number, code: 'FORBIDDEN' | 'INVALID_STATE', message: string) {
  return encodeFaultJson(Fault.make({ code, message })).pipe(
    Effect.orElseSucceed(() => `{"_tag":"Fault","code":"${code}","message":"${message}"}`),
    Effect.map(body =>
      HttpServerResponse.text(body, {
        status,
        contentType: 'application/json',
      }),
    ),
  )
}

function guardLoopbackRequest<E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  expectedToken: string,
  boundPort: number,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | HttpServerRequest.HttpServerRequest> {
  const allowedHosts = new Set([
    `127.0.0.1:${boundPort}`,
    `localhost:${boundPort}`,
  ])
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const origin = Headers.get(request.headers, 'origin')
    if (Option.isSome(origin)) {
      return yield* loopbackFaultResponse(
        403,
        'FORBIDDEN',
        'Cross-origin browser requests with an Origin header are rejected on Anchor loopback.',
      )
    }
    const hostOpt = Headers.get(request.headers, 'host')
    if (Option.isNone(hostOpt) || !allowedHosts.has(Str.toLowerCase(hostOpt.value))) {
      return yield* loopbackFaultResponse(
        403,
        'FORBIDDEN',
        'Invalid Host header on Anchor loopback listener.',
      )
    }
    const authOpt = Headers.get(request.headers, 'authorization')
    if (Option.isNone(authOpt) || !Str.startsWith('Bearer ')(authOpt.value)) {
      return yield* loopbackFaultResponse(
        401,
        'FORBIDDEN',
        'Missing Bearer token for Anchor loopback listener.',
      )
    }
    const suppliedToken = Str.slice('Bearer '.length)(authOpt.value)
    if (!constantTimeTokenMatch(suppliedToken, expectedToken)) {
      return yield* loopbackFaultResponse(
        401,
        'FORBIDDEN',
        'Invalid Bearer token for Anchor loopback listener.',
      )
    }
    return yield* app
  })
}

export function makeAnchorDaemonLayer(options: StartAnchorDaemonOptions) {
  const { paths } = options
  const ApiRoutes = HttpApiBuilder.layer(AnchorDaemonApi).pipe(
    Layer.provide([RestHandlersLive, EventsHandlersLive]),
    Layer.provide(CallerAuthLive),
    Layer.provide(NudgeArbiterLive),
    Layer.provide(
      layerWorkspaceRegistry({
        workspacesFile: paths.workspacesFile,
        deliveryPort: options.deliveryPort,
      }),
    ),
    Layer.provide(layerPresetResolver({ configDir: options.configDir, presets: options.presets })),
    Layer.provide(Layer.succeed(DaemonRuntimeInfo, { socketPath: paths.socketPath })),
    Layer.provide(
      Layer.succeed(
        ManagedLifecycleService,
        options.lifecyclePort !== undefined
          ? Option.some(options.lifecyclePort)
          : Option.none(),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        AppProvisionService,
        options.appProvisionPort !== undefined
          ? Option.some(options.appProvisionPort)
          : Option.none(),
      ),
    ),
  )

  const ServeAllLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      yield* acquireDaemonLock(paths)
      if (options.startAntigravityBridge !== undefined)
        yield* options.startAntigravityBridge
      const loopbackFile = paths.loopbackFile ?? path.join(paths.runtimeDir, ANCHOR_LOOPBACK_FILENAME)
      yield* fs.remove(loopbackFile, { force: true }).pipe(Effect.orElseSucceed(() => undefined))

      const httpApp = yield* HttpRouter.toHttpEffect(ApiRoutes)

      const udsServer = yield* NodeHttpServer.make(
        () => createServer({ requestTimeout: 0, headersTimeout: 60_000 }),
        { path: paths.socketPath, gracefulShutdownTimeout: '2 seconds' },
      )
      yield* fs.chmod(paths.socketPath, 0o600).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to chmod socket 0600: ${err.message}` })),
      )
      yield* udsServer.serve(httpApp)

      if (options.loopback?.enabled === true) {
        const tokenRaw = randomBytes(32).toString('hex')
        const token = yield* decodeText(tokenRaw).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        const requestedPort = options.loopback.port ?? 0
        const loopbackServer = yield* NodeHttpServer.make(
          () => createServer({ requestTimeout: 0, headersTimeout: 60_000 }),
          { host: '127.0.0.1', port: requestedPort, gracefulShutdownTimeout: '2 seconds' },
        )
        if (loopbackServer.address._tag !== 'InetAddressV4') {
          return yield* Fault.make({
            code: 'INTERNAL',
            message: 'Anchor loopback listener did not bind to an IPv4 address.',
          })
        }
        const boundPort = loopbackServer.address.port
        const currentPid = yield* decodeNat(pid).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )

        yield* loopbackServer.serve(guardLoopbackRequest(httpApp, tokenRaw, boundPort))

        const encoded = yield* encodeLoopbackDescriptor({
          version: 'v1',
          host: '127.0.0.1',
          port: boundPort,
          token,
          pid: currentPid,
        }).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        const tmpPath = `${loopbackFile}.tmp.${pid}`
        yield* fs.writeFileString(tmpPath, `${encoded}\n`, { mode: 0o600 }).pipe(
          Effect.andThen(fs.chmod(tmpPath, 0o600)),
          Effect.andThen(fs.rename(tmpPath, loopbackFile)),
          Effect.onError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined))),
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to persist loopback descriptor: ${err.message}` })),
        )
        yield* Effect.addFinalizer(() =>
          fs.remove(loopbackFile, { force: true }).pipe(Effect.orElseSucceed(() => undefined)),
        )
      }
    }),
  )

  return ServeAllLayer.pipe(
    Layer.provide(Reactivity.layer),
    Layer.provide(NodeHttpServer.layerHttpServices),
  )
}
