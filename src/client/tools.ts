// Generate the Pi tool fields from Wire, but keep admission and role selection out of model control.
import { randomUUID } from 'node:crypto'
import * as S from 'effect/Schema'
import { Read, requireThat as check, Write, type Response } from '../wire/schema.js'
import { call, type Access } from './wire.js'

const common = ['identity', 'view', 'operation.get', 'history', 'approval.list', 'decision.list', 'decision.record',
  'drift.list', 'drift.record', 'drift.status', 'mailbox.review', 'mailbox.ack']
const byRole = {
  mate: ['report', 'return', 'pending.open', 'phase.close'],
  'interactive-mate': ['report', 'return', 'pending.open', 'phase.close', 'mailbox.pull'],
  firstmate: ['track.open', 'track.status', 'track.lifetime', 'track.retire', 'retire.preview', 'assignment.attach',
    'assignment.dispatch', 'assignment.handover', 'assignment.resume', 'assignment.suspend', 'assignment.revoke',
    'assignment.cleanup', 'tell', 'pending.resolve', 'accept', 'notice.ack', 'mailbox.retry', 'mailbox.pull'],
}
export type Connection = { workspace: string; access: Access }
export async function invoke(
  { workspace, access }: Connection, verb: string, input: unknown, write: boolean, signal?: AbortSignal,
): Promise<Response> {
  check(input && typeof input === 'object' && !Array.isArray(input) && !('verb' in input), 'INVALID_FIELDS')
  const { opId, ...fields } = input as Record<string, unknown>
  check(write || opId === undefined, 'READ_ONLY')
  const command = { ...fields, verb }
  return call(access, { workspace, command, ...(write && { opId: opId ?? randomUUID() }) }, signal)
}
function isNeverSchema(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 1 && 'not' in value &&
    !!value.not && typeof value.not === 'object' && Object.keys(value.not as object).length === 0
}
/** Normalize Draft 2020-12 JSON Schema into the portable subset accepted by OpenAI, Anthropic, Gemini & DeepSeek. */
function normalizeSchema(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(normalizeSchema)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'prefixItems' && 'items' in (node as object)) continue
    if (k === 'exclusiveMinimum' && (node as { type?: unknown }).type === 'integer' && typeof v === 'number') {
      out.minimum = v + 1
      continue
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props: Record<string, unknown> = {}
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        if (isNeverSchema(pv)) continue
        props[pk] = normalizeSchema(pv)
      }
      out.properties = props
      continue
    }
    out[k] = normalizeSchema(v)
  }
  return out
}
export function toolDisplay(name: string) {
  const label = name.replace(/^anchor_/, '').replaceAll('_', ' ')
  return { [Symbol.for('sayori.pi-tool-display.v1')]: { groupLabel: label, accentTitle: true, groupable: true,
    formatCall(input: { trackId?: string; target?: string; preset?: string; items?: unknown[] }) {
      const summary = [input.trackId, input.target, input.preset, input.items?.length && `${input.items.length} items`].filter(Boolean).join(' · ')
      return { title: label, summary }
    } } }
}
export function tools(role: keyof typeof byRole, current: (write: boolean) => Connection) {
  const allowed = new Set([...common, ...byRole[role]])
  const schemas = [...Read.members, ...Write.members]
  return schemas.flatMap(member => {
    const verb = member.fields.verb.literal
    if (!allowed.has(verb)) return []
    const write = !Read.members.some(m => m.fields.verb.literal === verb)
    const { schema, definitions } = S.toJsonSchemaDocument(member, { onExcessProperty: 'error' })
    check(Object.keys(definitions).length === 0, 'UNSUPPORTED_TOOL_SCHEMA')
    const normalized = normalizeSchema(schema) as { properties: Record<string, unknown>; required: string[] }
    const { verb: _, ...args } = normalized.properties
    const managed = verb === 'assignment.handover' && 'mode' in args
    const name = `anchor_${verb.replaceAll('.', '_')}${managed ? '_managed' : ''}`
    const parameters = { type: 'object', properties: { ...args, ...(write && { opId: { type: 'string' } }) },
      required: normalized.required.filter(k => k !== 'verb'), additionalProperties: false }
    return [{ name, label: name, parameters, ...toolDisplay(name),
      annotations: { readOnlyHint: !write, idempotentHint: !write },
      description: `Anchor ${role}: ${verb}${managed ? ' to a new managed session' : ''}. ` +
        (verb === 'mailbox.ack' ? 'Only after reading the full batch; include all its item IDs. Does not settle business.' :
          write ? 'Use a stable opId on retry. Reconcile unknown results before repeating.' : 'Read only. No implicit acknowledgement.'),
      async execute(_id: string, input: unknown, signal?: AbortSignal) {
        const result = await invoke(current(write), verb, input, write, signal)
        if (result.state === 'rejected' || result.state === 'unknown') throw new Error(JSON.stringify(result))
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: result }
      },
    }]
  })
}
