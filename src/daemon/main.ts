import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Config, Effect, FileSystem, Layer, Option, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { makeEffectCommandRunner } from '@/wake/codex-app'
import { makeHostDeliveryPort } from '@/wake/host-delivery'
import { makeManagedCliLifecyclePort } from '@/wake/managed-cli'
import { AnchorPathsEnvLayer, Fault, resolveAnchorPaths } from '@/wire'
import { loadPresetMap, makePresetResolverFromMap } from './presets'
import { makeAnchorDaemonLayer } from './server'

const DaemonMainLayer = Layer.unwrap(
  Effect.gen(function* () {
    const paths = yield* resolveAnchorPaths()
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const herdrEnv = yield* Config.option(Config.String('ANCHOR_HERDR'))
    const herdrEnabled = Option.isSome(herdrEnv) && (herdrEnv.value === '1' || herdrEnv.value === 'true')
    const presets = yield* loadPresetMap(paths.configDir)
    const presetResolver = makePresetResolverFromMap(presets)
    const runner = makeEffectCommandRunner(spawner)
    const deliveryPort = makeHostDeliveryPort({ runner, herdrEnabled })
    const lifecyclePort = makeManagedCliLifecyclePort({
      runner,
      herdrEnabled,
      sessionRootDir: path.join(paths.runtimeDir, 'sessions'),
      ensureDir: dir =>
        fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to create session dir ${dir}: ${err.message}` })),
        ),
      resolvePreset: presetResolver.getPreset,
    })
    return makeAnchorDaemonLayer({
      paths,
      presets,
      deliveryPort,
      lifecyclePort,
    })
  }),
).pipe(Layer.provide(Layer.merge(AnchorPathsEnvLayer, NodeServices.layer)))

Layer.launch(DaemonMainLayer).pipe(NodeRuntime.runMain)
