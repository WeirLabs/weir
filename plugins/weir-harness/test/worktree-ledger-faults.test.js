import assert from 'node:assert/strict'
import test from 'node:test'
import { runFaultProbe } from './helpers/fault-probe.js'

const fixture = new URL('./fixtures/fault-ledger.js', import.meta.url)
for (const input of ['stat:EACCES', 'unlink:EPERM', 'invalid', 'readFile:EACCES', 'uncertain', 'replaced']) {
  test(`${input} fails closed without spinning or changing either file`, async () => {
    const { result } = await runFaultProbe(fixture, { input, timeoutMs: 1500 })
    assert.deepEqual(result, { code: 'LOCK_FAILED', unchanged: true, preserved: true })
  })
}

for (const input of ['stat:ENOENT', 'live']) {
  test(`${input} with frozen time yields to another ledger and stops`, async () => {
    const probe = await runFaultProbe(fixture, { input })
    assert.equal(probe.secondBeforeResult, true)
    assert.equal(probe.second, 1)
    assert.ok(probe.heartbeats > 0)
    assert.deepEqual(probe.result, { code: 'LOCK_TIMEOUT', unchanged: true, preserved: true })
  })
}

for (const input of ['writeFileSync', 'closeSync', 'beforeClose', 'late']) {
  test(`lock initialization ${input} error leaves no handle or lock and aborts rebuild`, async () => {
    const { result } = await runFaultProbe(new URL('./fixtures/fault-lock-write.js', import.meta.url), { input })
    assert.deepEqual(result, { code: input === 'late' ? 'LOCK_TIMEOUT' : 'LOCK_FAILED', closed: true, released: true, unchanged: true })
  })
}

test('rebuild cannot publish or release after losing ownership', async () => {
  const { result } = await runFaultProbe(fixture, { input: 'lost' })
  assert.deepEqual(result, { code: 'LOCK_FAILED', unchanged: true, preserved: true })
})
