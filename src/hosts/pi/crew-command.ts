import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { TerminalSurfaceShape } from '../surface/terminal'
import type { CrewBoardPromptUi } from '../tui/board-actions'
import type { CrewBoardAction, CrewBoardTheme, CrewThemeColor } from '../tui/crew-view'
import type { WorkspaceId } from '@/wire'
import { Effect, Fiber, Option, Predicate, Schema, Stream } from 'effect'
import { makeScopedAnchorUdsClient, Text } from '@/wire'
import { executeCrewBoardAction } from '../tui/board-actions'
import { ansiCrewTheme, createCrewBoardComponent } from '../tui/crew-view'

const decodeText = Schema.decodeEffect(Text)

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

export interface PiCrewCommandContext {
  readonly socketPath: string
  readonly workspaceId: WorkspaceId
  readonly workspaceRoot: string
  readonly herdrSession: string | undefined
  readonly surface: TerminalSurfaceShape
}

export function runPiCrewBoard(input: {
  readonly ctx: ExtensionContext
  readonly toolCtx: PiCrewCommandContext
  readonly runPromise: <A, E>(eff: Effect.Effect<A, E, never>) => Promise<A>
  readonly runFork: (eff: Effect.Effect<void, never, never>) => Fiber.Fiber<void, never>
}): Promise<void> {
  const { ctx, toolCtx, runPromise, runFork } = input
  const promptUi = makePiPromptUi(ctx)

  const withBoardClient = <A, E>(
    run: (client: Effect.Success<ReturnType<typeof makeScopedAnchorUdsClient>>) => Effect.Effect<A, E>,
  ) =>
    runPromise(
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
      Effect.gen(function* () {
        const rootPath = yield* decodeText(toolCtx.workspaceRoot)
        yield* client.rest.workspaceOpen({
          payload: { rootPath },
        })
        return yield* client.rest.view({
          params: { workspaceId: toolCtx.workspaceId },
        })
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
        stopPromise = runPromise(Fiber.interrupt(running)).then(() => undefined, () => undefined)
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

          overlaySseFiber = runFork(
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
}
