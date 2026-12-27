import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLifecycleSnapshots } from '../src/capabilities/lifecycle-snapshot.js'
import { createSkillIdentity } from '../src/capabilities/skill-identity.js'
import * as selectionPlugin from '../src/capabilities/skill-selection-plugin.js'
import { createMcpGate } from '../src/capabilities/mcp-gate.js'

const home = () => mkdtempSync(join(tmpdir(), 'launch-'))
const skill = createSkillIdentity({ scope: 'user', root: '/user', name: 'alpha', provenance: { origin: 'first' } })
const selection = { revision: 0, skills: [skill], mcpServers: ['docs'] }

test('published Skill identities cannot be retargeted between acceptance and inheritance', async () => {
  const lifecycle = createLifecycleSnapshots({ root: home(), platform: 'darwin' })
  const parent = lifecycle.publish('parent', selection)
  Reflect.set(parent.skills[0], 'root', '/other')
  Reflect.set(parent.skills[0].provenance, 'origin', 'second')
  const candidate = await lifecycle.prepareInherited('child', parent, {}, () => true)
  assert.deepEqual(candidate.skills, [skill])
})

const agent = (id, parentSession) => ({ id, ctx: {}, session: { id, header: {
  delegationDepth: parentSession ? 1 : 0, parentSession, agentPreset: 'weir',
} } })

function mount(t, agents = new Map(), retained = new Map(), manager = {}, beforeScan) {
  const profileContext = { home: home(), name: 'test' }
  const lifecycle = createLifecycleSnapshots({ profileContext, platform: 'darwin' })
  const services = { profileContext, agents, weirMcpManager: manager,
    agentPresets: { serviceFor: (owner, key) => key === 'weirMcpManager' ? retained.get(owner) : undefined } }
  const events = new Map()
  const invalidations = []
  let catalog
  const ctx = {
    get: name => services[name],
    on(name, fn) { events.set(name, [...events.get(name) ?? [], fn]) },
    effect(fn) { const release = fn(); if (typeof release === 'function') t.after(release) },
    skills: { registerProvider(create) { catalog = create({ invalidate() { invalidations.push('skills') } }) } },
  }
  const inventory = async () => {
    await beforeScan?.()
    return { complete: true, candidates: [{ identity: skill, status: 'parsed', name: 'alpha',
      load: async () => ({ name: 'alpha', content: 'selected' }) }] }
  }
  selectionPlugin.createSkillSelectionPlugin({ inventory, lifecycle, office: async () => ({ complete: true, candidates: [] }) })(ctx, { readPresetId: 'weir' })
  const register = owner => { agents.set(owner.id, owner); retained.set(owner, manager); return owner }
  function create(owner) {
    register(owner)
    for (const handler of events.get('agent/created')) assert.equal(handler({ agent: owner }), undefined)
    return owner
  }
  const parent = create(agent('parent'))
  const snapshot = lifecycle.publish(parent.id, selection)
  const gate = createMcpGate({ lifecycle })
  return { ctx, lifecycle, snapshot, parent, create, register, agents, retained, catalog, invalidations, gate }
}

test('only the admitted child can use its cached catalog, Skill body and managed MCP', async t => {
  const { ctx, parent, create, catalog, gate, register } = mount(t)
  const owner = selectionPlugin.delegationSelectionFor(ctx, parent)
  const attempt = await owner.prepareInherited('child', {}, () => ctx.get('agents').get(parent.id) === parent)
  const child = agent('child', 'parent')
  await attempt.activate(attempt.candidate, proof => proof === attempt.candidate, async () => {
    register(child)
    for (const name of ['alpha', 'omitted']) {
      assert.equal(await catalog.get({ name }, { scope: child }), undefined)
    }
    assert.equal(gate.enabledFor(child, 'docs'), false)
    create(child)
  })
  const next = agent('child', 'parent')
  const row = (await catalog.list({ scope: child })).candidates.find(c => c.selected)
  assert.equal((await catalog.get(row, { scope: child })).content, 'selected')
  assert.equal(gate.enabledFor(child, 'docs'), true)
  for (const scope of [next, { session: { id: 'child' } }]) {
    assert.equal(gate.enabledFor(scope, 'docs'), false)
    assert.equal(await catalog.get(row, { scope }), undefined)
    assert.equal((await catalog.list({ scope })).candidates.some(c => c.selected), false)
  }
})

test('reading the inherited record before activation cannot admit a child to MCP', async t => {
  const { gate, lifecycle, snapshot } = mount(t)
  await lifecycle.prepareInherited('child', snapshot, {}, () => true)
  await lifecycle.prepare('child')
  assert.equal(gate.enabledFor(agent('child', 'parent'), 'docs'), false)
})

test('delegation resolves the retained selection row, not the newest same-preset mount', t => {
  const first = mount(t)
  const second = mount(t)
  const { ctx, parent, lifecycle, snapshot, retained, agents } = first
  const resolve = () => selectionPlugin.delegationSelectionFor(ctx, parent)
  const owner = resolve()
  assert.equal(owner.lifecycle, lifecycle)
  assert.equal(owner.provider, selectionPlugin.skillSelectionFor(ctx).provider)
  assert.equal(owner.snapshot, snapshot)
  retained.set(parent, second.ctx.get('weirMcpManager'))
  assert.throws(resolve)
  retained.delete(parent)
  assert.throws(resolve)
  retained.set(parent, ctx.get('weirMcpManager'))
  agents.set(parent.id, agent(parent.id))
  assert.throws(resolve)
  agents.set(parent.id, parent)
  mount(t, new Map(), new Map(), ctx.get('weirMcpManager'))
  assert.throws(resolve)
})

test('an unpreset composition requires a unique exact live owner, never a missing retained manager', t => {
  const { ctx, parent, retained, lifecycle } = mount(t)
  delete parent.session.header.agentPreset
  retained.clear()
  const resolve = () => selectionPlugin.delegationSelectionFor(ctx, parent)
  assert.equal(resolve().lifecycle, lifecycle)
  const presets = ctx.get('agentPresets')
  presets.presetForSession = () => 'weir-creative'
  assert.throws(resolve)
  presets.presetForSession = () => undefined
  const other = mount(t)
  other.create(parent)
  assert.throws(resolve)
  other.lifecycle.forget(parent)
  assert.equal(resolve().lifecycle, lifecycle)
  lifecycle.close()
  assert.throws(resolve)
})

const prepare = ({ ctx, parent }, id = 'worker', limits = {}, check = () => true) =>
  selectionPlugin.delegationSelectionFor(ctx, parent).prepareInherited(id, limits, check)

test('only the original attempt and confirmed candidate can enter a single synchronous child window', async t => {
  const row = mount(t)
  const { lifecycle, gate, catalog, register } = row
  const attempt = await prepare(row)
  const other = await prepare(row, 'sibling')
  const { candidate } = attempt
  const confirmed = proof => proof === candidate
  const child = agent('worker', 'parent')
  const consume = () => lifecycle.admitInherited(child)
  const unexpected = () => assert.fail('must not start')
  assert.throws(consume)
  for (const copy of [{ ...candidate }, structuredClone(candidate), other.candidate]) {
    await assert.rejects(attempt.activate(copy, () => true, unexpected), /inheritance/)
  }
  await assert.rejects(other.activate(other.candidate, confirmed, unexpected), /receipt/)
  assert.equal(lifecycle.peek(child.id), null)
  const result = await attempt.activate(candidate, confirmed, async () => {
    register(child)
    assert.equal(gate.enabledFor(child, 'docs'), false)
    assert.equal((await catalog.list({ scope: child })).candidates.some(c => c.selected), false)
    assert.equal(consume(), undefined)
    assert.throws(consume)
    assert.equal(gate.enabledFor(child, 'docs'), true)
    assert.equal(lifecycle.snapshotFor('worker', child).revision, 1)
    return 'started'
  })
  assert.equal(result, 'started')
  assert.throws(consume)
  await assert.rejects(attempt.activate(candidate, confirmed, unexpected), /inheritance/)
  assert.equal((await catalog.list({ scope: child })).candidates.find(c => c.selected).name, 'alpha')
})

test('loss of authority before handoff prevents even calling the host', async t => {
  for (const invalidate of [
    row => row.agents.set('parent', agent('parent')),
    row => { row.parent.session = agent('parent').session },
    row => row.lifecycle.publish('parent', selection),
    row => row.retained.set(row.parent, {}),
    row => row.lifecycle.close(),
    row => row.stop.abort(),
    row => { row.current = false },
    row => row.register(agent('worker', 'parent')),
  ]) {
    const row = { ...mount(t), current: true, stop: new AbortController() }
    const attempt = await prepare(row, 'worker', { signal: row.stop.signal }, () => row.current)
    invalidate(row)
    let starts = 0
    await assert.rejects(attempt.activate(attempt.candidate, () => true, () => { starts++ }))
    assert.equal(starts, 0)
  }
})

test('creation rechecks both registered objects, the retained mount, relationship and live receipt', async t => {
  const foreign = mount(t)
  for (const invalidate of [
    (row, child) => row.register(agent(child.id, 'parent')),
    (row, child) => row.retained.set(child, foreign.ctx.get('weirMcpManager')),
    (row, child) => row.retained.delete(child),
    (row, child) => { child.session.header.parentSession = 'other' },
    (row, child) => { child.session.header.delegationDepth = 2 },
    row => { row.current = false },
    row => { row.confirmed = false },
    row => row.register(agent('parent')),
    row => row.lifecycle.publish('parent', selection),
    row => row.retained.delete(row.parent),
  ]) {
    const row = { ...mount(t), current: true, confirmed: true }
    const attempt = await prepare(row, 'worker', {}, () => row.current)
    const worker = agent('worker', 'parent')
    await assert.rejects(attempt.activate(attempt.candidate, () => row.confirmed, async () => {
      row.register(worker)
      await Promise.resolve()
      assert.throws(() => foreign.lifecycle.admitInherited(worker))
      invalidate(row, worker)
      row.lifecycle.admitInherited(worker)
    }), /inheritance|receipt|manager/)
    assert.equal(row.lifecycle.peek('worker'), null)
  }
})

test('a later durable narrowing supersedes the unspent earlier attempt for the same ID', async t => {
  const row = mount(t)
  const earlier = await prepare(row)
  const later = await prepare(row, 'worker', { previousChildId: 'worker', allowSkills: [], allowMcpServers: [] })
  assert.equal(later.candidate.previous.digest, earlier.candidate.digest)
  let starts = 0
  await assert.rejects(earlier.activate(earlier.candidate, () => true, () => { starts++ }))
  assert.equal(starts, 0)
  assert.equal(row.lifecycle.peek('worker'), null)
})

test('a closed activation cannot admit from a delayed async descendant or report a skipped listener as success', async t => {
  const row = mount(t)
  const attempt = await prepare(row)
  const late = Promise.withResolvers()
  let delayed
  await assert.rejects(attempt.activate(attempt.candidate, () => true, () => {
    const child = row.register(agent('worker', 'parent'))
    delayed = late.promise.then(() => row.lifecycle.admitInherited(child))
    return 'no creation'
  }), /inheritance/)
  late.resolve()
  await assert.rejects(delayed, /inheritance/)
  assert.equal(row.lifecycle.peek('worker'), null)
})

test('explicit resume of the same child narrows synchronously and refreshes both catalogs, unlike ordinary messages', async t => {
  const sync = []
  const row = mount(t, new Map(), new Map(), { syncSession(id) { sync.push(id) } })
  const { lifecycle, gate, catalog, invalidations } = row
  const child = agent('worker', 'parent')
  const first = await prepare(row)
  await first.activate(first.candidate, proof => proof === first.candidate, () => lifecycle.admitInherited(row.register(child)))
  const options = { scope: child }
  const grant = (await catalog.list(options)).candidates.find(c => c.selected)
  lifecycle.publish('parent', { revision: 1, skills: [], mcpServers: [] })
  assert.equal((await catalog.get(grant, options)).content, 'selected')
  assert.equal(gate.enabledFor(child, 'docs'), true)
  const next = await prepare(row, child.id, { previousChildId: child.id })
  assert.equal(next.candidate.previous.digest, first.candidate.digest)
  assert.equal(lifecycle.peek(child.id).revision, 1)
  sync.length = invalidations.length = 0
  await next.activate(next.candidate, proof => proof === next.candidate, () => {
    // No agent/created event for this delivery. Revocation must precede it.
    assert.equal(gate.enabledFor(child, 'docs'), false)
    assert.equal(lifecycle.snapshotFor(child.id, child).revision, 2)
    assert.deepEqual(sync, ['worker'])
    assert.deepEqual(invalidations, ['skills'])
  })
  assert.equal(await catalog.get(grant, options), undefined)
  assert.equal((await catalog.list(options)).candidates.some(c => c.selected), false)
})

test('downstream failure revokes only the failed admission, including cached grants', async t => {
  const row = mount(t)
  const child = agent('worker', 'parent')
  const attempt = await prepare(row)
  let grant
  await assert.rejects(attempt.activate(attempt.candidate, () => true, async () => {
    row.lifecycle.admitInherited(row.register(child))
    grant = (await row.catalog.list({ scope: child })).candidates.find(c => c.selected)
    assert.ok(grant)
    throw new Error('host rejected')
  }), /host rejected/)
  assert.equal(row.gate.enabledFor(child, 'docs'), false)
  assert.equal(await row.catalog.get(grant, { scope: child }), undefined)
  assert.equal(row.lifecycle.peek('parent'), row.snapshot)
})

test('neither displaced nor replacement objects can borrow the old launch after the host changes ownership', async t => {
  for (const replace of [
    (row, child) => row.register(agent(child.id, 'parent')),
    (row, child) => { child.session = agent(child.id, 'parent').session },
    (row, child) => row.retained.set(child, {}),
    (row, child) => row.lifecycle.publish(child.id, selection),
  ]) {
    const row = mount(t)
    const child = agent('worker', 'parent')
    const attempt = await prepare(row)
    await attempt.activate(attempt.candidate, () => true, () => row.lifecycle.admitInherited(row.register(child)))
    const grant = (await row.catalog.list({ scope: child })).candidates.find(c => c.selected)
    assert.ok(grant)
    assert.equal(row.gate.enabledFor(child, 'docs'), true)
    replace(row, child)
    for (const scope of [child, row.agents.get(child.id)]) {
      assert.equal(row.gate.enabledFor(scope, 'docs'), false)
      assert.equal(await row.catalog.get(grant, { scope }), undefined)
      assert.equal((await row.catalog.list({ scope })).candidates.some(c => c.selected), false)
    }
  }
})

test('reentrant invalidation during synchronous resume cannot deliver to a replacement child', async t => {
  const manager = {}
  const row = mount(t, new Map(), new Map(), manager)
  const child = agent('worker', 'parent')
  const first = await prepare(row)
  await first.activate(first.candidate, () => true, () => row.lifecycle.admitInherited(row.register(child)))
  const next = await prepare(row, 'worker', { previousChildId: 'worker' })
  manager.syncSession = () => { row.register(agent('worker', 'parent')) }
  let deliveries = 0
  await assert.rejects(next.activate(next.candidate, () => true, () => { deliveries++ }))
  assert.equal(deliveries, 0)
  assert.equal(row.lifecycle.peek(child.id), null)
})

test('a child displaced during Skill discovery cannot receive the pending catalog', async t => {
  const pending = Promise.withResolvers()
  const release = Promise.withResolvers()
  const row = mount(t, new Map(), new Map(), {}, async () => { pending.resolve(); await release.promise })
  const child = agent('worker', 'parent')
  const attempt = await prepare(row)
  await attempt.activate(attempt.candidate, () => true, () => row.lifecycle.admitInherited(row.register(child)))
  const catalog = row.catalog.list({ scope: child })
  await pending.promise
  row.register(agent(child.id, 'parent'))
  release.resolve()
  assert.equal((await catalog).candidates.some(c => c.selected), false)
})

test('a rejected async receipt check never starts a child or leaks a rejection to the host', async t => {
  const row = mount(t)
  const attempt = await prepare(row)
  await assert.rejects(attempt.activate(attempt.candidate, async () => { throw new Error('not synchronous') },
    () => assert.fail('unexpected launch')), /receipt/)
  await new Promise(resolve => setImmediate(resolve))
})

test('a completed synchronous host call cannot transfer an unused window to a queued microtask', async t => {
  const row = mount(t)
  const attempt = await prepare(row)
  let delayed
  await assert.rejects(attempt.activate(attempt.candidate, () => true, () => {
    const child = row.register(agent('worker', 'parent'))
    delayed = Promise.resolve().then(() => row.lifecycle.admitInherited(child))
  }), /inheritance/)
  await assert.rejects(delayed, /inheritance/)
  assert.equal(row.lifecycle.peek('worker'), null)
})

test('a changed profile or expired preparation cannot be reused to start an activation', async t => {
  const row = mount(t)
  const until = performance.now() + 5000
  const expired = await prepare(row, 'expired', { until })
  const moved = await prepare(row, 'moved')
  let starts = 0
  const launch = attempt => attempt.activate(attempt.candidate, () => true, () => { starts++ })
  row.ctx.get('profileContext').name = 'different'
  await assert.rejects(launch(moved))
  row.ctx.get('profileContext').name = 'test'
  t.mock.method(performance, 'now', () => until)
  await assert.rejects(launch(expired))
  assert.equal(starts, 0)
})

test('an uncertain former owner is not a cold source for resume or escalation', async t => {
  const row = mount(t)
  const child = agent('worker', 'parent')
  const first = await prepare(row)
  await first.activate(first.candidate, () => true, () => row.lifecycle.admitInherited(row.register(child)))
  row.agents.delete(child.id)
  await assert.rejects(prepare(row, 'plus', { previousChildId: child.id }))
  await assert.rejects(prepare(row, child.id, { previousChildId: child.id }))
  row.lifecycle.forget(child)
  const next = await prepare(row, child.id, { previousChildId: child.id })
  assert.equal(next.candidate.previous.digest, first.candidate.digest)
  const restored = agent('worker', 'parent')
  await next.activate(next.candidate, proof => proof === next.candidate, () => row.lifecycle.admitInherited(row.register(restored)))
  assert.equal(row.gate.enabledFor(child, 'docs'), false)
  assert.equal(row.gate.enabledFor(restored, 'docs'), true)
})
