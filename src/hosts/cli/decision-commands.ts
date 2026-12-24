import { Console, Effect, Option, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { DecisionId, MateId, Text, TrackId } from '@/wire'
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

const UnknownJson = Schema.fromJsonString(Schema.Unknown)
const encodeUnknownJson = Schema.encodeEffect(UnknownJson)

const decisionRecordCmd = Command.make(
  'record',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    decisionId: Argument.String('decisionId').pipe(Argument.withSchema(DecisionId)),
    quote: Flag.String('quote').pipe(Flag.withSchema(Text)),
    note: Flag.String('note').pipe(Flag.withSchema(Text), Flag.optional),
    heavy: Flag.Boolean('heavy').pipe(Flag.withDefault(false)),
    track: Flag.String('track').pipe(Flag.withSchema(TrackId), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    supersedes: Flag.String('supersedes').pipe(Flag.withSchema(DecisionId), Flag.optional),
    board: boardFlag,
    gen: genFlag,
    leaseGen: leaseGenFlag,
    opId: opIdFlag,
  },
  ({
    workspace,
    workspaceRoot,
    decisionId,
    quote,
    note,
    heavy,
    track,
    mate,
    supersedes,
    board,
    gen,
    leaseGen,
    opId,
  }) =>
    runWriteCommand(
      {
        verb: 'decision.record',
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
          const trackVal = Option.getOrUndefined(track)
          const mateVal = Option.getOrUndefined(mate)
          const noteVal = Option.getOrUndefined(note)
          const supVal = Option.getOrUndefined(supersedes)
          const res = yield* client.rest.decisionRecord({
            params: { workspaceId: workspace },
            payload: {
              opId: resolvedOpId,
              items: [
                {
                  decisionId,
                  quote,
                  heavy,
                  ...(trackVal !== undefined
                    ? { trackId: trackVal }
                    : {}),
                  ...(mateVal !== undefined
                    ? { mateId: mateVal }
                    : {}),
                  ...(noteVal !== undefined
                    ? { note: noteVal }
                    : {}),
                  ...(supVal !== undefined
                    ? { supersedes: supVal }
                    : {}),
                },
              ],
            },
          })
          yield* Console.log(
            `decision.record count=${res.decisions.length} rev=${res.revision} op=${resolvedOpId}`,
          )
        }),
    ),
)

const decisionListCmd = Command.make(
  'list',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    track: Flag.String('track').pipe(Flag.withSchema(TrackId), Flag.optional),
    mate: Flag.String('mate').pipe(Flag.withSchema(MateId), Flag.optional),
    all: Flag.Boolean('all').pipe(Flag.withDefault(false)),
    heavyOnly: Flag.Boolean('heavy').pipe(Flag.withDefault(false)),
  },
  ({ workspace, workspaceRoot, track, mate, all, heavyOnly }) =>
    withUdsClient(
      {
        caller: Option.none(),
        workspaceId: workspace,
        workspaceRoot: Option.getOrUndefined(workspaceRoot),
      },
      client =>
        Effect.gen(function* () {
          const res = yield* client.rest.decisionList({
            params: { workspaceId: workspace },
            query: {
              trackId: Option.getOrUndefined(track),
              mateId: Option.getOrUndefined(mate),
              includeSuperseded: all ? 'true' : 'false',
              heavyOnly: heavyOnly ? 'true' : 'false',
            },
          })
          yield* Console.log(
            `decisions count=${res.decisions.length} rev=${res.revision}`,
          )
          for (const d of res.decisions) {
            const tag = d.heavy ? 'heavy' : 'light'
            yield* Console.log(`- ${d.decisionId} [${tag}]: "${d.quote}"`)
          }
        }),
    ),
)

const decisionExportCmd = Command.make(
  'export',
  {
    workspace: workspaceFlag,
    workspaceRoot: workspaceRootFlag,
    track: Flag.String('track').pipe(Flag.withSchema(TrackId), Flag.optional),
  },
  ({ workspace, workspaceRoot, track }) =>
    withUdsClient(
      {
        caller: Option.none(),
        workspaceId: workspace,
        workspaceRoot: Option.getOrUndefined(workspaceRoot),
      },
      client =>
        Effect.gen(function* () {
          const res = yield* client.rest.decisionExport({
            params: { workspaceId: workspace },
            query: {
              trackId: Option.getOrUndefined(track),
            },
          })
          const json = yield* encodeUnknownJson(res)
          yield* Console.log(json)
        }),
    ),
)

export const decisionCmd = Command.make('decision').pipe(
  Command.withSubcommands([decisionRecordCmd, decisionListCmd, decisionExportCmd]),
)
