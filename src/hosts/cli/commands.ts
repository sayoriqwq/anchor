import type { TerminalSurfaceShape } from '../surface/terminal'
import type { CliSurfacePromptShape } from './surface-commands'
import type { AssignmentHandoverPayload, Caller } from '@/wire'
import { Array, Console, Effect, Option } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { ChildProcessSpawner } from 'effect/process'
import {
  ContinuitySummary,
  Fault,
  GenerationFromString,
  Id,
  MateId as MateIdSchema,
  Text,
  TrackId as TrackIdSchema,
  WakeId,
} from '@/wire'
import { makeNullTerminalSurface, TerminalSurface } from '../surface/terminal'
import { askCmd, coordCmd, followupCmd, leaseCmd, noticeAckCmd, wakeSendCmd } from './collab-commands'
import {
  boardFlag,
  CliTty,
  genFlag,
  leaseGenFlag,
  opIdFlag,
  runWriteCommand,
  withUdsClient,
  workspaceFlag,
  workspaceRootFlag,
} from './common'
import { daemonCmd, initCmd, statusCmd } from './daemon-commands'
import { decisionCmd } from './decision-commands'
import {
  assignmentAttachCmd,
  assignmentBindSessionCmd,
  assignmentUnbindCmd,
  deliverCmd,
  mateEndCmd,
  runtimeCmd,
  trackRetireCheckCmd,
  trackRetireCmd,
} from './deliver-commands'
import {
  CliSurfacePrompt,
  configCmd,
  crewCmd,
  homeCmd,
  makeDefaultCliSurfacePrompt,
  openCmd,
  runOpenWorkspace,
} from './surface-commands'

export { CliSurfacePrompt, CliTty, makeDefaultCliSurfacePrompt }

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
            `workspace=${view.workspaceId} rev=${view.revision} mates=${view.mates.length} inbox=${view.inbox.length} waiting=${view.waiting.length} notices=${view.notices.length}`,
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
    mateFlag: Flag.String('mate').pipe(Flag.withSchema(MateIdSchema), Flag.optional),
    mandate: Flag.String('mandate').pipe(Flag.withSchema(Text), Flag.optional),
    standing: Flag.Boolean('standing').pipe(Flag.optional),
    continuity: Flag.String('continuity').pipe(Flag.withSchema(ContinuitySummary), Flag.optional),
    refs: Flag.String('ref').pipe(Flag.withSchema(Text), Flag.between(0, 32)),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, mateId, mateFlag, mandate, standing, continuity, refs, board, gen, leaseGen, opId }) =>
    Effect.gen(function* () {
      const explicitMate = Option.getOrUndefined(mateFlag)
      if (explicitMate !== undefined && explicitMate !== mateId) {
        return yield* Fault.make({
          code: 'INVALID_STATE',
          message: `--mate ${explicitMate} does not match positional mate ${mateId}.`,
        })
      }
      return yield* runWriteCommand(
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
      )
    }),
)

const mateCmd = Command.make('mate').pipe(
  Command.withSubcommands([
    mateCreateCmd,
    mateShowCmd,
    mateUpdateCmd,
    mateEndCmd,
  ]),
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

const trackCmd = Command.make('track').pipe(
  Command.withSubcommands([
    trackOpenCmd,
    trackSummaryCmd,
    trackRetireCheckCmd,
    trackRetireCmd,
  ]),
)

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
    companionCodex: Flag.String('companion-codex').pipe(Flag.withSchema(Text), Flag.optional),
    companionAntigravity: Flag.String('companion-antigravity').pipe(Flag.withSchema(Text), Flag.optional),
    companionAgy: Flag.String('companion-agy').pipe(Flag.withSchema(Text), Flag.optional),
    cwd: Flag.String('cwd').pipe(Flag.withSchema(Text), Flag.optional),
    preset: Flag.String('preset').pipe(Flag.withSchema(Id), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({
    workspace,
    workspaceRoot,
    mateId,
    expectedGen,
    instruction,
    companionPi,
    companionCodex,
    companionAntigravity,
    companionAgy,
    cwd,
    preset,
    board,
    leaseGen,
    opId,
  }) =>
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
          const piVal = Option.getOrUndefined(companionPi)
          const codexVal = Option.getOrUndefined(companionCodex)
          const agyAppVal = Option.getOrUndefined(companionAntigravity)
          const agyCliVal = Option.getOrUndefined(companionAgy)
          const cwdVal = Option.getOrUndefined(cwd)
          const presetVal = Option.getOrUndefined(preset)
          const companionCount = Array.filter([piVal, codexVal, agyAppVal, agyCliVal], v => v !== undefined).length
          if (companionCount > 1 || (companionCount > 0 && presetVal !== undefined)) {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: 'Specify at most one handover target (--preset, --companion-pi, --companion-codex, --companion-antigravity, or --companion-agy).',
            })
          }
          let target: AssignmentHandoverPayload['target']
          if (piVal !== undefined) {
            target = {
              _tag: 'Companion',
              binding: { _tag: 'Pi', sessionFile: piVal },
            }
          }
          else if (codexVal !== undefined) {
            if (cwdVal === undefined) {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: '--cwd is required with --companion-codex.',
              })
            }
            target = {
              _tag: 'Companion',
              binding: { _tag: 'CodexApp', threadId: codexVal, cwd: cwdVal },
            }
          }
          else if (agyAppVal !== undefined) {
            if (cwdVal === undefined) {
              return yield* Fault.make({
                code: 'INVALID_STATE',
                message: '--cwd is required with --companion-antigravity.',
              })
            }
            target = {
              _tag: 'Companion',
              binding: { _tag: 'AntigravityApp', conversationId: agyAppVal, workspace: cwdVal },
            }
          }
          else if (agyCliVal !== undefined) {
            target = {
              _tag: 'Companion',
              binding: { _tag: 'AgyCli', herdrTabId: agyCliVal },
            }
          }
          else {
            target = presetVal !== undefined
              ? { _tag: 'Managed', preset: presetVal }
              : { _tag: 'Managed' }
          }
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
  Command.withSubcommands([
    assignmentDispatchCmd,
    assignmentAttachCmd,
    assignmentBindSessionCmd,
    assignmentHandoverCmd,
    assignmentUnbindCmd,
  ]),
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

const wakeCmd = Command.make('wake').pipe(Command.withSubcommands([wakeDoneCmd, wakeSendCmd]))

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

const noticeCmd = Command.make('notice').pipe(Command.withSubcommands([noticeEmitCmd, noticeAckCmd]))

export const anchorCliCommand = Command.make('anchor', {}, () =>
  Effect.gen(function* () {
    const tty = yield* CliTty
    if (!tty.isTty) {
      yield* Console.log('Anchor v2 CLI — run "anchor" in an interactive terminal to open your workspace, or "anchor --help" for subcommands.')
      return
    }
    yield* runOpenWorkspace({
      workspaceArg: Option.none(),
      presetArg: Option.none(),
      dryRun: false,
      noAttach: false,
    })
  })).pipe(
  Command.withDescription('Anchor v2 CLI — interactive human surface & explicit agent primitives'),
  Command.withSubcommands([
    openCmd,
    crewCmd,
    homeCmd,
    configCmd,
    statusCmd,
    daemonCmd,
    initCmd,
    viewCmd,
    leaseCmd,
    mateCmd,
    trackCmd,
    assignmentCmd,
    askCmd,
    followupCmd,
    coordCmd,
    decisionCmd,
    deliverCmd,
    wakeCmd,
    noticeCmd,
    runtimeCmd,
  ]),
)

export const runAnchorCliWith = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  options: {
    readonly isTty: boolean
    readonly surface?: TerminalSurfaceShape | undefined
    readonly prompt?: CliSurfacePromptShape | undefined
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const surface = options.surface ?? makeNullTerminalSurface(spawner)
  const prompt = options.prompt !== undefined
    ? options.prompt
    : yield* makeDefaultCliSurfacePrompt
  return yield* Command.runWith(anchorCliCommand, { version: '0.2.0' })(args).pipe(
    Effect.provideService(CliTty, { isTty: options.isTty }),
    Effect.provideService(TerminalSurface, surface),
    Effect.provideService(CliSurfacePrompt, prompt),
  )
})
