import type { Scope } from 'effect'
import type { WorkspaceId } from '@/wire'
import { Context, Effect, Layer } from 'effect'

interface NudgeArbiterService {
  readonly acquireDesktopPresenter: Effect.Effect<void, never, Scope.Scope>
  readonly hasDesktopPresenter: Effect.Effect<boolean>
  readonly disconnectEpoch: Effect.Effect<number>
  readonly recordDesktopHandled: (workspaceId: WorkspaceId, activeIds: ReadonlySet<string>) => Effect.Effect<void>
  readonly getDesktopHandled: (workspaceId: WorkspaceId) => Effect.Effect<ReadonlySet<string>>
}

export class NudgeArbiter extends Context.Service<NudgeArbiter, NudgeArbiterService>()(
  'anchor/daemon/nudge-arbiter/NudgeArbiter',
) {}

export const NudgeArbiterLive = Layer.sync(NudgeArbiter, () => {
  const presenters = new Set<symbol>()
  let epoch = 0
  const desktopHandledByWorkspace = new Map<WorkspaceId, Set<string>>()

  return NudgeArbiter.of({
    acquireDesktopPresenter: Effect.acquireRelease(
      Effect.sync(() => {
        const token = Symbol('desktop-nudge-presenter')
        presenters.add(token)
        return token
      }),
      token =>
        Effect.sync(() => {
          presenters.delete(token)
          if (presenters.size === 0)
            epoch += 1
        }),
    ).pipe(Effect.as(undefined)),
    hasDesktopPresenter: Effect.sync(() => presenters.size > 0),
    disconnectEpoch: Effect.sync(() => epoch),
    recordDesktopHandled: (workspaceId, activeIds) =>
      Effect.sync(() => {
        desktopHandledByWorkspace.set(workspaceId, new Set(activeIds))
      }),
    getDesktopHandled: workspaceId =>
      Effect.sync(() => desktopHandledByWorkspace.get(workspaceId) ?? new Set<string>()),
  })
})
