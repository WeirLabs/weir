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
