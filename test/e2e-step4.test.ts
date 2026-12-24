import type { ManagedLifecyclePort } from '@/wake/ports'
import type { AnchorRuntimePaths, ManagedCliHandle } from '@/wire'
import { NodeServices } from '@effect/platform-node'
import { describe, expect, it } from '@effect/vitest'
import {
  Array,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Schema,
  Scope,
} from 'effect'
import { Reactivity } from 'effect/reactivity'
import { makeAnchorDaemonLayer } from '@/daemon/server'
import {
  AnchorPathsEnvLayer,
  DecisionId,
  DeliverId,
  Fault,
  makeScopedAnchorUdsClient,
  MateId,
  Nat,
  OpId,
  Text,
  TrackId,
  WorkspaceId,
} from '@/wire'

const decodeWs = Schema.decodeEffect(WorkspaceId)
const decodeMateId = Schema.decodeEffect(MateId)
const decodeTrackId = Schema.decodeEffect(TrackId)
const decodeDeliverId = Schema.decodeEffect(DeliverId)
const decodeDecisionId = Schema.decodeEffect(DecisionId)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeText = Schema.decodeEffect(Text)
const decodeNat = Schema.decodeEffect(Nat)

function createLifecyclePortWithCleanupToggle(sessionFiles: ReadonlyArray<string>) {
  let idx = 0
  let failNextRelease = false
  const released: Array<ManagedCliHandle> = []
  const port: ManagedLifecyclePort = {
    prepare: () =>
      Effect.gen(function* () {
        const raw = sessionFiles[idx] ?? `/tmp/s4-pi-${idx}.jsonl`
        idx += 1
        const sessionFile = yield* decodeText(raw).pipe(
          Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
        )
        return {
          ownedByDaemon: true as const,
          binding: { _tag: 'Pi' as const, sessionFile },
        }
      }),
    resume: handle => Effect.succeed(handle),
    release: handle =>
      Effect.suspend(() => {
        if (failNextRelease) {
          failNextRelease = false
          return Effect.fail(Fault.make({ code: 'UNAVAILABLE', message: 'simulated busy tab close failure' }))
        }
        released.push(handle)
        return Effect.void
      }),
  }
  return {
    port,
    released,
    setFailNextRelease: (v: boolean) => {
      failNextRelease = v
    },
  } as const
}

const E2eEnvLayer = Layer.mergeAll(NodeServices.layer, AnchorPathsEnvLayer, Reactivity.layer)

describe('step 4 deliver progression, rework chain, waive, 4-step track.retire, sequential tracks, and mate.end', () => {
  it.layer(E2eEnvLayer)('runs full Step 4 vertical acceptance over real UDS + WAL SQLite', (it) => {
    it.effect('verifies evidence loop, escalation, reject/rework/withdraw/waive, accept+decision, versioned track.retire, sequential track on standing Mate, and mate.end cleanup_failed Notice', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-e2e-s4-' })
          const runtimeDir = path.join(sandbox, 'runtime')
          const paths: AnchorRuntimePaths = {
            runtimeDir,
            socketPath: path.join(runtimeDir, 'anchor.sock'),
            lockPath: path.join(runtimeDir, 'daemon.lock'),
            workspacesFile: path.join(runtimeDir, 'workspaces.json'),
          }
          const wsRoot = path.join(sandbox, 'ws-step4')
          yield* fs.makeDirectory(path.join(wsRoot, '.anchor'), { recursive: true })
          const wsId = yield* decodeWs('ws-step4')
          yield* fs.writeFileString(
            path.join(wsRoot, '.anchor', 'config.json'),
            `{"workspaceId":"${wsId}"}`,
          )

          const lifecycle = createLifecyclePortWithCleanupToggle([
            path.join(sandbox, 's4-m1.jsonl'),
            path.join(sandbox, 's4-m1-g2.jsonl'),
          ])

          const daemonScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({ paths, lifecyclePort: lifecycle.port }),
            daemonScope,
          )

          const board = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Board' },
          })
          yield* board.rest.workspaceOpen({
            payload: { rootPath: yield* decodeText(wsRoot) },
          })

          const lease = yield* board.rest.leaseAcquire({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-lease'), holderId: yield* decodeText('fm-s4') },
          })
          const fm = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Firstmate', leaseGen: lease.lease.leaseGen },
          })

          // Standing Mate takes Track 1
          const m1 = yield* decodeMateId('builder-mate')
          yield* fm.rest.mateCreate({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-m1'),
              mateId: m1,
              mandate: yield* decodeText('Deliver features sequentially'),
              standing: true,
            },
          })
          const t1 = yield* decodeTrackId('track-one')
          yield* fm.rest.trackOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-t1'),
              trackId: t1,
              mateId: m1,
              title: yield* decodeText('Feature One'),
            },
          })
          const disp = yield* fm.rest.assignmentDispatch({
            params: { workspaceId: wsId, mateId: m1 },
            payload: { opId: yield* decodeOpId('op-disp'), instruction: yield* decodeText('Build Feature One') },
          })
          const mate1 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId: m1, generation: disp.assignment.generation },
          })

          // 1. Mate submits Deliver d1 to Firstmate -> Firstmate requests evidence -> Mate provides -> Firstmate escalates to user (original to='firstmate' preserved!)
          const d1Id = yield* decodeDeliverId('del-1')
          const d1 = yield* mate1.rest.deliverSubmit({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-del-1'),
              deliverId: d1Id,
              trackId: t1,
              to: 'firstmate',
              body: yield* decodeText('Implemented parser v1'),
              evidence: [yield* decodeText('pnpm test passed')],
              assumptions: [yield* decodeText('UTF-8 input only')],
            },
          })
          expect(d1.deliver.state._tag).toBe('Open')
          expect(d1.wake).toBeDefined()

          const reqEv = yield* fm.rest.deliverEvidence({
            params: { workspaceId: wsId, deliverId: d1Id },
            payload: {
              _tag: 'Request',
              opId: yield* decodeOpId('op-ev-req'),
              request: yield* decodeText('Show edge-case benchmark log'),
            },
          })
          expect(reqEv.deliver.state._tag).toBe('Open')
          if (reqEv.deliver.state._tag === 'Open')
            expect(reqEv.deliver.state.currentTurn).toBe('mate')
          expect(reqEv.wake).toBeDefined()

          const provEv = yield* mate1.rest.deliverEvidence({
            params: { workspaceId: wsId, deliverId: d1Id },
            payload: {
              _tag: 'Provide',
              opId: yield* decodeOpId('op-ev-prov'),
              note: yield* decodeText('Attached benchmark log'),
              evidence: [yield* decodeText('bench.log: 1.2ms')],
            },
          })
          if (provEv.deliver.state._tag === 'Open')
            expect(provEv.deliver.state.currentTurn).toBe('firstmate')

          const escalated = yield* fm.rest.deliverEscalate({
            params: { workspaceId: wsId, deliverId: d1Id },
            payload: { opId: yield* decodeOpId('op-esc'), note: yield* decodeText('Ready for user review') },
          })
          expect(escalated.deliver.to).toBe('firstmate')
          if (escalated.deliver.state._tag === 'Open')
            expect(escalated.deliver.state.currentTurn).toBe('user')

          // Inbox now shows d1 waiting on user
          const viewEscalated = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(Array.some(viewEscalated.inbox, i => i._tag === 'DeliverWaitingUser' && i.deliverId === d1Id)).toBe(true)

          // Firstmate CANNOT reject escalated user deliver with judgedBy='firstmate'
          // Also verify user-bound evidence request + mate-turn reject guard:
          const userEvReq = yield* board.rest.deliverEvidence({
            params: { workspaceId: wsId, deliverId: d1Id },
            payload: {
              _tag: 'Request',
              opId: yield* decodeOpId('op-board-ev-req'),
              request: yield* decodeText('Confirm UTF-8 BOM handling'),
            },
          })
          if (userEvReq.deliver.state._tag === 'Open')
            expect(userEvReq.deliver.state.currentTurn).toBe('mate')

          // Even while currentTurn === 'mate', Firstmate MUST NOT reject a user-bound deliver with judgedBy='firstmate'
          const fmIllegalRejectDuringMateTurn = yield* fm.rest
            .deliverSettle({
              params: { workspaceId: wsId, deliverId: d1Id },
              payload: {
                opId: yield* decodeOpId('op-fm-illegal-rej-mate-turn'),
                verdict: { _tag: 'Reject', judgedBy: 'firstmate', reason: yield* decodeText('Bypass attempt') },
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(fmIllegalRejectDuringMateTurn)).toBe(true)
          if (Result.isFailure(fmIllegalRejectDuringMateTurn) && fmIllegalRejectDuringMateTurn.failure._tag === 'Fault')
            expect(fmIllegalRejectDuringMateTurn.failure.code).toBe('FORBIDDEN')

          // Mate responds to user's evidence request -> returns directly to 'user'
          const mateEvRespToUser = yield* mate1.rest.deliverEvidence({
            params: { workspaceId: wsId, deliverId: d1Id },
            payload: {
              _tag: 'Provide',
              opId: yield* decodeOpId('op-ev-prov-user'),
              note: yield* decodeText('Checked BOM behavior'),
              evidence: [yield* decodeText('bom-check.txt')],
            },
          })
          if (mateEvRespToUser.deliver.state._tag === 'Open')
            expect(mateEvRespToUser.deliver.state.currentTurn).toBe('user')

          const fmIllegalReject = yield* fm.rest
            .deliverSettle({
              params: { workspaceId: wsId, deliverId: d1Id },
              payload: {
                opId: yield* decodeOpId('op-fm-illegal-rej'),
                verdict: { _tag: 'Reject', judgedBy: 'firstmate', reason: yield* decodeText('Nope') },
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(fmIllegalReject)).toBe(true)
          if (Result.isFailure(fmIllegalReject) && fmIllegalReject.failure._tag === 'Fault')
            expect(fmIllegalReject.failure.code).toBe('FORBIDDEN')

          // Proxy Accept without verbatim user quote is FORBIDDEN
          const fmNoQuoteAccept = yield* fm.rest
            .deliverSettle({
              params: { workspaceId: wsId, deliverId: d1Id },
              payload: {
                opId: yield* decodeOpId('op-fm-no-quote'),
                verdict: { _tag: 'Accept', judgedBy: 'user' },
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(fmNoQuoteAccept)).toBe(true)
          if (Result.isFailure(fmNoQuoteAccept) && fmNoQuoteAccept.failure._tag === 'Fault')
            expect(fmNoQuoteAccept.failure.code).toBe('FORBIDDEN')

          // 2. User rejects d1 via Board -> rework obligation surfaces -> track.retire BLOCKED
          const rejected1 = yield* board.rest.deliverSettle({
            params: { workspaceId: wsId, deliverId: d1Id },
            payload: {
              opId: yield* decodeOpId('op-rej-1'),
              verdict: {
                _tag: 'Reject',
                judgedBy: 'user',
                reason: yield* decodeText('Handle BOM prefix in UTF-8 input'),
              },
            },
          })
          expect(rejected1.deliver.state._tag).toBe('Rejected')
          expect(rejected1.wake).toBeDefined()

          const viewWithRework = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(Array.map(viewWithRework.reworkObligations, r => r.deliverId)).toEqual([d1Id])
          expect(Array.some(viewWithRework.waiting, w => w._tag === 'WaitingMateRework' && w.deliverId === d1Id)).toBe(true)

          // 3. Mate submits rework d2(reworkOf: d1) -> d1 obligation satisfied; second rework d2b(reworkOf: d1) CONFLICT; waiving ancestor d1 while d2 active CONFLICT
          const d2Id = yield* decodeDeliverId('del-2')
          yield* mate1.rest.deliverSubmit({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-del-2'),
              deliverId: d2Id,
              trackId: t1,
              to: 'user',
              body: yield* decodeText('Added BOM handling'),
              evidence: [yield* decodeText('bom test green')],
              assumptions: [],
              reworkOf: d1Id,
            },
          })

          const dupRework = yield* mate1.rest
            .deliverSubmit({
              params: { workspaceId: wsId },
              payload: {
                opId: yield* decodeOpId('op-del-2b'),
                deliverId: yield* decodeDeliverId('del-2b'),
                trackId: t1,
                to: 'user',
                body: yield* decodeText('Duplicate rework'),
                evidence: [],
                assumptions: [],
                reworkOf: d1Id,
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(dupRework)).toBe(true)
          if (Result.isFailure(dupRework) && dupRework.failure._tag === 'Fault')
            expect(dupRework.failure.code).toBe('CONFLICT')

          const waiveAncestorConflict = yield* board.rest
            .deliverCancel({
              params: { workspaceId: wsId, deliverId: d1Id },
              payload: {
                _tag: 'WaiveRework',
                opId: yield* decodeOpId('op-waive-conflict'),
                judgedBy: 'user',
                disposition: yield* decodeText('Try waiving ancestor with active successor'),
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(waiveAncestorConflict)).toBe(true)
          if (Result.isFailure(waiveAncestorConflict) && waiveAncestorConflict.failure._tag === 'Fault')
            expect(waiveAncestorConflict.failure.code).toBe('CONFLICT')

          // 4. Withdraw d2 -> d1 rework obligation AUTOMATICALLY resurfaces!
          yield* mate1.rest.deliverCancel({
            params: { workspaceId: wsId, deliverId: d2Id },
            payload: { _tag: 'Withdraw', opId: yield* decodeOpId('op-withdraw-2'), reason: yield* decodeText('Missed empty file case') },
          })
          const viewAfterWithdraw = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(Array.map(viewAfterWithdraw.reworkObligations, r => r.deliverId)).toEqual([d1Id])

          // 5. Submit d3(reworkOf: d1), verify handover preserves openDelivers in ContextPack & stale-gen replay gets STALE_GENERATION, then Board accepts WITH atomic promoted assumption Decision!
          const d3Id = yield* decodeDeliverId('del-3')
          yield* mate1.rest.deliverSubmit({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-del-3'),
              deliverId: d3Id,
              trackId: t1,
              to: 'user',
              body: yield* decodeText('Added BOM + empty file handling'),
              evidence: [yield* decodeText('all parser tests green')],
              assumptions: [yield* decodeText('UTF-8 input only')],
              reworkOf: d1Id,
            },
          })

          // track.retireCheck reports blockers while d3 is still open
          const retireBlockedCheck = yield* board.rest.trackRetireCheck({
            params: { workspaceId: wsId, trackId: t1 },
          })
          expect(retireBlockedCheck.canRetire).toBe(false)
          expect(retireBlockedCheck.blockers.length).toBeGreaterThan(0)

          // Handover preserves openDelivers in new generation's ContextPack!
          const handoverRes = yield* fm.rest.assignmentHandover({
            params: { workspaceId: wsId, mateId: m1 },
            payload: {
              opId: yield* decodeOpId('op-s4-handover'),
              expectedGeneration: disp.assignment.generation,
              instruction: yield* decodeText('Follow through on d3 acceptance'),
              target: { _tag: 'Managed' },
            },
          })
          expect(handoverRes.contextPack.openDelivers.length).toBe(1)
          expect(handoverRes.contextPack.openDelivers[0]?.deliverId).toBe(d3Id)

          // Stale-gen replay of deliver.submit with SAME opId MUST return STALE_GENERATION (auth before cache!)
          const staleReplayDeliver = yield* mate1.rest
            .deliverSubmit({
              params: { workspaceId: wsId },
              payload: {
                opId: yield* decodeOpId('op-del-3'),
                deliverId: d3Id,
                trackId: t1,
                to: 'user',
                body: yield* decodeText('Added BOM + empty file handling'),
                evidence: [yield* decodeText('all parser tests green')],
                assumptions: [yield* decodeText('UTF-8 input only')],
                reworkOf: d1Id,
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(staleReplayDeliver)).toBe(true)
          if (Result.isFailure(staleReplayDeliver) && staleReplayDeliver.failure._tag === 'Fault')
            expect(staleReplayDeliver.failure.code).toBe('STALE_GENERATION')

          const mate1Gen2 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId: m1, generation: handoverRes.assignment.generation },
          })

          const accepted3 = yield* board.rest.deliverSettle({
            params: { workspaceId: wsId, deliverId: d3Id },
            payload: {
              opId: yield* decodeOpId('op-accept-3'),
              verdict: {
                _tag: 'Accept',
                judgedBy: 'user',
                note: yield* decodeText('Looks clean, promoting UTF-8 assumption'),
              },
              decisions: [
                {
                  decisionId: yield* decodeDecisionId('d-utf8-only'),
                  trackId: t1,
                  quote: yield* decodeText('Parser only supports UTF-8 input'),
                  heavy: true,
                },
              ],
            },
          })
          expect(accepted3.deliver.state._tag).toBe('Accepted')
          expect(accepted3.decisions.length).toBe(1)

          // deliver.reopen rejects ancestor d1 (already has rework successor d3) with CONFLICT, succeeds on leaf d3, then re-accept d3
          const reopenAncestor = yield* board.rest
            .deliverReopen({
              params: { workspaceId: wsId, deliverId: d1Id },
              payload: { opId: yield* decodeOpId('op-reopen-d1'), reason: yield* decodeText('Try reopen ancestor') },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(reopenAncestor)).toBe(true)
          if (Result.isFailure(reopenAncestor) && reopenAncestor.failure._tag === 'Fault')
            expect(reopenAncestor.failure.code).toBe('CONFLICT')

          const reopenedD3 = yield* board.rest.deliverReopen({
            params: { workspaceId: wsId, deliverId: d3Id },
            payload: { opId: yield* decodeOpId('op-reopen-d3'), reason: yield* decodeText('Double-check edge case') },
          })
          expect(reopenedD3.deliver.state._tag).toBe('Open')
          yield* board.rest.deliverSettle({
            params: { workspaceId: wsId, deliverId: d3Id },
            payload: {
              opId: yield* decodeOpId('op-reaccept-3'),
              verdict: { _tag: 'Accept', judgedBy: 'user', note: yield* decodeText('Confirmed') },
            },
          })

          const retireReadyCheck = yield* board.rest.trackRetireCheck({
            params: { workspaceId: wsId, trackId: t1 },
          })
          expect(retireReadyCheck.canRetire).toBe(true)
          expect(retireReadyCheck.blockers.length).toBe(0)

          // Send an explicit non-track wake before retire -> track.retire MUST preserve Boot/ExplicitWake!
          yield* fm.rest.wakeSend({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-explicit-before-retire'),
              target: { _tag: 'Mate', mateId: m1 },
              agentStatement: yield* decodeText('Stay ready for track two'),
            },
          })

          // 6. Four-step versioned track.retire: stale expectedRevision -> CONFLICT; fresh decision.export revision -> retired!
          const staleRetire = yield* mate1Gen2.rest
            .trackRetire({
              params: { workspaceId: wsId, trackId: t1 },
              payload: {
                opId: yield* decodeOpId('op-retire-stale'),
                expectedRevision: yield* decodeNat(1),
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(staleRetire)).toBe(true)
          if (Result.isFailure(staleRetire) && staleRetire.failure._tag === 'Fault')
            expect(staleRetire.failure.code).toBe('CONFLICT')

          const exported = yield* board.rest.decisionExport({
            params: { workspaceId: wsId },
            query: { trackId: t1 },
          })
          const retired = yield* mate1Gen2.rest.trackRetire({
            params: { workspaceId: wsId, trackId: t1 },
            payload: {
              opId: yield* decodeOpId('op-retire-ok'),
              expectedRevision: exported.revision,
            },
          })
          expect(retired.track.status).toBe('retired')

          // Reopening a deliver on a retired track MUST be rejected (INVALID_STATE)
          const reopenRetiredDeliver = yield* board.rest
            .deliverReopen({
              params: { workspaceId: wsId, deliverId: d3Id },
              payload: { opId: yield* decodeOpId('op-reopen-retired-t1'), reason: yield* decodeText('After retire') },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(reopenRetiredDeliver)).toBe(true)
          if (Result.isFailure(reopenRetiredDeliver) && reopenRetiredDeliver.failure._tag === 'Fault')
            expect(reopenRetiredDeliver.failure.code).toBe('INVALID_STATE')
          const viewAfterT1Retire = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const m1ViewAfterRetire = Array.findFirst(viewAfterT1Retire.mates, m => m.mate.mateId === m1)
          expect(Option.isSome(m1ViewAfterRetire)).toBe(true)
          if (Option.isSome(m1ViewAfterRetire)) {
            expect(
              Array.some(m1ViewAfterRetire.value.wakes, w => w.cause._tag === 'ExplicitWake'),
            ).toBe(true)
          }

          // 7. Standing Mate STILL active & assigned -> opens Track 2 sequentially!
          const t2 = yield* decodeTrackId('track-two')
          const openedT2 = yield* fm.rest.trackOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-t2'),
              trackId: t2,
              mateId: m1,
              title: yield* decodeText('Feature Two'),
            },
          })
          expect(openedT2.track.status).toBe('active')

          // mate.end BLOCKED while Track 2 is active
          const endWhileActive = yield* fm.rest
            .mateEnd({
              params: { workspaceId: wsId, mateId: m1 },
              payload: { opId: yield* decodeOpId('op-end-blocked'), reason: yield* decodeText('Done?') },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(endWhileActive)).toBe(true)
          if (Result.isFailure(endWhileActive) && endWhileActive.failure._tag === 'Fault')
            expect(endWhileActive.failure.code).toBe('INVALID_STATE')

          // Test waive_rework path on Track 2: submit -> reject -> waive_rework -> retire Track 2!
          const d4Id = yield* decodeDeliverId('del-t2-1')
          yield* mate1Gen2.rest.deliverSubmit({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-del-t2'),
              deliverId: d4Id,
              trackId: t2,
              to: 'user',
              body: yield* decodeText('Draft feature two'),
              evidence: [],
              assumptions: [],
            },
          })
          yield* board.rest.deliverSettle({
            params: { workspaceId: wsId, deliverId: d4Id },
            payload: {
              opId: yield* decodeOpId('op-rej-t2'),
              verdict: { _tag: 'Reject', judgedBy: 'user', reason: yield* decodeText('Scope cut') },
            },
          })
          yield* board.rest.deliverCancel({
            params: { workspaceId: wsId, deliverId: d4Id },
            payload: {
              _tag: 'WaiveRework',
              opId: yield* decodeOpId('op-waive-t2'),
              judgedBy: 'user',
              disposition: yield* decodeText('Feature two deprioritized; waiving rework'),
            },
          })
          const exp2 = yield* board.rest.decisionExport({
            params: { workspaceId: wsId },
            query: { trackId: t2 },
          })
          yield* fm.rest.trackRetire({
            params: { workspaceId: wsId, trackId: t2 },
            payload: { opId: yield* decodeOpId('op-retire-t2'), expectedRevision: exp2.revision },
          })

          // 7b. Busy managed Mate refuses mate.end BEFORE mutating SQLite (CONFLICT); once back online, mate.end proceeds!
          yield* mate1Gen2.rest.presenceReport({
            params: { workspaceId: wsId },
            payload: { status: 'busy' },
          })
          const endWhileBusy = yield* fm.rest
            .mateEnd({
              params: { workspaceId: wsId, mateId: m1 },
              payload: { opId: yield* decodeOpId('op-end-busy'), reason: yield* decodeText('End while busy') },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(endWhileBusy)).toBe(true)
          if (Result.isFailure(endWhileBusy) && endWhileBusy.failure._tag === 'Fault')
            expect(endWhileBusy.failure.code).toBe('CONFLICT')

          yield* mate1Gen2.rest.presenceReport({
            params: { workspaceId: wsId },
            payload: { status: 'online' },
          })

          // 8. mate.end succeeds even if managed handle release fails -> emits idempotent cleanup_failed Notice without rolling back mate.end!
          lifecycle.setFailNextRelease(true)
          const ended = yield* fm.rest.mateEnd({
            params: { workspaceId: wsId, mateId: m1 },
            payload: { opId: yield* decodeOpId('op-end-ok'), reason: yield* decodeText('Delegation complete') },
          })
          expect(ended.mate.status).toBe('ended')
          expect(ended.releasedHandle).toBe(false)
          expect(ended.cleanupFailedNoticeId).toBeDefined()

          // 9. runtime.reset clears active Firstmate lease cleanly
          const resetRes = yield* board.rest.runtimeReset({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-runtime-reset') },
          })
          expect(resetRes.clearedLease).toBe(true)

          const finalView = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(finalView.firstmateLease).toBeUndefined()
          expect(finalView.mates.length).toBe(0)
          expect(
            Array.some(
              finalView.inbox,
              i => i._tag === 'NoticeUnacked' && i.kind === 'cleanup_failed',
            ),
          ).toBe(true)
        }),
      ))
  })
})
