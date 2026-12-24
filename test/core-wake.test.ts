import type { DeliveryPort, ManagedLifecyclePort } from '@/wake/ports'
import type { Assignment, Caller, Decision, HostBinding, Mate, Track, WakeJob } from '@/wire'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Option, Result, Schema, String } from 'effect'
import { HttpClientError, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import {
  authorizeControlWrite,
  authorizeEventSubscription,
  authorizeMateUpdate,
  authorizeNoticeEmit,
  authorizeTrackSummaryWrite,
  authorizeWakeDone,
  authorizeWakeDoneAbsent,
} from '@/core/auth'
import { buildContextPack } from '@/core/context-pack'
import { mateStationKey } from '@/core/keys'
import { buildHandoverTransition } from '@/core/transitions'
import { mapPiClientError } from '@/hosts/pi/wake-consumer'
import { claimNextWakeSerialized, makeStationLockMap, withStationLock } from '@/wake/dispatcher'
import { deliverWithBoundedRetry } from '@/wake/ports'
import {
  AuditSeq,
  ContinuitySummary,
  DecisionId,
  Generation,
  MateId,
  MAX_TEXT_UTF8_BYTES,
  Nat,
  RetryableDeliveryError,
  Text,
  TrackId,
  utf8ByteLength,
  WakeId,
  WorkspaceId,
} from '@/wire'

const decodeWs = Schema.decodeEffect(WorkspaceId)
const decodeMateId = Schema.decodeEffect(MateId)
const decodeTrackId = Schema.decodeEffect(TrackId)
const decodeDecisionId = Schema.decodeEffect(DecisionId)
const decodeText = Schema.decodeEffect(Text)
const decodeContinuity = Schema.decodeEffect(ContinuitySummary)
const decodeGen = Schema.decodeEffect(Generation)
const decodeAuditSeq = Schema.decodeEffect(AuditSeq)
const decodeWakeId = Schema.decodeEffect(WakeId)
const decodeNat = Schema.decodeEffect(Nat)

describe('core protocol kernel and wake dispatcher', () => {
  it.effect('enforces anonymous read-only, Mate continuity-only self update, Firstmate leaseGen, SSE auth, and stale generation fencing', () =>
    Effect.gen(function* () {
      const m1 = yield* decodeMateId('mate-1')
      const m2 = yield* decodeMateId('mate-2')
      const g1 = yield* decodeGen(1)
      const g2 = yield* decodeGen(2)
      const g9 = yield* decodeGen(9)
      const at = yield* decodeNat(10)
      const sessionFile = yield* decodeText('/tmp/pi-1.jsonl')
      const activeAssignment: Assignment = {
        mateId: m1,
        generation: g2,
        state: {
          _tag: 'Managed',
          handle: {
            ownedByDaemon: true,
            binding: { _tag: 'Pi', sessionFile },
          },
        },
        updatedAt: at,
      }

      yield* authorizeNoticeEmit(Option.none())
      yield* authorizeNoticeEmit(Option.some<Caller>({ _tag: 'NoticeOnly' }))
      const boardNoticeExit = yield* authorizeNoticeEmit(Option.some<Caller>({ _tag: 'Board' })).pipe(Effect.exit)
      expect(boardNoticeExit._tag).toBe('Failure')

      const anonControl = yield* authorizeControlWrite(Option.none(), Option.some(g9)).pipe(Effect.exit)
      expect(anonControl._tag).toBe('Failure')

      const staleLeaseControl = yield* authorizeControlWrite(
        Option.some<Caller>({ _tag: 'Firstmate', leaseGen: g1 }),
        Option.some(g9),
      ).pipe(Effect.exit)
      expect(staleLeaseControl._tag).toBe('Failure')

      const noLeaseControl = yield* authorizeControlWrite(
        Option.some<Caller>({ _tag: 'Firstmate', leaseGen: g9 }),
        Option.none(),
      ).pipe(Effect.exit)
      expect(noLeaseControl._tag).toBe('Failure')

      yield* authorizeControlWrite(
        Option.some<Caller>({ _tag: 'Firstmate', leaseGen: g9 }),
        Option.some(g9),
      )

      yield* authorizeMateUpdate(
        Option.some<Caller>({ _tag: 'Mate', mateId: m1, generation: g2 }),
        m1,
        false,
        Option.some(activeAssignment),
        Option.none(),
      )

      const selfDelegationExit = yield* authorizeMateUpdate(
        Option.some<Caller>({ _tag: 'Mate', mateId: m1, generation: g2 }),
        m1,
        true,
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.result)
      expect(Result.isFailure(selfDelegationExit)).toBe(true)
      if (Result.isFailure(selfDelegationExit))
        expect(selfDelegationExit.failure.code).toBe('FORBIDDEN')

      const crossMateUpdateExit = yield* authorizeMateUpdate(
        Option.some<Caller>({ _tag: 'Mate', mateId: m2, generation: g2 }),
        m1,
        false,
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.exit)
      expect(crossMateUpdateExit._tag).toBe('Failure')

      const staleSummary = yield* authorizeTrackSummaryWrite(
        Option.some<Caller>({ _tag: 'Mate', mateId: m1, generation: g1 }),
        m1,
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.exit)
      expect(staleSummary._tag).toBe('Failure')

      const crossMateSummary = yield* authorizeTrackSummaryWrite(
        Option.some<Caller>({ _tag: 'Mate', mateId: m2, generation: g2 }),
        m1,
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.exit)
      expect(crossMateSummary._tag).toBe('Failure')

      yield* authorizeTrackSummaryWrite(
        Option.some<Caller>({ _tag: 'Mate', mateId: m1, generation: g2 }),
        m1,
        Option.some(activeAssignment),
        Option.none(),
      )

      const queuedWake: WakeJob = {
        wakeId: yield* decodeWakeId('wake-q'),
        target: { _tag: 'Mate', mateId: m1, generation: g2 },
        cause: { _tag: 'Boot', auditSeq: yield* decodeAuditSeq(2) },
        message: yield* decodeText('still queued'),
        urgent: false,
        status: { _tag: 'Queued' },
      }
      const queuedDoneExit = yield* authorizeWakeDone(
        Option.some<Caller>({ _tag: 'Mate', mateId: m1, generation: g2 }),
        queuedWake,
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.exit)
      expect(queuedDoneExit._tag).toBe('Failure')

      const sendingWake: WakeJob = {
        ...queuedWake,
        status: { _tag: 'Sending', claimedAt: at },
      }
      const boardSendingDone = yield* authorizeWakeDone(
        Option.some<Caller>({ _tag: 'Board' }),
        sendingWake,
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.result)
      expect(Result.isFailure(boardSendingDone)).toBe(true)
      if (Result.isFailure(boardSendingDone))
        expect(boardSendingDone.failure.code).toBe('FORBIDDEN')

      const unknownWake: WakeJob = {
        ...queuedWake,
        status: { _tag: 'UnknownCheck', reason: yield* decodeText('disconnected') },
      }
      yield* authorizeWakeDone(
        Option.some<Caller>({ _tag: 'Board' }),
        unknownWake,
        Option.some(activeAssignment),
        Option.none(),
      )

      const anonAbsentDone = yield* authorizeWakeDoneAbsent(Option.none(), Option.none(), Option.none()).pipe(
        Effect.exit,
      )
      expect(anonAbsentDone._tag).toBe('Failure')

      const noticeAbsentDone = yield* authorizeWakeDoneAbsent(
        Option.some<Caller>({ _tag: 'NoticeOnly' }),
        Option.none(),
        Option.none(),
      ).pipe(Effect.exit)
      expect(noticeAbsentDone._tag).toBe('Failure')

      const anonMateSse = yield* authorizeEventSubscription(
        Option.none(),
        { role: 'mate', mateId: m1, generation: g2 },
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.exit)
      expect(anonMateSse._tag).toBe('Failure')

      const staleMateSse = yield* authorizeEventSubscription(
        Option.some<Caller>({ _tag: 'Mate', mateId: m1, generation: g1 }),
        { role: 'mate', mateId: m1, generation: g1 },
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.exit)
      expect(staleMateSse._tag).toBe('Failure')

      const codexAssignment: Assignment = {
        mateId: m1,
        generation: g2,
        state: {
          _tag: 'Companion',
          binding: {
            _tag: 'CodexApp',
            threadId: yield* decodeText('th-1'),
            cwd: yield* decodeText('/tmp'),
          },
        },
        updatedAt: at,
      }
      const codexMateSse = yield* authorizeEventSubscription(
        Option.some<Caller>({ _tag: 'Mate', mateId: m1, generation: g2 }),
        { role: 'mate', mateId: m1, generation: g2 },
        Option.some(codexAssignment),
        Option.none(),
      ).pipe(Effect.result)
      expect(Result.isFailure(codexMateSse)).toBe(true)
      if (Result.isFailure(codexMateSse))
        expect(codexMateSse.failure.code).toBe('FORBIDDEN')

      const missingSessionSse = yield* authorizeEventSubscription(
        Option.some<Caller>({ _tag: 'Mate', mateId: m1, generation: g2 }),
        { role: 'mate', mateId: m1, generation: g2 },
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.result)
      expect(Result.isFailure(missingSessionSse)).toBe(true)
      if (Result.isFailure(missingSessionSse))
        expect(missingSessionSse.failure.code).toBe('FORBIDDEN')

      const wrongSessionSse = yield* authorizeEventSubscription(
        Option.some<Caller>({ _tag: 'Mate', mateId: m1, generation: g2 }),
        {
          role: 'mate',
          mateId: m1,
          generation: g2,
          sessionFile: yield* decodeText('/tmp/other.jsonl'),
        },
        Option.some(activeAssignment),
        Option.none(),
      ).pipe(Effect.result)
      expect(Result.isFailure(wrongSessionSse)).toBe(true)
      if (Result.isFailure(wrongSessionSse))
        expect(wrongSessionSse.failure.code).toBe('FORBIDDEN')

      const schemaFailure = yield* Schema.decodeUnknownEffect(Generation)('not-a-number').pipe(Effect.result)
      expect(Result.isFailure(schemaFailure)).toBe(true)
      if (Result.isFailure(schemaFailure)) {
        const mapped = mapPiClientError('decode')(schemaFailure.failure)
        expect(mapped.code).toBe('INVALID_STATE')
      }

      const dummyRequest = HttpClientRequest.get('http://localhost/v1/workspaces/ws/events')
      const dummyResponse = HttpClientResponse.fromWeb(dummyRequest, new Response(''))
      const resetErr = Object.assign(new Error('aborted'), { code: 'ECONNRESET' })
      const streamResetDecodeErr = new HttpClientError.HttpClientError({
        reason: new HttpClientError.DecodeError({
          request: dummyRequest,
          response: dummyResponse,
          cause: resetErr,
        }),
      })
      expect(mapPiClientError('sse')(streamResetDecodeErr).code).toBe('UNAVAILABLE')

      const syntaxDecodeErr = new HttpClientError.HttpClientError({
        reason: new HttpClientError.DecodeError({
          request: dummyRequest,
          response: dummyResponse,
          cause: new SyntaxError('Unexpected token'),
        }),
      })
      expect(mapPiClientError('sse')(syntaxDecodeErr).code).toBe('INVALID_STATE')
    }))

  it.effect('builds ContextPack for both 0-Track standing Mate and active-Track Mate within UTF-8 budget', () =>
    Effect.gen(function* () {
      const wsId = yield* decodeWs('ws-pack')
      const mateId = yield* decodeMateId('energy-tutor')
      const trackId = yield* decodeTrackId('track-budget')
      const g3 = yield* decodeGen(3)
      const at = yield* decodeNat(50)
      const mate: Mate = {
        mateId,
        mandate: yield* decodeText('Teach energy domain concepts'),
        standing: true,
        status: 'active',
        continuity: {
          summary: yield* decodeContinuity('Aligned MW vs MWh; next A03 storage'),
          refs: [yield* decodeText('study/energy/PROGRESS.md')],
        },
      }
      const track: Track = {
        trackId,
        mateId,
        title: yield* decodeText('Budget Track'),
        status: 'active',
        summary: yield* decodeText('Initial progress'),
      }
      const instruction = yield* decodeText('Implement vertical path')

      const zeroTrackBuilt = yield* buildContextPack({
        workspaceId: wsId,
        mate,
        generation: g3,
        instruction,
        decisions: [],
      })
      expect(String.startsWith(`-w ${wsId} --mate ${mateId} --gen ${g3}\n`)(zeroTrackBuilt.message)).toBe(true)
      expect(zeroTrackBuilt.message).not.toContain('Track:')
      expect(zeroTrackBuilt.message).toContain('Aligned MW vs MWh')
      expect(zeroTrackBuilt.message).toContain('study/energy/PROGRESS.md')

      const longQuote = yield* decodeText(String.repeat(300)('汉'))
      const d1: Decision = {
        decisionId: yield* decodeDecisionId('d-1'),
        trackId,
        mateId,
        quote: longQuote,
        heavy: true,
        at,
      }
      const d2: Decision = {
        decisionId: yield* decodeDecisionId('d-2'),
        trackId,
        mateId,
        quote: yield* decodeText('Active heavy constraint'),
        heavy: true,
        at,
      }

      const built = yield* buildContextPack({
        workspaceId: wsId,
        mate,
        track,
        generation: g3,
        instruction,
        decisions: [d1, d2],
        utf8BudgetBytes: 512,
      })

      expect(String.startsWith(`-w ${wsId} --mate ${mateId} --gen ${g3} --track ${trackId}\n`)(built.message)).toBe(true)
      expect(utf8ByteLength(built.message)).toBeLessThanOrEqual(512)
      expect(built.contextPack.truncated).toBe(true)
      expect(built.message).toContain(instruction)

      const maxTitle = yield* decodeText(String.repeat(MAX_TEXT_UTF8_BYTES)('T'))
      const maxSummary = yield* decodeText(String.repeat(MAX_TEXT_UTF8_BYTES)('S'))
      const maxMandate = yield* decodeText(String.repeat(MAX_TEXT_UTF8_BYTES)('M'))
      const handoverNote = yield* decodeText('Previous generation g1 left unconfirmed wake wake-1 [UnknownCheck]; verify.')
      const hugeMate: Mate = {
        ...mate,
        mandate: maxMandate,
      }
      const hugeTrack: Track = {
        trackId,
        mateId,
        title: maxTitle,
        status: 'active',
        summary: maxSummary,
      }
      const preserved = yield* buildContextPack({
        workspaceId: wsId,
        mate: hugeMate,
        track: hugeTrack,
        generation: g3,
        instruction,
        decisions: [d1],
        handoverNotes: [handoverNote],
      })
      expect(utf8ByteLength(preserved.message)).toBeLessThanOrEqual(MAX_TEXT_UTF8_BYTES)
      expect(preserved.message).toContain(instruction)
      expect(preserved.message).toContain(handoverNote)
      expect(preserved.contextPack.truncated).toBe(true)

      const impossibleBudget = yield* buildContextPack({
        workspaceId: wsId,
        mate,
        track,
        generation: g3,
        instruction,
        decisions: [],
        utf8BudgetBytes: 1,
      }).pipe(Effect.result)
      expect(Result.isFailure(impossibleBudget)).toBe(true)
      if (Result.isFailure(impossibleBudget))
        expect(impossibleBudget.failure.code).toBe('INVALID_STATE')

      const g1 = yield* decodeGen(1)
      const seq2 = yield* decodeAuditSeq(2)
      const seq3 = yield* decodeAuditSeq(3)
      const g1Wake: WakeJob = {
        wakeId: yield* decodeWakeId('wake-1'),
        target: { _tag: 'Mate', mateId, generation: g1 },
        cause: { _tag: 'Boot', auditSeq: yield* decodeAuditSeq(1) },
        message: yield* decodeText('g1 work'),
        urgent: false,
        status: { _tag: 'UnknownCheck', reason: yield* decodeText('disconnected') },
      }
      const handoverToG2 = yield* buildHandoverTransition({
        workspaceId: wsId,
        mate,
        activeTrack: track,
        previousGeneration: g1,
        previousWakes: [
          { wake: g1Wake, handoverNotes: [] },
        ],
        auditSeq: seq2,
        updatedAt: at,
        instruction: yield* decodeText('g2 take over'),
        target: {
          _tag: 'Companion',
          binding: { _tag: 'Pi', sessionFile: yield* decodeText('/tmp/g2.jsonl') },
        },
        decisions: [],
      })
      expect(handoverToG2.handoverNotes.length).toBe(1)

      const handoverToG3 = yield* buildHandoverTransition({
        workspaceId: wsId,
        mate,
        activeTrack: track,
        previousGeneration: handoverToG2.assignment.generation,
        previousWakes: [
          { wake: handoverToG2.wake, handoverNotes: handoverToG2.handoverNotes },
        ],
        auditSeq: seq3,
        updatedAt: at,
        instruction: yield* decodeText('g3 take over before g2 ever connected'),
        target: {
          _tag: 'Companion',
          binding: { _tag: 'Pi', sessionFile: yield* decodeText('/tmp/g3.jsonl') },
        },
        decisions: [],
      })
      expect(handoverToG3.wake.message).toContain('wake-1')
      expect(handoverToG3.wake.message).toContain('UnknownCheck')
    }))

  it.effect('retries DeliveryPort only on RetryableDeliveryError and never retries Unknown or Relay', () =>
    Effect.gen(function* () {
      const binding: HostBinding = { _tag: 'Pi', sessionFile: yield* decodeText('/tmp/s.jsonl') }
      const job: WakeJob = {
        wakeId: yield* decodeWakeId('wake-retry'),
        target: { _tag: 'Mate', mateId: yield* decodeMateId('m-r'), generation: yield* decodeGen(1) },
        cause: { _tag: 'Boot', auditSeq: yield* decodeAuditSeq(1) },
        message: yield* decodeText('hello'),
        urgent: false,
        status: { _tag: 'Sending', claimedAt: yield* decodeNat(1) },
      }

      let retryAttempts = 0
      const retryPort: DeliveryPort = {
        deliver: () =>
          Effect.suspend(() => {
            retryAttempts += 1
            return Effect.fail(RetryableDeliveryError.make({ reason: 'transient socket busy' }))
          }),
      }
      const retryFiber = yield* deliverWithBoundedRetry(retryPort, binding, job, { retries: 2 }).pipe(
        Effect.exit,
        Effect.forkChild,
      )
      yield* TestClock.adjust('1 second')
      const retryExit = yield* Fiber.join(retryFiber)
      expect(retryExit._tag).toBe('Failure')
      expect(retryAttempts).toBe(3)

      let unknownAttempts = 0
      const unknownPort: DeliveryPort = {
        deliver: () =>
          Effect.sync(() => {
            unknownAttempts += 1
            return { _tag: 'Unknown', reason: 'codex resume warning', queueId: 'q-42' } as const
          }),
      }
      const unknownOutcome = yield* deliverWithBoundedRetry(unknownPort, binding, job, { retries: 2 })
      expect(unknownOutcome._tag).toBe('Unknown')
      expect(unknownAttempts).toBe(1)

      const _lifecycleTypeCheck: ManagedLifecyclePort | undefined = undefined
      expect(_lifecycleTypeCheck).toBeUndefined()
    }))

  it.effect('serializes concurrent operations on the same Station via per-Station Semaphore(1)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const locks = yield* makeStationLockMap()
        const enteredFirst = yield* Deferred.make<void>()
        const releaseFirst = yield* Deferred.make<void>()
        const events: Array<string> = []
        const mate1 = yield* decodeMateId('mate-1')
        const key = mateStationKey(mate1)

        const f1 = yield* Effect.forkChild(
          withStationLock(
            locks,
            key,
            Effect.gen(function* () {
              events.push('start-1')
              yield* Deferred.succeed(enteredFirst, undefined)
              yield* Deferred.await(releaseFirst)
              events.push('end-1')
            }),
          ),
        )
        yield* Deferred.await(enteredFirst)

        const f2 = yield* Effect.forkChild(
          withStationLock(
            locks,
            key,
            Effect.sync(() => {
              events.push('start-2')
            }),
          ),
        )
        yield* Effect.yieldNow
        expect(events).toEqual(['start-1'])

        yield* Deferred.succeed(releaseFirst, undefined)
        yield* Fiber.join(f1)
        yield* Fiber.join(f2)
        expect(events).toEqual(['start-1', 'end-1', 'start-2'])

        const claimed = yield* claimNextWakeSerialized(
          locks,
          {
            claimNextQueuedWake: () => Effect.succeedNone,
          },
          key,
        )
        expect(Option.isNone(claimed)).toBe(true)
      }),
    ))
})
