import type { Caller, Generation, OpId, TrackId, WorkspaceId as WorkspaceIdType } from '@/wire'
import { pid } from 'node:process'
import { Clock, Console, Context, Effect, Option, Path, Random, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import {
  Fault,
  GenerationFromString,
  Id,
  makeScopedAnchorUdsClient,
  OpId as OpIdSchema,
  resolveAnchorPaths,
  Text,
  TrackId as TrackIdSchema,
  WakeId,
  WorkspaceId,
} from '@/wire'

export class CliTty extends Context.Service<CliTty, { readonly isTty: boolean }>()(
  'anchor/hosts/cli/commands/CliTty',
) {}

const decodeOpId = Schema.decodeEffect(OpIdSchema)
const decodeText = Schema.decodeEffect(Text)

interface ResolveCliCallerInput {
  readonly verb: string
  readonly isTty: boolean
  readonly asBoard: boolean
  readonly trackId?: TrackId | undefined
  readonly generation?: Generation | undefined
  readonly leaseGen?: Generation | undefined
}

const ANONYMOUS_ALLOWED_VERBS = new Set(['status', 'view', 'notice.emit'])

const resolveCliCaller = Effect.fn('hosts/cli/commands/resolveCliCaller')(function* (
  input: ResolveCliCallerInput,
) {
  const identityCount = (input.asBoard ? 1 : 0)
    + (input.generation !== undefined
      ? 1
      : 0)
    + (input.leaseGen !== undefined
      ? 1
      : 0)
  if (identityCount > 1) {
    return yield* Fault.make({
      code: 'INVALID_STATE',
      message: 'Specify at most one caller identity (--board, --gen, or --lease-gen).',
    })
  }

  if (input.asBoard) {
    if (!input.isTty && !ANONYMOUS_ALLOWED_VERBS.has(input.verb)) {
      return yield* Fault.make({
        code: 'FORBIDDEN',
        message: 'Refusing Caller=Board write request from a non-TTY pipeline.',
      })
    }
    return Option.some<Caller>({ _tag: 'Board' })
  }

  if (input.leaseGen !== undefined)
    return Option.some<Caller>({ _tag: 'Firstmate', leaseGen: input.leaseGen })

  if (input.generation !== undefined) {
    if (input.trackId === undefined) {
      return yield* Fault.make({
        code: 'INVALID_STATE',
        message: '--gen requires a trackId.',
      })
    }
    return Option.some<Caller>({
      _tag: 'Mate',
      trackId: input.trackId,
      generation: input.generation,
    })
  }

  if (!ANONYMOUS_ALLOWED_VERBS.has(input.verb)) {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: `Write verb "${input.verb}" requires explicit caller identity (--gen <N>, --lease-gen <N>, or interactive --board). CLI never auto-fills --gen.`,
    })
  }

  return Option.none<Caller>()
})

const workspaceFlag = Flag.String('workspace').pipe(
  Flag.withAlias('w'),
  Flag.withSchema(WorkspaceId),
  Flag.withDescription('Initialized workspace ID'),
)

const workspaceRootFlag = Flag.String('workspace-root').pipe(
  Flag.optional,
  Flag.withDescription('Optional workspace root directory containing .anchor/config.json'),
)

const boardFlag = Flag.Boolean('board').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Act with Board caller identity (interactive TTY only for writes)'),
)

const genFlag = Flag.String('gen').pipe(
  Flag.withSchema(GenerationFromString),
  Flag.optional,
  Flag.withDescription('Explicit Mate generation (never auto-filled)'),
)

const leaseGenFlag = Flag.String('lease-gen').pipe(
  Flag.withSchema(GenerationFromString),
  Flag.optional,
  Flag.withDescription('Explicit Firstmate lease generation'),
)

const opIdFlag = Flag.String('op-id').pipe(
  Flag.withSchema(OpIdSchema),
  Flag.optional,
  Flag.withDescription('Stable idempotency opId'),
)

const makeFallbackOpId = Effect.fn('hosts/cli/commands/makeFallbackOpId')(function* (
  verb: string,
  provided: Option.Option<OpId>,
) {
  if (Option.isSome(provided))
    return provided.value
  const now = yield* Clock.currentTimeMillis
  const nonce = yield* Random.nextIntBetween(0, 1_679_616)
  return yield* decodeOpId(`cli-${verb}-${now}-${pid}-${nonce.toString(36)}`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
})

type ScopedClient = Effect.Success<ReturnType<typeof makeScopedAnchorUdsClient>>

function withUdsClient<A, E>(
  options: {
    readonly caller: Option.Option<Caller>
    readonly workspaceId?: WorkspaceIdType | undefined
    readonly workspaceRoot?: string | undefined
  },
  run: (client: ScopedClient) => Effect.Effect<A, E>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const paths = yield* resolveAnchorPaths().pipe(
        Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to resolve Anchor paths: ${err.message}` })),
      )
      const client = yield* makeScopedAnchorUdsClient({
        socketPath: paths.socketPath,
        caller: Option.getOrUndefined(options.caller),
      })
      if (options.workspaceRoot !== undefined) {
        const resolvedRoot = path.resolve(options.workspaceRoot)
        const rootPath = yield* decodeText(resolvedRoot).pipe(
          Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
        )
        const opened = yield* client.rest.workspaceOpen({
          payload: { rootPath },
        })
        if (options.workspaceId !== undefined && opened.workspaceId !== options.workspaceId) {
          return yield* Fault.make({
            code: 'WORKSPACE_UNINITIALIZED',
            message: `Workspace root ${resolvedRoot} belongs to ${opened.workspaceId}, not ${options.workspaceId}.`,
          })
        }
      }
      return yield* run(client)
    }),
  )
}

function runWriteCommand<A, E>(
  input: {
    readonly verb: string
    readonly workspaceId: WorkspaceIdType
    readonly workspaceRoot: Option.Option<string>
    readonly board: boolean
    readonly trackId?: TrackId | undefined
    readonly gen?: Option.Option<Generation> | undefined
    readonly leaseGen: Option.Option<Generation>
    readonly opId: Option.Option<OpId>
  },
  execute: (client: ScopedClient, opId: OpId) => Effect.Effect<A, E>,
) {
  return Effect.gen(function* () {
    const tty = yield* CliTty
    const caller = yield* resolveCliCaller({
      verb: input.verb,
      isTty: tty.isTty,
      asBoard: input.board,
      trackId: input.trackId,
      generation: input.gen !== undefined
        ? Option.getOrUndefined(input.gen)
        : undefined,
      leaseGen: Option.getOrUndefined(input.leaseGen),
    })
    const resolvedOpId = yield* makeFallbackOpId(input.verb, input.opId)
    return yield* withUdsClient(
      {
        caller,
        workspaceId: input.workspaceId,
        workspaceRoot: Option.getOrUndefined(input.workspaceRoot),
      },
      client => execute(client, resolvedOpId),
    )
  })
}

function runStatus() {
  return withUdsClient({
    caller: Option.none(),
  }, client =>
    Effect.gen(function* () {
      const status = yield* client.rest.status()
      yield* Console.log(`ok version=${status.version} pid=${status.pid} socket=${status.socketPath}`)
    }))
}

const statusCmd = Command.make('status', {}, runStatus)

const daemonStatusCmd = Command.make('status', {}, runStatus)
const daemonCmd = Command.make('daemon').pipe(Command.withSubcommands([daemonStatusCmd]))

const viewCmd = Command.make(
  'view',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
  },
  ({ workspace, workspaceRoot }) =>
    withUdsClient(
      {
        caller: Option.none(),
        workspaceId: workspace,
        workspaceRoot: Option.getOrUndefined(workspaceRoot),
      },
      client =>
        Effect.gen(function* () {
          const view = yield* client.rest.view({
            params: { workspaceId: workspace },
          })
          yield* Console.log(
            `workspace=${view.workspaceId} rev=${view.revision} tracks=${view.tracks.length} notices=${view.notices.length}`,
          )
        }),
    ),
)

const trackOpenCmd = Command.make(
  'open',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    trackId: Argument.String('track').pipe(Argument.withSchema(TrackIdSchema)),
    title: Flag.String('title').pipe(Flag.withSchema(Text)),
    standing: Flag.Boolean('standing').pipe(Flag.withDefault(false)),
    summary: Flag.String('summary').pipe(Flag.withSchema(Text), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, trackId, title, standing, summary, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'track.open',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const summaryVal = Option.getOrUndefined(summary)
          const res = yield* client.rest.trackOpen({
            params: { workspaceId: workspace },
            payload: summaryVal !== undefined
              ? {
                  opId: resolvedOpId,
                  trackId,
                  title,
                  standing,
                  summary: summaryVal,
                }
              : {
                  opId: resolvedOpId,
                  trackId,
                  title,
                  standing,
                },
          })
          yield* Console.log(`opened track=${res.track.trackId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const trackSummaryCmd = Command.make(
  'summary',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    trackId: Argument.String('track').pipe(Argument.withSchema(TrackIdSchema)),
    summary: Argument.String('summary').pipe(Argument.withSchema(Text)),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, trackId, summary, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'track.summary',
        workspaceId: workspace,
        workspaceRoot,
        board,
        trackId,
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.trackSummary({
            params: { workspaceId: workspace, trackId },
            payload: { opId: resolvedOpId, summary },
          })
          yield* Console.log(`summary track=${res.track.trackId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const trackCmd = Command.make('track').pipe(Command.withSubcommands([trackOpenCmd, trackSummaryCmd]))

const assignmentDispatchCmd = Command.make(
  'dispatch',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    trackId: Argument.String('track').pipe(Argument.withSchema(TrackIdSchema)),
    instruction: Flag.String('instruction').pipe(Flag.withSchema(Text)),
    preset: Flag.String('preset').pipe(Flag.withSchema(Id), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, trackId, instruction, preset, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'assignment.dispatch',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const presetVal = Option.getOrUndefined(preset)
          const res = yield* client.rest.assignmentDispatch({
            params: { workspaceId: workspace, trackId },
            payload: presetVal !== undefined
              ? { opId: resolvedOpId, instruction, preset: presetVal }
              : { opId: resolvedOpId, instruction },
          })
          yield* Console.log(
            `dispatched track=${res.assignment.trackId} gen=${res.assignment.generation} wake=${res.wake.wakeId} op=${resolvedOpId}`,
          )
        }),
    ),
)

const assignmentHandoverCmd = Command.make(
  'handover',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    trackId: Argument.String('track').pipe(Argument.withSchema(TrackIdSchema)),
    expectedGen: Flag.String('expected-gen').pipe(Flag.withSchema(GenerationFromString)),
    instruction: Flag.String('instruction').pipe(Flag.withSchema(Text)),
    companionPi: Flag.String('companion-pi').pipe(Flag.withSchema(Text), Flag.optional),
    preset: Flag.String('preset').pipe(Flag.withSchema(Id), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, trackId, expectedGen, instruction, companionPi, preset, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'assignment.handover',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const companionSession = Option.getOrUndefined(companionPi)
          const presetVal = Option.getOrUndefined(preset)
          const target = companionSession !== undefined
            ? {
                _tag: 'Companion' as const,
                binding: { _tag: 'Pi' as const, sessionFile: companionSession },
              }
            : presetVal !== undefined
              ? { _tag: 'Managed' as const, preset: presetVal }
              : { _tag: 'Managed' as const }
          const res = yield* client.rest.assignmentHandover({
            params: { workspaceId: workspace, trackId },
            payload: {
              opId: resolvedOpId,
              expectedGeneration: expectedGen,
              instruction,
              target,
            },
          })
          yield* Console.log(
            `handover track=${res.assignment.trackId} gen=${res.assignment.generation} wake=${res.wake.wakeId} op=${resolvedOpId}`,
          )
        }),
    ),
)

const assignmentCmd = Command.make('assignment').pipe(
  Command.withSubcommands([assignmentDispatchCmd, assignmentHandoverCmd]),
)

const wakeDoneCmd = Command.make(
  'done',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    wakeId: Argument.String('wakeId').pipe(Argument.withSchema(WakeId)),
    track: Flag.String('track').pipe(Flag.withSchema(TrackIdSchema), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, wakeId, track, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'wake.done',
        workspaceId: workspace,
        workspaceRoot,
        board,
        trackId: Option.getOrUndefined(track),
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.wakeDone({
            params: { workspaceId: workspace },
            payload: { opId: resolvedOpId, wakeId },
          })
          yield* Console.log(`wake.done wake=${res.wakeId} cleared=${res.cleared} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const wakeCmd = Command.make('wake').pipe(Command.withSubcommands([wakeDoneCmd]))

const noticeEmitCmd = Command.make(
  'emit',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    noticeId: Flag.String('notice-id').pipe(Flag.withSchema(Id)),
    kind: Flag.String('kind').pipe(Flag.withSchema(Text)),
    summary: Flag.String('summary').pipe(Flag.withSchema(Text)),
    evidence: Flag.String('evidence').pipe(Flag.withSchema(Text)),
    track: Flag.String('track').pipe(Flag.withSchema(TrackIdSchema), Flag.optional),
  },
  ({ workspace, workspaceRoot, noticeId, kind, summary, evidence, track }) =>
    withUdsClient(
      {
        caller: Option.some<Caller>({ _tag: 'NoticeOnly' }),
        workspaceId: workspace,
        workspaceRoot: Option.getOrUndefined(workspaceRoot),
      },
      client =>
        Effect.gen(function* () {
          const trackVal = Option.getOrUndefined(track)
          const res = yield* client.rest.noticeEmit({
            params: { workspaceId: workspace },
            payload: trackVal !== undefined
              ? {
                  noticeId,
                  trackId: trackVal,
                  kind,
                  summary,
                  evidence,
                }
              : { noticeId, kind, summary, evidence },
          })
          yield* Console.log(`notice=${res.notice.noticeId} duplicate=${res.duplicate}`)
        }),
    ),
)

const noticeCmd = Command.make('notice').pipe(Command.withSubcommands([noticeEmitCmd]))

export const anchorCliCommand = Command.make('anchor').pipe(
  Command.withDescription('Anchor v2 CLI client'),
  Command.withSubcommands([
    statusCmd,
    daemonCmd,
    viewCmd,
    trackCmd,
    assignmentCmd,
    wakeCmd,
    noticeCmd,
  ]),
)

export function runAnchorCliWith(args: ReadonlyArray<string>, options: { readonly isTty: boolean }) {
  return Command.runWith(anchorCliCommand, { version: '0.2.0' })(args).pipe(
    Effect.provideService(CliTty, { isTty: options.isTty }),
  )
}
