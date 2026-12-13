import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, createModesRemote, feedModesBridge, modesContribution } from '../../src/modes/remote.js'
import { createModeStore } from '../../src/modes/loader.js'

const active = { kind: 'file', id: 'review', name: 'Review', scope: 'builtin' }

test('RPC reads and CRUD never use the command or session append paths', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'weir-mode-remote-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const wire = { active, pending: null, warnings: [] }
  const service = {}
  const session = { header: { id: 's', cwd }, append: () => assert.fail('unexpected log write') }
  let disposed = 0
  const face = { service, storeFor: session => createModeStore({ cwd: session?.header.cwd, profileRoot: join(cwd, 'profile') }), skills: { list: async () => [] }, runtime: { statusFor: (_session, view) => view }, capabilityNames: async () => ['test'] }
  const off = feedModesBridge('weir', face)
  t.after(off)
  const agent = { id: 's', session }
  const remote = createModesRemote({ agents: () => ({ get: () => agent }), agentPresets: () => ({ serviceFor: () => service }), sessionQuery: () => ({ observeSession: async id => id === 's' ? {
    ...session, projections: { values: { agentPreset: 'weir', weirMode: wire } }, [Symbol.dispose]: () => { disposed++ },
  } : null }) })
  assert.deepEqual(await remote.status('s'), wire)
  assert.deepEqual((await remote.catalog('s')).capabilityPresets, ['test'])
  assert.equal((await remote.catalog(null)).roots.project, null)
  assert.equal((await remote.save('s', { scope: 'project', definition: { id: '../escape', name: 'bad' } })).ok, false)
  assert.equal((await remote.save(null, { scope: 'project', definition: { id: 'bad', name: 'bad' } })).ok, false)
  assert.equal((await remote.save('s', { scope: 'project', definition: { id: 'local', name: 'Local' } })).entry.id, 'local')
  assert.equal((await remote.duplicate(null, { scope: 'profile', sourceScope: 'builtin', id: 'review' })).entry.id, 'review-copy')
  assert.deepEqual(await remote.delete('s', { scope: 'project', id: 'local' }), { ok: true, id: 'local' })
  assert.equal(disposed, 5)
  await assert.rejects(() => remote.status('unknown'), /not found/)
})

test('registers a distinct Host contribution and frozen typert binding', () => {
  const row = modesContribution()
  assert.equal(row.package, 'weir-modes')
  assert.equal(row.face, 'host')
  assert.deepEqual(row.invocations.map(({ namespace, method, parameters }) => [`${namespace}/${method}`, parameters.map(row => row.wire)]), [
    ['weirModes/catalog', ['sessionId']], ['weirModes/status', ['sessionId']], ['weirModes/save', ['sessionId', 'request']], ['weirModes/delete', ['sessionId', 'request']], ['weirModes/duplicate', ['sessionId', 'request']],
  ])
  const services = new Map(), endpoints = new Map()
  const typert = { local: endpoints, register({ invocations }) { for (const row of invocations) endpoints.set(`${row.namespace}/${row.method}`, row) } }
  const ctx = { get: name => name === 'typert' ? typert : services.get(name), reflect: { provide: (name, service) => services.set(name, service) }, effect: fn => fn() }
  apply(ctx)
  const remote = services.get('weirModesRemote')
  assert.ok(Object.isFrozen(remote.typertRemote))
  assert.deepEqual(remote.typertRemote, { namespace: 'weirModes', serviceKey: 'weirModesRemote', service: remote })
  assert.equal(endpoints.size, 5)
})
