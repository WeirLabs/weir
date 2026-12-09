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

test('duration formats compactly without trailing zeros for hours and minutes', () => {
  assert.equal(model.formatDuration(null), '—')
  assert.equal(model.formatDuration(-1), '—')
  assert.equal(model.formatDuration(0), '0s')
  assert.equal(model.formatDuration(60000), '1m')
  assert.equal(model.formatDuration(139999), '2m 19s')
  assert.equal(model.formatDuration(3601000), '1h')
  assert.equal(model.formatDuration(3900000), '1h 5m')
  assert.equal(model.formatDuration(60000, (key, { n }) => model.zh[key].replace('{n}', n)), '1 分')
  assert.equal(model.formatDuration(139000, (key, { n }) => model.zh[key].replace('{n}', n)), '2 分 19 秒')
})

test('groups supervised members, coalesces identities, and floats urgent or active rows first', () => {
  const job = { jobId: 'job', status: 'running', lane: 'one-shot' }
  const child = { ...job, childId: 'resolved', lane: 'lane:docs', group: 'lane:docs', status: 'retrying', retries: 2, summary: 'Checking examples' }
  const independent = { childId: 'independent', lane: 'continuable', status: 'idle' }
  const pending = { jobId: 'pending', lane: 'one-shot', status: 'stopping' }
  const blocked = { childId: 'blocked', lane: 'group', group: 'review', status: 'blocked' }
  assert.deepEqual(model.groupChildren([job, child, child, independent, pending, blocked, null]), [
    ['review', [{ key: 'child:blocked', child: blocked }]],
    ['lane:docs', [{ key: 'child:resolved', child }]],
    [null, [{ key: 'job:pending', child: pending }, { key: 'child:independent', child: independent }]],
  ])
  assert.deepEqual(model.childSummary(child), {
    label: 'resolved', state: 'Retrying', tone: 'attention', lane: 'Worktree', retries: 'Retry 2', elapsed: null, summary: 'Checking examples',
  })
  assert.equal(model.childSummary(independent).state, 'Idle')
  assert.equal(model.childSummary(independent).tone, 'neutral')
  assert.equal(model.childTone('completed'), 'success')
  assert.equal(model.childTone('failed'), 'error')
})

test('gate copy and tone distinguish real holds from clear idle state', () => {
  assert.equal(model.notifyGateSummary({ waitingUser: true, awaitingChildren: true }), 'gateUser')
  assert.equal(model.notifyGateTone({ waitingUser: true }), 'attention')
  assert.equal(model.notifyGateSummary({ awaitingChildren: true, settling: true }), 'gateChildren')
  assert.equal(model.notifyGateTone({ awaitingChildren: true }), 'activity')
  assert.equal(model.notifyGateSummary({ settling: true }), 'gateSettling')
  assert.equal(model.notifyGateTone({ settling: true }), 'activity')
  assert.equal(model.notifyGateSummary({}), 'gateClear')
  assert.equal(model.notifyGateTone({}), null)
})

test('dock summary stays quiet when idle and highlights active orchestration facts', () => {
  assert.deepEqual(model.dockSummary({ isWeir: true, phase: 'idle', activeChildrenCount: 0, notifyGate: {} }), [])
  assert.deepEqual(model.dockSummary({
    isWeir: true, phase: 'idle', activeChildrenCount: 0, notifyGate: {},
    telemetry: { mode: { label: 'Default' }, context: { ratio: 0.22, level: 'normal' } },
  }), [])
  assert.deepEqual(model.dockSummary({
    isWeir: true, phase: 'waiting_children', activeChildrenCount: 2,
    episode: { elapsedMs: 134000 }, notifyGate: { awaitingChildren: true },
  }), ['2 active', '2m 14s'])
  assert.deepEqual(model.dockSummary({
    isWeir: true, phase: 'waiting_user', activeChildrenCount: 0,
    notifyGate: { waitingUser: true },
  }), ['Waiting for your response'])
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

test('local 1s clock ticks active episodes and running children without moving idle snapshots', () => {
  assert.equal(model.TICK_MS, 1000)
  const active = {
    isWeir: true, phase: 'waiting_children', episode: { startedAt: 1000, elapsedMs: 12340 },
    children: [
      { childId: 'a', status: 'running', elapsedMs: 4200 },
      { childId: 'b', status: 'completed', elapsedMs: 9000 },
    ],
  }
  assert.equal(model.shouldTick({ snapshot: active, popoverOpen: false, hidden: false }), true)
  assert.equal(model.shouldTick({ snapshot: active, popoverOpen: false, hidden: true }), false)
  assert.equal(model.shouldTick({ snapshot: { isWeir: true, phase: 'idle', episode: { elapsedMs: 5000 } }, popoverOpen: true, hidden: false }), false)
  assert.equal(model.nextTickDelayMs(active, 0), 660)
  assert.equal(model.nextTickDelayMs({ isWeir: true, phase: 'running', episode: { elapsedMs: 9980 } }, 0), 1000)
  const projected = model.projectLiveElapsed(active, 1000)
  assert.equal(projected.episode.elapsedMs, 13340)
  assert.equal(projected.children[0].elapsedMs, 5200)
  assert.equal(projected.children[1].elapsedMs, 9000)
})

test('masking summary shows readiness or lifetime savings without disabled zero-count noise', () => {
  const zh = (key, values = {}) => model.zh[key].replace(/\{(\w+)\}/g, (_, name) => values[name])
  assert.equal(model.maskingSummary(undefined), null)
  assert.equal(model.maskingSummary({ enabled: false, maskedCount: 0 }), null)
  assert.equal(model.maskingSummary({ enabled: true, maskedCount: 0 }), 'Masking on')
  assert.equal(model.maskingSummary({ enabled: true, maskedCount: 0 }, zh), '遮蔽已开启')
  const history = { enabled: false, maskedCount: 5, totalReclaimedTokens: 18400 }
  assert.equal(model.maskingSummary(history), '5 masked · ~18.4k tokens reclaimed')
  assert.equal(model.maskingSummary(history, zh), '已遮蔽 5 项 · 估算回收 18.4k token')
})
