import { Schema } from 'effect'
import { STRICT_PARSE_OPTIONS, Text, WakeAuthority, WakeId } from './schema'

const opt = Schema.optionalKey

const BridgeHelloMessage = Schema.TaggedStruct('Hello', {
  host: Schema.Literal('AntigravityApp'),
  version: Schema.Literal(1),
})

const WakeCauseTag = Schema.Literals([
  'Boot',
  'ExplicitWake',
  'AskReply',
  'CoordOpen',
  'CoordRespond',
  'DeliverSubmit',
  'DeliverEvidence',
  'DeliverSettle',
])

export const BridgeCreateConversationParams = Schema.Struct({
  workspaceRoot: Text,
  title: Text,
  model: opt(Text),
  tags: Schema.Array(Text),
})
export type BridgeCreateConversationParams = typeof BridgeCreateConversationParams.Type

const BridgeDeleteConversationParams = Schema.Struct({
  conversationId: Text,
})

export const BridgeDeliverWakeParams = Schema.Struct({
  conversationId: Text,
  wakeId: WakeId,
  causeTag: WakeCauseTag,
  authority: WakeAuthority,
  urgent: Schema.Boolean,
  body: Text,
})
export type BridgeDeliverWakeParams = typeof BridgeDeliverWakeParams.Type

export const BridgeDaemonRequest = Schema.Union([
  Schema.TaggedStruct('CreateConversation', {
    requestId: Text,
    params: BridgeCreateConversationParams,
  }),
  Schema.TaggedStruct('DeleteConversation', {
    requestId: Text,
    params: BridgeDeleteConversationParams,
  }),
  Schema.TaggedStruct('DeliverWake', {
    requestId: Text,
    params: BridgeDeliverWakeParams,
  }),
])
export type BridgeDaemonRequest = typeof BridgeDaemonRequest.Type

const BridgeDeliverResult = Schema.Union([
  Schema.TaggedStruct('Delivered', {}),
  Schema.TaggedStruct('Relay', { reason: Text }),
  Schema.TaggedStruct('Unknown', { reason: Text }),
])

export const BridgeSidecarResponse = Schema.Union([
  Schema.TaggedStruct('CreateConversationOk', {
    requestId: Text,
    conversationId: Text,
  }),
  Schema.TaggedStruct('DeleteConversationOk', {
    requestId: Text,
  }),
  Schema.TaggedStruct('DeliverWakeOk', {
    requestId: Text,
    outcome: BridgeDeliverResult,
  }),
  Schema.TaggedStruct('Error', {
    requestId: Text,
    code: Schema.Literals([
      'UNAVAILABLE',
      'NOT_FOUND',
      'INVALID_STATE',
      'INTERNAL',
    ]),
    message: Schema.String,
  }),
])
export type BridgeSidecarResponse = typeof BridgeSidecarResponse.Type

export const BridgeClientMessage = Schema.Union([
  BridgeHelloMessage,
  BridgeSidecarResponse,
])
export type BridgeClientMessage = typeof BridgeClientMessage.Type

const BridgeDaemonRequestJson = Schema.fromJsonString(BridgeDaemonRequest)
const BridgeClientMessageJson = Schema.fromJsonString(BridgeClientMessage)

export const encodeBridgeDaemonRequest = Schema.encodeEffect(BridgeDaemonRequestJson)
export const decodeBridgeDaemonRequestOption = Schema.decodeUnknownOption(
  BridgeDaemonRequestJson,
  STRICT_PARSE_OPTIONS,
)
export const encodeBridgeClientMessageOption = Schema.encodeOption(BridgeClientMessageJson)
export const decodeBridgeClientMessageOption = Schema.decodeUnknownOption(
  BridgeClientMessageJson,
  STRICT_PARSE_OPTIONS,
)
