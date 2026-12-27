import assert from 'node:assert/strict'
import test from 'node:test'
import { active, harness } from './helpers/task-execution.js'
import { createSpawnHarness } from './helpers/spawn-harness.js'
import { createTimelineEvidence } from '../src/delegate/timeline-evidence.js'
import { createGroupCoordinator } from '../src/delegate/group-coordinator.js'
import { createDelegateTool } from '../src/delegate/tool.js'

const item = { category: 'deep', prompt: 'TASK: verify' }
const ref = (...tasks) => ({ tree: 'T', tasks })
const bound = (...ids) => ({ ...item, timeline: ref(...ids) })
const take = id => ({ id, status: 'active', note: 'requested' })
const completed = { kind: 'completed' }

function setup(t, config, uptake = [take('a')]) {
  const d = harness(t, { config, header: { cwd: '/repo' } })
  const h = createSpawnHarness()
  h.deps.execution = () => d.api
  const events = {}, guards = [], contexts = []
  const evidence = createTimelineEvidence({ get: key => d.services[key],
    inject: (_, install) => install(d.services), on(name, fn) { events[name] = fn },
    systemPrompt: { context(def) { contexts.push(def) } }, tools: { guard(fn) { guards.push(fn) } },
  }, h.deps.execution)
  t.after(evidence.observe({ hold() {}, statusFor() {} }))
  t.after(evidence.dispose)
  d.services.weirSupervisionEvidence = h.deps.timeline = evidence
  const tool = createDelegateTool(h.deps)
  d.tools.set('delegate', tool)
  const run = (args, toolStep = d.stepForCall()) => tool.execute(args, { agent: d.agent, toolStep })
  d.tree('T')
  d.patch([{ id: 'group' }, { id: 'a', parent: 'group' }, { id: 'b' }, { id: 'other' }])
  d.end(completed); d.start()
  if (uptake) {
    d.patch(uptake)
    assert.deepEqual(d.scope().eligible, ['a'])
  }
  return { ...h, ...d, run, guards, events, evidence, delivery: () => contexts[0].text({ agent: d.agent }) }
}

function shellWake(h, kind = 'bash') {
  const job = { owner: h.agent.id, id: 'shell-test', kind, status: 'running' }
  h.services.jobs.list = () => [job]
  h.jobEvent({ type: 'registered', job })
  h.end(completed)
  job.status = 'completed'
  h.jobEvent({ type: 'settled', job, cause: 'producer', awaited: false })
  h.insert({ id: 'shell-wake', source: { kind: 'tool-jobs', form: 'notice' } })
  h.start('tool-jobs')
}

for (const scenario of ['follow-up', 'top-level', 'sibling', 'later uptake', 'shell wake']) {
  test(`dispatch without another automatic grant: ${scenario}`, async t => {
    const h = setup(t)
    let extra = 'new'
    if (scenario === 'follow-up') {
      h.start(); h.patch([{ ...take('a'), note: 'batch' }, take('b')])
      assert.deepEqual(h.scope().eligible, ['a', 'b'])
      h.end(completed); h.insert({ id: 'more', source: { kind: 'user' } }); h.start()
      extra = 'b'
    } else if (scenario === 'later uptake') {
      h.patch([take('b')]); extra = 'b'
    } else {
      if (scenario === 'shell wake') shellWake(h)
      const batch = scenario === 'sibling' ? Array.from({ length: 6 }, (_, i) => ({ id: `off-${i}` })) : []
      h.patch([...batch, { ...active(extra), parent: scenario === 'sibling' ? 'group' : null }])
    }
    const expected = scenario === 'follow-up' ? [] : ['a']
    assert.deepEqual(h.scope().eligible, expected)
    const result = await h.run({ timeline: ref('a'), tasks: [item, bound(extra)] }).catch(error => {
      t.diagnostic(`starts=${h.spawned.length}`); throw error
    })
    assert.deepEqual(result.results.map(r => r.status), ['completed', 'completed'])
    assert.equal(h.spawned.length, 2)
    for (const [i, id] of ['a', extra].entries()) {
      const spec = h.spawned.find(s => s.childId === result.results[i].id)
      assert.ok(spec.prompt[1].text.includes(JSON.stringify(ref(id))))
    }
    assert.deepEqual(h.scope().eligible, expected)
    if (scenario === 'follow-up' || scenario === 'shell wake') {
      assert.equal(h.handoff().task, null)
      await h.boundary(); h.end()
      assert.equal(h.steers.length + h.timers.length, 0)
    }
  })
}

test('a query, a note and an unrelated wake do not take up work', async t => {
  const h = setup(t)
  h.start(); h.begin('timeline_pull', {})({ content: '{"tree":{"id":"T"}}' })
  h.patch([{ id: 'a', note: 'information' }]); await h.boundary(); h.end()
  h.start('tool-jobs'); h.patch([active('new')]); await h.boundary()
  await assert.rejects(h.run(bound('new')), { code: 'DELEGATE_INVALID_ARGUMENTS' })
  h.end()
  assert.equal(h.steers.length + h.timers.length + h.children.length, 0)
  assert.equal(h.handoff().task, null)
})

for (const race of ['failed', 'missing', 'late', 'conflict', 'stop']) test(`reject unsupported increments: ${race}`, async t => {
  const h = setup(t)
  if (race === 'conflict') h.begin('timeline_tasks', { tasks: [active('other')] })
  h.patch([active('new')], { failed: race === 'failed', noReceipt: race === 'missing', beforeResult: () => {
    if (race === 'late') h.start()
  } })
  if (race === 'stop') { await h.stop('blocked'); h.start() }
  await assert.rejects(h.run(bound('new')), { code: 'DELEGATE_INVALID_ARGUMENTS' })
  assert.equal(h.children.length, 0)
})

for (const enabled of [true, false]) test(`all dispatch-only contributions gate notification but not continuation, enabled=${enabled}`, async t => {
  const h = setup(t, { enabled })
  h.start()
  await h.run({ tasks: [bound('a'), bound('a'), item] })
  assert.equal(h.children.length, 3)
  assert.equal(h.status().unresolved, true)
  assert.match(h.delivery(), /child-1/)
  assert.match(h.delivery(), /child-2/)
  assert.doesNotMatch(h.delivery(), /child-3/)
  h.patch([{ id: 'other', note: 'unrelated' }])
  assert.equal(h.status().unresolved, true)
  assert.equal(h.handoff().task, null)
  await h.boundary()
  h.patch([{ id: 'a', status: 'done', note: 'verified' }])
  assert.equal(h.status().unresolved, false)
  h.end()
  assert.equal(h.steers.length + h.timers.length, 0)
})

test('mixed coverage: only matching leaves and deliveries reach automatic review', async t => {
  const h = setup(t)
  h.patch([active('c')]); await h.run({ tasks: [bound('a', 'c'), bound('c')] })
  assert.match(h.delivery(), /child-2/)
  h.patch([{ id: 'a', status: 'done' }])
  assert.equal(h.status().unresolved, true)
  await h.boundary(); h.end()
  assert.equal(h.steers.length + h.timers.length, 0)
  h.start('subagent-settled'); await h.boundary(); h.end()
  assert.equal(h.steers.length + h.timers.length, 0)
})

for (const stop of [false, true]) test(`repeated input after review stall, explicit stop=${stop}`, async t => {
  const h = setup(t)
  await h.boundary(); h.agent.inbox.nextStep = []; await h.boundary()
  assert.equal(h.status().state, 'stalled')
  await assert.rejects(h.run(bound('a')), /NO_LIVE_GOAL/)
  if (stop) await h.stop('blocked')
  for (const id of ['more', 'again']) {
    h.end(completed); h.insert({ id, source: { kind: 'user' } }); h.start()
    assert.deepEqual(h.scope().eligible, [])
    if (stop) await assert.rejects(h.run(bound('a')), /NO_LIVE_GOAL/)
    else await h.run(bound('a'))
  }
  assert.equal(h.children.length, stop ? 0 : 2)
})

function control(h, action, task, delivery = 'accepted') {
  const record = { id: `note-${h.view.annotations.length}`, target: { kind: task ? 'task' : 'tree', tree: 'T', task },
    control: { action, delivery, outcome: null } }
  h.view.annotations.push(record); h.publish()
  return record.control
}

test('branch continuation survives a follow-up but cannot admit a new root', async t => {
  const h = setup(t)
  control(h, 'pause', 'group'); h.patch([{ id: 'a', status: 'paused' }])
  const resume = control(h, 'resume', 'group', 'sending')
  h.start(); h.patch([take('a')], { beforeResult() { resume.outcome = { status: 'applied' } } })
  await assert.rejects(h.run(bound('a')), /CONTROL_PENDING/)
  resume.delivery = 'accepted'; h.publish()
  h.start(); h.patch([active('outside'), { ...active('inside'), parent: 'group' }])
  await assert.rejects(h.run({ tasks: [bound('inside'), bound('outside')] }), /tasks\[1\].*OUT_OF_SCOPE/)
  await h.run(bound('inside'))
  assert.equal(h.children.length, 1)
})

test('a branch pause blocks new and old leaves before status, not independent work', async t => {
  const h = setup(t)
  control(h, 'pause', 'group', 'sending')
  h.patch([active('outside'), { ...active('inside'), parent: 'group' }])
  await assert.rejects(h.run(bound('a', 'inside')), /tasks\[0\].*PAUSED[\s\S]*tasks\[1\].*PAUSED/)
  await h.run(bound('outside'))
  assert.equal(h.children.length, 1)
})

test('stale steps, query-only labels and shell wakes cannot take historical work', async t => {
  const h = setup(t), step = h.stepForCall()
  h.insert({ id: 'new', source: { kind: 'user' } })
  await assert.rejects(h.run(bound('a')), /STALE_REQUEST/)
  h.start(); await assert.rejects(h.run(bound('a'), step), /STALE_REQUEST/)
  h.start('tool-jobs'); h.patch([active('new')]); await assert.rejects(h.run(bound('new')), /STALE_REQUEST/)
  shellWake(h); h.patch([take('b')]); await assert.rejects(h.run(bound('b')), /OUT_OF_SCOPE/)
  assert.equal(h.children.length, 0)
})

for (const race of ['status', 'group', 'move', 'replace', 'input', 'plan', 'tool', 'projection']) {
  test(`recheck dispatch-only identity after transient ${race} during routing`, async t => {
    const h = setup(t)
    h.patch([{ ...active('c'), parent: 'group' }])
    const resolve = h.deps.resolveTarget
    h.deps.resolveTarget = async (...args) => {
      const mutate = (object, key, value, source) => {
        const before = object[key]
        object[key] = value; h.publish(source); object[key] = before; h.publish(source)
      }
      const entries = h.view.trees[0].tasks
      if (race === 'status') mutate(entries.at(-1), 'status', 'blocked')
      if (race === 'group') mutate(entries.find(row => row.id === 'b'), 'parent', 'c')
      if (race === 'move') mutate(entries[0], 'parent', 'other')
      if (race === 'replace') mutate(entries[0], 'createdAt', 777)
      if (race === 'input') h.start()
      if (race === 'plan') mutate(h.values.plan, 'pending', true, 'plan')
      if (race === 'projection') mutate(h.overrides, 'timeline', { registered: false })
      if (race === 'tool') {
        const def = h.tools.get('timeline_read')
        h.tools.delete('timeline_read'); h.handlers['tools/change']()
        h.tools.set('timeline_read', def); h.handlers['tools/change']()
      }
      return resolve(...args)
    }
    await assert.rejects(h.run(bound('c')), { code: 'TIMELINE_REVOKED' })
    assert.equal(h.children.length, 0)
  })
}

test('bounded indexed diagnostics distinguish tree, task, control and identity without data echo', async t => {
  const h = setup(t)
  h.patch([{ id: 'b', status: 'blocked' }, active('c')])
  h.view.trees[0].tasks.at(-1).createdAt++; h.publish()
  await assert.rejects(h.run({ ...item, timeline: { tree: 'PRIVATE', tasks: ['a'] } }), /timeline.tree: TREE_MISMATCH.*goal/)
  await assert.rejects(h.run(bound('PRIVATE', 'group', 'b', 'c', 'other')), error => {
    assert.equal(error.code, 'DELEGATE_INVALID_ARGUMENTS')
    assert.ok(error.message.length <= 1024)
    assert.doesNotMatch(error.message, /PRIVATE|Private work|other|OUT_OF_SCOPE/)
    assert.match(error.message, /Additional details omitted/)
    for (const [i, reason] of ['TASK_UNKNOWN', 'NOT_LEAF', 'NOT_RUNNABLE', 'IDENTITY_CHANGED'].entries()) {
      assert.ok(error.message.includes(`timeline.tasks[${i}]: ${reason}`))
    }
    return true
  })
  h.values.plan.pending = true; h.publish('plan')
  await assert.rejects(h.run(bound('a')), /timeline.tree: PLAN_RESTRICTED.*approval/)
  h.values.plan.pending = false; h.publish('plan')
  h.overrides.timeline = { error: true }; h.publish()
  await assert.rejects(h.run(bound('a')), /timeline.tree: SOURCE_UNAVAILABLE.*Wait/)
  assert.equal(h.children.length, 0)
})

test('native mixed timeline_read errors retain original content and add only fixed mode guidance', async t => {
  const h = harness(t)
  const original = Object.freeze({ type: 'text', text: 'Error: native' })
  const result = Object.freeze({ isError: true, error: { info: { name: 'TimelineError', code: 'TIMELINE_INVALID_ARGUMENT' } }, content: [original] })
  const accept = Object.freeze({ kind: 'accept', additionalContexts: [] })
  const mixed = Object.freeze({ tree: 'SECRET', task: 'SECRET', limit: 1, report: '', annotation: '' })
  const post = (args, overrides = {}, outcome = result, next = accept) => h.handlers['tools/post-execute']({
    agent: h.agent, name: 'timeline_read', arguments: args, definition: h.tools.get('timeline_read'),
    toolStep: h.stepForCall(), signal: new AbortController().signal, ...overrides,
  }, outcome, async () => next)
  for (const args of [mixed, { task: 'SECRET', limit: 1 }, { task: '', status: '' }, { report: '', tree: '' }, { annotation: '', report: '' }]) {
    const response = await post(args)
    assert.equal(response.kind, 'accept')
    assert.equal(response.additionalContexts, accept.additionalContexts)
    assert.equal(response.content[0], original)
    assert.equal(response.content.length, 2)
    assert.match(response.content[1].text, /task.*status.*limit.*report.*annotation/)
    assert.doesNotMatch(response.content[1].text, /SECRET/)
  }
  for (const args of [{ task: 'x', tree: 'T' }, { tree: 'T', status: 'active', limit: 1 }, { report: 'x' }, { annotation: '' }]) {
    assert.equal(await post(args), accept)
  }
  for (const next of [{ kind: 'block' }, { kind: 'accept', content: [] }, { kind: 'accept', value: {} }]) {
    assert.equal(await post(mixed, {}, result, next), next)
  }
  for (const overrides of [{ name: 'timeline_pull' }, { agent: { ...h.agent } }, { agent: harness(t, { header: { delegationDepth: 1 } }).agent },
    { signal: AbortSignal.abort() }, { definition: {} }]) assert.equal(await post(mixed, overrides), accept)
  for (const outcome of [{ isError: false }, { ...result, error: { info: { code: 'DENIED' } } }]) assert.equal(await post(mixed, {}, outcome), accept)
  assert.equal(h.steers.length + h.followups.length, 0)
})

test('a committed shell notice without uptake has no live goal', async t => {
  const h = setup(t)
  await h.stop('need approval'); h.start(); shellWake(h)
  await assert.rejects(h.run(bound('a')), /timeline.tree: NO_LIVE_GOAL/)
  assert.equal(h.children.length, 0)
})

test('dispatch-only continuable guard and replay survive automatic uptake but not new user input', async t => {
  const h = setup(t)
  h.start()
  await h.run({ ...bound('a'), mode: 'continuable' })
  const worker = h.children[0].agent
  const replay = () => h.evidence.authorizeReplay(worker, { parentId: h.agent.id, timeline: ref('a') })
  const guard = () => h.guards[0]({ agent: worker, name: 'write' })
  assert.equal(guard(), undefined)
  h.patch([take('b')]); assert.deepEqual(h.scope().eligible, ['b'])
  assert.equal(guard(), undefined)
  replay()
  await assert.rejects(h.run(bound('a')), /OUT_OF_SCOPE/)
  h.insert({ id: 'new', source: { kind: 'user' } }); h.start()
  assert.throws(replay, /revoked/)
  assert.match(guard(), /revoked/)
})

test('cold receipts and shifted identities cannot restore a supervised assignment', async t => {
  const h = setup(t)
  const receipt = { parentId: h.agent.id, timeline: ref('a'), lane: 'supervised' }
  const cold = createTimelineEvidence({ get: key => h.services[key], on() {} }, h.deps.execution, async () => receipt, assert.fail,
    parent => () => assert.equal(parent, h.agent))
  t.after(cold.dispose)
  assert.throws(() => cold.authorizeReplay({ id: 'old' }, receipt), /No live/)
  await assert.rejects(cold.prepareResume(h.agent, 'old', h.stepForCall(), undefined, () => true), /identity/)
  await h.run({ ...bound('a'), mode: 'continuable' })
  const { id } = h.children[0]
  h.patch([active('peer')])
  h.view.trees[0].tasks[0].createdAt++; h.publish()
  await assert.rejects(h.evidence.prepareResume(h.agent, id, h.stepForCall(), undefined, () => true), /IDENTITY_CHANGED/)
})

test('dispatch-only job requires a completed matching pull and a later successful update', async t => {
  const h = setup(t)
  h.start()
  const job = { id: 'job', kind: 'subagent', owner: h.agent.id, status: 'running' }
  let done
  h.services.jobs.list = () => [job]
  h.deps.jobs = { start(spec) { done = spec.run({ id: job.id, updateProgress() {} }).done; return job.id } }
  await h.run({ ...bound('a'), run_in_background: true })
  h.end(completed)
  job.status = (await done).status
  h.start('tool-jobs')
  await assert.rejects(h.run(bound('a')), /STALE_REQUEST/)
  h.patch([{ id: 'a', status: 'done' }])
  assert.equal(h.status().unresolved, true)
  const pull = () => h.events['tools/result']({ name: 'job_output', agent: h.agent, arguments: { job_id: job.id } },
    { isError: false, value: { job, text: 'verified' } })
  h.patch([{ id: 'a', note: 'before pull' }], { beforeResult: pull })
  assert.equal(h.status().unresolved, true)
  h.patch([{ id: 'a', note: 'rejected' }], { failed: true })
  assert.equal(h.status().unresolved, true)
  h.patch([{ id: 'a', note: 'verified' }])
  assert.equal(h.status().unresolved, false)
  await h.boundary(); h.end()
  assert.equal(h.steers.length + h.timers.length, 0)
})

test('a later admitted step accepts only the settled dispatch and grants no membership', async t => {
  const h = setup(t)
  h.start()
  const gate = Promise.withResolvers(), start = h.deps.subagents.startActivation
  h.deps.subagents.startActivation = async spec => ({ ...await start(spec), result: gate.promise })
  await h.run({ ...bound('a'), mode: 'continuable' })
  h.end(completed)
  gate.resolve({ stopReason: 'completed' }); await new Promise(resolve => setImmediate(resolve))
  h.start('subagent-settled')
  assert.match(h.delivery(), /child-1/)
  h.patch([take('b'), active('new')])
  h.patch([{ id: 'a', note: 'late' }], { beforeResult() { h.event('step/end', {}) } })
  h.assemble(); h.event('step/start', {})
  h.patch([{ id: 'a', note: 'late' }]) // no semantic change
  assert.equal(h.status().unresolved, true)
  await assert.rejects(h.run(bound('a')), /STALE_REQUEST/)
  h.patch([{ id: 'a', status: 'done' }])
  assert.equal(h.status().unresolved, false)
  assert.deepEqual(h.scope().eligible, [])
  assert.equal(h.handoff().task, null)
  await h.boundary(); h.end()
  assert.equal(h.steers.length + h.timers.length, 0)
  h.start(); await assert.rejects(h.run(bound('new')), /NO_LIVE_GOAL|OUT_OF_SCOPE/)
})

test('supervised settlement needs verified completion before a later matching update', async t => {
  const h = setup(t)
  const coordinator = createGroupCoordinator({ schedule() {}, onFact(fact) {
    if (fact.kind === 'settle') h.evidence.settle(h.agent, fact.childId, fact.status)
  } })
  t.after(coordinator.dispose)
  h.deps.coordinatorFor = () => coordinator
  h.start()
  const { members } = await h.run({ ...bound('a'), group: 'g' })
  h.end(completed); h.start('weir-delegate')
  h.patch([{ id: 'a', note: 'not ready' }])
  assert.equal(h.status().unresolved, true)
  coordinator.noteAssistantText(members[0].id, 'STATUS: completed\nREPORT: verified')
  h.patch([{ id: 'a', note: 'before settlement' }], { beforeResult() {
    void coordinator.onTurnEnd(members[0].id, completed)
  } })
  assert.equal(h.status().unresolved, true)
  h.patch([{ id: 'a', status: 'done' }])
  assert.equal(h.status().unresolved, false)
  assert.equal(h.handoff().task, null)
})

test('dispatch-only settlement cannot unlock an automatic reminder or retry on a new turn', async t => {
  const h = setup(t)
  h.patch([active('c')]); await h.boundary(); h.agent.inbox.nextStep = []
  const gate = Promise.withResolvers()
  const pending = h.deps.subagents.startActivation
  h.deps.subagents.startActivation = async spec => ({ ...await pending(spec), result: gate.promise })
  await h.run({ ...bound('c'), mode: 'continuable' })
  h.end(completed)
  gate.resolve({ stopReason: 'completed' }); await new Promise(resolve => setImmediate(resolve))
  h.start('subagent-settled')
  assert.equal(h.handoff().task, null)
  await h.boundary(); h.end()
  assert.equal(h.steers.length, 1)
  assert.equal(h.status().consecutive, 1)
  assert.equal(h.timers.length, 0)
})

test('closed work cannot revive through a later active projection', async t => {
  const h = setup(t)
  h.patch([{ id: 'a', status: 'done' }]); h.end(completed); h.start()
  h.view.trees[0].tasks[1].status = 'active'; h.publish()
  await assert.rejects(h.run(bound('a')), /timeline.tree: NO_LIVE_GOAL/)
})

test('stale native controls cannot be erased to release a paused goal on follow-up', async t => {
  const h = setup(t)
  control(h, 'pause', 'group'); h.start()
  h.view.annotations = []; h.publish()
  await assert.rejects(h.run(bound('a')), /NO_LIVE_GOAL|SOURCE_UNAVAILABLE/)
  assert.equal(h.children.length, 0)
})

test('a directed leaf cannot be bypassed by a fresh automatic uptake or a new root', async t => {
  const h = setup(t)
  control(h, 'pause', 'a'); h.patch([{ id: 'a', status: 'paused' }])
  const resume = control(h, 'resume', 'a')
  h.start(); h.patch([take('a')], { beforeResult() { resume.outcome = { status: 'applied' } } })
  h.start(); h.patch([take('b')]); h.patch([active('outside')])
  assert.deepEqual(h.scope().eligible, [])
  await assert.rejects(h.run(bound('outside')), /OUT_OF_SCOPE/)
  assert.equal(h.children.length, 0)
})

test('new work below a directed leaf stays within the original path', async t => {
  const h = setup(t)
  control(h, 'pause', 'a'); h.patch([{ id: 'a', status: 'paused' }])
  const resume = control(h, 'resume', 'a')
  h.start(); h.patch([take('a')], { beforeResult() { resume.outcome = { status: 'applied' } } })
  h.patch([{ ...active('inside'), parent: 'a' }, { ...active('outside'), parent: 'group' }])
  await assert.rejects(h.run(bound('outside')), /OUT_OF_SCOPE/)
  await h.run(bound('inside'))
  assert.equal(h.children.length, 1)
})

for (const fault of ['status', 'replay', 'parent', 'cancel', 'token', 'step']) {
  test(`no incremental ownership from conflicting ${fault} receipt`, async t => {
    const h = setup(t)
    const callId = fault === 'replay' ? 'call-3' : 'synthetic'
    const args = { tasks: [{ ...active('new'), parent: 'group' }] }
    const exec = { agent: h.agent, name: 'timeline_tasks', arguments: args, toolStep: h.stepForCall(),
      token: Symbol(), callId, rootCallId: callId, definition: h.tools.get('timeline_tasks'), signal: new AbortController().signal }
    h.handlers['tools/pre-execute'](exec, () => {})
    h.view.trees[0].tasks.push({ ...args.tasks[0], status: fault === 'status' ? 'pending' : 'active', parent: fault === 'parent' ? null : 'group',
      done: [0, 1], note: '', createdAt: 4, updatedAt: 4 })
    h.view.trees[0].lastTaskUpdate = 4; h.publish()
    if (fault === 'cancel') exec.signal = AbortSignal.abort()
    if (fault === 'token') exec.token = Symbol()
    if (fault === 'step') { h.event('step/end', {}); h.assemble(); h.event('step/start', {}) }
    h.handlers['tools/result'](exec, { isError: false, value: { content: '{"tree":"T"}', receipt: { tree: 'T', at: 4, previousAt: 3, version: 1 } } })
    await assert.rejects(h.run(bound('new')), /OUT_OF_SCOPE/)
    assert.equal(h.children.length, 0)
  })
}

test('a shell notice label cannot be reused after an unrelated turn', async t => {
  const h = setup(t)
  const job = { owner: h.agent.id, id: 'bash-test', kind: 'bash', status: 'running' }
  h.jobEvent({ type: 'registered', job })
  h.jobEvent({ type: 'settled', job: { ...job, status: 'completed' }, cause: 'producer', awaited: false })
  h.end(completed); h.start('unrelated'); h.end(completed)
  h.insert({ id: 'late', source: { kind: 'tool-jobs', form: 'notice' } }); h.start('tool-jobs')
  h.patch([active('new')]); await assert.rejects(h.run(bound('new')), /STALE_REQUEST/)
})


test('a direct replacement input does not authorize the previous tool step', async t => {
  const h = setup(t)
  h.event('user/message', { id: 'replacement', source: { kind: 'user' } })
  h.patch([active('new')])
  await assert.rejects(h.run(bound('a')), /STALE_REQUEST/)
  h.assemble(); h.event('step/start', {})
  await assert.rejects(h.run(bound('new')), /OUT_OF_SCOPE/)
  await h.run(bound('a'))
})

test('a replaced main agent cannot recover its own stale credentials after an ABA', async t => {
  const h = setup(t)
  const next = { ...h.agent, session: { ...h.session } }
  h.services.agents.set(next.id, next); h.handlers['agent/created']({ agent: next })
  h.services.agents.set(h.agent.id, h.agent)
  await assert.rejects(h.run(bound('a')), /SOURCE_UNAVAILABLE|NO_LIVE_GOAL/)
  assert.equal(h.children.length, 0)
})

test('an older async writer check cannot replace a newer rejected revision', async t => {
  const h = setup(t)
  h.start()
  const probe = Promise.withResolvers()
  const ledger = { state: 'landable', verification: 'passed', tree: 'rev' }
  const lanes = { enabled: () => true,
    prepareBind: async () => ({ lane: { id: 'lane' }, spec: { laneId: 'lane', lanePath: '/lane', scope: null, readOnly: false, current: () => true }, commit(id) { ledger.child = id } }),
    childSettled: async () => null, deliveryFor: () => ledger, probeDelivery: () => probe.promise }
  h.deps.lanes = () => lanes
  h.services.weirWorktreeLanes = lanes
  await h.run({ ...bound('a'), worktree: 'lane' })
  const verify = () => h.events['agent/turn-stopping']({ agent: h.agent })
  const stale = verify()
  lanes.probeDelivery = async () => ({ ...ledger, state: 'stale' })
  await verify(); probe.resolve(ledger); await stale
  h.patch([{ id: 'a', status: 'done' }]); assert.equal(h.status().unresolved, true)
  assert.match(h.delivery(), /stale/)
  lanes.probeDelivery = async () => ledger
  await verify()
  h.patch([{ id: 'a', note: 'previous revision' }], { beforeResult() { ledger.tree = 'changed' } })
  assert.equal(h.status().unresolved, true)
  await verify(); h.patch([{ id: 'a', note: 'verified' }])
  assert.equal(h.status().unresolved, false)
  h.evidence.landRequested(h.agent, 'lane', ledger.child)
  assert.equal(h.status().unresolved, true)
  ledger.state = 'landed'; ledger.merge = 'merge'
  await verify(); h.patch([{ id: 'a', note: 'merged' }])
  assert.equal(h.status().unresolved, false)
})

test('a pending dispatch-only worker keeps unrelated automatic work waiting', async t => {
  const h = setup(t)
  h.patch([active('c')])
  const gate = Promise.withResolvers(), start = h.deps.subagents.startActivation
  h.deps.subagents.startActivation = async spec => ({ ...await start(spec), result: gate.promise })
  await h.run({ ...bound('c'), mode: 'continuable' })
  await h.boundary()
  assert.equal(h.steers.length, 0)
  gate.resolve({ stopReason: 'completed' }); await new Promise(resolve => setImmediate(resolve))
  await h.boundary()
  assert.equal(h.steers.length, 1)
  assert.deepEqual(h.handoff().task.active, ['a'])
})

test('a withdrawn action during taste load does not save a slice or start a worker', async t => {
  const h = setup(t)
  h.start()
  let saved = 0
  h.deps.tasteBroker = () => ({ renderChildSlice: async () => { control(h, 'pause', 'a'); return 'preferences' },
    saveChildSlice() { saved++ } })
  await assert.rejects(h.run(bound('a')), { code: 'TIMELINE_REVOKED' })
  assert.equal(saved + h.children.length, 0)
})

for (const mode of ['omitted', 'repeated']) test(`historical work requires explicit, changed registration: ${mode}`, async t => {
  const h = setup(t)
  h.patch([{ id: 'b', note: 'note' }])
  if (mode === 'repeated') h.patch([{ id: 'b', note: 'note', status: 'pending' }])
  await assert.rejects(h.run(bound('b')), /OUT_OF_SCOPE/)
  h.patch([{ id: 'b', note: 'requested', status: 'pending' }])
  await h.run(bound('b'))
  assert.deepEqual(h.scope().eligible, ['a'])
})

test('a prior history leaf moved into a branch cannot gain ownership from that patch', async t => {
  const h = setup(t)
  h.patch([{ ...take('b'), parent: 'group' }])
  await assert.rejects(h.run(bound('b')), /OUT_OF_SCOPE|IDENTITY_CHANGED/)
  h.patch([{ ...take('b'), parent: null, note: 'returned' }])
  await assert.rejects(h.run(bound('b')), /OUT_OF_SCOPE|IDENTITY_CHANGED/)
})

test('legitimate background settlement for an automatic peer still unlocks a review and a retry', async t => {
  const h = setup(t)
  const gate = Promise.withResolvers(), start = h.deps.subagents.startActivation
  h.deps.subagents.startActivation = async spec => ({ ...await start(spec), result: gate.promise })
  await h.run({ ...bound('a'), mode: 'continuable' })
  h.end(completed)
  gate.resolve({ stopReason: 'completed' }); await new Promise(resolve => setImmediate(resolve))
  h.start('subagent-settled'); await h.boundary()
  assert.equal(h.steers.length, 1)
  h.agent.inbox.nextStep = []; h.end()
  assert.equal(h.timers.length, 1)
  h.timers[0].fire(); assert.equal(h.followups.length, 1)
})

test('a stale control outcome cannot restore dispatch via a second ordinary input', async t => {
  const h = setup(t)
  control(h, 'pause', 'group'); h.patch([{ id: 'a', status: 'paused' }])
  const resume = control(h, 'resume', 'group', 'sending')
  h.start(); h.patch([take('a')], { beforeResult() { resume.outcome = { status: 'applied' } } })
  h.start(); resume.delivery = 'accepted'; h.publish()
  await assert.rejects(h.run(bound('a')), /CONTROL_PENDING|PAUSED/)
  assert.equal(h.children.length, 0)
})

test('a control change cannot be hidden by restoring an older accepted flag', async t => {
  const h = setup(t)
  control(h, 'pause', 'group'); h.patch([{ id: 'a', status: 'paused' }])
  const resume = control(h, 'resume', 'group')
  h.start(); h.patch([take('a')], { beforeResult() { resume.outcome = { status: 'applied' } } })
  resume.delivery = 'unknown'; h.publish(); resume.delivery = 'accepted'; h.publish()
  await assert.rejects(h.run(bound('a')), /CONTROL_PENDING|PAUSED|NO_LIVE_GOAL/)
})

test('incomplete execution providers do not authorize even valid-shaped tasks', async t => {
  const h = setup(t)
  h.deps.execution = () => ({ dispatchFor: h.api.dispatchFor })
  await assert.rejects(h.run(bound('a')), /timeline.tree: SOURCE_UNAVAILABLE/)
  assert.equal(h.children.length, 0)
})

for (const status of ['active', 'pending']) test(`first uptake includes a new ${status} leaf without widening automatic work`, async t => {
  const h = setup(t, {}, [take('a'), { id: 'c', status }])
  await h.run(bound('a', 'c'))
  assert.deepEqual(h.scope().eligible, ['a'])
  await assert.rejects(h.run(bound('b')), /OUT_OF_SCOPE/)
})

test('moving historical work cannot establish the first grant', async t => {
  const h = setup(t, {}, null)
  h.patch([{ ...take('b'), parent: 'group' }])
  assert.deepEqual(h.scope().eligible, [])
  await assert.rejects(h.run(bound('b')), /NO_LIVE_GOAL/)
})

for (const ack of ['immediate', 'delayed', 'stale']) test(`directed uptake includes only new descendants after acknowledgement: ${ack}`, async t => {
  const h = setup(t)
  control(h, 'pause', 'group'); h.patch([{ id: 'a', status: 'paused' }])
  const resume = control(h, 'resume', 'group', ack === 'immediate' ? 'accepted' : 'sending')
  h.start(); h.patch([take('a'), { ...active('inside'), parent: 'group' }, active('outside')], {
    beforeResult() { resume.outcome = { status: 'applied' } },
  })
  if (ack !== 'immediate') {
    await assert.rejects(h.run(bound('inside')), /CONTROL_PENDING/)
    await assert.rejects(h.run(bound('outside')), /OUT_OF_SCOPE/)
    if (ack === 'stale') h.start()
    resume.delivery = 'accepted'; h.publish()
  }
  await assert.rejects(h.run(bound('outside')), /OUT_OF_SCOPE/)
  if (ack === 'stale') {
    await assert.rejects(h.run(bound('inside')), /CONTROL_PENDING/)
    assert.deepEqual(h.scope().eligible, [])
  } else {
    await h.run(bound('a', 'inside'))
    assert.deepEqual(h.scope().eligible, ['a', 'inside'])
  }
})

for (const kind of ['bash', 'pwsh']) test(`${kind} settlement admits same-goal additions, not historical work`, async t => {
  const h = setup(t)
  shellWake(h, kind)
  h.patch([active('new'), take('b')])
  await assert.rejects(h.run(bound('b')), /OUT_OF_SCOPE/)
  await h.run(bound('a', 'new'))
  assert.deepEqual(h.scope().eligible, ['a'])
  assert.equal(h.handoff().task, null)
  await h.boundary(); h.end()
  assert.equal(h.steers.length + h.timers.length, 0)
})

for (const ack of ['immediate', 'delayed', 'stale', 'unknown']) test(`whole-tree uptake keeps new roots dispatch-only: ${ack}`, async t => {
  const h = setup(t)
  control(h, 'pause'); h.patch([{ id: 'a', status: 'paused' }])
  const resume = control(h, 'resume', null, ack === 'immediate' ? 'accepted' : 'sending')
  h.start(); h.patch([take('a'), active('c')], { beforeResult() { resume.outcome = { status: 'applied' } } })
  if (ack !== 'immediate') {
    await assert.rejects(h.run(bound('c')), /CONTROL_PENDING/)
    if (ack === 'stale') h.patch([{ id: 'b', note: 'later' }])
    resume.delivery = ack === 'unknown' ? 'unknown' : 'accepted'; h.publish()
  }
  if (ack === 'stale' || ack === 'unknown') {
    await assert.rejects(h.run(bound('c')), /CONTROL_PENDING|PAUSED/)
    assert.deepEqual(h.scope().eligible, [])
  } else {
    await h.run(bound('a', 'c'))
    assert.ok(!h.scope().eligible.includes('c'))
  }
})

for (const variant of ['spaces', 'completion', 'wrong note', 'wrong progress', 'wrong status']) test(`native mixed receipt: ${variant}`, async t => {
  const h = setup(t)
  await h.run(bound('a'))
  const finish = { id: 'a', status: 'done', note: 'verified', done: [1, 2] }
  const extra = { id: ' c ', parent: ' group ', title: ' C ', status: 'active' }
  if (variant === 'spaces' || variant === 'wrong note') {
    Object.assign(extra, { note: ' note ', description: ' desc ', details: ' more ' })
    finish.done = [2, 2]
  }
  const tasks = [finish, extra], original = structuredClone(tasks)
  h.patch(tasks, { beforeResult() {
    const rows = h.view.trees[0].tasks
    Object.assign(rows.at(-1), { id: 'c', parent: 'group', title: 'C' })
    if (variant === 'wrong note') rows.at(-1).note = 'note'
    const a = rows.find(row => row.id === 'a')
    a.done = variant === 'wrong progress' ? [1, 2] : [2, 2]
    if (variant === 'wrong status') a.status = 'active'
  } })
  assert.deepEqual(tasks, original)
  if (variant.startsWith('wrong')) {
    await assert.rejects(h.run(bound('c')), /OUT_OF_SCOPE|NO_LIVE_GOAL/)
    assert.equal(h.status().unresolved, true)
  } else {
    await h.run(bound('c'))
    h.patch([{ id: 'c', note: 'verified' }])
    assert.equal(h.status().unresolved, false)
  }
})

for (const race of ['quiet', 'error', 'report', 'backoff', 'rollback']) test(`supervised pause before lane commit: ${race}`, async t => {
  const h = setup(t), started = Promise.withResolvers(), gate = Promise.withResolvers()
  const sent = [], rollbacks = []
  const coordinator = createGroupCoordinator({ schedule() {}, sendTo(id) { sent.push(id) },
    holdReason: id => h.evidence.reason(h.agent, id) })
  t.after(coordinator.dispose)
  t.after(h.evidence.observe({ hold(parent, id, why) { coordinator.hold(id, why) }, statusFor() {} }))
  h.deps.coordinatorFor = () => coordinator
  h.deps.lanes = () => ({ enabled: () => true, prepareBind: async () => ({
    lane: { id: 'lane' }, spec: { laneId: 'lane', lanePath: '/lane', scope: null, readOnly: false, current: () => true }, rollback() { rollbacks.push(true) },
    commit(id) { started.resolve(id); return gate.promise },
  }) })
  const dispatch = h.run({ ...bound('a'), mode: 'continuable', worktree: 'lane' })
  const id = await started.promise
  if (race === 'backoff') await coordinator.onTurnEnd(id, { kind: 'error' })
  control(h, 'pause', 'a')
  if (race === 'report') coordinator.noteAssistantText(id, 'STATUS: completed\nREPORT: saved')
  if (race !== 'backoff') await coordinator.onTurnEnd(id, race === 'error' ? { kind: 'error' } : completed)
  assert.equal(h.delivery(), '')
  if (race === 'rollback') {
    gate.reject(new Error('commit failed'))
    await assert.rejects(dispatch, /commit failed/)
    assert.equal(h.evidence.reason(h.agent, id), undefined)
    assert.equal(h.delivery(), '')
    return
  }
  gate.resolve(); await dispatch
  assert.deepEqual(sent, [])
  assert.deepEqual(rollbacks, [])
  const child = coordinator.memberOf(id)
  assert.equal(child.status, race === 'report' ? 'completed' : 'blocked')
  assert.match(child.report, race === 'report' ? /saved/ : /paused/)
  assert.equal(child.retries, 0)
})
