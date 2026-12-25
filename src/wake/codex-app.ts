import type { Duration } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { CodexRpcConnector, CodexRpcSession } from './codex-rpc'
import type { AppProvisionInput, AppProvisionPort, DeliveryOutcome, DeliveryPort } from './ports'
import type { HostBinding, WakeJob } from '@/wire'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { homedir } from 'node:os'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from 'node:path'
import { Effect, Predicate, Result, Schema, String as Str, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import {
  ANCHOR_WAKE_DEVELOPER_INSTRUCTIONS,
  Fault,
  formatHostWakeEnvelope,
  RetryableDeliveryError,
  Text,
} from '@/wire'
import { CodexRpcError, makeCodexWsRpcConnector } from './codex-rpc'

interface CommandExecResult {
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
        const message = Str.trim(err.message ?? globalThis.String(err))
        const cause = Predicate.isObject(err) && 'cause' in err && Predicate.isObject(err.cause)
          ? (err.cause as { readonly code?: unknown })
          : undefined
        const code = typeof cause?.code === 'string'
          ? cause.code
          : Str.includes('ENOENT')(message)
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

const MACOS_CODEX_BUNDLE_CANDIDATES: ReadonlyArray<string> = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
]

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile())
      return false
    accessSync(candidate, fsConstants.X_OK)
    return true
  }
  catch {
    return false
  }
}

function resolveCodexBinary(
  explicit?: string | undefined,
  pathEnv?: string | undefined,
): string | undefined {
  if (explicit !== undefined && Str.trim(explicit).length > 0)
    return Str.trim(explicit)

  if (pathEnv !== undefined && pathEnv.length > 0) {
    for (const dir of Str.split(':')(pathEnv)) {
      if (dir.length === 0)
        continue
      const candidate = join(dir, 'codex')
      if (isExecutableFile(candidate))
        return candidate
    }
  }

  for (const candidate of MACOS_CODEX_BUNDLE_CANDIDATES) {
    if (isExecutableFile(candidate))
      return candidate
  }

  return undefined
}

function resolveDefaultCodexSocketPath(codexHome?: string | undefined): string {
  const base = codexHome !== undefined && Str.trim(codexHome).length > 0
    ? Str.trim(codexHome)
    : join(homedir(), '.codex')
  return join(base, 'app-server-control', 'app-server-control.sock')
}

const DaemonStartInfoSchema = Schema.Struct({
  socketPath: Schema.optionalKey(Schema.String),
})
const decodeDaemonStartInfo = Schema.decodeUnknownOption(Schema.fromJsonString(DaemonStartInfoSchema))

function extractSocketPathFromDaemonStart(stdout: string): string | undefined {
  const lines = Str.split('\n')(stdout)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = Str.trim(lines[i] ?? '')
    if (!Str.startsWith('{')(line))
      continue
    const decoded = decodeDaemonStartInfo(line)
    if (decoded._tag === 'Some' && decoded.value.socketPath !== undefined && decoded.value.socketPath.length > 0)
      return decoded.value.socketPath
  }
  return undefined
}

export interface CodexAppAdapterOptions {
  readonly runner: CommandRunner
  readonly codexBin?: string | undefined
  readonly codexHome?: string | undefined
  readonly pathEnv?: string | undefined
  readonly autoStartDaemon?: boolean | undefined
  readonly rpcConnector?: CodexRpcConnector | undefined
}

const decodeText = Schema.decodeEffect(Text)

function withConnectedCodexSession<A>(
  options: CodexAppAdapterOptions,
  use: (session: CodexRpcSession) => Effect.Effect<A, CodexRpcError>,
): Effect.Effect<A, CodexRpcError> {
  const connector = options.rpcConnector ?? makeCodexWsRpcConnector()
  const autoStart = options.autoStartDaemon ?? true
  const defaultSocket = resolveDefaultCodexSocketPath(options.codexHome)
  const defaultEndpoint = `unix://${defaultSocket}`

  return connector(defaultEndpoint, use).pipe(
    Effect.catch((err) => {
      if (err.kind !== 'ConnectFailed' || !autoStart)
        return Effect.fail(err)

      const bin = resolveCodexBinary(options.codexBin, options.pathEnv)
      if (bin === undefined) {
        return Effect.fail(CodexRpcError.make({
          kind: 'ConnectFailed',
          code: 'ENOENT',
          message: 'Codex CLI binary not found in PATH or /Applications/ChatGPT.app bundle.',
        }))
      }

      const trimmedCodexHome = options.codexHome !== undefined
        ? Str.trim(options.codexHome)
        : ''
      const runnerOptions = trimmedCodexHome.length > 0
        ? {
            env: {
              CODEX_HOME: trimmedCodexHome,
            },
          }
        : undefined
      return options.runner(bin, ['app-server', 'daemon', 'start'], runnerOptions).pipe(
        Effect.mapError(runErr =>
          CodexRpcError.make({
            kind: 'ConnectFailed',
            message: `Failed to start Codex app-server daemon via "${bin}": ${runErr.message}`,
            ...(runErr.code !== undefined
              ? { code: runErr.code }
              : {}),
          }),
        ),
        Effect.flatMap((res) => {
          if (res.exitCode !== 0) {
            const detail = Str.trim(res.stderr || res.stdout) || `exit ${res.exitCode}`
            return Effect.fail(CodexRpcError.make({
              kind: 'ConnectFailed',
              message: `Codex app-server daemon start failed: ${detail}`,
            }))
          }
          const startedSocket = extractSocketPathFromDaemonStart(res.stdout) ?? defaultSocket
          return connector(`unix://${startedSocket}`, use)
        }),
      )
    }),
  )
}

export function makeCodexAppDeliveryPort(options: CodexAppAdapterOptions): DeliveryPort {
  return {
    deliver: (binding: HostBinding, job: WakeJob) => {
      if (binding._tag !== 'CodexApp') {
        return Effect.succeed<DeliveryOutcome>({
          _tag: 'Relay',
          reason: `CodexApp adapter cannot deliver to binding ${binding._tag}.`,
        })
      }

      const envelope = formatHostWakeEnvelope(job, 'user-wrapped')

      return withConnectedCodexSession(options, session =>
        Effect.gen(function* () {
          const addedRes = yield* Effect.result(
            session.threadQueueAdd({
              threadId: binding.threadId,
              clientUserMessageId: job.wakeId,
              text: envelope,
            }),
          )

          if (Result.isFailure(addedRes)) {
            const err = addedRes.failure
            if (err.kind === 'RpcError') {
              return {
                _tag: 'Relay' as const,
                reason: `Codex thread/queue/add rejected (${err.rpcCode ?? 'rpc'}): ${err.message}`,
              }
            }
            if (err.kind === 'ConnectFailed') {
              return {
                _tag: 'Relay' as const,
                reason: err.message,
              }
            }
            return {
              _tag: 'Unknown' as const,
              reason: `Codex thread/queue/add outcome uncertain (${err.kind}): ${err.message}`,
            }
          }

          const { queueId } = addedRes.success

          const resumedRes = yield* Effect.result(
            session.threadResume({
              threadId: binding.threadId,
              cwd: binding.cwd,
              developerInstructions: ANCHOR_WAKE_DEVELOPER_INSTRUCTIONS,
            }),
          )

          if (Result.isSuccess(resumedRes))
            return { _tag: 'Delivered' as const }

          const resumeErr = resumedRes.failure
          const detail = `${resumeErr.message}${resumeErr.rpcCode !== undefined
            ? ` (code ${resumeErr.rpcCode})`
            : ''}`

          return {
            _tag: 'Unknown' as const,
            queueId,
            reason: `Codex message queued (${queueId}) but thread/resume did not complete: ${detail}`,
          }
        })).pipe(
        Effect.catch((err) => {
          if (err.kind === 'ConnectFailed') {
            if (err.code === 'EAGAIN' || err.code === 'EMFILE') {
              return Effect.fail(RetryableDeliveryError.make({
                reason: `Transient Codex connection failure (${err.code}): ${err.message}`,
              }))
            }
            return Effect.succeed<DeliveryOutcome>({
              _tag: 'Relay',
              reason: `Codex app-server unavailable before enqueue: ${err.message}`,
            })
          }
          return Effect.succeed<DeliveryOutcome>({
            _tag: 'Unknown',
            reason: `Codex RPC failed with uncertain delivery state (${err.kind}): ${err.message}`,
          })
        }),
      )
    },
  }
}

export function makeCodexAppProvisioner(options: CodexAppAdapterOptions): AppProvisionPort {
  return {
    prepare: (input: AppProvisionInput) =>
      decodeText(input.workspaceRoot).pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        Effect.flatMap(encodedCwd =>
          withConnectedCodexSession(options, session =>
            Effect.gen(function* () {
              const started = yield* session.threadStart({
                cwd: encodedCwd,
                model: input.preset.model,
                developerInstructions: ANCHOR_WAKE_DEVELOPER_INSTRUCTIONS,
              })
              yield* session.threadNameSet({
                threadId: started.threadId,
                name: input.title,
              }).pipe(
                Effect.tapError(err =>
                  Effect.logWarning(`Failed to set Codex thread name for ${started.threadId}: ${err.message}`),
                ),
                Effect.orElseSucceed(() => undefined),
              )
              return started
            })).pipe(
            Effect.mapError(err =>
              Fault.make({
                code: err.kind === 'ConnectFailed'
                  ? 'UNAVAILABLE'
                  : 'INTERNAL',
                message: `Failed to start new Codex App thread: ${err.message}`,
              }),
            ),
            Effect.flatMap(({ threadId }) =>
              decodeText(threadId).pipe(
                Effect.mapBoth({
                  onFailure: err => Fault.make({ code: 'INTERNAL', message: err.message }),
                  onSuccess: (encodedThreadId): HostBinding => ({
                    _tag: 'CodexApp',
                    threadId: encodedThreadId,
                    cwd: encodedCwd,
                  }),
                }),
              ),
            ),
          ),
        ),
      ),

    abort: (binding: HostBinding) => {
      if (binding._tag !== 'CodexApp')
        return Effect.void
      return withConnectedCodexSession(options, session =>
        session.threadDelete({ threadId: binding.threadId })).pipe(
        Effect.mapError(err =>
          Fault.make({
            code: 'INTERNAL',
            message: `Failed to clean up aborted Codex thread ${binding.threadId}: ${err.message}`,
          }),
        ),
      )
    },
  }
}
