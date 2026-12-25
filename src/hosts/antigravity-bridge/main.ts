import { NodeHttpClient, NodeRuntime, NodeServices } from '@effect/platform-node'
import { Config, Effect, Layer, Option, Path } from 'effect'
import { HttpClient } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import { AnchorPathsEnvLayer, resolveAnchorPaths } from '@/wire'
import { runAntigravityBridgeClient } from './client'

const BridgeMainLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const paths = yield* resolveAnchorPaths()
    const path = yield* Path.Path
    const httpClient = yield* HttpClient.HttpClient
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const lsAddress = yield* Config.option(Config.String('ANTIGRAVITY_LS_ADDRESS'))
    const csrfToken = yield* Config.option(Config.String('ANTIGRAVITY_CSRF_TOKEN'))
    const execDataDir = yield* Config.option(Config.String('ANTIGRAVITY_EXECUTABLE_DATA_DIR'))
    const dataDir = Option.isSome(execDataDir) && execDataDir.value.length > 0
      ? execDataDir.value
      : path.join(paths.runtimeDir, 'antigravity-bridge')

    yield* runAntigravityBridgeClient({
      bridgeSocketPath: paths.antigravityBridgeSocketPath,
      lsAddress: Option.getOrUndefined(lsAddress),
      csrfToken: Option.getOrUndefined(csrfToken),
      dataDir,
      httpClient,
      spawner,
    })
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      AnchorPathsEnvLayer,
      NodeServices.layer,
      NodeHttpClient.layerNodeHttp,
    ),
  ),
)

Layer.launch(BridgeMainLayer).pipe(NodeRuntime.runMain)
