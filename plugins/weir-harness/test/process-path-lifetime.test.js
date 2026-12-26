import assert from 'node:assert/strict'
import test from 'node:test'
import { runFaultProbe } from './helpers/fault-probe.js'

test('a stalled nvm directory cannot stall another command or launch a late Git', async () => {
  const info = await runFaultProbe(new URL('./fixtures/process-slow-path.js', import.meta.url), { timeoutMs: 4000 })
  console.log({ heartbeats: info.heartbeats, second: info.second, ...info.result })
  assert.ok(info.secondBeforeResult && info.heartbeats > 0 && info.second.ok)
  assert.ok(info.result.maxGap < 750)
  assert.equal(info.result.helpers, 2)
  assert.equal(info.result.leaked, false)
  assert.equal(info.result.spawns, 0)
  assert.equal(info.result.timedOut, true)
  assert.equal(info.result.reaped, true)
})
