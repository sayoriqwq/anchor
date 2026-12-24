import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { PiToolRole } from './tools'
import type { Generation } from '@/wire'
import { NodeServices } from '@effect/platform-node'
import { Config, Effect, Fiber, FileSystem, Layer, ManagedRuntime, Option, Path, Schema } from 'effect'
import {
  AnchorPathsEnvLayer,
  GenerationFromString,
  makeScopedAnchorUdsClient,
  MateId,
  OpId,
  resolveAnchorPaths,
  STRICT_PARSE_OPTIONS,
  Text,
  WorkspaceConfig,
  WorkspaceId,
} from '@/wire'
import { createCrewBoardComponent } from './crew-tui'
import { registerAnchorPiTools } from './tools'
import { runPiFirstmateWakeSubscription, runPiWakeSubscription } from './wake-consumer'

const WorkspaceConfigJson = Schema.fromJsonString(WorkspaceConfig)
const decodeWorkspaceConfig = Schema.decodeUnknownEffect(WorkspaceConfigJson, STRICT_PARSE_OPTIONS)
const decodeTextOption = Schema.decodeUnknownOption(Text)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeText = Schema.decodeEffect(Text)

type ExtensionModeConfig
  = | {
    readonly mode: 'firstmate'
    readonly workspaceId: WorkspaceId
    readonly holderId: string
  }
  | {
    readonly mode: 'mate'
    readonly workspaceId: WorkspaceId
    readonly mateId: MateId
    readonly generation: Generation
    readonly expectedSessionFile: string | undefined
  }

const readExtensionConfig: Effect.Effect<
  Option.Option<ExtensionModeConfig>,
  Config.ConfigError | Schema.SchemaError
> = Effect.gen(function* () {
  const wsOpt = yield* Config.option(Config.String('ANCHOR_WORKSPACE'))
  if (Option.isNone(wsOpt))
    return Option.none<ExtensionModeConfig>()
  const workspaceId = yield* Schema.decodeEffect(WorkspaceId)(wsOpt.value)
  const roleOpt = yield* Config.option(Config.String('ANCHOR_ROLE'))
  const mateOpt = yield* Config.option(Config.String('ANCHOR_MATE'))
  const genOpt = yield* Config.option(Config.String('ANCHOR_GENERATION'))

  if (Option.isSome(roleOpt) && roleOpt.value === 'firstmate') {
    const holderOpt = yield* Config.option(Config.String('ANCHOR_HOLDER_ID'))
    return Option.some<ExtensionModeConfig>({
      mode: 'firstmate',
      workspaceId,
      holderId: Option.getOrElse(holderOpt, () => `pi-firstmate-${workspaceId}`),
    })
  }

  if (Option.isNone(mateOpt) || Option.isNone(genOpt))
    return Option.none<ExtensionModeConfig>()

  const mateId = yield* Schema.decodeEffect(MateId)(mateOpt.value)
  const generation = yield* Schema.decodeEffect(GenerationFromString)(genOpt.value)
  const expectedSessionFileOpt = yield* Config.option(Config.String('ANCHOR_SESSION_FILE'))
  return Option.some<ExtensionModeConfig>({
    mode: 'mate',
    workspaceId,
    mateId,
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
  const runtime = ManagedRuntime.make(Layer.merge(AnchorPathsEnvLayer, NodeServices.layer))
  let activeFiber: Fiber.Fiber<void, never> | undefined
  let lifecycleQueue: Promise<void> = Promise.resolve()
  let activeToolContext: Option.Option<{
    readonly socketPath: string
    readonly workspaceId: WorkspaceId
    readonly cwd: string
    readonly role: PiToolRole
  }> = Option.none()

  registerAnchorPiTools({
    pi,
    getContext: () => activeToolContext,
    isSessionActive: () => Option.isSome(activeToolContext),
    runEffect: eff => runtime.runPromise(eff),
  })

  pi.registerCommand('crew', {
    description: 'Open Anchor Crew interactive Inbox & Now board',
    handler: (_args, ctx) => {
      const toolCtxOpt = activeToolContext
      if (Option.isNone(toolCtxOpt)) {
        ctx.ui.notify('Anchor Crew: session is not bound to an initialized workspace.', 'warning')
        return Promise.resolve()
      }
      const toolCtx = toolCtxOpt.value
      const loadView = () =>
        runtime.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* makeScopedAnchorUdsClient({
                socketPath: toolCtx.socketPath,
                caller: { _tag: 'Board' },
              })
              return yield* client.rest.view({
                params: { workspaceId: toolCtx.workspaceId },
              })
            }),
          ),
        )

      return loadView().then((initialView) => {
        if (!ctx.hasUI) {
          ctx.ui.notify(
            `Anchor ${initialView.workspaceId}: inbox=${initialView.inbox.length} waiting=${initialView.waiting.length} mates=${initialView.mates.length}`,
            'info',
          )
          return
        }

        return ctx.ui.custom<void>((tui, _theme, _kb, done) =>
          createCrewBoardComponent(initialView, (action, state) => {
            if (action._tag === 'Close') {
              done(undefined)
              return
            }
            if (action._tag === 'Refresh') {
              void loadView().then((fresh) => {
                state.view = fresh
                tui.requestRender()
              })
              return
            }
            if (action._tag === 'SelectInboxItem') {
              const item = action.item
              if (item._tag === 'WakeNeedsRelay')
                ctx.ui.notify(`NeedsRelay (${item.wakeId}): ${item.reason}`, 'info')
              else if (item._tag === 'WakeUnknownCheck')
                ctx.ui.notify(`UnknownCheck (${item.wakeId}): verify target host before retrying`, 'warning')
              else
                ctx.ui.notify(`Selected ${item._tag} — use anchor CLI or tool to settle with user quote`, 'info')
            }
          }))
      })
    },
  })

  const interruptActive = (): Promise<void> => {
    const running = activeFiber
    activeFiber = undefined
    activeToolContext = Option.none()
    if (running === undefined)
      return Promise.resolve()
    return runtime.runPromise(Fiber.interrupt(running)).then(() => undefined, () => undefined)
  }

  pi.on('session_start', (_event, ctx: ExtensionContext) => {
    lifecycleQueue = lifecycleQueue
      .then(() => interruptActive())
      .then(() => {
        const startEffect = Effect.gen(function* () {
          const cfgOpt = yield* readExtensionConfig
          if (Option.isNone(cfgOpt))
            return
          const cfg = cfgOpt.value
          const paths = yield* resolveAnchorPaths()
          const matchedRoot = yield* findMatchingWorkspaceRoot(ctx.cwd, cfg.workspaceId)

          if (cfg.mode === 'firstmate') {
            const leaseResult = yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* makeScopedAnchorUdsClient({
                  socketPath: paths.socketPath,
                  caller: { _tag: 'Board' },
                })
                if (Option.isSome(matchedRoot)) {
                  const rootPath = yield* decodeText(matchedRoot.value)
                  yield* client.rest.workspaceOpen({
                    payload: { rootPath },
                  })
                }
                const opId = yield* decodeOpId(`pi-fm-lease-${cfg.workspaceId}`)
                const holderId = yield* decodeText(cfg.holderId)
                return yield* client.rest.leaseAcquire({
                  params: { workspaceId: cfg.workspaceId },
                  payload: { opId, holderId, takeover: false },
                })
              }),
            )
            if (!leaseResult.acquired) {
              yield* Effect.logWarning(
                `Anchor Firstmate yielded read-only to active holder ${leaseResult.yieldedTo ?? 'unknown'}.`,
              )
              return
            }
            activeToolContext = Option.some({
              socketPath: paths.socketPath,
              workspaceId: cfg.workspaceId,
              cwd: ctx.cwd,
              role: { _tag: 'Firstmate', leaseGen: leaseResult.lease.leaseGen },
            })
            yield* runPiFirstmateWakeSubscription({
              socketPath: paths.socketPath,
              workspaceId: cfg.workspaceId,
              workspaceRoot: Option.getOrUndefined(matchedRoot),
              leaseGen: leaseResult.lease.leaseGen,
              autoReconnect: true,
              host: {
                appendEntry: (customType, data) => pi.appendEntry(customType, data),
                sendMessage: (message, opts) => pi.sendMessage(message, opts),
                getSessionEntries: () => ctx.sessionManager.getEntries(),
              },
            })
            return
          }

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
            cfg.expectedSessionFile !== undefined
            && currentSessionFile !== cfg.expectedSessionFile
          ) {
            yield* Effect.logWarning(
              `Skipping Anchor Pi subscription: active session ${currentSessionFile} does not match ANCHOR_SESSION_FILE ${cfg.expectedSessionFile}.`,
            )
            return
          }

          activeToolContext = Option.some({
            socketPath: paths.socketPath,
            workspaceId: cfg.workspaceId,
            cwd: ctx.cwd,
            role: { _tag: 'Mate', mateId: cfg.mateId, generation: cfg.generation },
          })

          yield* runPiWakeSubscription({
            socketPath: paths.socketPath,
            workspaceId: cfg.workspaceId,
            workspaceRoot: Option.getOrUndefined(matchedRoot),
            mateId: cfg.mateId,
            generation: cfg.generation,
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
