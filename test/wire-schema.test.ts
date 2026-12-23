import type { AskPending, DeliverPending, TrackId, WorkspaceId } from '@/wire'
import { describe, expect, it } from '@effect/vitest'
import { ConfigProvider, Effect, Option, Schema, String } from 'effect'
import { OpenApi } from 'effect/http-api'
import { ActiveRejectedDeliver, ANCHOR_APP_NAME, ANCHOR_LOCK_FILENAME, ANCHOR_SOCKET_FILENAME, ANCHOR_WORKSPACES_FILENAME, AnchorDaemonApi, AnchorPathsEnvLayer, AnchorRestApi, AssignmentState, Caller, CancelPendingCmd, decodeCallerHeader, Drift, encodeCallerHeader, MAX_TEXT_UTF8_BYTES, Pending, RecordDecisionsCmd, resolveAnchorPaths, RetireTrackCmd, SettlePendingCmd, STRICT_PARSE_OPTIONS, Text, TrackOpenPayload, utf8ByteLength, Utf8Text } from '@/wire'

describe('wire schema and HTTP API contract', () => {
  it.effect('enforces UTF-8 byte budget on Text (rejects 11,000 Chinese chars = 33,000 bytes)', () =>
    Effect.gen(function* () {
      const overLimit = String.repeat(11_000)('汉')
      expect(utf8ByteLength(overLimit)).toBe(33_000)
      expect(utf8ByteLength(overLimit)).toBeGreaterThan(MAX_TEXT_UTF8_BYTES)

      const overResult = yield* Effect.exit(Schema.decodeEffect(Text)(overLimit))
      expect(overResult._tag).toBe('Failure')

      const withinLimit = String.repeat(10_922)('汉')
      expect(utf8ByteLength(withinLimit)).toBe(32_766)
      const ok = yield* Schema.decodeEffect(Text)(withinLimit)
      expect(ok).toBe(withinLimit)

      const blankResult = yield* Effect.exit(Schema.decodeEffect(Text)('   \n\t  '))
      expect(blankResult._tag).toBe('Failure')

      const customShort = yield* Effect.exit(Schema.decodeEffect(Utf8Text(4))('汉a'))
      expect(customShort._tag).toBe('Success')
      const customTooLong = yield* Effect.exit(Schema.decodeEffect(Utf8Text(4))('汉ab'))
      expect(customTooLong._tag).toBe('Failure')
    }))

  it.effect('rejects excess properties under STRICT_PARSE_OPTIONS', () =>
    Effect.gen(function* () {
      const decodeOpen = Schema.decodeUnknownEffect(TrackOpenPayload, STRICT_PARSE_OPTIONS)
      const bad = yield* Effect.exit(
        decodeOpen({
          opId: 'op-1',
          trackId: 't-1',
          title: 'Track 1',
          standing: false,
          extraField: 'should-fail',
        }),
      )
      expect(bad._tag).toBe('Failure')

      const good = yield* decodeOpen({
        opId: 'op-1',
        trackId: 't-1',
        title: 'Track 1',
        standing: false,
      })
      expect(good.trackId).toBe('t-1')
    }))

  it.effect('enforces frozen ADT invariants at runtime decoding', () =>
    Effect.gen(function* () {
      const decodeAssignmentState = Schema.decodeUnknownEffect(AssignmentState, STRICT_PARSE_OPTIONS)
      const badManagedApp = yield* Effect.exit(
        decodeAssignmentState({
          _tag: 'Managed',
          handle: {
            ownedByDaemon: true,
            binding: { _tag: 'CodexApp', threadId: 'th-1', cwd: '/tmp' },
          },
        }),
      )
      expect(badManagedApp._tag).toBe('Failure')

      const badUnownedManaged = yield* Effect.exit(
        decodeAssignmentState({
          _tag: 'Managed',
          handle: {
            ownedByDaemon: false,
            binding: { _tag: 'Pi', sessionFile: '/tmp/s.jsonl' },
          },
        }),
      )
      expect(badUnownedManaged._tag).toBe('Failure')

      const decodePending = Schema.decodeUnknownEffect(Pending, STRICT_PARSE_OPTIONS)
      const badAskAccepted = yield* Effect.exit(
        decodePending({
          _tag: 'Ask',
          pendingId: 'p-1',
          trackId: 't-1',
          to: 'user',
          body: 'question',
          state: {
            _tag: 'Accepted',
            via: 'board',
            judgedBy: 'user',
            reply: 'ok',
          },
          at: 1,
        }),
      )
      expect(badAskAccepted._tag).toBe('Failure')

      const badDeliverFirstmateAccept = yield* Effect.exit(
        decodePending({
          _tag: 'Deliver',
          pendingId: 'p-2',
          trackId: 't-1',
          to: 'user',
          body: 'done',
          assumptions: [],
          state: {
            _tag: 'Accepted',
            via: 'firstmate',
            judgedBy: 'firstmate',
            reply: 'ok',
          },
          at: 2,
        }),
      )
      expect(badDeliverFirstmateAccept._tag).toBe('Failure')

      const decodeActiveRework = Schema.decodeUnknownEffect(ActiveRejectedDeliver, STRICT_PARSE_OPTIONS)
      const badWaivedInActiveRework = yield* Effect.exit(
        decodeActiveRework({
          _tag: 'Deliver',
          pendingId: 'p-3',
          trackId: 't-1',
          to: 'user',
          body: 'done',
          assumptions: [],
          state: {
            _tag: 'Rejected',
            via: 'board',
            judgedBy: 'user',
            reason: 'missing proof',
            disposition: {
              waivedBy: 'user',
              via: 'board',
              reason: 'skip',
              at: 3,
            },
          },
          at: 2,
        }),
      )
      expect(badWaivedInActiveRework._tag).toBe('Failure')

      const badEmptyDecisions = yield* Effect.exit(
        Schema.decodeUnknownEffect(RecordDecisionsCmd, STRICT_PARSE_OPTIONS)({
          _tag: 'decision.record',
          trackId: 't-1',
          decisions: [],
        }),
      )
      expect(badEmptyDecisions._tag).toBe('Failure')

      const badZeroRevision = yield* Effect.exit(
        Schema.decodeEffect(RetireTrackCmd, STRICT_PARSE_OPTIONS)({
          _tag: 'track.retire',
          trackId: 't-1',
          expectedRevision: 0,
        }),
      )
      expect(badZeroRevision._tag).toBe('Failure')

      const badSettleAccept = yield* Effect.exit(
        Schema.decodeUnknownEffect(SettlePendingCmd, STRICT_PARSE_OPTIONS)({
          _tag: 'pending.settle',
          trackId: 't-1',
          pendingId: 'p-1',
          expectedRevision: 1,
          resolution: { _tag: 'Accept', judgedBy: 'firstmate', reply: 'ok' },
        }),
      )
      expect(badSettleAccept._tag).toBe('Failure')

      const badCancelIntent = yield* Effect.exit(
        Schema.decodeUnknownEffect(CancelPendingCmd, STRICT_PARSE_OPTIONS)({
          _tag: 'pending.cancel',
          trackId: 't-1',
          pendingId: 'p-1',
          expectedRevision: 1,
          intent: 'force_drop',
          reason: 'nope',
        }),
      )
      expect(badCancelIntent._tag).toBe('Failure')

      const validDrift = yield* Schema.decodeEffect(Drift, STRICT_PARSE_OPTIONS)({
        driftId: 'drift-1',
        trackId: 't-1',
        expected: 'single WAL',
        actual: 'single WAL',
        evidence: 'verified',
        epistemic: 'Fact',
        layer: 'L3',
        product: 'Anchor',
        status: 'open',
      })
      expect(validDrift.epistemic).toBe('Fact')
    }))

  it.effect('encodes and decodes Caller header strictly and supports anonymous absence', () =>
    Effect.gen(function* () {
      const none = yield* decodeCallerHeader(undefined)
      expect(Option.isNone(none)).toBe(true)

      const caller = yield* Schema.decodeEffect(Caller)({
        _tag: 'Mate',
        trackId: 'track-1',
        generation: 7,
      })
      const raw = yield* encodeCallerHeader(caller)
      const decoded = yield* decodeCallerHeader(raw)
      expect(Option.isSome(decoded)).toBe(true)
      if (Option.isSome(decoded))
        expect(decoded.value).toEqual(caller)

      const excess = yield* Effect.exit(decodeCallerHeader('{"_tag":"Board","sneaky":1}'))
      expect(excess._tag).toBe('Failure')
    }))

  it.effect('exports pure JSON OpenAPI spec from AnchorRestApi without x-effect-stream', () =>
    Effect.gen(function* () {
      const spec = OpenApi.fromApi(AnchorRestApi)
      const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(spec)
      expect(spec.openapi).toBe('3.1.0')
      expect(serialized).toContain('/v1/workspaces/open')
      expect(serialized).not.toContain('x-effect-stream')
      expect(serialized).not.toContain('/events')
      expect(AnchorDaemonApi.groups.rest).toBeDefined()
      expect(AnchorDaemonApi.groups.events).toBeDefined()
    }))

  it.layer(AnchorPathsEnvLayer)('resolves XDG paths via UserDirectories("linux") and honors ANCHOR_RUNTIME', (it) => {
    it.effect('uses linux XDG dirs by default and allows ANCHOR_RUNTIME override', () =>
      Effect.gen(function* () {
        const baseProvider = ConfigProvider.fromEnv({
          env: {
            HOME: '/virtual-home',
            XDG_CONFIG_HOME: '/virtual-config',
            XDG_STATE_HOME: '/virtual-state',
          },
        })
        const base = yield* resolveAnchorPaths().pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, baseProvider),
        )
        expect(base.configDir).toBe(`/virtual-config/${ANCHOR_APP_NAME}`)
        expect(base.runtimeDir).toBe(`/virtual-state/${ANCHOR_APP_NAME}`)
        expect(base.socketPath).toBe(`/virtual-state/${ANCHOR_APP_NAME}/${ANCHOR_SOCKET_FILENAME}`)
        expect(base.lockPath).toBe(`/virtual-state/${ANCHOR_APP_NAME}/${ANCHOR_LOCK_FILENAME}`)
        expect(base.workspacesFile).toBe(`/virtual-state/${ANCHOR_APP_NAME}/${ANCHOR_WORKSPACES_FILENAME}`)

        const overrideProvider = ConfigProvider.fromEnv({
          env: {
            HOME: '/virtual-home',
            ANCHOR_RUNTIME: '/custom/runtime',
          },
        })
        const overridden = yield* resolveAnchorPaths().pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, overrideProvider),
        )
        expect(overridden.runtimeDir).toBe('/custom/runtime')
        expect(overridden.socketPath).toBe(`/custom/runtime/${ANCHOR_SOCKET_FILENAME}`)
      }))
  })

  it.effect('enforces compile-time negative proofs for Branded IDs and ADT unions', () =>
    Effect.sync(() => {
      const checkBrands = (trackId: TrackId, workspaceId: WorkspaceId) => {
        // @ts-expect-error branded TrackId cannot be assigned to WorkspaceId
        const _wrongWorkspace: WorkspaceId = trackId
        // @ts-expect-error branded WorkspaceId cannot be assigned to TrackId
        const _wrongTrack: TrackId = workspaceId
        return [_wrongWorkspace, _wrongTrack]
      }
      const checkAdtNegatives = (
        ask: AskPending,
        deliver: DeliverPending,
        managed: Extract<AssignmentState, { readonly _tag: 'Managed' }>,
      ) => {
        const _badAsk: AskPending = {
          ...ask,
          state: {
            // @ts-expect-error AskPending cannot hold Accepted state
            _tag: 'Accepted',
            via: 'board',
            judgedBy: 'user',
            reply: 'ok',
          },
        }
        const _badDeliver: DeliverPending = {
          ...deliver,
          state: {
            _tag: 'Accepted',
            via: 'firstmate',
            // @ts-expect-error DeliverPending.Accepted requires judgedBy: 'user'
            judgedBy: 'firstmate',
            reply: 'ok',
          },
        }
        const _badManaged: Extract<AssignmentState, { readonly _tag: 'Managed' }> = {
          ...managed,
          handle: {
            ownedByDaemon: true,
            // @ts-expect-error ManagedCliHandle forbids AppHostBinding (CodexApp)
            binding: { _tag: 'CodexApp', threadId: 't', cwd: '/tmp' },
          },
        }
        return [_badAsk, _badDeliver, _badManaged]
      }

      expect(typeof checkBrands).toBe('function')
      expect(typeof checkAdtNegatives).toBe('function')
    }))
})
