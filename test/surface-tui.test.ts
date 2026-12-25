import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { FocusStationTarget, OpenFirstmateOutcome, OpenFirstmateSpec, TerminalSurfaceShape } from '@/hosts/surface/terminal'
import type { CrewBoardPromptUi } from '@/hosts/tui/board-actions'
import type { CrewBoardAction } from '@/hosts/tui/crew-view'
import type { AnchorRuntimePaths } from '@/wire'
import { fileURLToPath } from 'node:url'
import { visibleWidth } from '@earendil-works/pi-tui'
import { NodeServices } from '@effect/platform-node'
import { describe, expect, it } from '@effect/vitest'
import {
  Array,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Record,
  Schema,
  Scope,
  String as Str,
} from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { Reactivity } from 'effect/reactivity'
import { makeAnchorDaemonLayer } from '@/daemon/server'
import { CliSurfacePrompt, CliTty, runAnchorCliWith } from '@/hosts/cli/commands'
import { formatPlainCrewText, runOpenWorkspace } from '@/hosts/cli/surface-commands'
import anchorPiExtension from '@/hosts/pi/index'
import { loadSurfaceConfig, suggestWorkspaceIdFromDir, SURFACE_CONFIG_FILENAME } from '@/hosts/surface/config'
import {
  buildFirstmatePaneCommand,
  findClaimableIdlePaneInSnapshot,
  findCurrentInPlaceFirstmatePane,
  findLiveFirstmateTabInSnapshot,
  isIdleShellProcessInfo,
  makeNullTerminalSurface,
  matchStationTabInSnapshot,
  parseHerdrPluginContextJson,
  parseHerdrSnapshotJson,
  TerminalSurface,
} from '@/hosts/surface/terminal'
import { executeCrewBoardAction } from '@/hosts/tui/board-actions'
import {
  ansiCrewTheme,
  createCrewBoardState,
  handleCrewBoardKey,
  plainCrewTheme,
  renderCrewBoardLines,
  wrapChineseKinsoku,
} from '@/hosts/tui/crew-view'
import { makeHostDeliveryPort } from '@/wake/host-delivery'
import {
  AnchorPathsEnvLayer,
  AskId,
  DeliverId,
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
const decodeDeliverId = Schema.decodeEffect(DeliverId)
const decodeOpId = Schema.decodeEffect(OpId)
const decodeId = Schema.decodeEffect(Id)
const decodeText = Schema.decodeEffect(Text)

const TestEnvLayer = Layer.mergeAll(NodeServices.layer, AnchorPathsEnvLayer, Reactivity.layer)

interface RecordedSurfaceSpy {
  readonly surface: TerminalSurfaceShape
  readonly opened: Array<OpenFirstmateSpec>
  readonly focused: Array<FocusStationTarget>
  readonly reportedLabels: Array<{ readonly paneId: string, readonly displayAgent: string }>
  readonly clearedLabels: Array<string>
  readonly notifications: Array<{ readonly title: string, readonly body: string, readonly urgent: boolean }>
}

function makeMemoryTerminalSurface(options?: {
  readonly enabled?: boolean
  readonly activeWorkspaceRoot?: string | undefined
  readonly focusSucceeds?: boolean
}): RecordedSurfaceSpy {
  const opened: Array<OpenFirstmateSpec> = []
  const focused: Array<FocusStationTarget> = []
  const reportedLabels: Array<{ readonly paneId: string, readonly displayAgent: string }> = []
  const clearedLabels: Array<string> = []
  const notifications: Array<{ readonly title: string, readonly body: string, readonly urgent: boolean }> = []
  const focusSucceeds = options?.focusSucceeds ?? true

  const surface: TerminalSurfaceShape = {
    enabled: options?.enabled ?? true,
    resolveActiveWorkspace: () =>
      Effect.succeed(
        options?.activeWorkspaceRoot !== undefined
          ? Option.some(options.activeWorkspaceRoot)
          : Option.none(),
      ),
    openOrFocusFirstmate: spec =>
      Effect.sync((): OpenFirstmateOutcome => {
        opened.push(spec)
        if (spec.dryRun === true)
          return { _tag: 'DryRun', command: `pi ${Array.join(spec.piArgs, ' ')}` }
        if (spec.alreadyOnline)
          return { _tag: 'Focused', target: `firstmate (${spec.workspaceId})` }
        return { _tag: 'LaunchedInSurface', target: `pane-${spec.workspaceId}`, attached: spec.noAttach !== true }
      }),
    focusStation: target =>
      Effect.sync(() => {
        focused.push(target)
        return focusSucceeds
      }),
    reportAgentLabel: (paneId, displayAgent) =>
      Effect.sync(() => {
        reportedLabels.push({ paneId, displayAgent })
        return true
      }),
    clearAgentLabel: paneId =>
      Effect.sync(() => {
        clearedLabels.push(paneId)
        return true
      }),
    notify: (title, body, urgent) =>
      Effect.sync(() => {
        notifications.push({ title, body, urgent })
        return true
      }),
  }

  return {
    surface,
    opened,
    focused,
    reportedLabels,
    clearedLabels,
    notifications,
  }
}

interface FakePiModel {
  readonly provider: string
  readonly id: string
}

function makeFakePiHost(options: {
  readonly cwd: string
  readonly sessionFile?: string | undefined
  readonly initialActiveTools?: ReadonlyArray<string>
  readonly customAction?: CrewBoardAction
  readonly deferCustomClose?: boolean
  readonly models?: ReadonlyArray<FakePiModel>
  readonly onSelect?: ((title: string, choices: ReadonlyArray<string>) => string | undefined) | undefined
  readonly onInput?: ((title: string) => string | undefined) | undefined
}) {
  const handlers: Record<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>> = {}
  const commands: Record<string, { readonly handler: (args: string, ctx: ExtensionContext) => Promise<void> }> = {}
  const registeredToolNames: Array<string> = []
  let activeTools: Array<string> = [
    ...(options.initialActiveTools ?? ['read', 'bash']),
  ]
  const notifications: Array<{ readonly message: string, readonly level: string }> = []
  const entries: Array<unknown> = []
  const appliedModelEvents: Array<string> = []
  const availableModels: ReadonlyArray<FakePiModel> = options.models ?? []
  let currentModel: FakePiModel | undefined
  let currentThinkingLevel: string | undefined
  let renderRequests = 0
  let overlayOpenCount = 0
  let currentComponent: { readonly render: (w: number) => ReadonlyArray<string>, readonly handleInput?: (d: string) => void } | undefined
  let closeCustomOverlay: ((action: CrewBoardAction) => void) | undefined

  const pi = {
    registerTool: (def: { readonly name: string }) => {
      registeredToolNames.push(def.name)
    },
    registerCommand: (name: string, cmd: { readonly handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
      commands[name] = cmd
    },
    on: (event: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) => {
      const existing = handlers[event] ?? []
      existing.push(fn)
      handlers[event] = existing
    },
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: Array<string>) => {
      activeTools = [...names]
    },
    setModel: (model: FakePiModel) => {
      currentModel = model
      appliedModelEvents.push(`model:${model.provider}/${model.id}`)
      return Promise.resolve(true)
    },
    getThinkingLevel: () => currentThinkingLevel ?? 'off',
    setThinkingLevel: (level: string) => {
      currentThinkingLevel = level
      appliedModelEvents.push(`thinking:${level}`)
    },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: 'custom', customType, data })
    },
    sendMessage: () => {},
  } as unknown as ExtensionAPI

  const ctx = {
    cwd: options.cwd,
    hasUI: true,
    modelRegistry: {
      find: (provider: string, id: string) =>
        Option.getOrUndefined(Array.findFirst(availableModels, m => m.provider === provider && m.id === id)),
      getAll: () => [...availableModels],
    },
    sessionManager: {
      getSessionFile: () => options.sessionFile,
      getEntries: () => [...entries],
    },
    ui: {
      notify: (message: string, level: string) => {
        notifications.push({ message, level })
      },
      custom: <T>(factory: (tui: unknown, theme: unknown, kb: unknown, done: (val: T) => void) => unknown) => {
        const fakeTui = {
          requestRender: () => {
            renderRequests += 1
          },
        }
        const fakeTheme = {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        }
        if (options.deferCustomClose === true) {
          const deferred = Deferred.makeUnsafe<T>()
          closeCustomOverlay = (action: CrewBoardAction) => {
            Deferred.doneUnsafe(deferred, Exit.succeed(action as unknown as T))
          }
          const comp = factory(fakeTui, fakeTheme, null, (val: T) => {
            Deferred.doneUnsafe(deferred, Exit.succeed(val))
          }) as { readonly render: (w: number) => ReadonlyArray<string>, readonly handleInput?: (d: string) => void } | undefined
          currentComponent = comp
          overlayOpenCount += 1
          return Deferred.await(deferred).pipe(Effect.runPromise)
        }
        let resolved: T = (options.customAction ?? { _tag: 'Close' }) as unknown as T
        factory(fakeTui, null, null, (val: T) => {
          resolved = val
        })
        return Promise.resolve(resolved)
      },
      select: (title: string, choices: Array<string>) =>
        Promise.resolve(options.onSelect !== undefined
          ? options.onSelect(title, choices)
          : undefined),
      input: (title: string) =>
        Promise.resolve(options.onInput !== undefined
          ? options.onInput(title)
          : undefined),
      confirm: () => Promise.resolve(false),
    },
  } as unknown as ExtensionContext

  return {
    pi,
    ctx,
    commands,
    registeredToolNames,
    getActiveTools: () => [...activeTools],
    getCurrentModel: () => currentModel,
    getCurrentThinkingLevel: () => currentThinkingLevel,
    getAppliedModelEvents: () => [...appliedModelEvents],
    getRenderRequests: () => renderRequests,
    getOverlayOpenCount: () => overlayOpenCount,
    renderCurrentOverlay: (width: number) => currentComponent?.render(width) ?? [],
    sendOverlayInput: (data: string) => {
      currentComponent?.handleInput?.(data)
    },
    closeOverlay: (action: CrewBoardAction) => {
      closeCustomOverlay?.(action)
    },
    notifications,
    emit: (event: string) =>
      Effect.forEach(handlers[event] ?? [], fn => Effect.promise(() => Promise.resolve(fn({}, ctx)))),
  }
}

describe('anchor v2 human TUI surface, Pi auto-discovery, and Herdr plugin contracts', () => {
  it.layer(TestEnvLayer, { excludeTestServices: true })('verifies Seam 1 (real UDS/WAL) + Seam 2 (TerminalSurface) across CLI, Crew TUI, Pi extension, and Herdr adapter', (it) => {
    it.effect('exercises surface.json persistence, corrupt guard, Pi preset filtering, Herdr-disabled local fallback, and human CLI (init/config/open/home/crew)', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-surface-cli-' })
          const runtimeDir = path.join(sandbox, 'runtime')
          const configHome = path.join(sandbox, 'xdg-config')
          const anchorConfigDir = path.join(configHome, 'anchor')
          const wsAlphaDir = path.join(sandbox, 'ws-alpha')
          const wsBetaDir = path.join(sandbox, 'ws-beta')
          yield* fs.makeDirectory(wsAlphaDir, { recursive: true })
          yield* fs.makeDirectory(wsBetaDir, { recursive: true })
          yield* fs.makeDirectory(anchorConfigDir, { recursive: true })

          const presetsJson = `{"presets":{"fm-main":{"host":"Pi","provider":"anthropic","model":"claude-sonnet-4","thinkingLevel":"high"},"codex-only":{"host":"CodexApp","model":"gpt-5"}}}\n`
          yield* fs.writeFileString(path.join(anchorConfigDir, 'presets.json'), presetsJson)

          const paths: AnchorRuntimePaths = {
            runtimeDir,
            socketPath: path.join(runtimeDir, 'anchor.sock'),
            lockPath: path.join(runtimeDir, 'daemon.lock'),
            workspacesFile: path.join(runtimeDir, 'workspaces.json'),
          }
          const daemonScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({
              paths,
              deliveryPort: makeHostDeliveryPort({
                codex: {
                  runner: () => Effect.succeed({ exitCode: 0, stdout: '', stderr: '' }),
                },
                herdrEnabled: false,
              }),
            }),
            daemonScope,
          )

          const envProvider = ConfigProvider.fromEnv({
            env: {
              ANCHOR_RUNTIME: runtimeDir,
              XDG_CONFIG_HOME: configHome,
            },
          })

          const spy = makeMemoryTerminalSurface({ enabled: true, activeWorkspaceRoot: wsAlphaDir })

          yield* runAnchorCliWith(
            [
              'init',
              'alpha',
              '--dir',
              wsAlphaDir,
              '--herdr-session',
              'sayori',
            ],
            { isTty: false, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))

          yield* runAnchorCliWith(
            ['init', 'beta', '--dir', wsBetaDir],
            { isTty: false, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))

          yield* runAnchorCliWith(
            [
              'config',
              'herdr',
              '--enable',
              '--session',
              'sayori',
            ],
            { isTty: false, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))

          const badRoleExit = yield* runAnchorCliWith(
            [
              'config',
              'role',
              'firstmate',
              'codex-only',
            ],
            { isTty: false, surface: spy.surface },
          ).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, envProvider),
            Effect.exit,
          )
          expect(badRoleExit._tag).toBe('Failure')

          yield* runAnchorCliWith(
            [
              'config',
              'role',
              'firstmate',
              'fm-main',
            ],
            { isTty: false, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))

          const loadedSurface = yield* loadSurfaceConfig(anchorConfigDir)
          expect(loadedSurface.herdr?.enabled).toBe(true)
          expect(loadedSurface.herdr?.session).toBe('sayori')
          expect(loadedSurface.roles?.firstmate).toBe('fm-main')
          expect(Record.keys(loadedSurface.workspaces).sort()).toEqual(['alpha', 'beta'])
          const presetsAfter = yield* fs.readFileString(path.join(anchorConfigDir, 'presets.json'))
          expect(presetsAfter).toBe(presetsJson)

          const badPresetOpenExit = yield* runAnchorCliWith(
            [
              'open',
              'alpha',
              '--preset',
              'codex-only',
              '--dry-run',
            ],
            { isTty: false, surface: spy.surface },
          ).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, envProvider),
            Effect.exit,
          )
          expect(badPresetOpenExit._tag).toBe('Failure')

          yield* runAnchorCliWith(
            ['open', 'alpha', '--dry-run'],
            { isTty: false, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))
          expect(spy.opened.length).toBe(1)
          expect(spy.opened[0]?.dryRun).toBe(true)
          expect(spy.opened[0]?.piArgs).toEqual([
            '--model',
            'anthropic/claude-sonnet-4',
            '--thinking',
            'high',
          ])

          const nullSurface = makeNullTerminalSurface(spawner)
          const localDry = yield* nullSurface.openOrFocusFirstmate({
            workspaceId: yield* decodeWs('alpha'),
            workspaceRoot: wsAlphaDir,
            piArgs: ['--model', 'anthropic/claude-sonnet-4'],
            alreadyOnline: false,
            dryRun: true,
          })
          expect(localDry).toEqual({
            _tag: 'DryRun',
            command: 'pi --model anthropic/claude-sonnet-4',
          })
          const nullFocused = yield* nullSurface.focusStation({ workspaceRoot: wsAlphaDir, displayAgent: 'firstmate' })
          expect(nullFocused).toBe(false)

          yield* runAnchorCliWith(
            ['open', 'alpha', '--no-attach'],
            { isTty: true, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))
          expect(spy.opened.length).toBe(2)
          expect(spy.opened[1]?.alreadyOnline).toBe(false)
          expect(spy.opened[1]?.herdrSession).toBe('sayori')

          const wsAlphaId = yield* decodeWs('alpha')
          const board = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Board' },
          })
          const leased = yield* board.rest.leaseAcquire({
            params: { workspaceId: wsAlphaId },
            payload: {
              opId: yield* decodeOpId('op-fm-online'),
              holderId: yield* decodeText('pi-fm-live'),
              takeover: false,
            },
          })
          expect(leased.acquired).toBe(true)
          const fmClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Firstmate', leaseGen: leased.lease.leaseGen },
          })
          yield* fmClient.rest.presenceReport({
            params: { workspaceId: wsAlphaId },
            payload: { status: 'online' },
          })

          yield* runAnchorCliWith(
            ['open', 'alpha'],
            { isTty: true, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))
          expect(spy.opened.length).toBe(3)
          expect(spy.opened[2]?.alreadyOnline).toBe(true)

          const outsideDir = path.join(sandbox, 'outside')
          yield* fs.makeDirectory(outsideDir, { recursive: true })
          const promptSeen: Array<string> = []
          yield* runOpenWorkspace({
            workspaceArg: Option.none(),
            presetArg: Option.none(),
            dryRun: false,
            noAttach: true,
            cwd: outsideDir,
          }).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, envProvider),
            Effect.provideService(CliTty, { isTty: true }),
            Effect.provideService(TerminalSurface, spy.surface),
            Effect.provideService(CliSurfacePrompt, {
              select: (message, choices) =>
                Effect.sync(() => {
                  promptSeen.push(message)
                  const betaChoice = Array.findFirst(choices, c => Str.startsWith('beta')(c.title))
                  return Option.map(betaChoice, c => c.value)
                }),
            }),
          )
          expect(promptSeen.length).toBe(1)
          expect(spy.opened.length).toBe(4)
          expect(spy.opened[3]?.workspaceId).toBe('beta')

          expect(suggestWorkspaceIdFromDir('/Users/example/acme-workspace')).toBe('acme')
          expect(suggestWorkspaceIdFromDir('/Users/example/my-app/')).toBe('my-app')

          const newProjectDir = path.join(sandbox, 'gamma-workspace')
          yield* fs.makeDirectory(newProjectDir, { recursive: true })
          yield* runOpenWorkspace({
            workspaceArg: Option.none(),
            presetArg: Option.none(),
            dryRun: false,
            noAttach: true,
            cwd: newProjectDir,
          }).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, envProvider),
            Effect.provideService(CliTty, { isTty: true }),
            Effect.provideService(TerminalSurface, spy.surface),
            Effect.provideService(CliSurfacePrompt, {
              select: (_message, choices) => {
                const initChoice = Array.findFirst(choices, c => Str.startsWith('+ 初始化')(c.title))
                return Effect.succeed(Option.map(initChoice, c => c.value))
              },
              text: (_message, defVal) => Effect.succeedSome(defVal ?? ''),
            }),
          )
          expect(spy.opened.length).toBe(5)
          expect(spy.opened[4]?.workspaceId).toBe('gamma')
          expect(spy.opened[4]?.herdrSession).toBe('gamma')
          const surfaceAfterOnboard = yield* loadSurfaceConfig(anchorConfigDir)
          const gammaWsId = yield* decodeWs('gamma')
          expect(Record.get(surfaceAfterOnboard.workspaces, gammaWsId).pipe(Option.map(w => w.herdrSession))).toEqual(Option.some('gamma'))

          const autoInitDir = path.join(sandbox, 'delta-workspace')
          yield* fs.makeDirectory(autoInitDir, { recursive: true })
          yield* runAnchorCliWith(
            ['init', '--dir', autoInitDir],
            { isTty: false, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))
          const surfaceAfterAutoInit = yield* loadSurfaceConfig(anchorConfigDir)
          const deltaWsId = yield* decodeWs('delta')
          expect(Record.get(surfaceAfterAutoInit.workspaces, deltaWsId).pipe(Option.map(w => w.herdrSession))).toEqual(Option.some('delta'))

          yield* runAnchorCliWith(
            ['home', '--from-herdr-active'],
            { isTty: false, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))
          expect(spy.focused.length).toBe(1)
          expect(spy.focused[0]?.displayAgent).toBe('firstmate')
          expect(spy.focused[0]?.herdrSession).toBeUndefined()

          const alphaView = yield* board.rest.view({
            params: { workspaceId: wsAlphaId },
          })
          const plainCrew = formatPlainCrewText(alphaView)
          expect(plainCrew).toContain('Anchor Crew · alpha')
          expect(plainCrew).toContain('Firstmate g')

          yield* runAnchorCliWith(
            ['crew', '-w', 'alpha', '--pretty'],
            { isTty: false, surface: spy.surface },
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envProvider))

          const surfaceFile = path.join(anchorConfigDir, SURFACE_CONFIG_FILENAME)
          const corruptContent = '{not valid json'
          yield* fs.writeFileString(surfaceFile, corruptContent)
          const corruptExit = yield* loadSurfaceConfig(anchorConfigDir).pipe(Effect.exit)
          expect(corruptExit._tag).toBe('Failure')
          const stillCorrupt = yield* fs.readFileString(surfaceFile)
          expect(stillCorrupt).toBe(corruptContent)
        }),
      ))

    it.effect('enforces Crew TUI width/kinsoku/scroll invariants and real UDS board actions (Ask options, Deliver Accept/Reject/Evidence, NeedsRelay, Escape zero-mutation, Pi FocusMate)', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-surface-tui-' })
          const runtimeDir = path.join(sandbox, 'runtime')
          const wsRoot = path.join(sandbox, 'ws-tui')
          yield* fs.makeDirectory(path.join(wsRoot, '.anchor'), { recursive: true })
          const wsId = yield* decodeWs('ws-tui')
          yield* fs.writeFileString(path.join(wsRoot, '.anchor', 'config.json'), `{"workspaceId":"${wsId}"}`)

          const paths: AnchorRuntimePaths = {
            runtimeDir,
            socketPath: path.join(runtimeDir, 'anchor.sock'),
            lockPath: path.join(runtimeDir, 'daemon.lock'),
            workspacesFile: path.join(runtimeDir, 'workspaces.json'),
          }
          const daemonScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({
              paths,
              deliveryPort: makeHostDeliveryPort({
                codex: {
                  runner: () => Effect.succeed({ exitCode: 0, stdout: '', stderr: '' }),
                },
                herdrEnabled: false,
              }),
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

          const mateId = yield* decodeMateId('m-clean')
          const trackId = yield* decodeTrackId('t-clean')
          yield* board.rest.mateCreate({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-mate-clean'),
              mateId,
              mandate: yield* decodeText('数据清洗 Mate'),
              standing: true,
            },
          })
          yield* board.rest.trackOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-open-t'),
              trackId,
              mateId,
              title: yield* decodeText('超长中文清洗任务标题测试🚀验证全宽字符与标点禁则不会撑破任何终端宽度限制。'),
              summary: yield* decodeText('正在进行第一阶段清洗，待确认是否保留异常值记录。'),
            },
          })
          const attached = yield* board.rest.assignmentAttach({
            params: { workspaceId: wsId, mateId },
            payload: {
              opId: yield* decodeOpId('op-disp-m'),
              binding: {
                _tag: 'Pi',
                sessionFile: yield* decodeText(path.join(sandbox, 'm-clean.jsonl')),
                herdrTabId: yield* decodeText('tab-pi-clean'),
              },
              instruction: yield* decodeText('开始清洗数据'),
            },
          })
          const mateClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId, generation: attached.assignment.generation },
          })

          const askId = yield* decodeAskId('ask-opt')
          yield* mateClient.rest.askOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-ask-opt'),
              askId,
              trackId,
              question: yield* decodeText('如何处理缺失电压的记录，是否直接丢弃还是插值补齐？'),
              options: [
                {
                  id: yield* decodeId('drop'),
                  label: yield* decodeText('直接丢弃异常行'),
                  tradeoff: yield* decodeText('样本减少 2%，但避免引入伪造数据'),
                },
                {
                  id: yield* decodeId('interp'),
                  label: yield* decodeText('线性插值补齐'),
                  tradeoff: yield* decodeText('保留完整时间序列，可能平滑峰值'),
                },
                {
                  id: yield* decodeId('flag'),
                  label: yield* decodeText('保留并附加缺失标记列'),
                  tradeoff: yield* decodeText('下游模型需显式处理标志位'),
                },
              ],
            },
          })

          const deliverId = yield* decodeDeliverId('del-1')
          yield* mateClient.rest.deliverSubmit({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-del-1'),
              deliverId,
              trackId,
              to: 'user',
              body: yield* decodeText('已完成 10 万条清洗样本输出'),
              evidence: [yield* decodeText('pytest 128 passed')],
              assumptions: [
                yield* decodeText('缺失值超过 30% 的站点整体剔除'),
                yield* decodeText('时间戳统一转换为东八区 ISO 格式'),
              ],
            },
          })

          const relayMate = yield* decodeMateId('m-relay')
          yield* board.rest.mateCreate({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-m-relay'),
              mateId: relayMate,
              mandate: yield* decodeText('外部伴生协助'),
              standing: true,
            },
          })
          yield* board.rest.assignmentAttach({
            params: { workspaceId: wsId, mateId: relayMate },
            payload: {
              opId: yield* decodeOpId('op-att-relay'),
              binding: {
                _tag: 'AntigravityApp',
                conversationId: yield* decodeText('conv-1'),
                workspace: yield* decodeText(wsRoot),
              },
              instruction: yield* decodeText('人工接力验证项'),
            },
          })

          const noticeClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'NoticeOnly' },
          })
          yield* noticeClient.rest.noticeEmit({
            params: { workspaceId: wsId },
            payload: {
              noticeId: yield* decodeId('n-bg-1'),
              kind: yield* decodeText('bg_exit'),
              summary: yield* decodeText('后台下载任务已完成'),
              evidence: yield* decodeText('exit=0'),
            },
          })

          let viewBefore = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          for (let i = 0; i < 40; i++) {
            if (Array.some(viewBefore.inbox, x => x._tag === 'WakeNeedsRelay'))
              break
            yield* Effect.sleep('20 millis')
            viewBefore = yield* board.rest.view({
              params: { workspaceId: wsId },
            })
          }

          const state = createCrewBoardState(viewBefore)
          expect(state.tab).toBe('inbox')
          for (const width of [10, 40, 80, 120]) {
            for (const theme of [ansiCrewTheme, plainCrewTheme]) {
              const inboxLines = renderCrewBoardLines(state, width, theme)
              for (const line of inboxLines)
                expect(visibleWidth(line)).toBeLessThanOrEqual(width)
            }
          }
          const inboxRendered80 = Array.join(renderCrewBoardLines(state, 80, plainCrewTheme), '\n')
          expect(inboxRendered80).toContain('ask-opt')
          expect(inboxRendered80).toContain('del-1')
          handleCrewBoardKey(state, ']')
          renderCrewBoardLines(state, 40, plainCrewTheme)
          expect(state.detailOffset).toBeGreaterThan(0)
          handleCrewBoardKey(state, '[')

          handleCrewBoardKey(state, '\t')
          expect(state.tab).toBe('now')
          for (const width of [10, 40, 80, 120]) {
            for (const theme of [ansiCrewTheme, plainCrewTheme]) {
              const nowLines = renderCrewBoardLines(state, width, theme)
              for (const line of nowLines)
                expect(visibleWidth(line)).toBeLessThanOrEqual(width)
            }
          }
          const nowRendered80 = Array.join(renderCrewBoardLines(state, 80, plainCrewTheme), '\n')
          expect(nowRendered80).toContain('m-clean')
          expect(nowRendered80).toContain('超长中文清洗任务标题测试')

          const wrapped = wrapChineseKinsoku('数据清洗完成了）。但是还要核对一遍，确保没有遗漏！', 16)
          for (const line of wrapped) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(16)
            const first = [...line][0]
            expect(['。', '，', '！', '？', '）']).not.toContain(first)
          }

          handleCrewBoardKey(state, '\t')
          expect(handleCrewBoardKey(state, '\x1B[27u')).toEqual({ _tag: 'Close' })
          expect(handleCrewBoardKey(state, '\x1B')).toEqual({ _tag: 'Close' })
          const enterAction = handleCrewBoardKey(state, '\x1B[13u')
          expect(enterAction?._tag).toBe('SelectInboxItem')

          const cancelUi: CrewBoardPromptUi = {
            select: () => Effect.succeedNone,
            multiSelect: () => Effect.succeedNone,
            input: () => Effect.succeedNone,
            confirm: () => Effect.succeed(false),
            notify: () => Effect.void,
          }
          const askInbox = Array.findFirst(viewBefore.inbox, i => i._tag === 'AskWaitingUser')
          const deliverInbox0 = Array.findFirst(viewBefore.inbox, i => i._tag === 'DeliverWaitingUser')
          const noticeInbox0 = Array.findFirst(viewBefore.inbox, i => i._tag === 'NoticeUnacked')
          expect(Option.isSome(askInbox)).toBe(true)
          expect(Option.isSome(deliverInbox0)).toBe(true)
          expect(Option.isSome(noticeInbox0)).toBe(true)

          if (Option.isSome(askInbox)) {
            yield* executeCrewBoardAction({
              client: board,
              workspaceId: wsId,
              view: viewBefore,
              action: { _tag: 'SelectInboxItem', item: askInbox.value },
              ui: cancelUi,
            })
          }
          if (Option.isSome(deliverInbox0)) {
            let selectStep = 0
            yield* executeCrewBoardAction({
              client: board,
              workspaceId: wsId,
              view: viewBefore,
              action: { _tag: 'SelectInboxItem', item: deliverInbox0.value },
              ui: {
                select: (_t, choices) => {
                  selectStep += 1
                  return selectStep === 1
                    ? Effect.succeed(Option.fromUndefinedOr(choices[0]))
                    : Effect.succeedNone
                },
                input: () => Effect.succeedNone,
                confirm: () => Effect.succeed(false),
                notify: () => Effect.void,
              },
            })
          }
          if (Option.isSome(noticeInbox0)) {
            yield* executeCrewBoardAction({
              client: board,
              workspaceId: wsId,
              view: viewBefore,
              action: { _tag: 'SelectInboxItem', item: noticeInbox0.value },
              ui: cancelUi,
            })
          }
          yield* executeCrewBoardAction({
            client: board,
            workspaceId: wsId,
            view: viewBefore,
            action: { _tag: 'QuickWake', mateId },
            ui: cancelUi,
          })
          const viewAfterCancel = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(viewAfterCancel.revision).toBe(viewBefore.revision)

          if (Option.isSome(askInbox)) {
            yield* executeCrewBoardAction({
              client: board,
              workspaceId: wsId,
              view: viewAfterCancel,
              action: { _tag: 'SelectInboxItem', item: askInbox.value },
              ui: {
                select: (_t, choices) => Effect.succeed(Option.fromUndefinedOr(choices[0])),
                input: () => Effect.succeedSome('确认直接丢弃'),
                confirm: () => Effect.succeed(true),
                notify: () => Effect.void,
              },
            })
          }
          const viewAfterAsk = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const answeredAsk = Array.findFirst(viewAfterAsk.asks, a => a.askId === askId)
          expect(Option.isSome(answeredAsk)).toBe(true)
          if (Option.isSome(answeredAsk) && answeredAsk.value.state._tag === 'Answered') {
            expect(answeredAsk.value.state.reply.selectedOptionId).toBe('drop')
            expect(answeredAsk.value.state.reply.quote).toBe('确认直接丢弃')
          }

          const deliverInbox = Array.findFirst(viewAfterAsk.inbox, i => i._tag === 'DeliverWaitingUser')
          expect(Option.isSome(deliverInbox)).toBe(true)
          if (Option.isSome(deliverInbox)) {
            yield* executeCrewBoardAction({
              client: board,
              workspaceId: wsId,
              view: viewAfterAsk,
              action: { _tag: 'SelectInboxItem', item: deliverInbox.value },
              ui: {
                select: (_t, choices) => Effect.succeed(Option.fromUndefinedOr(choices[2])),
                input: () => Effect.succeedSome('请补充缺失率分布直方图'),
                confirm: () => Effect.succeed(true),
                notify: () => Effect.void,
              },
            })
          }
          const viewAfterEv = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const delAfterEv = Array.findFirst(viewAfterEv.delivers, d => d.deliverId === deliverId)
          expect(Option.isSome(delAfterEv) && delAfterEv.value.state._tag === 'Open' && delAfterEv.value.state.currentTurn === 'mate').toBe(true)

          yield* mateClient.rest.deliverEvidence({
            params: { workspaceId: wsId, deliverId },
            payload: {
              _tag: 'Provide',
              opId: yield* decodeOpId('op-ev-provide'),
              note: yield* decodeText('已补全分布统计'),
              evidence: [yield* decodeText('missing_rate_hist.csv')],
            },
          })

          const viewBeforeAccept = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const deliverForAccept = Array.findFirst(viewBeforeAccept.inbox, i => i._tag === 'DeliverWaitingUser')
          expect(Option.isSome(deliverForAccept)).toBe(true)
          if (Option.isSome(deliverForAccept)) {
            yield* executeCrewBoardAction({
              client: board,
              workspaceId: wsId,
              view: viewBeforeAccept,
              action: { _tag: 'SelectInboxItem', item: deliverForAccept.value },
              ui: {
                select: (_t, choices) => Effect.succeed(Option.fromUndefinedOr(choices[0])),
                multiSelect: (_t, choices) => Effect.succeedSome([choices[0]!]),
                input: () => Effect.succeedSome('数据质量达标，通过'),
                confirm: () => Effect.succeed(true),
                notify: () => Effect.void,
              },
            })
          }
          const viewAfterDeliver = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const settledDeliver = Array.findFirst(viewAfterDeliver.delivers, d => d.deliverId === deliverId)
          expect(Option.isSome(settledDeliver)).toBe(true)
          expect(Option.isSome(settledDeliver) && settledDeliver.value.state._tag === 'Accepted').toBe(true)
          const promotedDecisions = yield* board.rest.decisionList({
            params: { workspaceId: wsId },
            query: { trackId, heavyOnly: 'true' },
          })
          expect(promotedDecisions.decisions.length).toBe(1)
          expect(promotedDecisions.decisions[0]?.quote).toBe('缺失值超过 30% 的站点整体剔除')
          expect(promotedDecisions.decisions[0]?.heavy).toBe(true)

          const deliver2Id = yield* decodeDeliverId('del-2')
          yield* mateClient.rest.deliverSubmit({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-del-2'),
              deliverId: deliver2Id,
              trackId,
              to: 'user',
              body: yield* decodeText('第二批待退回交付'),
              evidence: [],
              assumptions: [],
            },
          })
          const viewForReject = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const del2Inbox = Array.findFirst(
            viewForReject.inbox,
            i => i._tag === 'DeliverWaitingUser' && i.deliverId === deliver2Id,
          )
          expect(Option.isSome(del2Inbox)).toBe(true)
          if (Option.isSome(del2Inbox)) {
            yield* executeCrewBoardAction({
              client: board,
              workspaceId: wsId,
              view: viewForReject,
              action: { _tag: 'SelectInboxItem', item: del2Inbox.value },
              ui: {
                select: (_t, choices) => Effect.succeed(Option.fromUndefinedOr(choices[1])),
                input: () => Effect.succeedSome('缺少边界样本验证'),
                confirm: () => Effect.succeed(true),
                notify: () => Effect.void,
              },
            })
          }
          const viewAfterReject = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const rejectedDeliver = Array.findFirst(viewAfterReject.delivers, d => d.deliverId === deliver2Id)
          expect(Option.isSome(rejectedDeliver) && rejectedDeliver.value.state._tag === 'Rejected').toBe(true)

          const relayInbox = Array.findFirst(viewAfterReject.inbox, i => i._tag === 'WakeNeedsRelay')
          expect(Option.isSome(relayInbox)).toBe(true)
          if (Option.isSome(relayInbox)) {
            yield* executeCrewBoardAction({
              client: board,
              workspaceId: wsId,
              view: viewAfterReject,
              action: { _tag: 'SelectInboxItem', item: relayInbox.value },
              ui: {
                select: () => Effect.succeedNone,
                input: () => Effect.succeedNone,
                confirm: () => Effect.succeed(true),
                notify: () => Effect.void,
              },
            })
          }
          const viewAfterRelay = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(Array.some(viewAfterRelay.inbox, i => i._tag === 'WakeNeedsRelay')).toBe(false)

          const noticeInbox = Array.findFirst(viewAfterRelay.inbox, i => i._tag === 'NoticeUnacked')
          if (Option.isSome(noticeInbox)) {
            yield* executeCrewBoardAction({
              client: board,
              workspaceId: wsId,
              view: viewAfterRelay,
              action: { _tag: 'SelectInboxItem', item: noticeInbox.value },
              ui: {
                select: () => Effect.succeedNone,
                input: () => Effect.succeedNone,
                confirm: () => Effect.succeed(true),
                notify: () => Effect.void,
              },
            })
          }
          const viewAfterNotice = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(viewAfterNotice.notices.length).toBe(0)

          const focusCalls: Array<{ readonly id: string, readonly tabId: string | undefined }> = []
          const focusRes = yield* executeCrewBoardAction({
            client: board,
            workspaceId: wsId,
            view: viewAfterNotice,
            action: { _tag: 'FocusMate', mateId },
            ui: cancelUi,
            onFocusMate: (id, tabId) =>
              Effect.sync(() => {
                focusCalls.push({ id, tabId })
                return true
              }),
          })
          expect(focusRes.closeAfter).toBe(true)
          expect(focusCalls).toEqual([
            { id: mateId, tabId: 'tab-pi-clean' },
          ])

          yield* executeCrewBoardAction({
            client: board,
            workspaceId: wsId,
            view: viewAfterNotice,
            action: { _tag: 'QuickWake', mateId },
            ui: {
              select: () => Effect.succeedNone,
              input: () => Effect.succeedSome('补跑一下回归抽查'),
              confirm: () => Effect.succeed(true),
              notify: () => Effect.void,
            },
          })
          const viewAfterWake = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const mView = Array.findFirst(viewAfterWake.mates, m => m.mate.mateId === mateId)
          expect(Option.isSome(mView) && mView.value.wakes.length >= 2).toBe(true)
        }),
      ))

    it.effect('keeps bare pi pure/independent, activates Firstmate only on explicit env, allows on-demand /crew and /takeover, reports/clears Herdr labels, and notifies on Nudge', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-surface-pi-' })
          const runtimeDir = path.join(sandbox, 'runtime')
          const configHome = path.join(sandbox, 'xdg-config')
          const wsRoot = path.join(sandbox, 'ws-pi')
          const nestedDir = path.join(wsRoot, 'packages', 'sub')
          const outsideDir = path.join(sandbox, 'plain-dir')
          yield* fs.makeDirectory(path.join(wsRoot, '.anchor'), { recursive: true })
          yield* fs.makeDirectory(nestedDir, { recursive: true })
          yield* fs.makeDirectory(outsideDir, { recursive: true })
          const wsId = yield* decodeWs('ws-pi')
          yield* fs.writeFileString(path.join(wsRoot, '.anchor', 'config.json'), `{"workspaceId":"${wsId}"}`)
          const anchorCfgDir = path.join(configHome, 'anchor')
          yield* fs.makeDirectory(anchorCfgDir, { recursive: true })
          yield* fs.writeFileString(
            path.join(anchorCfgDir, 'presets.json'),
            `{"presets":{"ds-opencode":{"host":"Pi","provider":"opencode-go","model":"deepseek-v4.1-flash","thinkingLevel":"max"},"gpt-astra":{"host":"Pi","provider":"openai","model":"gpt-6.3-astra","thinkingLevel":"high"}}}`,
          )
          yield* fs.writeFileString(
            path.join(anchorCfgDir, SURFACE_CONFIG_FILENAME),
            `{"roles":{"firstmate":"ds-opencode"},"workspaces":{}}`,
          )

          const paths: AnchorRuntimePaths = {
            runtimeDir,
            socketPath: path.join(runtimeDir, 'anchor.sock'),
            lockPath: path.join(runtimeDir, 'daemon.lock'),
            workspacesFile: path.join(runtimeDir, 'workspaces.json'),
          }
          const daemonScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void))
          yield* Layer.buildWithScope(
            makeAnchorDaemonLayer({
              paths,
              deliveryPort: makeHostDeliveryPort({
                codex: {
                  runner: () => Effect.succeed({ exitCode: 0, stdout: '', stderr: '' }),
                },
                herdrEnabled: false,
              }),
            }),
            daemonScope,
          )

          const bareEnvLayer = Layer.succeed(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({
              env: {
                ANCHOR_RUNTIME: runtimeDir,
                XDG_CONFIG_HOME: configHome,
                HERDR_PANE_ID: 'pane-bare',
              },
            }),
          )

          const spyBare = makeMemoryTerminalSurface({ enabled: true })
          const hostBare = makeFakePiHost({
            cwd: nestedDir,
            sessionFile: path.join(sandbox, 's-bare.jsonl'),
            deferCustomClose: true,
            models: [
              { provider: 'opencode-go', id: 'deepseek-v4.1-flash' },
              { provider: 'openai', id: 'gpt-6.3-astra' },
            ],
            onSelect: (title, choices) =>
              Str.includes('接管')(title)
                ? Option.getOrUndefined(Array.findFirst(choices, c => Str.includes('gpt-astra')(c)))
                : choices[0],
            onInput: () => '通过 SSE 刷新后直接选选项',
          })
          anchorPiExtension(hostBare.pi, { surface: spyBare.surface, extraLayer: bareEnvLayer })
          yield* Effect.addFinalizer(() =>
            hostBare.emit('session_shutdown').pipe(Effect.orElseSucceed(() => undefined)),
          )
          yield* hostBare.emit('session_start')

          expect(hostBare.getActiveTools()).toEqual(['read', 'bash'])
          expect(spyBare.reportedLabels.length).toBe(0)
          expect(hostBare.notifications.length).toBe(0)

          const explicitFmEnv1 = Layer.succeed(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({
              env: {
                ANCHOR_RUNTIME: runtimeDir,
                XDG_CONFIG_HOME: configHome,
                ANCHOR_WORKSPACE: wsId,
                ANCHOR_ROLE: 'firstmate',
                HERDR_PANE_ID: 'pane-fm-1',
              },
            }),
          )

          const spy1 = makeMemoryTerminalSurface({ enabled: true })
          const host1 = makeFakePiHost({
            cwd: nestedDir,
            sessionFile: path.join(sandbox, 's1.jsonl'),
            customAction: { _tag: 'FocusFirstmate' },
          })
          anchorPiExtension(host1.pi, { surface: spy1.surface, extraLayer: explicitFmEnv1 })
          yield* Effect.addFinalizer(() =>
            host1.emit('session_shutdown').pipe(Effect.orElseSucceed(() => undefined)),
          )
          yield* host1.emit('session_start')

          expect(host1.getActiveTools()).toContain('read')
          expect(host1.getActiveTools()).toContain('bash')
          expect(host1.getActiveTools()).toContain('anchor_wake')
          expect(host1.getActiveTools()).toContain('anchor_bg_run')
          expect(host1.getActiveTools()).not.toContain('anchor_mate_update')
          expect(host1.getActiveTools()).not.toContain('anchor_deliver_submit')

          for (let i = 0; i < 40; i++) {
            if (spy1.reportedLabels.length > 0)
              break
            yield* Effect.sleep('20 millis')
          }
          expect(spy1.reportedLabels).toEqual([
            { paneId: 'pane-fm-1', displayAgent: 'firstmate' },
          ])

          const explicitFmEnv2 = Layer.succeed(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({
              env: {
                ANCHOR_RUNTIME: runtimeDir,
                XDG_CONFIG_HOME: configHome,
                ANCHOR_WORKSPACE: wsId,
                ANCHOR_ROLE: 'firstmate',
                HERDR_PANE_ID: 'pane-fm-2',
              },
            }),
          )

          const spy2 = makeMemoryTerminalSurface({ enabled: true })
          const host2 = makeFakePiHost({
            cwd: wsRoot,
            sessionFile: path.join(sandbox, 's2.jsonl'),
          })
          anchorPiExtension(host2.pi, { surface: spy2.surface, extraLayer: explicitFmEnv2 })
          yield* Effect.addFinalizer(() =>
            host2.emit('session_shutdown').pipe(Effect.orElseSucceed(() => undefined)),
          )
          yield* host2.emit('session_start')

          expect(host2.getActiveTools()).toEqual(['read', 'bash', 'anchor_view'])
          expect(spy2.reportedLabels.length).toBe(0)

          const spy3 = makeMemoryTerminalSurface({ enabled: true })
          const host3 = makeFakePiHost({
            cwd: outsideDir,
            sessionFile: path.join(sandbox, 's3.jsonl'),
          })
          anchorPiExtension(host3.pi, { surface: spy3.surface, extraLayer: bareEnvLayer })
          yield* Effect.addFinalizer(() =>
            host3.emit('session_shutdown').pipe(Effect.orElseSucceed(() => undefined)),
          )
          yield* host3.emit('session_start')
          expect(host3.getActiveTools()).toEqual(['read', 'bash'])

          let overlayCycles = 0
          const crewCmdBare = hostBare.commands.crew
          expect(crewCmdBare).toBeDefined()
          const overlayPromise = crewCmdBare!.handler('', hostBare.ctx)
          for (let i = 0; i < 40; i++) {
            if (hostBare.getOverlayOpenCount() >= 1)
              break
            yield* Effect.sleep('20 millis')
          }
          expect(hostBare.getOverlayOpenCount()).toBe(1)

          const board = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Board' },
          })
          const mateId = yield* decodeMateId('m-nudge')
          yield* board.rest.mateCreate({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-m-nudge'),
              mateId,
              mandate: yield* decodeText('Nudge trigger mate'),
              standing: true,
            },
          })
          const disp = yield* board.rest.assignmentAttach({
            params: { workspaceId: wsId, mateId },
            payload: {
              opId: yield* decodeOpId('op-d-nudge'),
              binding: { _tag: 'Pi', sessionFile: yield* decodeText(path.join(sandbox, 'm-nudge.jsonl')) },
              instruction: yield* decodeText('Trigger user ask'),
            },
          })
          const mateClient = yield* makeScopedAnchorUdsClient({
            socketPath: paths.socketPath,
            caller: { _tag: 'Mate', mateId, generation: disp.assignment.generation },
          })
          const askNudgeId = yield* decodeAskId('ask-nudge')
          yield* mateClient.rest.askOpen({
            params: { workspaceId: wsId },
            payload: {
              opId: yield* decodeOpId('op-ask-nudge'),
              askId: askNudgeId,
              question: yield* decodeText('需要确认是否继续执行？'),
              options: [
                {
                  id: yield* decodeId('go'),
                  label: yield* decodeText('立即继续'),
                  tradeoff: yield* decodeText('直接进入下一步'),
                },
              ],
            },
          })

          for (let i = 0; i < 60; i++) {
            const rendered = Array.join(hostBare.renderCurrentOverlay(80), '\n')
            if (spy1.notifications.length > 0 && Str.includes('Inbox (1)')(rendered))
              break
            yield* Effect.sleep('50 millis')
          }
          expect(spy1.notifications.length).toBeGreaterThanOrEqual(1)
          expect(spy1.notifications[0]?.title).toBe('Anchor')
          expect(hostBare.getRenderRequests()).toBeGreaterThanOrEqual(1)
          hostBare.sendOverlayInput('\t')
          expect(Array.join(hostBare.renderCurrentOverlay(80), '\n')).toContain('ask-nudge')

          hostBare.sendOverlayInput('\r')
          for (let i = 0; i < 60; i++) {
            if (hostBare.getOverlayOpenCount() >= 2)
              break
            yield* Effect.sleep('25 millis')
          }
          expect(hostBare.getOverlayOpenCount()).toBe(2)

          const afterOverlayAsk = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const answered = Array.findFirst(afterOverlayAsk.asks, a => a.askId === askNudgeId && a.state._tag === 'Answered')
          expect(Option.isSome(answered)).toBe(true)
          if (Option.isSome(answered) && answered.value.state._tag === 'Answered') {
            overlayCycles = 1
            expect(answered.value.state.reply.selectedOptionId).toBe('go')
          }
          expect(overlayCycles).toBe(1)
          hostBare.sendOverlayInput('\x1B')
          yield* Effect.promise(() => overlayPromise)

          const crewCmd = host1.commands.crew
          expect(crewCmd).toBeDefined()
          if (crewCmd !== undefined)
            yield* Effect.promise(() => crewCmd.handler('', host1.ctx))
          expect(spy1.focused.length).toBe(1)
          expect(spy1.focused[0]?.displayAgent).toBe('firstmate')

          const takeoverCmdBare = hostBare.commands.takeover
          const releaseCmdBare = hostBare.commands.release
          expect(takeoverCmdBare).toBeDefined()
          expect(releaseCmdBare).toBeDefined()

          yield* Effect.promise(() => takeoverCmdBare!.handler('', hostBare.ctx))
          expect(hostBare.getActiveTools()).toContain('anchor_wake')
          expect(hostBare.getAppliedModelEvents()).toEqual([
            'model:openai/gpt-6.3-astra',
            'thinking:high',
          ])

          for (let i = 0; i < 40; i++) {
            if (spy1.clearedLabels.length > 0 && spyBare.reportedLabels.length > 0)
              break
            yield* Effect.sleep('25 millis')
          }
          expect(spy1.clearedLabels).toEqual(['pane-fm-1'])
          expect(host1.getActiveTools()).toEqual(['read', 'bash', 'anchor_view'])
          expect(spyBare.reportedLabels).toEqual([
            { paneId: 'pane-bare', displayAgent: 'firstmate' },
          ])

          const viewAfterTakeover = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          const genAfterTakeover = viewAfterTakeover.firstmateLease?.leaseGen
          expect(genAfterTakeover).toBeDefined()

          yield* Effect.promise(() => takeoverCmdBare!.handler('ds-opencode medium', hostBare.ctx))
          const viewAfterInPlaceSwitch = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(viewAfterInPlaceSwitch.firstmateLease?.leaseGen).toBe(genAfterTakeover)
          expect(hostBare.getAppliedModelEvents()).toEqual([
            'model:openai/gpt-6.3-astra',
            'thinking:high',
            'model:opencode-go/deepseek-v4.1-flash',
            'thinking:medium',
          ])

          yield* Effect.promise(() => releaseCmdBare!.handler('', hostBare.ctx))
          expect(hostBare.getActiveTools()).toEqual(['read', 'bash', 'anchor_view'])
          expect(spyBare.clearedLabels).toEqual(['pane-bare'])
          const viewAfterRelease = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          expect(viewAfterRelease.firstmateLease).toBeUndefined()
        }),
      ))

    it.effect('validates Herdr snapshot/context parsing, pane command quoting, in-place pane matching, station tab matching, and official plugins/herdr/herdr-plugin.toml manifest', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const sampleSnapshot = `{"result":{"snapshot":{"focused_pane_id":"p1","workspaces":[{"workspace_id":"w1","label":"firstmate"}],"panes":[{"workspace_id":"w1","tab_id":"tab-fm","pane_id":"p1","cwd":"/ws/alpha","foreground_cwd":"/ws/alpha/src","agent":"pi","display_agent":"firstmate"},{"workspace_id":"w1","tab_id":"tab-m1","pane_id":"p2","cwd":"/ws/alpha","agent":"pi","display_agent":"m-data"},{"workspace_id":"w1","tab_id":"tab-other","pane_id":"p3","cwd":"/ws/beta","agent":"pi","display_agent":"firstmate"}],"agents":[{"workspace_id":"w1","tab_id":"tab-m2","pane_id":"p4","display_agent":"m-pending","launch_pending":true}]}}}`
        const parsed = parseHerdrSnapshotJson(sampleSnapshot)
        expect(Option.isSome(parsed)).toBe(true)
        if (Option.isSome(parsed)) {
          expect(parsed.value.focused_pane_id).toBe('p1')
          expect(
            matchStationTabInSnapshot(parsed.value, {
              workspaceRoot: '/ws/alpha',
              displayAgent: 'firstmate',
            }),
          ).toEqual(Option.some('tab-fm'))
          expect(
            matchStationTabInSnapshot(parsed.value, {
              workspaceRoot: '/ws/alpha',
              displayAgent: 'ignored',
              herdrTabId: 'tab-m1',
            }),
          ).toEqual(Option.some('tab-m1'))
          expect(
            matchStationTabInSnapshot(parsed.value, {
              workspaceRoot: '/ws/alpha',
              displayAgent: 'm-pending',
            }),
          ).toEqual(Option.none())
        }
        expect(parseHerdrSnapshotJson('not-json')).toEqual(Option.none())

        const exitedShellWithStaleLabelSnap = parseHerdrSnapshotJson(`{"result":{"snapshot":{"workspaces":[{"workspace_id":"wK","label":"firstmate"},{"workspace_id":"wM","label":"m-data"}],"panes":[{"workspace_id":"wK","tab_id":"wK:t4","pane_id":"wK:p4","cwd":"/ws/alpha","display_agent":"firstmate"},{"workspace_id":"wM","tab_id":"wM:t1","pane_id":"wM:p1","cwd":"/ws/alpha"}],"agents":[]}}}`)
        expect(Option.isSome(exitedShellWithStaleLabelSnap)).toBe(true)
        if (Option.isSome(exitedShellWithStaleLabelSnap)) {
          expect(
            matchStationTabInSnapshot(exitedShellWithStaleLabelSnap.value, {
              workspaceRoot: '/ws/alpha',
              displayAgent: 'firstmate',
            }),
          ).toEqual(Option.none())
          expect(
            findClaimableIdlePaneInSnapshot(exitedShellWithStaleLabelSnap.value, {
              workspaceRoot: '/ws/alpha',
              workspaceLabel: 'firstmate',
            }),
          ).toEqual(Option.some({
            kind: 'existing_ws',
            workspaceId: 'wK',
            tabId: 'wK:t4',
            paneId: 'wK:p4',
          }))
          expect(
            findCurrentInPlaceFirstmatePane(exitedShellWithStaleLabelSnap.value, {
              currentPaneId: 'wK:p4',
              workspaceRoot: '/ws/alpha',
              workspaceLabel: 'firstmate',
            }),
          ).toEqual(Option.some({
            kind: 'existing_ws',
            workspaceId: 'wK',
            tabId: 'wK:t4',
            paneId: 'wK:p4',
          }))
          expect(
            findCurrentInPlaceFirstmatePane(exitedShellWithStaleLabelSnap.value, {
              currentPaneId: 'wM:p1',
              workspaceRoot: '/ws/alpha',
              workspaceLabel: 'firstmate',
            }),
          ).toEqual(Option.none())
        }

        const parsedCtx = parseHerdrPluginContextJson(`{"focused_pane_id":"p1","focused_pane_cwd":"/ws/alpha/sub","workspace_cwd":"/ws/alpha"}`)
        expect(Option.isSome(parsedCtx)).toBe(true)
        if (Option.isSome(parsedCtx)) {
          expect(parsedCtx.value.focused_pane_cwd).toBe('/ws/alpha/sub')
          expect(parsedCtx.value.focused_pane_id).toBe('p1')
        }

        const wsCmdId = yield* decodeWs('sayori')
        expect(
          buildFirstmatePaneCommand(wsCmdId, [
            '--model',
            'opencode-go/deepseek-v4.1-flash',
            '--thinking',
            'max',
            '--note',
            'hello world',
          ]),
        ).toBe(`env ANCHOR_WORKSPACE=sayori ANCHOR_ROLE=firstmate pi --model opencode-go/deepseek-v4.1-flash --thinking max --note 'hello world'`)

        const liveAgentSnap = parseHerdrSnapshotJson(`{"result":{"snapshot":{"workspaces":[{"workspace_id":"wK","label":"firstmate"}],"panes":[{"workspace_id":"wK","tab_id":"wK:t4","pane_id":"wK:p4","cwd":"/ws/alpha","agent":"pi","display_agent":"firstmate"}],"agents":[{"workspace_id":"wK","tab_id":"wK:t4","pane_id":"wK:p4","agent":"pi","display_agent":"firstmate","agent_status":"idle"}]}}}`)
        expect(Option.isSome(liveAgentSnap)).toBe(true)
        if (Option.isSome(liveAgentSnap)) {
          expect(
            findLiveFirstmateTabInSnapshot(liveAgentSnap.value, {
              workspaceRoot: '/ws/alpha',
            }),
          ).toEqual(Option.some('wK:t4'))
        }

        const idleExistingSnap = parseHerdrSnapshotJson(`{"result":{"snapshot":{"workspaces":[{"workspace_id":"wK","label":"firstmate"}],"panes":[{"workspace_id":"wK","tab_id":"wK:t3","pane_id":"wK:p3","cwd":"/ws/alpha"}],"agents":[]}}}`)
        expect(Option.isSome(idleExistingSnap)).toBe(true)
        if (Option.isSome(idleExistingSnap)) {
          expect(
            findClaimableIdlePaneInSnapshot(idleExistingSnap.value, {
              workspaceRoot: '/ws/alpha',
              workspaceLabel: 'firstmate',
            }),
          ).toEqual(Option.some({
            kind: 'existing_ws',
            workspaceId: 'wK',
            tabId: 'wK:t3',
            paneId: 'wK:p3',
          }))
          expect(
            findClaimableIdlePaneInSnapshot(idleExistingSnap.value, {
              workspaceRoot: '/ws/other',
              workspaceLabel: 'firstmate',
            }),
          ).toEqual(Option.none())
        }

        const freshDefaultSnap = parseHerdrSnapshotJson(`{"result":{"snapshot":{"workspaces":[{"workspace_id":"w1","label":"Workspace 1"}],"panes":[{"workspace_id":"w1","tab_id":"w1:t1","pane_id":"w1:p1","cwd":"/ws/alpha"}],"agents":[]}}}`)
        expect(Option.isSome(freshDefaultSnap)).toBe(true)
        if (Option.isSome(freshDefaultSnap)) {
          expect(
            findClaimableIdlePaneInSnapshot(freshDefaultSnap.value, {
              workspaceRoot: '/ws/alpha',
              workspaceLabel: 'firstmate',
            }),
          ).toEqual(Option.some({
            kind: 'default_first_window',
            workspaceId: 'w1',
            tabId: 'w1:t1',
            paneId: 'w1:p1',
          }))
        }

        expect(isIdleShellProcessInfo({
          shell_pid: 100,
          foreground_process_group_id: 100,
          foreground_processes: [
            { pid: 100 },
          ],
        })).toBe(true)
        expect(isIdleShellProcessInfo({
          shell_pid: 100,
          foreground_process_group_id: 205,
          foreground_processes: [
            { pid: 100 },
            { pid: 205 },
          ],
        })).toBe(false)

        const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
        const pluginDir = path.join(repoRoot, 'plugins', 'herdr')
        const manifestPath = path.join(pluginDir, 'herdr-plugin.toml')
        const manifest = yield* fs.readFileString(manifestPath)
        expect(manifest).toContain('id = "anchor"')
        expect(manifest).toContain('min_herdr_version = "0.9.0"')
        expect(manifest).toContain('[[panes]]')
        expect(manifest).toContain('placement = "popup"')
        expect(manifest).toContain('[[actions]]')
        expect(manifest).toContain('id = "anchor-crew"')
        expect(manifest).toContain('id = "anchor-home"')
        expect(manifest).not.toContain('config.toml')

        const pluginFiles = yield* fs.readDirectory(pluginDir)
        expect(pluginFiles).toEqual(['herdr-plugin.toml'])
      }))

    it.effect('persists lease sessionFile, tracks busy/online turns, honors ANCHOR_TAKEOVER, and forwards open --session', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: 'anchor-handoff-contract-' })
        const runtimeDir = path.join(sandbox, 'runtime')
        const configHome = path.join(sandbox, 'config')
        const configDir = path.join(configHome, 'anchor')
        const wsRoot = path.join(sandbox, 'ws-handoff')
        yield* fs.makeDirectory(path.join(wsRoot, '.anchor'), { recursive: true })
        yield* fs.makeDirectory(configDir, { recursive: true })
        const wsId = yield* decodeWs('handoff')
        yield* fs.writeFileString(path.join(wsRoot, '.anchor', 'config.json'), `{"workspaceId":"${wsId}"}`)
        yield* fs.writeFileString(
          path.join(configDir, SURFACE_CONFIG_FILENAME),
          `{"herdr":{"enabled":true},"workspaces":{"${wsId}":{"rootPath":"${wsRoot}"}}}`,
        )

        const paths: AnchorRuntimePaths = {
          runtimeDir,
          socketPath: path.join(runtimeDir, 'anchor.sock'),
          lockPath: path.join(runtimeDir, 'daemon.lock'),
          workspacesFile: path.join(runtimeDir, 'workspaces.json'),
        }
        const daemonScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(daemonScope, Exit.void))
        yield* Layer.buildWithScope(
          makeAnchorDaemonLayer({
            paths,
            deliveryPort: makeHostDeliveryPort({
              codex: {
                runner: () => Effect.succeed({ exitCode: 0, stdout: '', stderr: '' }),
              },
              herdrEnabled: false,
            }),
          }),
          daemonScope,
        )

        const env1 = Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: {
              ANCHOR_RUNTIME: runtimeDir,
              XDG_CONFIG_HOME: configHome,
              ANCHOR_WORKSPACE: wsId,
              ANCHOR_ROLE: 'firstmate',
            },
          }),
        )
        const session1 = path.join(sandbox, 'fm-1.jsonl')
        const host1 = makeFakePiHost({ cwd: wsRoot, sessionFile: session1 })
        const spy1 = makeMemoryTerminalSurface({ enabled: false })
        anchorPiExtension(host1.pi, { surface: spy1.surface, extraLayer: env1 })
        yield* Effect.addFinalizer(() =>
          host1.emit('session_shutdown').pipe(Effect.orElseSucceed(() => undefined)),
        )
        yield* host1.emit('session_start')

        const board = yield* makeScopedAnchorUdsClient({
          socketPath: paths.socketPath,
          caller: { _tag: 'Board' },
        })
        const view1 = yield* board.rest.view({
          params: { workspaceId: wsId },
        })
        expect(view1.firstmateLease?.sessionFile).toBe(session1)
        expect(view1.firstmatePresence?.status).toBe('online')

        yield* host1.emit('agent_start')
        let seenBusy = false
        for (let i = 0; i < 40; i++) {
          const v = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          if (v.firstmatePresence?.status === 'busy') {
            seenBusy = true
            break
          }
          yield* Effect.sleep('25 millis')
        }
        expect(seenBusy).toBe(true)

        yield* host1.emit('agent_settled')
        let seenOnlineAgain = false
        for (let i = 0; i < 40; i++) {
          const v = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          if (v.firstmatePresence?.status === 'online') {
            seenOnlineAgain = true
            break
          }
          yield* Effect.sleep('25 millis')
        }
        expect(seenOnlineAgain).toBe(true)

        const envTakeover = Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: {
              ANCHOR_RUNTIME: runtimeDir,
              XDG_CONFIG_HOME: configHome,
              ANCHOR_WORKSPACE: wsId,
              ANCHOR_ROLE: 'firstmate',
              ANCHOR_TAKEOVER: '1',
            },
          }),
        )
        const session2 = path.join(sandbox, 'fm-2.jsonl')
        const host2 = makeFakePiHost({ cwd: wsRoot, sessionFile: session2 })
        const spy2 = makeMemoryTerminalSurface({ enabled: false })
        anchorPiExtension(host2.pi, { surface: spy2.surface, extraLayer: envTakeover })
        yield* Effect.addFinalizer(() =>
          host2.emit('session_shutdown').pipe(Effect.orElseSucceed(() => undefined)),
        )
        yield* host2.emit('session_start')

        const view2 = yield* board.rest.view({
          params: { workspaceId: wsId },
        })
        expect(view2.firstmateLease?.sessionFile).toBe(session2)
        expect(view2.firstmateLease?.leaseGen).toBeGreaterThan(view1.firstmateLease!.leaseGen)

        // Wait for host1 to settle into Observer after losing its SSE stream.
        for (let i = 0; i < 40; i++) {
          if (!host1.getActiveTools().includes('anchor_wake'))
            break
          yield* Effect.sleep('25 millis')
        }
        expect(host1.getActiveTools().includes('anchor_wake')).toBe(false)

        // While host2 is busy, host1 before_agent_start must NOT steal the lease.
        yield* host2.emit('agent_start')
        for (let i = 0; i < 40; i++) {
          const v = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          if (v.firstmatePresence?.status === 'busy')
            break
          yield* Effect.sleep('25 millis')
        }
        yield* host1.emit('before_agent_start')
        const viewWhileBusy = yield* board.rest.view({
          params: { workspaceId: wsId },
        })
        expect(viewWhileBusy.firstmateLease?.leaseGen).toBe(view2.firstmateLease!.leaseGen)
        expect(host1.getActiveTools().includes('anchor_wake')).toBe(false)

        // Once host2 settles back to online (idle), host1 silently reacquires Firstmate on before_agent_start.
        yield* host2.emit('agent_settled')
        for (let i = 0; i < 40; i++) {
          const v = yield* board.rest.view({
            params: { workspaceId: wsId },
          })
          if (v.firstmatePresence?.status === 'online')
            break
          yield* Effect.sleep('25 millis')
        }
        yield* host1.emit('before_agent_start')
        const viewReacquired = yield* board.rest.view({
          params: { workspaceId: wsId },
        })
        expect(viewReacquired.firstmateLease?.leaseGen).toBeGreaterThan(view2.firstmateLease!.leaseGen)
        expect(viewReacquired.firstmateLease?.sessionFile).toBe(session1)
        expect(host1.getActiveTools().includes('anchor_wake')).toBe(true)

        // Explicit /release must NOT auto-reacquire on before_agent_start.
        yield* Effect.promise(() => host1.commands.release!.handler('', host1.ctx))
        expect(host1.getActiveTools().includes('anchor_wake')).toBe(false)
        yield* host1.emit('before_agent_start')
        expect(host1.getActiveTools().includes('anchor_wake')).toBe(false)

        // Explicit /takeover restores Firstmate lease cleanly.
        yield* Effect.promise(() => host1.commands.takeover!.handler('keep', host1.ctx))
        expect(host1.getActiveTools().includes('anchor_wake')).toBe(true)
        const viewAfterTakeover = yield* board.rest.view({
          params: { workspaceId: wsId },
        })
        const leaseIdemOpId = yield* decodeOpId('op-lease-session-idem')
        const holderText = yield* decodeText(viewAfterTakeover.firstmateLease!.holderId)
        const session3 = yield* decodeText(path.join(sandbox, 'fm-3.jsonl'))
        const session4 = yield* decodeText(path.join(sandbox, 'fm-4.jsonl'))
        const updatedLease = yield* board.rest.leaseAcquire({
          params: { workspaceId: wsId },
          payload: {
            opId: leaseIdemOpId,
            holderId: holderText,
            sessionFile: session3,
            takeover: false,
          },
        })
        expect(updatedLease.acquired).toBe(true)
        expect(updatedLease.lease.sessionFile).toBe(session3)
        expect(updatedLease.revision).toBeGreaterThan(viewAfterTakeover.revision)

        const replayedLease = yield* board.rest.leaseAcquire({
          params: { workspaceId: wsId },
          payload: {
            opId: leaseIdemOpId,
            holderId: holderText,
            sessionFile: session3,
            takeover: false,
          },
        })
        expect(replayedLease.revision).toBe(updatedLease.revision)
        expect(replayedLease.lease.sessionFile).toBe(session3)

        const mismatchExit = yield* Effect.exit(
          board.rest.leaseAcquire({
            params: { workspaceId: wsId },
            payload: {
              opId: leaseIdemOpId,
              holderId: holderText,
              sessionFile: session4,
              takeover: false,
            },
          }),
        )
        expect(Exit.isFailure(mismatchExit)).toBe(true)

        const openSpy = makeMemoryTerminalSurface({ enabled: true })
        yield* runOpenWorkspace({
          workspaceArg: Option.some(wsId),
          presetArg: Option.none(),
          sessionArg: Option.some(session2),
          dryRun: true,
          noAttach: true,
          cwd: wsRoot,
        }).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({
              env: { ANCHOR_RUNTIME: runtimeDir, XDG_CONFIG_HOME: configHome },
            }),
          ),
          Effect.provideService(TerminalSurface, openSpy.surface),
          Effect.provideService(CliTty, { isTty: false }),
          Effect.provideService(CliSurfacePrompt, {
            select: () => Effect.succeedNone,
          }),
        )
        expect(openSpy.opened.length).toBe(1)
        expect(openSpy.opened[0]?.explicitSessionFile).toBe(session2)
        expect(openSpy.opened[0]?.piArgs).toContain('--session')
        expect(openSpy.opened[0]?.piArgs).toContain(session2)
      }))
  })
})
