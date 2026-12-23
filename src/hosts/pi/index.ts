import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { NodeFileSystem } from '@effect/platform-node'
import { Config, Effect, Fiber, FileSystem, Layer, ManagedRuntime, Option, Path, Schema } from 'effect'
import {
  AnchorPathsEnvLayer,
  GenerationFromString,
  resolveAnchorPaths,
  STRICT_PARSE_OPTIONS,
  Text,
  TrackId,
  WorkspaceConfig,
  WorkspaceId,
} from '@/wire'
import { runPiWakeSubscription } from './wake-consumer'

const WorkspaceConfigJson = Schema.fromJsonString(WorkspaceConfig)
const decodeWorkspaceConfig = Schema.decodeUnknownEffect(WorkspaceConfigJson, STRICT_PARSE_OPTIONS)
const decodeTextOption = Schema.decodeUnknownOption(Text)

const readMateBindingConfig = Effect.gen(function* () {
  const wsOpt = yield* Config.option(Config.String('ANCHOR_WORKSPACE'))
  const trackOpt = yield* Config.option(Config.String('ANCHOR_TRACK'))
  const genOpt = yield* Config.option(Config.String('ANCHOR_GENERATION'))
  if (Option.isNone(wsOpt) || Option.isNone(trackOpt) || Option.isNone(genOpt))
    return Option.none()

  const workspaceId = yield* Schema.decodeEffect(WorkspaceId)(wsOpt.value)
  const trackId = yield* Schema.decodeEffect(TrackId)(trackOpt.value)
  const generation = yield* Schema.decodeEffect(GenerationFromString)(genOpt.value)
  const expectedSessionFileOpt = yield* Config.option(Config.String('ANCHOR_SESSION_FILE'))
  return Option.some({
    workspaceId,
    trackId,
    generation,
    expectedSessionFile: Option.getOrUndefined(expectedSessionFileOpt),
  })
})

const findMatchingWorkspaceRoot = Effect.fn('hosts/pi/findMatchingWorkspaceRoot')(function* (
  startDir: string,
  expectedWorkspaceId: WorkspaceId,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let current = path.resolve(startDir)

  while (true) {
    const configPath = path.join(current, '.anchor', 'config.json')
    const exists = yield* fs.exists(configPath).pipe(Effect.orElseSucceed(() => false))
    if (exists) {
      const raw = yield* fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => ''))
      const parsed = yield* decodeWorkspaceConfig(raw).pipe(Effect.option)
      if (Option.isSome(parsed) && parsed.value.workspaceId === expectedWorkspaceId)
        return Option.some(current)
    }
    const parent = path.dirname(current)
    if (parent === current)
      return Option.none<string>()
    current = parent
  }
})

export default function anchorPiExtension(pi: ExtensionAPI): void {
  const runtime = ManagedRuntime.make(Layer.merge(AnchorPathsEnvLayer, NodeFileSystem.layer))
  let activeFiber: Fiber.Fiber<void, never> | undefined
  let lifecycleQueue: Promise<void> = Promise.resolve()

  const interruptActive = (): Promise<void> => {
    const running = activeFiber
    activeFiber = undefined
    if (running === undefined)
      return Promise.resolve()
    return runtime.runPromise(Fiber.interrupt(running)).then(() => undefined, () => undefined)
  }

  pi.on('session_start', (_event, ctx: ExtensionContext) => {
    lifecycleQueue = lifecycleQueue
      .then(() => interruptActive())
      .then(() => {
        const startEffect = Effect.gen(function* () {
          const bindingOpt = yield* readMateBindingConfig
          if (Option.isNone(bindingOpt))
            return
          const binding = bindingOpt.value
          const currentSessionFile = ctx.sessionManager.getSessionFile()
          if (currentSessionFile === undefined) {
            yield* Effect.logWarning(
              'Skipping Anchor Pi subscription: active Pi session has no sessionFile (--no-session mode).',
            )
            return
          }
          const verifiedSessionFileOpt = decodeTextOption(currentSessionFile)
          if (Option.isNone(verifiedSessionFileOpt)) {
            yield* Effect.logWarning(
              `Skipping Anchor Pi subscription: invalid sessionFile "${currentSessionFile}".`,
            )
            return
          }
          if (
            binding.expectedSessionFile !== undefined
            && currentSessionFile !== binding.expectedSessionFile
          ) {
            yield* Effect.logWarning(
              `Skipping Anchor Pi subscription: active session ${currentSessionFile} does not match ANCHOR_SESSION_FILE ${binding.expectedSessionFile}.`,
            )
            return
          }

          const paths = yield* resolveAnchorPaths()
          const matchedRoot = yield* findMatchingWorkspaceRoot(ctx.cwd, binding.workspaceId)

          yield* runPiWakeSubscription({
            socketPath: paths.socketPath,
            workspaceId: binding.workspaceId,
            workspaceRoot: Option.getOrUndefined(matchedRoot),
            trackId: binding.trackId,
            generation: binding.generation,
            sessionFile: verifiedSessionFileOpt.value,
            autoReconnect: true,
            host: {
              appendEntry: (customType, data) => pi.appendEntry(customType, data),
              sendMessage: (message, opts) => pi.sendMessage(message, opts),
              getSessionEntries: () => ctx.sessionManager.getEntries(),
            },
          })
        }).pipe(
          Effect.tapError(err => Effect.logError(`Anchor Pi extension subscription failed: ${String(err)}`)),
          Effect.orElseSucceed(() => undefined),
        )

        activeFiber = runtime.runFork(startEffect)
      })
    return lifecycleQueue
  })

  pi.on('session_shutdown', () => {
    lifecycleQueue = lifecycleQueue
      .then(() => interruptActive())
      .then(() => runtime.dispose().then(() => undefined, () => undefined))
    return lifecycleQueue
  })
}
