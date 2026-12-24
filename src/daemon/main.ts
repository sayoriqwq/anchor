import { NodeRuntime } from '@effect/platform-node'
import { Effect, Layer } from 'effect'
import { AnchorPathsEnvLayer, resolveAnchorPaths } from '@/wire'
import { makeAnchorDaemonLayer } from './server'

const DaemonMainLayer = Layer.unwrap(
  Effect.gen(function* () {
    const paths = yield* resolveAnchorPaths()
    return makeAnchorDaemonLayer({ paths, configDir: paths.configDir })
  }),
).pipe(Layer.provide(AnchorPathsEnvLayer))

Layer.launch(DaemonMainLayer).pipe(NodeRuntime.runMain)
