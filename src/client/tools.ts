// Generate the Pi tool fields from Wire, but keep admission and role selection out of model control.
import { randomUUID } from 'node:crypto'
import * as S from 'effect/Schema'
import { decode, Read, requireThat as check, Write, type Response } from '../wire/schema.js'
import { call, type Access } from './wire.js'

const common = ['identity', 'view', 'operation.get', 'history', 'approval.list', 'decision.list', 'decision.record',
  'mailbox.review', 'mailbox.ack']
const byRole = {
  mate: ['report', 'return', 'pending.open', 'phase.close'],
  firstmate: ['track.open', 'track.status', 'track.lifetime', 'track.retire', 'retire.preview', 'assignment.attach',
    'assignment.dispatch', 'assignment.handover', 'assignment.resume', 'assignment.suspend', 'assignment.revoke',
    'assignment.cleanup', 'tell', 'pending.resolve', 'accept', 'notice.ack', 'mailbox.retry', 'mailbox.pull'],
}
export type Connection = { workspace: string; access: Access }
export async function invoke({ workspace, access }: Connection, verb: string, input: unknown, write: boolean): Promise<Response> {
  check(input && typeof input === 'object' && !Array.isArray(input) && !('verb' in input), 'INVALID_FIELDS')
  const { opId, ...fields } = input as Record<string, unknown>
  check(write || opId === undefined, 'READ_ONLY')
  const command = { ...fields, verb }
  return call(access, { workspace, command, ...(write && { opId: opId ?? randomUUID() }) })
}
export function tools(role: keyof typeof byRole, current: (write: boolean) => Connection) {
  const allowed = new Set([...common, ...byRole[role]])
  const schemas = [...Read.members, ...Write.members]
  return schemas.flatMap(member => {
    const verb = member.fields.verb.literal
    if (!allowed.has(verb)) return []
    const write = !Read.members.some(m => m.fields.verb.literal === verb)
    const { schema } = S.toJsonSchemaDocument(member)
    const { properties, required } = schema as { properties: Record<string, unknown>; required: string[] }
    const { verb: _, ...args } = properties
    const managed = verb === 'assignment.handover' && 'mode' in args
    const name = `anchor_${verb.replaceAll('.', '_')}${managed ? '_managed' : ''}`
    const parameters = { type: 'object', properties: { ...args, ...(write && { opId: { type: 'string' } }) },
      required: required.filter(k => k !== 'verb'), additionalProperties: false }
    return [{ name, label: name, parameters,
      description: `Anchor ${role}: ${verb}${managed ? ' to a new managed session' : ''}. ` +
        (verb === 'mailbox.ack' ? 'Only after reading the full batch; include all its item IDs. Does not settle business.' :
          write ? 'Use a stable opId on retry. Reconcile unknown results before repeating.' : 'Read only. No implicit acknowledgement.'),
      async execute(_id: string, input: unknown) {
        check(input && typeof input === 'object' && !('verb' in input), 'INVALID_FIELDS')
        const { opId: _, ...fields } = input as Record<string, unknown>
        decode(member)({ ...fields, verb })
        const result = await invoke(current(write), verb, input, write)
        if (result.state === 'rejected' || result.state === 'unknown') throw new Error(JSON.stringify(result))
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: result }
      },
    }]
  })
}
