import type { PresetMap } from './presets'
import type { DeliveryPort, ManagedLifecyclePort } from '@/wake/ports'
import type { AnchorRuntimePaths } from '@/wire'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from 'node:http'
import { NodeHttpServer, NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Layer, Option } from 'effect'
import { HttpRouter } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'
import { Reactivity } from 'effect/reactivity'
import { AnchorDaemonApi, Fault } from '@/wire'
import { EventsHandlersLive } from './events'
import { acquireDaemonLock } from './lock'
import { layerPresetResolver } from './presets'
import { CallerAuthLive, DaemonRuntimeInfo, ManagedLifecycleService, RestHandlersLive } from './rest'
import { layerWorkspaceRegistry } from './workspaces'

export interface StartAnchorDaemonOptions {
  readonly paths: AnchorRuntimePaths
  readonly configDir?: string | undefined
  readonly presets?: PresetMap | undefined
  readonly lifecyclePort?: ManagedLifecyclePort | undefined
  readonly deliveryPort?: DeliveryPort | undefined
}

export function makeAnchorDaemonLayer(options: StartAnchorDaemonOptions) {
  const { paths } = options
  const ApiRoutes = HttpApiBuilder.layer(AnchorDaemonApi).pipe(
    Layer.provide([RestHandlersLive, EventsHandlersLive]),
    Layer.provide(CallerAuthLive),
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
  )

  const DaemonLockLayer = Layer.effectDiscard(acquireDaemonLock(paths))
  const HttpServerLayer = NodeHttpServer.layer(
    () => createServer({ requestTimeout: 0, headersTimeout: 60_000 }),
    { path: paths.socketPath, gracefulShutdownTimeout: '2 seconds' },
  )
  const ChmodSocketLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.chmod(paths.socketPath, 0o600).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to chmod socket 0600: ${err.message}` })),
      )
    }),
  )
  const SocketServerLayer = Layer.provideMerge(ChmodSocketLayer, HttpServerLayer).pipe(
    Layer.provide(DaemonLockLayer),
  )

  return HttpRouter.serve(ApiRoutes).pipe(
    Layer.provide(SocketServerLayer),
    Layer.provide(Reactivity.layer),
    Layer.provide(NodeServices.layer),
  )
}
