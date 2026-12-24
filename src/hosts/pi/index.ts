import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { TerminalSurfaceShape } from '../surface/terminal'
import type { CrewBoardPromptUi } from '../tui/board-actions'
import type { CrewBoardAction, CrewBoardTheme, CrewThemeColor } from '../tui/crew-view'
import type { PiToolRole } from './tools'
import type { Generation, WorkspaceId } from '@/wire'
import { pid } from 'node:process'
import { NodeServices } from '@effect/platform-node'
import { Array, Clock, Config, Effect, Fiber, Layer, ManagedRuntime, Option, Predicate, Random, Schema, Stream, String } from 'effect'
import {
  AnchorPathsEnvLayer,
  GenerationFromString,
  makeScopedAnchorUdsClient,
  MateId,
  OpId,
  resolveAnchorPaths,
  Text,
  WorkspaceId as WorkspaceIdSchema,
} from '@/wire'
import {
  discoverWorkspaceConfig,
  EMPTY_SURFACE_CONFIG,
  loadSurfaceConfig,
  resolveEffectiveHerdrSession,
} from '../surface/config'
import { makeHerdrTerminalSurface } from '../surface/terminal'
import { executeCrewBoardAction } from '../tui/board-actions'
import { ansiCrewTheme, createCrewBoardComponent } from '../tui/crew-view'
import { anchorToolNamesForRole, registerAnchorPiTools } from './tools'
import { runPiFirstmateWakeSubscription, runPiWakeSubscription } from './wake-consumer'

const decodeTextOption = Schema.decodeUnknownOption(Text)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeText = Schema.decodeEffect(Text)

export interface AnchorPiExtensionOptions {
  readonly surface?: TerminalSurfaceShape | undefined
  readonly extraLayer?: Layer.Layer<never> | undefined
}

type ExtensionModeConfig
  = | {
    readonly mode: 'firstmate'
    readonly workspaceId: WorkspaceId
    readonly holderId: string | undefined
    readonly autoDiscovered?: boolean | undefined
  }
  | {
    readonly mode: 'mate'
    readonly workspaceId: WorkspaceId
    readonly mateId: MateId
    readonly generation: Generation
    readonly expectedSessionFile: string | undefined
  }

const readExplicitExtensionConfig: Effect.Effect<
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

const makeUniqueOpId = Effect.fnUntraced(function* (prefix: string) {
  const now = yield* Clock.currentTimeMillis
  const nonce = yield* Random.nextIntBetween(0, 1_679_616)
  return yield* decodeOpId(`${prefix}-${now}-${pid}-${nonce.toString(36)}`)
})

function syncAnchorActiveTools(
  pi: ExtensionAPI,
  registeredTools: ReadonlyArray<string>,
  role: PiToolRole | undefined,
): void {
  if (!Predicate.isFunction(pi.getActiveTools) || !Predicate.isFunction(pi.setActiveTools))
    return
  const registeredSet = new Set(registeredTools)
  const currentActive = pi.getActiveTools()
  const nonAnchor = Array.filter(currentActive, name => !registeredSet.has(name))
  const desiredAnchor = Array.filter(anchorToolNamesForRole(role), name => registeredSet.has(name))
  pi.setActiveTools([
    ...nonAnchor,
    ...desiredAnchor,
  ])
}

interface PiThemeLike {
  readonly fg?: unknown
  readonly bold?: unknown
}

function adaptPiTheme(theme: unknown): CrewBoardTheme {
  if (!Predicate.isObject(theme))
    return ansiCrewTheme
  const candidate = theme as PiThemeLike
  if (!Predicate.isFunction(candidate.fg) || !Predicate.isFunction(candidate.bold))
    return ansiCrewTheme
  const fgFn = candidate.fg.bind(candidate) as (color: string, text: string) => string
  const boldFn = candidate.bold.bind(candidate) as (text: string) => string
  return {
    fg: (color: CrewThemeColor, text: string) => {
      try {
        return fgFn(color, text)
      }
      catch {
        return ansiCrewTheme.fg(color, text)
      }
    },
    bold: (text: string) => {
      try {
        return boldFn(text)
      }
      catch {
        return ansiCrewTheme.bold(text)
      }
    },
  }
}

function makePiPromptUi(ctx: ExtensionContext): CrewBoardPromptUi {
  return {
    select: (title, choices) =>
      Effect.promise(() => ctx.ui.select(title, [...choices])).pipe(
        Effect.map(Option.fromUndefinedOr),
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
    input: (title, placeholder) =>
      Effect.promise(() => ctx.ui.input(title, placeholder)).pipe(
        Effect.map(Option.fromUndefinedOr),
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
    confirm: (title, message) =>
      Effect.promise(() => ctx.ui.confirm(title, message)).pipe(
        Effect.orElseSucceed(() => false),
      ),
    notify: (message, level) =>
      Effect.sync(() => {
        ctx.ui.notify(message, level)
      }),
  }
}

interface TuiRenderHandle {
  readonly requestRender?: ((force?: boolean) => void) | undefined
}

export default function anchorPiExtension(pi: ExtensionAPI, options?: AnchorPiExtensionOptions): void {
  const baseLayer = Layer.merge(AnchorPathsEnvLayer, NodeServices.layer)
  const finalLayer = options?.extraLayer !== undefined
    ? Layer.merge(baseLayer, options.extraLayer)
    : baseLayer
  const runtime = ManagedRuntime.make(finalLayer)

  let activeFiber: Fiber.Fiber<void, never> | undefined
  let lifecycleQueue: Promise<void> = Promise.resolve()
  let activeToken = 0
  let activeToolContext: Option.Option<{
    readonly socketPath: string
    readonly workspaceId: WorkspaceId
    readonly workspaceRoot: string
    readonly cwd: string
    readonly herdrSession: string | undefined
    readonly surface: TerminalSurfaceShape
    readonly role: PiToolRole
  }> = Option.none()

  const initialCfg = runtime.runSync(
    readExplicitExtensionConfig.pipe(Effect.orElseSucceed(() => Option.none<ExtensionModeConfig>())),
  )
  const initialMode = Option.isSome(initialCfg)
    ? initialCfg.value.mode
    : 'all'

  const registeredTools = registerAnchorPiTools({
    pi,
    mode: initialMode,
    defaultActive: initialMode !== 'all',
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
      const promptUi = makePiPromptUi(ctx)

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

          let latestView = view
          let closed = false
          let overlaySseFiber: Fiber.Fiber<void, never> | undefined
          let stopPromise: Promise<void> | undefined
          const stopOverlaySse = (): Promise<void> => {
            closed = true
            if (stopPromise !== undefined)
              return stopPromise
            const running = overlaySseFiber
            overlaySseFiber = undefined
            if (running === undefined)
              return Promise.resolve()
            stopPromise = runtime.runPromise(Fiber.interrupt(running)).then(() => undefined, () => undefined)
            return stopPromise
          }

          return ctx.ui
            .custom<CrewBoardAction>((tui, theme, _kb, done) => {
              const component = createCrewBoardComponent(
                view,
                (action) => {
                  void stopOverlaySse()
                  done(action)
                },
                adaptPiTheme(theme),
              )
              const tuiHandle = Predicate.isObject(tui)
                ? (tui as TuiRenderHandle)
                : undefined

              overlaySseFiber = runtime.runFork(
                Effect.scoped(
                  Effect.gen(function* () {
                    const client = yield* makeScopedAnchorUdsClient({
                      socketPath: toolCtx.socketPath,
                      caller: { _tag: 'Board' },
                    })
                    const stream = yield* client.events.subscribe({
                      params: { workspaceId: toolCtx.workspaceId },
                      query: { role: 'board' },
                    })
                    yield* Stream.runForEach(stream, event =>
                      Effect.gen(function* () {
                        if (closed || event._tag !== 'Invalidated')
                          return
                        const latest = yield* client.rest.view({
                          params: { workspaceId: toolCtx.workspaceId },
                        }).pipe(Effect.option)
                        if (Option.isSome(latest) && !closed) {
                          latestView = latest.value
                          component.updateView(latest.value)
                          if (tuiHandle !== undefined && Predicate.isFunction(tuiHandle.requestRender))
                            tuiHandle.requestRender()
                        }
                      }))
                  }),
                ).pipe(Effect.orElseSucceed(() => undefined)),
              )

              return component
            })
            .finally(() => stopOverlaySse())
            .then((action): Promise<void> => {
              if (action._tag === 'Close')
                return Promise.resolve()
              if (action._tag === 'Refresh')
                return runBoardLoop()

              return withBoardClient(client =>
                executeCrewBoardAction({
                  client,
                  workspaceId: toolCtx.workspaceId,
                  view: latestView,
                  action,
                  ui: promptUi,
                  onFocusFirstmate: () =>
                    toolCtx.surface.focusStation({
                      workspaceRoot: toolCtx.workspaceRoot,
                      displayAgent: 'firstmate',
                      herdrSession: toolCtx.herdrSession,
                    }),
                  onFocusMate: (mateId, herdrTabId) =>
                    toolCtx.surface.focusStation({
                      workspaceRoot: toolCtx.workspaceRoot,
                      displayAgent: mateId,
                      herdrTabId,
                      herdrSession: toolCtx.herdrSession,
                    }),
                }),
              )
                .then((outcome): Promise<void> => {
                  if (outcome.closeAfter)
                    return Promise.resolve()
                  return runBoardLoop()
                })
                .catch((err) => {
                  ctx.ui.notify(`Anchor Crew action failed: ${globalThis.String(err)}`, 'error')
                  return runBoardLoop()
                })
            })
        }).catch((err) => {
          ctx.ui.notify(`Anchor Crew error: ${globalThis.String(err)}`, 'error')
        })

      return runBoardLoop()
    },
  })

  const releaseFirstmateLeaseIfHeld = (
    ctx: {
      readonly socketPath: string
      readonly workspaceId: WorkspaceId
      readonly role: PiToolRole
    },
  ): Promise<void> => {
    if (ctx.role._tag !== 'Firstmate')
      return Promise.resolve()
    const { socketPath, workspaceId } = ctx
    const leaseGen = ctx.role.leaseGen
    return runtime
      .runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeScopedAnchorUdsClient({
              socketPath,
              caller: { _tag: 'Firstmate', leaseGen },
            })
            const opId = yield* makeUniqueOpId(`pi-fm-rel-${workspaceId}`)
            yield* client.rest.leaseRelease({
              params: { workspaceId },
              payload: { opId },
            })
          }),
        ).pipe(
          Effect.timeoutOption('2 seconds'),
          Effect.orElseSucceed(() => undefined),
        ),
      )
      .then(() => undefined, () => undefined)
  }

  const interruptActive = (): Promise<void> => {
    const running = activeFiber
    const previousCtx = activeToolContext
    activeFiber = undefined
    activeToken += 1
    activeToolContext = Option.none()
    syncAnchorActiveTools(pi, registeredTools, undefined)
    const interruptPromise = running === undefined
      ? Promise.resolve()
      : runtime.runPromise(Fiber.interrupt(running)).then(() => undefined, () => undefined)
    return interruptPromise.then(() =>
      Option.isSome(previousCtx)
        ? releaseFirstmateLeaseIfHeld(previousCtx.value)
        : Promise.resolve(),
    )
  }

  pi.on('session_start', (_event, ctx: ExtensionContext) => {
    lifecycleQueue = lifecycleQueue
      .then(() => interruptActive())
      .then(() => {
        const myToken = ++activeToken
        const bindEffect = Effect.gen(function* () {
          const explicitOpt = yield* readExplicitExtensionConfig
          let cfgOpt: Option.Option<ExtensionModeConfig> = explicitOpt
          let matchedRoot = Option.none<string>()

          if (Option.isSome(explicitOpt)) {
            const discovered = yield* discoverWorkspaceConfig(ctx.cwd).pipe(
              Effect.orElseSucceed(() => Option.none()),
            )
            if (Option.isSome(discovered) && discovered.value.workspaceId === explicitOpt.value.workspaceId)
              matchedRoot = Option.some(discovered.value.rootPath)
          }
          else {
            const explicitMate = yield* Config.option(Config.String('ANCHOR_MATE'))
            const explicitWs = yield* Config.option(Config.String('ANCHOR_WORKSPACE'))
            if (Option.isNone(explicitMate) && Option.isNone(explicitWs)) {
              const discovered = yield* discoverWorkspaceConfig(ctx.cwd).pipe(
                Effect.orElseSucceed(() => Option.none()),
              )
              if (Option.isSome(discovered)) {
                cfgOpt = Option.some<ExtensionModeConfig>({
                  mode: 'firstmate',
                  workspaceId: discovered.value.workspaceId,
                  holderId: undefined,
                  autoDiscovered: true,
                })
                matchedRoot = Option.some(discovered.value.rootPath)
              }
            }
          }

          if (Option.isNone(cfgOpt)) {
            syncAnchorActiveTools(pi, registeredTools, undefined)
            return Option.none<Effect.Effect<void, never, never>>()
          }

          const cfg = cfgOpt.value
          const paths = yield* resolveAnchorPaths()
          const surfaceCfg = yield* loadSurfaceConfig(paths.configDir).pipe(
            Effect.orElseSucceed(() => EMPTY_SURFACE_CONFIG),
          )
          const effectiveHerdr = resolveEffectiveHerdrSession(surfaceCfg, cfg.workspaceId)
          const surface = options?.surface !== undefined
            ? options.surface
            : yield* makeHerdrTerminalSurface({
              enabled: effectiveHerdr.enabled,
              session: effectiveHerdr.session,
            })
          const workspaceRoot = Option.getOrElse(matchedRoot, () => ctx.cwd)
          const herdrPaneOpt = yield* Config.option(Config.String('HERDR_PANE_ID')).pipe(
            Effect.orElseSucceed(() => Option.none<string>()),
          )
          const herdrPaneId = Option.isSome(herdrPaneOpt) && String.trim(herdrPaneOpt.value).length > 0
            ? String.trim(herdrPaneOpt.value)
            : undefined

          if (cfg.mode === 'firstmate') {
            const resolvedHolder = cfg.holderId ?? `pi-firstmate-${cfg.workspaceId}-${ctx.sessionManager.getSessionFile() ?? pid}`
            const leaseResultOpt = yield* Effect.scoped(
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
                const currentViewOpt = yield* client.rest.view({
                  params: { workspaceId: cfg.workspaceId },
                }).pipe(Effect.option)
                const anotherHolderOnline = Option.isSome(currentViewOpt)
                  && currentViewOpt.value.firstmateLease !== undefined
                  && (
                    currentViewOpt.value.firstmatePresence?.status === 'online'
                    || currentViewOpt.value.firstmatePresence?.status === 'busy'
                  )
                const opId = yield* makeUniqueOpId(`pi-fm-lease-${cfg.workspaceId}`)
                const holderId = yield* decodeText(resolvedHolder)
                const acquired = yield* client.rest.leaseAcquire({
                  params: { workspaceId: cfg.workspaceId },
                  payload: { opId, holderId, takeover: !anotherHolderOnline },
                })
                if (acquired.acquired) {
                  const fmClient = yield* makeScopedAnchorUdsClient({
                    socketPath: paths.socketPath,
                    caller: { _tag: 'Firstmate', leaseGen: acquired.lease.leaseGen },
                  })
                  yield* fmClient.rest.presenceReport({
                    params: { workspaceId: cfg.workspaceId },
                    payload: { status: 'online' },
                  }).pipe(Effect.orElseSucceed(() => undefined))
                }
                return acquired
              }),
            ).pipe(
              cfg.autoDiscovered === true
                ? Effect.option
                : Effect.map(Option.some),
            )

            if (Option.isNone(leaseResultOpt)) {
              syncAnchorActiveTools(pi, registeredTools, undefined)
              return Option.none<Effect.Effect<void, never, never>>()
            }

            const leaseResult = leaseResultOpt.value
            if (!leaseResult.acquired) {
              const observerRole: PiToolRole = { _tag: 'Observer' }
              activeToolContext = Option.some({
                socketPath: paths.socketPath,
                workspaceId: cfg.workspaceId,
                workspaceRoot,
                cwd: ctx.cwd,
                herdrSession: effectiveHerdr.session,
                surface,
                role: observerRole,
              })
              syncAnchorActiveTools(pi, registeredTools, observerRole)
              ctx.ui.notify(
                `Anchor Firstmate yielded read-only to active holder ${leaseResult.yieldedTo ?? 'unknown'}.`,
                'warning',
              )
              return Option.none<Effect.Effect<void, never, never>>()
            }

            const firstmateRole: PiToolRole = { _tag: 'Firstmate', leaseGen: leaseResult.lease.leaseGen }
            activeToolContext = Option.some({
              socketPath: paths.socketPath,
              workspaceId: cfg.workspaceId,
              workspaceRoot,
              cwd: ctx.cwd,
              herdrSession: effectiveHerdr.session,
              surface,
              role: firstmateRole,
            })
            syncAnchorActiveTools(pi, registeredTools, firstmateRole)

            const bgEffect = Effect.scoped(
              Effect.gen(function* () {
                if (herdrPaneId !== undefined) {
                  yield* Effect.forkScoped(
                    surface.reportAgentLabel(herdrPaneId, 'firstmate').pipe(Effect.orElseSucceed(() => false)),
                  )
                }
                yield* runPiFirstmateWakeSubscription({
                  socketPath: paths.socketPath,
                  workspaceId: cfg.workspaceId,
                  workspaceRoot: Option.getOrUndefined(matchedRoot),
                  leaseGen: leaseResult.lease.leaseGen,
                  autoReconnect: true,
                  onNudge: batch =>
                    Effect.gen(function* () {
                      ctx.ui.notify(batch.headline, batch.urgent ? 'warning' : 'info')
                      yield* Effect.forkDetach(
                        surface.notify('Anchor', batch.headline, batch.urgent).pipe(
                          Effect.orElseSucceed(() => false),
                        ),
                      )
                    }),
                  host: {
                    appendEntry: (customType, data) => pi.appendEntry(customType, data),
                    sendMessage: (message, opts) => pi.sendMessage(message, opts),
                    getSessionEntries: () => ctx.sessionManager.getEntries(),
                  },
                })
              }),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (activeToken === myToken) {
                    activeToolContext = Option.none()
                    syncAnchorActiveTools(pi, registeredTools, undefined)
                  }
                }),
              ),
              Effect.tapError(err => Effect.logError(`Anchor Pi firstmate subscription failed: ${globalThis.String(err)}`)),
              Effect.orElseSucceed(() => undefined),
            )
            return Option.some(bgEffect)
          }

          const currentSessionFile = ctx.sessionManager.getSessionFile()
          if (currentSessionFile === undefined) {
            yield* Effect.logWarning(
              'Skipping Anchor Pi subscription: active Pi session has no sessionFile (--no-session mode).',
            )
            syncAnchorActiveTools(pi, registeredTools, undefined)
            return Option.none<Effect.Effect<void, never, never>>()
          }
          const verifiedSessionFileOpt = decodeTextOption(currentSessionFile)
          if (Option.isNone(verifiedSessionFileOpt)) {
            yield* Effect.logWarning(
              `Skipping Anchor Pi subscription: invalid sessionFile "${currentSessionFile}".`,
            )
            syncAnchorActiveTools(pi, registeredTools, undefined)
            return Option.none<Effect.Effect<void, never, never>>()
          }
          if (
            cfg.expectedSessionFile !== undefined
            && currentSessionFile !== cfg.expectedSessionFile
          ) {
            yield* Effect.logWarning(
              `Skipping Anchor Pi subscription: active session ${currentSessionFile} does not match ANCHOR_SESSION_FILE ${cfg.expectedSessionFile}.`,
            )
            syncAnchorActiveTools(pi, registeredTools, undefined)
            return Option.none<Effect.Effect<void, never, never>>()
          }

          const mateRole: PiToolRole = { _tag: 'Mate', mateId: cfg.mateId, generation: cfg.generation }
          activeToolContext = Option.some({
            socketPath: paths.socketPath,
            workspaceId: cfg.workspaceId,
            workspaceRoot,
            cwd: ctx.cwd,
            herdrSession: effectiveHerdr.session,
            surface,
            role: mateRole,
          })
          syncAnchorActiveTools(pi, registeredTools, mateRole)

          const bgEffect = Effect.scoped(
            Effect.gen(function* () {
              if (herdrPaneId !== undefined) {
                yield* Effect.forkScoped(
                  surface.reportAgentLabel(herdrPaneId, cfg.mateId).pipe(Effect.orElseSucceed(() => false)),
                )
              }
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
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (activeToken === myToken) {
                  activeToolContext = Option.none()
                  syncAnchorActiveTools(pi, registeredTools, undefined)
                }
              }),
            ),
            Effect.tapError(err => Effect.logError(`Anchor Pi mate subscription failed: ${globalThis.String(err)}`)),
            Effect.orElseSucceed(() => undefined),
          )
          return Option.some(bgEffect)
        }).pipe(
          Effect.tapError(err => Effect.logError(`Anchor Pi extension startup failed: ${globalThis.String(err)}`)),
          Effect.orElseSucceed(() => Option.none<Effect.Effect<void, never, never>>()),
        )

        return runtime.runPromise(bindEffect).then((bgOpt) => {
          if (activeToken === myToken && Option.isSome(bgOpt))
            activeFiber = runtime.runFork(bgOpt.value)
        })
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
