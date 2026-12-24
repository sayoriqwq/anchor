import type { TerminalSurfaceShape } from '../surface/terminal'
import type { CrewBoardPromptUi } from './board-actions'
import type { CrewBoardAction } from './crew-view'
import type { WorkspaceId } from '@/wire'
import { ProcessTerminal, TuiAltScreen } from '@earendil-works/pi-tui'
import { Array, Console, Effect, Fiber, FileSystem, Path, Queue, Ref, Result, Stream, Terminal } from 'effect'
import { Prompt } from 'effect/cli'
import { Fault, makeScopedAnchorUdsClient } from '@/wire'
import { executeCrewBoardAction } from './board-actions'
import { ansiCrewTheme, createCrewBoardComponent } from './crew-view'

function makeCliPromptUi(
  fs: Effect.Success<typeof FileSystem.FileSystem>,
  path: Effect.Success<typeof Path.Path>,
  term: Effect.Success<typeof Terminal.Terminal>,
): CrewBoardPromptUi {
  const providePromptEnv = <A, E>(eff: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Terminal.Terminal>) =>
    eff.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(Terminal.Terminal, term),
    )

  return {
    select: (title, choices) =>
      Prompt.Select({
        message: title,
        choices: Array.map(choices, c => ({ title: c, value: c })),
      }).pipe(Prompt.run, providePromptEnv, Effect.option),
    multiSelect: (title, choices) =>
      Prompt.MultiSelect({
        message: title,
        choices: Array.map(choices, c => ({ title: c, value: c })),
      }).pipe(
        Prompt.run,
        providePromptEnv,
        Effect.map((selected): ReadonlyArray<string> => selected),
        Effect.option,
      ),
    input: (title, placeholder) =>
      Prompt.String({
        message: placeholder !== undefined && placeholder.length > 0
          ? `${title} (${placeholder})`
          : title,
      }).pipe(Prompt.run, providePromptEnv, Effect.option),
    confirm: (title, message) =>
      Prompt.Confirm({
        message: `${title}\n${message}`,
        initial: false,
      }).pipe(
        Prompt.run,
        providePromptEnv,
        Effect.orElseSucceed(() => false),
      ),
    notify: (message, level) =>
      Console.log(`[${level}] ${message}`),
  }
}

export interface RunStandaloneCrewOptions {
  readonly socketPath: string
  readonly workspaceId: WorkspaceId
  readonly workspaceRoot: string
  readonly herdrSession?: string | undefined
  readonly surface: TerminalSurfaceShape
}

export const runStandaloneCrewBoard = Effect.fn('hosts/tui/standalone-crew/runStandaloneCrewBoard')(function* (
  options: RunStandaloneCrewOptions,
) {
  const { socketPath, workspaceId, workspaceRoot, herdrSession, surface } = options
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const term = yield* Terminal.Terminal

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const client = yield* makeScopedAnchorUdsClient({
        socketPath,
        caller: { _tag: 'Board' },
      })

      const fetchView = Effect.fnUntraced(function* () {
        return yield* client.rest
          .view({
            params: { workspaceId },
          })
          .pipe(Effect.mapError(err => Fault.make({
            code: 'UNAVAILABLE',
            message: globalThis.String(err),
          })))
      })

      const initialView = yield* fetchView()
      const actionQueue = yield* Queue.unbounded<CrewBoardAction>()
      const terminal = new ProcessTerminal()
      const tui = new TuiAltScreen(terminal, false)
      const modalActiveRef = yield* Ref.make(false)
      const runningRef = yield* Ref.make(true)
      const tuiStartedRef = yield* Ref.make(false)

      const component = createCrewBoardComponent(
        initialView,
        (action) => {
          Queue.offerUnsafe(actionQueue, action)
        },
        ansiCrewTheme,
      )
      tui.addChild(component)
      tui.setFocus(component)

      const startTui = Effect.fnUntraced(function* () {
        yield* Effect.sync(() => {
          tui.start()
          tui.requestRender(true)
        })
        yield* Ref.set(tuiStartedRef, true)
      })

      const stopTui = Effect.fnUntraced(function* () {
        const active = yield* Ref.get(tuiStartedRef)
        if (!active)
          return
        yield* Effect.promise(() => terminal.drainInput(150, 30)).pipe(Effect.orElseSucceed(() => undefined))
        yield* Effect.sync(() => {
          tui.stop()
        })
        yield* Ref.set(tuiStartedRef, false)
      })

      yield* Effect.acquireRelease(startTui(), () => stopTui())

      const refreshView = Effect.fnUntraced(function* (banner?: string) {
        const latest = yield* fetchView()
        component.updateView(latest)
        if (banner !== undefined)
          component.setBanner(banner)
        const modalActive = yield* Ref.get(modalActiveRef)
        if (!modalActive)
          tui.requestRender()
      })

      const sseFiber = yield* Effect.forkScoped(
        Effect.gen(function* () {
          while (yield* Ref.get(runningRef)) {
            const subEffect = Effect.scoped(
              Effect.gen(function* () {
                const subClient = yield* makeScopedAnchorUdsClient({
                  socketPath,
                  caller: { _tag: 'Board' },
                })
                const stream = yield* subClient.events.subscribe({
                  params: { workspaceId },
                  query: { role: 'board' },
                })
                yield* Stream.runForEach(stream, event =>
                  Effect.gen(function* () {
                    const modalActive = yield* Ref.get(modalActiveRef)
                    if (event._tag !== 'Invalidated' || modalActive)
                      return
                    yield* refreshView().pipe(Effect.orElseSucceed(() => undefined))
                  }))
              }),
            )
            yield* subEffect.pipe(Effect.orElseSucceed(() => undefined))
            if (yield* Ref.get(runningRef))
              yield* Effect.sleep('1 second')
          }
        }),
      )

      const promptUi = makeCliPromptUi(fs, path, term)

      yield* Effect.gen(function* () {
        while (yield* Ref.get(runningRef)) {
          const action = yield* Queue.take(actionQueue)
          if (action._tag === 'Close') {
            yield* Ref.set(runningRef, false)
            break
          }
          if (action._tag === 'Refresh') {
            yield* refreshView('').pipe(
              Effect.catch(err =>
                Effect.sync(() => {
                  component.setBanner(err.message)
                  tui.requestRender()
                }),
              ),
            )
            continue
          }

          const isFocusAction = action._tag === 'FocusFirstmate' || action._tag === 'FocusMate'
          if (isFocusAction) {
            const outcome = yield* executeCrewBoardAction({
              client,
              workspaceId,
              view: component.state.view,
              action,
              ui: {
                ...promptUi,
                notify: () => Effect.void,
              },
              onFocusFirstmate: () =>
                surface.focusStation({
                  workspaceRoot,
                  displayAgent: 'firstmate',
                  herdrSession,
                }),
              onFocusMate: (mateId, herdrTabId) =>
                surface.focusStation({
                  workspaceRoot,
                  displayAgent: mateId,
                  herdrTabId,
                  herdrSession,
                }),
            })
            if (outcome.closeAfter) {
              yield* Ref.set(runningRef, false)
              break
            }
            component.setBanner(outcome.banner ?? '')
            tui.requestRender()
            continue
          }

          yield* Ref.set(modalActiveRef, true)
          yield* stopTui()

          const result = yield* executeCrewBoardAction({
            client,
            workspaceId,
            view: component.state.view,
            action,
            ui: promptUi,
          }).pipe(
            Effect.result,
          )

          // Wait past NodeTerminal's 10ms RcRef idle TTL so rawMode/readline finalize before ProcessTerminal.start() snapshots wasRaw.
          yield* Effect.sleep('35 millis')
          yield* Ref.set(modalActiveRef, false)
          yield* startTui()
          if (Result.isSuccess(result)) {
            if (result.success.closeAfter) {
              yield* Ref.set(runningRef, false)
              break
            }
            yield* refreshView(result.success.banner ?? '').pipe(Effect.orElseSucceed(() => undefined))
          }
          else {
            yield* refreshView(result.failure.message).pipe(Effect.orElseSucceed(() => undefined))
          }
        }
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* Ref.set(runningRef, false)
            yield* Fiber.interrupt(sseFiber).pipe(Effect.orElseSucceed(() => undefined))
          }),
        ),
      )
    }),
  )
})
