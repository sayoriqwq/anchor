import type { ManagedLifecyclePort } from '@/wake/ports'
import type { AnchorRuntimePaths, AnchorSseEvent, WakeJob } from '@/wire'
import { NodeServices } from '@effect/platform-node'
import { describe, expect, it } from '@effect/vitest'
import {
  Array,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Result,
  Schema,
  Scope,
  Stream,
} from 'effect'
import { Reactivity } from 'effect/reactivity'
import { makeAnchorDaemonLayer } from '@/daemon/server'
import {
  AnchorPathsEnvLayer,
  AskId,
  CoordId,
  Fault,
  FollowupId,
  Id,
  makeScopedAnchorUdsClient,
  MateId,
  OpId,
  Text,
  TrackId,
  WorkspaceId,
} from '@/wire'

const decodeWs = Schema.decodeEffect(WorkspaceId)
const decodeMateId = Schema.decodeEffect(MateId)
const decodeTrackId = Schema.decodeEffect(TrackId)
const decodeAskId = Schema.decodeEffect(AskId)
const decodeFollowupId = Schema.decodeEffect(FollowupId)
const decodeCoordId = Schema.decodeEffect(CoordId)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeId = Schema.decodeEffect(Id)
const decodeText = Schema.decodeEffect(Text)

function createStubLifecyclePort(sessionFiles: ReadonlyArray<string>): ManagedLifecyclePort {
  let idx = 0
  return {
    prepare: () =>
      Effect.gen(function* () {
        const raw = sessionFiles[idx] ?? `/tmp/s2-pi-${idx}.jsonl`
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
    release: () => Effect.void,
  }
}

const E2eEnvLayer = Layer.mergeAll(NodeServices.layer, AnchorPathsEnvLayer, Reactivity.layer)

describe('step 2 Firstmate single-active lease, ask/followup, coord, vertical wake, and derived inbox/waiting', () => {
  it.layer(E2eEnvLayer)('runs full Step 2 vertical acceptance over real UDS + WAL SQLite', (it) => {
    it.effect('verifies Firstmate lease yield/takeover, trackless Ask, 3-entry replies, handover followup continuity, coord routing, and peer rejection', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-e2e-s2-' })
          const runtimeDir = path.join(sandbox, 'runtime')
          const paths: AnchorRuntimePaths = {
            runtimeDir,
            socketPath: path.join(runtimeDir, 'anchor.sock'),
            lockPath: path.join(runtimeDir, 'daemon.lock'),
            workspacesFile: path.join(runtimeDir, 'workspaces.json'),
          }
          const wsRoot = path.join(sandbox, 'ws-step2')
          yield* fs.makeDirectory(path.join(wsRoot, '.anchor'), { recursive: true })
          const wsId = yield* decodeWs('ws-step2')
          yield* fs.writeFileString(
            path.join(wsRoot, '.anchor', 'config.json'),
            `{"workspaceId":"${wsId}"}`,
          )

          const s1 = path.join(sandbox, 'm1-g1.jsonl')
          const s2 = path.join(sandbox, 'm2-g1.jsonl')
          const s1Handover = path.join(sandbox, 'm1-g2.jsonl')

          const daemonScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({
              paths,
              lifecyclePort: createStubLifecyclePort([s1, s2, s1Handover]),
            }),
            daemonScope,
          )

          const board = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Board' },
          })
          yield* board.rest.workspaceOpen({
            payload: { rootPath: yield* decodeText(wsRoot) },
          })

          // 1. Firstmate single-active lease: acquire -> second holder passive yield -> explicit takeover invalidates old gen
          const lease1 = yield* board.rest.leaseAcquire({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-lease-1'),
              holderId: yield* decodeText('fm-holder-a'),
            },
          })
          expect(lease1.acquired).toBe(true)
          const fmGen1 = lease1.lease.leaseGen

          const passiveYield = yield* board.rest.leaseAcquire({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-lease-yield'),
              holderId: yield* decodeText('fm-holder-b'),
              takeover: false,
            },
          })
          expect(passiveYield.acquired).toBe(false)
          expect(passiveYield.yieldedTo).toBe('fm-holder-a')
          expect(passiveYield.lease.leaseGen).toBe(fmGen1)

          const fm1 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Firstmate', leaseGen: fmGen1 },
          })

          // 2. Firstmate asks BEFORE any track exists -> appears in Inbox & Waiting -> in-session reply produces ZERO self-wake & ZERO decisions
          const fmAskId = yield* decodeAskId('ask-fm-no-track')
          const fmAsk = yield* fm1.rest.askOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-fm-ask'),
              askId: fmAskId,
              question: yield* decodeText('Should we prioritize energy ETL or glossary first?'),
              options: [
                {
                  id: yield* decodeId('etl'),
                  label: yield* decodeText('Energy ETL first'),
                  tradeoff: yield* decodeText('Delays glossary updates by 1 day'),
                },
                {
                  id: yield* decodeId('glossary'),
                  label: yield* decodeText('Glossary first'),
                  tradeoff: yield* decodeText('Delays pipeline run'),
                },
              ],
            },
          })
          expect(fmAsk.ask.trackId).toBeUndefined()
          expect(fmAsk.ask.state._tag).toBe('Open')

          const viewWithFmAsk = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(Array.some(viewWithFmAsk.inbox, i => i._tag === 'AskWaitingUser' && i.askId === fmAskId)).toBe(true)
          expect(Array.some(viewWithFmAsk.waiting, w => w._tag === 'WaitingUserAnswer' && w.askId === fmAskId)).toBe(true)

          // User replies with counter-question directly in Firstmate session -> ends original Ask, zero self-wake
          const fmReply = yield* fm1.rest.askReply({
            params: { workspaceId: wsId, askId: fmAskId },
            payload: {
              opId: yield* decodeOpId('op-fm-reply'),
              expectedVersion: fmAsk.ask.version,
              quote: yield* decodeText('Which one unblocks tomorrow morning demo?'),
            },
          })
          expect(fmReply.ask.state._tag).toBe('Answered')
          expect(fmReply.wake).toBeUndefined()
          expect(fmReply.followups.length).toBe(0)

          const viewAfterFmReply = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(Array.some(viewAfterFmReply.inbox, i => i._tag === 'AskWaitingUser' && i.askId === fmAskId)).toBe(false)

          // 3. Create two Mates (one-step temp Mate+Track each) and dispatch both
          const t1 = yield* decodeTrackId('track-a')
          const m1 = yield* decodeMateId('track-a')
          const t2 = yield* decodeTrackId('track-b')
          const m2 = yield* decodeMateId('track-b')

          yield* fm1.rest.trackOpen({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-t1'), trackId: t1, title: yield* decodeText('Track A') },
          })
          yield* fm1.rest.trackOpen({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-t2'), trackId: t2, title: yield* decodeText('Track B') },
          })
          const d1 = yield* fm1.rest.assignmentDispatch({
            params: { workspaceId: wsId, mateId: m1 },
            payload: { opId: yield* decodeOpId('op-d1'), instruction: yield* decodeText('Work on Track A') },
          })
          const d2 = yield* fm1.rest.assignmentDispatch({
            params: { workspaceId: wsId, mateId: m2 },
            payload: { opId: yield* decodeOpId('op-d2'), instruction: yield* decodeText('Work on Track B') },
          })
          const mate1 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId: m1, generation: d1.assignment.generation },
          })
          const mate2 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId: m2, generation: d2.assignment.generation },
          })

          // 4. Peer Mate-to-Mate wake is HARD-REJECTED (FORBIDDEN, zero wakes enqueued)
          const peerWakeResult = yield* mate1.rest
            .wakeSend({
              params: { workspaceId: wsId },
              payload: {
                opId: yield* decodeOpId('op-peer-wake'),
                target: { _tag: 'Mate', mateId: m2 },
                agentStatement: yield* decodeText('Hey mate2, please change your API'),
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(peerWakeResult)).toBe(true)
          if (Result.isFailure(peerWakeResult) && peerWakeResult.failure._tag === 'Fault')
            expect(peerWakeResult.failure.code).toBe('FORBIDDEN')

          // 5. Mate1 opens an Ask; Mate2 CANNOT directly reply to Mate1's Ask -> must relay via coord.open to Firstmate
          const m1AskId = yield* decodeAskId('ask-m1-schema')
          const m1Ask = yield* mate1.rest.askOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-m1-ask'),
              askId: m1AskId,
              trackId: t1,
              question: yield* decodeText('Use CSV or Parquet for export?'),
            },
          })
          const crossMateReply = yield* mate2.rest
            .askReply({
              params: { workspaceId: wsId, askId: m1AskId },
              payload: {
                opId: yield* decodeOpId('op-m2-cross-reply'),
                expectedVersion: m1Ask.ask.version,
                quote: yield* decodeText('User said Parquet'),
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(crossMateReply)).toBe(true)
          if (Result.isFailure(crossMateReply) && crossMateReply.failure._tag === 'Fault')
            expect(crossMateReply.failure.code).toBe('FORBIDDEN')

          // Firstmate SSE drains CoordOpen wake when Mate2 opens a coord referencing m1AskId
          const fmConnected = yield* Deferred.make<void>()
          const fmReceivedWake = yield* Deferred.make<WakeJob>()
          const fmSseStream = yield* fm1.events.subscribe({
            params: { workspaceId: wsId },
            query: { role: 'firstmate' },
          })
          const fmSseFiber = yield* Stream.runForEach(fmSseStream, (ev: AnchorSseEvent) =>
            ev._tag === 'Connected'
              ? Deferred.succeed(fmConnected, undefined).pipe(Effect.as(undefined))
              : ev._tag === 'WakeDispatch'
                ? Deferred.succeed(fmReceivedWake, ev.job).pipe(Effect.as(undefined))
                : Effect.void).pipe(Effect.result, Effect.forkChild)
          yield* Deferred.await(fmConnected)

          const coordId = yield* decodeCoordId('coord-relay-1')
          const coordOpen = yield* mate2.rest.coordOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-coord-open'),
              coordId,
              trackId: t2,
              relatedAskId: m1AskId,
              summary: yield* decodeText('User answered Track A ask in my chat: "Use Parquet with zstd"'),
            },
          })
          expect(coordOpen.wake).toBeDefined()
          const fmWakeJob = yield* Deferred.await(fmReceivedWake)
          expect(fmWakeJob.cause._tag).toBe('CoordOpen')
          expect(fmWakeJob.message).toContain('Use Parquet with zstd')

          // Firstmate acks its own Sending wake, responds to coord, and proxies user's reply to Mate1's Ask with a Followup
          yield* fm1.rest.wakeDone({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-fm-wake-done'), wakeId: fmWakeJob.wakeId },
          })
          const coordResponded = yield* fm1.rest.coordRespond({
            params: { workspaceId: wsId, coordId },
            payload: {
              opId: yield* decodeOpId('op-coord-resp'),
              response: yield* decodeText('Recorded Parquet answer on Track A; keep going on Track B.'),
            },
          })
          expect(coordResponded.wake).toBeDefined()
          expect(coordResponded.wake?.target._tag).toBe('Mate')

          const followupId = yield* decodeFollowupId('fu-parquet')
          const m1Answered = yield* fm1.rest.askReply({
            params: { workspaceId: wsId, askId: m1AskId },
            payload: {
              opId: yield* decodeOpId('op-m1-reply-proxy'),
              expectedVersion: m1Ask.ask.version,
              quote: yield* decodeText('Use Parquet with zstd'),
              origin: yield* decodeText('relayed from track-b chat'),
              followups: [
                {
                  followupId,
                  summary: yield* decodeText('Switch export pipeline to Parquet with zstd'),
                },
              ],
            },
          })
          expect(m1Answered.wake).toBeDefined()
          expect(m1Answered.wake?.cause._tag).toBe('AskReply')
          expect(m1Answered.wake?.message).toContain('Use Parquet with zstd')
          expect(m1Answered.followups.length).toBe(1)

          // 6. Handover Mate1 BEFORE followup is resolved -> new generation ContextPack MUST carry original Ask + Reply quote + Followup!
          const handedOver = yield* fm1.rest.assignmentHandover({
            params: { workspaceId: wsId, mateId: m1 },
            payload: {
              opId: yield* decodeOpId('op-m1-handover'),
              expectedGeneration: d1.assignment.generation,
              instruction: yield* decodeText('Continue export task after handover'),
              target: { _tag: 'Managed' },
            },
          })
          expect(handedOver.contextPack.unresolvedFollowups.length).toBe(1)
          expect(handedOver.wake.message).toContain('Use CSV or Parquet for export?')
          expect(handedOver.wake.message).toContain('Use Parquet with zstd')
          expect(handedOver.wake.message).toContain(followupId)

          // New generation Mate1 marks followup in_progress then resolved
          const mate1Gen2 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId: m1, generation: handedOver.assignment.generation },
          })
          yield* mate1Gen2.rest.followupUpdate({
            params: { workspaceId: wsId, followupId },
            payload: { opId: yield* decodeOpId('op-fu-prog'), status: 'in_progress' },
          })
          yield* mate1Gen2.rest.followupUpdate({
            params: { workspaceId: wsId, followupId },
            payload: {
              opId: yield* decodeOpId('op-fu-res'),
              status: 'resolved',
              disposition: yield* decodeText('Export updated to Parquet zstd'),
            },
          })
          const viewAfterFu = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(viewAfterFu.followups.length).toBe(0)

          // 6b. ask.reopen (by owning active Mate) bumps version, rejects stale version, and succeeds with bumped version; cross-mate followup trackId rejected
          const reopenedAsk = yield* mate1Gen2.rest.askReopen({
            params: { workspaceId: wsId, askId: m1AskId },
            payload: {
              opId: yield* decodeOpId('op-ask-reopen'),
              reason: yield* decodeText('Need compression level detail too'),
            },
          })
          expect(reopenedAsk.ask.state._tag).toBe('Open')
          expect(reopenedAsk.ask.version).toBeGreaterThan(1)

          const staleVersionReply = yield* board.rest
            .askReply({
              params: { workspaceId: wsId, askId: m1AskId },
              payload: {
                opId: yield* decodeOpId('op-ask-reply-stale-v'),
                expectedVersion: 1 as typeof reopenedAsk.ask.version,
                quote: yield* decodeText('Old version attempt'),
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(staleVersionReply)).toBe(true)
          if (Result.isFailure(staleVersionReply) && staleVersionReply.failure._tag === 'Fault')
            expect(staleVersionReply.failure.code).toBe('CONFLICT')

          // Cross-mate followup trackId (m2's followup referencing m1's track) must be rejected
          const crossTrackReply = yield* board.rest
            .askReply({
              params: { workspaceId: wsId, askId: m1AskId },
              payload: {
                opId: yield* decodeOpId('op-ask-reply-cross-track'),
                expectedVersion: reopenedAsk.ask.version,
                quote: yield* decodeText('Use zstd level 3'),
                followups: [
                  {
                    followupId: yield* decodeFollowupId('fu-bad-track'),
                    owner: { _tag: 'Mate', mateId: m2 },
                    trackId: t1,
                    summary: yield* decodeText('Wrong owner for t1'),
                  },
                ],
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(crossTrackReply)).toBe(true)
          if (Result.isFailure(crossTrackReply) && crossTrackReply.failure._tag === 'Fault')
            expect(crossTrackReply.failure.code).toBe('FORBIDDEN')

          const reAnswered = yield* board.rest.askReply({
            params: { workspaceId: wsId, askId: m1AskId },
            payload: {
              opId: yield* decodeOpId('op-ask-reply-v2'),
              expectedVersion: reopenedAsk.ask.version,
              quote: yield* decodeText('Use zstd level 3'),
            },
          })
          expect(reAnswered.ask.state._tag).toBe('Answered')

          // Stale caller on absent Ask must receive STALE_GENERATION (not NOT_FOUND)
          const staleAbsentAsk = yield* mate1.rest
            .askCancel({
              params: { workspaceId: wsId, askId: yield* decodeAskId('ask-does-not-exist') },
              payload: { opId: yield* decodeOpId('op-stale-absent'), reason: yield* decodeText('stale') },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(staleAbsentAsk)).toBe(true)
          if (Result.isFailure(staleAbsentAsk) && staleAbsentAsk.failure._tag === 'Fault')
            expect(staleAbsentAsk.failure.code).toBe('STALE_GENERATION')

          // 7. Explicit vertical wake from Firstmate -> Mate1 separates userQuote and Context-Only agentStatement
          const verticalWake = yield* fm1.rest.wakeSend({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-vertical-wake'),
              target: { _tag: 'Mate', mateId: m1 },
              userQuote: yield* decodeText('Add checksum column too'),
              quoteOrigin: yield* decodeText('user in Firstmate chat'),
              agentStatement: yield* decodeText('Check existing parquet schema file first'),
              urgent: true,
            },
          })
          expect(verticalWake.wake.urgent).toBe(true)
          expect(verticalWake.wake.message).toContain('[User Quote (origin: user in Firstmate chat)]')
          expect(verticalWake.wake.message).toContain('[Context-Only · Agent Statement')

          // 8. Notice emit + notice.ack clears inbox
          const nId = yield* decodeId('notice-cleanup-1')
          const anon = yield* makeScopedAnchorUdsClient({ socketPath: paths.socketPath })
          yield* anon.rest.noticeEmit({
            params: { workspaceId: wsId },
            payload: {
              noticeId: nId,
              kind: yield* decodeText('cleanup_failed'),
              summary: yield* decodeText('Leftover tab failed to close'),
              evidence: yield* decodeText('tab-42'),
            },
          })
          const viewBeforeAck = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(Array.some(viewBeforeAck.inbox, i => i._tag === 'NoticeUnacked' && i.noticeId === nId)).toBe(true)

          const acked = yield* fm1.rest.noticeAck({
            params: { workspaceId: wsId, noticeId: nId },
            payload: { opId: yield* decodeOpId('op-notice-ack') },
          })
          expect(acked.acked).toBe(true)
          const viewAfterAck = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(Array.some(viewAfterAck.inbox, i => i._tag === 'NoticeUnacked' && i.noticeId === nId)).toBe(false)

          // 9. Explicit lease takeover terminates old Firstmate SSE and rejects stale leaseGen writes
          const lease2 = yield* board.rest.leaseAcquire({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-lease-takeover'),
              holderId: yield* decodeText('fm-holder-b'),
              takeover: true,
            },
          })
          expect(lease2.acquired).toBe(true)
          expect(lease2.previousHolderId).toBe('fm-holder-a')
          expect(lease2.lease.leaseGen).toBeGreaterThan(fmGen1)

          const fm1SseEnded = yield* Fiber.join(fmSseFiber)
          expect(Result.isFailure(fm1SseEnded)).toBe(true)

          const staleFmWrite = yield* fm1.rest
            .askOpen({
              params: { workspaceId: wsId },
              payload: {
                opId: yield* decodeOpId('op-stale-fm-ask'),
                askId: yield* decodeAskId('ask-stale-fm'),
                question: yield* decodeText('Should fail'),
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(staleFmWrite)).toBe(true)
          if (Result.isFailure(staleFmWrite) && staleFmWrite.failure._tag === 'Fault')
            expect(staleFmWrite.failure.code).toBe('STALE_GENERATION')

          // 10. Release lease -> offline Firstmate receives coord cleanly without NeedsRelay spam
          const fm2 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Firstmate', leaseGen: lease2.lease.leaseGen },
          })
          const released = yield* fm2.rest.leaseRelease({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-lease-release') },
          })
          expect(released.released).toBe(true)

          const offlineCoord = yield* mate2.rest.coordOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-coord-offline-fm'),
              coordId: yield* decodeCoordId('coord-offline'),
              summary: yield* decodeText('Waiting for next Firstmate'),
            },
          })
          expect(offlineCoord.wake).toBeUndefined()
          const viewOfflineFm = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(viewOfflineFm.firstmateWakes.length).toBe(0)
          expect(Array.some(viewOfflineFm.waiting, w => w._tag === 'WaitingFirstmateCoord' && w.coordId === 'coord-offline')).toBe(true)
        }),
      ))
  })
})
