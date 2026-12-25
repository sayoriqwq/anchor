import type { SqliteClient as SqliteClientType } from '@effect/sql-sqlite-node'
import type { SqlClient } from 'effect/sql'
import type { Nat, WorkspaceId } from '@/wire'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { Array, Clock, Effect, Option, Schema } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlError } from 'effect/sql'
import { Fault, Nat as NatSchema, STRICT_PARSE_OPTIONS } from '@/wire'

export type ReactivityTopic
  = | 'mates'
    | 'tracks'
    | 'assignments'
    | 'decisions'
    | 'leases'
    | 'asks'
    | 'followups'
    | 'coords'
    | 'delivers'
    | 'wakes'
    | 'notices'
    | 'presence'
    | 'audit'

export const ALL_REACTIVITY_TOPICS: ReadonlyArray<ReactivityTopic> = [
  'mates',
  'tracks',
  'assignments',
  'decisions',
  'leases',
  'asks',
  'followups',
  'coords',
  'delivers',
  'wakes',
  'notices',
  'presence',
  'audit',
]

export const GLOBAL_OVERVIEW_REACTIVITY_KEY = 'global:overview' as const
export const GLOBAL_WORKSPACES_REACTIVITY_KEY = 'global:workspaces' as const

export function reactivityKey(workspaceId: WorkspaceId, topic: ReactivityTopic): string {
  return `ws:${workspaceId}:${topic}`
}

export function mapStorageError(context: string) {
  return (err: unknown): Fault => {
    if (SqlError.isSqlError(err)) {
      const reasonTag = err.reason._tag
      if (reasonTag === 'ConstraintError' || reasonTag === 'UniqueViolation') {
        return Fault.make({
          code: 'CONFLICT',
          message: `${context}: ${err.message}`,
        })
      }
      if (reasonTag === 'LockTimeoutError' || reasonTag === 'DeadlockError' || reasonTag === 'SerializationError') {
        return Fault.make({
          code: 'UNAVAILABLE',
          message: `${context}: ${err.message}`,
        })
      }
      return Fault.make({
        code: 'INTERNAL',
        message: `${context}: ${err.message}`,
      })
    }
    const msg = typeof err === 'object' && err !== null && 'message' in err && typeof err.message === 'string'
      ? err.message
      : String(err)
    return Fault.make({
      code: 'INTERNAL',
      message: `${context}: ${msg}`,
    })
  }
}

export function decodeRowsStrict<S extends Schema.Constraint>(
  schema: S,
  context: string,
) {
  const decode = Schema.decodeUnknownEffect(schema, STRICT_PARSE_OPTIONS)
  return (rows: ReadonlyArray<unknown>): Effect.Effect<Array<S['Type']>, Fault, S['DecodingServices']> =>
    Effect.forEach(rows, row => decode(row).pipe(Effect.mapError(mapStorageError(context))))
}

export function decodeOneOptionStrict<S extends Schema.Constraint>(
  schema: S,
  context: string,
) {
  const decode = Schema.decodeUnknownEffect(schema, STRICT_PARSE_OPTIONS)
  return (rows: ReadonlyArray<unknown>): Effect.Effect<Option.Option<S['Type']>, Fault, S['DecodingServices']> => {
    const first = rows[0]
    if (first === undefined)
      return Effect.succeedNone
    return decode(first).pipe(
      Effect.mapBoth({
        onSuccess: Option.some,
        onFailure: mapStorageError(context),
      }),
    )
  }
}

export function decodeOneStrict<S extends Schema.Constraint>(
  schema: S,
  context: string,
) {
  const decode = Schema.decodeUnknownEffect(schema, STRICT_PARSE_OPTIONS)
  return (rows: ReadonlyArray<unknown>): Effect.Effect<S['Type'], Fault, S['DecodingServices']> => {
    const first = rows[0]
    if (first === undefined)
      return Effect.fail(Fault.make({ code: 'INTERNAL', message: `${context}: expected at least 1 row` }))
    return decode(first).pipe(Effect.mapError(mapStorageError(context)))
  }
}

export interface StorageBase {
  readonly workspaceId: WorkspaceId
  readonly sql: SqliteClientType.SqliteClient & SqlClient.SqlClient
  readonly nowMillis: Effect.Effect<Nat, Fault>
  readonly withWriteTx: <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Fault, R>
  readonly withReadSnapshot: <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Fault, R>
  readonly afterCommit: <R>(effect: Effect.Effect<void, never, R>) => Effect.Effect<void, never, R>
  readonly invalidate: (
    topics: ReadonlyArray<ReactivityTopic>,
  ) => Effect.Effect<void, never, Reactivity.Reactivity>
}

export function makeStorageBase(
  workspaceId: WorkspaceId,
  sql: SqliteClientType.SqliteClient & SqlClient.SqlClient,
): StorageBase {
  const nowMillis: Effect.Effect<Nat, Fault> = Effect.gen(function* () {
    const ms = yield* Clock.currentTimeMillis
    return yield* Schema.decodeEffect(NatSchema)(Math.max(0, Math.floor(ms))).pipe(
      Effect.mapError(mapStorageError('Invalid clock timestamp')),
    )
  })

  const withWriteTx = <A, E, R>(
    body: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | Fault, R> =>
    sql.withTransaction(body).pipe(
      Effect.mapError((err): E | Fault =>
        SqlError.isSqlError(err)
          ? mapStorageError('SQLite write transaction failed')(err)
          : err,
      ),
    )

  const withReadSnapshot = <A, E, R>(
    body: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | Fault, R> =>
    sql.withTransaction(body).pipe(
      Effect.mapError((err): E | Fault =>
        SqlError.isSqlError(err)
          ? mapStorageError('SQLite snapshot read failed')(err)
          : err,
      ),
    )

  const afterCommit = <R>(effect: Effect.Effect<void, never, R>): Effect.Effect<void, never, R> =>
    sql.afterCommit(effect)

  const invalidate = (
    topics: ReadonlyArray<ReactivityTopic>,
  ): Effect.Effect<void, never, Reactivity.Reactivity> =>
    Reactivity.invalidate([
      ...Array.map(topics, topic => reactivityKey(workspaceId, topic)),
      GLOBAL_OVERVIEW_REACTIVITY_KEY,
    ])

  return {
    workspaceId,
    sql,
    nowMillis,
    withWriteTx,
    withReadSnapshot,
    afterCommit,
    invalidate,
  }
}

export const acquireExclusiveSqliteLock = Effect.fn('storage/internal/acquireExclusiveSqliteLock')(function* (
  lockPath: string,
) {
  const lockSql = yield* SqliteClient.make({
    filename: lockPath,
    disableWAL: true,
    busyTimeout: '250 millis',
  }).pipe(
    Effect.mapError(err =>
      err.reason._tag === 'LockTimeoutError'
        ? Fault.make({ code: 'CONFLICT', message: `Daemon lock ${lockPath} is held by another process.` })
        : mapStorageError('Failed to open daemon exclusive lock')(err),
    ),
  )

  yield* lockSql`BEGIN EXCLUSIVE`.pipe(
    Effect.mapError(err =>
      err.reason._tag === 'LockTimeoutError'
        ? Fault.make({ code: 'CONFLICT', message: `Anchor daemon is already running (lock ${lockPath} busy).` })
        : mapStorageError('Failed to acquire exclusive daemon lock')(err),
    ),
  )

  yield* Effect.addFinalizer(() =>
    lockSql`ROLLBACK`.pipe(Effect.orElseSucceed(() => undefined)),
  )
})
