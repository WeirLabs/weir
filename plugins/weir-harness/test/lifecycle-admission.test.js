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

function mount(t, agents = new Map(), retained = new Map(), manager = {}) {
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
  const inventory = async () => ({ complete: true, candidates: [{ identity: skill, status: 'parsed', name: 'alpha',
    load: async () => ({ name: 'alpha', content: 'selected' }) }] })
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
  const { create, catalog, gate } = mount(t)
  const child = create(agent('child', 'parent'))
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
