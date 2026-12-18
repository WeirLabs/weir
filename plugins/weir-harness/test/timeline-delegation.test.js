import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSpawnHarness } from './helpers/spawn-harness.js'
import { createDelegateTool } from '../src/delegate/tool.js'

const parent = { id: 'parent-session', session: { id: 'parent-session', header: {} } }
const ref = (...tasks) => ({ tree: 'T', tasks })
const item = { category: 'deep', prompt: 'TASK: investigate' }
const initialScope = () => ({ tree: 'T', epoch: {}, eligible: ['a','b'], paused: [], active: ['a'], blocked: [], done: [], revoked: false })

function harness(options = {}) {
  const scope = initialScope()
  const h = createSpawnHarness(options)
  h.deps.scopeFor = agent => agent === parent ? scope : undefined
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
  await new Promise(resolve => setImmediate(resolve))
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
  h.deps.lanes = () => ({ enabled: () => true, prepareBind: async () => ({ lane: { id: 'lane' }, spec: { laneId: 'lane' }, commit() {} }),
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

import { apply } from '../src/delegate/index.js'
import { createHandlerRecorder, createSpawnSurface } from './helpers/spawn-harness.js'

function mounted(t, options = {}) {
  const scope = initialScope()
  const { handlers, on } = createHandlerRecorder()
  const surface = createSpawnSurface({ handlers, onChild: child => {
    child.agent.session.id = child.id
    child.agent.status = 'running'
  }, ...options })
  const sent = [], registered = {}, services = {}, jobs = [], pending = [], listeners = new Set()
  surface.agentsById.set(parent.id, parent)
  services.agents = { ...surface.agents, list: () => [...surface.agentsById.values()] }
  services.weirTaskExecution = { scopeFor: agent => agent === parent ? scope : null,
    onScopeChange(listener) { listeners.add(listener); return () => listeners.delete(listener) } }
  services.jobs = { list: () => jobs, start(spec) {
    const id = `job-${jobs.length}`
    const job = { id, kind: spec.kind, owner: spec.owner, status: 'running' }
    jobs.push(job)
    pending.push(spec.run({ id, updateProgress() {} }).done.then(result => { job.status = result.status; return result }))
    return id
  } }
  const ctx = { on, get: name => services[name], reflect: { provide: (name, value) => { services[name] = value } },
    inject: ([key], install) => { if (services[key]) return install(services) },
    tools: { register: tool => { registered[tool.name] = tool } },
    llm: { listProviders: () => [], listModels: async () => [] }, systemPrompt: { section() {}, variable() {} },
    subagents: { ...surface.subagents, listDescendants: async () => [], sendMessage: async (_, id, text) => sent.push({ id, text }) },
    skills: {}, emit() {} }
  const dispose = apply(ctx)
  t.after(dispose)
  const evidence = services.weirSupervisionEvidence
  const call = (name, args) => registered[name].execute(args, { agent: parent })
  return { ...surface, services, sent, jobs, pending, scope, call, run: args => call('delegate', args),
    change: () => listeners.forEach(fn => fn(parent)), facts: () => evidence.tasksFor(parent, scope),
    update: ids => evidence.tasksUpdated(parent, scope, ids), evidence }
}

test('publication, not reservation, establishes ownership; all matching contributors must deliver', async t => {
  const one = Promise.withResolvers(), two = Promise.withResolvers()
  const h = mounted(t, { result: spec => spec.name === 'one' ? one.promise : two.promise })
  const running = h.run({ timeline: ref('a'), tasks: [{ ...item, name: 'one' }, { ...item, name: 'two' }] })
  const report = { stopReason: 'completed', output: [{ type: 'text', text: 'report' }] }
  await new Promise(resolve => setImmediate(resolve))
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
