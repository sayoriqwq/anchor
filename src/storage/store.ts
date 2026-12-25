import type { WorkspaceId } from '@/wire'
import { SqliteClient, SqliteMigrator } from '@effect/sql-sqlite-node'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeCollaborationAccess } from './collaboration'
import { makeDeliversAccess } from './delivers'
import { makeGovernanceAccess } from './governance'
import { makeStorageBase, mapStorageError } from './internal'
import { anchorMigrationsLoader } from './migrations'
import { makeOperationsAccess } from './operations'
import { makeWakesAccess } from './wakes'

export {
  acquireExclusiveSqliteLock,
  ALL_REACTIVITY_TOPICS,
  GLOBAL_OVERVIEW_REACTIVITY_KEY,
  GLOBAL_WORKSPACES_REACTIVITY_KEY,
  reactivityKey,
} from './internal'

const OPERATIONS_WINDOW_SIZE = 1000

export interface OpenWorkspaceStoreOptions {
  readonly workspaceId: WorkspaceId
  readonly dbPath: string
  readonly operationsWindow?: number | undefined
}

export const openWorkspaceStore = Effect.fn('storage/store/openWorkspaceStore')(function* (
  options: OpenWorkspaceStoreOptions,
) {
  const { workspaceId, dbPath } = options
  const maxOperations = options.operationsWindow ?? OPERATIONS_WINDOW_SIZE
  const sql = yield* SqliteClient.make({ filename: dbPath }).pipe(
    Effect.mapError(mapStorageError('Failed to open workspace SQLite database')),
  )

  yield* sql`PRAGMA foreign_keys = ON`.pipe(
    Effect.mapError(mapStorageError('Failed to enable SQLite foreign_keys')),
  )

  yield* sql`PRAGMA recursive_triggers = ON`.pipe(
    Effect.mapError(mapStorageError('Failed to enable SQLite recursive_triggers')),
  )

  yield* SqliteMigrator.run({ loader: anchorMigrationsLoader }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError(mapStorageError('Failed to run workspace SQLite migrations')),
  )

  const base = makeStorageBase(workspaceId, sql)
  const operations = makeOperationsAccess(base, maxOperations)
  const governance = makeGovernanceAccess(base)
  const collaboration = makeCollaborationAccess(base)
  const delivers = makeDeliversAccess(base)
  const wakes = makeWakesAccess(base, governance.getAssignment, operations.getActiveLease)

  return {
    workspaceId,
    dbPath,
    sql,
    nowMillis: base.nowMillis,
    withWriteTx: base.withWriteTx,
    withReadSnapshot: base.withReadSnapshot,
    afterCommit: base.afterCommit,
    invalidate: base.invalidate,
    ...operations,
    ...governance,
    ...collaboration,
    ...delivers,
    ...wakes,
  } as const
})

export type WorkspaceStore = Effect.Success<ReturnType<typeof openWorkspaceStore>>
