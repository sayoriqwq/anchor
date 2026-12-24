import type { CommandRunner } from './codex-app'
import type { ManagedLifecyclePort } from './ports'
import type { DispatchInput, Id, ManagedCliHandle, PresetModelSnapshot } from '@/wire'
import { Effect, Option, Schema, String } from 'effect'
import { Fault, Text } from '@/wire'

const decodeText = Schema.decodeEffect(Text)

export interface ManagedCliLifecycleOptions {
  readonly runner: CommandRunner
  readonly herdrEnabled: boolean
  readonly herdrBin?: string | undefined
  readonly sessionRootDir: string
  readonly resolvePreset?: ((preset: Id) => Effect.Effect<Option.Option<PresetModelSnapshot>, Fault>) | undefined
  readonly isHandleBusy?: ((handle: ManagedCliHandle) => Effect.Effect<boolean, Fault>) | undefined
}

export function makeManagedCliLifecyclePort(options: ManagedCliLifecycleOptions): ManagedLifecyclePort {
  const herdrBin = options.herdrBin ?? 'herdr'
  let counter = 0

  return {
    prepare: (input: DispatchInput) =>
      Effect.gen(function* () {
        const presetOpt = input.preset !== undefined && options.resolvePreset !== undefined
          ? yield* options.resolvePreset(input.preset)
          : Option.none<PresetModelSnapshot>()
        const preset = Option.getOrUndefined(presetOpt)
        const host = preset?.host ?? 'Pi'

        if (host !== 'Pi' && host !== 'AgyCli') {
          return yield* Fault.make({
            code: 'INVALID_STATE',
            message: `Preset host ${host} is an App/GUI companion host; use assignment.attach instead of managed dispatch.`,
          })
        }

        if (host === 'AgyCli') {
          if (!options.herdrEnabled) {
            return yield* Fault.make({
              code: 'UNAVAILABLE',
              message: 'Managed AgyCli dispatch requires opt-in Herdr container integration (ANCHOR_HERDR=1).',
            })
          }
          const cmd = preset?.command ?? 'agy'
          const extraArgs = preset?.args ?? []
          const launchArgs = [
            'tab',
            'create',
            '--no-focus',
            '--title',
            `mate:${input.mateId}`,
            '--',
            cmd,
            ...extraArgs,
          ]
          const res = yield* options.runner(herdrBin, launchArgs).pipe(
            Effect.mapError(err => Fault.make({ code: 'UNAVAILABLE', message: `Failed to launch AgyCli tab: ${err.message}` })),
          )
          if (res.exitCode !== 0) {
            return yield* Fault.make({
              code: 'UNAVAILABLE',
              message: `herdr tab create failed (exit ${res.exitCode}): ${String.trim(res.stderr || res.stdout)}`,
            })
          }
          const tabIdRaw = String.trim(res.stdout) || `herdr-tab-${input.mateId}-${++counter}`
          const herdrTabId = yield* decodeText(tabIdRaw).pipe(
            Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
          )
          return {
            ownedByDaemon: true as const,
            binding: {
              _tag: 'AgyCli' as const,
              herdrTabId,
            },
          }
        }

        counter += 1
        const sessionFile = yield* decodeText(
          `${options.sessionRootDir}/pi-${input.mateId}-${counter}.jsonl`,
        ).pipe(Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })))

        if (!options.herdrEnabled) {
          return {
            ownedByDaemon: true as const,
            binding: {
              _tag: 'Pi' as const,
              sessionFile,
            },
          }
        }

        const cmd = preset?.command ?? 'pi'
        const extraArgs = preset?.args ?? []
        const launchArgs = [
          'tab',
          'create',
          '--no-focus',
          '--title',
          `mate:${input.mateId}`,
          '--',
          cmd,
          '--session',
          sessionFile,
          ...extraArgs,
        ]
        const res = yield* options.runner(herdrBin, launchArgs).pipe(
          Effect.mapError(err => Fault.make({ code: 'UNAVAILABLE', message: `Failed to launch Pi tab: ${err.message}` })),
        )
        if (res.exitCode !== 0) {
          return yield* Fault.make({
            code: 'UNAVAILABLE',
            message: `herdr tab create for Pi failed (exit ${res.exitCode}): ${String.trim(res.stderr || res.stdout)}`,
          })
        }
        const tabIdRaw = String.trim(res.stdout)
        const herdrTabId = tabIdRaw.length > 0
          ? yield* decodeText(tabIdRaw).pipe(
            Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
          )
          : undefined
        return {
          ownedByDaemon: true as const,
          binding: {
            _tag: 'Pi' as const,
            sessionFile,
            ...(herdrTabId !== undefined
              ? { herdrTabId }
              : {}),
          },
        }
      }),

    resume: handle => Effect.succeed(handle),

    release: (handle: ManagedCliHandle) =>
      Effect.gen(function* () {
        if (handle.ownedByDaemon !== true) {
          return yield* Fault.make({
            code: 'FORBIDDEN',
            message: 'Refusing to release handle not owned by Anchor daemon.',
          })
        }
        if (options.isHandleBusy !== undefined) {
          const busy = yield* options.isHandleBusy(handle)
          if (busy) {
            return yield* Fault.make({
              code: 'CONFLICT',
              message: 'Refusing to force-close busy managed session; wait for idle.',
            })
          }
        }
        const tabId = handle.binding._tag === 'AgyCli'
          ? handle.binding.herdrTabId
          : handle.binding.herdrTabId
        if (!options.herdrEnabled || tabId === undefined)
          return
        const res = yield* options.runner(herdrBin, ['tab', 'close', '--tab', tabId]).pipe(
          Effect.mapError(err => Fault.make({ code: 'UNAVAILABLE', message: `Failed to close Herdr tab ${tabId}: ${err.message}` })),
        )
        if (res.exitCode !== 0) {
          return yield* Fault.make({
            code: 'UNAVAILABLE',
            message: `herdr tab close ${tabId} failed (exit ${res.exitCode}): ${String.trim(res.stderr || res.stdout)}`,
          })
        }
      }),
  }
}
