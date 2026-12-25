import type { Scope } from 'effect'
import type { PresenceMap } from './presence'
import type { WorkspaceStore } from '@/storage/store'
import type { StationLockMap } from '@/wake/dispatcher'
import type { DeliveryPort } from '@/wake/ports'
import type { NudgePreference } from '@/wire'
import { pid } from 'node:process'
import { Array, Context, Effect, FileSystem, Layer, Option, Order, Path, RcMap, Record, Ref, Schema, Semaphore } from 'effect'
import { Reactivity } from 'effect/reactivity'
import {
  GLOBAL_OVERVIEW_REACTIVITY_KEY,
  GLOBAL_WORKSPACES_REACTIVITY_KEY,
  openWorkspaceStore,
} from '@/storage/store'
import { makeStationLockMap } from '@/wake/dispatcher'
import {
  Fault,

  STRICT_PARSE_OPTIONS,
  Text,
  WorkspaceConfig,
  WorkspaceId,
} from '@/wire'
import { forkOutboundWakeWorker } from './outbound'
import { makePresenceMap } from './presence'

const ANCHOR_DIR = '.anchor'
const ANCHOR_CONFIG_FILE = 'config.json'
const ANCHOR_DB_FILE = 'anchor.sqlite'

const WorkspaceConfigJson = Schema.fromJsonString(WorkspaceConfig)
const WorkspaceIndexSchema = Schema.Record(WorkspaceId, Text)
const WorkspaceIndexJson = Schema.fromJsonString(WorkspaceIndexSchema)

const decodeWorkspaceConfig = Schema.decodeUnknownEffect(WorkspaceConfigJson, STRICT_PARSE_OPTIONS)
const decodeWorkspaceIndex = Schema.decodeUnknownEffect(WorkspaceIndexJson, STRICT_PARSE_OPTIONS)
const encodeWorkspaceIndex = Schema.encodeEffect(WorkspaceIndexJson)
const decodeText = Schema.decodeEffect(Text)

export interface WorkspaceRuntime {
  readonly workspaceId: WorkspaceId
  readonly rootPath: string
  readonly nudgePreference: NudgePreference
  readonly store: WorkspaceStore
  readonly stationLocks: StationLockMap
  readonly presence: PresenceMap
}

export interface RegisteredWorkspaceEntry {
  readonly workspaceId: WorkspaceId
  readonly rootPath: Text
}

interface WorkspaceRegistryService {
  readonly openWorkspace: (
    rootPath: string,
  ) => Effect.Effect<RegisteredWorkspaceEntry, Fault>
  readonly borrowWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<WorkspaceRuntime, Fault, Scope.Scope>
  readonly listWorkspaces: Effect.Effect<ReadonlyArray<RegisteredWorkspaceEntry>>
  readonly isWorkspaceLoaded: (workspaceId: WorkspaceId) => Effect.Effect<boolean>
}

export class WorkspaceRegistry extends Context.Service<WorkspaceRegistry, WorkspaceRegistryService>()(
  'anchor/daemon/workspaces/WorkspaceRegistry',
) {}

const makeWorkspaceRegistry = Effect.fn('daemon/workspaces/makeWorkspaceRegistry')(function* (options: {
  readonly workspacesFile: string
  readonly deliveryPort?: DeliveryPort | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const reactivity = yield* Reactivity.Reactivity
  const persistLock = yield* Semaphore.make(1)
  const recoveredInstances = new Set<string>()
  const activeRoots = new Map<string, number>()
  let tempCounter = 0

  const readWorkspaceConfig = Effect.fn('daemon/workspaces/readWorkspaceConfig')(function* (rootPath: string) {
    const resolvedInput = path.resolve(rootPath)
    const normalizedRoot = yield* fs.realPath(resolvedInput).pipe(
      Effect.mapError(
        err =>
          Fault.make({
            code: 'WORKSPACE_UNINITIALIZED',
            message: `Workspace path does not exist (${rootPath}): ${err.message}`,
          }),
      ),
    )
    const configPath = path.join(normalizedRoot, ANCHOR_DIR, ANCHOR_CONFIG_FILE)
    const exists = yield* fs.exists(configPath).pipe(
      Effect.mapError(
        err =>
          Fault.make({
            code: 'WORKSPACE_UNINITIALIZED',
            message: `Unable to inspect ${configPath}: ${err.message}`,
          }),
      ),
    )
    if (!exists) {
      return yield* Fault.make({
        code: 'WORKSPACE_UNINITIALIZED',
        message: `Directory ${normalizedRoot} is not initialized (missing ${ANCHOR_DIR}/${ANCHOR_CONFIG_FILE}).`,
      })
    }
    const raw = yield* fs.readFileString(configPath).pipe(
      Effect.mapError(
        err =>
          Fault.make({
            code: 'WORKSPACE_UNINITIALIZED',
            message: `Failed to read ${configPath}: ${err.message}`,
          }),
      ),
    )
    const config = yield* decodeWorkspaceConfig(raw).pipe(
      Effect.mapError(
        err =>
          Fault.make({
            code: 'WORKSPACE_UNINITIALIZED',
            message: `Invalid ${configPath}: ${err.message}`,
          }),
      ),
    )
    return {
      workspaceId: config.workspaceId,
      nudgePreference: config.nudgePreference ?? ('on' as const),
      normalizedRoot,
    } as const
  })

  const loadPersistedIndex = Effect.gen(function* () {
    const exists = yield* fs.exists(options.workspacesFile).pipe(
      Effect.mapError(
        err =>
          Fault.make({
            code: 'INTERNAL',
            message: `Unable to inspect workspace index ${options.workspacesFile}: ${err.message}`,
          }),
      ),
    )
    if (!exists)
      return {} as Record<WorkspaceId, Text>
    const raw = yield* fs.readFileString(options.workspacesFile).pipe(
      Effect.mapError(
        err =>
          Fault.make({
            code: 'INTERNAL',
            message: `Failed to read workspace index ${options.workspacesFile}: ${err.message}`,
          }),
      ),
    )
    const decoded = yield* decodeWorkspaceIndex(raw).pipe(
      Effect.mapError(
        err =>
          Fault.make({
            code: 'INTERNAL',
            message: `Corrupt workspace index ${options.workspacesFile}; refusing to overwrite: ${err.message}`,
          }),
      ),
    )
    return { ...decoded }
  })

  const initialIndex = yield* loadPersistedIndex
  const indexRef = yield* Ref.make<Record<WorkspaceId, Text>>(initialIndex)

  const persistIndexUnlocked = Effect.fn('daemon/workspaces/persistIndexUnlocked')(function* (
    index: Readonly<Record<WorkspaceId, Text>>,
  ) {
    const dir = path.dirname(options.workspacesFile)
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to create runtime dir: ${err.message}` })),
    )
    const content = yield* encodeWorkspaceIndex(index).pipe(
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to encode workspace index: ${err.message}` })),
    )
    tempCounter += 1
    const tmpPath = `${options.workspacesFile}.tmp.${pid}.${tempCounter}`
    yield* fs.writeFileString(tmpPath, content, { mode: 0o600 }).pipe(
      Effect.andThen(fs.rename(tmpPath, options.workspacesFile)),
      Effect.onError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined))),
      Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: `Failed to atomically persist workspace index: ${err.message}` })),
    )
  })

  const pool = yield* RcMap.make({
    lookup: (normalizedRoot: string) =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            activeRoots.set(normalizedRoot, (activeRoots.get(normalizedRoot) ?? 0) + 1)
          }),
          () =>
            Effect.sync(() => {
              const next = (activeRoots.get(normalizedRoot) ?? 1) - 1
              if (next <= 0)
                activeRoots.delete(normalizedRoot)
              else
                activeRoots.set(normalizedRoot, next)
            }),
        )

        const { workspaceId, nudgePreference } = yield* readWorkspaceConfig(normalizedRoot)
        const dbPath = path.join(normalizedRoot, ANCHOR_DIR, ANCHOR_DB_FILE)
        const store = yield* openWorkspaceStore({ workspaceId, dbPath }).pipe(
          Effect.provideService(Reactivity.Reactivity, reactivity),
        )
        const statOpt = yield* fs.stat(dbPath).pipe(Effect.option)
        const instanceKey = Option.isSome(statOpt) && Option.isSome(statOpt.value.ino)
          ? `${normalizedRoot}:${statOpt.value.dev}:${statOpt.value.ino.value}`
          : normalizedRoot
        if (!recoveredInstances.has(instanceKey)) {
          const recoverReason = yield* decodeText('daemon_restarted_while_sending').pipe(
            Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
          )
          yield* store.recoverSendingWakes(recoverReason).pipe(
            Effect.provideService(Reactivity.Reactivity, reactivity),
          )
          recoveredInstances.add(instanceKey)
        }
        const stationLocks = yield* makeStationLockMap()
        const presence = makePresenceMap()
        if (options.deliveryPort !== undefined) {
          yield* forkOutboundWakeWorker({
            store,
            stationLocks,
            deliveryPort: options.deliveryPort,
            reactivity,
          })
        }
        return {
          workspaceId,
          rootPath: normalizedRoot,
          nudgePreference,
          store,
          stationLocks,
          presence,
        } satisfies WorkspaceRuntime
      }),
    idleTimeToLive: '5 minutes',
  })

  const openWorkspace = Effect.fn('daemon/workspaces/openWorkspace')(function* (rootPath: string) {
    const checked = yield* readWorkspaceConfig(rootPath)
    const encodedRoot = yield* decodeText(checked.normalizedRoot).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
    )
    yield* persistLock.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(indexRef)
        const existing = Record.get(current, checked.workspaceId)
        if (Option.isSome(existing)) {
          if (existing.value === encodedRoot)
            return
          if ((activeRoots.get(existing.value) ?? 0) > 0) {
            return yield* Fault.make({
              code: 'CONFLICT',
              message: `Workspace ${checked.workspaceId} has an active runtime at ${existing.value} and cannot be remapped to ${checked.normalizedRoot}.`,
            })
          }
          const oldConfigPath = path.join(existing.value, ANCHOR_DIR, ANCHOR_CONFIG_FILE)
          const oldStillExists = yield* fs.exists(oldConfigPath).pipe(Effect.orElseSucceed(() => true))
          if (oldStillExists) {
            return yield* Fault.make({
              code: 'CONFLICT',
              message: `Workspace ${checked.workspaceId} is already registered at ${existing.value} and cannot be remapped to ${checked.normalizedRoot}.`,
            })
          }
        }
        const updated = Record.set(current, checked.workspaceId, encodedRoot)
        yield* Effect.uninterruptible(
          persistIndexUnlocked(updated).pipe(
            Effect.andThen(Ref.set(indexRef, updated)),
          ),
        )
        yield* reactivity.invalidate([
          GLOBAL_WORKSPACES_REACTIVITY_KEY,
          GLOBAL_OVERVIEW_REACTIVITY_KEY,
        ])
      }),
    )
    return {
      workspaceId: checked.workspaceId,
      rootPath: encodedRoot,
    } as const
  })

  const byWorkspaceIdOrder = Order.mapInput(Order.String, (entry: RegisteredWorkspaceEntry) => entry.workspaceId)

  const listWorkspaces: Effect.Effect<ReadonlyArray<RegisteredWorkspaceEntry>> = Ref.get(indexRef).pipe(
    Effect.map(index =>
      Array.sort(
        Array.map(
          Record.toEntries(index),
          ([workspaceId, rootPath]): RegisteredWorkspaceEntry => ({
            workspaceId: workspaceId as WorkspaceId,
            rootPath,
          }),
        ),
        byWorkspaceIdOrder,
      ),
    ),
  )

  const borrowWorkspace = Effect.fn('daemon/workspaces/borrowWorkspace')(function* (
    workspaceId: WorkspaceId,
  ) {
    const index = yield* Ref.get(indexRef)
    const known = Record.get(index, workspaceId)
    if (Option.isNone(known)) {
      return yield* Fault.make({
        code: 'WORKSPACE_UNINITIALIZED',
        message: `Workspace ${workspaceId} is not registered. Call POST /v1/workspaces/open with the workspace root first.`,
      })
    }
    const normalizedRoot = known.value
    const runtime = yield* RcMap.get(pool, normalizedRoot)
    if (runtime.workspaceId !== workspaceId) {
      return yield* Fault.make({
        code: 'WORKSPACE_UNINITIALIZED',
        message: `Workspace ID mismatch for ${normalizedRoot}: expected ${workspaceId}, got ${runtime.workspaceId}.`,
      })
    }
    return runtime
  })

  const isWorkspaceLoaded = (workspaceId: WorkspaceId): Effect.Effect<boolean> =>
    Ref.get(indexRef).pipe(
      Effect.map((index) => {
        const known = Record.get(index, workspaceId)
        if (Option.isNone(known))
          return false
        return (activeRoots.get(known.value) ?? 0) > 0
      }),
    )

  return WorkspaceRegistry.of({
    openWorkspace,
    borrowWorkspace,
    listWorkspaces,
    isWorkspaceLoaded,
  })
})

export function layerWorkspaceRegistry(options: {
  readonly workspacesFile: string
  readonly deliveryPort?: DeliveryPort | undefined
}) {
  return Layer.effect(WorkspaceRegistry, makeWorkspaceRegistry(options))
}
