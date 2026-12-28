import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import { captureCapabilityOwner, createCapabilityMutationService, createCapabilityReadService, feedCapabilityReadBridge } from '../src/capabilities/capability-remote.js'

function lease(id, release) {
  return { header: { id, cwd: '/workspace' }, events: [], projections: { values: { agentPreset: 'weir' } }, [Symbol.dispose]: release }
}

test('an empty path is rejected without reserving an observation', async () => {
  let observations = 0
  const service = createCapabilityMutationService({ observeSession() { observations++ } })
  const result = await service.skillPathAdd('a', { path: ' ', expectedRevision: 0 })
  assert.equal(result.error.code, 'path-empty')
  assert.equal(observations, 0)
})
test('replacing the same Agent ID during observation revokes publication', async t => {
  t.after(feedCapabilityReadBridge({ readPresetId: 'weir' }))
  let agent = { id: 'a' }
  const service = createCapabilityReadService({ agents: () => new Map([['a', agent]]), async observeSession(id) {
    agent = { id }
    return lease(id, () => {})
  } })
  await assert.rejects(service.conditions('a'), { code: 'owner-changed' })
})
test('install ownership capture rejects a replacement mount before dispatch', async t => {
  const faces = { readPresetId: 'weir' }
  const release = feedCapabilityReadBridge(faces)
  let releases = 0
  const capture = captureCapabilityOwner({ observeSession: id => lease(id, () => releases++) })
  const pending = capture('a')
  release()
  t.after(feedCapabilityReadBridge(faces))
  await assert.rejects(pending, { code: 'owner-changed' })
  assert.equal((await capture('a')).faces, faces)
  assert.equal(releases, 2)
})
test('cancelled MCP ownership never proceeds from a late lease', async () => {
  const gate = Promise.withResolvers()
  const controller = new AbortController()
  let signal
  let releases = 0
  const service = createCapabilityMutationService({ async observeSession(id, options) {
    signal = options?.signal
    await gate.promise
    return lease(id, () => releases++)
  } })
  const result = service.mutate('target', { action: 'setDefault', identity: 'one', enabled: false }, controller.signal).catch(error => error)
  await turn()
  controller.abort()
  gate.resolve()
  assert.equal((await result).code, 'channel-unavailable')
  await turn()
  assert.equal(signal.aborted, true)
  assert.equal(releases, 1)
})
test('oversized mutation requests never enter Host observation', async () => {
  let observations = 0
  const service = createCapabilityMutationService({ observeSession() { observations++ } })
  for (const method of ['mutate', 'batch', 'skillPathAdd', 'skillPathRemove']) {
    const result = await service[method]('target', { action: 'setDefault', extra: 'x'.repeat(3 * 1024 * 1024) }).catch(error => error)
    assert.equal(observations, 0)
    assert.equal(result.status, 'validation-failed')
  }
})
test('late second observation expires in the original round, releases once and cannot publish', async t => {
  t.after(feedCapabilityReadBridge({ readPresetId: 'weir' }))
  const signals = []
  let releases = 0
  const service = createCapabilityReadService({ async observeSession(id, options) {
    signals.push(options?.signal)
    await new Promise(resolve => setTimeout(resolve, 2800))
    return lease(id, () => releases++)
  } })
  await assert.rejects(service.conditions('a'), { code: 'channel-unavailable' })
  assert.equal(signals.length, 2)
  assert.equal(signals[1].aborted, true)
  assert.equal(releases, 1)
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(releases, 2)
})
test('one burst shares two independent observations; cancelling a subscriber does not cancel its peers', async t => {
  t.after(feedCapabilityReadBridge({ readPresetId: 'weir' }))
  const gate = Promise.withResolvers()
  const signals = []
  let releases = 0
  const service = createCapabilityReadService({ sessionQuery: () => ({
    async observeSession(id, options) {
      signals.push(options?.signal)
      await gate.promise
      return lease(id, () => releases++)
    },
  }) })
  const controller = new AbortController()
  const results = Promise.allSettled([service.conditions('a', controller.signal), ...Array.from({ length: 47 }, () => service.conditions('a'))])
  controller.abort()
  await turn()
  const peak = signals.length
  gate.resolve()
  const settled = await results
  assert.equal(peak, 1)
  assert.equal(signals.length, 2)
  assert.equal(releases, 2)
  assert.equal(settled[0].status, 'rejected')
  assert.ok(settled.some(r => r.status === 'fulfilled'))
  assert.ok(settled.some(r => r.status === 'rejected' && r.reason.code === 'channel-unavailable'))
})

for (const cancelled of [0, 1]) {
  test(`three staggered reads use at most one refresh when caller ${cancelled + 1} cancels`, async t => {
    t.after(feedCapabilityReadBridge({ readPresetId: 'weir' }))
    const gate = Promise.withResolvers()
    const callers = Array.from({ length: 3 }, () => new AbortController())
    let observations = 0, releases = 0
    const service = createCapabilityReadService({ async observeSession(id) {
      observations++
      await gate.promise
      return lease(id, () => releases++)
    } })
    const reads = []
    for (const caller of callers) {
      reads.push(service.conditions('a', caller.signal).catch(error => error))
      await turn()
    }
    callers[cancelled].abort()
    gate.resolve()
    const results = await Promise.all(reads)
    assert.equal(results[cancelled].code, 'channel-unavailable')
    for (const [i, result] of results.entries()) if (i !== cancelled) assert.ok(!(result instanceof Error))
    assert.ok(observations <= 4, `started ${observations} observations`)
    assert.equal(releases, observations)
  })
}
for (const change of ['Agent', 'Profile', 'feed']) {
  test(`queued refresh cannot cross ${change} replacement with the same session ID`, async t => {
    let agent = { id: 'a' }
    let profile = 'one'
    const faces = { readPresetId: 'weir', profileContext: () => ({ home: '/tmp', name: profile }) }
    const release = feedCapabilityReadBridge(faces)
    t.after(release)
    const gate = Promise.withResolvers()
    const service = createCapabilityReadService({ agents: () => new Map([['a', agent]]), async observeSession(id) {
      await gate.promise
      return lease(id, () => {})
    } })
    const reads = []
    for (let i = 0; i < 3; i++) {
      reads.push(service.conditions('a').catch(error => error))
      await turn()
    }
    if (change === 'Agent') agent = { id: 'a' }
    if (change === 'Profile') profile = 'two'
    if (change === 'feed') {
      release()
      t.after(feedCapabilityReadBridge(faces))
    }
    const fresh = service.conditions('a')
    gate.resolve()
    await fresh
    for (const result of await Promise.all(reads)) assert.equal(result.code, 'owner-changed')
  })
}

test('queued waits expire from admission; a new attempt can recover before late leases arrive', async t => {
  t.after(feedCapabilityReadBridge({ readPresetId: 'weir' }))
  // Expiry uses a timer, but recovery compares monotonic admission times.
  // Reach the deadline on both clocks before retrying with two leases still held.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  t.mock.method(performance, 'now', () => Date.now())
  const gate = Promise.withResolvers()
  const signals = []
  const releases = []
  const service = createCapabilityReadService({ async observeSession(id, { signal }) {
    const seq = signals.push(signal)
    if (seq <= 2) await gate.promise
    return lease(id, () => releases.push(seq))
  } })
  try {
    const waits = []
    for (let i = 0; i < 3; i++) {
      waits.push(assert.rejects(service.conditions('a'), { code: 'channel-unavailable' }))
      await turn()
    }
    t.mock.timers.tick(4999)
    assert.equal(signals.length, 2)
    assert.ok(signals.every(signal => !signal.aborted))
    t.mock.timers.tick(1)
    await Promise.all(waits)
    assert.equal(signals.length, 2)
    assert.ok(signals.every(signal => signal.aborted))
    assert.deepEqual(releases, [])
    const recovery = service.conditions('a')
    await turn()
    t.mock.timers.tick(5000) // A wrongly queued recovery must fail, not hang.
    await recovery
    assert.deepEqual(releases, [3, 4])
  } finally {
    gate.resolve()
    await turn()
  }
  assert.deepEqual(releases.toSorted(), [1, 2, 3, 4])
})
