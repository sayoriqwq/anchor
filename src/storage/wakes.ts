import type { StorageBase } from './internal'
import type { StationKey } from '@/core/keys'
import type { WakeWithHandoverNotes } from '@/core/transitions'
import type {
  Assignment,
  CoordId,
  DeliverId,
  Generation,
  MateId,
  Text,
  TrackId,
  WakeId,
  WakeJob,
  WakeStatus,
} from '@/wire'
import { Array, Effect, Option, Schema } from 'effect'
import { extractPiSessionFile } from '@/core/auth'
import { stationKey } from '@/core/keys'
import {
  Fault,
  Generation as GenerationSchema,
  MateId as MateIdSchema,
  Nat,
  Text as TextSchema,
  TrackId as TrackIdSchema,
  WakeAuthority,
  WakeCause,
  WakeId as WakeIdSchema,
  WakeStatus as WakeStatusSchema,
  WakeTarget,
} from '@/wire'
import { decodeOneOptionStrict, decodeRowsStrict, mapStorageError } from './internal'

const WakeTargetJson = Schema.fromJsonString(WakeTarget)
const WakeCauseJson = Schema.fromJsonString(WakeCause)
const WakeStatusJson = Schema.fromJsonString(WakeStatusSchema)
const HandoverNotesJson = Schema.Array(TextSchema).pipe(Schema.fromJsonString)

const WakeRow = Schema.Struct({
  wake_id: WakeIdSchema,
  station_key: Schema.String,
  mate_id: Schema.NullOr(MateIdSchema),
  track_id: Schema.NullOr(TrackIdSchema),
  target_generation: GenerationSchema,
  target_json: WakeTargetJson,
  cause_json: WakeCauseJson,
  authority: WakeAuthority,
  message: TextSchema,
  urgent: Schema.Literals([0, 1]),
  status_tag: Schema.Literals([
    'Queued',
    'Sending',
    'UnknownCheck',
    'NeedsRelay',
  ]),
  status_json: WakeStatusJson,
  handover_notes_json: HandoverNotesJson,
  created_at: Nat,
  updated_at: Nat,
})

function decodeConsistentWakeRow(row: typeof WakeRow.Type): Effect.Effect<WakeWithHandoverNotes, Fault> {
  if (row.status_tag !== row.status_json._tag) {
    return Effect.fail(
      Fault.make({
        code: 'INTERNAL',
        message: `Corrupt wake row ${row.wake_id}: status_tag (${row.status_tag}) disagrees with status_json (${row.status_json._tag}).`,
      }),
    )
  }
  const expectedStationKey = stationKey(row.target_json)
  if (row.station_key !== expectedStationKey) {
    return Effect.fail(
      Fault.make({
        code: 'INTERNAL',
        message: `Corrupt wake row ${row.wake_id}: station_key (${row.station_key}) disagrees with target_json (${expectedStationKey}).`,
      }),
    )
  }
  if (row.target_json._tag === 'Mate') {
    if (row.mate_id !== row.target_json.mateId || row.target_generation !== row.target_json.generation) {
      return Effect.fail(
        Fault.make({
          code: 'INTERNAL',
          message: `Corrupt wake row ${row.wake_id}: mate/generation columns disagree with Mate target_json.`,
        }),
      )
    }
  }
  else {
    if (row.mate_id !== null || row.target_generation !== row.target_json.leaseGen) {
      return Effect.fail(
        Fault.make({
          code: 'INTERNAL',
          message: `Corrupt wake row ${row.wake_id}: mate/generation columns disagree with Firstmate target_json.`,
        }),
      )
    }
  }
  return Effect.succeed({
    wake: {
      wakeId: row.wake_id,
      target: row.target_json,
      cause: row.cause_json,
      authority: row.authority,
      message: row.message,
      urgent: row.urgent === 1,
      status: row.status_json,
    },
    handoverNotes: row.handover_notes_json,
  })
}

export function makeWakesAccess(
  base: StorageBase,
  getAssignment: (mateId: MateId) => Effect.Effect<Option.Option<Assignment>, Fault>,
  getActiveLease: () => Effect.Effect<Option.Option<Generation>, Fault>,
) {
  const { sql, nowMillis, withWriteTx, afterCommit, invalidate } = base
  const encodeWakeTarget = Schema.encodeEffect(WakeTargetJson)
  const encodeWakeCause = Schema.encodeEffect(WakeCauseJson)
  const encodeWakeStatus = Schema.encodeEffect(WakeStatusJson)
  const encodeHandoverNotes = Schema.encodeEffect(HandoverNotesJson)
  const decodeWakeOpt = decodeOneOptionStrict(WakeRow, 'Failed to decode wake row')
  const decodeWakes = decodeRowsStrict(WakeRow, 'Failed to decode wake rows')

  const getWake = Effect.fn('storage/wakes/getWake')(function* (wakeId: WakeId) {
    const rows = yield* sql`SELECT * FROM wakes WHERE wake_id = ${wakeId}`.pipe(
      Effect.mapError(mapStorageError('Failed to query wake')),
    )
    const row = yield* decodeWakeOpt(rows)
    if (Option.isNone(row))
      return Option.none<WakeJob>()
    const checked = yield* decodeConsistentWakeRow(row.value)
    return Option.some(checked.wake)
  })

  const listWakesWithNotesByMate = Effect.fn('storage/wakes/listWakesWithNotesByMate')(function* (mateId: MateId) {
    const rows = yield* sql`
      SELECT * FROM wakes WHERE mate_id = ${mateId} ORDER BY created_at ASC, wake_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list mate wakes')))
    const decoded = yield* decodeWakes(rows)
    return yield* Effect.forEach(decoded, decodeConsistentWakeRow)
  })

  const listWakesByMate = Effect.fn('storage/wakes/listWakesByMate')(function* (mateId: MateId) {
    const withNotes = yield* listWakesWithNotesByMate(mateId)
    return Array.map(withNotes, entry => entry.wake)
  })

  const listFirstmateWakes = Effect.fn('storage/wakes/listFirstmateWakes')(function* () {
    const rows = yield* sql`
      SELECT * FROM wakes WHERE station_key = 'firstmate' ORDER BY created_at ASC, wake_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list Firstmate wakes')))
    const decoded = yield* decodeWakes(rows)
    const checked = yield* Effect.forEach(decoded, decodeConsistentWakeRow)
    return Array.map(checked, entry => entry.wake)
  })

  const listAllWakes = Effect.fn('storage/wakes/listAllWakes')(function* () {
    const rows = yield* sql`
      SELECT * FROM wakes ORDER BY created_at ASC, wake_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list all wakes')))
    const decoded = yield* decodeWakes(rows)
    const checked = yield* Effect.forEach(decoded, decodeConsistentWakeRow)
    return Array.map(checked, entry => entry.wake)
  })

  const insertWake = Effect.fn('storage/wakes/insertWake')(function* (
    job: WakeJob,
    options?: {
      readonly trackId?: TrackId | undefined
      readonly handoverNotes?: ReadonlyArray<Text> | undefined
    } | undefined,
  ) {
    const at = yield* nowMillis
    const key = stationKey(job.target)
    const mateId = job.target._tag === 'Mate'
      ? job.target.mateId
      : null
    const trackId = options?.trackId ?? null
    const targetGen = job.target._tag === 'Mate'
      ? job.target.generation
      : job.target.leaseGen
    const targetJson = yield* encodeWakeTarget(job.target).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake target')),
    )
    const causeJson = yield* encodeWakeCause(job.cause).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake cause')),
    )
    const statusJson = yield* encodeWakeStatus(job.status).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake status')),
    )
    const handoverNotesJson = yield* encodeHandoverNotes(options?.handoverNotes ?? []).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake handover notes')),
    )
    yield* sql`
      INSERT INTO wakes (
        wake_id,
        station_key,
        mate_id,
        track_id,
        target_generation,
        target_json,
        cause_json,
        authority,
        message,
        urgent,
        status_tag,
        status_json,
        handover_notes_json,
        created_at,
        updated_at
      ) VALUES (
        ${job.wakeId},
        ${key},
        ${mateId},
        ${trackId},
        ${targetGen},
        ${targetJson},
        ${causeJson},
        ${job.authority ?? 'context-only'},
        ${job.message},
        ${job.urgent ? 1 : 0},
        ${job.status._tag},
        ${statusJson},
        ${handoverNotesJson},
        ${at},
        ${at}
      )
    `.pipe(Effect.mapError(mapStorageError('Failed to insert wake job')))
  })

  const claimNextQueuedWake = Effect.fn('storage/wakes/claimNextQueuedWake')(function* (
    key: StationKey,
    options?: {
      readonly expectedGeneration?: Generation | undefined
      readonly requireActivePiBinding?: {
        readonly mateId: MateId
        readonly generation: Generation
        readonly sessionFile: Text
      } | undefined
      readonly requireActiveFirstmateLease?: Generation | undefined
      readonly onCommitted?: ((job: WakeJob) => void) | undefined
    } | undefined,
  ) {
    return yield* withWriteTx(
      Effect.gen(function* () {
        if (options?.requireActivePiBinding !== undefined) {
          const req = options.requireActivePiBinding
          const assignmentOpt = yield* getAssignment(req.mateId)
          if (
            Option.isNone(assignmentOpt)
            || assignmentOpt.value.state._tag === 'Unbound'
            || assignmentOpt.value.generation !== req.generation
          ) {
            return Option.none<WakeJob>()
          }
          const piSessionOpt = extractPiSessionFile(assignmentOpt.value)
          if (Option.isNone(piSessionOpt) || req.sessionFile !== piSessionOpt.value)
            return Option.none<WakeJob>()
        }

        if (options?.requireActiveFirstmateLease !== undefined) {
          const activeLease = yield* getActiveLease()
          if (Option.isNone(activeLease) || activeLease.value !== options.requireActiveFirstmateLease)
            return Option.none<WakeJob>()
        }

        const rows = options?.expectedGeneration !== undefined
          ? yield* sql`
              SELECT *
              FROM wakes
              WHERE station_key = ${key}
                AND status_tag = 'Queued'
                AND target_generation = ${options.expectedGeneration}
              ORDER BY created_at ASC, wake_id ASC
              LIMIT 1
            `.pipe(Effect.mapError(mapStorageError('Failed to find queued wake')))
          : yield* sql`
              SELECT *
              FROM wakes
              WHERE station_key = ${key}
                AND status_tag = 'Queued'
              ORDER BY created_at ASC, wake_id ASC
              LIMIT 1
            `.pipe(Effect.mapError(mapStorageError('Failed to find queued wake')))
        const candidate = yield* decodeWakeOpt(rows)
        if (Option.isNone(candidate))
          return Option.none<WakeJob>()

        const row = candidate.value
        const checked = yield* decodeConsistentWakeRow(row)

        const claimedAt = yield* nowMillis
        const sendingStatus: WakeStatus = { _tag: 'Sending', claimedAt }
        const statusJson = yield* encodeWakeStatus(sendingStatus).pipe(
          Effect.mapError(mapStorageError('Failed to encode Sending wake status')),
        )
        const updated = yield* sql`
          UPDATE wakes
          SET status_tag = 'Sending', status_json = ${statusJson}, updated_at = ${claimedAt}
          WHERE wake_id = ${row.wake_id} AND status_tag = 'Queued'
          RETURNING wake_id
        `.pipe(Effect.mapError(mapStorageError('Failed to atomically claim wake')))

        if (updated.length === 0)
          return Option.none<WakeJob>()

        const claimedJob: WakeJob = {
          ...checked.wake,
          status: sendingStatus,
        }
        yield* invalidate(['wakes'])
        if (options?.onCommitted !== undefined) {
          const onCommitted = options.onCommitted
          yield* afterCommit(Effect.sync(() => onCommitted(claimedJob)))
        }
        return Option.some<WakeJob>(claimedJob)
      }),
    )
  })

  const transitionWakeStatus = Effect.fn('storage/wakes/transitionWakeStatus')(function* (
    wakeId: WakeId,
    expectedTag: WakeStatus['_tag'],
    nextStatus: WakeStatus,
    expectedGeneration?: Generation | undefined,
  ) {
    const at = yield* nowMillis
    const statusJson = yield* encodeWakeStatus(nextStatus).pipe(
      Effect.mapError(mapStorageError('Failed to encode wake status')),
    )
    const updated = expectedGeneration !== undefined
      ? yield* sql`
          UPDATE wakes
          SET status_tag = ${nextStatus._tag}, status_json = ${statusJson}, updated_at = ${at}
          WHERE wake_id = ${wakeId}
            AND status_tag = ${expectedTag}
            AND target_generation = ${expectedGeneration}
          RETURNING wake_id
        `.pipe(Effect.mapError(mapStorageError('Failed to transition wake status')))
      : yield* sql`
          UPDATE wakes
          SET status_tag = ${nextStatus._tag}, status_json = ${statusJson}, updated_at = ${at}
          WHERE wake_id = ${wakeId} AND status_tag = ${expectedTag}
          RETURNING wake_id
        `.pipe(Effect.mapError(mapStorageError('Failed to transition wake status')))
    return updated.length > 0
  })

  const markSendingWakeIdsUnknown = Effect.fn('storage/wakes/markSendingWakeIdsUnknown')(function* (
    wakeIds: ReadonlyArray<WakeId>,
    reason: Text,
    expectedGeneration?: Generation | undefined,
  ) {
    if (wakeIds.length === 0)
      return 0
    return yield* withWriteTx(
      Effect.gen(function* () {
        const nextStatus: WakeStatus = { _tag: 'UnknownCheck', reason }
        let count = 0
        for (const wakeId of wakeIds) {
          const changed = yield* transitionWakeStatus(wakeId, 'Sending', nextStatus, expectedGeneration)
          if (changed)
            count += 1
        }
        if (count > 0)
          yield* invalidate(['wakes'])
        return count
      }),
    )
  })

  const recoverSendingWakes = Effect.fn('storage/wakes/recoverSendingWakes')(function* (reason: Text) {
    const rows = yield* sql`
      SELECT * FROM wakes WHERE status_tag = 'Sending' ORDER BY created_at ASC, wake_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to scan Sending wakes for recovery')))
    const sending = yield* decodeWakes(rows)
    return yield* markSendingWakeIdsUnknown(Array.map(sending, r => r.wake_id), reason)
  })

  const deleteWake = Effect.fn('storage/wakes/deleteWake')(function* (wakeId: WakeId) {
    const deleted = yield* sql`
      DELETE FROM wakes
      WHERE wake_id = ${wakeId}
      RETURNING wake_id
    `.pipe(Effect.mapError(mapStorageError('Failed to delete wake')))
    return deleted.length > 0
  })

  const deleteSendingWake = Effect.fn('storage/wakes/deleteSendingWake')(function* (
    wakeId: WakeId,
    expectedGeneration: Generation,
  ) {
    const deleted = yield* sql`
      DELETE FROM wakes
      WHERE wake_id = ${wakeId}
        AND status_tag = 'Sending'
        AND target_generation = ${expectedGeneration}
      RETURNING wake_id
    `.pipe(Effect.mapError(mapStorageError('Failed to conditionally delete Sending wake')))
    return deleted.length > 0
  })

  const deleteWakesByMateAndGen = Effect.fn('storage/wakes/deleteWakesByMateAndGen')(function* (
    mateId: MateId,
    generation: Generation,
  ) {
    const deleted = yield* sql`
      DELETE FROM wakes
      WHERE mate_id = ${mateId} AND target_generation = ${generation}
      RETURNING wake_id
    `.pipe(Effect.mapError(mapStorageError('Failed to clear obsolete generation wakes')))
    return deleted.length
  })

  const deleteFirstmateWakesByGen = Effect.fn('storage/wakes/deleteFirstmateWakesByGen')(function* (
    leaseGen: Generation,
  ) {
    const deleted = yield* sql`
      DELETE FROM wakes
      WHERE station_key = 'firstmate' AND target_generation = ${leaseGen}
      RETURNING wake_id
    `.pipe(Effect.mapError(mapStorageError('Failed to clear obsolete Firstmate wakes')))
    return deleted.length
  })

  const deleteQueuedWakesByCauseCoord = Effect.fn('storage/wakes/deleteQueuedWakesByCauseCoord')(function* (
    coordId: CoordId,
  ) {
    const rows = yield* sql`
      SELECT * FROM wakes WHERE station_key = 'firstmate' AND status_tag = 'Queued'
    `.pipe(Effect.mapError(mapStorageError('Failed to scan Firstmate wakes by coord cause')))
    const decoded = yield* decodeWakes(rows)
    let removed = 0
    for (const row of decoded) {
      if (row.cause_json._tag === 'CoordOpen' && row.cause_json.coordId === coordId) {
        const ok = yield* deleteWake(row.wake_id)
        if (ok)
          removed += 1
      }
    }
    return removed
  })

  const deleteQueuedWakesByCauseDeliver = Effect.fn('storage/wakes/deleteQueuedWakesByCauseDeliver')(function* (
    deliverId: DeliverId,
  ) {
    const rows = yield* sql`
      SELECT * FROM wakes WHERE status_tag = 'Queued'
    `.pipe(Effect.mapError(mapStorageError('Failed to scan queued wakes by deliver cause')))
    const decoded = yield* decodeWakes(rows)
    let removed = 0
    for (const row of decoded) {
      if (
        (row.cause_json._tag === 'DeliverSubmit'
          || row.cause_json._tag === 'DeliverEvidence'
          || row.cause_json._tag === 'DeliverSettle')
        && row.cause_json.deliverId === deliverId
      ) {
        const ok = yield* deleteWake(row.wake_id)
        if (ok)
          removed += 1
      }
    }
    return removed
  })

  const deleteObsoleteTrackWakes = Effect.fn('storage/wakes/deleteObsoleteTrackWakes')(function* (trackId: TrackId) {
    const rows = yield* sql`
      SELECT * FROM wakes WHERE track_id = ${trackId} AND status_tag = 'Queued'
    `.pipe(Effect.mapError(mapStorageError('Failed to scan retired track wakes')))
    const decoded = yield* decodeWakes(rows)
    let removed = 0
    for (const row of decoded) {
      if (row.cause_json._tag === 'Boot' || row.cause_json._tag === 'ExplicitWake')
        continue
      const ok = yield* deleteWake(row.wake_id)
      if (ok)
        removed += 1
    }
    return removed
  })

  const deleteNormalQueuedWakes = Effect.fn('storage/wakes/deleteNormalQueuedWakes')(function* () {
    const deleted = yield* sql`
      DELETE FROM wakes WHERE status_tag = 'Queued' RETURNING wake_id
    `.pipe(Effect.mapError(mapStorageError('Failed to clear queued wakes on runtime reset')))
    const unknownRows = yield* sql`
      SELECT * FROM wakes WHERE status_tag = 'UnknownCheck' ORDER BY created_at ASC, wake_id ASC
    `.pipe(Effect.mapError(mapStorageError('Failed to list preserved UnknownCheck wakes')))
    const decoded = yield* decodeWakes(unknownRows)
    const checked = yield* Effect.forEach(decoded, decodeConsistentWakeRow)
    return {
      clearedQueuedCount: deleted.length,
      preservedUnknownChecks: Array.map(checked, c => c.wake),
    } as const
  })

  const deleteWakesByMate = Effect.fn('storage/wakes/deleteWakesByMate')(function* (mateId: MateId) {
    const deleted = yield* sql`
      DELETE FROM wakes WHERE mate_id = ${mateId} RETURNING wake_id
    `.pipe(Effect.mapError(mapStorageError('Failed to clear ended mate wakes')))
    return deleted.length
  })

  return {
    getWake,
    listWakesWithNotesByMate,
    listWakesByMate,
    listFirstmateWakes,
    listAllWakes,
    insertWake,
    claimNextQueuedWake,
    transitionWakeStatus,
    markSendingWakeIdsUnknown,
    recoverSendingWakes,
    deleteWake,
    deleteSendingWake,
    deleteWakesByMateAndGen,
    deleteFirstmateWakesByGen,
    deleteQueuedWakesByCauseCoord,
    deleteQueuedWakesByCauseDeliver,
    deleteObsoleteTrackWakes,
    deleteNormalQueuedWakes,
    deleteWakesByMate,
  } as const
}
