import { stdin, stdout } from 'node:process'
import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Effect, Layer } from 'effect'
import { Command } from 'effect/cli'
import { AnchorPathsEnvLayer, resolveAnchorPaths } from '@/wire'
import { EMPTY_SURFACE_CONFIG, loadSurfaceConfig } from '../surface/config'
import { makeHerdrTerminalSurface, TerminalSurface } from '../surface/terminal'
import { anchorCliCommand, CliSurfacePrompt, CliTty, makeDefaultCliSurfacePrompt } from './commands'

const program = Effect.gen(function* () {
  const paths = yield* resolveAnchorPaths()
  const surfaceConfig = yield* loadSurfaceConfig(paths.configDir).pipe(
    Effect.orElseSucceed(() => EMPTY_SURFACE_CONFIG),
  )
  const surface = yield* makeHerdrTerminalSurface({
    enabled: surfaceConfig.herdr?.enabled === true,
    session: surfaceConfig.herdr?.session,
  })
  const prompt = yield* makeDefaultCliSurfacePrompt
  yield* Command.run(anchorCliCommand, { version: '0.2.0' }).pipe(
    Effect.provideService(TerminalSurface, surface),
    Effect.provideService(CliSurfacePrompt, prompt),
  )
}).pipe(
  Effect.provide([
    NodeServices.layer,
    AnchorPathsEnvLayer,
    Layer.succeed(CliTty, { isTty: stdin.isTTY === true && stdout.isTTY === true }),
  ]),
)

NodeRuntime.runMain(program)
