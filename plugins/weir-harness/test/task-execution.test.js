import assert from 'node:assert/strict'
import test from 'node:test'
import { active, harness, todo } from './helpers/task-execution.js'
import { readStatusProbe } from '../src/status/bridge.js'
import { createTimelineEvidence } from '../src/delegate/timeline-evidence.js'

test('stopped Todo attribution retains neither counters nor a fallback to Timeline', async t => {
  const h = harness(t, { list: true })
  h.write(); await h.stop('waiting for permission')
  assert.equal(h.status().source, 'todo')
  assert.equal(h.status().todos, null)
  assert.equal(h.handoff().valid, false)
  h.tools.delete('todo_write'); h.handlers['tools/change']()
  assert.equal(h.status().source, null)
  h.start()
  assert.equal(h.status().source, 'timeline')
})

for (const policy of ['mode', 'disabled']) test(`${policy} permits accepted closure but never dispatches review`, async t => {
  const h = harness(t, { config: { enabled: policy === 'mode' } })
  if (policy === 'mode') h.services.weirModes = { todoDriverEnabledFor: () => false }
  h.event('step/start', {})
  h.tree(); h.patch([active('T')])
  assert.deepEqual(h.scope().eligible, ['T'])
  await h.boundary()
  assert.equal(h.status().reason, policy)
  const facts = h.services.weirSupervisionEvidence.tasksFor()
  h.services.weirSupervisionEvidence.tasksFor = () => facts
  facts.review.push('T')
  h.patch([{ id: 'T', status: 'done', done: [1, 1] }])
  await h.boundary(); h.end()
  assert.equal(h.status().unresolved, true)
  assert.equal(h.steers.length + h.timers.length, 0)
  facts.review.length = 0
  assert.equal(h.status().state, 'done')
  assert.equal(h.status().unresolved, false)
})

for (const enabled of [true, false]) test(`verified Timeline completion survives background bash (enabled=${enabled})`, async t => {
  const h = harness(t, { config: { enabled } })
  const jobs = []
  h.services.jobs.list = () => jobs
  const evidence = createTimelineEvidence({ get: key => h.services[key], on() {} }, h.api.scopeFor)
  t.after(evidence.dispose)
  h.services.weirSupervisionEvidence = evidence
  h.tree(); h.patch([active('T')])
  const job = { owner: h.agent.id, id: 'shell', kind: 'bash', status: 'running' }
  if (enabled) jobs.push(job)
  await h.boundary()
  assert.equal(h.steers.length, 0)
  assert.equal(h.status().unresolved, true)
  h.patch([{ id: 'T', note: 'verified', status: 'done', done: [1, 1] }])
  h.end({ kind: 'completed' })
  assert.equal(h.status().state, 'done')
  assert.equal(h.status().unresolved, false)
  jobs.splice(0, jobs.length, { ...job, kind: 'subagent' })
  assert.equal(h.status().unresolved, true)
  jobs.length = 0
  h.services.weirSupervisionEvidence = undefined
  assert.equal(h.status().unresolved, true)
})

test('both tools prefer Timeline; current Todo wins over history only until actual tree uptake', t => {
  const h = harness(t, { list: true })
  assert.equal(h.status().source, 'timeline')
  assert.equal(h.handoff().valid, true)
  h.tree(); h.patch([{ id: 'tests', status: 'pending' }])
  assert.deepEqual(h.scope().eligible, [])
  h.write()
  assert.deepEqual(h.handoff().task, { source: 'todo', todos: todo })
  h.patch([active('code')]); h.write()
  assert.deepEqual(h.scope().eligible, ['code', 'tests'])
  assert.equal(h.status().source, 'timeline')
  assert.equal(h.status().todos, null)
  assert.deepEqual(h.handoff().task, { source: 'timeline', tree: 'A', pending: ['tests'], active: ['code'], waiting: [], blocked: [] })
})

test('exact Agent, Session, retained revision and disposal govern all reads', t => {
  const a = harness(t), b = harness(t, { header: { agentPreset: 'weir-creative' } })
  a.tree(); a.patch([active('backend')]); b.tree(); b.patch([active('frontend')])
  assert.deepEqual(a.scope().eligible, ['backend'])
  assert.deepEqual(b.scope().eligible, ['frontend'])
  assert.equal(a.api.scopeFor(b.agent).revoked, true)
  assert.equal(readStatusProbe('todoDriver', { agent: b.agent, session: a.session, sessionId: a.agent.id }), null)
  a.services.agentPresets.serviceFor = () => b.api
  assert.equal(a.status(), null)
  assert.equal(a.handoff().valid, false)
  b.dispose()
  assert.equal(b.status(), null)
  assert.equal(b.scope().revoked, true)
  for (const header of [{ agentPreset: 'standard' }, { delegationDepth: 1 }, { origin: 'subagent' }]) {
    const foreign = harness(t, { header })
    assert.equal(foreign.status(), null)
    assert.equal(foreign.scope().revoked, true)
  }
})

test('reloaded or inherited tree, stale success, note-only and failed writes do not grant work', t => {
  const h = harness(t, { header: { parentSession: 'parent', delegationDepth: 0 } })
  h.tree(); h.patch([active('old'), active('other'), { id: 'tests' }])
  const original = h.scope().epoch
  h.start()
  assert.deepEqual(h.scope().eligible, [])
  h.patch([{ id: 'old', note: 'only text' }])
  h.patch([{ id: 'old', status: 'active', note: 'only text' }], { noReceipt: true })
  h.patch([{ id: 'old', status: 'active', note: 'failed' }], { failed: true })
  h.patch([{ id: 'old', status: 'active', note: 'stale' }], { beforeResult: () => h.start() })
  assert.deepEqual(h.scope().eligible, [])
  h.patch([{ id: 'old', status: 'active', note: 'current' }, { id: 'tests', status: 'pending', note: 'also requested' }])
  assert.notEqual(h.scope().epoch, original)
  assert.deepEqual(h.scope().eligible, ['old', 'tests'])
  const before = h.scope(); before.eligible.push('other')
  assert.deepEqual(h.scope().eligible, ['old', 'tests'])
  h.start('runtime')
  assert.equal(h.scope().epoch, before.epoch)
  h.start(); h.event('tool/call', { name: 'timeline_tasks', callId: 'ignored' })
  assert.equal(h.scope().tree, null)
  h.begin('timeline_tasks', { tasks: [active('old')] })
  h.patch([{ id: 'old', status: 'active', note: 'concurrent' }])
  assert.equal(h.scope().tree, null)
})

function control(h, action, root, delivery = 'accepted') {
  const record = { id: `n-${h.view.annotations.length}`, target: root ? { kind: 'task', task: root, tree: 'A' } : { kind: 'tree', tree: 'A' },
    control: { action, delivery, outcome: null } }
  h.view.annotations.push(record); h.publish()
  return record.control
}

test('decomposition inherits a leaf; movement and overlapping controls never broaden a grant', t => {
  const h = harness(t)
  h.tree(); h.patch([active('A1'), active('B'), active('outsider')]); h.start()
  h.patch([{ id: 'A1', status: 'active', note: 'this run' }, { id: 'B', status: 'active', note: 'this run' }])
  const { epoch } = h.scope(), observed = []
  const off = h.api.onScopeChange(agent => { assert.equal(agent, h.agent); observed.push(h.scope()) })
  h.patch([{ id: 'a', parent: 'A1' }, { id: 'b', parent: 'A1' }, { id: 'outsider', parent: 'A1' }, { id: 'old', parent: 'B', status: 'retired' }])
  assert.deepEqual(h.scope().eligible, ['B', 'a', 'b'])
  h.patch([{ id: 'a', parent: null }]); h.patch([{ id: 'a', parent: 'A1' }])
  assert.deepEqual(h.scope().eligible, ['B', 'b'])
  const pause = control(h, 'pause', 'A1', 'sending')
  assert.deepEqual(observed.at(-1).paused, ['b'])
  assert.equal(h.scope().epoch, epoch)
  off(); const count = observed.length
  pause.delivery = 'unknown'; pause.outcome = { status: 'answered' }; h.publish()
  assert.deepEqual(h.scope().eligible, ['B'])
  const wide = control(h, 'pause')
  assert.deepEqual(h.scope().eligible, [])
  h.patch([{ id: 'B', status: 'paused' }, { id: 'b', status: 'paused' }]); wide.outcome = { status: 'applied' }
  const resume = control(h, 'resume', 'B'); h.start()
  assert.equal(h.scope().tree, null)
  h.patch([{ id: 'B', status: 'active', note: 'requested' }, { id: 'b', status: 'active', note: 'not requested' }],
    { beforeResult: () => { resume.outcome = { status: 'applied' } } })
  wide.outcome = { status: 'answered' }; h.publish()
  assert.deepEqual(h.scope().eligible, ['B'])
  assert.equal(observed.length, count)
})

test('replacement drops residual Todo; changing back needs a fresh successful write', t => {
  const h = harness(t, { timeline: false, list: true })
  h.write()
  assert.deepEqual(h.status().todos, { total: 1, completed: 0 })
  const prev = h.handoff().epoch, def = h.tools.get('todo_write')
  h.tools.delete('todo_write'); h.handlers['tools/change']()
  h.tools.set('todo_write', def); h.handlers['tools/change']()
  assert.notEqual(h.handoff().epoch, prev)
  assert.equal(h.status().todos, null)
  h.event('step/start', { turn: 1, step: 2 })
  h.write(); assert.deepEqual(h.status().todos, { total: 1, completed: 0 })
  h.start('runtime'); assert.equal(h.status().todos, null)
})

for (const [label, mutate] of Object.entries({
  registration: h => { h.overrides.timeline = { registered: false } }, error: h => { h.overrides.timeline = { error: true } },
  stale: h => { h.overrides.timeline = { seq: 0 } }, version: h => { h.versions.timeline++ },
  structure: h => { h.view.trees[0].tasks[0].parent = 'missing' }, storage: h => { delete h.services.sessionPersistence },
  tool: h => { h.tools.delete('timeline_read') }, plan: h => { h.versions.plan++ },
  cycle: h => { h.view.trees[0].tasks[0].parent = 'a' },
})) test(`invalid ${label} is unknown, never a fallback or completion`, t => {
  const h = harness(t, { list: true }); h.tree(); h.patch([active('a')]); h.write()
  h.view.error = 'report failed'; h.overrides.todos = { error: true }
  assert.equal(h.status().state, 'active')
  mutate(h); h.publish()
  assert.equal(h.status().state, 'unknown')
  assert.equal(h.status().todos, null)
  assert.equal(h.handoff().valid, false)
  assert.deepEqual(h.scope().eligible, [])
})

function work(t, config) {
  const h = harness(t, { config })
  h.tree(); h.patch([{ ...active('a'), done: [2, 5] }, { id: 'tests', status: 'pending' }])
  h.step = async () => { h.agent.inbox.nextStep = []; await h.boundary() }
  return h
}

test('a bounded reminder lists complete eligible IDs even off page; notes, P0 and pulls do not unlock', async t => {
  const h = work(t)
  h.patch(Array.from({ length: 20 }, (_, i) => ({ ...active(`outside${i}`), priority: 'P0' })))
  h.start()
  const escaped = 'test</tag>\nother'
  h.patch([{ ...active('a'), note: 'resume' }, { id: escaped, status: 'pending', note: 'verified' }])
  await h.step()
  assert.equal(h.steers.length, 1)
  const prompt = h.steers[0].content[0].text
  assert.match(prompt, /timeline_pull.*timeline_read/)
  assert.match(prompt, /test\\u003ctag|test\\u003c\/tag/)
  assert.doesNotMatch(prompt, /outside|Private work|verified|<\/tag>/)
  h.patch([{ id: 'a', note: 'another note', priority: 'P0', weight: 7, done: [2, 6] }])
  h.begin('timeline_pull', { tree: 'unrelated' })({ content: '{}' })
  await h.step(); h.end()
  assert.equal(h.status().state, 'stalled')
  assert.equal(h.steers.length, 1); assert.equal(h.timers.length, 0)
})

test('semantic high water advances only once for same units and for fresh evidence', async t => {
  const h = work(t)
  const facts = h.services.weirSupervisionEvidence.tasksFor()
  h.services.weirSupervisionEvidence.tasksFor = () => facts
  await h.step()
  h.patch([{ id: 'a', done: [3, 5] }]); await h.step()
  assert.equal(h.steers.length, 2)
  facts.evidence = ['agent1:check:rev1']; await h.step()
  facts.evidence = ['agent1:check:rev2']; await h.step()
  assert.equal(h.steers.length, 4)
  h.patch([{ id: 'a', status: 'pending', done: [2, 5] }])
  h.patch([{ id: 'a', status: 'active', done: [3, 5] }]); await h.step()
  assert.equal(h.steers.length, 4); assert.equal(h.status().consecutive, 4)
  assert.equal(h.status().state, 'stalled')
})

test('dependency recheck and contradictory done require fresh matching evidence, not mere records', async t => {
  const h = work(t), facts = h.services.weirSupervisionEvidence.tasksFor()
  h.services.weirSupervisionEvidence.tasksFor = () => facts
  h.patch([{ id: 'a', status: 'blocked' }, { id: 'tests', status: 'done' }]); await h.step()
  assert.equal(h.status().state, 'blocked'); assert.equal(h.steers.length, 0)
  facts.evidence.push('dependency-1'); facts.recheck.push('a'); await h.step()
  assert.match(h.steers[0].content[0].text, /changed dependency/)
  await h.step(); assert.equal(h.steers.length, 1)
  facts.review.push('tests'); facts.evidence.push('failed-1'); await h.step()
  assert.match(h.steers[1].content[0].text, /Reconcile delivery/)
  assert.deepEqual(h.updates.at(-1)[2], ['a', 'tests'])
  h.patch([{ id: 'a', status: 'done' }]); facts.review = []; await h.step()
  assert.equal(h.status().state, 'done'); assert.equal(h.steers.length, 2)
})

test('yield to unbound children, then require affirmative independent work; idle residents do not wait', async t => {
  const h = work(t), facts = h.services.weirSupervisionEvidence.tasksFor()
  h.services.weirSupervisionEvidence.tasksFor = () => facts
  const child = { status: 'running', session: { header: { origin: 'subagent', parentSession: h.session.id } } }
  h.services.agents.set('worker', child)
  await h.step(); assert.equal(h.status().state, 'waiting')
  child.status = 'idle'; assert.equal(h.status().state, 'active')
  facts.waiting = ['a']; await h.step()
  assert.equal(h.steers.length, 0)
  assert.deepEqual(h.handoff().task.waiting, ['a'])
  facts.independent = ['tests']; await h.step()
  assert.match(h.steers[0].content[0].text, /"tasks":\["tests"\]/)
  facts.independent = []; await h.step(); assert.equal(h.status().state, 'waiting')
  assert.equal(h.status().consecutive, 1)
  facts.unknown = true; await h.step(); assert.equal(h.status().state, 'unknown')
  assert.equal(h.handoff().valid, false)
})

test('the review limit does not suppress provider retries or reset from errors', async t => {
  const h = work(t)
  await h.step(); h.agent.inbox.nextStep = []; h.end()
  assert.equal(h.timers[0].delay, 30000)
  h.timers[0].fire(); h.start('weir-todo-driver'); h.end()
  assert.equal(h.timers[1].delay, 60000)
  h.timers[1].fire(); h.start('weir-todo-driver'); h.patch([{ id: 'a', status: 'done' }]); await h.step()
  assert.equal(h.steers.length, 2)
  assert.equal(h.status().consecutive, 4)
})

for (const change of ['ABA', 'deleted', 'pause', 'replacement', 'detach', 'unload', 'new-turn', 'busy', 'new-agent']) {
  test(`a ${change} race cannot redirect a Timeline retry`, t => {
    const h = work(t)
    h.end(); assert.equal(h.status().retrying, true)
    if (change === 'ABA') {
      h.view.trees.push({ id: 'B', createdAt: 99, tasks: [] })
      for (const id of ['B', 'A']) { h.view.activeTreeId = id; h.publish() }
    } else if (change === 'deleted') {
      h.view.trees = []; h.view.activeTreeId = null; h.publish(); h.start(); h.tree(); h.publish()
    } else if (change === 'pause') control(h, 'pause')
    else if (change === 'replacement') { h.tools.set('timeline_tree', { name: 'timeline_tree' }); h.handlers['tools/change']() }
    else if (change === 'detach') h.handlers['agent/disposed']({ agent: h.agent })
    else if (change === 'unload') h.dispose()
    else if (change === 'new-turn') h.start('runtime')
    else if (change === 'busy') h.agent.status = 'running'
    else h.services.agents.set(h.agent.id, { ...h.agent })
    h.timers[0].fire()
    assert.equal(h.followups.length, 0)
    if (change !== 'busy' && change !== 'new-agent') assert.ok(h.timers[0].cancelled)
  })
}

test('control saved before user insertion: only applied and newly activated branch resumes', t => {
  const h = work(t)
  control(h, 'pause'); h.patch([{ id: 'a', status: 'paused' }, { id: 'tests', status: 'paused' }])
  const request = control(h, 'resume', 'tests')
  h.insert({ id: 'official', source: { kind: 'user' } }); h.start()
  h.patch([{ id: 'tests', status: 'active', note: 'resuming' }], { beforeResult: () => { request.outcome = { status: 'applied' } } })
  assert.deepEqual(h.scope().eligible, ['tests'])
})

test('blocked control, missing evidence, oversized references and async withdrawal never send', async t => {
  const h = work(t)
  const gate = Promise.withResolvers()
  h.services.weirCompactionCoordinator = { evaluateBoundary: () => gate.promise, blocksContinuation: () => false }
  const settling = h.step(), prior = h.handoff().epoch
  control(h, 'pause'); gate.resolve(); await settling
  assert.notEqual(h.handoff().epoch, prior)
  assert.equal(h.status().state, 'paused'); assert.equal(h.handoff().valid, false)
  assert.equal(h.steers.length, 0)
  h.start(); h.tree('B'); h.patch(Array.from({ length: 64 }, (_, i) => active('task'.repeat(12) + i)))
  await h.step(); assert.equal(h.status().reason, 'range')
  delete h.services.weirSupervisionEvidence
  h.end(); assert.equal(h.steers.length + h.timers.length, 0)
})

test('switch to a new tree through a successful start; later Todo writes cannot reclaim it', t => {
  const h = harness(t, { list: true })
  h.tree(); h.patch([active('x')]); h.tree('B'); h.patch([active('y')]); h.write()
  assert.deepEqual(h.scope().eligible, ['y'])
  assert.equal(h.status().source, 'timeline')
})

test('a prior targeted dependency read spends the recheck, a read of another tree does not', async t => {
  for (const tree of ['A', 'elsewhere']) {
    const h = work(t)
    const facts = h.services.weirSupervisionEvidence.tasksFor()
    h.services.weirSupervisionEvidence.tasksFor = () => facts
    h.patch([{ id: 'a', status: 'blocked' }, { id: 'tests', status: 'done' }])
    facts.evidence.push('release:1'); facts.recheck.push('a')
    h.begin('timeline_read', { tree, task: 'a' })({ content: JSON.stringify({ tree: { id: tree }, task: { id: 'a', status: 'blocked' } }) })
    await h.step()
    assert.equal(h.steers.length, tree === 'A' ? 0 : 1)
  }
})

test('same call ID replay cannot acquire an old active leaf; no new evidence, no integration acknowledgement', t => {
  const h = work(t)
  h.start()
  const args = { tasks: [{ id: 'a', status: 'active', note: 'new note' }] }
  const exec = { agent: h.agent, callId: 'call-2', rootCallId: 'call-2', name: 'timeline_tasks', token: {},
    signal: new AbortController().signal, definition: h.tools.get('timeline_tasks'), arguments: args }
  h.handlers['tools/pre-execute'](exec, () => Promise.resolve())
  const prior = h.updates.length
  h.handlers['tools/result'](exec, { isError: false, value: { content: '{"tree":"A"}', receipt: { version: 1, tree: 'A', at: 2 } } })
  assert.equal(h.updates.length, prior); assert.equal(h.scope().tree, null)
})

test('a failed uptake cannot become part of a later successful decomposition', t => {
  const h = harness(t); h.tree()
  h.patch([active('failed')], { failed: true })
  h.patch([active('new')])
  assert.deepEqual(h.scope().eligible, ['new'])
})

test('a disabled driver still exposes delegation constraints and allows ordinary handoff', async t => {
  const h = work(t, { enabled: false })
  const first = h.handoff()
  assert.ok(first.valid)
  h.services.weirCompactionCoordinator = { blocksContinuation: () => true, evaluateBoundary() {} }
  assert.equal(h.handoff().epoch, first.epoch)
  control(h, 'pause', 'tests')
  assert.deepEqual(h.scope().eligible, ['a'])
  assert.notEqual(h.handoff().epoch, first.epoch)
  await h.step(); h.end()
  assert.equal(h.status().state, 'disabled'); assert.equal(h.steers.length + h.timers.length, 0)
  const ordinary = harness(t, { timeline: false })
  assert.equal(ordinary.handoff().valid, true)
  assert.equal(ordinary.handoff().task, null)
})

test('neither stale direct user input nor an already scheduled callback can survive agent replacement', async t => {
  const h = work(t), before = h.handoff()
  const gate = Promise.withResolvers()
  h.services.weirCompactionCoordinator = { blocksContinuation: () => false, evaluateBoundary: () => gate.promise }
  const closing = h.step()
  h.insert({ id: 'q', source: { kind: 'user' } })
  gate.resolve(); await closing
  assert.notEqual(h.handoff().epoch, before.epoch); assert.equal(h.steers.length, 0)
  h.start(); assert.equal(h.scope().tree, null)
  h.patch([{ id: 'a', status: 'active', note: 'fresh work' }]); h.end()
  const next = { ...h.agent, session: { ...h.session } }
  h.services.agents.set(next.id, next); h.handlers['agent/created']({ agent: next })
  assert.equal(h.api.scopeFor(next).tree, null)
  h.timers[0].fire(); assert.equal(h.followups.length, 0)
})

test('observing a transient source loss cannot mutate execution or call a coordinator', t => {
  const h = work(t)
  let calls = 0
  h.services.weirCompactionCoordinator = { blocksContinuation: () => { calls++; return false } }
  const epoch = h.scope().epoch
  h.status(); assert.equal(calls, 0)
  h.end(); assert.equal(h.timers.length, 1)
  const def = h.tools.get('timeline_read'); h.tools.delete('timeline_read')
  assert.equal(h.status().state, 'unknown')
  assert.equal(h.timers[0].cancelled, undefined)
  h.tools.set('timeline_read', def)
  assert.equal(h.scope().epoch, epoch)
})

test('old model steps cannot take up a plan after policy denial and restoration', t => {
  const h = harness(t)
  h.tree(); h.event('step/start', { turn: 1, step: 2 })
  h.services.weirModes = { todoDriverEnabledFor: () => false }; h.publish('weirMode')
  delete h.services.weirModes; h.publish('weirMode')
  h.patch([active('stale')]); assert.deepEqual(h.scope().eligible, [])
  h.event('step/start', { turn: 1, step: 3 }); h.patch([active('fresh')])
  assert.deepEqual(h.scope().eligible, ['fresh'])
})

test('a model request delayed across input supersession cannot restore the old target', async t => {
  const h = work(t)
  const finish = h.begin('timeline_tasks', { tasks: [{ ...active('tests'), note: 'older' }] })
  h.insert({ id: 'new', source: { kind: 'user' } }); h.start()
  finish({ receipt: { version: 1, tree: 'A', at: 2 }, content: '{"tree":"A"}' })
  await h.step(); h.end(); assert.equal(h.steers.length + h.timers.length, 0)
})

test('temporary activity restriction and session release both revoke outstanding reservations', t => {
  for (const cause of ['approval', 'session', 'question']) {
    const h = work(t); h.end()
    if (cause === 'session') h.handlers['session/disposed']?.(h.session)
    if (cause === 'approval') h.event('approval/asked', { id: 1 })
    if (cause === 'question') { h.values.userQuestions.active.push({ state: 'open' }); h.publish('userQuestions') }
    assert.equal(h.timers[0].cancelled, true, cause)
    h.timers[0].fire(); assert.equal(h.followups.length, 0)
  }
})

for (const mirror of [false, true]) test(`selection after creation binds only the ${mirror ? 'empty preset Host mirror' : 'owning preset revision'}`, t => {
  const h = harness(t, { header: { agentPreset: 'standard' }, timeline: false, list: true })
  assert.equal(h.status(), null)
  const registry = h.services.agentPresets
  registry.composedPreset = () => 'weir'
  registry.inspectCompositions = () => [{ id: 'weir', modules: mirror ? [] : [{ moduleName: 'weir-harness/todo-driver' }] }]
  registry.serviceFor = () => mirror ? undefined : h.api
  h.handlers['agent-preset/selected']?.(h.agent.id, 'weir')
  h.start(); h.write()
  assert.deepEqual(h.handoff().task, { source: 'todo', todos: todo })
  assert.equal(h.status().state, 'active')
  registry.serviceFor = () => ({})
  assert.equal(h.status(), null)
  registry.serviceFor = () => undefined
  registry.inspectCompositions = () => [{ id: 'weir', modules: [{ moduleName: 'foreign' }] }]
  assert.equal(h.handoff().valid, false)
})

test('a live child may compact locally but cannot borrow a plan or run the driver', async t => {
  const h = harness(t, { header: { origin: 'subagent', delegationDepth: 1, parentSession: 'p' } })
  h.tree(); h.patch([active('inherited')]); await h.boundary()
  const card = h.handoff()
  assert.ok(card.valid && card.epoch)
  assert.equal(card.task, null)
  assert.equal(h.handoff().epoch, card.epoch)
  assert.equal(h.scope().tree, null)
  assert.equal(h.status(), null)
  assert.equal(h.steers.length, 0)
  h.services.agentPresets.serviceFor = () => ({})
  assert.equal(h.handoff().valid, false)
  h.services.agentPresets.serviceFor = () => h.api
  h.handlers['agent/disposed']({ agent: h.agent })
  assert.equal(h.handoff().valid, false)
})

test('pause saved before user message stays observable after successful write without inheriting a grant', async t => {
  const h = work(t)
  const pause = control(h, 'pause', null, 'sending')
  h.insert({ id: 'official', source: { kind: 'user' } }); h.start()
  h.patch([{ id: 'a', status: 'paused' }, { id: 'tests', status: 'paused' }], {
    beforeResult: () => { pause.outcome = { status: 'applied' } },
  })
  assert.equal(h.status().state, 'paused')
  assert.equal(h.scope().tree, null)
  assert.equal(h.handoff().valid, false)
  pause.delivery = 'accepted'; h.publish(); await h.step(); h.end({ kind: 'completed' })
  assert.equal(h.status().unresolved, true)
  assert.equal(h.status().reason, 'pause')
  assert.equal(h.steers.length, 0)
  h.start(); h.begin('timeline_pull', {})({ content: '{}' })
  assert.equal(h.status().state, 'idle')
  assert.equal(h.status().unresolved, false)
})

for (const race of ['accepted', 'unknown', 'input', 'pause', 'old', 'replaced', 'moved']) {
  test(`targeted resume applied before delivery: ${race}`, async t => {
    const h = work(t)
    control(h, 'pause'); h.patch([{ id: 'a', status: 'paused' }, { id: 'tests', status: 'paused' }])
    const request = control(h, 'resume', 'tests', 'sending')
    h.insert({ id: 'official', source: { kind: 'user' } }); h.start()
    if (race === 'old') { request.outcome = { status: 'applied' }; h.publish() }
    h.patch([{ id: 'tests', status: 'active', note: 'resume' }], {
      beforeResult: () => { request.outcome = { status: 'applied' } },
    })
    assert.deepEqual(h.scope().eligible, [])
    if (race === 'input') h.start()
    if (race === 'pause') control(h, 'pause')
    if (race === 'unknown') { request.delivery = 'unknown'; h.publish() }
    if (race === 'replaced') { h.tools.set('timeline_tasks', {}); h.handlers['tools/change']() }
    if (race === 'moved') { h.patch([{ id: 'tests', parent: 'a' }]); h.patch([{ id: 'tests', parent: null }]) }
    request.delivery = 'accepted'; h.publish()
    assert.deepEqual(h.scope().eligible, race === 'accepted' ? ['tests'] : [])
    await h.step()
    assert.equal(h.steers.length, race === 'accepted' ? 1 : 0)
  })
}

for (const kind of ['unrelated-notice', 'weir-todo-driver', 'weir-context-guard', 'tool-jobs', 'subagent-settled']) {
  test(`a ${kind} label alone cannot inherit a previous turn's tree`, async t => {
    const h = work(t)
    h.end({ kind: 'completed' }); h.start(kind)
    assert.equal(h.handoff().task, null)
    h.patch([{ id: 'unexpected', parent: 'a' }]); await h.step(); h.end()
    assert.equal(h.steers.length + h.timers.length, 0)
    assert.equal(h.status().consecutive, 0)
    assert.equal(h.scope().eligible.includes('unexpected'), false)
  })
}

test('unrelated runtime input neither steers nor retries the existing active tree', async t => {
  const h = work(t)
  h.end({ kind: 'completed' }); h.start('unrelated-notice'); await h.boundary()
  assert.equal(h.steers.length, 0)
  h.end(); assert.equal(h.timers.length, 0)
})

test('a confirmed local compaction or a fresh scoped settlement may continue the same grant', async t => {
  for (const kind of ['weir-context-guard', 'subagent-settled', 'tool-jobs']) {
    const h = work(t), { epoch } = h.scope(), facts = h.services.weirSupervisionEvidence.tasksFor()
    h.services.weirSupervisionEvidence.tasksFor = () => facts
    h.end({ kind: 'completed' })
    if (kind === 'weir-context-guard') {
      h.event('compaction/start', { compactionId: 'c' }); h.event('compaction/end', { compactionId: 'c' })
    } else facts.evidence = ['delivery-1']
    h.insert({ id: 'verified', source: { kind } }); h.start(kind)
    await h.step()
    assert.equal(h.scope().epoch, epoch)
    assert.equal(h.steers.length, 1, kind)
    h.end({ kind: 'completed' }); h.start(kind); h.end()
    assert.equal(h.timers.length, 0)
  }
})

test('only a successful same-input new-tree writer may extend the grant at top level', async t => {
  const h = work(t)
  h.patch([{ id: 'verify', status: 'pending' }])
  h.patch([{ id: 'failed', status: 'pending' }], { failed: true })
  h.patch([{ id: 'failed', parent: 'a' }])
  h.patch([{ id: 'a', status: 'done' }, { id: 'tests', status: 'done' }])
  assert.deepEqual(h.scope().eligible, ['verify'])
  await h.step(); assert.match(h.steers[0].content[0].text, /"tasks":\["verify"\]/)
  h.start(); h.patch([{ id: 'verify', status: 'active', note: 'current' }])
  h.patch([{ id: 'extra', status: 'pending' }])
  assert.deepEqual(h.scope().eligible, ['verify'])
  h.patch([{ id: 'late', status: 'pending' }], { beforeResult: () => h.start() })
  assert.deepEqual(h.scope().eligible, [])
})

test('sidebar reads never index unselected plans and always recheck a same-cursor registration', t => {
  const h = work(t)
  const projection = h.services.sessionProjections, original = projection.getProjections
  let visits = 0
  projection.getProjections = (session, keys) => {
    const snapshot = original(session, keys)
    snapshot.values.timeline.trees.push({ id: 'history', createdAt: 12, get tasks() { visits++; return [] } })
    return snapshot
  }
  for (let i = 0; i < 3; i++) assert.equal(h.status().state, 'active')
  assert.equal(visits, 0)
  h.overrides.timeline = { registered: false }
  assert.equal(h.status().state, 'unknown')
})

test('a paused assignment remains paused when a settlement notice supplies no fresh delivery', async t => {
  const h = work(t)
  h.end({ kind: 'completed' }); h.start('subagent-settled')
  control(h, 'pause', null, 'sending'); await h.step()
  assert.equal(h.status().state, 'paused')
  assert.equal(h.status().unresolved, true)
  assert.equal(h.steers.length, 0)
})

for (const delivery of ['unknown', 'answered', 'sending']) test(`fresh tree pause outlives grant but not subsequent questions: ${delivery}`, async t => {
  const h = work(t)
  h.end()
  const insert = () => h.insert({ id: 'official', source: { kind: 'user' } })
  if (delivery === 'unknown') insert()
  const pause = control(h, 'pause', null, 'sending')
  if (delivery !== 'unknown') insert()
  h.start()
  pause.delivery = delivery === 'answered' ? 'accepted' : delivery
  if (delivery === 'answered') pause.outcome = { status: 'answered' }
  h.publish(); await h.step(); h.end({ kind: 'completed' })
  assert.equal(h.scope().tree, null)
  assert.equal(h.status().state, 'paused')
  assert.equal(h.status().unresolved, true)
  assert.equal(h.handoff().valid, false)
  h.timers[0].fire()
  assert.equal(h.followups.length + h.steers.length, 0)
  h.start(); await h.step(); h.end({ kind: 'completed' })
  assert.equal(h.status().unresolved, false)
})

test('a concurrent done write cannot conceal a tree pause', t => {
  const h = harness(t)
  h.tree(); h.patch([active('T')])
  h.patch([{ id: 'T', status: 'done', done: [1, 1] }], { beforeResult: () => control(h, 'pause') })
  assert.equal(h.status().state, 'paused')
  assert.equal(h.status().unresolved, true)
  assert.equal(h.handoff().valid, false)
})

for (const target of ['inside', 'outside']) test(`reply-only pause checks the granted leaves: ${target}`, async t => {
  const h = harness(t)
  h.tree(); h.patch([active('inside'), active('outside')]); h.start()
  h.patch([{ id: 'inside', status: 'active', note: 'only this leaf' }])
  assert.deepEqual(h.scope().eligible, ['inside'])
  h.end({ kind: 'completed' })
  const pause = control(h, 'pause', target, 'sending')
  h.insert({ id: 'control', source: { kind: 'user' } }); h.start()
  pause.delivery = 'unknown'; pause.outcome = { status: 'answered' }; h.publish()
  await h.boundary(); h.end({ kind: 'completed' })
  assert.equal(h.status().state, target === 'inside' ? 'paused' : 'idle')
  assert.equal(h.scope().tree, null)
  assert.equal(h.steers.length + h.followups.length, 0)
})
