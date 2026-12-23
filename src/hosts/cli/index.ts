import { stdin } from 'node:process'
import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Effect, Layer } from 'effect'
import { Command } from 'effect/cli'
import { AnchorPathsEnvLayer } from '@/wire'
import { anchorCliCommand, CliTty } from './commands'

const program = Command.run(anchorCliCommand, { version: '0.2.0' }).pipe(
  Effect.provide([
    NodeServices.layer,
    AnchorPathsEnvLayer,
    Layer.succeed(CliTty, { isTty: stdin.isTTY === true }),
  ]),
)

NodeRuntime.runMain(program)
