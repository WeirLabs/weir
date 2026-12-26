import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { runFaultProbe } from './helpers/fault-probe.js'

const fixture = new URL('./fixtures/fault-host.js', import.meta.url)

test('parent cuts off a synchronously blocked probe and removes its private home', async () => {
  await assert.rejects(runFaultProbe(fixture, { input: 'block', timeoutMs: 1200 }), error => {
    assert.equal(error.code, 'PROBE_TIMEOUT')
    assert.equal(error.started, true)
    assert.equal(error.heartbeats, 0)
    assert.equal(existsSync(error.root), false)
    assert.throws(() => process.kill(error.pid, 0), { code: 'ESRCH' })
    return true
  })
})

test('heartbeat and independent request progress before the first request settles', async () => {
  const probe = await runFaultProbe(fixture, { input: 'wait' })
  assert.ok(probe.heartbeats > 0)
  assert.equal(probe.second, 'pong')
  assert.equal(probe.secondBeforeResult, true)
  assert.deepEqual(probe.result, [probe.root, probe.root, probe.root])
  assert.equal(existsSync(probe.root), false)
})

for (const input of ['unhandled', 'throw', 'early-exit']) {
  test(`probe rejects ${input} even if exit or result looks successful`, async () => {
    await assert.rejects(runFaultProbe(fixture, { input }), { code: 'PROBE_EXIT' })
  })
}
