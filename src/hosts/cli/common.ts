import type { Caller, Generation, MateId, OpId, WorkspaceId as WorkspaceIdType } from '@/wire'
import { pid } from 'node:process'
import { Array, Clock, Context, Effect, FileSystem, Option, Path, Random, Schema, Terminal } from 'effect'
import { Flag, Prompt } from 'effect/cli'
import {
  Fault,
  GenerationFromString,
  makeScopedAnchorUdsClient,
  OpId as OpIdSchema,
  resolveAnchorPaths,
  Text,
  WorkspaceId,
} from '@/wire'

export class CliTty extends Context.Service<CliTty, { readonly isTty: boolean }>()(
  'anchor/hosts/cli/common/CliTty',
) {}

export interface SurfaceSelectChoice<A> {
  readonly title: string
  readonly value: A
  readonly description?: string | undefined
}

export interface CliSurfacePromptShape {
  readonly select: <A>(
    message: string,
    choices: ReadonlyArray<SurfaceSelectChoice<A>>,
  ) => Effect.Effect<Option.Option<A>>
  readonly text?: (
    message: string,
    defaultValue?: string | undefined,
  ) => Effect.Effect<Option.Option<string>>
}

export class CliSurfacePrompt extends Context.Service<CliSurfacePrompt, CliSurfacePromptShape>()(
  'anchor/hosts/cli/common/CliSurfacePrompt',
) {}

export const makeDefaultCliSurfacePrompt = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const term = yield* Terminal.Terminal
  return CliSurfacePrompt.of({
    select: (message, choices) =>
      Prompt.Select({
        message,
        choices: Array.map(choices, c => ({
          title: c.title,
          value: c.value,
          ...(c.description !== undefined
            ? { description: c.description }
            : {}),
        })),
      }).pipe(
        Prompt.run,
        Effect.option,
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(Terminal.Terminal, term),
      ),
    text: (message, defaultValue) =>
      Prompt.String({
        message,
        ...(defaultValue !== undefined
          ? { default: defaultValue }
          : {}),
      }).pipe(
        Prompt.run,
        Effect.option,
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(Terminal.Terminal, term),
      ),
  })
})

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
  'decision.list',
  'decision.export',
  'notice.emit',
])

const resolveCliCaller = Effect.fn('hosts/cli/common/resolveCliCaller')(function* (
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

export const workspaceFlag = Flag.String('workspace').pipe(
  Flag.withAlias('w'),
  Flag.withSchema(WorkspaceId),
  Flag.withDescription('Initialized workspace ID'),
)

export const workspaceRootFlag = Flag.String('workspace-root').pipe(
  Flag.optional,
  Flag.withDescription('Optional workspace root directory containing .anchor/config.json'),
)

export const boardFlag = Flag.Boolean('board').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Act with Board caller identity (interactive TTY only for writes)'),
)

export const genFlag = Flag.String('gen').pipe(
  Flag.withSchema(GenerationFromString),
  Flag.optional,
  Flag.withDescription('Explicit Mate generation (never auto-filled)'),
)

export const leaseGenFlag = Flag.String('lease-gen').pipe(
  Flag.withSchema(GenerationFromString),
  Flag.optional,
  Flag.withDescription('Explicit Firstmate lease generation'),
)

export const opIdFlag = Flag.String('op-id').pipe(
  Flag.withSchema(OpIdSchema),
  Flag.optional,
  Flag.withDescription('Stable idempotency opId'),
)

const makeFallbackOpId = Effect.fn('hosts/cli/common/makeFallbackOpId')(function* (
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

export type ScopedClient = Effect.Success<ReturnType<typeof makeScopedAnchorUdsClient>>

export function withUdsClient<A, E>(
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

export function runWriteCommand<A, E>(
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
