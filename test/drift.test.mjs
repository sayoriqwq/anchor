import assert from 'node:assert/strict'
import test from 'node:test'
import { denied, ok, rig, trackId } from './rig.mjs'

test('drift governance: record, status transitions, epistemic/layer attribution, track isolation and crash durability', async t => {
  const r = rig(t)
  const { fm, mate } = await r.setup()
  ok(await r.wire(fm, 'track.open', { trackId: 'other', title: 'Other Track', status: 'active', lifetime: 'one_shot' }))
  const observer = await r.lease()
  assert.equal(observer.role, 'observer')

  // Mate records a Fact drift on its own Track with explicit layer + product attribution
  const rec1 = ok(await r.wire(mate, 'drift.record', {
    trackId,
    drift: {
      driftId: 'drift-1',
      expected: 'Pi tool schema forbids additionalProperties',
      actual: 'Provider rejected nested not:{} schema',
      evidence: 'trace:schema-1',
      epistemic: 'Fact',
      layer: 'L1',
      product: 'Anchor',
    },
  }))
  assert.equal(rec1.driftId, 'drift-1')
  assert.ok(rec1.eventId)

  // Duplicate driftId on same Track fails closed
  denied(await r.wire(fm, 'drift.record', {
    trackId,
    drift: { driftId: 'drift-1', expected: 'X', actual: 'Y', evidence: 'e', epistemic: 'Fact' },
  }), 'DRIFT_EXISTS')

  // Mate cannot write Drift on another Track; observer cannot write Drift anywhere
  denied(await r.wire(mate, 'drift.record', {
    trackId: 'other',
    drift: { driftId: 'foreign', expected: 'X', actual: 'Y', evidence: 'e', epistemic: 'Inference' },
  }), 'NOT_AUTHOR')
  denied(await r.wire(observer, 'drift.record', {
    trackId,
    drift: { driftId: 'obs-1', expected: 'X', actual: 'Y', evidence: 'e', epistemic: 'Fact' },
  }), 'READ_ONLY')

  // Firstmate records an Inference drift on the second Track and transitions drift-1 -> verified -> retired
  ok(await r.wire(fm, 'drift.record', {
    trackId: 'other',
    drift: { driftId: 'drift-2', expected: 'Silent poll', actual: 'Repeated reconnect', evidence: 'log:2', epistemic: 'Inference', layer: 'local' },
  }))
  const verified = ok(await r.wire(fm, 'drift.status', {
    trackId, driftId: 'drift-1', status: 'verified', evidence: 'repro:1', note: 'Reproduced across two providers',
  }))
  assert.equal(verified.status, 'verified')

  const retired = ok(await r.wire(fm, 'drift.status', {
    trackId, driftId: 'drift-1', status: 'retired', evidence: 'commit:188e527',
  }))
  assert.equal(retired.status, 'retired')

  denied(await r.wire(fm, 'drift.status', {
    trackId, driftId: 'missing', status: 'verified', evidence: 'none',
  }), 'NO_DRIFT')

  // Query by Track and workspace-wide
  const onlySample = ok(await r.wire(fm, 'drift.list', { trackId }))
  assert.equal(onlySample.length, 1)
  assert.equal(onlySample[0].status, 'retired')
  assert.equal(onlySample[0].drift.layer, 'L1')
  assert.equal(onlySample[0].drift.product, 'Anchor')

  const allDrifts = ok(await r.wire(fm, 'drift.list', {}))
  assert.equal(allDrifts.length, 2)

  // Phase close can cite Drifts directly in review (performed by the Track owner)
  ok(await r.wire(mate, 'phase.close', {
    trackId, summary: 'Wave closed after digesting schema drift', evidence: 'verify:ok', cleanup: 'clean',
    review: { _tag: 'Drifts', ids: ['drift-1'] },
  }))

  // Audit log retains append-only DriftRecorded + DriftStatusChanged facts
  const history = ok(await r.wire(r.operator, 'history', { trackId }))
  const tags = history.map(e => e.fact._tag)
  assert.ok(tags.includes('DriftRecorded'))
  assert.ok(tags.includes('DriftStatusChanged'))

  // Crash restart preserves drifts durably in logbook.sqlite
  await r.stop()
  await r.start()
  const afterRestart = ok(await r.wire(r.operator, 'drift.list', {}))
  assert.equal(afterRestart.length, 2)
  assert.equal(afterRestart.find(d => d.drift.driftId === 'drift-1').status, 'retired')
})
