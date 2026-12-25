import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { ChildProcessSpawner } from 'effect/process'
import type { CommandRunner } from '@/wake/codex-app'
import type { CodexRpcConnector } from '@/wake/codex-rpc'
import type { AnchorRuntimePaths, WakeJob, WorkspaceView } from '@/wire'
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
  Option,
  Path,
  Queue,
  Result,
  Schema,
  Scope,
  Stream,
  String,
} from 'effect'
import { Reactivity } from 'effect/reactivity'
import { TestClock } from 'effect/testing'
import { makeAnchorDaemonLayer } from '@/daemon/server'
import { runWithAutoBackground } from '@/hosts/pi/bg-command'
import { registerAnchorPiTools } from '@/hosts/pi/tools'
import { createCrewBoardState, handleCrewBoardKey, renderCrewBoardLines } from '@/hosts/tui/crew-view'
import { CodexRpcError } from '@/wake/codex-rpc'
import { makeHostDeliveryPort } from '@/wake/host-delivery'
import { makeManagedCliLifecyclePort } from '@/wake/managed-cli'
import { coalesceNudgeStream } from '@/wake/nudge'
import {
  AnchorPathsEnvLayer,
  Fault,
  Id,
  makeScopedAnchorUdsClient,
  MateId,
  OpId,
  Text,
  WorkspaceId,
} from '@/wire'

const decodeWs = Schema.decodeEffect(WorkspaceId)
const decodeMateId = Schema.decodeEffect(MateId)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeId = Schema.decodeEffect(Id)
const decodeText = Schema.decodeEffect(Text)

const E2eEnvLayer = Layer.mergeAll(NodeServices.layer, AnchorPathsEnvLayer, Reactivity.layer)

describe('step 5 real host adapters, outbound wake worker, in-memory presence/nudge, and Pi terminal surface', () => {
  it.layer(E2eEnvLayer, { excludeTestServices: true })('runs CodexApp 3-branch delivery, AntigravityApp NeedsRelay, AgyCli zero-Herdr/bindSession, Presence, and Pi tools/bg-command', (it) => {
    it.effect('verifies CodexApp 3 branches, AntigravityApp NeedsRelay, AgyCli bindSession, pure-memory Presence, and Pi tools/bg-command over real UDS + WAL', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-e2e-s5-' })
          const runtimeDir = path.join(sandbox, 'runtime')
          const paths: AnchorRuntimePaths = {
            runtimeDir,
            socketPath: path.join(runtimeDir, 'anchor.sock'),
            lockPath: path.join(runtimeDir, 'daemon.lock'),
            workspacesFile: path.join(runtimeDir, 'workspaces.json'),
          }
          const wsRoot = path.join(sandbox, 'ws-step5')
          yield* fs.makeDirectory(path.join(wsRoot, '.anchor'), { recursive: true })
          const wsId = yield* decodeWs('ws-step5')
          yield* fs.writeFileString(
            path.join(wsRoot, '.anchor', 'config.json'),
            `{"workspaceId":"${wsId}"}`,
          )

          const codexQueueCalls: Array<{ readonly threadId: string, readonly text: string, readonly clientUserMessageId: string }> = []
          const codexResumeCalls: Array<{ readonly threadId: string, readonly developerInstructions: string }> = []
          let codexAttempt = 0
          const stubCodexRpc: CodexRpcConnector = (_endpoint, use) =>
            use({
              threadStart: () => Effect.succeed({ threadId: 'thread-started-stub' }),
              threadNameSet: () => Effect.void,
              threadDelete: () => Effect.void,
              threadQueueAdd: (input) => {
                codexAttempt += 1
                codexQueueCalls.push(input)
                if (codexAttempt === 1) {
                  return Effect.fail(CodexRpcError.make({
                    kind: 'RpcError',
                    rpcCode: -32603,
                    message: 'failed to read thread: no rollout found for thread id thread-energy-1',
                  }))
                }
                if (codexAttempt === 2)
                  return Effect.succeed({ queueId: 'q-lock-88' })
                return Effect.succeed({ queueId: 'q-clean-99' })
              },
              threadResume: (input) => {
                codexResumeCalls.push({
                  threadId: input.threadId,
                  developerInstructions: input.developerInstructions,
                })
                if (codexAttempt === 2) {
                  return Effect.fail(CodexRpcError.make({
                    kind: 'RpcError',
                    rpcCode: -32600,
                    message: 'thread thread-energy-1 already has an active writer',
                  }))
                }
                return Effect.void
              },
            })

          const runnerCalls: Array<{ readonly cmd: string, readonly args: ReadonlyArray<string> }> = []
          const stubRunner: CommandRunner = (cmd, args) =>
            Effect.sync(() => {
              runnerCalls.push({ cmd, args })
              return { exitCode: 0, stdout: 'tab-99', stderr: '' }
            })

          const deliveryPort = makeHostDeliveryPort({
            codex: {
              runner: stubRunner,
              rpcConnector: stubCodexRpc,
            },
            herdrEnabled: false,
          })

          const daemonScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({ paths, deliveryPort }),
            daemonScope,
          )

          const board = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Board' },
          })
          yield* board.rest.workspaceOpen({
            payload: { rootPath: yield* decodeText(wsRoot) },
          })

          const waitForMateWakeState = (
            mateId: MateId,
            predicate: (wakes: ReadonlyArray<WakeJob>) => boolean,
          ) =>
            Effect.gen(function* () {
              for (let i = 0; i < 40; i++) {
                const v = yield* board.rest.view({
                  params: { workspaceId: wsId },
                })
                const m = Array.findFirst(v.mates, x => x.mate.mateId === mateId)
                if (Option.isSome(m) && predicate(m.value.wakes))
                  return { view: v, wakes: m.value.wakes }
                yield* Effect.sleep('15 millis')
              }
              return yield* Fault.make({ code: 'UNAVAILABLE', message: `Timed out waiting for outbound wake on ${mateId}` })
            })

          // 1. CodexApp companion attach -> Branch 1 (NeedsRelay), Branch 2 (UnknownCheck + queueId), Branch 3 (Delivered)
          const codexMate = yield* decodeMateId('codex-mate')
          yield* board.rest.mateCreate({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-m-codex'),
              mateId: codexMate,
              mandate: yield* decodeText('Codex App data cleaner'),
              standing: true,
            },
          })
          const codexAttached = yield* board.rest.assignmentAttach({
            params: { workspaceId: wsId, mateId: codexMate },
            payload: {
              opId: yield* decodeOpId('op-attach-codex'),
              binding: {
                _tag: 'CodexApp',
                threadId: yield* decodeText('thread-energy-1'),
                cwd: yield* decodeText(wsRoot),
              },
              instruction: yield* decodeText('Boot instruction hitting branch 1'),
            },
          })
          expect(codexAttached.wake).toBeDefined()

          const afterB1 = yield* waitForMateWakeState(
            codexMate,
            wakes => wakes.length === 1 && wakes[0]?.status._tag === 'NeedsRelay',
          )
          expect(afterB1.wakes[0]?.status._tag).toBe('NeedsRelay')
          expect(Array.some(afterB1.view.inbox, i => i._tag === 'WakeNeedsRelay')).toBe(true)
          // Clear NeedsRelay via Board wake.done
          yield* board.rest.wakeDone({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-clear-b1'), wakeId: afterB1.wakes[0]!.wakeId },
          })

          // Branch 2: write lock warning -> UnknownCheck preserving queueId='q-lock-88'
          yield* board.rest.wakeSend({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-wake-b2'),
              target: { _tag: 'Mate', mateId: codexMate },
              userQuote: yield* decodeText('Run validation script'),
            },
          })
          const afterB2 = yield* waitForMateWakeState(
            codexMate,
            wakes => wakes.length === 1 && wakes[0]?.status._tag === 'UnknownCheck',
          )
          const b2Status = afterB2.wakes[0]?.status
          expect(b2Status?._tag).toBe('UnknownCheck')
          if (b2Status?._tag === 'UnknownCheck')
            expect(b2Status.queueId).toBe('q-lock-88')
          expect(Array.some(afterB2.view.inbox, i => i._tag === 'WakeUnknownCheck' && i.queueId === 'q-lock-88')).toBe(true)
          yield* board.rest.wakeDone({
            params: { workspaceId: wsId },
            payload: { opId: yield* decodeOpId('op-clear-b2'), wakeId: afterB2.wakes[0]!.wakeId },
          })

          // Branch 3: clean exit 0 -> Delivered (wake deleted!)
          yield* board.rest.wakeSend({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-wake-b3'),
              target: { _tag: 'Mate', mateId: codexMate },
              userQuote: yield* decodeText('Proceed to final upload'),
            },
          })
          const afterB3 = yield* waitForMateWakeState(codexMate, wakes => wakes.length === 0)
          expect(afterB3.wakes.length).toBe(0)
          expect(codexQueueCalls.length).toBe(3)
          expect(codexQueueCalls[0]?.text).toContain('transport="user-wrapped"')
          expect(codexQueueCalls[2]?.text).toContain('authority="has-user-quote"')
          expect(codexResumeCalls.length).toBe(2)
          expect(codexResumeCalls[0]?.developerInstructions).toContain('<anchor-wake')

          // 2. AntigravityApp companion attach -> honest NeedsRelay card (zero subprocess calls)
          const agyAppMate = yield* decodeMateId('agy-app-mate')
          yield* board.rest.mateCreate({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-m-agyapp'),
              mateId: agyAppMate,
              mandate: yield* decodeText('Antigravity App collaborator'),
              standing: true,
            },
          })
          yield* board.rest.assignmentAttach({
            params: { workspaceId: wsId, mateId: agyAppMate },
            payload: {
              opId: yield* decodeOpId('op-attach-agyapp'),
              binding: {
                _tag: 'AntigravityApp',
                conversationId: yield* decodeText('conv-777'),
                workspace: yield* decodeText(wsRoot),
              },
              instruction: yield* decodeText('Check architecture diagram'),
            },
          })
          const afterAgyApp = yield* waitForMateWakeState(
            agyAppMate,
            wakes => wakes.length === 1 && wakes[0]?.status._tag === 'NeedsRelay',
          )
          expect(afterAgyApp.wakes[0]?.status._tag).toBe('NeedsRelay')

          // 3. AgyCli with herdrEnabled=false -> ZERO herdr calls, honest NeedsRelay + explicit bindSession(conversationId)
          const agyCliMate = yield* decodeMateId('agy-cli-mate')
          yield* board.rest.mateCreate({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-m-agycli'),
              mateId: agyCliMate,
              mandate: yield* decodeText('AGY CLI worker'),
              standing: false,
            },
          })
          const agyCliAttach = yield* board.rest.assignmentAttach({
            params: { workspaceId: wsId, mateId: agyCliMate },
            payload: {
              opId: yield* decodeOpId('op-attach-agycli'),
              binding: { _tag: 'AgyCli', herdrTabId: yield* decodeText('pane-42') },
              instruction: yield* decodeText('Run CLI check'),
            },
          })
          const afterAgyCli = yield* waitForMateWakeState(
            agyCliMate,
            wakes => wakes.length === 1 && wakes[0]?.status._tag === 'NeedsRelay',
          )
          expect(afterAgyCli.wakes[0]?.status._tag).toBe('NeedsRelay')
          expect(Array.filter(runnerCalls, c => c.cmd === 'herdr').length).toBe(0)

          const agyCliClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId: agyCliMate, generation: agyCliAttach.assignment.generation },
          })
          const boundConv = yield* agyCliClient.rest.assignmentBindSession({
            params: { workspaceId: wsId, mateId: agyCliMate },
            payload: {
              opId: yield* decodeOpId('op-bind-conv'),
              conversationId: yield* decodeText('agy-real-conv-99'),
            },
          })
          expect(boundConv.assignment.state._tag).toBe('Companion')
          if (boundConv.assignment.state._tag === 'Companion' && boundConv.assignment.state.binding._tag === 'AgyCli')
            expect(boundConv.assignment.state.binding.conversationId).toBe('agy-real-conv-99')

          // AgyCli tab conflict MUST persist after bindSession!
          const agyDupMate = yield* decodeMateId('agy-dup-mate')
          yield* board.rest.mateCreate({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-m-agy-dup'),
              mateId: agyDupMate,
              mandate: yield* decodeText('Duplicate tab check'),
              standing: true,
            },
          })
          const dupTabAttach = yield* board.rest
            .assignmentAttach({
              params: { workspaceId: wsId, mateId: agyDupMate },
              payload: {
                opId: yield* decodeOpId('op-att-agy-dup'),
                binding: { _tag: 'AgyCli', herdrTabId: yield* decodeText('pane-42') },
              },
            })
            .pipe(Effect.result)
          expect(Result.isFailure(dupTabAttach)).toBe(true)
          if (Result.isFailure(dupTabAttach) && dupTabAttach.failure._tag === 'Fault')
            expect(dupTabAttach.failure.code).toBe('CONFLICT')

          // 4. Pure in-memory Presence: reporting busy updates view WITHOUT incrementing SQLite audit revision!
          const revBeforePresence = (yield* board.rest.view({
            params: { workspaceId: wsId },
          })).revision
          const presResp = yield* agyCliClient.rest.presenceReport({
            params: { workspaceId: wsId },
            payload: { status: 'busy' },
          })
          expect(presResp.presence.status).toBe('busy')
          const viewAfterPresence = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(viewAfterPresence.revision).toBe(revBeforePresence)
          const agyView = Array.findFirst(viewAfterPresence.mates, m => m.mate.mateId === agyCliMate)
          expect(Option.isSome(agyView)).toBe(true)
          if (Option.isSome(agyView))
            expect(agyView.value.presence?.status).toBe('busy')

          // 5. Pi Extension Tools: zero mailbox_pull/mailbox_ack, Quote Echo on decision, Mate hard-rejected on anchor_wake
          const registeredTools = new Map<string, ToolDefinition<any, any, any>>()
          const fakePi = {
            registerTool: (tool: ToolDefinition<any, any, any>) => {
              registeredTools.set(tool.name, tool)
            },
          } as unknown as ExtensionAPI

          const activeRole = {
            _tag: 'Mate' as const,
            mateId: agyCliMate,
            generation: agyCliAttach.assignment.generation,
          }
          const currentContext = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
          const runWithCurrentContext = Effect.runPromiseWith(currentContext)
          const mateOnlyTools = registerAnchorPiTools({
            pi: {
              registerTool: () => {},
            } as unknown as ExtensionAPI,
            mode: 'mate',
            getContext: () => Option.none(),
            runEffect: eff => runWithCurrentContext(eff),
          })
          expect(mateOnlyTools).not.toContain('anchor_wake')
          expect(mateOnlyTools).not.toContain('anchor_bg_run')
          expect(mateOnlyTools).toContain('anchor_deliver_submit')

          const toolNames = registerAnchorPiTools({
            pi: fakePi,
            getContext: () => Option.some({
              socketPath: paths.socketPath,
              workspaceId: wsId,
              cwd: sandbox,
              role: activeRole,
            }),
            runEffect: eff => runWithCurrentContext(eff),
          })
          expect(toolNames).not.toContain('anchor_mailbox_pull')
          expect(toolNames).not.toContain('anchor_mailbox_ack')
          expect(toolNames).toContain('anchor_decision_record')

          const decTool = registeredTools.get('anchor_decision_record')!
          const decOut = yield* Effect.promise(() =>
            decTool.execute(
              'tc-1',
              {
                items: [
                  {
                    decisionId: 'd-tool-1',
                    mateId: agyCliMate,
                    quote: 'Keep Herdr opt-in only',
                    heavy: true,
                  },
                  {
                    decisionId: 'd-tool-2',
                    mateId: agyCliMate,
                    quote: 'Prefer batch decision recording',
                    heavy: false,
                  },
                ],
              },
              undefined,
              undefined,
              {} as never,
            ),
          )
          const firstContent = decOut.content[0]
          const decText = firstContent !== undefined && 'text' in firstContent
            ? firstContent.text
            : ''
          expect(decText).toContain('[Quote Echo')
          expect(decText).toContain('Keep Herdr opt-in only')
          expect(decText).toContain('Prefer batch decision recording')

          const wakeTool = registeredTools.get('anchor_wake')!
          const mateWakeExit = yield* Effect.tryPromise({
            try: () =>
              wakeTool.execute(
                'tc-2',
                { mateId: codexMate, agentStatement: 'Should fail' },
                undefined,
                undefined,
                {} as never,
              ),
            catch: err => Fault.make({
              code: 'FORBIDDEN',
              message: globalThis.String(err),
            }),
          }).pipe(Effect.exit)
          expect(mateWakeExit._tag).toBe('Failure')

          // 6. Crew TUI overlay: Kitty CSI u Escape & legacy Escape, Tab switch, Inbox rendering
          const tuiView: WorkspaceView = viewAfterPresence
          const tuiState = createCrewBoardState(tuiView)
          expect(tuiState.tab).toBe('inbox')
          expect(handleCrewBoardKey(tuiState, '\x1B[27u')).toEqual({ _tag: 'Close' })
          expect(handleCrewBoardKey(tuiState, '\x1B')).toEqual({ _tag: 'Close' })
          handleCrewBoardKey(tuiState, '\t')
          expect(tuiState.tab).toBe('now')
          const renderedNow = renderCrewBoardLines(tuiState, 80)
          expect(Array.some(renderedNow, l => String.includes('codex-mate')(l))).toBe(true)

          // 7. Firstmate 5-second auto-background command: inline fast path + background followUp + inactive-session Notice fallback!
          const bgMessages: Array<string> = []
          const fastRes = yield* runWithAutoBackground({
            command: 'node',
            args: ['-e', 'process.stdout.write("fast-ok")'],
            cwd: sandbox,
            threshold: '2 seconds',
            socketPath: paths.socketPath,
            workspaceId: wsId,
            isSessionActive: () => true,
            host: {
              sendMessage: msg => bgMessages.push(msg.content),
            },
          })
          expect(fastRes._tag).toBe('Completed')
          if (fastRes._tag === 'Completed') {
            expect(fastRes.outcome.routedVia).toBe('inline')
            expect(fastRes.outcome.stdout).toBe('fast-ok')
          }

          // Slow command when Firstmate session is active -> followUp
          const slowActive = yield* runWithAutoBackground({
            command: 'node',
            args: ['-e', 'setTimeout(() => process.stdout.write("bg-done"), 120)'],
            cwd: sandbox,
            threshold: '20 millis',
            socketPath: paths.socketPath,
            workspaceId: wsId,
            isSessionActive: () => true,
            host: {
              sendMessage: msg => bgMessages.push(msg.content),
            },
          })
          expect(slowActive._tag).toBe('Backgrounded')
          if (slowActive._tag === 'Backgrounded') {
            const out = yield* Fiber.join(slowActive.completionFiber)
            expect(out.routedVia).toBe('followUp')
            expect(bgMessages.length).toBe(1)
            expect(bgMessages[0]).toContain('bg-done')
          }

          // Slow command when sendMessage throws synchronously -> safely falls back to unprivileged notice.emit!
          const slowThrow = yield* runWithAutoBackground({
            command: 'node',
            args: ['-e', 'setTimeout(() => process.stdout.write("throw-bg"), 120)'],
            cwd: sandbox,
            threshold: '20 millis',
            socketPath: paths.socketPath,
            workspaceId: wsId,
            isSessionActive: () => true,
            host: {
              sendMessage: () => {
                throw new Error('simulated pi sendMessage disconnect')
              },
            },
          })
          expect(slowThrow._tag).toBe('Backgrounded')
          if (slowThrow._tag === 'Backgrounded') {
            const out = yield* Fiber.join(slowThrow.completionFiber)
            expect(out.routedVia).toBe('notice')
          }

          // Slow command when Firstmate session exited -> unprivileged notice.emit into Inbox!
          const slowExited = yield* runWithAutoBackground({
            command: 'node',
            args: ['-e', 'setTimeout(() => process.stdout.write("exited-bg"), 120)'],
            cwd: sandbox,
            threshold: '20 millis',
            socketPath: paths.socketPath,
            workspaceId: wsId,
            isSessionActive: () => false,
            host: {
              sendMessage: msg => bgMessages.push(msg.content),
            },
          })
          expect(slowExited._tag).toBe('Backgrounded')
          if (slowExited._tag === 'Backgrounded') {
            const out = yield* Fiber.join(slowExited.completionFiber)
            expect(out.routedVia).toBe('notice')
            const vNotice = yield* board.rest.view({
              params: { workspaceId: wsId },
            })
            expect(
              Array.some(
                vNotice.inbox,
                i => i._tag === 'NoticeUnacked' && i.kind === 'background_command_finished',
              ),
            ).toBe(true)
          }

          // Detached OS survival: even if parent Pi process disconnects/exits & completionFiber is interrupted,
          // the OS-detached monitor finishes the command and posts NoticeOnly directly over UDS!
          const slowDetached = yield* runWithAutoBackground({
            command: 'node',
            args: ['-e', 'setTimeout(() => process.stdout.write("survived-pi-exit"), 180)'],
            cwd: sandbox,
            threshold: '20 millis',
            socketPath: paths.socketPath,
            workspaceId: wsId,
            isSessionActive: () => true,
            host: {
              sendMessage: () => {
                throw new Error('parent Pi already exited')
              },
            },
          })
          expect(slowDetached._tag).toBe('Backgrounded')
          if (slowDetached._tag === 'Backgrounded') {
            yield* Fiber.interrupt(slowDetached.completionFiber)
            yield* slowDetached.detachParentLink
            const expectedNoticeId = `bg-${slowDetached.jobId}`
            let foundDetached = false
            for (let i = 0; i < 40; i++) {
              const vDetached = yield* board.rest.view({
                params: { workspaceId: wsId },
              })
              if (
                Array.some(
                  vDetached.notices,
                  n => n.noticeId === expectedNoticeId && String.includes('survived-pi-exit')(n.evidence),
                )
              ) {
                foundDetached = true
                break
              }
              yield* Effect.sleep('25 millis')
            }
            expect(foundDetached).toBe(true)
          }
        }),
      ))
  })

  it.effect('enforces ManagedCliLifecyclePort preset args, opt-in Herdr --no-focus, busy release guard, and NudgeCoalescer baseline calibration', () =>
    Effect.gen(function* () {
      const launched: Array<{ readonly cmd: string, readonly args: ReadonlyArray<string> }> = []
      const fakeRunner: CommandRunner = (cmd, args) =>
        Effect.sync(() => {
          launched.push({ cmd, args })
          return { exitCode: 0, stdout: 'tab-agy-7\n', stderr: '' }
        })

      const agyPresetId = yield* decodeId('agy-auto')
      const agyCommand = yield* decodeText('agy')
      const agyArg1 = yield* decodeText('--mode')
      const agyArg2 = yield* decodeText('accept-edits')
      const lifecycle = makeManagedCliLifecyclePort({
        runner: fakeRunner,
        herdrEnabled: true,
        sessionRootDir: '/tmp/anchor-test-sessions',
        resolvePreset: () =>
          Effect.succeedSome({
            preset: agyPresetId,
            host: 'AgyCli',
            command: agyCommand,
            args: [agyArg1, agyArg2],
          }),
        isHandleBusy: () => Effect.succeed(true),
      })

      const handle = yield* lifecycle.prepare({
        mateId: yield* decodeMateId('m-agy'),
        instruction: yield* decodeText('Run task'),
        preset: agyPresetId,
      })
      expect(handle.ownedByDaemon).toBe(true)
      expect(handle.binding._tag).toBe('AgyCli')
      expect(launched[0]?.cmd).toBe('herdr')
      expect(launched[0]?.args).toContain('--no-focus')
      expect(launched[0]?.args).toContain('--mode')
      expect(launched[0]?.args).toContain('accept-edits')

      // Busy managed handle refuses force-close
      const busyRelease = yield* lifecycle.release(handle).pipe(Effect.result)
      expect(Result.isFailure(busyRelease)).toBe(true)
      if (Result.isFailure(busyRelease))
        expect(busyRelease.failure.code).toBe('CONFLICT')

      // NudgeCoalescer: baseline items suppressed (zero backlog storm!), rapid burst coalesced into 1 nudge
      const queue = yield* Queue.unbounded<{ readonly id: string, readonly urgent: boolean, readonly summary: string }>()
      const emitted: Array<{ readonly ids: ReadonlyArray<string>, readonly count: number }> = []
      const firstBatch = yield* Deferred.make<void>()

      const consumerFiber = yield* coalesceNudgeStream(Stream.fromQueue(queue), {
        preference: 'on',
        baselineIds: new Set(['old-1', 'old-2']),
        window: '500 millis',
      }).pipe(
        Stream.runForEach(batch =>
          Effect.sync(() => {
            emitted.push({ ids: batch.ids, count: batch.count })
          }).pipe(Effect.andThen(Deferred.succeed(firstBatch, undefined).pipe(Effect.as(undefined))))),
        Effect.forkChild,
      )

      // Old baseline items -> filtered out completely
      yield* Queue.offer(queue, { id: 'old-1', urgent: true, summary: 'Old ask' })
      // Two new rapid items -> coalesced into single batch
      yield* Queue.offer(queue, { id: 'new-1', urgent: false, summary: 'Ask 1' })
      yield* Queue.offer(queue, { id: 'new-2', urgent: true, summary: 'Ask 2' })
      yield* TestClock.adjust('600 millis')
      yield* Deferred.await(firstBatch)
      yield* Fiber.interrupt(consumerFiber)

      expect(emitted.length).toBe(1)
      expect(emitted[0]?.ids).toEqual(['new-1', 'new-2'])
      expect(emitted[0]?.count).toBe(2)
    }))
})
