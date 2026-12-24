import type { Caller, Generation, MateId, OpId, WorkspaceId as WorkspaceIdType } from '@/wire'
import { pid } from 'node:process'
import { Clock, Console, Context, Effect, Option, Path, Random, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import {
  ContinuitySummary,
  Fault,
  GenerationFromString,
  Id,
  makeScopedAnchorUdsClient,
  MateId as MateIdSchema,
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
  readonly mateId?: MateId | undefined
  readonly generation?: Generation | undefined
  readonly leaseGen?: Generation | undefined
}

const ANONYMOUS_ALLOWED_VERBS = new Set([
  'status',
  'view',
  'mate.show',
  'notice.emit',
])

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
    if (input.mateId === undefined) {
      return yield* Fault.make({
        code: 'INVALID_STATE',
        message: '--gen requires a mateId (--mate <mateId>).',
      })
    }
    return Option.some<Caller>({
      _tag: 'Mate',
      mateId: input.mateId,
      generation: input.generation,
    })
  }

  if (!ANONYMOUS_ALLOWED_VERBS.has(input.verb)) {
    return yield* Fault.make({
      code: 'FORBIDDEN',
      message: `Write verb "${input.verb}" requires explicit caller identity (--mate <id> --gen <N>, --lease-gen <N>, or interactive --board). CLI never auto-fills --gen.`,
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
    readonly mateId?: MateId | undefined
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
      mateId: input.mateId,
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
            `workspace=${view.workspaceId} rev=${view.revision} mates=${view.mates.length} notices=${view.notices.length}`,
          )
        }),
    ),
)

const mateCreateCmd = Command.make(
  'create',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    mateId: Argument.String('mate').pipe(Argument.withSchema(MateIdSchema)),
    mandate: Flag.String('mandate').pipe(Flag.withSchema(Text)),
    standing: Flag.Boolean('standing').pipe(Flag.withDefault(false)),
    continuity: Flag.String('continuity').pipe(Flag.withSchema(ContinuitySummary), Flag.optional),
    refs: Flag.String('ref').pipe(Flag.withSchema(Text), Flag.between(0, 32)),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, mateId, mandate, standing, continuity, refs, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'mate.create',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const contVal = Option.getOrUndefined(continuity)
          const res = yield* client.rest.mateCreate({
            params: { workspaceId: workspace },
            payload: contVal !== undefined
              ? {
                  opId: resolvedOpId,
                  mateId,
                  mandate,
                  standing,
                  continuity: { summary: contVal, refs },
                }
              : {
                  opId: resolvedOpId,
                  mateId,
                  mandate,
                  standing,
                },
          })
          yield* Console.log(
            `created mate=${res.mate.mateId} standing=${res.mate.standing} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

const mateShowCmd = Command.make(
  'show',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    mateId: Argument.String('mate').pipe(Argument.withSchema(MateIdSchema)),
  },
  ({ workspace, workspaceRoot, mateId }) =>
    withUdsClient(
      {
        caller: Option.none(),
        workspaceId: workspace,
        workspaceRoot: Option.getOrUndefined(workspaceRoot),
      },
      client =>
        Effect.gen(function* () {
          const res = yield* client.rest.mateShow({
            params: { workspaceId: workspace, mateId },
          })
          const trackPart = res.activeTrack !== undefined
            ? ` track=${res.activeTrack.trackId}`
            : ''
          const genPart = res.assignment !== undefined
            ? ` gen=${res.assignment.generation}`
            : ''
          const contPart = res.mate.continuity !== undefined
            ? ` continuity="${res.mate.continuity.summary}" refs=${res.mate.continuity.refs.length}`
            : ''
          yield* Console.log(
            `mate=${res.mate.mateId} standing=${res.mate.standing} status=${res.mate.status}${trackPart}${genPart}${contPart} rev=${res.revision}`,
          )
        }),
    ),
)

const mateUpdateCmd = Command.make(
  'update',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    mateId: Argument.String('mate').pipe(Argument.withSchema(MateIdSchema)),
    mandate: Flag.String('mandate').pipe(Flag.withSchema(Text), Flag.optional),
    standing: Flag.Boolean('standing').pipe(Flag.optional),
    continuity: Flag.String('continuity').pipe(Flag.withSchema(ContinuitySummary), Flag.optional),
    refs: Flag.String('ref').pipe(Flag.withSchema(Text), Flag.between(0, 32)),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, mateId, mandate, standing, continuity, refs, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'mate.update',
        workspaceId: workspace,
        workspaceRoot,
        board,
        mateId,
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const mandateVal = Option.getOrUndefined(mandate)
          const standingVal = Option.getOrUndefined(standing)
          const contVal = Option.getOrUndefined(continuity)
          const res = yield* client.rest.mateUpdate({
            params: { workspaceId: workspace, mateId },
            payload: {
              opId: resolvedOpId,
              ...(mandateVal !== undefined
                ? { mandate: mandateVal }
                : {}),
              ...(standingVal !== undefined
                ? { standing: standingVal }
                : {}),
              ...(contVal !== undefined
                ? {
                    continuity: { summary: contVal, refs },
                  }
                : {}),
            },
          })
          yield* Console.log(
            `updated mate=${res.mate.mateId} standing=${res.mate.standing} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

const mateCmd = Command.make('mate').pipe(
  Command.withSubcommands([mateCreateCmd, mateShowCmd, mateUpdateCmd]),
)

const trackOpenCmd = Command.make(
  'open',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    trackId: Argument.String('track').pipe(Argument.withSchema(TrackIdSchema)),
    title: Flag.String('title').pipe(Flag.withSchema(Text)),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateIdSchema), Flag.optional),
    summary: Flag.String('summary').pipe(Flag.withSchema(Text), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, trackId, title, mate, summary, board, leaseGen, opId }) =>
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
          const mateVal = Option.getOrUndefined(mate)
          const summaryVal = Option.getOrUndefined(summary)
          const res = yield* client.rest.trackOpen({
            params: { workspaceId: workspace },
            payload: {
              opId: resolvedOpId,
              trackId,
              title,
              ...(mateVal !== undefined
                ? { mateId: mateVal }
                : {}),
              ...(summaryVal !== undefined
                ? { summary: summaryVal }
                : {}),
            },
          })
          yield* Console.log(
            `opened track=${res.track.trackId} mate=${res.mate.mateId} rev=${res.revision} op=${resolvedOpId}`,
          )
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
    mate: Flag.String('mate').pipe(Flag.withSchema(MateIdSchema), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, trackId, summary, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'track.summary',
        workspaceId: workspace,
        workspaceRoot,
        board,
        mateId: Option.getOrUndefined(mate),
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
    mateId: Argument.String('mate').pipe(Argument.withSchema(MateIdSchema)),
    instruction: Flag.String('instruction').pipe(Flag.withSchema(Text)),
    preset: Flag.String('preset').pipe(Flag.withSchema(Id), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, mateId, instruction, preset, board, leaseGen, opId }) =>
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
            params: { workspaceId: workspace, mateId },
            payload: presetVal !== undefined
              ? { opId: resolvedOpId, instruction, preset: presetVal }
              : { opId: resolvedOpId, instruction },
          })
          yield* Console.log(
            `dispatched mate=${res.assignment.mateId} gen=${res.assignment.generation} wake=${res.wake.wakeId} op=${resolvedOpId}`,
          )
        }),
    ),
)

const assignmentHandoverCmd = Command.make(
  'handover',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    mateId: Argument.String('mate').pipe(Argument.withSchema(MateIdSchema)),
    expectedGen: Flag.String('expected-gen').pipe(Flag.withSchema(GenerationFromString)),
    instruction: Flag.String('instruction').pipe(Flag.withSchema(Text)),
    companionPi: Flag.String('companion-pi').pipe(Flag.withSchema(Text), Flag.optional),
    preset: Flag.String('preset').pipe(Flag.withSchema(Id), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, mateId, expectedGen, instruction, companionPi, preset, board, leaseGen, opId }) =>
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
            params: { workspaceId: workspace, mateId },
            payload: {
              opId: resolvedOpId,
              expectedGeneration: expectedGen,
              instruction,
              target,
            },
          })
          yield* Console.log(
            `handover mate=${res.assignment.mateId} gen=${res.assignment.generation} wake=${res.wake.wakeId} op=${resolvedOpId}`,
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
    mate: Flag.String('mate').pipe(Flag.withSchema(MateIdSchema), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, wakeId, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'wake.done',
        workspaceId: workspace,
        workspaceRoot,
        board,
        mateId: Option.getOrUndefined(mate),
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
    mateCmd,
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
