import type { AskId, AskState, CoordId, DeliverId, DeliverVerdict, FollowupId, MateId, TrackId, WorkspaceId } from '@/wire'
import { describe, expect, it } from '@effect/vitest'
import { ConfigProvider, Effect, Option, Schema, String } from 'effect'
import { OpenApi } from 'effect/http-api'
import {
  ANCHOR_APP_NAME,
  ANCHOR_LOCK_FILENAME,
  ANCHOR_SOCKET_FILENAME,
  ANCHOR_WORKSPACES_FILENAME,
  AnchorDaemonApi,
  AnchorPathsEnvLayer,
  AnchorRestApi,
  AssignmentState,
  Caller,
  ContinuitySummary,
  decodeCallerHeader,
  encodeCallerHeader,
  MateCreatePayload,
  MAX_CONTINUITY_SUMMARY_BYTES,
  MAX_TEXT_UTF8_BYTES,
  resolveAnchorPaths,
  STRICT_PARSE_OPTIONS,
  Text,
  TrackOpenPayload,
  TrackStatus,
  utf8ByteLength,
  Utf8Text,
} from '@/wire'

describe('wire schema and HTTP API contract', () => {
  it.effect('enforces UTF-8 byte budgets on Text and ContinuitySummary', () =>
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

      const overContinuity = String.repeat(1_400)('汉')
      expect(utf8ByteLength(overContinuity)).toBeGreaterThan(MAX_CONTINUITY_SUMMARY_BYTES)
      const contFail = yield* Effect.exit(Schema.decodeEffect(ContinuitySummary)(overContinuity))
      expect(contFail._tag).toBe('Failure')

      const blankResult = yield* Effect.exit(Schema.decodeEffect(Text)('   \n\t  '))
      expect(blankResult._tag).toBe('Failure')

      const customShort = yield* Effect.exit(Schema.decodeEffect(Utf8Text(4))('汉a'))
      expect(customShort._tag).toBe('Success')
      const customTooLong = yield* Effect.exit(Schema.decodeEffect(Utf8Text(4))('汉ab'))
      expect(customTooLong._tag).toBe('Failure')
    }))

  it.effect('rejects excess properties and removed paused TrackStatus under STRICT_PARSE_OPTIONS', () =>
    Effect.gen(function* () {
      const decodeOpen = Schema.decodeUnknownEffect(TrackOpenPayload, STRICT_PARSE_OPTIONS)
      const bad = yield* Effect.exit(
        decodeOpen({
          opId: 'op-1',
          trackId: 't-1',
          title: 'Track 1',
          extraField: 'should-fail',
        }),
      )
      expect(bad._tag).toBe('Failure')

      const good = yield* decodeOpen({
        opId: 'op-1',
        trackId: 't-1',
        title: 'Track 1',
      })
      expect(good.trackId).toBe('t-1')

      const decodeMateCreate = Schema.decodeUnknownEffect(MateCreatePayload, STRICT_PARSE_OPTIONS)
      const goodMate = yield* decodeMateCreate({
        opId: 'op-m1',
        mateId: 'energy-tutor',
        mandate: 'Teach energy domain concepts',
        standing: true,
        continuity: {
          summary: 'Covered MW vs MWh; next A03 storage',
          refs: ['study/energy/PROGRESS.md'],
        },
      })
      expect(goodMate.standing).toBe(true)

      const pausedExit = yield* Effect.exit(
        Schema.decodeUnknownEffect(TrackStatus, STRICT_PARSE_OPTIONS)('paused'),
      )
      expect(pausedExit._tag).toBe('Failure')
    }))

  it.effect('enforces ADT invariants at runtime decoding', () =>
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
    }))

  it.effect('encodes and decodes Mate-anchored Caller header strictly and supports anonymous absence', () =>
    Effect.gen(function* () {
      const none = yield* decodeCallerHeader(undefined)
      expect(Option.isNone(none)).toBe(true)

      const caller = yield* Schema.decodeEffect(Caller)({
        _tag: 'Mate',
        mateId: 'mate-1',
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
      expect(serialized).toContain('/v1/workspaces/{workspaceId}/mates')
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
      const checkBrands = (
        mateId: MateId,
        trackId: TrackId,
        workspaceId: WorkspaceId,
        askId: AskId,
        coordId: CoordId,
        followupId: FollowupId,
        deliverId: DeliverId,
      ) => {
        // @ts-expect-error branded TrackId cannot be assigned to WorkspaceId
        const _wrongWorkspace: WorkspaceId = trackId
        // @ts-expect-error branded MateId cannot be assigned to TrackId
        const _wrongTrack: TrackId = mateId
        // @ts-expect-error branded WorkspaceId cannot be assigned to MateId
        const _wrongMate: MateId = workspaceId
        // @ts-expect-error branded AskId cannot be assigned to CoordId
        const _wrongCoord: CoordId = askId
        // @ts-expect-error branded FollowupId cannot be assigned to AskId
        const _wrongAsk: AskId = followupId
        // @ts-expect-error branded DeliverId cannot be assigned to TrackId
        const _wrongDeliver: TrackId = deliverId
        return [
          _wrongWorkspace,
          _wrongTrack,
          _wrongMate,
          _wrongCoord,
          _wrongAsk,
          _wrongDeliver,
          coordId,
        ]
      }
      const checkAdtNegatives = (
        managed: Extract<AssignmentState, { readonly _tag: 'Managed' }>,
      ) => {
        const _badManaged: Extract<AssignmentState, { readonly _tag: 'Managed' }> = {
          ...managed,
          handle: {
            ownedByDaemon: true,
            // @ts-expect-error ManagedCliHandle forbids AppHostBinding (CodexApp)
            binding: { _tag: 'CodexApp', threadId: 't', cwd: '/tmp' },
          },
        }
        // @ts-expect-error AskState cannot represent Accepted (only Deliver can be Accepted)
        const _badAskState: AskState = { _tag: 'Accepted' }
        // @ts-expect-error Deliver Accept cannot be judged by firstmate (user only)
        const _badDeliverAccept: DeliverVerdict = {
          _tag: 'Accept',
          judgedBy: 'firstmate',
        }
        return [_badManaged, _badAskState, _badDeliverAccept]
      }

      expect(typeof checkBrands).toBe('function')
      expect(typeof checkAdtNegatives).toBe('function')
    }))
})
