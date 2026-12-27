import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/delegate/index.js'
import { createHandlerRecorder, createSpawnSurface } from './helpers/spawn-harness.js'
import { createChildReplayIO } from '../src/delegate/child-replay-io.js'
import { parentSelection, childHistory } from './helpers/child-admission.js'

function mount(t) {
  const home = mkdtempSync(join(tmpdir(), 'profile-'))
  const cwd = mkdtempSync(join(tmpdir(), 'repo-'))
  execFileSync('git', ['init', '-q', cwd])
  const profileContext = { home, name: 'test' }
  const { handlers, on } = createHandlerRecorder()
  const surface = createSpawnSurface({ handlers })
  const agent = { id: 'parent-session', session: { id: 'parent-session', header: { cwd } } }
  surface.agentsById.set(agent.id, agent)
  const tools = new Map(), facts = []
  const selection = parentSelection(profileContext)
  selection.register(agent)
  on('agent/created', ({ agent }) => {
    agent.session.id = agent.id
    Object.assign(agent.session.header, { id: agent.id, origin: 'subagent' })
    selection.lifecycle.agentCreated({ agent })
  })
  t.after(selection.close)
  const services = { profileContext, agents: surface.agents, agentPresets: selection.agentPresets,
    weirWorktreeLanes: { modeOf: () => false, writerBindingOf: async () => 'unbound' } }
  const ctx = {
    on, get: key => services[key],
    emit: (type, ...args) => { if (type === 'weir/delegate/spawn') facts.push(args) },
    llm: { listProviders: () => [] }, subagents: surface.subagents,
    logger: { warn() {} },
    tools: { register: tool => tools.set(tool.name, tool) }, systemPrompt: { section() {}, variable() {} },
  }
  const dispose = apply(ctx)
  t.after(dispose)
  const controller = new AbortController()
  const execute = args => tools.get('delegate').execute({ category: 'quick', prompt: 'TASK: inspect', ...args }, { agent, signal: controller.signal })
  return { ...surface, tools, agent, profileContext, cwd, execute, facts, controller, services, selection, dir: join(home, 'weir', 'profiles', 'test') }
}

test('delegate refuses an unwritable receipt before activation and publishes no spawn', async t => {
  const h = mount(t)
  mkdirSync(h.dir, { recursive: true })
  writeFileSync(join(h.dir, 'delegate-children'), 'occupied')
  const result = await h.execute().catch(error => error)
  assert.equal(h.spawned.length, 0)
  assert.equal(h.facts.length, 0)
  assert.match(result.message, /receipt/i)
})

test('a changed parent selection during asynchronous launch invalidates the reserved attempt', async t => {
  const h = mount(t)
  const rendering = Promise.withResolvers(), resume = Promise.withResolvers()
  h.services.weirTasteBroker = { renderChildSlice() { rendering.resolve(); return resume.promise } }
  const started = h.execute({ mode: 'continuable' })
  await rendering.promise
  h.selection.lifecycle.publish(h.agent.id, { revision: 1, skills: [], mcpServers: [] })
  resume.resolve('')
  await assert.rejects(started, /authority|selection/)
  assert.equal(h.continued.length, 0)
  assert.equal(h.facts.length, 0)
})
test('actual supervised role is private before activation and checked again before resume delivery', async t => {
  const h = mount(t)
  const reader = createChildReplayIO(h.profileContext)
  t.after(() => reader.close())
  const start = h.subagents.startActivation
  let receipt, deliveries = 0
  h.subagents.listDescendants = async () => []
  h.subagents.startActivation = async spec => {
    receipt = (await reader.read(spec.childId, h.cwd)).value
    return start(spec)
  }
  h.subagents.sendMessage = () => { deliveries++ }
  await h.execute({ group: 'crew', name: 'worker' })
  assert.equal(receipt.lane, 'supervised')
  assert.equal(receipt.parentId, h.agent.id)
  assert.equal(receipt.target.name, 'quick')
  assert.equal(h.facts.length, 1)
  const session = h.agentsById.get(receipt.childId).session
  h.handlers['session/event'](session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  writeFileSync(join(h.dir, 'delegate-children', `${receipt.childId}.json`), JSON.stringify({ ...receipt, parentId: 'other' }))
  const resume = h.tools.get('resume_agent')
  await assert.rejects(resume.execute({ agent: receipt.childId, context: 'continue' }, { agent: h.agent, signal: h.controller.signal }), /Re-delegate/)
  assert.equal(deliveries, 0)
})

for (const cut of ['cancel', 'terminate', 'selection', 'parent', 'success']) {
  test(`only one supervised resume can cross the binding check: ${cut}`, async t => {
    const h = mount(t)
    h.subagents.listDescendants = async () => h.continued.map(s => childHistory(h.agent, s.childId, s.label).row)
    const { members: [{ id }] } = await h.execute({ group: 'crew', name: 'worker' })
    h.handlers['session/event'](h.agentsById.get(id).session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    const waiting = Promise.withResolvers(), gate = Promise.withResolvers()
    h.services.weirWorktreeLanes.writerBindingOf = () => { waiting.resolve(); return gate.promise }
    const deliveries = []
    h.subagents.sendMessage = (parent, child, content, { signal }) => {
      signal.throwIfAborted()
      deliveries.push([parent, child])
    }
    const run = (name, args) => h.tools.get(name).execute(args, { agent: h.agent, signal: h.controller.signal })
    const resume = () => run('resume_agent', { agent: id, context: 'continue' })
    const first = resume()
    await waiting.promise
    await assert.rejects(resume(), /pending/)
    if (cut === 'cancel') h.controller.abort()
    if (cut === 'terminate') await run('terminate_agent', { agent: id, reason: 'stop' })
    if (cut === 'selection') h.selection.lifecycle.publish(h.agent.id, { revision: 1, skills: [], mcpServers: [] })
    if (cut === 'parent') h.agentsById.set(h.agent.id, { ...h.agent })
    gate.resolve('unbound')
    if (cut === 'success') {
      assert.equal((await first).status, 'running')
      assert.deepEqual(deliveries, [[h.agent, id]])
    } else {
      await assert.rejects(first)
      assert.equal(deliveries.length, 0)
      if (cut !== 'parent') {
        const status = await h.tools.get('supervised_status').execute({}, { agent: h.agent })
        assert.equal(status.children[0].status, cut === 'terminate' ? 'terminated' : 'blocked')
      }
    }
  })
}

test('delegate cancellation after private write but before acknowledgement never publishes or activates', { timeout: 8000 }, async t => {
  const h = mount(t)
  const dir = join(h.dir, 'delegate-children')
  const children = []
  const observe = ({ process }) => children.push(process)
  const helper = () => children.find(child => child.spawnargs?.some(arg => arg.endsWith('child-replay-io-entry.js')))
  channel('child_process').subscribe(observe)
  t.after(() => channel('child_process').unsubscribe(observe))
  // Keep the real helper running, but suspend receipt of its final reply.
  h.services.weirWorktreeLanes.modeOf = () => {
    if (existsSync(dir)) helper()?.stdout.pause()
    return false
  }
  const started = h.execute().catch(error => error)
  await t.waitFor(() => {
    const files = readdirSync(dir)
    assert.equal(files.length, 1)
    assert.equal(JSON.parse(readFileSync(join(dir, files[0]), 'utf8')).parentId, h.agent.id)
  }, { timeout: 4000 })
  assert.ok(helper().stdout.isPaused())
  assert.notEqual(helper().pid, process.pid)
  h.controller.abort()
  assert.equal((await started).name, 'AbortError')
  assert.equal(h.spawned.length, 0)
  assert.equal(h.facts.length, 0)
  const reader = createChildReplayIO(h.profileContext)
  t.after(() => reader.close())
  const id = readdirSync(dir)[0].slice(0, -5)
  const pending = await reader.read(id, h.cwd)
  assert.equal(pending.value.childId, id)
  assert.equal(pending.value.lane, 'one-shot')
})
