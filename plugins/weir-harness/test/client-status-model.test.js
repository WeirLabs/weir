import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClientChunk } from './helpers/load-client-chunk.js'

const { definition, exports: model } = await loadClientChunk('lib/client.status-model.js')

test('status model is a dependency-free chunk with complete bilingual phase presentation', () => {
  assert.equal(definition.id, 'weir-harness')
  assert.equal(definition.chunk, 'client.status-model.js')
  assert.deepEqual(Object.keys(model.en).sort(), Object.keys(model.zh).sort())
  const phases = ['running', 'waiting_children', 'waiting_user', 'needs_adjudication', 'error_stopped', 'idle']
  assert.deepEqual(Object.keys(model.phases), phases)
  for (const phase of phases) {
    const { label, tone } = model.phasePresentation(phase)
    assert.ok(model.en[label] && model.zh[label] && tone)
  }
  assert.equal(model.phasePresentation('constructor'), model.phases.idle)
})

test('duration handles absent, zero, multi-minute and multi-hour observations', () => {
  assert.equal(model.formatDuration(null), '—')
  assert.equal(model.formatDuration(-1), '—')
  assert.equal(model.formatDuration(0), '0s')
  assert.equal(model.formatDuration(139999), '2m 19s')
  assert.equal(model.formatDuration(3601000), '1h 0m 1s')
  assert.equal(model.formatDuration(60000, (key, { n }) => model.zh[key].replace('{n}', n)), '1 分钟 0 秒')
})

test('groups supervised members and coalesces child and job identities', () => {
  const job = { jobId: 'job', status: 'running', lane: 'one-shot' }
  const child = { ...job, childId: 'resolved', lane: 'lane:docs', group: 'lane:docs', status: 'retrying', retries: 2, summary: 'Checking examples' }
  const independent = { childId: 'independent', lane: 'continuable', status: 'idle' }
  const pending = { jobId: 'pending', lane: 'one-shot', status: 'stopping' }
  assert.deepEqual(model.groupChildren([job, child, child, independent, pending, null]), [
    ['lane:docs', [{ key: 'child:resolved', child }]],
    [null, [{ key: 'child:independent', child: independent }, { key: 'job:pending', child: pending }]],
  ])
  assert.deepEqual(model.childSummary(child), { label: 'resolved', state: 'Retrying', lane: 'Worktree lane', retries: 'Retries: 2', elapsed: null, summary: 'Checking examples' })
  assert.equal(model.childSummary(independent).state, 'Idle')
})

test('gate copy distinguishes an attention wait, child wait, and completion settling', () => {
  assert.equal(model.notifyGateSummary({ waitingUser: true, awaitingChildren: true }), 'gateUser')
  assert.equal(model.notifyGateSummary({ awaitingChildren: true, settling: true }), 'gateChildren')
  assert.equal(model.notifyGateSummary({ settling: true }), 'gateSettling')
  assert.equal(model.notifyGateSummary({}), 'gateClear')
})

test('polls only visible Weir sessions with activity or an open popover', () => {
  assert.equal(model.POLL_MS, 2000)
  for (const snapshot of [null, { isWeir: false, phase: 'running' }, { isWeir: true, phase: 'idle' }, { isWeir: true, phase: 'waiting_children' }]) {
    for (const popoverOpen of [false, true]) for (const hidden of [false, true]) {
      const expected = !hidden && (snapshot?.isWeir === true && (snapshot.phase === 'waiting_children' || popoverOpen))
      assert.equal(model.shouldPoll({ snapshot, popoverOpen, hidden }), expected)
    }
  }
})
