import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { PresetModelSnapshot, WorkspaceId } from '@/wire'
import { Array, Effect, Option, Predicate, Record, String } from 'effect'

const PI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number]

function parseThinkingLevel(raw: string | undefined): PiThinkingLevel | undefined {
  if (raw === undefined)
    return undefined
  const trimmed = String.toLowerCase(String.trim(raw))
  for (const level of PI_THINKING_LEVELS) {
    if (level === trimmed)
      return level
  }
  return undefined
}

interface PresetApplyOutcome {
  readonly appliedParts: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
}

export const applyModelAndThinkingToPi = Effect.fnUntraced(function* (
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: {
    readonly preset?: PresetModelSnapshot | undefined
    readonly thinkingOverride?: PiThinkingLevel | undefined
  },
) {
  const appliedParts: Array<string> = []
  const warnings: Array<string> = []
  const preset = options.preset

  if (preset?.model !== undefined) {
    const registry = ctx.modelRegistry
    let foundModel: ReturnType<ExtensionContext['modelRegistry']['find']>
    if (Predicate.isObject(registry)) {
      if (preset.provider !== undefined && Predicate.isFunction(registry.find)) {
        foundModel = registry.find(preset.provider, preset.model)
      }
      else if (Predicate.isFunction(registry.getAll)) {
        const matched = Array.findFirst(registry.getAll(), m => m.id === preset.model)
        foundModel = Option.getOrUndefined(matched)
      }
    }
    const label = preset.provider !== undefined
      ? `${preset.provider}/${preset.model}`
      : preset.model
    if (foundModel === undefined) {
      warnings.push(`模型 ${label} 未在当前 Pi 注册表中找到`)
    }
    else if (!Predicate.isFunction(pi.setModel)) {
      warnings.push('当前 Pi 宿主不支持会话内切换模型')
    }
    else {
      const targetModel = foundModel
      const modelRes = yield* Effect.tryPromise({
        try: () => pi.setModel(targetModel),
        catch: err => globalThis.String(err),
      }).pipe(Effect.result)
      if (modelRes._tag === 'Success') {
        if (modelRes.success)
          appliedParts.push(`${targetModel.provider}/${targetModel.id}`)
        else
          warnings.push(`模型 ${targetModel.provider}/${targetModel.id} 认证未配置，未切换`)
      }
      else {
        warnings.push(`切换模型 ${label} 失败：${modelRes.failure}`)
      }
    }
  }

  const rawThinking = options.thinkingOverride ?? preset?.thinkingLevel
  if (rawThinking !== undefined) {
    const parsed = parseThinkingLevel(rawThinking)
    if (parsed === undefined) {
      warnings.push(`不支持的思考强度 "${rawThinking}"`)
    }
    else if (!Predicate.isFunction(pi.setThinkingLevel)) {
      warnings.push('当前 Pi 宿主不支持会话内切换思考强度')
    }
    else {
      const thinkRes = yield* Effect.try({
        try: () => {
          pi.setThinkingLevel(parsed)
        },
        catch: err => globalThis.String(err),
      }).pipe(Effect.result)
      if (thinkRes._tag === 'Success')
        appliedParts.push(`thinking=${parsed}`)
      else
        warnings.push(`切换思考强度 ${parsed} 失败：${thinkRes.failure}`)
    }
  }

  return { appliedParts, warnings } satisfies PresetApplyOutcome
})

function formatPresetChoiceLabel(
  presetId: string,
  snap: PresetModelSnapshot,
  isDefaultFirstmate: boolean,
): string {
  const modelPart = snap.model !== undefined
    ? (snap.provider !== undefined
        ? `${snap.provider}/${snap.model}`
        : snap.model)
    : '(默认模型)'
  const thinkingPart = snap.thinkingLevel !== undefined
    ? `, thinking=${snap.thinkingLevel}`
    : ''
  const tag = isDefaultFirstmate
    ? ' [默认 Firstmate]'
    : ''
  return `${presetId}${tag} · ${modelPart}${thinkingPart}`
}

type TakeoverPresetSelection
  = | { readonly _tag: 'Cancelled' }
    | { readonly _tag: 'Error', readonly message: string }
    | {
      readonly _tag: 'Selected'
      readonly presetId?: string | undefined
      readonly preset?: PresetModelSnapshot | undefined
      readonly thinkingOverride?: PiThinkingLevel | undefined
    }

export const selectTakeoverPreset = Effect.fnUntraced(function* (input: {
  readonly args: string
  readonly ctx: ExtensionContext
  readonly workspaceId: WorkspaceId
  readonly alreadyFirstmate: boolean
  readonly piPresets: Readonly<Record<string, PresetModelSnapshot>>
  readonly defaultFirstmatePreset?: string | undefined
}) {
  const { args, ctx, workspaceId, alreadyFirstmate, piPresets, defaultFirstmatePreset } = input
  const trimmedArgs = String.trim(args)
  const argParts = trimmedArgs.length > 0
    ? Array.filter(String.split(/\s+/u)(trimmedArgs), part => part.length > 0)
    : []

  if (argParts.length > 0) {
    const firstArg = argParts[0]!
    const secondArg = argParts[1]
    if (String.toLowerCase(firstArg) === 'keep') {
      if (secondArg === undefined)
        return { _tag: 'Selected' as const } satisfies TakeoverPresetSelection
      const parsedLevel = parseThinkingLevel(secondArg)
      if (parsedLevel === undefined) {
        return {
          _tag: 'Error' as const,
          message: `不支持的思考强度 "${secondArg}"（可选：${Array.join(PI_THINKING_LEVELS, ', ')}）。`,
        } satisfies TakeoverPresetSelection
      }
      return { _tag: 'Selected' as const, thinkingOverride: parsedLevel } satisfies TakeoverPresetSelection
    }

    const matchOpt = Record.get(piPresets, firstArg)
    if (Option.isNone(matchOpt)) {
      const parsedDirectLevel = parseThinkingLevel(firstArg)
      if (parsedDirectLevel !== undefined && secondArg === undefined)
        return { _tag: 'Selected' as const, thinkingOverride: parsedDirectLevel } satisfies TakeoverPresetSelection
      const available = Record.keys(piPresets)
      const hint = available.length > 0
        ? `（可用预设：${Array.join(available, ', ')}，或传 keep / 思考强度）`
        : '（未配置 Pi 预设，可传 keep 或思考强度）'
      return {
        _tag: 'Error' as const,
        message: `未找到 Pi 预设 "${firstArg}"${hint}。`,
      } satisfies TakeoverPresetSelection
    }

    if (secondArg !== undefined) {
      const parsedLevel = parseThinkingLevel(secondArg)
      if (parsedLevel === undefined) {
        return {
          _tag: 'Error' as const,
          message: `不支持的思考强度 "${secondArg}"（可选：${Array.join(PI_THINKING_LEVELS, ', ')}）。`,
        } satisfies TakeoverPresetSelection
      }
      return {
        _tag: 'Selected' as const,
        presetId: firstArg,
        preset: matchOpt.value,
        thinkingOverride: parsedLevel,
      } satisfies TakeoverPresetSelection
    }

    return {
      _tag: 'Selected' as const,
      presetId: firstArg,
      preset: matchOpt.value,
    } satisfies TakeoverPresetSelection
  }

  if (!ctx.hasUI)
    return { _tag: 'Selected' as const } satisfies TakeoverPresetSelection

  const presetEntries = Record.toEntries(piPresets)
  const orderedEntries: Array<readonly [string, PresetModelSnapshot]> = []
  if (defaultFirstmatePreset !== undefined) {
    const defSnap = Record.get(piPresets, defaultFirstmatePreset)
    if (Option.isSome(defSnap))
      orderedEntries.push([defaultFirstmatePreset, defSnap.value])
  }
  for (const entry of presetEntries) {
    if (entry[0] !== defaultFirstmatePreset)
      orderedEntries.push(entry)
  }
  const keepLabel = '保持当前模型与思考强度'
  const thinkingOnlyLabel = '仅切换思考强度...'
  const labelToEntry = new Map<string, readonly [string, PresetModelSnapshot]>()
  const choiceLabels: Array<string> = []
  for (const [id, snap] of orderedEntries) {
    const label = formatPresetChoiceLabel(id, snap, id === defaultFirstmatePreset)
    labelToEntry.set(label, [id, snap])
    choiceLabels.push(label)
  }
  choiceLabels.push(thinkingOnlyLabel)
  choiceLabels.push(keepLabel)

  const title = alreadyFirstmate
    ? `切换 ${workspaceId} Firstmate 模型与思考强度`
    : `接管 ${workspaceId} Firstmate：选择模型与思考强度`
  const picked = yield* Effect.promise(() => ctx.ui.select(title, choiceLabels))
  if (picked === undefined)
    return { _tag: 'Cancelled' as const } satisfies TakeoverPresetSelection

  if (picked === thinkingOnlyLabel) {
    const levelPicked = yield* Effect.promise(() =>
      ctx.ui.select('选择思考强度（保持当前模型）', [...PI_THINKING_LEVELS]),
    )
    if (levelPicked === undefined)
      return { _tag: 'Cancelled' as const } satisfies TakeoverPresetSelection
    return {
      _tag: 'Selected' as const,
      thinkingOverride: parseThinkingLevel(levelPicked),
    } satisfies TakeoverPresetSelection
  }

  if (picked === keepLabel)
    return { _tag: 'Selected' as const } satisfies TakeoverPresetSelection

  const matched = labelToEntry.get(picked)
  if (matched !== undefined) {
    return {
      _tag: 'Selected' as const,
      presetId: matched[0],
      preset: matched[1],
    } satisfies TakeoverPresetSelection
  }
  return { _tag: 'Selected' as const } satisfies TakeoverPresetSelection
})
