import { NodeFileSystem, NodePath } from '@effect/platform-node'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Option, Path, Schema, String } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { mateStationKey } from '@/core/keys'
import { ALL_REACTIVITY_TOPICS, openWorkspaceStore, reactivityKey } from '@/storage/store'
import {
  AuditSeq,
  DecisionId,
  Fault,
  Generation,
  Nat,
  OpId,
  Text,
  TrackId,
  WakeId,
  WorkspaceId,
} from '@/wire'

const StorageTestLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, Reactivity.layer)

const decodeWs = Schema.decodeEffect(WorkspaceId)
const decodeTrackId = Schema.decodeEffect(TrackId)
const decodeDecisionId = Schema.decodeEffect(DecisionId)
const decodeText = Schema.decodeEffect(Text)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeWakeId = Schema.decodeEffect(WakeId)
const decodeGen = Schema.decodeEffect(Generation)
const decodeAuditSeq = Schema.decodeEffect(AuditSeq)
const decodeNat = Schema.decodeEffect(Nat)

describe('single-file WAL storage and reactivity guardrails', () => {
  it.layer(StorageTestLayer)('sqlite WAL, foreign keys, audit immutability, strict decoding, and tx reactivity', (it) => {
    it.effect('opens WAL DB with foreign_keys=ON, enforces decisions composite FK and immutable audit', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-wal-fk-' })
          const dbPath = path.join(dir, 'anchor.sqlite')
          const wsId = yield* decodeWs('ws-wal-1')
          const store = yield* openWorkspaceStore({ workspaceId: wsId, dbPath })

          const journalRows = yield* store.sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`
          const journalMode = journalRows[0]?.journal_mode
          expect(journalMode !== undefined
            ? String.toLowerCase(journalMode)
            : undefined).toBe('wal')

          const fkRows = yield* store.sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`
          expect(fkRows[0]?.foreign_keys).toBe(1)

          const recursiveRows = yield* store.sql<{ readonly recursive_triggers: number }>`PRAGMA recursive_triggers`
          expect(recursiveRows[0]?.recursive_triggers).toBe(1)

          const t1 = yield* decodeTrackId('track-1')
          const t2 = yield* decodeTrackId('track-2')
          const title1 = yield* decodeText('Track One')
          const title2 = yield* decodeText('Track Two')

          yield* store.withWriteTx(
            Effect.gen(function* () {
              yield* store.insertTrack({
                trackId: t1,
                title: title1,
                standing: false,
                status: 'active',
              })
              yield* store.insertTrack({
                trackId: t2,
                title: title2,
                standing: true,
                status: 'active',
              })
            }),
          )

          const d1 = yield* decodeDecisionId('dec-1')
          const d2 = yield* decodeDecisionId('dec-2')
          const dCross = yield* decodeDecisionId('dec-cross')
          const q1 = yield* decodeText('Keep single WAL sqlite')
          const q2 = yield* decodeText('Supersede within same track')
          const at = yield* decodeNat(100)

          yield* store.withWriteTx(
            Effect.gen(function* () {
              yield* store.insertDecision({
                decisionId: d1,
                trackId: t1,
                quote: q1,
                heavy: true,
                at,
              })
              yield* store.insertDecision({
                decisionId: d2,
                trackId: t1,
                quote: q2,
                heavy: true,
                supersedes: d1,
                at,
              })
            }),
          )

          const crossTrackExit = yield* Effect.exit(
            store.withWriteTx(
              store.insertDecision({
                decisionId: dCross,
                trackId: t2,
                quote: q2,
                heavy: true,
                supersedes: d1,
                at,
              }),
            ),
          )
          expect(crossTrackExit._tag).toBe('Failure')

          const seq1 = yield* store.withWriteTx(
            store.appendAudit({
              verb: 'track.open',
              trackId: t1,
              caller: Option.none(),
              payload: { trackId: t1 },
            }),
          )
          expect(seq1).toBe(1)

          const updateAuditExit = yield* Effect.exit(
            store.sql`UPDATE audit SET verb = 'tampered' WHERE seq = ${seq1}`,
          )
          expect(updateAuditExit._tag).toBe('Failure')

          const deleteAuditExit = yield* Effect.exit(store.sql`DELETE FROM audit WHERE seq = ${seq1}`)
          expect(deleteAuditExit._tag).toBe('Failure')

          const replaceAuditExit = yield* Effect.exit(
            store.sql`
              INSERT OR REPLACE INTO audit (seq, verb, track_id, caller_json, payload_json, at)
              VALUES (${seq1}, 'tampered', ${t1}, 'null', '{}', 999)
            `,
          )
          expect(replaceAuditExit._tag).toBe('Failure')

          const decisions = yield* store.listDecisions(t1)
          expect(decisions.length).toBe(2)
        }),
      ))

    it.effect('defers Reactivity.invalidate until commit and emits zero invalidations on rollback', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const reactivity = yield* Reactivity.Reactivity
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-wal-react-' })
          const dbPath = path.join(dir, 'anchor.sqlite')
          const wsId = yield* decodeWs('ws-react')
          const store = yield* openWorkspaceStore({ workspaceId: wsId, dbPath })

          let invalidationCount = 0
          let afterCommitCount = 0
          const key = reactivityKey(wsId, 'tracks')
          const unregister = reactivity.registerUnsafe([key], () => {
            invalidationCount += 1
          })
          yield* Effect.addFinalizer(() => Effect.sync(unregister))

          const tFail = yield* decodeTrackId('track-rollback')
          const tOk = yield* decodeTrackId('track-commit')
          const title = yield* decodeText('Transaction test')

          const rollbackExit = yield* Effect.exit(
            store.withWriteTx(
              Effect.gen(function* () {
                yield* store.insertTrack({
                  trackId: tFail,
                  title,
                  standing: false,
                  status: 'active',
                })
                yield* store.invalidate(['tracks'])
                yield* store.afterCommit(
                  Effect.sync(() => {
                    afterCommitCount += 1
                  }),
                )
                return yield* Fault.make({ code: 'CONFLICT', message: 'force rollback' })
              }),
            ),
          )
          expect(rollbackExit._tag).toBe('Failure')
          expect(invalidationCount).toBe(0)
          expect(afterCommitCount).toBe(0)
          const failTrack = yield* store.getTrack(tFail)
          expect(Option.isNone(failTrack)).toBe(true)

          yield* store.withWriteTx(
            Effect.gen(function* () {
              yield* store.insertTrack({
                trackId: tOk,
                title,
                standing: false,
                status: 'active',
              })
              yield* store.invalidate(['tracks'])
              yield* store.afterCommit(
                Effect.sync(() => {
                  afterCommitCount += 1
                }),
              )
            }),
          )
          expect(invalidationCount).toBe(1)
          expect(afterCommitCount).toBe(1)
          const okTrack = yield* store.getTrack(tOk)
          expect(Option.isSome(okTrack)).toBe(true)
          expect(ALL_REACTIVITY_TOPICS.length).toBe(7)
        }),
      ))

    it.effect('enforces idempotency mismatch, sliding window, strict JSON read errors, atomic Sending claim, and restart recovery', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-wal-idemp-' })
          const dbPath = path.join(dir, 'anchor.sqlite')
          const wsId = yield* decodeWs('ws-idemp')
          const store = yield* openWorkspaceStore({
            workspaceId: wsId,
            dbPath,
            operationsWindow: 3,
          })

          let executions = 0
          const op1 = yield* decodeOpId('op-1')
          const first = yield* store.withWriteTx(
            store.runIdempotent({
              opId: op1,
              verb: 'track.open',
              fingerprint: { trackId: 't1' },
              responseSchema: Schema.Struct({ ok: Schema.Boolean }),
              execute: Effect.sync(() => {
                executions += 1
                return { ok: true }
              }),
            }),
          )
          expect(first.ok).toBe(true)
          expect(executions).toBe(1)

          const replay = yield* store.withWriteTx(
            store.runIdempotent({
              opId: op1,
              verb: 'track.open',
              fingerprint: { trackId: 't1' },
              responseSchema: Schema.Struct({ ok: Schema.Boolean }),
              execute: Effect.sync(() => {
                executions += 1
                return { ok: false }
              }),
            }),
          )
          expect(replay.ok).toBe(true)
          expect(executions).toBe(1)

          const mismatch = yield* Effect.exit(
            store.withWriteTx(
              store.runIdempotent({
                opId: op1,
                verb: 'track.open',
                fingerprint: { trackId: 't2-different' },
                responseSchema: Schema.Struct({ ok: Schema.Boolean }),
                execute: Effect.succeed({ ok: true }),
              }),
            ),
          )
          expect(mismatch._tag).toBe('Failure')

          for (const id of ['op-2', 'op-3', 'op-4', 'op-5']) {
            const opId = yield* decodeOpId(id)
            yield* store.withWriteTx(
              store.runIdempotent({
                opId,
                verb: 'track.summary',
                fingerprint: { id },
                responseSchema: Schema.Struct({ id: Schema.String }),
                execute: Effect.succeed({ id }),
              }),
            )
          }
          const opCount = yield* store.countOperations()
          expect(opCount).toBe(3)

          const t1 = yield* decodeTrackId('t-wake')
          const g1 = yield* decodeGen(1)
          const w1 = yield* decodeWakeId('wake-1')
          const seq1 = yield* decodeAuditSeq(1)
          const msg = yield* decodeText('Boot instruction')

          yield* store.withWriteTx(
            store.insertWake({
              wakeId: w1,
              target: { _tag: 'Mate', trackId: t1, generation: g1 },
              cause: { _tag: 'Boot', auditSeq: seq1 },
              message: msg,
              urgent: false,
              status: { _tag: 'Queued' },
            }),
          )

          const key = mateStationKey(t1)
          const committedWakeIds: Array<WakeId> = []
          const claim1 = yield* store.claimNextQueuedWake(key, {
            expectedGeneration: g1,
            onCommitted: (job) => {
              committedWakeIds.push(job.wakeId)
            },
          })
          expect(Option.isSome(claim1)).toBe(true)
          if (Option.isSome(claim1))
            expect(claim1.value.status._tag).toBe('Sending')
          expect(committedWakeIds).toEqual([w1])

          const claim2 = yield* store.claimNextQueuedWake(key, { expectedGeneration: g1 })
          expect(Option.isNone(claim2)).toBe(true)

          const recoverReason = yield* decodeText('daemon_restarted_while_sending')
          const recovered = yield* store.recoverSendingWakes(recoverReason)
          expect(recovered).toBe(1)

          const afterRecovery = yield* store.getWake(w1)
          expect(Option.isSome(afterRecovery)).toBe(true)
          if (Option.isSome(afterRecovery))
            expect(afterRecovery.value.status._tag).toBe('UnknownCheck')

          yield* store.sql`
            UPDATE wakes
            SET status_tag = 'Queued'
            WHERE wake_id = ${w1}
          `
          const mismatchTagExit = yield* Effect.exit(store.getWake(w1))
          expect(mismatchTagExit._tag).toBe('Failure')

          yield* store.sql`
            UPDATE wakes
            SET status_tag = 'UnknownCheck', status_json = '{"_tag":"UnknownCheck","reason":"x","extraField":true}'
            WHERE wake_id = ${w1}
          `
          const strictDecodeExit = yield* Effect.exit(store.getWake(w1))
          expect(strictDecodeExit._tag).toBe('Failure')
        }),
      ))
  })
})
