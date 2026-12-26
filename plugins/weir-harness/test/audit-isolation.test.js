import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runFaultProbe } from './helpers/fault-probe.js'

for (const op of ['statSync', 'openSync', 'readSync']) {
  test(`slow nonempty audit ${op} does not stall the host or another directory`, async () => {
    const { result, second, pid, heartbeats, secondBeforeResult } = await runFaultProbe(new URL('./fixtures/audit-host.js', import.meta.url), { input: { op }, timeoutMs: 5000 })
    assert.ok(result.elapsed < 600, `30ms timer took ${result.elapsed}`)
    assert.ok(result.hit > 0 && result.hit !== pid)
    assert.ok(heartbeats > 0 && secondBeforeResult)
    assert.equal(second, 2)
    assert.equal(result.length, 0)
    assert.equal(result.retry, 2)
  })
}

for (const route of ['create', 'resume', 'mounted', 'first', 'binding']) {
  test(`nonempty delayed audit at ${route}: no false evidence and retry succeeds`, async () => {
    const { result, second, pid, heartbeats, secondBeforeResult } = await runFaultProbe(new URL('./fixtures/audit-host.js', import.meta.url), { input: { op: 'openSync', route }, timeoutMs: 5000 })
    assert.ok(result.elapsed < 600 && result.hit > 0 && result.hit !== pid)
    assert.ok(heartbeats > 0 && secondBeforeResult)
    assert.equal(second, 2)
    if (route === 'binding') assert.equal(result.length, 0)
    else assert.equal(result.unknown, true)
    assert.equal(result.retry, route === 'binding' ? 'audit' : 'running')
  })
}

for (const op of ['appendFileSync', 'mkdirSync', 'openSync', 'fifo']) {
  test(`audit ${op} emits immediately and another directory completes in order`, { skip: op === 'fifo' && process.platform === 'win32' }, async () => {
    const fifo = op === 'fifo'
    const { result, second, pid, heartbeats, secondBeforeResult } = await runFaultProbe(new URL('./fixtures/audit-host.js', import.meta.url), { input: { op, route: fifo ? 'fifo' : 'write' }, timeoutMs: 4000 })
    assert.equal(result.immediate, 1)
    assert.ok(result.elapsed < 600 && heartbeats > 0)
    if (!fifo) assert.ok(result.hit > 0 && result.hit !== pid && secondBeforeResult)
    assert.equal(result.ok, false)
    assert.deepEqual(second, [1, 2])
  })
}

test('parent disconnect reaps the helper inside a blocked audit open', async () => {
  const { result, pid } = await runFaultProbe(new URL('./fixtures/audit-host.js', import.meta.url), { input: { op: 'openSync', route: 'disconnect' } })
  assert.ok(result.hit > 0 && result.hit !== pid)
  for (let i = 0; i < 100; i++) {
    try { process.kill(result.hit, 0) } catch (error) {
      assert.equal(error.code, 'ESRCH')
      return
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('helper exit not confirmed')
})

test('permission failure cannot release a binding from an older assistant message', async () => {
  const { result, pid } = await runFaultProbe(new URL('./fixtures/audit-host.js', import.meta.url), { input: { op: 'denied', route: 'binding' } })
  assert.ok(result.hit > 0 && result.hit !== pid)
  assert.equal(result.length, 0)
  assert.equal(result.retry, 'audit')
})

test('a same-size replacement between stat and open is not binding evidence; a fresh probe can retry', async () => {
  const { result, pid } = await runFaultProbe(new URL('./fixtures/audit-host.js', import.meta.url), { input: { op: 'swap', route: 'binding' } })
  assert.ok(result.hit > 0 && result.hit !== pid)
  assert.equal(result.length, 0)
  assert.equal(result.retry, 'audit')
})

for (const op of ['swap', 'drop']) {
  test(`audit append does not confirm a ${op} at the real helper`, async () => {
    const { result, pid, second } = await runFaultProbe(new URL('./fixtures/audit-host.js', import.meta.url), { input: { op, route: 'write' } })
    assert.ok(result.hit > 0 && result.hit !== pid)
    assert.equal(result.ok, false)
    assert.deepEqual(second, [1, 2])
  })
}
