import { Array, Console, Effect, Option, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { DeliverId, Fault, MateId, Nat, Text, TrackId } from '@/wire'
import {
  boardFlag,
  genFlag,
  leaseGenFlag,
  opIdFlag,
  runWriteCommand,
  withUdsClient,
  workspaceFlag,
  workspaceRootFlag,
} from './common'

const NatFromString = Schema.FiniteFromString.pipe(Schema.decodeTo(Nat))

const deliverSubmitCmd = Command.make(
  'submit',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    deliverId: Argument.String('deliverId').pipe(Argument.withSchema(DeliverId)),
    track: Flag.String('track').pipe(Flag.withSchema(TrackId)),
    to: Flag.Literals('to', ['user', 'firstmate']),
    body: Flag.String('body').pipe(Flag.withSchema(Text)),
    evidence: Flag.String('evidence').pipe(Flag.withSchema(Text), Flag.between(0, 32)),
    assumptions: Flag.String('assumption').pipe(Flag.withSchema(Text), Flag.between(0, 32)),
    reworkOf: Flag.String('rework-of').pipe(Flag.withSchema(DeliverId), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId)),
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({
    workspace,
    workspaceRoot,
    deliverId,
    track,
    to,
    body,
    evidence,
    assumptions,
    reworkOf,
    mate,
    gen,
    leaseGen,
    opId,
  }) =>
    runWriteCommand(
      {
        verb: 'deliver.submit',
        workspaceId: workspace,
        workspaceRoot,
        board: false,
        mateId: mate,
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const reworkVal = Option.getOrUndefined(reworkOf)
          const res = yield* client.rest.deliverSubmit({
            params: { workspaceId: workspace },
            payload: {
              opId: resolvedOpId,
              deliverId,
              trackId: track,
              to,
              body,
              evidence,
              assumptions,
              ...(reworkVal !== undefined
                ? { reworkOf: reworkVal }
                : {}),
            },
          })
          yield* Console.log(
            `deliver.submit id=${res.deliver.deliverId} to=${res.deliver.to} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

const deliverEvidenceRequestCmd = Command.make(
  'request',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    deliverId: Argument.String('deliverId').pipe(Argument.withSchema(DeliverId)),
    request: Flag.String('request').pipe(Flag.withSchema(Text)),
    quote: Flag.String('quote').pipe(Flag.withSchema(Text), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, deliverId, request, quote, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'deliver.evidence',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const quoteVal = Option.getOrUndefined(quote)
          const res = yield* client.rest.deliverEvidence({
            params: { workspaceId: workspace, deliverId },
            payload: {
              _tag: 'Request',
              opId: resolvedOpId,
              request,
              ...(quoteVal !== undefined
                ? { quote: quoteVal }
                : {}),
            },
          })
          yield* Console.log(`deliver.evidence request id=${res.deliver.deliverId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const deliverEvidenceProvideCmd = Command.make(
  'provide',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    deliverId: Argument.String('deliverId').pipe(Argument.withSchema(DeliverId)),
    note: Flag.String('note').pipe(Flag.withSchema(Text)),
    evidence: Flag.String('evidence').pipe(Flag.withSchema(Text), Flag.between(0, 32)),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId)),
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, deliverId, note, evidence, mate, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'deliver.evidence',
        workspaceId: workspace,
        workspaceRoot,
        board: false,
        mateId: mate,
        gen,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.deliverEvidence({
            params: { workspaceId: workspace, deliverId },
            payload: {
              _tag: 'Provide',
              opId: resolvedOpId,
              note,
              evidence,
            },
          })
          yield* Console.log(`deliver.evidence provide id=${res.deliver.deliverId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const deliverEvidenceCmd = Command.make('evidence').pipe(
  Command.withSubcommands([deliverEvidenceRequestCmd, deliverEvidenceProvideCmd]),
)

const deliverEscalateCmd = Command.make(
  'escalate',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    deliverId: Argument.String('deliverId').pipe(Argument.withSchema(DeliverId)),
    note: Flag.String('note').pipe(Flag.withSchema(Text), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, deliverId, note, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'deliver.escalate',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const noteVal = Option.getOrUndefined(note)
          const res = yield* client.rest.deliverEscalate({
            params: { workspaceId: workspace, deliverId },
            payload: {
              opId: resolvedOpId,
              ...(noteVal !== undefined
                ? { note: noteVal }
                : {}),
            },
          })
          yield* Console.log(`deliver.escalate id=${res.deliver.deliverId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const deliverAcceptCmd = Command.make(
  'accept',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    deliverId: Argument.String('deliverId').pipe(Argument.withSchema(DeliverId)),
    quote: Flag.String('quote').pipe(Flag.withSchema(Text), Flag.optional),
    note: Flag.String('note').pipe(Flag.withSchema(Text), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, deliverId, quote, note, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'deliver.settle',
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
          const quoteVal = Option.getOrUndefined(quote)
          const noteVal = Option.getOrUndefined(note)
          const res = yield* client.rest.deliverSettle({
            params: { workspaceId: workspace, deliverId },
            payload: {
              opId: resolvedOpId,
              verdict: {
                _tag: 'Accept',
                judgedBy: 'user',
                ...(quoteVal !== undefined
                  ? { quote: quoteVal }
                  : {}),
                ...(noteVal !== undefined
                  ? { note: noteVal }
                  : {}),
              },
            },
          })
          yield* Console.log(`deliver.accept id=${res.deliver.deliverId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const deliverRejectCmd = Command.make(
  'reject',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    deliverId: Argument.String('deliverId').pipe(Argument.withSchema(DeliverId)),
    judgedBy: Flag.Literals('judged-by', ['user', 'firstmate']),
    reason: Flag.String('reason').pipe(Flag.withSchema(Text)),
    quote: Flag.String('quote').pipe(Flag.withSchema(Text), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, deliverId, judgedBy, reason, quote, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'deliver.settle',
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
          const quoteVal = Option.getOrUndefined(quote)
          const res = yield* client.rest.deliverSettle({
            params: { workspaceId: workspace, deliverId },
            payload: {
              opId: resolvedOpId,
              verdict: {
                _tag: 'Reject',
                judgedBy,
                reason,
                ...(quoteVal !== undefined
                  ? { quote: quoteVal }
                  : {}),
              },
            },
          })
          yield* Console.log(`deliver.reject id=${res.deliver.deliverId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const deliverWithdrawCmd = Command.make(
  'withdraw',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    deliverId: Argument.String('deliverId').pipe(Argument.withSchema(DeliverId)),
    reason: Flag.String('reason').pipe(Flag.withSchema(Text)),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, deliverId, reason, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'deliver.cancel',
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
          const res = yield* client.rest.deliverCancel({
            params: { workspaceId: workspace, deliverId },
            payload: { _tag: 'Withdraw', opId: resolvedOpId, reason },
          })
          yield* Console.log(`deliver.withdraw id=${res.deliver.deliverId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const deliverWaiveCmd = Command.make(
  'waive',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    deliverId: Argument.String('deliverId').pipe(Argument.withSchema(DeliverId)),
    disposition: Flag.String('disposition').pipe(Flag.withSchema(Text)),
    quote: Flag.String('quote').pipe(Flag.withSchema(Text), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, deliverId, disposition, quote, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'deliver.cancel',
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
          const quoteVal = Option.getOrUndefined(quote)
          const res = yield* client.rest.deliverCancel({
            params: { workspaceId: workspace, deliverId },
            payload: {
              _tag: 'WaiveRework',
              opId: resolvedOpId,
              judgedBy: 'user',
              disposition,
              ...(quoteVal !== undefined
                ? { quote: quoteVal }
                : {}),
            },
          })
          yield* Console.log(`deliver.waive id=${res.deliver.deliverId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

const deliverReopenCmd = Command.make(
  'reopen',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    deliverId: Argument.String('deliverId').pipe(Argument.withSchema(DeliverId)),
    reason: Flag.String('reason').pipe(Flag.withSchema(Text)),
    quote: Flag.String('quote').pipe(Flag.withSchema(Text), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, deliverId, reason, quote, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'deliver.reopen',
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
          const quoteVal = Option.getOrUndefined(quote)
          const res = yield* client.rest.deliverReopen({
            params: { workspaceId: workspace, deliverId },
            payload: {
              opId: resolvedOpId,
              reason,
              ...(quoteVal !== undefined
                ? { quote: quoteVal }
                : {}),
            },
          })
          yield* Console.log(`deliver.reopen id=${res.deliver.deliverId} rev=${res.revision} op=${resolvedOpId}`)
        }),
    ),
)

export const deliverCmd = Command.make('deliver').pipe(
  Command.withSubcommands([
    deliverSubmitCmd,
    deliverEvidenceCmd,
    deliverEscalateCmd,
    deliverAcceptCmd,
    deliverRejectCmd,
    deliverWithdrawCmd,
    deliverWaiveCmd,
    deliverReopenCmd,
  ]),
)

export const trackRetireCheckCmd = Command.make(
  'retire-check',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    trackId: Argument.String('track').pipe(Argument.withSchema(TrackId)),
  },
  ({ workspace, workspaceRoot, trackId }) =>
    withUdsClient(
      {
        caller: Option.none(),
        workspaceId: workspace,
        workspaceRoot: Option.getOrUndefined(workspaceRoot),
      },
      client =>
        Effect.gen(function* () {
          const res = yield* client.rest.trackRetireCheck({
            params: { workspaceId: workspace, trackId },
          })
          yield* Console.log(
            `retire-check track=${res.trackId} canRetire=${res.canRetire} blockers=${res.blockers.length} rev=${res.revision}${res.blockers.length > 0
              ? ` [${Array.join(res.blockers, '; ')}]`
              : ''}`,
          )
        }),
    ),
)

const runtimeResetCmd = Command.make(
  'reset',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'runtime.reset',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.runtimeReset({
            params: { workspaceId: workspace },
            payload: { opId: resolvedOpId },
          })
          yield* Console.log(
            `runtime.reset clearedLease=${res.clearedLease} clearedQueuedWakes=${res.clearedQueuedWakes} preservedUnknownChecks=${res.preservedUnknownChecks.length} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

export const runtimeCmd = Command.make('runtime').pipe(
  Command.withSubcommands([runtimeResetCmd]),
)

export const trackRetireCmd = Command.make(
  'retire',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    trackId: Argument.String('track').pipe(Argument.withSchema(TrackId)),
    expectedRevision: Flag.String('expected-revision').pipe(Flag.withSchema(NatFromString)),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, trackId, expectedRevision, mate, board, gen, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'track.retire',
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
          const res = yield* client.rest.trackRetire({
            params: { workspaceId: workspace, trackId },
            payload: { opId: resolvedOpId, expectedRevision },
          })
          yield* Console.log(
            `retired track=${res.track.trackId} clearedWakes=${res.clearedWakes} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

export const assignmentAttachCmd = Command.make(
  'attach',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    mateId: Argument.String('mate').pipe(Argument.withSchema(MateId)),
    host: Flag.Literals('host', [
      'Pi',
      'AgyCli',
      'CodexApp',
      'AntigravityApp',
    ]),
    sessionRef: Flag.String('session').pipe(Flag.withSchema(Text)),
    cwd: Flag.String('cwd').pipe(Flag.withSchema(Text), Flag.optional),
    instruction: Flag.String('instruction').pipe(Flag.withSchema(Text), Flag.optional),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, mateId, host, sessionRef, cwd, instruction, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'assignment.attach',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const cwdVal = Option.getOrUndefined(cwd)
          if ((host === 'CodexApp' || host === 'AntigravityApp') && cwdVal === undefined) {
            return yield* Fault.make({
              code: 'INVALID_STATE',
              message: `--cwd is required when attaching ${host}.`,
            })
          }
          const binding = host === 'Pi'
            ? { _tag: 'Pi' as const, sessionFile: sessionRef }
            : host === 'AgyCli'
              ? { _tag: 'AgyCli' as const, herdrTabId: sessionRef }
              : host === 'CodexApp'
                ? { _tag: 'CodexApp' as const, threadId: sessionRef, cwd: cwdVal! }
                : { _tag: 'AntigravityApp' as const, conversationId: sessionRef, workspace: cwdVal! }
          const instVal = Option.getOrUndefined(instruction)
          const res = yield* client.rest.assignmentAttach({
            params: { workspaceId: workspace, mateId },
            payload: {
              opId: resolvedOpId,
              binding,
              ...(instVal !== undefined
                ? { instruction: instVal }
                : {}),
            },
          })
          yield* Console.log(
            `attached mate=${res.assignment.mateId} gen=${res.assignment.generation} hint="${res.callbackHint}" rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

export const assignmentBindSessionCmd = Command.make(
  'bind-session',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    mateId: Argument.String('mate').pipe(Argument.withSchema(MateId)),
    mateFlag: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    conversationId: Flag.String('conversation').pipe(Flag.withSchema(Text)),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, mateId, mateFlag, conversationId, board, gen, leaseGen, opId }) =>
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
          verb: 'assignment.bindSession',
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
            const res = yield* client.rest.assignmentBindSession({
              params: { workspaceId: workspace, mateId },
              payload: { opId: resolvedOpId, conversationId },
            })
            yield* Console.log(
              `bound session mate=${res.assignment.mateId} gen=${res.assignment.generation} rev=${res.revision} op=${resolvedOpId}`,
            )
          }),
      )
    }),
)

export const assignmentUnbindCmd = Command.make(
  'unbind',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    mateId: Argument.String('mate').pipe(Argument.withSchema(MateId)),
    reason: Flag.String('reason').pipe(Flag.withSchema(Text)),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, mateId, reason, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'assignment.unbind',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.assignmentUnbind({
            params: { workspaceId: workspace, mateId },
            payload: { opId: resolvedOpId, reason },
          })
          yield* Console.log(
            `unbound mate=${res.assignment.mateId} released=${res.releasedHandle} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

export const mateEndCmd = Command.make(
  'end',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    mateId: Argument.String('mate').pipe(Argument.withSchema(MateId)),
    reason: Flag.String('reason').pipe(Flag.withSchema(Text)),
    board: boardFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({ workspace, workspaceRoot, mateId, reason, board, leaseGen, opId }) =>
    runWriteCommand(
      {
        verb: 'mate.end',
        workspaceId: workspace,
        workspaceRoot,
        board,
        leaseGen,
        opId,
      },
      (client, resolvedOpId) =>
        Effect.gen(function* () {
          const res = yield* client.rest.mateEnd({
            params: { workspaceId: workspace, mateId },
            payload: { opId: resolvedOpId, reason },
          })
          yield* Console.log(
            `ended mate=${res.mate.mateId} released=${res.releasedHandle} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)
