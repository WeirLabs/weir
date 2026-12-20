import assert from 'node:assert/strict'
import test from 'node:test'
import { includeConditionalTools } from '../../src/shared/conditional-tools.js'

function mount(allowed) {
  let registry
  let removals = 0
  const tools = {
    include(source) {
      registry = source
      return () => { removals++ }
    },
  }
  const ctx = { tools }
  const calls = []
  const definitions = ['read', 'write'].map(name => ({
    name,
    execute(args, exec) {
      calls.push({ name, args, exec })
      return 'done'
    },
  }))
  const { dispose } = includeConditionalTools(ctx, definitions, allowed)
  return { registry, calls, dispose, removals: () => removals }
}

test('inclusion requires a session and literal true for that agent and tool', () => {
  const { registry } = mount((agent, name) => agent[name])
  const reader = { session: {}, read: true, write: 'yes' }
  const writer = { session: {}, read: false, write: true }
  for (const [agent, visible, hidden] of [[reader, 'read', 'write'], [writer, 'write', 'read']]) {
    assert.equal(registry.get(visible, agent).name, visible)
    assert.equal(registry.get(hidden, agent), undefined)
    assert.deepEqual(registry.getAll(agent).map(tool => tool.name), [visible])
  }
  const detached = { read: true }
  assert.equal(registry.get('read', detached), undefined)
  assert.deepEqual(registry.getAll(detached), [])
})

test('a throwing predicate hides just that tool, not its siblings', () => {
  const { registry } = mount((_agent, name) => {
    if (name === 'read') throw new Error('policy unavailable')
    return true
  })
  const agent = { session: {} }
  assert.equal(registry.get('read', agent), undefined)
  assert.deepEqual(registry.getAll(agent).map(tool => tool.name), ['write'])
})

test('cached tools recheck permission and session before forwarding a call', async () => {
  const agent = { session: {}, permitted: true }
  const { registry, calls } = mount(a => a.permitted)
  const tool = registry.get('write', agent)
  const args = { text: 'hello' }
  const exec = { agent }
  assert.equal(await tool.execute(args, exec), 'done')
  agent.permitted = false
  await assert.rejects(tool.execute(args, exec), /not available/)
  agent.permitted = true
  await assert.rejects(tool.execute(args, { agent: { ...agent, session: undefined } }), /not available/)
  assert.deepEqual(calls, [{ name: 'write', args, exec }])
})

test('dispose removes the inclusion once and closes retained callbacks and tools', async () => {
  const { registry, dispose, removals, calls } = mount(() => true)
  const agent = { session: {} }
  const tool = registry.get('read', agent)
  dispose()
  dispose()
  assert.equal(removals(), 1)
  assert.equal(registry.get('read', agent), undefined)
  assert.deepEqual(registry.getAll(agent), [])
  await assert.rejects(tool.execute({}, { agent }), /not available/)
  assert.deepEqual(calls, [])
})
