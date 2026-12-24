import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Config, Effect, Layer, Option, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { makeEffectCommandRunner } from '@/wake/codex-app'
import { makeHostDeliveryPort } from '@/wake/host-delivery'
import { makeManagedCliLifecyclePort } from '@/wake/managed-cli'
import { AnchorPathsEnvLayer, resolveAnchorPaths } from '@/wire'
import { makeAnchorDaemonLayer } from './server'

const DaemonMainLayer = Layer.unwrap(
  Effect.gen(function* () {
    const paths = yield* resolveAnchorPaths()
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const herdrEnv = yield* Config.option(Config.String('ANCHOR_HERDR'))
    const herdrEnabled = Option.isSome(herdrEnv) && (herdrEnv.value === '1' || herdrEnv.value === 'true')
    const runner = makeEffectCommandRunner(spawner)
    const deliveryPort = makeHostDeliveryPort({ runner, herdrEnabled })
    const lifecyclePort = makeManagedCliLifecyclePort({
      runner,
      herdrEnabled,
      sessionRootDir: path.join(paths.runtimeDir, 'sessions'),
    })
    return makeAnchorDaemonLayer({
      paths,
      configDir: paths.configDir,
      deliveryPort,
      lifecyclePort,
    })
  }),
).pipe(Layer.provide(Layer.merge(AnchorPathsEnvLayer, NodeServices.layer)))

Layer.launch(DaemonMainLayer).pipe(NodeRuntime.runMain)
