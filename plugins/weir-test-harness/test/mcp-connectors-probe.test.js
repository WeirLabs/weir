import assert from 'node:assert/strict'
import test from 'node:test'
import { waitForClassicDiscovery } from '../src/mcp-connectors-probe.js'

const rpc = { server: 'legacy_srv', method: 'tools/list' }
const listing = state => ({ managed: [{ identity: 'other', state: 'mounted' }, { identity: rpc.server, state }] })

test('Classic fallback observes both target mount and fresh discovery without waiting for peers', async () => {
  const log = [rpc, { ...rpc, server: 'other' }]
  let ready = false
  const manager = { list() {
    if (!ready) {
      ready = true
      return listing('starting')
    }
    const value = listing('mounted')
    value.managed[0].state = 'starting'
    return value
  } }
  let discovered = false
  setTimeout(() => { log.push(rpc); discovered = true }, 40)
  await waitForClassicDiscovery(manager, () => log, 1)
  assert.ok(ready && discovered)
})

for (const [reason, list, log] of [
  ['stale or foreign discovery', () => listing('mounted'), [rpc, { ...rpc, server: 'other' }]],
  ['only a peer mounted', () => listing('starting'), [rpc, rpc]],
  ['inventory never returns', () => new Promise(() => {}), [rpc, rpc]],
]) test(`Classic fallback times out: ${reason}`, async () => {
  await assert.rejects(waitForClassicDiscovery({ list }, () => log, 1, 30), /legacy_srv timed out.*tools\/list/)
})
