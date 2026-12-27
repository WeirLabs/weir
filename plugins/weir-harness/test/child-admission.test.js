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
    weirTaskExecution: {},
    weirWorktreeLanes: { modeOf: () => false, writerBindingOf: async () => 'unbound' } }
  const ctx = {
    on, get: key => services[key],
    reflect: { provide(key, value) { services[key] = value } },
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

test('a changed inherited record during receipt confirmation cannot be handed to the host', async t => {
  const h = mount(t)
  const base = join(h.dir, 'capabilities', 'sessions')
  let changed = false
  h.services.weirWorktreeLanes.modeOf = () => {
    if (!changed && existsSync(join(h.dir, 'delegate-children'))) {
      const id = readdirSync(base).find(id => existsSync(join(base, id, 'inherited.json')))
      if (id) {
        writeFileSync(join(base, id, 'inherited.json'), '{')
        changed = true
      }
    }
    return false
  }
  await assert.rejects(h.execute({}), /inheritance/)
  assert.equal(changed, true)
  assert.equal(h.spawned.length, 0)
  assert.deepEqual(h.facts, [])
})
test('a later creation listener failure revokes admission without a successful spawn fact', async t => {
  const h = mount(t)
  const created = h.handlers['agent/created']
  h.handlers['agent/created'] = payload => {
    created(payload)
    assert.equal(h.selection.lifecycle.active(payload.agent), true)
    throw new Error('downstream failed')
  }
  await assert.rejects(h.execute({}), /downstream failed/)
  assert.equal(h.selection.lifecycle.active(h.children[0].agent), false)
  assert.deepEqual(h.facts, [])
})
test('a completed deep worker can escalate across Apply, inheriting neither additions nor removals', async t => {
  const h = mount(t)
  const lifecycle = h.selection.lifecycle
  h.services.weirTaskExecution.autoFor = () => ({ escalationEpoch: 1 })
  lifecycle.publish(h.agent.id, { revision: 1, mcpServers: ['docs', 'removed'] })
  const start = h.subagents.startActivation
  h.subagents.startActivation = async spec => {
    const handle = await start(spec)
    if (h.spawned.length === 1) {
      lifecycle.publish(h.agent.id, { revision: 2, mcpServers: ['docs', 'new'] })
      handle.result = Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ESCALATE: deep-plus\nfirst' }] })
    }
    return handle
  }
  const result = await h.execute({ category: 'deep' })
  assert.equal(result.results[0].escalated, 'deep-plus')
  assert.equal(h.children.length, 2)
  const [first, plus] = h.children
  assert.notEqual(first.id, plus.id)
  assert.deepEqual(lifecycle.snapshotFor(plus.id, plus.agent).mcpServers, ['docs'])
})
test('delegate proves both records before handoff, but only synchronous creation admits the child', async t => {
  const h = mount(t)
  const start = h.subagents.startActivation
  let observed
  h.subagents.startActivation = async spec => {
    const id = spec.childId
    observed = [existsSync(join(h.dir, 'delegate-children', `${id}.json`)),
      existsSync(join(h.dir, 'capabilities', 'sessions', id, 'inherited.json')), h.selection.lifecycle.peek(id)]
    return start(spec)
  }
  await h.execute({})
  assert.deepEqual(observed, [true, true, null])
  const [{ agent }] = h.children
  assert.equal(h.selection.lifecycle.snapshotFor(agent.id, agent).revision, 1)
  assert.throws(() => h.handlers['agent/created']({ agent, source: 'startup' }))
  assert.equal(h.selection.lifecycle.snapshotFor(agent.id, agent).revision, 1)
})

test('cold message intersects before host delivery and consumes in the creation window', async t => {
  const h = await messageFixture(t)
  h.park()
  const { lifecycle } = h.selection
  lifecycle.publish(h.agent.id, { revision: 3, skills: [], mcpServers: ['new'] })
  const child = { ...h.live, session: { id: h.id, header: h.history.header } }
  await h.message(() => {
    assert.equal(JSON.parse(readFileSync(join(h.dir, 'capabilities', 'sessions', h.id, 'inherited.json'))).revision, 2)
    h.agentsById.set(h.id, child)
    assert.equal(h.handlers['agent/created']({ agent: child, source: 'resume' }), undefined)
    assert.deepEqual(lifecycle.snapshotFor(h.id, child).mcpServers, [])
  })
  assert.equal(lifecycle.snapshotFor(h.id, child).captured.parentRevision, 3)
})
async function messageFixture(t) {
  const h = mount(t)
  await h.execute({ mode: 'continuable', name: 'reader' })
  const [{ childId: id, label }] = h.continued
  const history = childHistory(h.agent, id, label)
  h.services.sessionQuery = history.sessionQuery
  h.subagents.listDescendants = history.subagents.listDescendants
  h.subagents.resolveName = async (sender, ref) => sender === h.agent && ref === 'reader' ? id : undefined
  const live = h.agentsById.get(id)
  const message = send => h.handlers['tools/execute']({ agent: h.agent, name: 'send_message', arguments: { agent: 'reader' }, signal: h.controller.signal }, send)
  function park() {
    h.selection.lifecycle.forget(live)
    h.agentsById.delete(id)
    h.handlers['agent/disposed']({ agent: live })
  }
  return { ...h, id, message, park, history, live }
}

test('a live message must match the role that actually entered the creation window', async t => {
  const h = await messageFixture(t)
  const path = join(h.dir, 'delegate-children', `${h.id}.json`)
  const inheritance = join(h.dir, 'capabilities', 'sessions', h.id, 'inherited.json')
  const before = readFileSync(inheritance)
  const receipt = JSON.parse(readFileSync(path))
  h.selection.lifecycle.publish(h.agent.id, { revision: 2, skills: [], mcpServers: [] })
  let sends = 0
  await h.message(() => ++sends)
  assert.equal(sends, 1)
  assert.deepEqual(readFileSync(inheritance), before)
  writeFileSync(path, JSON.stringify({ ...receipt, target: { kind: 'category', name: 'deep' } }))
  await assert.rejects(h.message(() => ++sends), /Re-delegate/)
  assert.equal(sends, 1)
  assert.deepEqual(readFileSync(inheritance), before)
})

test('a retained service replacement during a live message cannot authorize delivery', async t => {
  const h = await messageFixture(t)
  const tasks = {}, mount = h.services.weirSupervisionEvidence
  const service = h.services.agentPresets.serviceFor
  h.services.agentPresets.serviceFor = (agent, key) => ({ weirTaskExecution: tasks,
    weirSupervisionEvidence: mount, weirWorktreeLanes: h.services.weirWorktreeLanes })[key] ?? service(agent, key)
  h.services.weirTaskExecution = tasks
  h.services.weirSupervisionEvidence = mount
  const sent = []
  let changed = false
  h.services.weirWorktreeLanes.writerBindingOf = async () => { changed = true; h.services.weirTaskExecution = {}; return 'unbound' }
  await assert.rejects(h.message(() => sent.push('delivered')), /Re-delegate/)
  assert.equal(changed, true)
  assert.deepEqual(sent, [])
})

test('a new committed run during a cold check invalidates even the same address and files', async t => {
  const h = await messageFixture(t)
  h.park()
  const observation = await h.history.sessionQuery.observeSession(h.id)
  h.services.sessionQuery = { observeSession: async () => structuredView() }
  function structuredView() { return { ...observation, events: structuredClone(observation.events) } }
  h.services.weirWorktreeLanes.writerBindingOf = async () => {
    observation.events.push({ seq: ++observation.cursor, type: 'turn/start', data: { turn: 2 } })
    return 'unbound'
  }
  let sends = 0
  await assert.rejects(h.message(() => ++sends), /Re-delegate/)
  assert.equal(sends, 0)
})

test('concurrent sends cannot both start the same cold child', async t => {
  const h = await messageFixture(t)
  h.park()
  const started = Promise.withResolvers(), finish = Promise.withResolvers()
  let sends = 0
  const first = h.message(async () => {
    sends++
    started.resolve()
    await finish.promise
    const agent = { ...h.live, session: { id: h.id, header: h.history.header } }
    h.agentsById.set(h.id, agent)
    h.handlers['agent/created']({ agent, source: 'resume' })
  })
  await started.promise
  try { await assert.rejects(h.message(() => ++sends), /Re-delegate/) }
  finally { finish.resolve(); await first }
  assert.equal(sends, 1)
})

test('a stalled binding lookup cannot hold a cancelled cold message or write after cancellation', async t => {
  const h = await messageFixture(t)
  h.park()
  const path = join(h.dir, 'capabilities', 'sessions', h.id, 'inherited.json')
  const before = readFileSync(path)
  const entered = Promise.withResolvers(), finish = Promise.withResolvers()
  h.services.weirWorktreeLanes.writerBindingOf = () => { entered.resolve(); return finish.promise }
  let sent = false
  const delivery = h.message(() => { sent = true })
  await entered.promise
  h.controller.abort()
  try {
    await assert.rejects(Promise.race([delivery, new Promise(resolve => setImmediate(resolve))]), /Re-delegate/)
  } finally {
    finish.resolve('unbound')
    await delivery.catch(() => {})
  }
  assert.equal(sent, false)
  assert.deepEqual(readFileSync(path), before)
})
for (const cut of ['duplicate', 'no-turn', 'late', 'retarget', 'cancel', 'wrong-parent', 'invalid-preset']) {
  test(`send_message needs the same verified cold run, never just prepared records: ${cut}`, async t => {
    const h = await messageFixture(t)
    h.park()
    const snapshot = await h.history.sessionQuery.observeSession(h.id)
    const entered = Promise.withResolvers(), gate = Promise.withResolvers()
    let releases = 0, sends = 0
    h.services.sessionQuery = { async observeSession(id, options) {
      assert.equal(id, h.id)
      assert.equal(options.projectionMode, 'none')
      entered.resolve()
      if (cut === 'cancel' || cut === 'late') await gate.promise
      return { ...snapshot, [Symbol.dispose]() { releases++ } }
    } }
    if (cut === 'duplicate') h.subagents.listDescendants = async () => [h.history.row, { kind: 'diagnostic', id: h.id }]
    if (cut === 'wrong-parent') snapshot.header.parentSession = 'another-owner'
    if (cut === 'invalid-preset') snapshot.header.agentPreset = 'weir-creative'
    if (cut === 'no-turn') { snapshot.events.length = 1; snapshot.cursor = 0 }
    if (cut === 'retarget') h.services.weirWorktreeLanes.writerBindingOf = async () => {
      h.subagents.resolveName = async () => 'other-worker'
      return 'unbound'
    }
    const delivery = h.message(() => ++sends)
    if (cut === 'cancel') { await entered.promise; h.controller.abort() }
    await assert.rejects(delivery, /Re-delegate/)
    gate.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(sends, 0)
    assert.equal(releases, cut === 'duplicate' ? 0 : cut === 'retarget' ? 2 : 1)
  })
}

test('a supervised nudge denied before sending must tell the live parent how to re-delegate', async t => {
  const h = mount(t)
  const advice = [], sent = []
  h.agent.inject = message => advice.push(message.content[0].text)
  h.subagents.listDescendants = async () => h.continued.map(s => childHistory(h.agent, s.childId, s.label).row)
  h.subagents.sendMessage = (...args) => sent.push(args)
  const { members: [{ id }] } = await h.execute({ group: 'crew', name: 'alpha' })
  const child = h.agentsById.get(id)
  const path = join(h.dir, 'capabilities', 'sessions', id, 'inherited.json')
  writeFileSync(path, '{')
  h.handlers['session/event'](child.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.deepEqual(sent, [])
  h.handlers['subagent/end']({ id })
  await t.waitFor(() => assert.equal(h.services.weirSupervisionEvidence.childStatusFor(h.agent, id), 'blocked'))
  assert.equal(readFileSync(path, 'utf8'), '{')
  assert.deepEqual(sent, [])
  assert.equal(advice.length, 1)
  assert.match(advice[0], /Re-delegate/)
})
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
      assert.equal(h.selection.lifecycle.snapshotFor(id, h.agentsById.get(id)).revision, 2)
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
