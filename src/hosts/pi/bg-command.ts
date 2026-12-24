import type { Duration } from 'effect'
import type { PiWakeHost } from './wake-consumer'
import type { TrackId, WorkspaceId } from '@/wire'
import { execPath } from 'node:process'
import { Clock, Effect, Exit, Fiber, Option, Queue, Random, Schema, Scope, Stream, String } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Fault, Id, makeScopedAnchorUdsClient, Text } from '@/wire'

const decodeId = Schema.decodeEffect(Id)
const decodeText = Schema.decodeEffect(Text)

const BgMonitorConfigJson = Schema.fromJsonString(
  Schema.Struct({
    command: Schema.String,
    args: Schema.Array(Schema.String),
    cwd: Schema.String,
    socketPath: Schema.String,
    workspaceId: Schema.String,
    trackId: Schema.optional(Schema.String),
    jobId: Schema.String,
  }),
)
const encodeMonitorConfig = Schema.encodeEffect(BgMonitorConfigJson)

const BgMonitorResultJson = Schema.fromJsonString(
  Schema.Struct({
    exitCode: Schema.Finite,
    stdout: Schema.String,
    stderr: Schema.String,
  }),
)
const decodeMonitorResult = Schema.decodeUnknownOption(BgMonitorResultJson)

const DETACHED_MONITOR_SCRIPT = `
const { spawn } = require('node:child_process');
const http = require('node:http');
const cfg = JSON.parse(process.env.ANCHOR_BG_CONFIG || '{}');
let parentAlive = true;
process.stdin.on('end', () => { parentAlive = false; });
process.stdin.on('close', () => { parentAlive = false; });
process.stdin.resume();

const child = spawn(cfg.command, cfg.args || [], { cwd: cfg.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
const outChunks = [];
const errChunks = [];
const MAX = 1024 * 1024;
let outLen = 0;
let errLen = 0;
child.stdout.on('data', (c) => { if (outLen < MAX) { outChunks.push(c); outLen += c.length; } });
child.stderr.on('data', (c) => { if (errLen < MAX) { errChunks.push(c); errLen += c.length; } });

function sendNotice(exitCode, stdout, stderr) {
  const preview = (stdout || stderr || '').trim().slice(0, 2000) || ('exitCode=' + exitCode);
  const body = JSON.stringify({
    noticeId: 'bg-' + cfg.jobId,
    ...(cfg.trackId ? { trackId: cfg.trackId } : {}),
    kind: 'background_command_finished',
    summary: 'Background command "' + cfg.command + '" exited ' + exitCode + ' (job ' + cfg.jobId + ').',
    evidence: preview,
  });
  const req = http.request({
    socketPath: cfg.socketPath,
    path: '/v1/workspaces/' + encodeURIComponent(cfg.workspaceId) + '/notices',
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'x-anchor-caller': JSON.stringify({ _tag: 'NoticeOnly' }),
    },
  }, (res) => { res.resume(); res.on('end', () => process.exit(0)); });
  req.on('error', () => process.exit(0));
  req.write(body);
  req.end();
}

function finish(exitCode, stdout, stderr) {
  if (!parentAlive) {
    sendNotice(exitCode, stdout, stderr);
    return;
  }
  const line = JSON.stringify({ exitCode, stdout, stderr });
  process.stdout.on('error', () => sendNotice(exitCode, stdout, stderr));
  process.stdout.write(line, () => process.exit(0));
}

child.on('error', (err) => finish(1, '', String(err && err.message ? err.message : err)));
child.on('close', (code) => {
  const stdout = Buffer.concat(outChunks).toString('utf8');
  const stderr = Buffer.concat(errChunks).toString('utf8');
  finish(typeof code === 'number' ? code : 1, stdout, stderr);
});
`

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
    | {
      readonly _tag: 'Backgrounded'
      readonly jobId: string
      readonly completionFiber: Fiber.Fiber<BgCommandOutcome, never>
      readonly detachParentLink: Effect.Effect<void>
    }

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
 * - Exceeds `threshold`: detaches via `ChildProcessHandle.unref` inside an OS-detached Node
 *   monitor so it survives even full Pi process exit; while Pi remains alive delivers local
 *   `followUp` (or falls back to `notice.emit` if session inactive/throws); if Pi exits before
 *   command completion, the detached monitor posts the idempotent `NoticeOnly` notice directly over UDS.
 */
export const runWithAutoBackground = Effect.fn('hosts/pi/bg-command/runWithAutoBackground')(function* (
  options: BgCommandOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const now = yield* Clock.currentTimeMillis
  const nonce = yield* Random.nextIntBetween(0, 1_679_616)
  const jobId = `job-${now}-${nonce.toString(36)}`
  const args = options.args ?? []
  const threshold = options.threshold ?? '5 seconds'

  const configJson = yield* encodeMonitorConfig({
    command: options.command,
    args,
    cwd: options.cwd,
    socketPath: options.socketPath,
    workspaceId: options.workspaceId,
    jobId,
    ...(options.trackId !== undefined
      ? { trackId: options.trackId }
      : {}),
  }).pipe(Effect.orElseSucceed(() => '{}'))

  const keepaliveQueue = yield* Queue.unbounded<Uint8Array>()
  const monitorScope = yield* Scope.make()
  const handleOpt = yield* Scope.provide(monitorScope)(
    spawner.spawn(
      ChildProcess.make(execPath, ['-e', DETACHED_MONITOR_SCRIPT], {
        cwd: options.cwd,
        detached: true,
        stdin: Stream.fromQueue(keepaliveQueue),
        stdout: 'pipe',
        stderr: 'ignore',
        env: { ANCHOR_BG_CONFIG: configJson },
        extendEnv: true,
      }),
    ),
  ).pipe(Effect.option)

  if (Option.isNone(handleOpt)) {
    yield* Queue.shutdown(keepaliveQueue)
    yield* Scope.close(monitorScope, Exit.void)
    return {
      _tag: 'Completed',
      outcome: {
        jobId,
        exitCode: 1,
        stdout: '',
        stderr: 'Failed to spawn background command monitor.',
        routedVia: 'inline',
      },
    } satisfies BgCommandStartResult
  }

  const handle = handleOpt.value

  const procFiber = yield* Effect.forkDetach(
    Effect.all(
      [
        handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        handle.exitCode,
      ],
      { concurrency: 'unbounded' },
    ).pipe(
      Effect.map(([raw]) => {
        const parsed = decodeMonitorResult(raw)
        return Option.isSome(parsed)
          ? parsed.value
          : {
              exitCode: 1,
              stdout: '',
              stderr: String.trim(raw),
            }
      }),
      Effect.catch(err =>
        Effect.succeed({
          exitCode: 1,
          stdout: '',
          stderr: err.message ?? globalThis.String(err),
        }),
      ),
    ),
  )

  const quickOpt = yield* Fiber.join(procFiber).pipe(
    Effect.timeoutOption(threshold),
  )

  if (Option.isSome(quickOpt)) {
    yield* Queue.shutdown(keepaliveQueue)
    yield* Scope.close(monitorScope, Exit.void)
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

  yield* handle.unref.pipe(Effect.orElseSucceed(() => undefined))

  const completionFiber = yield* Effect.forkDetach(
    Effect.gen(function* () {
      const res = yield* Fiber.join(procFiber)
      yield* Queue.shutdown(keepaliveQueue)
      yield* Scope.close(monitorScope, Exit.void)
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
    detachParentLink: Queue.shutdown(keepaliveQueue).pipe(
      Effect.andThen(Scope.close(monitorScope, Exit.void)),
    ),
  } satisfies BgCommandStartResult
})
