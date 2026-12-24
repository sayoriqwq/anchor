import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { CrewBoardAction } from './crew-tui'
import type { PiToolRole } from './tools'
import type { Generation, WorkspaceId } from '@/wire'
import { pid } from 'node:process'
import { NodeServices } from '@effect/platform-node'
import { Array, Clock, Config, Effect, Fiber, FileSystem, Layer, ManagedRuntime, Option, Path, Random, Schema, String } from 'effect'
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
  WorkspaceId as WorkspaceIdSchema,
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
    readonly holderId: string | undefined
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
  const workspaceId = yield* Schema.decodeEffect(WorkspaceIdSchema)(wsOpt.value)
  const roleOpt = yield* Config.option(Config.String('ANCHOR_ROLE'))
  const mateOpt = yield* Config.option(Config.String('ANCHOR_MATE'))
  const genOpt = yield* Config.option(Config.String('ANCHOR_GENERATION'))

  if (Option.isSome(roleOpt) && roleOpt.value === 'firstmate') {
    const holderOpt = yield* Config.option(Config.String('ANCHOR_HOLDER_ID'))
    return Option.some<ExtensionModeConfig>({
      mode: 'firstmate',
      workspaceId,
      holderId: Option.getOrUndefined(holderOpt),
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

function makeUniqueOpId(prefix: string) {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const nonce = yield* Random.nextIntBetween(0, 1_679_616)
    return yield* decodeOpId(`${prefix}-${now}-${pid}-${nonce.toString(36)}`)
  })
}

export default function anchorPiExtension(pi: ExtensionAPI): void {
  const runtime = ManagedRuntime.make(Layer.merge(AnchorPathsEnvLayer, NodeServices.layer))
  let activeFiber: Fiber.Fiber<void, never> | undefined
  let lifecycleQueue: Promise<void> = Promise.resolve()
  let activeToken = 0
  let activeToolContext: Option.Option<{
    readonly socketPath: string
    readonly workspaceId: WorkspaceId
    readonly cwd: string
    readonly role: PiToolRole
  }> = Option.none()

  const initialCfg = runtime.runSync(
    readExtensionConfig.pipe(Effect.orElseSucceed(() => Option.none<ExtensionModeConfig>())),
  )
  const initialMode = Option.isSome(initialCfg)
    ? initialCfg.value.mode
    : 'all'

  registerAnchorPiTools({
    pi,
    mode: initialMode,
    getContext: () => activeToolContext,
    isSessionActive: () => Option.isSome(activeToolContext) && activeToolContext.value.role._tag !== 'Observer',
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

      const withBoardClient = <A, E>(
        run: (client: Effect.Success<ReturnType<typeof makeScopedAnchorUdsClient>>) => Effect.Effect<A, E>,
      ) =>
        runtime.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* makeScopedAnchorUdsClient({
                socketPath: toolCtx.socketPath,
                caller: { _tag: 'Board' },
              })
              return yield* run(client)
            }),
          ),
        )

      const loadView = () =>
        withBoardClient(client =>
          client.rest.view({
            params: { workspaceId: toolCtx.workspaceId },
          }),
        )

      const runBoardLoop = (): Promise<void> =>
        loadView().then((view): Promise<void> => {
          if (!ctx.hasUI) {
            ctx.ui.notify(
              `Anchor ${view.workspaceId}: inbox=${view.inbox.length} waiting=${view.waiting.length} mates=${view.mates.length}`,
              'info',
            )
            return Promise.resolve()
          }

          return ctx.ui
            .custom<CrewBoardAction>((_tui, _theme, _kb, done) =>
              createCrewBoardComponent(view, (action) => {
                done(action)
              }),
            )
            .then((action): Promise<void> => {
              if (action._tag === 'Close')
                return Promise.resolve()
              if (action._tag === 'Refresh')
                return runBoardLoop()

              if (action._tag === 'QuickWake') {
                return ctx.ui
                  .input(`Direct wake to ${action.mateId}`, 'Enter user message...')
                  .then((raw) => {
                    const trimmed = raw !== undefined
                      ? String.trim(raw)
                      : ''
                    if (trimmed.length === 0)
                      return undefined
                    return withBoardClient(client =>
                      Effect.gen(function* () {
                        const opId = yield* makeUniqueOpId('crew-wake')
                        const userQuote = yield* decodeText(trimmed)
                        yield* client.rest.wakeSend({
                          params: { workspaceId: toolCtx.workspaceId },
                          payload: {
                            opId,
                            target: { _tag: 'Mate', mateId: action.mateId },
                            userQuote,
                          },
                        })
                      }),
                    ).then(() => {
                      ctx.ui.notify(`Wake queued for ${action.mateId}`, 'info')
                    })
                  })
                  .catch(err => ctx.ui.notify(`Wake failed: ${globalThis.String(err)}`, 'error'))
                  .then(() => runBoardLoop())
              }

              const item = action.item
              if (item._tag === 'AskWaitingUser') {
                const fullAsk = Array.findFirst(view.asks, a => a.askId === item.askId)
                const expectedVersion = Option.isSome(fullAsk)
                  ? fullAsk.value.version
                  : (1 as Generation)
                return ctx.ui
                  .input(`Reply to Ask ${item.askId}: ${item.question}`, 'Your reply...')
                  .then((raw) => {
                    const trimmed = raw !== undefined
                      ? String.trim(raw)
                      : ''
                    if (trimmed.length === 0)
                      return undefined
                    return withBoardClient(client =>
                      Effect.gen(function* () {
                        const opId = yield* makeUniqueOpId('crew-ask-reply')
                        const quote = yield* decodeText(trimmed)
                        yield* client.rest.askReply({
                          params: { workspaceId: toolCtx.workspaceId, askId: item.askId },
                          payload: { opId, expectedVersion, quote },
                        })
                      }),
                    ).then(() => {
                      ctx.ui.notify(`Replied to Ask ${item.askId}`, 'info')
                    })
                  })
                  .catch(err => ctx.ui.notify(`Ask reply failed: ${globalThis.String(err)}`, 'error'))
                  .then(() => runBoardLoop())
              }

              if (item._tag === 'DeliverWaitingUser') {
                return ctx.ui
                  .select(`Deliver ${item.deliverId} (${item.trackId})`, [
                    'Accept',
                    'Reject',
                    'Request Evidence',
                    'Cancel',
                  ])
                  .then((choice): Promise<void> => {
                    if (choice === undefined || choice === 'Cancel')
                      return Promise.resolve()
                    if (choice === 'Accept') {
                      return ctx.ui
                        .input(`Acceptance note / quote for ${item.deliverId}`, 'Optional note...')
                        .then((raw) => {
                          if (raw === undefined)
                            return undefined
                          const trimmed = String.trim(raw)
                          return withBoardClient(client =>
                            Effect.gen(function* () {
                              const opId = yield* makeUniqueOpId('crew-deliver-acc')
                              const quote = trimmed.length > 0
                                ? yield* decodeText(trimmed)
                                : undefined
                              yield* client.rest.deliverSettle({
                                params: { workspaceId: toolCtx.workspaceId, deliverId: item.deliverId },
                                payload: {
                                  opId,
                                  verdict: {
                                    _tag: 'Accept',
                                    judgedBy: 'user',
                                    ...(quote !== undefined
                                      ? { quote }
                                      : {}),
                                  },
                                },
                              })
                            }),
                          ).then(() => {
                            ctx.ui.notify(`Accepted deliver ${item.deliverId}`, 'info')
                          })
                        })
                    }
                    if (choice === 'Reject') {
                      return ctx.ui
                        .input(`Rejection reason for ${item.deliverId}`, 'Required reason...')
                        .then((raw) => {
                          const trimmed = raw !== undefined
                            ? String.trim(raw)
                            : ''
                          if (trimmed.length === 0)
                            return undefined
                          return withBoardClient(client =>
                            Effect.gen(function* () {
                              const opId = yield* makeUniqueOpId('crew-deliver-rej')
                              const reason = yield* decodeText(trimmed)
                              yield* client.rest.deliverSettle({
                                params: { workspaceId: toolCtx.workspaceId, deliverId: item.deliverId },
                                payload: {
                                  opId,
                                  verdict: { _tag: 'Reject', judgedBy: 'user', reason },
                                },
                              })
                            }),
                          ).then(() => {
                            ctx.ui.notify(`Rejected deliver ${item.deliverId}`, 'info')
                          })
                        })
                    }
                    return ctx.ui
                      .input(`Evidence request for ${item.deliverId}`, 'What evidence is needed?')
                      .then((raw) => {
                        const trimmed = raw !== undefined
                          ? String.trim(raw)
                          : ''
                        if (trimmed.length === 0)
                          return undefined
                        return withBoardClient(client =>
                          Effect.gen(function* () {
                            const opId = yield* makeUniqueOpId('crew-deliver-ev')
                            const request = yield* decodeText(trimmed)
                            yield* client.rest.deliverEvidence({
                              params: { workspaceId: toolCtx.workspaceId, deliverId: item.deliverId },
                              payload: { _tag: 'Request', opId, request },
                            })
                          }),
                        ).then(() => {
                          ctx.ui.notify(`Requested evidence for ${item.deliverId}`, 'info')
                        })
                      })
                  })
                  .catch(err => ctx.ui.notify(`Deliver action failed: ${globalThis.String(err)}`, 'error'))
                  .then(() => runBoardLoop())
              }

              if (item._tag === 'WakeNeedsRelay' || item._tag === 'WakeUnknownCheck') {
                return ctx.ui
                  .confirm(
                    `${item._tag} · ${item.wakeId}`,
                    `${item.reason}\nMark this wake as relayed / verified?`,
                  )
                  .then((confirmed) => {
                    if (!confirmed)
                      return undefined
                    return withBoardClient(client =>
                      Effect.gen(function* () {
                        const opId = yield* makeUniqueOpId('crew-wake-done')
                        yield* client.rest.wakeDone({
                          params: { workspaceId: toolCtx.workspaceId },
                          payload: { opId, wakeId: item.wakeId },
                        })
                      }),
                    ).then(() => {
                      ctx.ui.notify(`Cleared wake ${item.wakeId}`, 'info')
                    })
                  })
                  .catch(err => ctx.ui.notify(`Wake ack failed: ${globalThis.String(err)}`, 'error'))
                  .then(() => runBoardLoop())
              }

              return ctx.ui
                .confirm(`Notice [${item.kind}] · ${item.noticeId}`, `${item.summary}\nAcknowledge notice?`)
                .then((confirmed) => {
                  if (!confirmed)
                    return undefined
                  return withBoardClient(client =>
                    Effect.gen(function* () {
                      const opId = yield* makeUniqueOpId('crew-notice-ack')
                      yield* client.rest.noticeAck({
                        params: { workspaceId: toolCtx.workspaceId, noticeId: item.noticeId },
                        payload: { opId },
                      })
                    }),
                  ).then(() => {
                    ctx.ui.notify(`Acknowledged notice ${item.noticeId}`, 'info')
                  })
                })
                .catch(err => ctx.ui.notify(`Notice ack failed: ${globalThis.String(err)}`, 'error'))
                .then(() => runBoardLoop())
            })
        }).catch((err) => {
          ctx.ui.notify(`Anchor Crew error: ${globalThis.String(err)}`, 'error')
        })

      return runBoardLoop()
    },
  })

  const interruptActive = (): Promise<void> => {
    const running = activeFiber
    activeFiber = undefined
    activeToken += 1
    activeToolContext = Option.none()
    if (running === undefined)
      return Promise.resolve()
    return runtime.runPromise(Fiber.interrupt(running)).then(() => undefined, () => undefined)
  }

  pi.on('session_start', (_event, ctx: ExtensionContext) => {
    lifecycleQueue = lifecycleQueue
      .then(() => interruptActive())
      .then(() => {
        const myToken = ++activeToken
        const startEffect = Effect.gen(function* () {
          const cfgOpt = yield* readExtensionConfig
          if (Option.isNone(cfgOpt))
            return
          const cfg = cfgOpt.value
          const paths = yield* resolveAnchorPaths()
          const matchedRoot = yield* findMatchingWorkspaceRoot(ctx.cwd, cfg.workspaceId)

          if (cfg.mode === 'firstmate') {
            const resolvedHolder = cfg.holderId ?? `pi-firstmate-${cfg.workspaceId}-${ctx.sessionManager.getSessionFile() ?? pid}`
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
                const opId = yield* makeUniqueOpId(`pi-fm-lease-${cfg.workspaceId}`)
                const holderId = yield* decodeText(resolvedHolder)
                return yield* client.rest.leaseAcquire({
                  params: { workspaceId: cfg.workspaceId },
                  payload: { opId, holderId, takeover: false },
                })
              }),
            )
            if (!leaseResult.acquired) {
              activeToolContext = Option.some({
                socketPath: paths.socketPath,
                workspaceId: cfg.workspaceId,
                cwd: ctx.cwd,
                role: { _tag: 'Observer' },
              })
              ctx.ui.notify(
                `Anchor Firstmate yielded read-only to active holder ${leaseResult.yieldedTo ?? 'unknown'}.`,
                'warning',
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
              onNudge: batch =>
                Effect.sync(() => {
                  ctx.ui.notify(batch.headline, batch.urgent ? 'warning' : 'info')
                }),
              host: {
                appendEntry: (customType, data) => pi.appendEntry(customType, data),
                sendMessage: (message, opts) => pi.sendMessage(message, opts),
                getSessionEntries: () => ctx.sessionManager.getEntries(),
              },
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (activeToken === myToken)
                    activeToolContext = Option.none()
                }),
              ),
            )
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
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (activeToken === myToken)
                  activeToolContext = Option.none()
              }),
            ),
          )
        }).pipe(
          Effect.tapError(err => Effect.logError(`Anchor Pi extension subscription failed: ${globalThis.String(err)}`)),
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
