import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { TerminalSurfaceShape } from '../surface/terminal'
import type { CrewBoardPromptUi } from '../tui/board-actions'
import type { CrewBoardAction, CrewBoardTheme, CrewThemeColor } from '../tui/crew-view'
import type { PiToolRole } from './tools'
import type { Generation, PresetModelSnapshot, WorkspaceId } from '@/wire'
import { pid } from 'node:process'
import { NodeServices } from '@effect/platform-node'
import { Array, Clock, Config, Effect, Fiber, Layer, ManagedRuntime, Option, Predicate, Random, Record, Schema, Stream, String } from 'effect'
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
  filterPiPresets,
  loadConfiguredPresets,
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

const PI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const
type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number]

function parseThinkingLevel(raw: string | undefined): PiThinkingLevel | undefined {
  if (raw === undefined)
    return undefined
  const trimmed = String.toLowerCase(String.trim(raw))
  for (const level of PI_THINKING_LEVELS) {
    if (level === trimmed)
      return level
  }
  return undefined
}

interface PresetApplyOutcome {
  readonly appliedParts: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

const applyModelAndThinkingToPi = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: {
    readonly preset?: PresetModelSnapshot | undefined
    readonly thinkingOverride?: PiThinkingLevel | undefined
  },
) {
  const appliedParts: Array<string> = []
  const warnings: Array<string> = []
  const preset = options.preset

  if (preset?.model !== undefined) {
    const registry = ctx.modelRegistry
    let foundModel: ReturnType<ExtensionContext['modelRegistry']['find']>
    if (Predicate.isObject(registry)) {
      if (preset.provider !== undefined && Predicate.isFunction(registry.find)) {
        foundModel = registry.find(preset.provider, preset.model)
      }
      else if (Predicate.isFunction(registry.getAll)) {
        const matched = Array.findFirst(registry.getAll(), m => m.id === preset.model)
        foundModel = Option.getOrUndefined(matched)
      }
    }
    const label = preset.provider !== undefined
      ? `${preset.provider}/${preset.model}`
      : preset.model
    if (foundModel === undefined) {
      warnings.push(`模型 ${label} 未在当前 Pi 注册表中找到`)
    }
    else if (!Predicate.isFunction(pi.setModel)) {
      warnings.push('当前 Pi 宿主不支持会话内切换模型')
    }
    else {
      const targetModel = foundModel
      const modelRes = yield* Effect.tryPromise({
        try: () => pi.setModel(targetModel),
        catch: err => globalThis.String(err),
      }).pipe(Effect.result)
      if (modelRes._tag === 'Success') {
        if (modelRes.success)
          appliedParts.push(`${targetModel.provider}/${targetModel.id}`)
        else
          warnings.push(`模型 ${targetModel.provider}/${targetModel.id} 认证未配置，未切换`)
      }
      else {
        warnings.push(`切换模型 ${label} 失败：${modelRes.failure}`)
      }
    }
  }

  const rawThinking = options.thinkingOverride ?? preset?.thinkingLevel
  if (rawThinking !== undefined) {
    const parsed = parseThinkingLevel(rawThinking)
    if (parsed === undefined) {
      warnings.push(`不支持的思考强度 "${rawThinking}"`)
    }
    else if (!Predicate.isFunction(pi.setThinkingLevel)) {
      warnings.push('当前 Pi 宿主不支持会话内切换思考强度')
    }
    else {
      const thinkRes = yield* Effect.try({
        try: () => {
          pi.setThinkingLevel(parsed)
        },
        catch: err => globalThis.String(err),
      }).pipe(Effect.result)
      if (thinkRes._tag === 'Success')
        appliedParts.push(`thinking=${parsed}`)
      else
        warnings.push(`切换思考强度 ${parsed} 失败：${thinkRes.failure}`)
    }
  }

  return { appliedParts, warnings } satisfies PresetApplyOutcome
})

function formatPresetChoiceLabel(
  presetId: string,
  snap: PresetModelSnapshot,
  isDefaultFirstmate: boolean,
): string {
  const modelPart = snap.model !== undefined
    ? (snap.provider !== undefined
        ? `${snap.provider}/${snap.model}`
        : snap.model)
    : '(默认模型)'
  const thinkingPart = snap.thinkingLevel !== undefined
    ? `, thinking=${snap.thinkingLevel}`
    : ''
  const tag = isDefaultFirstmate
    ? ' [默认 Firstmate]'
    : ''
  return `${presetId}${tag} · ${modelPart}${thinkingPart}`
}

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

interface ActivePiToolContext {
  readonly socketPath: string
  readonly configDir: string
  readonly workspaceId: WorkspaceId
  readonly workspaceRoot: string
  readonly cwd: string
  readonly herdrSession: string | undefined
  readonly herdrPaneId: string | undefined
  readonly holderIdHint: string | undefined
  readonly surface: TerminalSurfaceShape
  readonly role: PiToolRole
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
  let activeToolContext: Option.Option<ActivePiToolContext> = Option.none()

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

  const clearHerdrLabelIfActive = (
    ctx: Pick<ActivePiToolContext, 'herdrPaneId' | 'surface' | 'role'>,
  ): Promise<void> => {
    if (ctx.herdrPaneId === undefined || ctx.role._tag === 'Observer')
      return Promise.resolve()
    const paneId = ctx.herdrPaneId
    return runtime
      .runPromise(
        ctx.surface.clearAgentLabel(paneId).pipe(
          Effect.timeoutOption('1 second'),
          Effect.orElseSucceed(() => undefined),
        ),
      )
      .then(() => undefined, () => undefined)
  }

  const releaseFirstmateLeaseIfHeld = (
    ctx: Pick<ActivePiToolContext, 'socketPath' | 'workspaceId' | 'role'>,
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
    return interruptPromise.then(() => {
      if (Option.isNone(previousCtx))
        return Promise.resolve()
      return Promise.all([
        releaseFirstmateLeaseIfHeld(previousCtx.value),
        clearHerdrLabelIfActive(previousCtx.value),
      ]).then(() => undefined)
    })
  }

  const buildFirstmateSubscriptionEffect = (input: {
    readonly toolCtx: ActivePiToolContext
    readonly leaseGen: Generation
    readonly myToken: number
    readonly ctx: ExtensionContext
    readonly workspaceRoot?: string | undefined
  }): Effect.Effect<void, never, never> =>
    Effect.scoped(
      Effect.gen(function* () {
        if (input.toolCtx.herdrPaneId !== undefined) {
          yield* Effect.forkScoped(
            input.toolCtx.surface
              .reportAgentLabel(input.toolCtx.herdrPaneId, 'firstmate')
              .pipe(Effect.orElseSucceed(() => false)),
          )
        }
        yield* runPiFirstmateWakeSubscription({
          socketPath: input.toolCtx.socketPath,
          workspaceId: input.toolCtx.workspaceId,
          workspaceRoot: input.workspaceRoot,
          leaseGen: input.leaseGen,
          autoReconnect: true,
          onNudge: batch =>
            Effect.gen(function* () {
              input.ctx.ui.notify(batch.headline, batch.urgent ? 'warning' : 'info')
              yield* Effect.forkDetach(
                input.toolCtx.surface.notify('Anchor', batch.headline, batch.urgent).pipe(
                  Effect.orElseSucceed(() => false),
                ),
              )
            }),
          host: {
            appendEntry: (customType, data) => pi.appendEntry(customType, data),
            sendMessage: (message, opts) => pi.sendMessage(message, opts),
            getSessionEntries: () => input.ctx.sessionManager.getEntries(),
          },
        })
      }),
    ).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (activeToken === input.myToken) {
            const observerRole: PiToolRole = { _tag: 'Observer' }
            activeToolContext = Option.some({
              ...input.toolCtx,
              role: observerRole,
            })
            syncAnchorActiveTools(pi, registeredTools, observerRole)
            input.ctx.ui.notify(
              `Anchor Firstmate 租约已交出，当前会话已切换为只读 Observer。`,
              'warning',
            )
            if (input.toolCtx.herdrPaneId !== undefined) {
              yield* input.toolCtx.surface.clearAgentLabel(input.toolCtx.herdrPaneId).pipe(
                Effect.timeoutOption('1 second'),
                Effect.orElseSucceed(() => undefined),
              )
            }
          }
        }),
      ),
      Effect.tapError(err => Effect.logError(`Anchor Pi firstmate subscription failed: ${globalThis.String(err)}`)),
      Effect.orElseSucceed(() => undefined),
    )

  pi.registerCommand('release', {
    description: 'Release active Anchor Firstmate lease and switch this session to read-only Observer',
    handler: (_args, ctx) => {
      lifecycleQueue = lifecycleQueue.then(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const currentOpt = activeToolContext
            if (Option.isNone(currentOpt) || currentOpt.value.role._tag !== 'Firstmate') {
              ctx.ui.notify('当前会话未持有 Firstmate 租约。', 'info')
              return
            }
            const prev = currentOpt.value
            const running = activeFiber
            activeFiber = undefined
            activeToken += 1
            const observerRole: PiToolRole = { _tag: 'Observer' }
            activeToolContext = Option.some({
              ...prev,
              role: observerRole,
            })
            syncAnchorActiveTools(pi, registeredTools, observerRole)
            if (running !== undefined)
              yield* Fiber.interrupt(running).pipe(Effect.orElseSucceed(() => undefined))
            yield* Effect.promise(() =>
              Promise.all([
                releaseFirstmateLeaseIfHeld(prev),
                clearHerdrLabelIfActive(prev),
              ]),
            )
            ctx.ui.notify(`已退租 ${prev.workspaceId} Firstmate，当前会话切换为只读 Observer。`, 'info')
          }),
        ),
      )
      return lifecycleQueue
    },
  })

  pi.registerCommand('takeover', {
    description: 'Take over Anchor Firstmate lease and optionally switch model & thinking level preset',
    handler: (args, ctx) => {
      lifecycleQueue = lifecycleQueue.then(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const resolvedBase = yield* Effect.gen(function* () {
              const currentOpt = activeToolContext
              if (Option.isSome(currentOpt)) {
                if (currentOpt.value.role._tag === 'Mate')
                  return { _tag: 'Error' as const, message: 'Mate 会话不能接管 Firstmate 租约。' }
                return { _tag: 'Ready' as const, base: currentOpt.value }
              }
              const discovered = yield* discoverWorkspaceConfig(ctx.cwd).pipe(
                Effect.orElseSucceed(() => Option.none()),
              )
              if (Option.isNone(discovered))
                return { _tag: 'Error' as const, message: '当前目录未初始化 Anchor 工作区，无法接管 Firstmate。' }
              const paths = yield* resolveAnchorPaths()
              const surfaceCfg = yield* loadSurfaceConfig(paths.configDir).pipe(
                Effect.orElseSucceed(() => EMPTY_SURFACE_CONFIG),
              )
              const effectiveHerdr = resolveEffectiveHerdrSession(surfaceCfg, discovered.value.workspaceId)
              const surface = options?.surface !== undefined
                ? options.surface
                : yield* makeHerdrTerminalSurface({
                  enabled: effectiveHerdr.enabled,
                  session: effectiveHerdr.session,
                })
              const herdrPaneOpt = yield* Config.option(Config.String('HERDR_PANE_ID')).pipe(
                Effect.orElseSucceed(() => Option.none<string>()),
              )
              const herdrPaneId = Option.isSome(herdrPaneOpt) && String.trim(herdrPaneOpt.value).length > 0
                ? String.trim(herdrPaneOpt.value)
                : undefined
              const holderOpt = yield* Config.option(Config.String('ANCHOR_HOLDER_ID')).pipe(
                Effect.orElseSucceed(() => Option.none<string>()),
              )
              const base: ActivePiToolContext = {
                socketPath: paths.socketPath,
                configDir: paths.configDir,
                workspaceId: discovered.value.workspaceId,
                workspaceRoot: discovered.value.rootPath,
                cwd: ctx.cwd,
                herdrSession: effectiveHerdr.session,
                herdrPaneId,
                holderIdHint: Option.getOrUndefined(holderOpt),
                surface,
                role: { _tag: 'Observer' },
              }
              return { _tag: 'Ready' as const, base }
            }).pipe(
              Effect.orElseSucceed(err => ({ _tag: 'Error' as const, message: `无法解析 Anchor 工作区：${globalThis.String(err)}` })),
            )

            if (resolvedBase._tag === 'Error') {
              ctx.ui.notify(resolvedBase.message, 'warning')
              return
            }
            const baseCtx = resolvedBase.base

            const surfaceCfg = yield* loadSurfaceConfig(baseCtx.configDir).pipe(
              Effect.orElseSucceed(() => EMPTY_SURFACE_CONFIG),
            )
            const allPresets = yield* loadConfiguredPresets(baseCtx.configDir).pipe(
              Effect.orElseSucceed(() => ({})),
            )
            const defaultFirstmatePreset = surfaceCfg.roles?.firstmate
            const piPresets = filterPiPresets(allPresets)

            const trimmedArgs = String.trim(args)
            const argParts = trimmedArgs.length > 0
              ? Array.filter(String.split(/\s+/u)(trimmedArgs), part => part.length > 0)
              : []

            let chosenPresetId: string | undefined
            let chosenPreset: PresetModelSnapshot | undefined
            let thinkingOverride: PiThinkingLevel | undefined

            if (argParts.length > 0) {
              const firstArg = argParts[0]!
              const secondArg = argParts[1]
              if (String.toLowerCase(firstArg) === 'keep') {
                if (secondArg !== undefined) {
                  const parsedLevel = parseThinkingLevel(secondArg)
                  if (parsedLevel === undefined) {
                    ctx.ui.notify(`不支持的思考强度 "${secondArg}"（可选：${Array.join(PI_THINKING_LEVELS, ', ')}）。`, 'error')
                    return
                  }
                  thinkingOverride = parsedLevel
                }
              }
              else {
                const matchOpt = Record.get(piPresets, firstArg)
                if (Option.isNone(matchOpt)) {
                  const parsedDirectLevel = parseThinkingLevel(firstArg)
                  if (parsedDirectLevel !== undefined && secondArg === undefined) {
                    thinkingOverride = parsedDirectLevel
                  }
                  else {
                    const available = Record.keys(piPresets)
                    const hint = available.length > 0
                      ? `（可用预设：${Array.join(available, ', ')}，或传 keep / 思考强度）`
                      : '（未配置 Pi 预设，可传 keep 或思考强度）'
                    ctx.ui.notify(`未找到 Pi 预设 "${firstArg}"${hint}。`, 'error')
                    return
                  }
                }
                else {
                  chosenPresetId = firstArg
                  chosenPreset = matchOpt.value
                  if (secondArg !== undefined) {
                    const parsedLevel = parseThinkingLevel(secondArg)
                    if (parsedLevel === undefined) {
                      ctx.ui.notify(`不支持的思考强度 "${secondArg}"（可选：${Array.join(PI_THINKING_LEVELS, ', ')}）。`, 'error')
                      return
                    }
                    thinkingOverride = parsedLevel
                  }
                }
              }
            }
            else if (ctx.hasUI) {
              const presetEntries = Record.toEntries(piPresets)
              const orderedEntries: Array<readonly [string, PresetModelSnapshot]> = []
              if (defaultFirstmatePreset !== undefined) {
                const defSnap = Record.get(piPresets, defaultFirstmatePreset)
                if (Option.isSome(defSnap))
                  orderedEntries.push([defaultFirstmatePreset, defSnap.value])
              }
              for (const entry of presetEntries) {
                if (entry[0] !== defaultFirstmatePreset)
                  orderedEntries.push(entry)
              }
              const keepLabel = '保持当前模型与思考强度'
              const thinkingOnlyLabel = '仅切换思考强度...'
              const labelToEntry = new Map<string, readonly [string, PresetModelSnapshot]>()
              const choiceLabels: Array<string> = []
              for (const [id, snap] of orderedEntries) {
                const label = formatPresetChoiceLabel(id, snap, id === defaultFirstmatePreset)
                labelToEntry.set(label, [id, snap])
                choiceLabels.push(label)
              }
              choiceLabels.push(thinkingOnlyLabel)
              choiceLabels.push(keepLabel)

              const title = baseCtx.role._tag === 'Firstmate'
                ? `切换 ${baseCtx.workspaceId} Firstmate 模型与思考强度`
                : `接管 ${baseCtx.workspaceId} Firstmate：选择模型与思考强度`
              const picked = yield* Effect.promise(() => ctx.ui.select(title, choiceLabels))
              if (picked === undefined)
                return

              if (picked === thinkingOnlyLabel) {
                const levelPicked = yield* Effect.promise(() =>
                  ctx.ui.select('选择思考强度（保持当前模型）', [...PI_THINKING_LEVELS]),
                )
                if (levelPicked === undefined)
                  return
                thinkingOverride = parseThinkingLevel(levelPicked)
              }
              else if (picked !== keepLabel) {
                const matched = labelToEntry.get(picked)
                if (matched !== undefined) {
                  chosenPresetId = matched[0]
                  chosenPreset = matched[1]
                }
              }
            }

            const resolvedHolder = baseCtx.holderIdHint ?? `pi-firstmate-${baseCtx.workspaceId}-${ctx.sessionManager.getSessionFile() ?? pid}`
            const leaseOutcome = yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* makeScopedAnchorUdsClient({
                  socketPath: baseCtx.socketPath,
                  caller: { _tag: 'Board' },
                })
                const rootPath = yield* decodeText(baseCtx.workspaceRoot)
                yield* client.rest.workspaceOpen({
                  payload: { rootPath },
                })
                if (baseCtx.role._tag === 'Firstmate') {
                  const currentLeaseGen = baseCtx.role.leaseGen
                  const currentViewOpt = yield* client.rest.view({
                    params: { workspaceId: baseCtx.workspaceId },
                  }).pipe(Effect.option)
                  if (
                    Option.isSome(currentViewOpt)
                    && currentViewOpt.value.firstmateLease?.leaseGen === currentLeaseGen
                  ) {
                    return { _tag: 'AlreadyHeld' as const, leaseGen: currentLeaseGen }
                  }
                }
                const opId = yield* makeUniqueOpId(`pi-fm-takeover-${baseCtx.workspaceId}`)
                const holderId = yield* decodeText(resolvedHolder)
                const acquired = yield* client.rest.leaseAcquire({
                  params: { workspaceId: baseCtx.workspaceId },
                  payload: { opId, holderId, takeover: true },
                })
                if (!acquired.acquired)
                  return { _tag: 'Failed' as const, message: `未能接管 Firstmate 租约（当前持有者：${acquired.yieldedTo ?? 'unknown'}）。` }
                const fmClient = yield* makeScopedAnchorUdsClient({
                  socketPath: baseCtx.socketPath,
                  caller: { _tag: 'Firstmate', leaseGen: acquired.lease.leaseGen },
                })
                yield* fmClient.rest.presenceReport({
                  params: { workspaceId: baseCtx.workspaceId },
                  payload: { status: 'online' },
                }).pipe(Effect.orElseSucceed(() => undefined))
                return { _tag: 'Acquired' as const, leaseGen: acquired.lease.leaseGen }
              }),
            ).pipe(
              Effect.catch(err => Effect.succeed({ _tag: 'Failed' as const, message: `接管 Firstmate 失败：${globalThis.String(err)}` })),
            )

            if (leaseOutcome._tag === 'Failed') {
              ctx.ui.notify(leaseOutcome.message, 'error')
              return
            }

            if (leaseOutcome._tag === 'Acquired') {
              const running = activeFiber
              activeFiber = undefined
              const myToken = ++activeToken
              if (running !== undefined)
                yield* Fiber.interrupt(running).pipe(Effect.orElseSucceed(() => undefined))

              const firstmateRole: PiToolRole = { _tag: 'Firstmate', leaseGen: leaseOutcome.leaseGen }
              const nextToolCtx: ActivePiToolContext = {
                ...baseCtx,
                role: firstmateRole,
              }
              activeToolContext = Option.some(nextToolCtx)
              syncAnchorActiveTools(pi, registeredTools, firstmateRole)
              activeFiber = runtime.runFork(
                buildFirstmateSubscriptionEffect({
                  toolCtx: nextToolCtx,
                  leaseGen: leaseOutcome.leaseGen,
                  myToken,
                  ctx,
                  workspaceRoot: baseCtx.workspaceRoot,
                }),
              )
            }

            const presetOutcome = yield* applyModelAndThinkingToPi(pi, ctx, {
              preset: chosenPreset,
              thinkingOverride,
            })
            const actionWord = leaseOutcome._tag === 'AlreadyHeld'
              ? '已保留'
              : '已接管'
            const appliedSummary = Array.join(presetOutcome.appliedParts, ', ')
            const presetDesc = presetOutcome.appliedParts.length > 0
              ? (chosenPresetId !== undefined
                  ? ` · ${chosenPresetId} (${appliedSummary})`
                  : ` · ${appliedSummary}`)
              : ''
            ctx.ui.notify(
              `${actionWord} ${baseCtx.workspaceId} Firstmate (g${leaseOutcome.leaseGen})${presetDesc}`,
              'info',
            )
            for (const warn of presetOutcome.warnings)
              ctx.ui.notify(`Anchor: ${warn}`, 'warning')
          }),
        ),
      )
      return lifecycleQueue
    },
  })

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
                configDir: paths.configDir,
                workspaceId: cfg.workspaceId,
                workspaceRoot,
                cwd: ctx.cwd,
                herdrSession: effectiveHerdr.session,
                herdrPaneId,
                holderIdHint: cfg.holderId,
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
            const fmToolCtx: ActivePiToolContext = {
              socketPath: paths.socketPath,
              configDir: paths.configDir,
              workspaceId: cfg.workspaceId,
              workspaceRoot,
              cwd: ctx.cwd,
              herdrSession: effectiveHerdr.session,
              herdrPaneId,
              holderIdHint: cfg.holderId,
              surface,
              role: firstmateRole,
            }
            activeToolContext = Option.some(fmToolCtx)
            syncAnchorActiveTools(pi, registeredTools, firstmateRole)

            return Option.some(
              buildFirstmateSubscriptionEffect({
                toolCtx: fmToolCtx,
                leaseGen: leaseResult.lease.leaseGen,
                myToken,
                ctx,
                workspaceRoot: Option.getOrUndefined(matchedRoot),
              }),
            )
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
            configDir: paths.configDir,
            workspaceId: cfg.workspaceId,
            workspaceRoot,
            cwd: ctx.cwd,
            herdrSession: effectiveHerdr.session,
            herdrPaneId,
            holderIdHint: undefined,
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
              Effect.gen(function* () {
                if (activeToken === myToken) {
                  activeToolContext = Option.none()
                  syncAnchorActiveTools(pi, registeredTools, undefined)
                  if (herdrPaneId !== undefined) {
                    yield* surface.clearAgentLabel(herdrPaneId).pipe(
                      Effect.timeoutOption('1 second'),
                      Effect.orElseSucceed(() => undefined),
                    )
                  }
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
