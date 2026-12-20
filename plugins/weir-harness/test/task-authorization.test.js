import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { apply } from '../src/todo-driver/index.js'

const tasks = ['timeline_read', 'timeline_tree', 'timeline_pull', 'timeline_tasks', 'timeline_reply', 'todo_write']

// RC4 retains the Agent and its local tools. Only the current composition
// receives creation and prompt assembly; selection and tool changes broadcast.
function host(t) {
  const mounts = [], agents = new Map()
  const broadcast = (...args) => mounts.forEach(m => m.events.emit(...args))
  const registry = { composedPreset: ctx => ctx.presetId, serviceFor: (agent, key) => agent.owner?.[key] }
  function mount(presetId, enabled = true) {
    const events = new EventEmitter(), owner = { events, presetId }
    mounts.push(owner)
    owner.dispose = apply({
      agents, get: key => key === 'agentPresets' ? registry : undefined,
      reflect: { provide: (key, value) => { owner[key] = value } },
      tools: { register() {}, get: (name, agent) => agent.ctx.tools.get(name, agent) },
      sessionProjections: {},
      on(event, fn) { events.on(event, fn); return () => events.off(event, fn) },
    }, { enabled })
    t.after(owner.dispose)
    return owner
  }
  function create(id, owner) {
    const guards = new Set(), hidden = new Set()
    const defs = [...tasks, 'write'].map(name => ({ name, execute: () => `ran ${name}` }))
    const visible = () => defs.filter(({ name }) => !hidden.has(name))
    const change = () => broadcast('tools/change')
    const tools = {
      get: name => visible().find(def => def.name === name),
      guard(fn) { guards.add(fn); return () => guards.delete(fn) },
    }
    const session = { id, header: { agentPreset: owner?.presetId } }
    const agent = { id, owner, session, ctx: { tools, presetId: owner?.presetId } }
    agents.set(id, agent)
    owner?.events.emit('agent/created', { agent })
    function select(next) {
      agent.ctx.presetId = next?.presetId ?? 'standard'
      agent.owner = next
      change()
      broadcast('agent-preset/selected', id, next?.presetId ?? 'standard')
    }
    async function step() {
      const toolStep = { declarations: visible() }
      const hooks = agent.owner?.events.listeners('system-prompt/assemble') ?? []
      const next = () => hooks.length ? hooks.shift()({}, { agent, toolStep }, next) : { sections: [] }
      await next()
      return name => {
        for (const guard of guards) {
          const denial = guard({ name, agent, toolStep, definition: tools.get(name) })
          if (denial) return denial
        }
        return tools.get(name)?.execute()
      }
    }
    return { agent, select, step, guards, defs, hidden, change, names: () => visible().map(def => def.name) }
  }
  return { create, broadcast, mount }
}

for (const from of ['weir', 'weir-creative']) {
  test(`blank session switching from ${from} can call the newly advertised task tools`, async t => {
    const h = host(t)
    const weir = h.mount('weir'), creative = h.mount('weir-creative')
    const a = h.create('main', from === 'weir' ? weir : creative)
    a.select(from === 'weir' ? creative : weir)
    assert.deepEqual(a.names(), [...tasks, 'write'])
    const execute = await a.step()
    for (const name of tasks) assert.equal(execute(name), `ran ${name}`)
    assert.equal(a.guards.size, 1)
  })
}

test('refresh preserves current grants and revocations; same-name revision replaces them only for its session', async t => {
  const h = host(t)
  const original = h.mount('weir'), replacement = h.mount('weir')
  const a = h.create('main', original), b = h.create('other', original)
  const old = await a.step(), other = await b.step()
  a.hidden.add('timeline_pull'); a.change()
  a.hidden.clear(); a.change()
  for (const name of ['weir', 'weir-creative']) h.broadcast('agent-preset/selected', 'main', name)
  assert.equal(old('timeline_read'), 'ran timeline_read')
  assert.match(old('timeline_pull'), /expired/)
  a.select(replacement)
  assert.match(old('timeline_read'), /expired/)
  assert.equal((await a.step())('timeline_pull'), 'ran timeline_pull')
  assert.match(old('timeline_pull'), /expired/)
  assert.equal(other('timeline_pull'), 'ran timeline_pull')
  h.broadcast('agent-preset/selected', 'missing', 'weir')
  const child = h.create('child', undefined)
  child.agent.session.header.delegationDepth = 1
  child.select(replacement)
  assert.equal(child.guards.size, 0)
})

for (const name of tasks) {
  test(`${name} loses its grant across hide/restore, even with continuation disabled`, async t => {
    const h = host(t), owner = h.mount('weir', false)
    const a = h.create('main', owner)
    const old = await a.step()
    assert.equal(old(name), `ran ${name}`)
    a.hidden.add(name); a.change()
    a.hidden.clear(); a.change()
    assert.match(old(name), /expired/)
    const other = tasks.find(tool => tool !== name)
    assert.equal(old(other), `ran ${other}`)
    assert.equal((await a.step())(name), `ran ${name}`)
    assert.match(old(name), /expired/)
  })
}

test('same-name replacement revokes a grant even when the original returns', async t => {
  const h = host(t), a = h.create('main', h.mount('weir'))
  const old = await a.step(), original = a.defs[0]
  a.defs[0] = { ...original }; a.change()
  a.defs[0] = original; a.change()
  assert.match(old(original.name), /expired/)
})

test('selection, departure and disposal leave no inherited task guard', async t => {
  const h = host(t), owner = h.mount('weir'), a = h.create('main')
  assert.equal(a.guards.size, 0)
  a.select(owner)
  const old = await a.step()
  assert.equal(old('todo_write'), 'ran todo_write')
  a.select(undefined)
  assert.equal(a.guards.size, 0)
  a.select(owner)
  assert.match(old('todo_write'), /expired/)
  owner.events.emit('agent/disposed', { agent: a.agent })
  assert.equal(a.guards.size, 0)
})

test('unmount releases the guard and the selection listener', async t => {
  const h = host(t), owner = h.mount('weir'), a = h.create('main', owner)
  assert.equal(a.guards.size, 1)
  owner.dispose()
  a.select(owner)
  assert.equal(a.guards.size, 0)
  assert.equal(owner.events.listenerCount('agent-preset/selected'), 0)
})

test('dispatch requires the declared definition and never adds a late tool', async t => {
  const h = host(t), a = h.create('main', h.mount('weir'))
  a.hidden.add('todo_write')
  const execute = await a.step()
  a.hidden.clear(); a.change()
  assert.match(execute('todo_write'), /expired/)
  a.defs[0] = { ...a.defs[0] }
  assert.match(execute(a.defs[0].name), /expired/)
  assert.equal(execute('write'), 'ran write')
  assert.equal((await a.step())('todo_write'), 'ran todo_write')
})
