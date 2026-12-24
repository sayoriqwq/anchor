import type { ManagedLifecyclePort } from '@/wake/ports'
import type { AnchorRuntimePaths } from '@/wire'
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
  Predicate,
  Result,
  Schema,
  Scope,
} from 'effect'
import { Reactivity } from 'effect/reactivity'
import { makeAnchorDaemonLayer } from '@/daemon/server'
import {
  AnchorPathsEnvLayer,
  AskId,
  DecisionId,
  Fault,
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
const decodeDecisionId = Schema.decodeEffect(DecisionId)
const decodeAskId = Schema.decodeEffect(AskId)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeId = Schema.decodeEffect(Id)
const decodeText = Schema.decodeEffect(Text)

function createStubLifecyclePort(sessionFiles: ReadonlyArray<string>): ManagedLifecyclePort {
  let idx = 0
  return {
    prepare: () =>
      Effect.gen(function* () {
        const raw = sessionFiles[idx] ?? `/tmp/s3-pi-${idx}.jsonl`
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

describe('step 3 silent decision ledger, atomic reply decisions, snapshot export, and audit model snapshots', () => {
  it.layer(E2eEnvLayer)('verifies Step 3 end-to-end over real UDS + WAL SQLite', (it) => {
    it.effect('enforces silent batch record, same-track supersede, atomic ask-reply decisions, snapshot export, and preset modelSnapshot in audit', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-e2e-s3-' })
          const runtimeDir = path.join(sandbox, 'runtime')
          const configDir = path.join(sandbox, 'config')
          yield* fs.makeDirectory(configDir, { recursive: true })
          const presetsRaw = `{
  "presets": {
    "pi-codex": { "host": "Pi", "provider": "openai-codex", "model": "gpt-5.4", "thinkingLevel": "high" },
    "pi-gemini": { "host": "Pi", "provider": "google", "model": "gemini-3-pro", "thinkingLevel": "high" }
  }
}`
          yield* fs.writeFileString(path.join(configDir, 'presets.json'), presetsRaw)

          const paths: AnchorRuntimePaths = {
            runtimeDir,
            socketPath: path.join(runtimeDir, 'anchor.sock'),
            lockPath: path.join(runtimeDir, 'daemon.lock'),
            workspacesFile: path.join(runtimeDir, 'workspaces.json'),
          }
          const wsRoot = path.join(sandbox, 'ws-step3')
          yield* fs.makeDirectory(path.join(wsRoot, '.anchor'), { recursive: true })
          const wsId = yield* decodeWs('ws-step3')
          yield* fs.writeFileString(
            path.join(wsRoot, '.anchor', 'config.json'),
            `{"workspaceId":"${wsId}"}`,
          )

          const daemonScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({
              paths,
              configDir,
              lifecyclePort: createStubLifecyclePort([
                path.join(sandbox, 'pi-1.jsonl'),
                path.join(sandbox, 'pi-2.jsonl'),
              ]),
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

          const t1 = yield* decodeTrackId('track-1')
          const m1 = yield* decodeMateId('track-1')
          const t2 = yield* decodeTrackId('track-2')
          yield* board.rest.trackOpen({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-t1'), trackId: t1, title: yield* decodeText('Track One') },
          })
          yield* board.rest.trackOpen({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-t2'), trackId: t2, title: yield* decodeText('Track Two') },
          })

          // Dispatch with preset 'pi-codex' -> audit records resolved modelSnapshot
          const dispatched = yield* board.rest.assignmentDispatch({
            params: { workspaceId: wsId, mateId: m1 },
            payload: {
              opId: yield* decodeOpId('op-disp'),
              instruction: yield* decodeText('Implement storage'),
              preset: yield* decodeId('pi-codex'),
            },
          })

          const mate1 = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId: m1, generation: dispatched.assignment.generation },
          })

          // 1. Silent batch decision.record: zero WakeJobs created
          const d1Id = yield* decodeDecisionId('d-wal')
          const d2Id = yield* decodeDecisionId('d-no-orm')
          const rec1 = yield* mate1.rest.decisionRecord({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-dec-1'),
              items: [
                {
                  decisionId: d1Id,
                  trackId: t1,
                  quote: yield* decodeText('Use single-file WAL SQLite'),
                  heavy: true,
                },
                {
                  decisionId: d2Id,
                  trackId: t1,
                  quote: yield* decodeText('No ORM dependencies'),
                  note: yield* decodeText('Use @effect/sql-sqlite-node directly'),
                  heavy: false,
                },
              ],
            },
          })
          expect(rec1.decisions.length).toBe(2)

          // Verify zero extra wakes were created by decision.record (only original Boot wake exists)
          const viewAfterRec = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const m1View = Array.findFirst(viewAfterRec.mates, m => m.mate.mateId === m1)
          expect(Option.isSome(m1View)).toBe(true)
          if (Option.isSome(m1View))
            expect(m1View.value.wakes.length).toBe(1)

          // 2. Mate cannot record workspace-wide decision (FORBIDDEN)
          const mateWsWide = yield* mate1.rest
            .decisionRecord({
              params: { workspaceId: wsId },
              payload: {
                opId: yield* decodeOpId('op-mate-ws-wide'),
                items: [
                  {
                    decisionId: yield* decodeDecisionId('d-ws-forbidden'),
                    quote: yield* decodeText('Workspace wide rule'),
                    heavy: true,
                  },
                ],
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(mateWsWide)).toBe(true)
          if (Result.isFailure(mateWsWide) && mateWsWide.failure._tag === 'Fault')
            expect(mateWsWide.failure.code).toBe('FORBIDDEN')

          // 3. Cross-track supersede is rejected (CONFLICT)
          const crossTrackSupersede = yield* board.rest
            .decisionRecord({
              params: { workspaceId: wsId },
              payload: {
                opId: yield* decodeOpId('op-cross-sup'),
                items: [
                  {
                    decisionId: yield* decodeDecisionId('d-cross-sup'),
                    trackId: t2,
                    quote: yield* decodeText('Try superseding Track 1 from Track 2'),
                    heavy: true,
                    supersedes: d1Id,
                  },
                ],
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(crossTrackSupersede)).toBe(true)
          if (Result.isFailure(crossTrackSupersede) && crossTrackSupersede.failure._tag === 'Fault')
            expect(crossTrackSupersede.failure.code).toBe('CONFLICT')

          // 4. Same-track supersede via atomic ask.reply records decision & excludes superseded from active list
          const askId = yield* decodeAskId('ask-sqlite-mode')
          const ask = yield* mate1.rest.askOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-ask-dec'),
              askId,
              trackId: t1,
              question: yield* decodeText('Confirm WAL + foreign_keys + recursive_triggers?'),
            },
          })
          const d3Id = yield* decodeDecisionId('d-wal-v2')
          const replied = yield* board.rest.askReply({
            params: { workspaceId: wsId, askId },
            payload: {
              opId: yield* decodeOpId('op-ask-reply-dec'),
              expectedVersion: ask.ask.version,
              quote: yield* decodeText('Yes, enable WAL, foreign_keys=ON, and recursive_triggers=ON'),
              decisions: [
                {
                  decisionId: d3Id,
                  trackId: t1,
                  quote: yield* decodeText('Enable WAL + foreign_keys=ON + recursive_triggers=ON'),
                  heavy: true,
                  supersedes: d1Id,
                },
              ],
            },
          })
          expect(replied.decisions.length).toBe(1)

          // Active list excludes superseded d1Id; includeSuperseded=true shows all 3
          const activeList = yield* board.rest.decisionList({
            params: { workspaceId: wsId },
            query: { trackId: t1 },
          })
          expect(Array.map(activeList.decisions, d => d.decisionId)).toEqual([d2Id, d3Id])

          const heavyActiveList = yield* board.rest.decisionList({
            params: { workspaceId: wsId },
            query: { trackId: t1, heavyOnly: 'true' },
          })
          expect(Array.map(heavyActiveList.decisions, d => d.decisionId)).toEqual([d3Id])

          const allList = yield* board.rest.decisionList({
            params: { workspaceId: wsId },
            query: { trackId: t1, includeSuperseded: 'true' },
          })
          expect(allList.decisions.length).toBe(3)

          // 5. Consistent snapshot decision.export returns active + all + exact revision
          const exported = yield* board.rest.decisionExport({
            params: { workspaceId: wsId },
            query: { trackId: t1 },
          })
          expect(exported.revision).toBe(replied.revision)
          expect(Array.map(exported.activeDecisions, d => d.decisionId)).toEqual([d2Id, d3Id])
          expect(exported.allDecisions.length).toBe(3)

          // 6. Handover to 'pi-gemini' injects ONLY active heavy decision (d3Id, NOT superseded d1Id) and snapshots model in audit
          const handed = yield* board.rest.assignmentHandover({
            params: { workspaceId: wsId, mateId: m1 },
            payload: {
              opId: yield* decodeOpId('op-handover-gemini'),
              expectedGeneration: dispatched.assignment.generation,
              instruction: yield* decodeText('Continue on Gemini'),
              target: { _tag: 'Managed', preset: yield* decodeId('pi-gemini') },
            },
          })
          expect(handed.wake.message).toContain('recursive_triggers=ON')
          expect(handed.wake.message).not.toContain('Use single-file WAL SQLite')

          // 7. Paginated audit.list verifies modelSnapshot for both dispatch (gpt-5.4) and handover (gemini-3-pro)
          const auditPage1 = yield* board.rest.auditList({
            params: { workspaceId: wsId },
            query: { mateId: m1, limit: 2 },
          })
          expect(auditPage1.entries.length).toBe(2)
          expect(auditPage1.nextAfterSeq).toBeDefined()

          const auditPage2 = yield* board.rest.auditList({
            params: { workspaceId: wsId },
            query: { mateId: m1, afterSeq: auditPage1.nextAfterSeq, limit: 20 },
          })
          const allMateAudit = [
            ...auditPage1.entries,
            ...auditPage2.entries,
          ]
          const dispatchAudit = Array.findFirst(allMateAudit, e => e.verb === 'assignment.dispatch')
          const handoverAudit = Array.findFirst(allMateAudit, e => e.verb === 'assignment.handover')
          expect(Option.isSome(dispatchAudit)).toBe(true)
          expect(Option.isSome(handoverAudit)).toBe(true)

          const extractModel = (payload: unknown): string | undefined => {
            if (!Predicate.isObject(payload))
              return undefined
            const snap = (payload as Record<string, unknown>).modelSnapshot
            if (!Predicate.isObject(snap))
              return undefined
            const model = (snap as Record<string, unknown>).model
            return typeof model === 'string'
              ? model
              : undefined
          }
          if (Option.isSome(dispatchAudit))
            expect(extractModel(dispatchAudit.value.payload)).toBe('gpt-5.4')
          if (Option.isSome(handoverAudit))
            expect(extractModel(handoverAudit.value.payload)).toBe('gemini-3-pro')
        }),
      ))
  })
})
