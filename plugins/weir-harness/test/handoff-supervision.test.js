import test from 'node:test'
import assert from 'node:assert/strict'
import { mountSupervision } from '../src/delegate/supervision-mount.js'

test('supervision evidence reads only the existing coordinator for the exact live parent and mount', async () => {
  const parent = { id: 'root', session: { id: 'root' } }
  let live = parent
  let catalogReads = 0
  const ctx = {
    on() {},
    get: key => key === 'agents' ? { get: () => live } : undefined,
    subagents: { listDescendants: async () => { catalogReads++; return [] } },
  }
  const mount = mountSupervision({ ctx, audit() {}, supervisionNow: () => ({}) })
  const other = mountSupervision({ ctx, audit() {}, supervisionNow: () => ({}) })
  assert.equal(mount.childStatusFor(parent, 'child'), undefined)
  assert.equal(catalogReads, 0)
  const coordinator = await mount.coordinatorFor(parent, [])
  coordinator.hydrate({ children: [{ id: 'child', status: 'blocked' }], groups: [], untracked: [] })
  assert.equal(mount.childStatusFor(parent, 'child'), 'blocked')
  assert.equal(other.childStatusFor(parent, 'child'), undefined)
  live = { ...parent }
  assert.equal(mount.childStatusFor(live, 'child'), undefined)
  assert.equal(mount.childStatusFor(parent, 'child'), undefined)
  live = parent
  mount.dispose()
  other.dispose()
  assert.equal(mount.childStatusFor(parent, 'child'), undefined)
  assert.equal(catalogReads, 1)
})
