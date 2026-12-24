import type { CrewBoardAction } from './crew-view'
import type { DecisionDraft, Generation, makeScopedAnchorUdsClient, WorkspaceId, WorkspaceMateView, WorkspaceView } from '@/wire'
import { pid } from 'node:process'
import { Array, Clock, Effect, Option, Random, Schema, String as Str } from 'effect'
import { DecisionId, Fault, Id, OpId, Text } from '@/wire'

const decodeOpId = Schema.decodeEffect(OpId)
const decodeText = Schema.decodeEffect(Text)
const decodeDecisionId = Schema.decodeEffect(DecisionId)
const decodeId = Schema.decodeEffect(Id)
const isFault = Schema.is(Fault)

export interface CrewBoardPromptUi {
  readonly select: (title: string, choices: ReadonlyArray<string>) => Effect.Effect<Option.Option<string>>
  readonly multiSelect?: (title: string, choices: ReadonlyArray<string>) => Effect.Effect<Option.Option<ReadonlyArray<string>>>
  readonly input: (title: string, placeholder?: string) => Effect.Effect<Option.Option<string>>
  readonly confirm: (title: string, message: string) => Effect.Effect<boolean>
  readonly notify: (message: string, level: 'info' | 'warning' | 'error') => Effect.Effect<void>
}

export interface ExecuteBoardActionOptions {
  readonly client: Effect.Success<ReturnType<typeof makeScopedAnchorUdsClient>>
  readonly workspaceId: WorkspaceId
  readonly view: WorkspaceView
  readonly action: Exclude<CrewBoardAction, { readonly _tag: 'Close' | 'Refresh' }>
  readonly ui: CrewBoardPromptUi
  readonly onFocusFirstmate?: (() => Effect.Effect<boolean>) | undefined
  readonly onFocusMate?: ((mateId: string, herdrTabId?: string) => Effect.Effect<boolean>) | undefined
}

export interface BoardActionResult {
  readonly closeAfter: boolean
  readonly banner?: string | undefined
}

function toFault(err: unknown): Fault {
  return isFault(err)
    ? err
    : Fault.make({
        code: 'INTERNAL',
        message: globalThis.String(err),
      })
}

function extractHerdrTabId(mateView: WorkspaceMateView | undefined): string | undefined {
  const assignment = mateView?.assignment
  if (assignment === undefined || assignment.state._tag === 'Unbound')
    return undefined
  const binding = assignment.state._tag === 'Managed'
    ? assignment.state.handle.binding
    : assignment.state.binding
  if (binding._tag === 'Pi' || binding._tag === 'AgyCli')
    return binding.herdrTabId
  return undefined
}

const makeBoardOpId = Effect.fnUntraced(function* (prefix: string) {
  const now = yield* Clock.currentTimeMillis
  const nonce = yield* Random.nextIntBetween(0, 1_679_616)
  return yield* decodeOpId(`${prefix}-${now}-${pid}-${nonce.toString(36)}`).pipe(
    Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
  )
})

function selectTypedChoice<A>(
  ui: CrewBoardPromptUi,
  title: string,
  entries: ReadonlyArray<{ readonly label: string, readonly value: A }>,
): Effect.Effect<Option.Option<A>> {
  return ui.select(title, Array.map(entries, e => e.label)).pipe(
    Effect.map(pickedOpt =>
      Option.flatMap(pickedOpt, pickedLabel =>
        Option.map(Array.findFirst(entries, e => e.label === pickedLabel), e => e.value))),
  )
}

export const executeCrewBoardAction = Effect.fn('hosts/tui/board-actions/executeCrewBoardAction')(function* (
  options: ExecuteBoardActionOptions,
): Effect.fn.Return<BoardActionResult, Fault> {
  const { client, workspaceId, view, action, ui } = options

  if (action._tag === 'FocusFirstmate') {
    const ok = options.onFocusFirstmate !== undefined
      ? yield* options.onFocusFirstmate()
      : false
    if (ok)
      return { closeAfter: true }
    const msg = '未找到可聚焦的 Firstmate 窗格（请确认 Herdr 已启用且 Firstmate 在岗）'
    yield* ui.notify(msg, 'warning')
    return { closeAfter: false, banner: msg }
  }

  if (action._tag === 'FocusMate') {
    const mateView = Option.getOrUndefined(Array.findFirst(view.mates, m => m.mate.mateId === action.mateId))
    const herdrTabId = extractHerdrTabId(mateView)
    const ok = options.onFocusMate !== undefined
      ? yield* options.onFocusMate(action.mateId, herdrTabId)
      : false
    if (ok)
      return { closeAfter: true }
    const msg = `未找到 ${action.mateId} 的可聚焦 Herdr 窗格`
    yield* ui.notify(msg, 'warning')
    return { closeAfter: false, banner: msg }
  }

  if (action._tag === 'QuickWake') {
    const rawOpt = yield* ui.input(`直达唤醒 Mate ${action.mateId}`, '输入给 Mate 的原话...')
    if (Option.isNone(rawOpt))
      return { closeAfter: false }
    const trimmed = Str.trim(rawOpt.value)
    if (trimmed.length === 0)
      return { closeAfter: false }
    const opId = yield* makeBoardOpId('crew-wake')
    const userQuote = yield* decodeText(trimmed).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
    )
    yield* client.rest
      .wakeSend({
        params: { workspaceId },
        payload: {
          opId,
          target: { _tag: 'Mate', mateId: action.mateId },
          userQuote,
        },
      })
      .pipe(Effect.mapError(toFault))
    yield* ui.notify(`已排队直达唤醒 ${action.mateId}`, 'info')
    return { closeAfter: false, banner: `已唤醒 ${action.mateId}` }
  }

  const item = action.item

  if (item._tag === 'AskWaitingUser') {
    const fullAskOpt = Array.findFirst(view.asks, a => a.askId === item.askId)
    const expectedVersion = Option.isSome(fullAskOpt)
      ? fullAskOpt.value.version
      : (1 as Generation)
    let selectedOptionId: Id | undefined
    let defaultQuote = ''

    if (Option.isSome(fullAskOpt) && fullAskOpt.value.options.length > 0) {
      type AskChoice
        = | { readonly _tag: 'Option', readonly id: string, readonly label: string }
          | { readonly _tag: 'FreeText' }
          | { readonly _tag: 'Cancel' }

      const optChoices: Array<{ readonly label: string, readonly value: AskChoice }> = [
        ...Array.map(fullAskOpt.value.options, o => ({
          label: `[${o.id}] ${o.label} — ${o.tradeoff}`,
          value: { _tag: 'Option' as const, id: o.id, label: o.label } satisfies AskChoice,
        })),
        {
          label: '自由文本回复',
          value: { _tag: 'FreeText' },
        },
        {
          label: '取消',
          value: { _tag: 'Cancel' },
        },
      ]
      const pickedOpt = yield* selectTypedChoice(ui, `回复 Ask ${item.askId}：${item.question}`, optChoices)
      if (Option.isNone(pickedOpt) || pickedOpt.value._tag === 'Cancel')
        return { closeAfter: false }
      if (pickedOpt.value._tag === 'Option') {
        selectedOptionId = yield* decodeId(pickedOpt.value.id).pipe(
          Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
        )
        defaultQuote = pickedOpt.value.label
      }
    }

    const rawOpt = yield* ui.input(
      selectedOptionId !== undefined
        ? `确认或补充说明（回车沿用：${defaultQuote}）`
        : `回复 Ask ${item.askId}：${item.question}`,
      selectedOptionId !== undefined
        ? defaultQuote
        : '输入你的答复...',
    )
    if (Option.isNone(rawOpt))
      return { closeAfter: false }
    const trimmed = Str.trim(rawOpt.value) || defaultQuote
    if (trimmed.length === 0)
      return { closeAfter: false }

    const opId = yield* makeBoardOpId('crew-ask-reply')
    const quote = yield* decodeText(trimmed).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
    )
    yield* client.rest
      .askReply({
        params: { workspaceId, askId: item.askId },
        payload: {
          opId,
          expectedVersion,
          quote,
          ...(selectedOptionId !== undefined
            ? { selectedOptionId }
            : {}),
        },
      })
      .pipe(Effect.mapError(toFault))
    yield* ui.notify(`已回复 Ask ${item.askId}`, 'info')
    return { closeAfter: false, banner: `已回复 ${item.askId}` }
  }

  if (item._tag === 'DeliverWaitingUser') {
    const fullDeliverOpt = Array.findFirst(view.delivers, d => d.deliverId === item.deliverId)
    const choiceOpt = yield* selectTypedChoice(
      ui,
      `交卷 ${item.deliverId}（${item.trackId}）`,
      [
        { label: '验收通过 (Accept)', value: 'accept' as const },
        { label: '退回返工 (Reject)', value: 'reject' as const },
        { label: '要求补证 (Request Evidence)', value: 'evidence' as const },
        { label: '取消', value: 'cancel' as const },
      ],
    )
    if (Option.isNone(choiceOpt) || choiceOpt.value === 'cancel')
      return { closeAfter: false }

    if (choiceOpt.value === 'accept') {
      const promotedDecisions: Array<DecisionDraft> = []
      const assumptions = Option.isSome(fullDeliverOpt)
        ? fullDeliverOpt.value.assumptions
        : []
      if (assumptions.length > 0) {
        let chosen: ReadonlyArray<string> = []
        if (ui.multiSelect !== undefined) {
          const pickedOpt = yield* ui.multiSelect(
            `勾选要晋升为重决定的假设（${item.deliverId}）`,
            assumptions,
          )
          if (Option.isNone(pickedOpt))
            return { closeAfter: false }
          chosen = pickedOpt.value
        }
        else {
          for (const assumption of assumptions) {
            const decisionOpt = yield* selectTypedChoice(
              ui,
              `假设处理：${assumption}`,
              [
                { label: '晋升为重决定', value: 'promote' as const },
                { label: '保留为普通假设', value: 'keep' as const },
                { label: '取消验收', value: 'cancel' as const },
              ],
            )
            if (Option.isNone(decisionOpt) || decisionOpt.value === 'cancel')
              return { closeAfter: false }
            if (decisionOpt.value === 'promote')
              chosen = [...chosen, assumption]
          }
        }
        const now = yield* Clock.currentTimeMillis
        for (let idx = 0; idx < chosen.length; idx++) {
          const text = chosen[idx]!
          const decisionId = yield* decodeDecisionId(`d-${item.deliverId}-a${idx + 1}-${now % 10000}`).pipe(
            Effect.mapError(err => Fault.make({ code: 'INTERNAL', message: err.message })),
          )
          const quote = yield* decodeText(text).pipe(
            Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
          )
          promotedDecisions.push({
            decisionId,
            trackId: item.trackId,
            quote,
            heavy: true,
          })
        }
      }

      const noteOpt = yield* ui.input(`验收备注 / 原话（${item.deliverId}）`, '可选备注，回车直接通过；Esc 取消')
      if (Option.isNone(noteOpt))
        return { closeAfter: false }
      const trimmed = Str.trim(noteOpt.value)
      const opId = yield* makeBoardOpId('crew-deliver-acc')
      const quote = trimmed.length > 0
        ? yield* decodeText(trimmed).pipe(
          Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
        )
        : undefined
      yield* client.rest
        .deliverSettle({
          params: { workspaceId, deliverId: item.deliverId },
          payload: {
            opId,
            verdict: {
              _tag: 'Accept',
              judgedBy: 'user',
              ...(quote !== undefined
                ? { quote }
                : {}),
            },
            ...(promotedDecisions.length > 0
              ? { decisions: promotedDecisions }
              : {}),
          },
        })
        .pipe(Effect.mapError(toFault))
      const msg = promotedDecisions.length > 0
        ? `已验收 ${item.deliverId}（晋升 ${promotedDecisions.length} 条重决定）`
        : `已验收 ${item.deliverId}`
      yield* ui.notify(msg, 'info')
      return { closeAfter: false, banner: msg }
    }

    if (choiceOpt.value === 'reject') {
      const reasonOpt = yield* ui.input(`退回原因（${item.deliverId}）`, '填写必须修改的理由...')
      if (Option.isNone(reasonOpt))
        return { closeAfter: false }
      const trimmed = Str.trim(reasonOpt.value)
      if (trimmed.length === 0)
        return { closeAfter: false }
      const opId = yield* makeBoardOpId('crew-deliver-rej')
      const reason = yield* decodeText(trimmed).pipe(
        Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
      )
      yield* client.rest
        .deliverSettle({
          params: { workspaceId, deliverId: item.deliverId },
          payload: {
            opId,
            verdict: { _tag: 'Reject', judgedBy: 'user', reason },
          },
        })
        .pipe(Effect.mapError(toFault))
      yield* ui.notify(`已退回 ${item.deliverId}`, 'info')
      return { closeAfter: false, banner: `已退回 ${item.deliverId}` }
    }

    const reqOpt = yield* ui.input(`补证要求（${item.deliverId}）`, '需要补充什么验证或证据？')
    if (Option.isNone(reqOpt))
      return { closeAfter: false }
    const trimmed = Str.trim(reqOpt.value)
    if (trimmed.length === 0)
      return { closeAfter: false }
    const opId = yield* makeBoardOpId('crew-deliver-ev')
    const request = yield* decodeText(trimmed).pipe(
      Effect.mapError(err => Fault.make({ code: 'INVALID_STATE', message: err.message })),
    )
    yield* client.rest
      .deliverEvidence({
        params: { workspaceId, deliverId: item.deliverId },
        payload: { _tag: 'Request', opId, request },
      })
      .pipe(Effect.mapError(toFault))
    yield* ui.notify(`已向 Mate 要求补证（${item.deliverId}）`, 'info')
    return { closeAfter: false, banner: '已发补证要求' }
  }

  if (item._tag === 'WakeNeedsRelay' || item._tag === 'WakeUnknownCheck') {
    const confirmed = yield* ui.confirm(
      `${item._tag} · ${item.wakeId}`,
      `${item.reason}\n确认已手工接力或核对完毕？`,
    )
    if (!confirmed)
      return { closeAfter: false }
    const opId = yield* makeBoardOpId('crew-wake-done')
    yield* client.rest
      .wakeDone({
        params: { workspaceId },
        payload: { opId, wakeId: item.wakeId },
      })
      .pipe(Effect.mapError(toFault))
    yield* ui.notify(`已清除唤醒 ${item.wakeId}`, 'info')
    return { closeAfter: false, banner: `已清除 ${item.wakeId}` }
  }

  const confirmed = yield* ui.confirm(
    `通知 [${item.kind}] · ${item.noticeId}`,
    `${item.summary}\n确认已知悉？`,
  )
  if (!confirmed)
    return { closeAfter: false }
  const opId = yield* makeBoardOpId('crew-notice-ack')
  yield* client.rest
    .noticeAck({
      params: { workspaceId, noticeId: item.noticeId },
      payload: { opId },
    })
    .pipe(Effect.mapError(toFault))
  yield* ui.notify(`已确认通知 ${item.noticeId}`, 'info')
  return { closeAfter: false, banner: `已确认 ${item.noticeId}` }
})
