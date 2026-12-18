import test from 'node:test'
import assert from 'node:assert/strict'
import { createModeStore } from '../../src/modes/loader.js'
import { createModeRuntime } from '../../src/modes/preset-runtime.js'

const planning = ['timeline_read', 'timeline_pull', 'timeline_tree', 'timeline_tasks']
const tools = [...planning, 'timeline_reply', 'todo_write', 'write']

// Model native masks as intersecting contributions. Registration and disposal
// both emit tools/change synchronously; neither grants a new step.
function fixture(t) {
  const hooks = new Map(), masks = new Set(), guards = new Set(), hidden = new Set(['todo_write'])
  const definitions = tools.map(name => ({ name }))
  const visible = () => definitions.filter(({ name }) => !hidden.has(name) &&
    [...masks].every(({ allow, deny }) => (!allow || allow.includes(name)) && !deny?.includes(name)))
  const change = () => hooks.get('tools/change')()
  const agent = { id: 'main', session: { header: {} }, ctx: { tools: {
    getAll: scope => scope ? visible() : definitions,
    get: (name, scope) => scope === agent && visible().find(tool => tool.name === name),
    guard(fn) { guards.add(fn); return () => guards.delete(fn) },
    restrict(filter) { masks.add(filter); change(); return () => { masks.delete(filter); change() } },
  } } }
  let active = null, update
  const rows = createModeStore().catalog().definitions
  const ctx = { on: (event, fn) => hooks.set(event, fn), sessionProjections: { onChanged: fn => { update = fn } } }
  const runtime = createModeRuntime({ ctx, projection: { stateOf: () => ({ active, warnings: [] }) },
    storeFor: () => ({ catalog: () => ({ definitions: rows }) }), skills: {}, audit() {} })
  hooks.get('agent/created')({ agent })
  t.after(() => { runtime.dispose(); assert.equal(masks.size, 0); assert.equal(guards.size, 0) })
  const mode = (id, tools) => {
    if (tools) rows.push({ id, scope: 'profile', definition: { id, tools } })
    active = id ? { id, kind: 'file', scope: tools ? 'profile' : 'builtin' } : null
    update(agent.session, 'weirMode')
    assert.ok(masks.size <= 1)
  }
  const step = () => {
    const toolStep = { declarations: visible() }
    hooks.get('system-prompt/assemble')({}, { agent, toolStep }, () => ({}))
    return name => [...guards].some(guard => guard({ agent, name, toolStep }) !== undefined)
  }
  return { mode, step, change, hidden, runtime, agent, names: () => visible().map(def => def.name), update, hooks }
}

for (const id of ['ask', 'review', 'architect', 'editing']) {
  test(`${id} can observe and coordinate without implicitly posting replies`, t => {
    const h = fixture(t), editing = id === 'editing'
    h.mode(id, editing ? { preset: 'edit-only' } : undefined)
    const expected = editing ? [...planning, 'write'] : planning
    const denied = h.step()
    assert.deepEqual(h.names(), expected)
    for (const name of tools) assert.equal(denied(name), !expected.includes(name), name)
    assert.equal(h.runtime.todoDriverEnabledFor(h.agent), editing)
    assert.equal(h.runtime.delegationCeilingFor(h.agent), editing ? 'allow' : 'readonly-only')
    // Native Plan transitions cannot promote or remove a Custom Mode.
    h.update(h.agent.session, 'plan')
    assert.deepEqual(h.names(), expected)
    h.mode(null)
    assert.deepEqual(h.names(), [...planning, 'timeline_reply', 'write'])
    assert.equal(h.step()('timeline_reply'), false)
  })
}

test('explicit policy and a host revocation survive restoration for the old step only', t => {
  const h = fixture(t)
  h.mode('edit', { preset: 'edit-only' })
  const old = h.step()
  assert.equal(old('timeline_tasks'), false)
  h.mode('limit', { preset: 'edit-only', allow: ['timeline_reply', 'timeline_tasks', 'timeline_pull', 'todo_write'], deny: ['timeline_tasks'] })
  assert.deepEqual(h.names(), ['timeline_pull', 'timeline_reply'])
  assert.equal(old('timeline_tasks'), true)
  h.mode(null)
  assert.equal(old('timeline_tasks'), true)
  assert.equal(old('timeline_pull'), false)
  const next = h.step()
  assert.equal(next('timeline_tasks'), false)
  h.hidden.add('timeline_tasks'); h.change()
  h.hidden.delete('timeline_tasks'); h.change()
  assert.equal(next('timeline_tasks'), true)
  assert.equal(next('timeline_read'), false)
  assert.equal(h.step()('timeline_tasks'), false)
  assert.equal(next('timeline_tasks'), true)
})

test('a worker does not inherit mode bindings or acquire a shared task tool', t => {
  const h = fixture(t)
  const child = { session: { header: { delegationDepth: 1 } }, get ctx() { assert.fail('child tools touched') } }
  h.hooks.get('agent/created')({ agent: child })
  h.mode('review')
  h.hooks.get('system-prompt/assemble')({}, { agent: child, toolStep: {} }, () => ({}))
  h.change()
  assert.equal(h.runtime.policyFor(child), null)
})
