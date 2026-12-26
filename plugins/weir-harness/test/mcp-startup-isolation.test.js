import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import { createMcpManager } from '../src/capabilities/mcp-manager.js'
import { mcpFacadeBridgeFor } from '../src/capabilities/mcp-facade-plugin.js'

const agent = { session: { id: 'selected' } }
function fixture(ids, hooks = {}, config = {}) {
  const servers = Object.fromEntries(ids.map(identity => [identity, {
    identity, label: identity, generation: 1, incarnation: `registration-${identity}`,
    client: { transport: 'stdio', serverName: identity, command: 'fixture', args: [] },
  }]))
  const registry = { read: async () => ({ kind: 'ok', servers, revision: 1, enabled: [], warnings: [] }) }
  const lifecycle = { snapshotFor: () => ({ state: 'ready', mcpServers: ids,
    mcpIncarnations: Object.fromEntries(ids.map(id => [id, `registration-${id}`])) }) }
  const events = new Map(), services = {}, rows = new Map(), created = [], removed = []
  const root = {
    async create(options) {
      const { identity } = options.config[0].config
      created.push(identity)
      const fiber = {
        uid: 1, state: 2,
        async await() { await hooks.ready?.(identity) },
        async dispose() { await hooks.dispose?.(identity); fiber.uid = null; fiber.state = 5 },
      }
      rows.set(options.id, { options })
      rows.set(`${options.id}-client`, { options: options.config[1], fiber })
      mcpFacadeBridgeFor(options.id).onRegister(`mcp__${identity}__echo`)
      await hooks.create?.(identity)
    },
    async remove(id) { removed.push(id); rows.delete(id); rows.delete(`${id}-client`) },
  }
  const loader = { root, entries: () => rows.values(), store: {}, resolve: id => rows.get(id), await: async () => {} }
  root.tree = loader
  const dispose = createMcpManager({ registry, lifecycle, loader,
    processAdapter: { prepare: async client => { await hooks.prepare?.(client.serverName); return { client } } },
  })({ get: name => services[name], on: (event, fn) => events.set(event, fn),
    reflect: { provide: (name, value) => { services[name] = value } } }, config)
  const manager = services.weirMcpManager
  const states = async () => Object.fromEntries((await manager.list()).managed.map(row => [row.identity, row.state]))
  return { manager, states, created, removed, dispose, services, events, servers, loader, rows, lifecycle }
}

test('a selected healthy server admits calls and lists alongside starting and failed siblings', { timeout: 2000 }, async () => {
  const stuck = Promise.withResolvers()
  const f = fixture(['slow', 'bad', 'ok'], { ready(id) {
    if (id === 'slow') return stuck.promise
    if (id === 'bad') throw new Error('fixture discovery failed')
  } })
  const starting = f.manager.start()
  try {
    await turn()
    assert.equal(await f.manager.gate.admit(agent, 'ok', 1), true)
    assert.equal(await f.manager.gate.admit(agent, 'slow', 1), false)
    assert.deepEqual(await f.states(), { slow: 'starting', bad: 'degraded', ok: 'mounted' })
  } finally {
    stuck.resolve()
    await starting
    await f.manager.pauseForConnectors()
    await f.dispose()
  }
})

test('one deadline covers preparation and queue; timed out work retains capacity until settlement', { timeout: 2000 }, async () => {
  const hold = Promise.withResolvers(), attempts = []
  const ids = ['one', 'two', 'three', 'four', 'queued']
  const f = fixture(ids, { prepare(id) { attempts.push(id); return hold.promise } }, { operationTimeoutMs: 60 })
  try {
    const first = f.manager.start()
    assert.equal(f.manager.start(), first)
    await turn()
    assert.equal((await f.states()).queued, 'starting')
    assert.equal((await first).mounted, 0)
    assert.deepEqual(attempts, ids.slice(0, 4))
    assert.deepEqual(Object.values(await f.states()), ids.map(() => 'degraded'))
    const retry = await f.manager.recoverResidue({ identity: 'queued' })
    assert.equal(retry.status, 'recovery-incomplete')
    assert.equal(attempts.length, 4)
    hold.resolve()
    await turn()
    assert.deepEqual(f.created, [])
    assert.equal((await f.manager.recoverResidue({ identity: 'queued' })).status, 'recovered')
    assert.deepEqual(f.created, ['queued'])
  } finally { hold.resolve(); await f.manager.pauseForConnectors(); await f.dispose() }
})

test('manager readiness waits for its own client, not a tree barrier including the stuck sibling', { timeout: 2000 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['lag', 'fast'], { ready: id => id === 'lag' ? hold.promise : undefined }, { startupTimeoutMs: 30 })
  f.loader.await = () => hold.promise
  try {
    assert.equal((await f.manager.start()).mounted, 1)
    assert.deepEqual(await f.states(), { lag: 'degraded', fast: 'mounted' })
    await f.manager.recoverResidue({ identity: 'lag' })
    assert.deepEqual(f.created, ['lag', 'fast'])
  } finally { hold.resolve(); await f.manager.pauseForConnectors(); await f.dispose() }
})

test('disposing one revision revokes retained gates and cleans up late startup without touching its twin', { timeout: 2000 }, async () => {
  const hold = Promise.withResolvers()
  const ids = ['alpha', 'beta']
  const old = fixture(ids, { ready: id => id === 'alpha' ? hold.promise : undefined })
  const startup = old.manager.start()
  await turn()
  const twin = fixture(ids)
  try {
    await twin.manager.start()
    const { gate } = old.manager
    const permit = await gate.permit(agent, 'beta', 1)
    assert.ok(permit)
    const pending = gate.admit(agent, 'beta', 1)
    const closing = old.dispose()
    assert.equal(gate.assertPermit(permit), false)
    assert.equal(gate.enabledFor(agent, 'beta'), false)
    assert.equal(await pending, false)
    hold.resolve()
    await Promise.all([startup, closing])
    assert.deepEqual(await Promise.all(ids.map(id => gate.admit(agent, id, 1))), [false, false])
    assert.equal((await old.manager.recoverResidue()).status, 'unsupported')
    assert.equal(old.rows.size + old.manager.publicNames.size, 0)
    assert.deepEqual(await twin.states(), { alpha: 'mounted', beta: 'mounted' })
    assert.ok(await twin.manager.gate.admit(agent, 'alpha', 1))
  } finally { hold.resolve(); await old.dispose(); await twin.dispose() }
})

test('a timed-out client cannot publish after deadline or reuse an old bridge on same-generation retry', { timeout: 2000 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['late', 'live'], { ready: id => id === 'late' ? hold.promise : undefined }, { operationTimeoutMs: 50 })
  try {
    const start = f.manager.start()
    await turn()
    const old = mcpFacadeBridgeFor('weir-mcp-late')
    await start
    assert.equal(await f.manager.gate.admit(agent, 'live', 1), true)
    assert.equal((await f.states()).late, 'cleanup-unknown')
    await Promise.all(Array.from({ length: 20 }, () => f.manager.recoverResidue({ identity: 'late' })))
    assert.deepEqual(f.created, ['late', 'live'])
    hold.resolve()
    await turn()
    assert.equal(await f.manager.gate.admit(agent, 'late', 1), false)
    assert.equal((await f.manager.recoverResidue({ identity: 'late' })).status, 'recovered')
    assert.deepEqual(f.created, ['late', 'live', 'late'])
    assert.equal(await f.manager.gate.admit(agent, 'late', 1), true)
    assert.equal(await old.admit(agent), null)
    assert.equal(old.isEnabledFor(agent), false)
    assert.throws(() => old.onRegister('stale'))
    assert.equal(f.manager.publicNames.has('stale'), false)
  } finally { hold.resolve(); await f.dispose() }
})

test('mode switches isolate a stuck close, invalidate earlier permits and never pile up disposals', { timeout: 2000 }, async () => {
  const hold = Promise.withResolvers(), closes = []
  const f = fixture(['stuck', 'ready'], { dispose(id) {
    closes.push(id)
    if (id === 'stuck') return hold.promise
  } }, { cleanupTimeoutMs: 1000, shutdownTimeoutMs: 50 })
  try {
    await f.manager.start()
    const previous = await f.manager.gate.permit(agent, 'ready', 1)
    f.services.mcpManager = { list: () => [] }
    f.services.connectors = {}
    const pausing = f.events.get('plugin-manager/changed')()
    const listing = await f.manager.list()
    assert.equal(listing.warnings[0]?.code, 'classic-shutdown-incomplete')
    assert.equal((await f.manager.executeMigration()).status, 'unsupported')
    delete f.services.connectors
    await f.events.get('internal/service')('connectors')
    await pausing
    assert.deepEqual(await f.states(), { stuck: 'cleanup-unknown', ready: 'mounted' })
    assert.ok(await f.manager.gate.admit(agent, 'ready', 1))
    assert.equal(f.manager.gate.assertPermit(previous), false)
    await Promise.all(Array.from({ length: 20 }, () => f.manager.recoverResidue({ identity: 'stuck' })))
    assert.deepEqual(closes, ['stuck', 'ready'])
    assert.deepEqual(f.created, ['stuck', 'ready', 'ready'])
    hold.resolve()
    await turn()
    assert.equal((await f.manager.recoverResidue({ identity: 'stuck' })).status, 'recovered')
    assert.deepEqual(await f.states(), { stuck: 'mounted', ready: 'mounted' })
  } finally { hold.resolve(); await f.dispose() }
})

test('a switch during startup invalidates that round and coalesces rapid toggles to the final mode', { timeout: 2000 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['waiting', 'usable'], { ready: id => id === 'waiting' ? hold.promise : undefined }, { operationTimeoutMs: 500, shutdownTimeoutMs: 40 })
  try {
    const startup = f.manager.start()
    await turn()
    const old = await f.manager.gate.permit(agent, 'usable', 1)
    assert.ok(old)
    f.services.mcpManager = { list: () => [] }
    let resumed
    for (let n = 0; n < 20; n++) {
      f.services.connectors = {}
      f.events.get('plugin-manager/changed')()
      delete f.services.connectors
      resumed = f.events.get('plugin-manager/changed')()
      assert.equal(f.manager.gate.assertPermit(old), false)
    }
    await Promise.all([startup, resumed])
    assert.deepEqual(f.created, ['waiting', 'usable', 'usable'])
    assert.ok(await f.manager.gate.admit(agent, 'usable', 1))
    hold.resolve()
    await turn()
    assert.equal(await f.manager.gate.admit(agent, 'waiting', 1), false)
    assert.equal((await f.manager.recoverResidue({ identity: 'waiting' })).status, 'recovered')
  } finally { hold.resolve(); await f.dispose() }
})

test('a residual group blocks only its own identity and cannot be bypassed by a suffixed group', { timeout: 2000 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['orphan', 'normal'], {}, { operationTimeoutMs: 80, cleanupTimeoutMs: 500 })
  const group = 'weir-mcp-orphan'
  const fiber = { uid: 1, state: 2, async dispose() { await hold.promise; fiber.uid = null } }
  f.rows.set(group, { options: { id: group, group: true, name: 'cordis:group' }, fiber })
  f.rows.set('external', { options: { id: 'external', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'untouched' } } })
  try {
    const startup = f.manager.start()
    await turn()
    assert.ok(await f.manager.gate.admit(agent, 'normal', 1))
    assert.equal((await startup).mounted, 1)
    assert.deepEqual(await f.states(), { orphan: 'cleanup-unknown', normal: 'mounted' })
    assert.deepEqual(f.created, ['normal'])
    assert.equal((await f.manager.list()).unmanaged[0].readOnly, true)
    hold.resolve()
    await turn()
    assert.equal((await f.manager.recoverResidue({ identity: 'orphan' })).status, 'recovered')
    assert.deepEqual(f.created, ['normal', 'orphan'])
  } finally { hold.resolve(); await f.dispose() }
  assert.deepEqual([...f.rows.keys()], ['external'])
})

test('the exact group can publish its client asynchronously after root.create returns', async () => {
  const f = fixture(['async'])
  const create = f.loader.root.create
  f.loader.root.create = async options => {
    const fiber = {
      state: 2, uid: 1,
      async await() { await create(options) },
      async dispose() { fiber.uid = null },
    }
    f.rows.set(options.id, { options, fiber })
  }
  try {
    assert.equal((await f.manager.start()).mounted, 1)
    assert.equal(await f.manager.gate.admit(agent, 'async', 1), true)
  } finally { await f.dispose() }
})

test('an occupied identity queue cannot pin startup, retry, or shutdown beyond the round deadline', { timeout: 1000 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['queued', 'up'], {}, { operationTimeoutMs: 50, shutdownTimeoutMs: 40 })
  const blocked = f.manager.serialize('queued', () => hold.promise)
  try {
    assert.equal((await f.manager.start()).mounted, 1)
    assert.deepEqual(f.created, ['up'])
    const recover = () => f.manager.recoverResidue({ identity: 'queued' })
    const outcomes = await Promise.all(Array.from({ length: 20 }, recover))
    assert.ok(outcomes.every(result => result.status === 'recovery-incomplete'))
    assert.ok(await f.manager.gate.admit(agent, 'up', 1))
    await f.dispose()
  } finally { hold.resolve(); await blocked; await f.dispose() }
  await turn()
  assert.deepEqual(f.created, ['up'])
})

test('a stalled inventory read times out explicitly and retries do not pile up or revive a disposed manager', { timeout: 1000 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['unseen'], {}, { operationTimeoutMs: 50 })
  const read = f.manager.registry.read
  let calls = 0
  f.manager.registry.read = async () => { calls++; await hold.promise; return read() }
  try {
    const startup = f.manager.start()
    await turn()
    const views = await Promise.all(Array.from({ length: 20 }, () => f.manager.list()))
    assert.ok(views.every(view => view.unavailable?.status === 'unavailable'))
    assert.equal((await startup).skipped, 'unavailable')
    assert.equal((await f.manager.recoverResidue()).status, 'unavailable')
    assert.ok(calls <= 2)
    await f.dispose()
    hold.resolve()
    await turn()
    assert.deepEqual(f.created, [])
  } finally { hold.resolve(); await f.dispose() }
})

test('unload disposes the owned client even when its readiness promise never resolves', { timeout: 1000 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['unready'], { ready: () => hold.promise }, { shutdownTimeoutMs: 50 })
  try {
    const pending = f.manager.start()
    await turn()
    assert.equal(f.rows.size, 2)
    await f.dispose()
    await pending
    assert.equal(f.rows.size, 0)
    assert.equal(f.manager.publicNames.size, 0)
    assert.equal(mcpFacadeBridgeFor('weir-mcp-unready'), null)
  } finally { hold.resolve(); await turn() }
})

test('a create settling after unload and cleanup timeout is reclaimed exactly once without harming another revision', { timeout: 1000 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['deferred'], { create: () => hold.promise }, { cleanupTimeoutMs: 20, shutdownTimeoutMs: 50 })
  await turn()
  const id = [...f.rows.keys()][0]
  await f.dispose()
  const survivor = fixture(['deferred'])
  try {
    await survivor.manager.start()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.ok(mcpFacadeBridgeFor(id))
    hold.resolve()
    await turn()
    assert.deepEqual(f.removed, [id])
    assert.equal(f.rows.size, 0)
    assert.equal(mcpFacadeBridgeFor(id), null)
    assert.ok(await survivor.manager.gate.admit(agent, 'deferred', 1))
  } finally { hold.resolve(); await survivor.dispose() }
})

test('a blocked removal never restores the previous permit or old registration on Classic resume', { timeout: 1500 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['busy'], {}, { shutdownTimeoutMs: 40, operationTimeoutMs: 80 })
  await f.manager.start()
  const oldPermit = await f.manager.gate.permit(agent, 'busy', 1)
  const blocker = f.manager.serialize('busy', () => hold.promise)
  try {
    await f.manager.pauseForConnectors()
    await f.manager.resumeClassic()
    assert.equal(f.manager.gate.assertPermit(oldPermit), false)
    assert.equal(await f.manager.gate.admit(agent, 'busy', 1), false)
    assert.equal((await f.states()).busy, 'cleanup-unknown')
    hold.resolve()
    await blocker
    await turn()
    assert.equal((await f.manager.recoverResidue()).status, 'recovered')
    assert.equal(await f.manager.gate.admit(agent, 'busy', 1), true)
    assert.equal(f.manager.gate.assertPermit(oldPermit), false)
  } finally { hold.resolve(); await f.dispose() }
})

test('a rejected residue disposal also blocks direct reconcile and migration until confirmation', async () => {
  let blocked = true
  const f = fixture(['dirty'])
  const id = 'weir-mcp-dirty'
  const fiber = { uid: 1, state: 2, async dispose() {
    if (blocked) throw new Error('disposal failed')
    fiber.uid = null
  } }
  f.rows.set(id, { options: { id, group: true, name: 'cordis:group' }, fiber })
  try {
    assert.equal((await f.manager.start()).mounted, 0)
    const retry = await f.manager.reconcileOne('dirty', f.servers.dirty)
    assert.equal(retry.status, 'cleanup-failed')
    assert.deepEqual(f.created, [])
    f.services.connectors = {}
    f.services.mcpManager = { list: () => [] }
    assert.equal((await f.manager.list()).warnings[0]?.code, 'classic-shutdown-incomplete')
    assert.equal((await f.manager.executeMigration()).status, 'unsupported')
    blocked = false
    delete f.services.connectors
    await f.events.get('plugin-manager/changed')()
    assert.deepEqual(f.created, ['dirty'])
  } finally { blocked = false; await f.dispose() }
})

test('a probe blocked in preparation cannot launch after mode change or multiply on retry', { timeout: 1500 }, async () => {
  const hold = Promise.withResolvers()
  let attempts = 0
  const f = fixture(['check'], { prepare() { if (++attempts > 1) return hold.promise } }, { operationTimeoutMs: 100 })
  try {
    await f.manager.start()
    const probes = Array.from({ length: 20 }, () => f.manager.probe(f.servers.check))
    await turn()
    assert.equal(attempts, 2)
    await f.manager.pauseForConnectors()
    const results = await Promise.all(probes)
    assert.ok(results.every(result => result.status !== 'mounted'))
    hold.resolve()
    await turn()
    assert.deepEqual(f.created, ['check'])
  } finally { hold.resolve(); await f.dispose() }
})

test('an admission read cannot cross a same-generation replacement or a lifecycle revocation', async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['same'])
  await f.manager.start()
  const { registry, gate } = f.manager
  const read = registry.read
  try {
    registry.read = async () => { await hold.promise; return read() }
    const pending = gate.admit(agent, 'same', 1)
    registry.read = read
    assert.equal((await f.manager.reconcileOne('same', f.servers.same)).status, 'mounted')
    hold.resolve()
    assert.equal(await pending, false)
    assert.equal(await gate.admit(agent, 'same', 1), true)
    const permit = gate.permit(agent, 'same', 1)
    f.lifecycle.snapshotFor = () => null
    assert.equal(await permit, null)
  } finally { hold.resolve(); await f.dispose() }
})

test('superseded supplied tokens cannot remove or restart the current mount', async () => {
  const f = fixture(['owned'])
  try {
    await f.manager.start()
    const old = f.manager.beginOperation('owned')
    const latest = f.manager.beginOperation('owned')
    assert.equal((await f.manager.reconcileOne('owned', f.servers.owned, latest)).status, 'mounted')
    const permit = await f.manager.gate.permit(agent, 'owned', 1)
    assert.equal((await f.manager.reconcileOne('owned', f.servers.owned, old)).status, 'indeterminate')
    assert.equal((await f.manager.removeRuntime('owned', old)).status, 'indeterminate')
    assert.equal(f.removed.length, 1)
    assert.equal(f.manager.gate.assertPermit(permit), true)
  } finally { await f.dispose() }
})

test('shutdown can clean already-ready clients even when startup occupies every slot', { timeout: 1500 }, async () => {
  const hold = Promise.withResolvers()
  const f = fixture(['first', 'one', 'two', 'three', 'four'], {
    prepare(id) { if (id !== 'first') return hold.promise },
  }, { shutdownTimeoutMs: 80 })
  try {
    await turn()
    assert.equal(await f.manager.gate.admit(agent, 'first', 1), true)
    await f.dispose()
    assert.deepEqual(f.removed, ['weir-mcp-first'])
    assert.equal(f.rows.size, 0)
  } finally { hold.resolve(); await turn() }
})

test('an unmanaged reservation prevents Classic from shadowing that client or disposing its row', async () => {
  const f = fixture(['reserved', 'free'])
  f.rows.set('external', { options: { id: 'external', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'reserved' } } })
  try {
    await f.manager.start()
    assert.deepEqual(f.created, ['free'])
    assert.deepEqual(await f.states(), { reserved: 'conflict', free: 'mounted' })
    assert.equal(await f.manager.gate.admit(agent, 'reserved', 1), false)
    assert.equal((await f.manager.recoverResidue({ identity: 'reserved' })).status, 'recovery-incomplete')
  } finally { await f.dispose() }
  assert.deepEqual([...f.rows.keys()], ['external'])
})

test('unconfirmed probe closure blocks repeated temporary clients until explicit recovery', async () => {
  let blocked = true
  const f = fixture(['temporary'], { dispose(id) {
    if (blocked && id !== 'temporary') throw new Error('fixture transport still open')
  } })
  try {
    await f.manager.start()
    const probe = () => f.manager.probe(f.servers.temporary)
    assert.equal((await probe()).status, 'cleanup-failed')
    for (let i = 0; i < 5; i++) assert.notEqual((await probe()).status, 'mounted')
    assert.equal(f.created.length, 2)
    assert.equal(await f.manager.gate.admit(agent, 'temporary', 1), true)
    blocked = false
    assert.equal((await f.manager.recoverResidue()).status, 'recovered')
    assert.equal((await probe()).status, 'mounted')
  } finally { blocked = false; await f.manager.recoverResidue(); await f.dispose() }
})

test('an old incarnation is not mounted evidence even at the same generation', async () => {
  const f = fixture(['again'])
  try {
    await f.manager.start()
    f.servers.again = { ...f.servers.again, incarnation: 'new-registration' }
    assert.equal((await f.states()).again, 'registered')
    assert.equal((await f.manager.recoverResidue()).recovered, 1)
    assert.deepEqual(f.created, ['again', 'again'])
    assert.equal((await f.states()).again, 'mounted')
    assert.equal(await f.manager.gate.admit(agent, 'again', 1), false)
  } finally { await f.dispose() }
})

test('a late successful disposal after both timeouts completes exact cleanup without disposing twice', { timeout: 1000 }, async () => {
  const hold = Promise.withResolvers()
  let calls = 0
  const f = fixture(['linger'], { dispose() { calls++; return hold.promise } }, { cleanupTimeoutMs: 20, shutdownTimeoutMs: 60 })
  await f.manager.start()
  await f.dispose()
  assert.equal(f.removed.length, 0)
  assert.equal(await f.manager.gate.admit(agent, 'linger', 1), false)
  hold.resolve()
  await turn()
  assert.equal(calls, 1)
  assert.equal(f.rows.size, 0)
  assert.equal(f.manager.publicNames.size, 0)
})
