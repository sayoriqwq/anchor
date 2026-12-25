import { NodeHttpClient, NodePath } from '@effect/platform-node'
import { Config, Context, Effect, Layer, Option, Path, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'
import { UserDirectories } from 'effect/persistence'
import { AnchorDaemonApi, CALLER_HEADER } from './api'
import { Caller, Fault, STRICT_PARSE_OPTIONS } from './schema'

export const ANCHOR_APP_NAME = 'anchor' as const
export const ANCHOR_SOCKET_FILENAME = 'anchor.sock' as const
export const ANCHOR_LOCK_FILENAME = 'daemon.lock' as const
export const ANCHOR_WORKSPACES_FILENAME = 'workspaces.json' as const
export const ANCHOR_LOOPBACK_FILENAME = 'loopback.json' as const
const ANCHOR_ANTIGRAVITY_BRIDGE_SOCKET_FILENAME = 'bridge.sock' as const

export interface AnchorRuntimePaths {
  readonly runtimeDir: string
  readonly socketPath: string
  readonly lockPath: string
  readonly workspacesFile: string
  readonly loopbackFile?: string | undefined
  readonly antigravityBridgeSocketPath?: string | undefined
}

interface AnchorPaths extends AnchorRuntimePaths {
  readonly configDir: string
}

const CallerJson = Schema.fromJsonString(Caller)
const encodeCallerJson = Schema.encodeEffect(CallerJson)
const decodeCallerJson = Schema.decodeUnknownEffect(CallerJson, STRICT_PARSE_OPTIONS)

export const encodeCallerHeader = Effect.fn('wire/client/encodeCallerHeader')(function* (caller: Caller) {
  return yield* encodeCallerJson(caller).pipe(
    Effect.mapError(
      err =>
        Fault.make({
          code: 'INVALID_STATE',
          message: `Failed to encode caller header: ${err.message}`,
        }),
    ),
  )
})

export const decodeCallerHeader = Effect.fn('wire/client/decodeCallerHeader')(function* (
  raw: string | undefined,
) {
  if (raw === undefined)
    return Option.none<Caller>()
  const caller = yield* decodeCallerJson(raw).pipe(
    Effect.mapError(
      err =>
        Fault.make({
          code: 'INVALID_STATE',
          message: `Invalid ${CALLER_HEADER} header: ${err.message}`,
        }),
    ),
  )
  return Option.some(caller)
})

const AnchorUserDirectoriesLayer = UserDirectories.layerPlatform('linux')
export const AnchorPathsEnvLayer = Layer.merge(AnchorUserDirectoriesLayer, NodePath.layer)

export const resolveAnchorPaths = Effect.fn('wire/client/resolveAnchorPaths')(function* () {
  const dirs = yield* UserDirectories.UserDirectories
  const path = yield* Path.Path
  const overrideRuntime = yield* Config.option(Config.String('ANCHOR_RUNTIME'))
  const configDir = yield* dirs.config(ANCHOR_APP_NAME)
  const resolvedRuntime = Option.isSome(overrideRuntime)
    ? overrideRuntime.value
    : yield* dirs.state(ANCHOR_APP_NAME)
  return {
    configDir,
    runtimeDir: resolvedRuntime,
    socketPath: path.join(resolvedRuntime, ANCHOR_SOCKET_FILENAME),
    lockPath: path.join(resolvedRuntime, ANCHOR_LOCK_FILENAME),
    workspacesFile: path.join(resolvedRuntime, ANCHOR_WORKSPACES_FILENAME),
    loopbackFile: path.join(resolvedRuntime, ANCHOR_LOOPBACK_FILENAME),
    antigravityBridgeSocketPath: path.join(resolvedRuntime, ANCHOR_ANTIGRAVITY_BRIDGE_SOCKET_FILENAME),
  } satisfies AnchorPaths
})

interface AnchorClientOptions {
  readonly socketPath: string
  readonly caller?: Caller | undefined
}

const makeAnchorUdsClient = Effect.fn('wire/client/makeAnchorUdsClient')(function* (
  options: Omit<AnchorClientOptions, 'socketPath'>,
) {
  let callerHeader = Option.none<string>()
  if (options.caller !== undefined) {
    const encoded = yield* encodeCallerHeader(options.caller)
    callerHeader = Option.some(encoded)
  }

  return yield* HttpApiClient.make(AnchorDaemonApi, {
    baseUrl: 'http://localhost',
    transformClient: client =>
      client.pipe(
        HttpClient.mapRequest(request =>
          Option.isSome(callerHeader)
            ? HttpClientRequest.setHeader(request, CALLER_HEADER, callerHeader.value)
            : request,
        ),
      ),
  })
})

export const makeScopedAnchorUdsClient = Effect.fn('wire/client/makeScopedAnchorUdsClient')(function* (
  options: AnchorClientOptions,
) {
  const httpServices = yield* Layer.build(
    NodeHttpClient.layerNodeHttpOptions({ socketPath: options.socketPath }),
  )
  const httpClient = Context.get(httpServices, HttpClient.HttpClient)
  return yield* makeAnchorUdsClient(options).pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  )
})

interface AnchorLoopbackClientOptions {
  readonly baseUrl: string
  readonly token: string
  readonly caller?: Caller | undefined
}

export const makeScopedAnchorLoopbackClient = Effect.fn('wire/client/makeScopedAnchorLoopbackClient')(function* (
  options: AnchorLoopbackClientOptions,
) {
  let callerHeader = Option.none<string>()
  if (options.caller !== undefined) {
    const encoded = yield* encodeCallerHeader(options.caller)
    callerHeader = Option.some(encoded)
  }

  const httpServices = yield* Layer.build(NodeHttpClient.layerNodeHttp)
  const httpClient = Context.get(httpServices, HttpClient.HttpClient)

  return yield* HttpApiClient.make(AnchorDaemonApi, {
    baseUrl: options.baseUrl,
    transformClient: client =>
      client.pipe(
        HttpClient.mapRequest((request) => {
          const authed = HttpClientRequest.bearerToken(request, options.token)
          return Option.isSome(callerHeader)
            ? HttpClientRequest.setHeader(authed, CALLER_HEADER, callerHeader.value)
            : authed
        }),
      ),
  }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))
})
