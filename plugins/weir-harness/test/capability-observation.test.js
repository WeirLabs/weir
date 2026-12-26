import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import { createCapabilityReadService, feedCapabilityReadBridge } from '../src/capabilities/capability-remote.js'

function lease(id, release) {
  return { header: { id, cwd: '/workspace' }, events: [], projections: { values: { agentPreset: 'weir' } }, [Symbol.dispose]: release }
}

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
  const results = Promise.allSettled([service.conditions('a', { signal: controller.signal }), ...Array.from({ length: 47 }, () => service.conditions('a'))])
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
