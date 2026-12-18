import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { apply } from '../../src/modes/index.js'

const tasks = ['timeline_read', 'timeline_tree', 'timeline_pull', 'timeline_tasks', 'timeline_reply', 'todo_write']

// RC4 retains the Agent and its local tools. Only the current composition
// receives creation and prompt assembly; selection and tool changes broadcast.
function host(t) {
  const mounts = [], agents = new Map()
  const broadcast = (...args) => mounts.forEach(m => m.events.emit(...args))
  const registry = { serviceFor: (agent, key) => agent.owner?.[key] }
  async function mount(presetId) {
    const events = new EventEmitter(), owner = { events, presetId }
    mounts.push(owner)
    await apply({
      agents, get: key => key === 'agentPresets' ? registry : undefined,
      reflect: { provide: (key, value) => { owner[key] = value } },
      commands: {
        register(command) { owner.command = command },
        find: agent => agent.owner?.command ?? agent.hostCommand,
      },
      systemPrompt: { section() {}, variable() {} },
      sessionProjections: { register: () => ({ stateOf: session => session.mode }), onChanged() {} },
      on: events.on.bind(events), effect: start => t.after(start()),
    }, { presetId })
    return owner
  }
  function create(id, owner, active = null) {
    const guards = new Set(), masks = new Set(), hidden = new Set()
    const defs = [...tasks, 'write'].map(name => ({ name, execute: () => `ran ${name}` }))
    const visible = () => defs.filter(({ name }) => !hidden.has(name) && [...masks].every(mask => !mask.deny?.includes(name)))
    const change = () => broadcast('tools/change')
    const tools = {
      getAll: scope => scope ? visible() : defs,
      get: name => visible().find(def => def.name === name),
      guard(fn) { guards.add(fn); return () => guards.delete(fn) },
      restrict(mask) { masks.add(mask); change(); return () => { masks.delete(mask); change() } },
    }
    const session = { id, header: { agentPreset: owner?.presetId }, mode: { active, warnings: [] } }
    const agent = { id, owner, session, ctx: { tools } }
    agents.set(id, agent)
    owner?.events.emit('agent/created', { agent })
    function select(next) {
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
          const denial = guard({ name, agent, toolStep })
          if (denial) return denial
        }
        return tools.get(name)?.execute()
      }
    }
    return { agent, select, step, guards, masks, hidden, change, names: () => visible().map(def => def.name) }
  }
  return { create, broadcast, mount }
}

for (const from of ['weir', 'weir-creative']) {
  test(`blank session switching from ${from} can call the newly advertised task tools`, async t => {
    const h = await host(t)
    const weir = await h.mount('weir'), creative = await h.mount('weir-creative')
    const a = h.create('main', from === 'weir' ? weir : creative)
    a.select(from === 'weir' ? creative : weir)
    assert.deepEqual(a.names(), [...tasks, 'write'])
    const execute = await a.step()
    for (const name of tasks) assert.equal(execute(name), `ran ${name}`)
    assert.equal(a.guards.size, 1)
  })
}

const review = { kind: 'file', scope: 'builtin', id: 'review' }

test('leaving Weir releases review; joining again enforces the projected mode until disposal', async t => {
  const h = await host(t)
  const weir = await h.mount('weir'), creative = await h.mount('weir-creative')
  const a = h.create('main', creative, review)
  a.select(weir)
  assert.equal(a.masks.size, 1)
  assert.equal(a.names().includes('write'), false)
  assert.match((await a.step())('write'), /does not allow/)
  a.select(undefined)
  assert.equal(a.guards.size, 0)
  assert.equal(a.masks.size, 0)
  assert.equal((await a.step())('write'), 'ran write')
  a.select(creative)
  const execute = await a.step()
  assert.equal(execute('timeline_read'), 'ran timeline_read')
  assert.match(execute('timeline_reply'), /does not allow/)
  creative.events.emit('agent/disposed', { agent: a.agent })
  assert.equal(a.guards.size, 0)
  assert.equal(a.masks.size, 0)
})

test('refresh preserves current grants and revocations; same-name revision replaces them only for its session', async t => {
  const h = await host(t)
  const original = await h.mount('weir'), replacement = await h.mount('weir')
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

test('capability refresh keeps the creation binding of an unscoped host mirror', async t => {
  const h = await host(t), mirror = await h.mount('weir')
  const a = h.create('main', mirror, review)
  const execute = await a.step()
  a.agent.hostCommand = mirror.command
  a.agent.owner = undefined
  h.broadcast('agent-preset/selected', 'main', 'weir')
  assert.match(execute('write'), /does not allow/)
  assert.equal(a.guards.size, 1)
  assert.equal(a.masks.size, 1)
})
