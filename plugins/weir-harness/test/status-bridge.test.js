import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { clearStatusBridge, emitSupervisionSettled, onSupervisionSettled, readStatusDetail, readStatusProbe, registerStatusProbe } from '../src/status/bridge.js'
import { mountSupervision } from '../src/delegate/supervision-mount.js'

const target = { sessionId: 'root' }
afterEach(clearStatusBridge)

test('probe mounts filter by target, survive peer failure, and dispose independently', async () => {
  const offBad = registerStatusProbe('contextGuard', () => { throw Error('realm disposed') })
  const off = registerStatusProbe('contextGuard', ({ sessionId }) => sessionId === 'root' ? { ratio: 0.2, level: 'normal', compactionState: 'idle' } : null)
  assert.deepEqual(readStatusProbe('contextGuard', target), { ratio: 0.2, level: 'normal', compactionState: 'idle' })
  assert.equal(readStatusProbe('contextGuard', { sessionId: 'foreign' }), null)
  off(); off()
  assert.equal(readStatusProbe('contextGuard', target), null)
  offBad()
  registerStatusProbe('blackboard', async () => { throw Error('missing sidecar') })
  assert.equal(await readStatusDetail('blackboard', target), null)
  registerStatusProbe('blackboard', async () => ({ entryCount: 3 }))
  assert.deepEqual(await readStatusDetail('blackboard', target), { entryCount: 3 })
  clearStatusBridge()
  assert.equal(await readStatusDetail('blackboard', target), null)
})

test('supervision observers cannot disrupt settlement or peers', () => {
  const signals = []
  onSupervisionSettled(() => { throw Error('bad observer') })
  const off = onSupervisionSettled((...args) => signals.push(args))
  emitSupervisionSettled('root', 'child')
  off()
  emitSupervisionSettled('root', 'other')
  assert.deepEqual(signals, [['root', 'child']])
})

test('the mounted supervision probe never rehydrates and terminal facts notify after state changes', async t => {
  const parent = { id: 'root', session: { id: 'root', header: {} } }
  let catalogReads = 0, auditWrites = 0
  const mount = mountSupervision({ ctx: {
    on: () => () => {}, get: key => key === 'agents' ? { get: () => parent } : undefined,
    subagents: { listDescendants: async () => { catalogReads++; return [] }, interrupt() {} },
  }, audit: async () => { auditWrites++; return { ok: true } }, supervisionNow: () => ({}) })
  try {
    assert.equal(mount.statusFor({ ...target, agent: parent }), null)
    assert.equal(catalogReads + auditWrites, 0)
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.registerMember({ id: 'child', group: 'g' })
    const signals = []
    onSupervisionSettled((root, child) => signals.push([root, child, mount.statusFor({ ...target, agent: parent }).children[0].status]))
    coordinator.terminate('child', 'done')
    await t.waitFor(() => assert.ok(signals.length), { interval: 5 })
    assert.deepEqual(signals, [['root', 'child', 'terminated']])
    assert.equal(mount.statusFor({ ...target, agent: { ...parent } }), null)
    assert.equal(catalogReads, 1)
  } finally { mount.dispose() }
})

test('task changes identify the precise live instance without reading probes or disturbing peers', async () => {
  const { onTaskExecutionChanged, emitTaskExecutionChanged } = await import('../src/status/task-events.js')
  const agent = { id: 'root' }, seen = []
  let reads = 0
  registerStatusProbe('todoDriver', () => { reads++; return null })
  onTaskExecutionChanged(() => { throw Error('observer failed') })
  const off = onTaskExecutionChanged(instance => seen.push(instance))
  assert.deepEqual(seen, [])
  emitTaskExecutionChanged(agent)
  off(); off()
  emitTaskExecutionChanged({ ...agent })
  onTaskExecutionChanged(instance => seen.push(instance))
  clearStatusBridge()
  emitTaskExecutionChanged(agent)
  assert.equal(reads, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0], agent)
})
