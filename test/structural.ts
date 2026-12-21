import type { Envelope, PendingId, ReturnId, Station, TrackId } from '../src/wire/schema.js'
import type { Assignment } from '../src/core/model.js'
import type { Companion } from '../src/core/transport.js'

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
