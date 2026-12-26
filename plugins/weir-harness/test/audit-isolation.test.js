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
