import type {
  Ask,
  Coordination,
  Decision,
  DecisionId,
  Deliver,
  DeliverId,
  Followup,
  InboxItem,
  Notice,
  WaitingItem,
  WakeJob,
} from '@/wire'
import { Array } from 'effect'

export function deriveActiveDecisions(decisions: ReadonlyArray<Decision>): Array<Decision> {
  const supersededIds = new Set<DecisionId>()
  for (const decision of decisions) {
    if (decision.supersedes !== undefined)
      supersededIds.add(decision.supersedes)
  }
  return Array.filter(decisions, d => !supersededIds.has(d.decisionId))
}

export function deriveActiveReworks(delivers: ReadonlyArray<Deliver>): Array<Deliver> {
  const coveredRejectedIds = new Set<DeliverId>()
  for (const deliver of delivers) {
    if (deliver.reworkOf !== undefined && deliver.state._tag !== 'Cancelled')
      coveredRejectedIds.add(deliver.reworkOf)
  }
  return Array.filter(
    delivers,
    d =>
      d.state._tag === 'Rejected'
      && d.state.waived === undefined
      && !coveredRejectedIds.has(d.deliverId),
  )
}

export function deriveInbox(input: {
  readonly asks: ReadonlyArray<Ask>
  readonly delivers?: ReadonlyArray<Deliver> | undefined
  readonly wakes: ReadonlyArray<WakeJob>
  readonly notices: ReadonlyArray<Notice>
}): Array<InboxItem> {
  const items: Array<InboxItem> = []

  for (const ask of input.asks) {
    if (ask.state._tag !== 'Open')
      continue
    items.push({
      _tag: 'AskWaitingUser',
      askId: ask.askId,
      asker: ask.asker,
      question: ask.question,
      ...(ask.trackId !== undefined
        ? { trackId: ask.trackId }
        : {}),
    })
  }

  for (const deliver of input.delivers ?? []) {
    if (deliver.state._tag !== 'Open' || deliver.state.currentTurn !== 'user')
      continue
    items.push({
      _tag: 'DeliverWaitingUser',
      deliverId: deliver.deliverId,
      trackId: deliver.trackId,
      mateId: deliver.mateId,
      body: deliver.body,
      assumptions: [...deliver.assumptions],
    })
  }

  for (const wake of input.wakes) {
    if (wake.status._tag === 'NeedsRelay') {
      items.push({
        _tag: 'WakeNeedsRelay',
        wakeId: wake.wakeId,
        target: wake.target,
        reason: wake.status.reason,
        message: wake.message,
      })
    }
    else if (wake.status._tag === 'UnknownCheck') {
      items.push({
        _tag: 'WakeUnknownCheck',
        wakeId: wake.wakeId,
        target: wake.target,
        reason: wake.status.reason,
        ...(wake.status.queueId !== undefined
          ? { queueId: wake.status.queueId }
          : {}),
      })
    }
  }

  for (const notice of input.notices) {
    items.push({
      _tag: 'NoticeUnacked',
      noticeId: notice.noticeId,
      kind: notice.kind,
      summary: notice.summary,
      ...(notice.trackId !== undefined
        ? { trackId: notice.trackId }
        : {}),
    })
  }

  return items
}

export function deriveWaiting(input: {
  readonly asks: ReadonlyArray<Ask>
  readonly followups: ReadonlyArray<Followup>
  readonly coords: ReadonlyArray<Coordination>
  readonly delivers?: ReadonlyArray<Deliver> | undefined
}): Array<WaitingItem> {
  const items: Array<WaitingItem> = []

  for (const ask of input.asks) {
    if (ask.state._tag !== 'Open')
      continue
    items.push({
      _tag: 'WaitingUserAnswer',
      askId: ask.askId,
      asker: ask.asker,
      ...(ask.trackId !== undefined
        ? { trackId: ask.trackId }
        : {}),
    })
  }

  for (const followup of input.followups) {
    if (followup.status === 'resolved')
      continue
    items.push({
      _tag: 'WaitingFollowup',
      followupId: followup.followupId,
      askId: followup.askId,
      owner: followup.owner,
      status: followup.status,
      summary: followup.summary,
      ...(followup.trackId !== undefined
        ? { trackId: followup.trackId }
        : {}),
    })
  }

  for (const coord of input.coords) {
    if (coord.state._tag !== 'Open')
      continue
    items.push({
      _tag: 'WaitingFirstmateCoord',
      coordId: coord.coordId,
      requesterMateId: coord.requesterMateId,
      summary: coord.summary,
      ...(coord.trackId !== undefined
        ? { trackId: coord.trackId }
        : {}),
    })
  }

  const delivers = input.delivers ?? []
  for (const deliver of delivers) {
    if (deliver.state._tag !== 'Open')
      continue
    if (deliver.state.currentTurn === 'firstmate') {
      items.push({
        _tag: 'WaitingFirstmateReview',
        deliverId: deliver.deliverId,
        trackId: deliver.trackId,
        mateId: deliver.mateId,
      })
    }
    else if (deliver.state.currentTurn === 'user') {
      items.push({
        _tag: 'WaitingUserAcceptance',
        deliverId: deliver.deliverId,
        trackId: deliver.trackId,
        mateId: deliver.mateId,
      })
    }
    else {
      items.push({
        _tag: 'WaitingMateEvidence',
        deliverId: deliver.deliverId,
        trackId: deliver.trackId,
        mateId: deliver.mateId,
      })
    }
  }

  for (const rework of deriveActiveReworks(delivers)) {
    if (rework.state._tag === 'Rejected') {
      items.push({
        _tag: 'WaitingMateRework',
        deliverId: rework.deliverId,
        trackId: rework.trackId,
        mateId: rework.mateId,
        reason: rework.state.reason,
      })
    }
  }

  return items
}
