import type { Duration } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { DeliveryOutcome, DeliveryPort } from './ports'
import type { HostBinding, WakeJob } from '@/wire'
import { Array, Effect, Predicate, Stream, String } from 'effect'
import { ChildProcess } from 'effect/process'
import { RetryableDeliveryError } from '@/wire'

export interface CommandExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type CommandRunner = (
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly cwd?: string | undefined, readonly env?: Readonly<Record<string, string | undefined>> | undefined },
) => Effect.Effect<CommandExecResult, { readonly code?: string | undefined, readonly message: string }>

export function makeEffectCommandRunner(
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  timeout: Duration.Input = '30 seconds',
): CommandRunner {
  return (command, args, options) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, [...args], {
            ...(options?.cwd !== undefined
              ? { cwd: options.cwd }
              : {}),
            ...(options?.env !== undefined
              ? { env: options.env, extendEnv: true }
              : {}),
          }),
        )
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
      Effect.timeoutOption(timeout),
      Effect.mapError((err) => {
        const message = String.trim(err.message ?? globalThis.String(err))
        const cause = Predicate.isObject(err) && 'cause' in err && Predicate.isObject(err.cause)
          ? (err.cause as { readonly code?: unknown })
          : undefined
        const code = typeof cause?.code === 'string'
          ? cause.code
          : String.includes('ENOENT')(message)
            ? 'ENOENT'
            : undefined
        return { code, message }
      }),
      Effect.flatMap(opt =>
        Effect.fromOption(opt).pipe(
          Effect.mapError(() => ({
            code: 'ETIMEDOUT',
            message: `Command "${command}" timed out after ${globalThis.String(timeout)}`,
          })),
        ),
      ),
    )
}

const QUEUE_ID_RE = /(?:queue[_-]?id|queued\s+as|id)\s*[:=#]\s*([\w.:-]+)/i

function extractCodexQueueId(output: string): string | undefined {
  const match = QUEUE_ID_RE.exec(output)
  return match?.[1]
}

const CONFIRMED_NOT_ENQUEUED_PATTERNS = [
  /queue\/add.*(?:reject|fail|denied|error)/i,
  /not\s+(?:en)?queued/i,
  /thread\s+(?:not\s+found|unknown|invalid)/i,
  /invalid\s+thread/i,
  /no\s+such\s+thread/i,
]

const RESUME_WARNING_PATTERNS = [
  /warn(?:ing)?/i,
  /resume\s+fail/i,
  /could\s+not\s+resume/i,
  /unable\s+to\s+resume/i,
  /write\s+lock/i,
  /lock(?:ed|ing)\s+conflict/i,
  /already\s+(?:running|active|busy)/i,
]

/**
 * Strict 3-branch CodexApp `codex queue --thread <id> --message <text> --resume` classifier:
 * 1. Confirmed NOT enqueued (queue/add rejected / unknown thread) -> Relay (NeedsRelay).
 * 2. Clean exit 0 with no resume warning -> Delivered.
 * 3. Exit 0 with resume warning OR ambiguous non-zero/post-enqueue failure -> Unknown (UnknownCheck + queueId).
 */
function parseCodexQueueOutcome(result: CommandExecResult): DeliveryOutcome {
  const combined = `${result.stdout}\n${result.stderr}`
  const queueId = extractCodexQueueId(combined)

  if (result.exitCode === 0) {
    const hasResumeWarning = Array.some(RESUME_WARNING_PATTERNS, re => re.test(combined))
    if (hasResumeWarning) {
      return {
        _tag: 'Unknown',
        reason: `codex queue exited 0 with resume warning: ${String.trim(result.stderr || result.stdout) || 'check thread state'}`,
        ...(queueId !== undefined
          ? { queueId }
          : {}),
      }
    }
    return { _tag: 'Delivered' }
  }

  const confirmedNotEnqueued = queueId === undefined
    && Array.some(CONFIRMED_NOT_ENQUEUED_PATTERNS, re => re.test(combined))
  if (confirmedNotEnqueued) {
    return {
      _tag: 'Relay',
      reason: `codex queue/add rejected (exit ${result.exitCode}): ${String.trim(result.stderr || result.stdout) || 'not enqueued'}`,
    }
  }

  return {
    _tag: 'Unknown',
    reason: `codex queue failed with exit ${result.exitCode} without proof of non-enqueue: ${String.trim(result.stderr || result.stdout) || 'inspect Codex App thread'}`,
    ...(queueId !== undefined
      ? { queueId }
      : {}),
  }
}

export interface CodexAppAdapterOptions {
  readonly runner: CommandRunner
  readonly codexBin?: string | undefined
}

export function makeCodexAppDeliveryPort(options: CodexAppAdapterOptions): DeliveryPort {
  const bin = options.codexBin ?? 'codex'
  return {
    deliver: (binding: HostBinding, job: WakeJob) => {
      if (binding._tag !== 'CodexApp') {
        return Effect.succeed<DeliveryOutcome>({
          _tag: 'Relay',
          reason: `CodexApp adapter cannot deliver to binding ${binding._tag}.`,
        })
      }
      const args = [
        'queue',
        '--thread',
        binding.threadId,
        '--message',
        job.message,
        '--resume',
      ]
      return options.runner(bin, args, { cwd: binding.cwd }).pipe(
        Effect.map(parseCodexQueueOutcome),
        Effect.catch((err) => {
          if (err.code === 'ENOENT') {
            return Effect.succeed<DeliveryOutcome>({
              _tag: 'Relay',
              reason: `Codex CLI binary "${bin}" not found (not enqueued).`,
            })
          }
          if (err.code === 'EAGAIN' || err.code === 'EMFILE') {
            return Effect.fail(
              RetryableDeliveryError.make({
                reason: `Transient spawn failure before codex queue/add (${err.code}): ${err.message}`,
              }),
            )
          }
          return Effect.succeed<DeliveryOutcome>({
            _tag: 'Unknown',
            reason: `Codex queue command interrupted or failed before reply: ${err.message}`,
          })
        }),
      )
    },
  }
}
