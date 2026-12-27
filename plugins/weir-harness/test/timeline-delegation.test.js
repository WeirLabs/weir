import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHandlerRecorder, createSpawnHarness, createSpawnSurface } from './helpers/spawn-harness.js'
import { harness as driver, active } from './helpers/task-execution.js'
import { createDelegateTool } from '../src/delegate/tool.js'
import { apply } from '../src/delegate/index.js'
import { apply as mountWorktree } from '../src/worktree/index.js'
import { makeRepo, nodeGitRun, sh } from './helpers/worktree-fixtures.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { parentSelection, childHistory } from './helpers/child-admission.js'
import { flushAudit } from '../src/shared/audit.js'
import { PassThrough } from 'node:stream'
import { join } from 'node:path'

const parent = { id: 'parent-session', session: { id: 'parent-session', header: { cwd: '/repo' } } }
const spec = { laneId: 'lane', lanePath: '/lane', scope: null, readOnly: false, current: () => true }
const until = async condition => {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(condition())
}
const ref = (...tasks) => ({ tree: 'T', tasks })
const item = { category: 'deep', prompt: 'TASK: investigate' }
const initialScope = () => ({ tree: 'T', epoch: {}, eligible: ['a','b'], paused: [], active: ['a'], blocked: [], done: [], revoked: false })

function tasks(scope) {
  function assignmentFor(agent) {
    if (agent !== parent || scope.revoked) return
    return { tree: scope.tree, epoch: scope.epoch, task(id) {
      if (scope.paused.includes(id)) return { identity: id, reason: 'PAUSED' }
      if (scope.eligible.includes(id)) return { identity: id, permit: id, declared: true }
      if (scope.done.includes(id)) return { identity: id, reason: 'NOT_RUNNABLE' }
    } }
  }
  return { autoFor: () => scope, dispatchFor: assignmentFor, assignmentFor }
}

function harness(options = {}) {
  const scope = initialScope()
  const h = createSpawnHarness(options)
  h.deps.execution = () => tasks(scope)
  const tool = createDelegateTool(h.deps)
  return { ...h, scope, run: args => tool.execute(args, { agent: parent }), render: value => tool.output.render({}, value)[0].text }
}

test('batch inherits or replaces a reference without changing the assignment, persona or permissions', async () => {
  const h = harness()
  const args = { timeline: ref('a'), tasks: [item, { ...item, mode: 'continuable', timeline: ref('b') }] }
  const pending = h.run(args)
  args.timeline.tasks.push('b')
  const result = await pending
  for (const [spec, id] of [[h.spawned[0], 'a'], [h.continued[0], 'b']]) {
    assert.equal(spec.prompt[0].text, item.prompt)
    assert.ok(spec.prompt[1].text.includes(JSON.stringify(ref(id))))
    const { applied } = h.children.find(child => child.id === spec.childId)
    assert.ok(!applied.sections[0].text.includes('"tree"'))
    for (const name of ['timeline_tree','timeline_tasks','timeline_read','timeline_pull','timeline_reply']) assert.ok(applied.restrictions[0].deny.includes(name))
    assert.ok(h.render(result).includes(JSON.stringify(ref(id))))
  }
})

test('an epoch change during taste collection prevents a start, preserving published siblings', async () => {
  const h = harness()
  const slow = Promise.withResolvers()
  h.deps.tasteBroker = () => ({ renderChildSlice: ({ targetName }) => targetName === 'quick' ? slow.promise : '' })
  const pending = h.run({ timeline: ref('a'), tasks: [item, { ...item, category: 'quick' }] })
  await until(() => h.children.length === 1)
  h.scope.epoch = {}
  slow.resolve('')
  const result = await pending
  assert.deepEqual(result.results.map(r => r.status), ['completed', 'error'])
  assert.equal(h.children.length, 1)
  assert.match(result.results[1].text, /tasks\[1\].timeline/)
  assert.doesNotMatch(result.results[1].text, /No child/)
})

test('paused escalation keeps the first findings, settles the original writer and never launches deep-plus', async () => {
  const settled = []
  const h = harness({ result: () => {
    h.scope.paused.push('a')
    return { stopReason: 'completed', output: [{ type: 'text', text: 'ESCALATE: deep-plus\nfirst findings' }] }
  } })
  h.deps.lanes = () => ({ enabled: () => true, prepareBind: async () => ({ lane: { id: 'lane' }, spec, commit() {} }),
    childSettled: async id => { settled.push(id) } })
  const result = await h.run({ ...item, timeline: ref('a'), worktree: 'lane' })
  assert.equal(h.children.length, 1)
  assert.deepEqual(settled, ['child-1'])
  assert.match(h.render(result), /first findings/)
  assert.equal(result.results[0].status, 'error')
})

test('a Job revoked before its starter runs rolls back the reservation and reports failure only on its own channel', async () => {
  let job, rolledBack = 0
  const h = harness()
  h.deps.lanes = () => ({ enabled: () => true, prepareBind: async () => ({ lane: { id: 'lane' }, spec: { laneId: 'lane' }, commit() {}, rollback() { rolledBack++ } }) })
  h.deps.jobs = { start(spec) { job = spec; return 'j' } }
  const result = await h.run({ ...item, timeline: ref('a'), run_in_background: true, worktree: 'lane' })
  h.scope.revoked = true
  assert.equal((await job.run({ id: 'j', updateProgress() {} }).done).status, 'failed')
  assert.equal(rolledBack, 1)
  assert.equal(h.children.length, 0)
  assert.match(h.render(result), /job_output/)
})

test('mixed implicit groups cannot erase a prior delivery if the next branch pauses', async () => {
  const h = harness({ result: () => {
    h.scope.paused.push('b')
    return { stopReason: 'completed', output: [{ type: 'text', text: 'kept' }] }
  } })
  const result = await h.run({ timeline: ref('a'), tasks: [item, { ...item, timeline: ref('b'), mode: 'continuable', worktree: 'lane' }] })
  assert.equal(result.results[0].text, 'kept')
  assert.equal(result.children[0].status, 'error')
  assert.match(h.render(result), /kept/)
  assert.doesNotMatch(h.render(result), /worker\(s\) started/)
})

test('a failed background report stays in job_output, not in the notice detail', async () => {
  let job
  const h = harness({ result: () => ({ stopReason: 'error', output: [{ type: 'text', text: 'PRIVATE' }] }) })
  h.deps.jobs = { start(spec) { job = spec; return 'j' } }
  const result = await h.run({ ...item, timeline: ref('a'), run_in_background: true })
  const end = await job.run({ id: 'j', updateProgress() {} }).done
  assert.equal(end.result, 'PRIVATE')
  assert.doesNotMatch(h.render(result) + end.detail, /PRIVATE/)
})

function mounted(t, options = {}) {
  const scope = initialScope()
  const { handlers, on } = createHandlerRecorder()
  const surface = createSpawnSurface({ handlers, onChild: child => {
    child.agent.session.id = child.id
    Object.assign(child.agent.session.header, { id: child.id, origin: 'subagent' })
    child.agent.status = 'running'
  }, ...options })
  const sent = [], registered = {}, services = {}, jobs = [], pending = [], listeners = new Set()
  services.profileContext = { home: mkdtempSync(join(tmpdir(), 'profile-')), name: 'test' }
  services.weirWorktreeLanes = { writerBindingOf: async () => 'unbound' }
  if (parent.session.header.cwd === '/repo') {
    parent.session.header.cwd = mkdtempSync(join(tmpdir(), 'timeline-ws-'))
    t.after(() => { parent.session.header.cwd = '/repo' })
  }
  const selection = parentSelection(services.profileContext)
  services.agentPresets = selection.agentPresets
  selection.register(parent)
  on('agent/created', payload => selection.lifecycle.agentCreated(payload))
  t.after(selection.close)
  surface.agentsById.set(parent.id, parent)
  services.agents = { ...surface.agents, list: () => [...surface.agentsById.values()] }
  services.weirTaskExecution = { ...tasks(scope),
    onScopeChange(listener) { listeners.add(listener); return () => listeners.delete(listener) } }
  services.jobs = { list: () => jobs, start(spec) {
    const id = `job-${jobs.length}`
    const job = { id, kind: spec.kind, owner: spec.owner, status: 'running' }
    jobs.push(job)
    pending.push(spec.run({ id, updateProgress() {} }).done.then(result => { job.status = result.status; return result }))
    return id
  } }
  const guards = [], contexts = []
  let withdraw
  const ctx = { on, get: name => services[name], reflect: { provide: (name, value) => { services[name] = value } },
    inject: ([key], install) => { if (services[key]) { const off = install(services); if (key === 'weirTaskExecution') withdraw = off; return off } },
    tools: { guard: fn => { guards.push(fn) }, register: tool => { registered[tool.name] = tool } },
    llm: { listProviders: () => [], listModels: async () => [] }, systemPrompt: { section() {}, variable() {}, context(def) { contexts.push(def) } },
    subagents: { ...surface.subagents,
      listDescendants: async () => surface.continued.map(s => childHistory(parent, s.childId, s.label).row),
      sendMessage: async (_, id, text) => sent.push({ id, text }) },
    skills: {}, emit() {} }
  const dispose = apply(ctx)
  t.after(dispose)
  const evidence = services.weirSupervisionEvidence
  const call = (name, args) => registered[name].execute(args, { agent: parent })
  return { ...surface, ctx, services, sent, jobs, pending, scope, call, withdraw, guards, contexts, run: args => call('delegate', args),
    change: () => listeners.forEach(fn => fn(parent)), facts: () => evidence.tasksFor(parent, scope, services.weirTaskExecution.assignmentFor(parent)),
    beginUpdate: () => evidence.tasksUpdating(parent, services.weirTaskExecution.assignmentFor(parent)),
    update(ids, accept = this.beginUpdate()) { accept?.(services.weirTaskExecution.assignmentFor(parent), ids) }, evidence }
}

test('publication, not reservation, establishes ownership; all matching contributors must deliver', async t => {
  const one = Promise.withResolvers(), two = Promise.withResolvers()
  const h = mounted(t, { result: spec => spec.name === 'one' ? one.promise : two.promise })
  const running = h.run({ timeline: ref('a'), tasks: [{ ...item, name: 'one' }, { ...item, name: 'two' }] })
  const report = { stopReason: 'completed', output: [{ type: 'text', text: 'report' }] }
  await until(() => h.spawned.length === 2)
  assert.equal(h.spawned.length, 2)
  assert.deepEqual(h.facts().waiting, ['a'])
  assert.deepEqual(h.facts().independent, [])
  one.resolve(report)
  await new Promise(resolve => setImmediate(resolve))
  h.update(['a'])
  assert.deepEqual(h.facts().waiting, ['a'])
  two.resolve(report)
  await running
  const facts = h.facts()
  assert.deepEqual(facts.review, ['a'])
  assert.deepEqual(facts.waiting, [])
  assert.equal(facts.evidence.length, 2)
  assert.deepEqual(h.facts(), facts)
  h.update(['b'])
  assert.deepEqual(h.facts().review, ['a'])
  h.update(['a'])
  assert.deepEqual(h.facts().review, [])
  assert.equal(h.evidence.tasksFor({ ...parent }, h.scope).unknown, true)
})

test('Job identity follows escalation; successful output pull must precede acceptance', async t => {
  const h = mounted(t, { result: spec => ({ stopReason: 'completed', output: [{ type: 'text', text: spec.label.endsWith('(escalated)') ? 'verified' : 'ESCALATE: deep-plus' }] }) })
  const result = await h.run({ ...item, timeline: ref('a'), run_in_background: true })
  const { job_id } = result.jobs[0]
  assert.equal((await h.pending[0]).result, 'verified')
  assert.equal(h.spawned.length, 2)
  assert.equal(h.facts().evidence.length, 1)
  const pull = (id, isError) => h.handlers['tools/result']({ agent: parent, name: 'job_output', arguments: { job_id: id } },
    { isError, value: { text: 'verified', job: { status: 'completed', id } } })
  pull('another', false); pull(job_id, true); h.update(['a'])
  assert.deepEqual(h.facts().review, ['a'])
  pull(job_id, false); h.update(['a'])
  assert.deepEqual(h.facts().review, [])
  h.scope.epoch = {}
  assert.deepEqual(h.facts().evidence, [])
})

function end(h, agent, kind, text, turn = 1) {
  const feed = (type, data) => h.handlers['session/event'](agent.session, { type, data: { ...data, turn } })
  if (text) feed('assistant/message', { message: { content: [{ type: 'text', text }] } })
  agent.status = 'idle'
  feed('turn/end', { reason: { kind } })
}

function auditWorkspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'timeline-'))
  parent.session.header.cwd = cwd
  t.after(async () => {
    parent.session.header.cwd = '/repo'
    await flushAudit(cwd)
    rmSync(cwd, { recursive: true, force: true })
  })
  return cwd
}

test('backoff pause blocks in place, without spending an attempt, stale timers or lane release', async t => {
  const cwd = auditWorkspace(t)
  const h = mounted(t)
  const settled = []
  h.services.weirWorktreeLanes = { enabled: () => true,
    guardSpecOf: async () => spec, claimChildBinding: async () => true,
    prepareBind: async () => ({ lane: { id: 'lane' }, spec, commit() {} }),
    childSettled: async id => settled.push(id) }
  const result = await h.run({ ...item, timeline: ref('a'), mode: 'continuable', worktree: 'lane' })
  const id = result.members[0].id
  const agent = h.agents.get(id)
  // Advance only the retry clock. Audit IPC and its deadlines stay real.
  const schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fakeSchedule = globalThis.setTimeout, fakeCancel = globalThis.clearTimeout
  const retries = new Set()
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 30000) return schedule(fn, ms, ...args)
    const timer = fakeSchedule(fn, ms, ...args)
    retries.add(timer)
    return timer
  })
  t.mock.method(globalThis, 'clearTimeout', timer => (retries.has(timer) ? fakeCancel : cancel)(timer))
  end(h, agent, 'error')
  assert.deepEqual(h.facts().waiting, ['a'])
  h.scope.paused.push('a'); h.change()
  assert.equal(h.evidence.childStatusFor(parent, id), 'blocked')
  await assert.rejects(h.call('resume_agent', { agent: id, context: 'continue' }), /paused/)
  assert.deepEqual(settled, [])
  h.scope.paused = []; h.scope.epoch = {}; h.change()
  assert.equal(h.sent.length, 0)
  await h.call('resume_agent', { agent: id, context: 'explicit' })
  assert.deepEqual(h.facts().waiting, ['a'])
  await flushAudit(cwd)
  assert.equal(retries.size, 1)
  t.mock.timers.tick(30001)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.sent.length, 1)
  assert.deepEqual(settled, [])
  end(h, agent, 'completed', 'STATUS: completed\nREPORT: delivered', 2)
  h.handlers['agent/disposed']({ agent })
  await flushAudit(cwd)
  await t.waitFor(() => assert.ok(settled.length), { interval: 5 })
  assert.deepEqual(settled, [id])
})

test('running mixed assignment yields on the next step; unrelated and unbound members can nudge', async t => {
  const h = mounted(t)
  const { members } = await h.run({ group: 'g', tasks: [{ ...item, timeline: ref('a','b') }, { ...item, timeline: ref('b') }, item] })
  const [first, other, ordinary] = members.map(({ id }) => h.agents.get(id))
  const step = agent => h.handlers['agent/pre-step']({ agent }, async () => ({ kind: 'enter', messages: [], startsRequestSeries: true }))
  h.scope.paused.push('a'); h.change()
  const [held] = await step(first)
  assert.equal(held.startsRequestSeries, true)
  assert.match(held.messages[0].content[0].text, /paused.*report/i)
  assert.equal((await step(other))[0].messages.length, 0)
  for (const child of [first, other, ordinary]) end(h, child, 'completed')
  assert.equal(h.evidence.childStatusFor(parent, first.id), 'blocked')
  assert.deepEqual(h.sent, [])
  for (const child of [first, other, ordinary]) h.handlers['subagent/end']({ id: child.id })
  await t.waitFor(() => assert.equal(h.sent.length, 2))
  assert.deepEqual(h.sent.map(entry => entry.id).sort(), [other.id, ordinary.id].sort())
  assert.deepEqual(h.facts().waiting, ['b'])
})

test('current writer checks gate acceptance; conflict, approval and actual merge are distinct', async t => {
  const h = mounted(t)
  const lane = { state: 'checking', tree: 'rev1', verification: 'unknown' }
  h.services.weirWorktreeLanes = { enabled: () => true,
    prepareBind: async () => ({ lane: { id: 'lane' }, spec, commit(id) { lane.child = id } }),
    childSettled: async () => ({ id: 'lane', notice: 'checking', ...lane }), deliveryFor: () => lane }
  await h.run({ ...item, timeline: ref('a'), worktree: 'lane' })
  h.scope.eligible = ['b']; h.scope.done = ['a']
  h.update(['a'])
  assert.deepEqual(h.facts().waiting, ['a'])
  for (const state of ['no-commits', 'dirty', 'check-failed', 'conflicted']) {
    lane.state = state
    h.update(['a'])
    assert.deepEqual(h.facts().review, ['a'])
  }
  lane.state = 'awaiting-approval'
  assert.deepEqual(h.facts().waiting, ['a'])
  lane.state = 'landable'; lane.verification = 'passed'
  const check = h.facts().evidence
  h.update(['a'])
  assert.deepEqual(h.facts().review, [])
  assert.deepEqual(h.facts().evidence, check)
  lane.tree = 'rev2'
  assert.notDeepEqual(h.facts().evidence, check)
  assert.deepEqual(h.facts().review, ['a'])
  lane.state = 'landed'; lane.merge = 'merge-commit'
  h.update(['a'])
  assert.deepEqual(h.facts().review, [])
  lane.child = 'other'
  assert.deepEqual(h.facts().review, ['a'])
})

test('withdrawing the provider during startup fences even a restored identical scope and rolls back', async t => {
  const h = mounted(t)
  let rolledBack = 0
  h.services.weirWorktreeLanes = { enabled: () => true, prepareBind: async () => {
    h.withdraw()
    return { lane: { id: 'lane' }, spec: { laneId: 'lane' }, commit() {}, rollback() { rolledBack++ } }
  } }
  await assert.rejects(h.run({ ...item, timeline: ref('a'), worktree: 'lane' }), /revoked/)
  assert.equal(rolledBack, 1)
  assert.equal(h.children.length, 0)
  assert.deepEqual(h.facts().waiting, [])
})

test('first published worker gets a pause guard while a sibling is still starting', async t => {
  const h = mounted(t)
  const gate = Promise.withResolvers()
  h.services.weirWorktreeLanes = { enabled: () => true, prepareBind: async () => ({ lane: { id: 'lane' }, spec, commit: () => gate.promise }) }
  const result = h.run({ ...item, group: 'g', timeline: ref('a'), worktree: 'lane' })
  await until(() => h.children.length === 1)
  const agent = h.children[0].agent
  h.scope.paused.push('a'); h.change()
  assert.ok(h.guards.some(guard => guard({ agent, name: 'write' })))
  gate.resolve()
  await result
})

test('a later turn of a continuable supersedes a prior delivery, not a newer run', async t => {
  const h = mounted(t)
  await h.run({ ...item, timeline: ref('a'), mode: 'continuable' })
  const agent = h.children[0].agent
  agent.status = 'idle'
  h.update(['a'])
  assert.deepEqual(h.facts().waiting, [])
  const accept = h.beginUpdate()
  agent.status = 'running'
  h.handlers['session/event'](agent.session, { type: 'turn/start', data: { turn: 2 } })
  assert.deepEqual(h.facts().waiting, ['a'])
  end(h, agent, 'completed', 'old delivery', 1)
  assert.deepEqual(h.facts().waiting, ['a'])
  end(h, agent, 'completed', 'new delivery', 2)
  h.update(['a'], accept)
  assert.deepEqual(h.facts().review, ['a'])
})

test('unknown supervision in backoff cannot certify independence; an explicit sibling can run beside known work', async t => {
  const h = mounted(t)
  const { members } = await h.run({ group: 'g', tasks: [{ ...item, timeline: ref('a') }, { ...item, timeline: ref('b') }, item] })
  const [worker, sibling, unbound] = members.map(({ id }) => h.agents.get(id))
  end(h, worker, 'error')
  end(h, unbound, 'error')
  end(h, sibling, 'completed', 'STATUS: completed\nREPORT: ready')
  assert.deepEqual(h.facts().independent, [])
  end(h, unbound, 'completed', 'STATUS: completed\nREPORT: report', 2)
  assert.deepEqual(h.facts().independent, ['b'])
  h.withdraw()
  assert.equal(h.evidence.childStatusFor(parent, worker.id), 'blocked')
  const status = await h.call('supervised_status', {})
  assert.equal(status.children.find(row => row.id === worker.id).retries, 0)
})

test('stale physical revision contradicts done and reaches the parent without copying reports or waking', async t => {
  const h = mounted(t)
  const ledger = { state: 'landable', verification: 'passed', tree: 'rev1' }
  h.services.weirWorktreeLanes = { enabled: () => true,
    prepareBind: async () => ({ lane: { id: 'lane' }, spec, commit(id) { ledger.child = id } }),
    childSettled: async () => ({ id: 'lane', notice: 'landable' }), deliveryFor: () => ledger,
    probeDelivery: async () => ({ ...ledger, state: 'stale', verification: 'unknown' }) }
  await h.run({ ...item, timeline: ref('a'), worktree: 'lane' })
  await h.handlers['tools/pre-execute']({ name: 'timeline_tasks', agent: parent }, async () => ({}))
  h.scope.done = ['a']; h.scope.eligible = ['b']; h.update(['a'])
  assert.deepEqual(h.facts().review, ['a'])
  const text = h.contexts[0].text({ agent: parent })
  assert.match(text, /stale/)
  assert.match(text, /rev1/)
  assert.doesNotMatch(text, /done the thing/)
  assert.equal(h.contexts[0].text({ agent: h.children[0].agent }), '')
  assert.deepEqual(h.sent, [])
})

test('a delayed old report cannot release a resumable lane or settle its next run', async t => {
  const h = mounted(t)
  await h.run({ ...item, group: 'g', timeline: ref('a') })
  const agent = h.children[0].agent
  end(h, agent, 'completed', 'STATUS: blocked\nREPORT: wait')
  await h.call('resume_agent', { agent: agent.id, context: 'continue' })
  h.handlers['session/event'](agent.session, { type: 'turn/start', data: { turn: 2 } })
  end(h, agent, 'completed', 'STATUS: completed\nREPORT: stale', 1)
  assert.equal(h.evidence.childStatusFor(parent, agent.id), 'running')
  end(h, agent, 'completed', 'STATUS: completed\nREPORT: fresh', 2)
  assert.equal((await h.call('supervised_status', {})).children[0].report, 'fresh')
})

test('a late completion cannot terminalize a paused standby member or release its lane', async t => {
  const h = mounted(t)
  await h.run({ ...item, group: 'g', timeline: ref('a') })
  const agent = h.children[0].agent
  end(h, agent, 'error')
  h.scope.paused.push('a'); h.change()
  end(h, agent, 'completed', 'STATUS: completed\nREPORT: delayed', 2)
  assert.equal(h.evidence.childStatusFor(parent, agent.id), 'blocked')
  assert.match((await h.call('supervised_status', {})).children[0].report, /paused/)
})

test('a stale activation end does not prove quiescence for a replacement run', async t => {
  const cwd = auditWorkspace(t)
  const h = mounted(t)
  const settled = []
  h.services.weirWorktreeLanes = { childSettled: id => settled.push(id) }
  await h.run({ ...item, group: 'g', timeline: ref('a') })
  const agent = h.children[0].agent
  const event = { id: agent.id, parentSessionId: parent.id, runId: 'current' }
  h.handlers['subagent/start'](event)
  end(h, agent, 'completed', 'STATUS: completed\nREPORT: done')
  h.handlers['subagent/end']({ ...event, runId: 'earlier' })
  await flushAudit(cwd)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(settled, [])
  h.handlers['subagent/end'](event)
  await t.waitFor(() => assert.ok(settled.length), { interval: 5 })
  assert.deepEqual(settled, [agent.id])
})

test('only a completed parallel peer is reviewable, not a separate batch, a pending leaf or the busy peer', async t => {
  const h = mounted(t)
  h.scope.eligible.push('c', 'd')
  const parallel = await h.run({ group: 'parallel', tasks: [{ ...item, timeline: ref('a') }, { ...item, timeline: ref('b') }] })
  const other = await h.run({ group: 'other', ...item, timeline: ref('c') })
  const [first, second, third] = [...parallel.members, ...other.members].map(({ id }) => h.agents.get(id))
  assert.deepEqual(h.facts().independent, [])
  end(h, first, 'completed', 'STATUS: completed\nREPORT: available')
  assert.deepEqual(h.facts().independent, [])
  end(h, third, 'completed', 'STATUS: completed\nREPORT: available')
  assert.deepEqual(h.facts().waiting, ['b'])
  assert.deepEqual(h.facts().review, ['a', 'c'])
  assert.deepEqual(h.facts().independent, ['a'])
  h.update(['a'])
  assert.deepEqual(h.facts().independent, [])
  end(h, second, 'completed', 'STATUS: completed\nREPORT: ready')
  assert.deepEqual(h.facts().waiting, [])
})

test('real land attempt requires actual merge even after failed preflight, decline and recheck', async t => {
  const f = makeRepo()
  t.after(f.cleanup)
  parent.session.header.cwd = f.repo
  t.after(() => { parent.session.header.cwd = '/repo' })
  let path, approved = false
  const h = mounted(t, { result: () => {
    writeFileSync(join(path, 'a.txt'), 'delivery')
    sh(path, 'commit', '-qam', 'delivery')
    return { stopReason: 'completed', output: [{ type: 'text', text: 'delivered' }] }
  } })
  h.ctx.subprocess = { spawn({ argv, cwd }) {
    const stdout = new PassThrough(), stderr = new PassThrough()
    const done = nodeGitRun(argv, { cwd }).then(result => {
      stdout.end(result.stdout); stderr.end(result.stderr)
      return { exitCode: result.code }
    })
    return { stdout, stderr, done }
  } }
  h.services.weirSettings = { get: () => ({ autoApprove: 'manual' }) }
  h.services.sessionProjections = { getProjections: () => ({ values: { weirWorktree: { mode: false, approve: null } } }) }
  h.services.userQuestions = { ask: async ({ questions: [q] }) => ({ answers: [{ id: q.id, selected: [q.options[approved ? 0 : 1].label] }] }) }
  t.after(mountWorktree(h.ctx))
  const opened = await h.call('worktree_open', { title: 'evidence' })
  path = opened.path
  const lane = opened.lane
  await h.run({ ...item, timeline: ref('a'), worktree: lane })
  const accept = async () => {
    await h.handlers['tools/pre-execute']({ name: 'timeline_tasks', agent: parent }, async () => ({}))
    h.update(['a'])
    return h.facts().review
  }
  assert.deepEqual(await accept(), [])
  writeFileSync(join(f.repo, 'extra'), 'staged')
  sh(f.repo, 'add', 'extra')
  await assert.rejects(h.call('worktree_land', { lane }), { code: 'MAIN_STAGED' })
  assert.equal(h.services.weirWorktreeLanes.deliveryFor(parent.session, lane).state, 'landable')
  assert.deepEqual(await accept(), ['a'])
  assert.match(h.contexts[0].text({ agent: parent }), /"mergeRequested":true/)
  sh(f.repo, 'commit', '-qm', 'unrelated')
  assert.equal((await h.call('worktree_land', { lane })).state, 'declined')
  await h.call('worktree_check', { lane })
  assert.deepEqual(await accept(), ['a'])
  assert.equal(sh(f.repo, 'show', 'HEAD:a.txt'), 'a')
  approved = true
  const beforeMerge = h.beginUpdate()
  await h.call('worktree_land', { lane })
  assert.equal(sh(f.repo, 'show', 'HEAD:a.txt'), 'delivery')
  const afterMerge = h.beginUpdate()
  await h.handlers['tools/pre-execute']({ name: 'timeline_tasks', agent: parent }, async () => ({}))
  h.update(['a'], beforeMerge)
  assert.deepEqual(h.facts().review, ['a'])
  h.update(['a'], afterMerge)
  assert.deepEqual(h.facts().review, [])
  assert.deepEqual(await accept(), [])
})

for (const whole of [true, false]) test(`unbound escalation after grant reset respects whole-tree pause only: ${whole}`, async t => {
  const d = driver(t)
  d.tree(); d.patch([active('T')])
  const h = harness({ result: () => {
    if (d.view.annotations.length) return { stopReason: 'completed', output: [] }
    const target = whole ? { kind: 'tree', tree: 'A' } : { kind: 'task', tree: 'A', task: 'T' }
    d.view.annotations.push({ id: 'pause', target,
      control: { action: 'pause', delivery: 'sending', outcome: null } })
    d.publish(); d.insert({ id: 'notice', source: { kind: 'user' } }); d.start()
    if (!whole) d.patch([{ id: 'T', status: 'paused', note: 'held' }])
    return { stopReason: 'completed', output: [{ type: 'text', text: 'ESCALATE: deep-plus\nfirst findings' }] }
  } })
  h.deps.execution = () => d.api
  d.agent.session.header.cwd = '/repo'
  const result = await createDelegateTool(h.deps).execute(item, { agent: d.agent })
  assert.equal(d.scope().tree, null)
  if (!whole) return assert.equal(h.children.length, 2)
  assert.equal(h.children.length, 1)
  assert.match(h.render(result), /first findings/)
  assert.match(h.render(result), /Escalation withheld/)
})

async function backgroundDeep(d, assignment = {}) {
  const first = Promise.withResolvers(), running = Promise.withResolvers()
  let done
  const h = createSpawnHarness({ result: spec => spec.label.endsWith('(escalated)')
    ? { stopReason: 'completed', output: [{ type: 'text', text: 'verified' }] } : first.promise })
  h.deps.execution = () => d.api
  h.deps.jobs = { start(spec) {
    done = spec.run({ id: 'job', updateProgress: running.resolve }).done
    return 'job'
  } }
  d.agent.session.header.cwd = '/repo'
  await createDelegateTool(h.deps).execute({ ...item, ...assignment, run_in_background: true }, { agent: d.agent, toolStep: d.stepForCall() })
  await running.promise
  assert.equal(h.spawned.length, 1)
  return { ...h, escalate() {
    first.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ESCALATE: deep-plus\nfirst findings' }] })
    return done
  } }
}

for (const phase of ['off', 'active', 'pending', 'unknown', 'routing', 'reserved']) {
  test(`unbound background escalation rechecks native Plan: ${phase}`, async t => {
    const d = driver(t)
    if (phase !== 'pending') { d.tree(); d.patch([active('T')]) }
    const h = await backgroundDeep(d)
    const switchPlan = () => {
      if (phase === 'unknown') d.overrides.plan = { error: true }
      else d.values.plan[phase === 'pending' ? 'pending' : 'active'] = true
      d.publish('plan')
    }
    if (phase === 'routing') {
      const resolve = h.deps.resolveTarget
      h.deps.resolveTarget = async (...args) => { const target = await resolve(...args); switchPlan(); return target }
    } else if (phase === 'reserved') {
      h.deps.tasteBroker = () => ({ renderChildSlice: async () => { switchPlan(); return '' } })
    } else if (phase !== 'off') switchPlan()
    const end = await h.escalate()
    assert.equal(h.spawned.length, phase === 'off' ? 2 : 1)
    if (phase === 'off') assert.equal(end.result, 'verified')
    else assert.match(end.detail, /first findings\nEscalation withheld/)
  })
}

for (const whole of [true, false]) test(`late unbound escalation after independent question, whole-tree pause: ${whole}`, async t => {
  const d = driver(t)
  d.tree(); d.patch([active('T')])
  const old = await backgroundDeep(d)
  d.end({ kind: 'completed' })
  const target = whole ? { kind: 'tree', tree: 'A' } : { kind: 'task', tree: 'A', task: 'T' }
  const control = { action: 'pause', delivery: 'sending', outcome: null }
  d.view.annotations.push({ id: 'pause', target, control })
  d.publish(); d.insert({ id: 'notice', source: { kind: 'user' } }); d.start()
  control.delivery = 'accepted'
  d.patch([{ id: 'T', status: 'paused', note: 'held' }], { beforeResult: () => { control.outcome = { status: 'applied' } } })
  d.end({ kind: 'completed' })
  assert.equal(d.status().state, 'paused')
  d.start(); await d.boundary(); d.end({ kind: 'completed' })
  assert.equal(d.status().unresolved, false)
  const result = await old.escalate()
  assert.equal(old.spawned.length, whole ? 1 : 2)
  if (whole) assert.match(result.detail, /first findings\nEscalation withheld/)
  else assert.equal(result.result, 'verified')
  old.selection.close()

  d.start()
  const fresh = await backgroundDeep(d)
  assert.equal((await fresh.escalate()).result, 'verified')
  assert.equal(fresh.spawned.length, 2)
})

for (const change of ['branch', 'plan', 'unmounted', 'broken']) test(`unbound escalation during ${change} transition`, async t => {
  const d = driver(t)
  d.tree(); d.patch([active('T')])
  const h = await backgroundDeep(d)
  if (change === 'branch') {
    d.view.annotations.push({ id: 'branch', target: { kind: 'task', tree: 'A', task: 'T' },
      control: { action: 'pause', delivery: 'sending', outcome: null } })
    d.publish()
  } else if (change === 'plan') {
    d.values.plan.active = true; d.publish('plan')
    d.values.plan.active = false; d.publish('plan'); d.start()
  } else if (change === 'broken') {
    d.overrides.timeline = { error: true }; d.publish()
    delete d.overrides.timeline; d.publish(); d.start()
  } else d.dispose()
  const result = await h.escalate()
  assert.equal(h.spawned.length, change === 'branch' ? 2 : 1)
  if (change !== 'branch') assert.match(result.detail, /Escalation withheld/)
})

for (const change of ['ordinary', 'branch', 'tree', 'active', 'pending', 'projection', 'withdrawn', 'switched', 'stop', 'idle']) {
  for (const first of ['input', 'control']) test(`queued unbound escalation: ${change}, ${first} first`, async t => {
    const d = driver(t)
    d.tree(); d.patch([active('T')])
    const h = await backgroundDeep(d)
    const enqueue = () => d.insert({ id: 'notice', source: { kind: 'user' } })
    if (first === 'input') enqueue()
    if (change === 'branch' || change === 'tree') {
      const target = change === 'tree' ? { kind: 'tree', tree: 'A' } : { kind: 'task', tree: 'A', task: 'T' }
      d.view.annotations.push({ id: 'pause', target, control: { action: 'pause', delivery: 'sending', outcome: null } })
      d.publish()
    } else if (change === 'active' || change === 'pending') {
      d.values.plan[change] = true; d.publish('plan')
    } else if (change === 'projection') {
      d.overrides.timeline = { error: true }; d.publish()
    } else if (change === 'withdrawn') {
      d.tools.delete('timeline_tasks'); d.publish()
    } else if (change === 'switched') d.tree('B')
    else if (change === 'stop') await d.stop('Stopped')
    else if (change === 'idle') d.end({ kind: 'completed' })
    if (first === 'control') enqueue()
    const result = await h.escalate()
    assert.equal(d.scope().revoked, true)
    assert.equal(d.scope().tree, null)
    const allowed = ['ordinary', 'branch', 'idle'].includes(change)
    assert.equal(h.spawned.length, allowed ? 2 : 1)
    if (allowed) assert.equal(result.result, 'verified')
    else assert.match(result.detail, /first findings\nEscalation withheld/)
    d.start()
    assert.equal(d.scope().tree, null)
  })
}

test('queued user input still fences a previously bound escalation', async t => {
  const d = driver(t)
  d.tree(); d.patch([active('T')])
  const h = await backgroundDeep(d, { timeline: { tree: 'A', tasks: ['T'] } })
  d.insert({ id: 'notice', source: { kind: 'user' } })
  assert.match((await h.escalate()).result, /first findings\nEscalation withheld/)
  assert.equal(h.spawned.length, 1)
})


test('a new contributor during an update requires fresh acceptance of the whole leaf', async t => {
  const h = mounted(t)
  await h.run({ ...item, timeline: ref('a') })
  const accept = h.beginUpdate()
  await h.run({ ...item, timeline: ref('a') })
  h.update(['a'], accept)
  assert.deepEqual(h.facts().review, ['a'])
  h.update(['a'])
  assert.deepEqual(h.facts().review, [])
})
