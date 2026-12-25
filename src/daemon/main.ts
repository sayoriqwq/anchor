import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Config, Effect, FileSystem, Layer, Option, Path, String as Str } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { makeDeferredAntigravityBridge } from '@/wake/antigravity-bridge'
import { makeEffectCommandRunner } from '@/wake/codex-app'
import { makeAppProvisionPort, makeHostDeliveryPort } from '@/wake/host-delivery'
import { makeManagedCliLifecyclePort } from '@/wake/managed-cli'
import { AnchorPathsEnvLayer, Fault, resolveAnchorPaths } from '@/wire'
import { loadPresetMap, makePresetResolverFromMap } from './presets'
import { makeAnchorDaemonLayer } from './server'

function parseLoopbackPort(raw: Option.Option<string>): number | undefined {
  if (Option.isNone(raw))
    return undefined
  const trimmed = Str.trim(raw.value)
  if (!/^\d+$/.test(trimmed))
    return undefined
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535
    ? parsed
    : undefined
}

const DaemonMainLayer = Layer.unwrap(
  Effect.gen(function* () {
    const paths = yield* resolveAnchorPaths()
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const herdrEnv = yield* Config.option(Config.String('ANCHOR_HERDR'))
    const herdrEnabled = Option.isSome(herdrEnv) && (herdrEnv.value === '1' || herdrEnv.value === 'true')
    const loopbackEnv = yield* Config.option(Config.String('ANCHOR_LOOPBACK'))
    const loopbackEnabled = Option.isSome(loopbackEnv) && (loopbackEnv.value === '1' || loopbackEnv.value === 'true')
    const loopbackPortEnv = yield* Config.option(Config.String('ANCHOR_LOOPBACK_PORT'))
    const loopbackPort = parseLoopbackPort(loopbackPortEnv)
    const codexBinEnv = yield* Config.option(Config.String('ANCHOR_CODEX_BIN'))
    const codexHomeEnv = yield* Config.option(Config.String('CODEX_HOME'))
    const pathEnv = yield* Config.option(Config.String('PATH'))
    const codexAutoDaemonEnv = yield* Config.option(Config.String('ANCHOR_CODEX_AUTO_DAEMON'))
    const codexAutoStartDaemon = Option.isNone(codexAutoDaemonEnv)
      || (codexAutoDaemonEnv.value !== '0' && codexAutoDaemonEnv.value !== 'false')
    const presets = yield* loadPresetMap(paths.configDir)
    const presetResolver = makePresetResolverFromMap(presets)
    const runner = makeEffectCommandRunner(spawner)
    const antigravityBridge = makeDeferredAntigravityBridge()
    const appHosts = {
      codex: {
        runner,
        codexBin: Option.getOrUndefined(codexBinEnv),
        codexHome: Option.getOrUndefined(codexHomeEnv),
        pathEnv: Option.getOrUndefined(pathEnv),
        autoStartDaemon: codexAutoStartDaemon,
      },
      antigravityBridge: antigravityBridge.handle,
    }
    const deliveryPort = makeHostDeliveryPort({
      ...appHosts,
      herdrEnabled,
    })
    const appProvisionPort = makeAppProvisionPort(appHosts)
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
      appProvisionPort,
      lifecyclePort,
      startAntigravityBridge: antigravityBridge.listen(paths.antigravityBridgeSocketPath),
      ...(loopbackEnabled
        ? {
            loopback: {
              enabled: true,
              ...(loopbackPort !== undefined
                ? { port: loopbackPort }
                : {}),
            },
          }
        : {}),
    })
  }),
).pipe(Layer.provide(Layer.merge(AnchorPathsEnvLayer, NodeServices.layer)))

Layer.launch(DaemonMainLayer).pipe(NodeRuntime.runMain)
