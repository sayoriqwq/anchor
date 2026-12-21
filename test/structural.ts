import type { Drift, Envelope, PendingId, ReturnId, Station, TrackId } from '../src/wire/schema.js'
import type { Assignment } from '../src/core/model.js'
import type { Companion, Launch, Packet, Session } from '../src/core/transport.js'

declare const id: TrackId
declare const pending: typeof PendingId.Type
declare const host: Companion
declare const agentContent: Envelope['agentContent']
// @ts-expect-error A question is not a delivery.
export const wrongEntity: typeof ReturnId.Type = pending
// @ts-expect-error A quote must include a verifiable origin.
export const half: Envelope = { agentContent, quotedUser: 'yes' }
// @ts-expect-error Agent claims cannot originate approval.
export const forged: Envelope = { agentContent: { form: 'Approval', text: 'yes' } }
// @ts-expect-error A responsibility has no child station.
export const nested: Station = { _tag: 'Mate', trackId: id, child: 'other' }
// @ts-expect-error An assignment requires host/model/generation independent of presence.
export const incomplete: Assignment = { mode: 'companion', trackId: id }
// @ts-expect-error A companion cannot release an application.
host.release('app')
// @ts-expect-error A companion cannot push a turn.
host.deliver('steer', [])
// @ts-expect-error Urgent delivery must address a particular active turn.
export const blind: Packet = { mode: 'steer', batchId: 'b', items: [] }
declare const launch: Omit<Launch, 'kind' | 'resumeHandle'>
// @ts-expect-error Resume cannot mean start a new context when no exact reference is available.
export const restart: Launch = { ...launch, kind: 'resume' }
declare const session: Session
// @ts-expect-error Releasing a driver resource cannot accept an arbitrary caller-selected handle.
session.release('external')
// @ts-expect-error A companion cannot even probe a host.
host.observe()
declare const driftBase: Omit<typeof Drift.Type, 'epistemic' | 'layer'>
// @ts-expect-error Drift epistemic status cannot be an arbitrary string.
export const badDriftEpistemic: typeof Drift.Type = { ...driftBase, epistemic: 'Guess', layer: 'L1' }
// @ts-expect-error Drift layer must be one of L0..L3 or local.
export const badDriftLayer: typeof Drift.Type = { ...driftBase, epistemic: 'Fact', layer: 'L9' }
