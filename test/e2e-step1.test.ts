import type { PiCustomMessage, PiSendMessageOptions, PiWakeHost } from '@/hosts/pi/wake-consumer'
import type { ManagedLifecyclePort } from '@/wake/ports'
import type { AnchorRuntimePaths, AnchorSseEvent, ManagedCliHandle, WakeJob } from '@/wire'
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from 'node:http'
import { NodeServices } from '@effect/platform-node'
import { describe, expect, it } from '@effect/vitest'
import {
  Array,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Schema,
  Scope,
  Stream,
  String,
} from 'effect'
import { Reactivity } from 'effect/reactivity'
import { makeAnchorDaemonLayer } from '@/daemon/server'
import { runAnchorCliWith } from '@/hosts/cli/commands'
import {
  ANCHOR_WAKE_CUSTOM_TYPE,
  deliverWakeToPiHost,
  hydrateSeenWakeKeys,
  runPiWakeSubscription,
} from '@/hosts/pi/wake-consumer'
import { openWorkspaceStore } from '@/storage/store'
import {
  AnchorPathsEnvLayer,
  AuditSeq,
  ContinuitySummary,
  Fault,
  Generation,
  makeScopedAnchorUdsClient,
  MateId,
  MAX_TEXT_UTF8_BYTES,
  Nat,
  OpId,
  Text,
  TrackId,
  WakeId,
  WorkspaceId,
} from '@/wire'

const decodeWs = Schema.decodeEffect(WorkspaceId)
const decodeMateId = Schema.decodeEffect(MateId)
const decodeTrackId = Schema.decodeEffect(TrackId)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeText = Schema.decodeEffect(Text)
const decodeContinuity = Schema.decodeEffect(ContinuitySummary)
const decodeWakeId = Schema.decodeEffect(WakeId)
const decodeGen = Schema.decodeEffect(Generation)
const decodeAuditSeq = Schema.decodeEffect(AuditSeq)
const decodeNat = Schema.decodeEffect(Nat)

interface RecordedPiCall {
  readonly message: PiCustomMessage
  readonly options: PiSendMessageOptions | undefined
}

function createFakePiHost(initialEntries: Array<unknown> = []) {
  const entries: Array<unknown> = [...initialEntries]
  const sentMessages: Array<RecordedPiCall> = []
  let sendUserMessageCalls = 0

  const host: PiWakeHost & {
    readonly sendUserMessage: () => void
    readonly entries: ReadonlyArray<unknown>
    readonly sentMessages: ReadonlyArray<RecordedPiCall>
    readonly sendUserMessageCalls: () => number
  } = {
    appendEntry: (customType, data) => {
      entries.push({ type: 'custom', customType, data })
    },
    sendMessage: (message, options) => {
      sentMessages.push({ message, options })
    },
    getSessionEntries: () => entries,
    sendUserMessage: () => {
      sendUserMessageCalls += 1
    },
    entries,
    sentMessages,
    sendUserMessageCalls: () => sendUserMessageCalls,
  }
  return host
}

function createStubLifecyclePort(sessionFiles: ReadonlyArray<string>) {
  let nextIdx = 0
  const released: Array<ManagedCliHandle> = []
  const port: ManagedLifecyclePort = {
    prepare: () =>
      Effect.gen(function* () {
        const raw = sessionFiles[nextIdx] ?? `/tmp/pi-fallback-${nextIdx}.jsonl`
        nextIdx += 1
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
      Effect.sync(() => {
        released.push(handle)
      }),
  }
  return { port, released } as const
}

const E2eEnvLayer = Layer.mergeAll(NodeServices.layer, AnchorPathsEnvLayer, Reactivity.layer)

describe('step 1 minimal Mate vertical path and fault acceptance over real UDS + WAL', () => {
  it.layer(E2eEnvLayer)('end-to-end UDS daemon, 0-Track Mate continuity handover, one-step temp Mate+Track, Pi dedup, and CLI guardrails', (it) => {
    it.effect('verifies 0-Track standing Mate continuity across handover AND one-step temp Mate+Track fault acceptance', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path

          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-e2e-s1-' })
          const runtimeDir = path.join(sandbox, 'runtime')
          const paths: AnchorRuntimePaths = {
            runtimeDir,
            socketPath: path.join(runtimeDir, 'anchor.sock'),
            lockPath: path.join(runtimeDir, 'daemon.lock'),
            workspacesFile: path.join(runtimeDir, 'workspaces.json'),
          }
          const wsRoot = path.join(sandbox, '中文项目', 'ws-alpha')
          const uninitRoot = path.join(sandbox, 'ws-uninit')

          yield* fs.makeDirectory(path.join(wsRoot, '.anchor'), { recursive: true })
          yield* fs.makeDirectory(uninitRoot, { recursive: true })
          const wsId = yield* decodeWs('ws-alpha')
          const wsBetaId = yield* decodeWs('ws-beta')
          yield* fs.writeFileString(
            path.join(wsRoot, '.anchor', 'config.json'),
            `{"workspaceId":"${wsId}"}`,
          )

          const tutorG1Session = path.join(sandbox, 'pi-tutor-g1.jsonl')
          const tutorG2Session = path.join(sandbox, 'pi-tutor-g2.jsonl')
          const g1SessionPath = path.join(sandbox, 'pi-g1.jsonl')
          const abortedSessionPath = path.join(sandbox, 'pi-aborted.jsonl')
          const g2SessionPath = path.join(sandbox, 'pi-g2.jsonl')
          const g3SessionPath = path.join(sandbox, 'pi-g3.jsonl')
          const lifecycle = createStubLifecyclePort([
            tutorG1Session,
            tutorG2Session,
            g1SessionPath,
            g1SessionPath,
            abortedSessionPath,
            g1SessionPath,
            g2SessionPath,
            g3SessionPath,
          ])

          const daemonScope1 = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope1, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({ paths, lifecyclePort: lifecycle.port }),
            daemonScope1,
          )

          const sockStat = yield* fs.stat(paths.socketPath)
          expect(sockStat.mode & 0o777).toBe(0o600)

          const duplicateDaemonExit = yield* Layer.build(
            makeAnchorDaemonLayer({ paths, lifecyclePort: lifecycle.port }),
          ).pipe(Effect.scoped, Effect.exit)
          expect(duplicateDaemonExit._tag).toBe('Failure')

          const boardClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Board' },
          })
          const anonClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
          })

          const status = yield* anonClient.rest.status()
          expect(status.ok).toBe(true)
          expect(status.socketPath).toBe(paths.socketPath)

          const uninitOpenExit = yield* anonClient.rest
            .workspaceOpen({
              payload: { rootPath: yield* decodeText(uninitRoot) },
            })
            .pipe(Effect.exit)
          expect(uninitOpenExit._tag).toBe('Failure')

          const unopenedViewExit = yield* anonClient.rest
            .view({
              params: { workspaceId: wsId },
            })
            .pipe(Effect.exit)
          expect(unopenedViewExit._tag).toBe('Failure')

          const openedWs = yield* anonClient.rest.workspaceOpen({
            payload: { rootPath: yield* decodeText(wsRoot) },
          })
          expect(openedWs.workspaceId).toBe(wsId)

          // Part A: 0-Track standing Mate (dispatch -> update own continuity -> handover preserves continuity)
          const tutorMateId = yield* decodeMateId('energy-tutor')
          const createdTutor = yield* boardClient.rest.mateCreate({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-tutor-create'),
              mateId: tutorMateId,
              mandate: yield* decodeText('Teach energy power domain concepts'),
              standing: true,
              continuity: {
                summary: yield* decodeContinuity('Lesson 1 completed: gppd_idnr and plant capacity'),
                refs: [yield* decodeText('study/energy/PROGRESS.md')],
              },
            },
          })
          expect(createdTutor.mate.standing).toBe(true)

          const tutorDispatched = yield* boardClient.rest.assignmentDispatch({
            params: { workspaceId: wsId, mateId: tutorMateId },
            payload: {
              opId: yield* decodeOpId('op-tutor-dispatch'),
              instruction: yield* decodeText('Continue Lesson 2 from MW/MWh to A03 storage'),
            },
          })
          const tutorGen1 = tutorDispatched.assignment.generation
          expect(tutorDispatched.contextPack.track).toBeUndefined()
          expect(tutorDispatched.wake.message).toContain('Lesson 1 completed')
          expect(tutorDispatched.wake.message).toContain('study/energy/PROGRESS.md')
          expect(
            String.startsWith(`-w ${wsId} --mate ${tutorMateId} --gen ${tutorGen1}\n`)(
              tutorDispatched.wake.message,
            ),
          ).toBe(true)

          const tutorClient1 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId: tutorMateId, generation: tutorGen1 },
          })

          // Mate can update its own continuity memory...
          const updatedTutor = yield* tutorClient1.rest.mateUpdate({
            params: { workspaceId: wsId, mateId: tutorMateId },
            payload: {
              opId: yield* decodeOpId('op-tutor-cont-1'),
              continuity: {
                summary: yield* decodeContinuity('Lesson 2 aligned MW vs MWh; ready for A03'),
                refs: [yield* decodeText('study/energy/PROGRESS.md')],
              },
            },
          })
          expect(updatedTutor.mate.continuity?.summary).toContain('Lesson 2 aligned MW vs MWh')

          // ...but Mate cannot rewrite its own mandate or standing delegation
          const forbiddenSelfMandate = yield* tutorClient1.rest
            .mateUpdate({
              params: { workspaceId: wsId, mateId: tutorMateId },
              payload: {
                opId: yield* decodeOpId('op-tutor-forbidden-mandate'),
                mandate: yield* decodeText('Self-expanded mandate'),
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(forbiddenSelfMandate)).toBe(true)
          if (Result.isFailure(forbiddenSelfMandate) && forbiddenSelfMandate.failure._tag === 'Fault')
            expect(forbiddenSelfMandate.failure.code).toBe('FORBIDDEN')

          // Handover 0-Track standing Mate to new harness/session carries updated continuity
          const tutorHandedOver = yield* boardClient.rest.assignmentHandover({
            params: { workspaceId: wsId, mateId: tutorMateId },
            payload: {
              opId: yield* decodeOpId('op-tutor-handover'),
              expectedGeneration: tutorGen1,
              instruction: yield* decodeText('Resume Lesson 2 on new model/harness'),
              target: { _tag: 'Managed' },
            },
          })
          expect(tutorHandedOver.wake.message).toContain('Lesson 2 aligned MW vs MWh')

          const tutorShown = yield* anonClient.rest.mateShow({
            params: { workspaceId: wsId, mateId: tutorMateId },
          })
          expect(tutorShown.activeTrack).toBeUndefined()
          expect(tutorShown.mate.continuity?.summary).toContain('Lesson 2 aligned MW vs MWh')
          expect(tutorShown.assignment?.generation).toBe(tutorHandedOver.assignment.generation)

          // Part B: One-step temp Mate+Track + one-active-track enforcement + Pi fault acceptance
          const trackId = yield* decodeTrackId('track-v2')
          const mateId = yield* decodeMateId('track-v2')
          const track2Id = yield* decodeTrackId('track-dup-session')
          const mate2Id = yield* decodeMateId('track-dup-session')

          const openedTrack = yield* boardClient.rest.trackOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-open-1'),
              trackId,
              title: yield* decodeText('Anchor v2 Step 1'),
            },
          })
          expect(openedTrack.track.trackId).toBe(trackId)
          expect(openedTrack.mate.mateId).toBe(mateId)
          expect(openedTrack.mate.standing).toBe(false)

          // Enforces at most 1 active Track per Mate
          const secondActiveOnSameMate = yield* boardClient.rest
            .trackOpen({
              params: { workspaceId: wsId },
              payload: {
                opId: yield* decodeOpId('op-open-second-same-mate'),
                trackId: yield* decodeTrackId('track-v2-extra'),
                mateId,
                title: yield* decodeText('Should fail: mate already has active track'),
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(secondActiveOnSameMate)).toBe(true)
          if (Result.isFailure(secondActiveOnSameMate) && secondActiveOnSameMate.failure._tag === 'Fault')
            expect(secondActiveOnSameMate.failure.code).toBe('CONFLICT')

          yield* boardClient.rest.trackOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-open-2'),
              trackId: track2Id,
              title: yield* decodeText('Conflicting Session Track'),
            },
          })

          const dispatched = yield* boardClient.rest.assignmentDispatch({
            params: { workspaceId: wsId, mateId },
            payload: {
              opId: yield* decodeOpId('op-dispatch-1'),
              instruction: yield* decodeText('Build vertical path and report progress'),
            },
          })
          const gen1 = dispatched.assignment.generation
          const wake1Id = dispatched.wake.wakeId
          expect(dispatched.wake.status._tag).toBe('Queued')
          expect(
            String.startsWith(`-w ${wsId} --mate ${mateId} --gen ${gen1} --track ${trackId}\n`)(
              dispatched.wake.message,
            ),
          ).toBe(true)

          // Cross-mate duplicate session fails WITHOUT releasing live handle of mate1
          const dupSessionDispatchExit = yield* boardClient.rest
            .assignmentDispatch({
              params: { workspaceId: wsId, mateId: mate2Id },
              payload: {
                opId: yield* decodeOpId('op-dispatch-dup-session'),
                instruction: yield* decodeText('Should fail without releasing mate1 live handle'),
              },
            })
            .pipe(Effect.exit)
          expect(dupSessionDispatchExit._tag).toBe('Failure')
          expect(lifecycle.released.length).toBe(0)

          // Over-budget dispatch releases its own newly prepared handle
          const overBudgetDispatchExit = yield* boardClient.rest
            .assignmentDispatch({
              params: { workspaceId: wsId, mateId: mate2Id },
              payload: {
                opId: yield* decodeOpId('op-dispatch-overbudget'),
                instruction: yield* decodeText(String.repeat(MAX_TEXT_UTF8_BYTES)('X')),
              },
            })
            .pipe(Effect.exit)
          expect(overBudgetDispatchExit._tag).toBe('Failure')
          expect(lifecycle.released.length).toBe(1)

          // Same-mate rolled-back handover reusing live session does NOT release active handle
          const sameMateRollbackHandoverExit = yield* boardClient.rest
            .assignmentHandover({
              params: { workspaceId: wsId, mateId },
              payload: {
                opId: yield* decodeOpId('op-handover-reuse-rollback'),
                expectedGeneration: gen1,
                instruction: yield* decodeText(String.repeat(MAX_TEXT_UTF8_BYTES)('Y')),
                target: { _tag: 'Managed' },
              },
            })
            .pipe(Effect.exit)
          expect(sameMateRollbackHandoverExit._tag).toBe('Failure')
          expect(lifecycle.released.length).toBe(1)

          const unauthorizedMateSseExit = yield* anonClient.events
            .subscribe({
              params: { workspaceId: wsId },
              query: { role: 'mate', mateId, generation: gen1 },
            })
            .pipe(
              Effect.flatMap(stream => Stream.runDrain(stream)),
              Effect.exit,
            )
          expect(unauthorizedMateSseExit._tag).toBe('Failure')

          const mate1NoSessionClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId, generation: gen1 },
          })
          const missingSessionMateSseExit = yield* mate1NoSessionClient.events
            .subscribe({
              params: { workspaceId: wsId },
              query: { role: 'mate', mateId, generation: gen1 },
            })
            .pipe(
              Effect.flatMap(stream => Stream.runDrain(stream)),
              Effect.exit,
            )
          expect(missingSessionMateSseExit._tag).toBe('Failure')

          const piHost1 = createFakePiHost()
          const injected1 = yield* Deferred.make<void>()
          const disconnectBeforeAck = yield* Deferred.make<void>()

          const piFiber1 = yield* runPiWakeSubscription({
            socketPath: paths.socketPath,
            workspaceId: wsId,
            mateId,
            generation: gen1,
            sessionFile: yield* decodeText(g1SessionPath),
            host: piHost1,
            onWakeInjected: job =>
              Effect.sync(() => {
                expect(job.wakeId).toBe(wake1Id)
                expect(job.status._tag).toBe('Sending')
              }).pipe(Effect.andThen(Deferred.succeed(injected1, undefined))),
            beforeAck: () =>
              Deferred.succeed(disconnectBeforeAck, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    Fault.make({ code: 'UNAVAILABLE', message: 'simulated disconnect before wake.done' }),
                  ),
                ),
              ),
          }).pipe(Effect.exit, Effect.forkChild)

          yield* Deferred.await(injected1)
          yield* Deferred.await(disconnectBeforeAck)
          yield* Fiber.join(piFiber1)

          expect(piHost1.sentMessages.length).toBe(1)
          expect(piHost1.sendUserMessageCalls()).toBe(0)
          expect(piHost1.sentMessages[0]?.message.customType).toBe(ANCHOR_WAKE_CUSTOM_TYPE)
          expect(piHost1.sentMessages[0]?.options).toEqual({
            triggerTurn: true,
            deliverAs: 'followUp',
          })
          expect(piHost1.entries.length).toBe(1)

          const viewAfterDrop = yield* anonClient.rest.view({
            params: { workspaceId: wsId },
          })
          const mate1AfterDrop = Array.findFirst(viewAfterDrop.mates, m => m.mate.mateId === mateId)
          const firstMateWakes = Option.isSome(mate1AfterDrop)
            ? mate1AfterDrop.value.wakes
            : []
          const wake1AfterDrop = Array.findFirst(firstMateWakes, w => w.wakeId === wake1Id)
          expect(Option.isSome(wake1AfterDrop)).toBe(true)
          if (Option.isSome(wake1AfterDrop))
            expect(wake1AfterDrop.value.status._tag).toBe('UnknownCheck')

          const piHost1Reloaded = createFakePiHost([...piHost1.entries])
          const reconnected1 = yield* Deferred.make<void>()
          const piReconnectFiber = yield* runPiWakeSubscription({
            socketPath: paths.socketPath,
            workspaceId: wsId,
            mateId,
            generation: gen1,
            sessionFile: yield* decodeText(g1SessionPath),
            host: piHost1Reloaded,
            onConnected: () => Deferred.succeed(reconnected1, undefined).pipe(Effect.as(undefined)),
          }).pipe(Effect.exit, Effect.forkChild)

          yield* Deferred.await(reconnected1)
          yield* Effect.yieldNow

          let dupAckCount = 0
          const reloadedSeen = hydrateSeenWakeKeys(piHost1Reloaded.getSessionEntries())
          const duplicateInjected = yield* deliverWakeToPiHost({
            host: piHost1Reloaded,
            seen: reloadedSeen,
            workspaceId: wsId,
            mateId,
            generation: gen1,
            job: dispatched.wake,
            ackWakeDone: () =>
              Effect.sync(() => {
                dupAckCount += 1
              }),
          })
          expect(duplicateInjected).toBe(false)
          expect(piHost1Reloaded.sentMessages.length).toBe(0)
          expect(dupAckCount).toBe(1)

          let otherWsAckCount = 0
          const otherWsInjected = yield* deliverWakeToPiHost({
            host: piHost1Reloaded,
            seen: reloadedSeen,
            workspaceId: wsBetaId,
            mateId,
            generation: gen1,
            job: dispatched.wake,
            ackWakeDone: () =>
              Effect.sync(() => {
                otherWsAckCount += 1
              }),
          })
          expect(otherWsInjected).toBe(true)
          expect(piHost1Reloaded.sentMessages.length).toBe(1)
          expect(otherWsAckCount).toBe(1)

          const mate1Client = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId, generation: gen1 },
          })

          const summaryOp1 = yield* decodeOpId('op-summary-g1')
          const summaryG1 = yield* decodeText('g1 completed WAL verification')
          yield* mate1Client.rest.trackSummary({
            params: { workspaceId: wsId, trackId },
            payload: { opId: summaryOp1, summary: summaryG1 },
          })

          const revBeforeAbsentDone = (yield* boardClient.rest.view({
            params: { workspaceId: wsId },
          })).revision
          const absentDone = yield* boardClient.rest.wakeDone({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-absent-wake'),
              wakeId: yield* decodeWakeId('wake-never-existed'),
            },
          })
          expect(absentDone.cleared).toBe(false)
          expect(absentDone.revision).toBe(revBeforeAbsentDone)
          const revAfterAbsentDone = (yield* boardClient.rest.view({
            params: { workspaceId: wsId },
          })).revision
          expect(revAfterAbsentDone).toBe(revBeforeAbsentDone)

          yield* Fiber.interrupt(piReconnectFiber)
          yield* Scope.close(daemonScope1, Exit.void)

          const crashedWakeId = yield* decodeWakeId('wake-crashed-sending')
          yield* Effect.scoped(
            Effect.gen(function* () {
              const directStore = yield* openWorkspaceStore({
                workspaceId: wsId,
                dbPath: path.join(wsRoot, '.anchor', 'anchor.sqlite'),
              })
              const crashedWake: WakeJob = {
                wakeId: crashedWakeId,
                target: { _tag: 'Mate', mateId: mate2Id, generation: yield* decodeGen(1) },
                cause: { _tag: 'Boot', auditSeq: yield* decodeAuditSeq(1) },
                message: yield* decodeText('in-flight before SIGKILL'),
                urgent: false,
                status: { _tag: 'Sending', claimedAt: yield* decodeNat(99) },
              }
              yield* directStore.withWriteTx(directStore.insertWake(crashedWake))
            }),
          )

          const daemonScope2 = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope2, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({ paths, lifecyclePort: lifecycle.port }),
            daemonScope2,
          )

          const boardClient2 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Board' },
          })

          const viewAfterRestart = yield* boardClient2.rest.view({
            params: { workspaceId: wsId },
          })
          const mate2View = Array.findFirst(viewAfterRestart.mates, m => m.mate.mateId === mate2Id)
          expect(Option.isSome(mate2View)).toBe(true)
          if (Option.isSome(mate2View)) {
            const crashedRow = Array.findFirst(mate2View.value.wakes, w => w.wakeId === crashedWakeId)
            expect(Option.isSome(crashedRow)).toBe(true)
            if (Option.isSome(crashedRow)) {
              expect(crashedRow.value.status._tag).toBe('UnknownCheck')
              if (crashedRow.value.status._tag === 'UnknownCheck')
                expect(crashedRow.value.status.reason).toBe('daemon_restarted_while_sending')
            }
          }

          const g1LiveConnected = yield* Deferred.make<void>()
          const g1LiveSseFiber = yield* runPiWakeSubscription({
            socketPath: paths.socketPath,
            workspaceId: wsId,
            mateId,
            generation: gen1,
            sessionFile: yield* decodeText(g1SessionPath),
            host: createFakePiHost([...piHost1.entries]),
            onConnected: () => Deferred.succeed(g1LiveConnected, undefined).pipe(Effect.as(undefined)),
          }).pipe(Effect.result, Effect.forkChild)
          yield* Deferred.await(g1LiveConnected)

          const mate1ClientAfterRestart = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId, generation: gen1 },
          })

          const handedOverToG2 = yield* boardClient2.rest.assignmentHandover({
            params: { workspaceId: wsId, mateId },
            payload: {
              opId: yield* decodeOpId('op-handover-g2'),
              expectedGeneration: gen1,
              instruction: yield* decodeText('Take over temporarily as g2'),
              target: { _tag: 'Managed' },
            },
          })
          const gen2 = handedOverToG2.assignment.generation
          expect(gen2).toBeGreaterThan(gen1)

          const g1SseEnd = yield* Fiber.join(g1LiveSseFiber)
          expect(Result.isFailure(g1SseEnd)).toBe(true)
          if (Result.isFailure(g1SseEnd))
            expect(g1SseEnd.failure.code).toBe('STALE_GENERATION')

          const handedOverToG3 = yield* boardClient2.rest.assignmentHandover({
            params: { workspaceId: wsId, mateId },
            payload: {
              opId: yield* decodeOpId('op-handover-g3'),
              expectedGeneration: gen2,
              instruction: yield* decodeText('Take over and finish Step 1 as g3'),
              target: { _tag: 'Managed' },
            },
          })
          const gen3 = handedOverToG3.assignment.generation
          expect(gen3).toBeGreaterThan(gen2)

          const staleSummaryResult = yield* mate1ClientAfterRestart.rest
            .trackSummary({
              params: { workspaceId: wsId, trackId },
              payload: {
                opId: yield* decodeOpId('op-stale-summary'),
                summary: yield* decodeText('stale g1 overwrite attempt'),
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(staleSummaryResult)).toBe(true)
          if (Result.isFailure(staleSummaryResult)) {
            expect(staleSummaryResult.failure._tag).toBe('Fault')
            if (staleSummaryResult.failure._tag === 'Fault')
              expect(staleSummaryResult.failure.code).toBe('STALE_GENERATION')
          }

          const staleDeletedWakeDone = yield* mate1ClientAfterRestart.rest
            .wakeDone({
              params: { workspaceId: wsId },
              payload: {
                opId: yield* decodeOpId('op-stale-deleted-wake-done'),
                wakeId: wake1Id,
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(staleDeletedWakeDone)).toBe(true)
          if (Result.isFailure(staleDeletedWakeDone)) {
            expect(staleDeletedWakeDone.failure._tag).toBe('Fault')
            if (staleDeletedWakeDone.failure._tag === 'Fault')
              expect(staleDeletedWakeDone.failure.code).toBe('STALE_GENERATION')
          }

          const mate3Client = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId, generation: gen3 },
          })
          const crossCallerIdempResult = yield* mate3Client.rest
            .trackSummary({
              params: { workspaceId: wsId, trackId },
              payload: { opId: summaryOp1, summary: summaryG1 },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(crossCallerIdempResult)).toBe(true)
          if (Result.isFailure(crossCallerIdempResult)) {
            expect(crossCallerIdempResult.failure._tag).toBe('Fault')
            if (crossCallerIdempResult.failure._tag === 'Fault')
              expect(crossCallerIdempResult.failure.code).toBe('IDEMPOTENCY_MISMATCH')
          }

          const piHost3 = createFakePiHost()
          const injected3 = yield* Deferred.make<void>()
          const boardInvalidated = yield* Deferred.make<AnchorSseEvent>()

          const boardSseClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Board' },
          })

          const boardConnected = yield* Deferred.make<void>()
          const boardSseStream = yield* boardSseClient.events.subscribe({
            params: { workspaceId: wsId },
            query: { role: 'board' },
          })
          const boardSseFiber = yield* Stream.runForEach(boardSseStream, ev =>
            ev._tag === 'Connected'
              ? Deferred.succeed(boardConnected, undefined).pipe(Effect.as(undefined))
              : ev._tag === 'Invalidated'
                ? Deferred.succeed(boardInvalidated, ev).pipe(Effect.as(undefined))
                : Effect.void).pipe(Effect.exit, Effect.forkChild)
          yield* Deferred.await(boardConnected)

          const piFiber3 = yield* runPiWakeSubscription({
            socketPath: paths.socketPath,
            workspaceId: wsId,
            mateId,
            generation: gen3,
            sessionFile: yield* decodeText(g3SessionPath),
            host: piHost3,
            onWakeInjected: () => Deferred.succeed(injected3, undefined).pipe(Effect.as(undefined)),
          }).pipe(Effect.exit, Effect.forkChild)

          yield* Deferred.await(injected3)
          expect(piHost3.sentMessages.length).toBe(1)
          const g3Content = piHost3.sentMessages[0]?.message.content ?? ''
          expect(g3Content).toContain('transport="host-system"')
          expect(g3Content).toContain(`<body>\n-w ${wsId} --mate ${mateId} --gen ${gen3} --track ${trackId}\n`)
          expect(g3Content).toContain('g1 completed WAL verification')
          expect(g3Content).toContain(wake1Id)
          expect(g3Content).toContain('UnknownCheck')

          const invalidationEvent = yield* Deferred.await(boardInvalidated)
          expect(invalidationEvent._tag).toBe('Invalidated')

          const cliEnvProvider = ConfigProvider.fromEnv({
            env: {
              HOME: sandbox,
              ANCHOR_RUNTIME: runtimeDir,
            },
          })

          yield* runAnchorCliWith(['daemon', 'status'], { isTty: false }).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, cliEnvProvider),
          )

          yield* runAnchorCliWith(
            [
              'view',
              '-w',
              wsId,
              '--workspace-root',
              wsRoot,
            ],
            { isTty: false },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, cliEnvProvider))

          yield* runAnchorCliWith(
            [
              'mate',
              'show',
              tutorMateId,
              '-w',
              wsId,
            ],
            { isTty: false },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, cliEnvProvider))

          const nonTtyBoardExit = yield* runAnchorCliWith(
            [
              'track',
              'open',
              '-w',
              wsId,
              'track-non-tty',
              '--title',
              'Nope',
              '--board',
            ],
            { isTty: false },
          ).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, cliEnvProvider),
            Effect.exit,
          )
          expect(nonTtyBoardExit._tag).toBe('Failure')

          const anonWriteExit = yield* runAnchorCliWith(
            [
              'track',
              'summary',
              '-w',
              wsId,
              trackId,
              'anonymous write',
            ],
            { isTty: true },
          ).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, cliEnvProvider),
            Effect.exit,
          )
          expect(anonWriteExit._tag).toBe('Failure')

          yield* runAnchorCliWith(
            [
              'notice',
              'emit',
              '-w',
              wsId,
              '--notice-id',
              'notice-cli-1',
              '--kind',
              'background_exit',
              '--summary',
              'Offline check finished',
              '--evidence',
              'exit=0',
            ],
            { isTty: false },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, cliEnvProvider))

          yield* runAnchorCliWith(
            [
              'track',
              'summary',
              '-w',
              wsId,
              trackId,
              'g3 confirmed via CLI',
              '--mate',
              mateId,
              '--gen',
              `${gen3}`,
            ],
            { isTty: false },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, cliEnvProvider))

          yield* runAnchorCliWith(
            [
              'mate',
              'update',
              mateId,
              '-w',
              wsId,
              '--continuity',
              'Step 1 base refactored to Mate anchor',
              '--ref',
              'task/anchor-v2/spec.md',
              '--gen',
              `${gen3}`,
            ],
            { isTty: false },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, cliEnvProvider))

          const finalView = yield* boardClient2.rest.view({
            params: { workspaceId: wsId },
          })
          const finalMateOpt = Array.findFirst(finalView.mates, m => m.mate.mateId === mateId)
          expect(Option.isSome(finalMateOpt)).toBe(true)
          if (Option.isSome(finalMateOpt)) {
            expect(finalMateOpt.value.activeTrack?.summary).toBe('g3 confirmed via CLI')
            expect(finalMateOpt.value.mate.continuity?.summary).toBe('Step 1 base refactored to Mate anchor')
            expect(finalMateOpt.value.assignment?.generation).toBe(gen3)
            expect(finalMateOpt.value.wakes.length).toBe(0)
          }
          expect(finalView.notices.length).toBe(1)

          yield* Fiber.interrupt(piFiber3)
          yield* Fiber.interrupt(boardSseFiber)
        }),
      ))
  })

  it.layer(E2eEnvLayer, { excludeTestServices: true })('live SSE auto-reconnect on abrupt socket reset', (it) => {
    it.effect('auto-reconnects Pi SSE subscription after abrupt mid-stream socket reset (ECONNRESET)', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-sse-reset-' })
          const sockPath = path.join(sandbox, 'reset.sock')
          const wsId = yield* decodeWs('ws-reset')
          const mateId = yield* decodeMateId('mate-reset')
          const gen1 = yield* decodeGen(1)
          const sessionFile = yield* decodeText(path.join(sandbox, 'pi-reset.jsonl'))

          const firstConnected = yield* Deferred.make<void>()
          const reconnected = yield* Deferred.make<void>()
          let connectionCount = 0
          let firstSocket: { destroy: () => void } | undefined

          const server = createServer((req, res) => {
            connectionCount += 1
            if (connectionCount === 1)
              firstSocket = req.socket
            res.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
            })
            res.write(`data: {"_tag":"Connected","workspaceId":"${wsId}","revision":0}\n\n`)
          })

          yield* Effect.acquireRelease(
            Effect.callback<void, Fault>((resume) => {
              server.once('error', err =>
                resume(Effect.fail(Fault.make({ code: 'INTERNAL', message: err.message }))))
              server.listen(sockPath, () => resume(Effect.void))
            }),
            () =>
              Effect.callback<void>((resume) => {
                server.closeAllConnections()
                server.close(() => resume(Effect.void))
              }),
          )

          let connectedEvents = 0
          const subFiber = yield* runPiWakeSubscription({
            socketPath: sockPath,
            workspaceId: wsId,
            mateId,
            generation: gen1,
            sessionFile,
            autoReconnect: true,
            host: createFakePiHost(),
            onConnected: () =>
              Effect.suspend(() => {
                connectedEvents += 1
                if (connectedEvents === 1)
                  return Deferred.succeed(firstConnected, undefined).pipe(Effect.as(undefined))
                return Deferred.succeed(reconnected, undefined).pipe(Effect.as(undefined))
              }),
          }).pipe(Effect.exit, Effect.forkChild)

          yield* Deferred.await(firstConnected)
          firstSocket?.destroy()
          yield* Deferred.await(reconnected)
          expect(connectionCount).toBeGreaterThanOrEqual(2)
          expect(connectedEvents).toBeGreaterThanOrEqual(2)
          yield* Fiber.interrupt(subFiber)
        }),
      ))
  })
})
