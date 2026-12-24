import type { Duration } from 'effect'
import type { PiWakeHost } from './wake-consumer'
import type { TrackId, WorkspaceId } from '@/wire'
import { Clock, Effect, Fiber, Option, Random, Schema, Stream, String } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Fault, Id, makeScopedAnchorUdsClient, Text } from '@/wire'

const decodeId = Schema.decodeEffect(Id)
const decodeText = Schema.decodeEffect(Text)

export interface BgCommandOptions {
  readonly command: string
  readonly args?: ReadonlyArray<string> | undefined
  readonly cwd: string
  readonly threshold?: Duration.Input | undefined
  readonly socketPath: string
  readonly workspaceId: WorkspaceId
  readonly trackId?: TrackId | undefined
  readonly isSessionActive: () => boolean
  readonly host: Pick<PiWakeHost, 'sendMessage'>
  readonly onBackgroundComplete?: ((outcome: BgCommandOutcome) => Effect.Effect<void>) | undefined
}

interface BgCommandOutcome {
  readonly jobId: string
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly routedVia: 'inline' | 'followUp' | 'notice'
}

type BgCommandStartResult
  = | { readonly _tag: 'Completed', readonly outcome: BgCommandOutcome }
    | { readonly _tag: 'Backgrounded', readonly jobId: string, readonly completionFiber: Fiber.Fiber<BgCommandOutcome, never> }

const runSubprocess = Effect.fn('hosts/pi/bg-command/runSubprocess')(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(command, [...args], { cwd }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: 'unbounded' },
      )
      return {
        exitCode: Number(exitCode),
        stdout,
        stderr,
      }
    }),
  ).pipe(
    Effect.catch(err =>
      Effect.succeed({
        exitCode: 1,
        stdout: '',
        stderr: err.message ?? globalThis.String(err),
      }),
    ),
  )
})

const emitFallbackNotice = Effect.fn('hosts/pi/bg-command/emitFallbackNotice')(function* (input: {
  readonly socketPath: string
  readonly workspaceId: WorkspaceId
  readonly trackId?: TrackId | undefined
  readonly jobId: string
  readonly command: string
  readonly exitCode: number
  readonly outputPreview: string
}) {
  const noticeId = yield* decodeId(`bg-${input.jobId}`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const kind = yield* decodeText('background_command_finished').pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
  const summary = yield* decodeText(
    `Background command "${input.command}" exited ${input.exitCode} (job ${input.jobId}).`,
  ).pipe(Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })))
  const evidence = yield* decodeText(
    String.slice(0, 2000)(String.trim(input.outputPreview)) || `exitCode=${input.exitCode}`,
  ).pipe(Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })))

  yield* Effect.scoped(
    Effect.gen(function* () {
      const client = yield* makeScopedAnchorUdsClient({
        socketPath: input.socketPath,
        caller: { _tag: 'NoticeOnly' },
      })
      yield* client.rest.noticeEmit({
        params: { workspaceId: input.workspaceId },
        payload: {
          noticeId,
          kind,
          summary,
          evidence,
          ...(input.trackId !== undefined
            ? { trackId: input.trackId }
            : {}),
        },
      })
    }),
  ).pipe(Effect.orElseSucceed(() => undefined))
})

/**
 * Firstmate 5-second auto-background shell runner (`North surface.md#background`):
 * - Finishes within `threshold` (default 5 seconds): returns output inline.
 * - Exceeds `threshold`: detaches to background immediately; on finish delivers local `followUp`
 *   if same Firstmate session is still active, else emits an unprivileged `notice.emit`.
 */
export const runWithAutoBackground = Effect.fn('hosts/pi/bg-command/runWithAutoBackground')(function* (
  options: BgCommandOptions,
) {
  const now = yield* Clock.currentTimeMillis
  const nonce = yield* Random.nextIntBetween(0, 1_679_616)
  const jobId = `job-${now}-${nonce.toString(36)}`
  const args = options.args ?? []
  const threshold = options.threshold ?? '5 seconds'

  const procFiber = yield* Effect.forkDetach(runSubprocess(options.command, args, options.cwd))
  const quickOpt = yield* Fiber.join(procFiber).pipe(
    Effect.timeoutOption(threshold),
  )

  if (Option.isSome(quickOpt)) {
    const res = quickOpt.value
    const outcome: BgCommandOutcome = {
      jobId,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      routedVia: 'inline',
    }
    return { _tag: 'Completed', outcome } satisfies BgCommandStartResult
  }

  const completionFiber = yield* Effect.forkDetach(
    Effect.gen(function* () {
      const res = yield* Fiber.join(procFiber)
      const preview = String.trim(res.stdout || res.stderr)
      let routedVia: 'followUp' | 'notice'
      if (options.isSessionActive()) {
        const delivered = yield* Effect.try({
          try: () => {
            options.host.sendMessage(
              {
                customType: 'anchor-bg-command',
                content: `Background command "${options.command}" finished (job=${jobId}, exit=${res.exitCode}):\n${preview || '(no output)'}`,
                display: true,
                details: { jobId, exitCode: res.exitCode },
              },
              { triggerTurn: true, deliverAs: 'followUp' },
            )
          },
          catch: err => Fault.make({
            code: 'INTERNAL',
            message: globalThis.String(err),
          }),
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
        if (delivered) {
          routedVia = 'followUp'
        }
        else {
          routedVia = 'notice'
          yield* emitFallbackNotice({
            socketPath: options.socketPath,
            workspaceId: options.workspaceId,
            trackId: options.trackId,
            jobId,
            command: options.command,
            exitCode: res.exitCode,
            outputPreview: preview,
          }).pipe(Effect.orElseSucceed(() => undefined))
        }
      }
      else {
        routedVia = 'notice'
        yield* emitFallbackNotice({
          socketPath: options.socketPath,
          workspaceId: options.workspaceId,
          trackId: options.trackId,
          jobId,
          command: options.command,
          exitCode: res.exitCode,
          outputPreview: preview,
        }).pipe(Effect.orElseSucceed(() => undefined))
      }
      const outcome: BgCommandOutcome = {
        jobId,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        routedVia,
      }
      if (options.onBackgroundComplete !== undefined)
        yield* options.onBackgroundComplete(outcome)
      return outcome
    }),
  )

  return {
    _tag: 'Backgrounded',
    jobId,
    completionFiber,
  } satisfies BgCommandStartResult
})
