import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { contextTrackerProjection } from '../src/context-guard/tracker.js'
import { clearStatusBridge, registerStatusProbe } from '../src/status/bridge.js'
import { collectChildren, countActiveSubagents, isWeirPreset, snapshotSession, snapshotSidebarBatch } from '../src/status/aggregator.js'

afterEach(clearStatusBridge)

function fixture(presetId = 'weir') {
  const root = { id: 'root', status: 'idle', session: { id: 'root', header: {} } }
  const agents = new Map([[root.id, root]])
  const jobs = [], members = [], spawns = []
  const state = { startedAt: Date.now() - 500, awaitingChildren: false, lastOutcome: null, waitingUser: false, subagentIds: new Set() }
  const add = (id, status, parentSession = root.id, header = {}) => agents.set(id, { id, status, session: { id, header: { parentSession, ...header } } })
  const services = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] }, jobs: { list: () => jobs },
    sessions: { get: id => agents.get(id)?.session }, agentPresets: { presetForSession: () => presetId },
  }
  const ctx = { get: key => services[key] }
  registerStatusProbe('delegate', ({ agent }) => agent === root ? { children: members, groups: [{ name: 'team', memberIds: ['same'] }], spawns } : null)
  return { ctx, services, root, jobs, members, spawns, state, add, options: { notifyState: () => ({ ...state }) } }
}

test('preset match is exact and case-sensitive', () => {
  assert.equal(isWeirPreset('weir'), true)
  assert.equal(isWeirPreset('weir-creative'), true)
  for (const preset of ['Weir', 'weir-child', undefined, null]) assert.equal(isWeirPreset(preset), false)
})

test('merges job, coordinator and agent facts; counts only actual orchestration work', async () => {
  const f = fixture('weir-creative')
  f.add('same', 'running')
  f.add('resident', 'idle')
  f.add('nested', 'running', 'resident')
  f.add('foreign', 'running', 'other')
  f.add('fork', 'running', 'root', { delegationDepth: 0 })
  f.add('foreground', 'running')
  f.add('worktree-child', 'idle')
  f.add('blocked', 'running')
  f.jobs.push({ id: 'same-job', kind: 'subagent', label: 'worker', status: 'stopping' },
    { id: 'not-started', kind: 'subagent', status: 'running' }, { id: 'server', kind: 'bash', status: 'running' },
    { id: 'old', kind: 'subagent', status: 'completed' }, { id: 'foreign-job', kind: 'subagent', status: 'running', owner: 'other' })
  f.members.push({ id: 'same', status: 'running', retries: 2, report: 'Working' },
    { id: 'worktree-child', group: 'lane:patch', status: 'running', retries: 1 }, { id: 'blocked', status: 'blocked' })
  f.spawns.push({ childId: 'foreground', lane: 'one-shot' }, { childId: 'same', jobId: 'same-job', lane: 'one-shot' })
  const snapshot = await snapshotSession(f.ctx, 'root', f.options)
  assert.equal(snapshot.phase, 'waiting_children')
  assert.equal(snapshot.activeChildrenCount, 5)
  assert.equal(countActiveSubagents(f.ctx, 'root'), 5)
  assert.equal(snapshot.blockedChildrenCount, 1)
  assert.equal(snapshot.children.length, 7)
  const rows = Object.fromEntries(snapshot.children.map(row => [row.childId ?? row.jobId, row]))
  assert.deepEqual(rows.same, { childId: 'same', jobId: 'same-job', lane: 'group', group: 'team', status: 'running', active: true, label: 'worker', retries: 2, summary: 'Working' })
  assert.equal(rows['worktree-child'].lane, 'lane:patch')
  assert.equal(rows['worktree-child'].status, 'retrying')
  assert.equal(rows['worktree-child'].active, true)
  assert.equal(rows.resident.status, 'idle')
  assert.equal(rows.resident.active, false)
  assert.equal(rows.foreground.lane, 'one-shot')
  assert.equal(rows['not-started'].lane, 'one-shot')
  assert.equal(rows.blocked.active, false)
})

test('phase precedence exhausts all six states', async () => {
  const f = fixture()
  let compactionState = 'idle', retrying = false
  registerStatusProbe('contextGuard', () => ({ ratio: null, level: 'unknown', compactionState }))
  registerStatusProbe('todoDriver', () => ({ enabled: true, armed: true, consecutive: 0, maxConsecutive: 8, retrying, retryAt: null, pausedReason: null }))
  const phase = async () => (await snapshotSession(f.ctx, 'root', f.options)).phase
  assert.equal(await phase(), 'idle')
  f.root.status = 'running'
  f.state.lastOutcome = 'failed'
  assert.equal(await phase(), 'running')
  f.state.waitingUser = true
  assert.equal(await phase(), 'waiting_user')
  f.state.waitingUser = false
  f.root.status = 'idle'
  f.add('continuable', 'running')
  assert.equal(await phase(), 'waiting_children')
  f.add('continuable', 'idle')
  retrying = true
  assert.equal(await phase(), 'error_stopped')
  f.state.lastOutcome = 'stopped'
  assert.equal(await phase(), 'error_stopped')
  f.state.lastOutcome = 'completed'
  assert.equal(await phase(), 'needs_adjudication')
  retrying = false
  for (const status of ['pending', 'blocked']) {
    compactionState = status
    assert.equal(await phase(), 'needs_adjudication')
  }
  compactionState = 'idle'
  f.members.push({ id: 'blocked', status: 'blocked' })
  assert.equal(await phase(), 'needs_adjudication')
})

test('live telemetry is detached and sidebar skips detail probes and cold lookup', async () => {
  const f = fixture()
  const todo = [{ status: 'pending' }, { status: 'completed' }]
  f.services.sessionProjections = { stateOf: () => todo }
  f.services.sessionQuery = { observeSession: () => assert.fail('sidebar must not observe cold history') }
  registerStatusProbe('modes', () => ({ id: 'review', label: 'Review' }))
  let detailReads = 0
  registerStatusProbe('worktree', async () => { detailReads++; return { enabled: true, activeCount: 4, landableCount: 2, dirtyCount: 1 } })
  registerStatusProbe('blackboard', () => ({ entryCount: 3 }))
  f.members.push({ id: 'backoff', status: 'running', retries: 1 })
  f.state.awaitingChildren = true
  const batch = snapshotSidebarBatch(f.ctx, ['root', 'cold'], f.options)
  assert.equal(batch.root.phase, 'waiting_children')
  assert.equal(batch.root.retrying, true)
  assert.ok(batch.root.elapsedMs >= 500)
  assert.deepEqual(batch.cold, { isWeir: false, phase: 'idle', activeChildrenCount: 0, blockedChildrenCount: 0, retrying: false, elapsedMs: 0 })
  assert.equal(detailReads, 0)
  const snapshot = await snapshotSession(f.ctx, 'root', f.options)
  assert.equal(snapshot.notifyGate.awaitingChildren, true)
  assert.deepEqual(snapshot.telemetry.todos, { total: 2, completed: 1 })
  assert.equal(snapshot.telemetry.mode.label, 'Review')
  assert.equal(snapshot.telemetry.worktree.landableCount, 2)
  assert.equal(snapshot.telemetry.blackboard.entryCount, 3)
  assert.equal(detailReads, 1)
})

test('cold observation disposes on success and read failure, never activates', async () => {
  const f = fixture()
  let disposals = 0
  const lease = { header: { agentPreset: 'standard' }, projections: { values: { agentPreset: 'weir' } },
    events: [{ type: 'todo/write', data: { todos: [{ status: 'completed' }] } }], [Symbol.dispose]: () => { disposals++ } }
  f.services.sessionQuery = { observeSession: async () => lease }
  const cold = await snapshotSession(f.ctx, 'cold')
  assert.equal(cold.isWeir, true)
  assert.equal(cold.live, false)
  assert.equal(cold.rootStatus, 'cold')
  assert.deepEqual(cold.telemetry.todos, { total: 1, completed: 1 })
  assert.equal(cold.telemetry.context, null)
  assert.equal(disposals, 1)
  Object.defineProperty(lease, 'projections', { get() { throw Error('bad projection') } })
  assert.equal((await snapshotSession(f.ctx, 'cold')).rootStatus, 'cold')
  assert.equal(disposals, 2)
})

test('cold status uses the current masking wire, not the retained key, without claiming live pressure', async () => {
  const f = fixture()
  const summary = { batchCount: 2, maskedCount: 5, activeMaskedCount: 3, totalShadowedTokens: 19000, totalReclaimedTokens: 18400 }
  const current = { batches: [], rereadSeqs: [], summary }
  const key = contextTrackerProjection.key
  const values = {
    agentPreset: 'weir',
    [key]: current,
    weirContextTracker: { batches: [], rereadSeqs: [], summary: { ...summary, maskedCount: 1 } },
  }
  f.services.sessionQuery = { observeSession: async () => ({ projections: { values } }) }
  assert.deepEqual((await snapshotSession(f.ctx, 'cold')).telemetry.context, {
    ratio: null, level: 'unknown', compactionState: 'idle', masking: { enabled: false, ...summary },
  })
  delete values[key]
  assert.equal((await snapshotSession(f.ctx, 'cold')).telemetry.context, null, 'do not read the legacy key even when it has v3 wire data')
  values[key] = current
  values.agentPreset = 'standard'
  assert.equal((await snapshotSession(f.ctx, 'cold')).telemetry.context, null)
})

test('non-Weir and missing optional services degrade without touching child lanes', async () => {
  const f = fixture('standard')
  f.add('child', 'running')
  f.services.jobs.list = () => assert.fail('standard status must not inspect jobs')
  const snapshot = await snapshotSession(f.ctx, 'root', f.options)
  assert.equal(snapshot.presetId, 'standard')
  assert.equal(snapshot.isWeir, false)
  assert.deepEqual(snapshot.children, [])
  assert.deepEqual(collectChildren({ get() { throw Error('unavailable') } }, 'root'), [])
})
