// Dedicated test process. Only the model stream is replaced; all SDK, tool, UDS and storage paths are real.
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'

assert.equal(process.env.HOME, process.env.ANCHOR_RUNTIME)
assert.equal(process.env.PI_OFFLINE, '1')
assert.match(process.env.HOME, /^\/tmp\/anc-[^/]+\/run-[^/]+\/r$/)
assert.equal(Object.keys(process.env).some(k => /^(SY_|HERDR_)/.test(k)), false)
const journal = join(process.env.HOME, 'turns')
let seq = 0
ModelRuntime.prototype.streamSimple = function (model, context) {
  seq++
  const tool = context.messages.at(-1)?.role !== 'toolResult'
  appendFileSync(journal, JSON.stringify({ seq, tool }) + '\n')
  const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    content: tool ? [{ type: 'toolCall', id: `call-${Date.now()}`, name: 'anchor_report',
      arguments: { trackId: 'sample', report: { message: 'From Pi SDK', evidence: 'offline fixture' } } }] :
      [{ type: 'text', text: 'waiting for explicit approval' }], stopReason: tool ? 'toolUse' : 'stop',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
  return { async *[Symbol.asyncIterator]() {
    yield { type: 'start', partial: message }
    yield { type: 'done', reason: message.stopReason, message }
  }, async result() { return message } }
}
await import('../dist/daemon/main.js')
