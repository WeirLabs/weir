import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSkillConsumerView } from '../src/capabilities/consumer-view.js'
import { createSkillSelectionProvider } from '../src/capabilities/skill-selection-provider.js'
import { createDelegateTool } from '../src/delegate/tool.js'
import { createSpawnHarness } from './helpers/spawn-harness.js'

const task = name => ({ category: 'quick', prompt: 'test', load_skills: [name] })
function setup({ resolve = () => {}, load = name => name, result } = {}) {
  const agent = { id: 'parent', session: { id: 'parent', header: { cwd: '/ws' } } }
  const controller = new AbortController()
  const options = { scope: agent, cwd: '/ws' }
  const { deps, spawned: started, selection } = createSpawnHarness({ result })
  selection.register(agent)
  const reads = []
  const candidates = ['alpha', 'beta', 'alpha'].map((name, i) => ({
    name, status: 'parsed', invocation: { modelInvocable: true },
    identity: { scope: 'user', root: `/root${i}`, name, opaqueId: String(i) },
    async load(opts) {
      assert.equal(opts.scope.session.id, 'parent')
      assert.equal(opts.cwd, '/ws')
      reads.push(i)
      const content = await load(name, opts)
      return content == null ? undefined : { name, content }
    },
  }))
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, readSelection: async () => [], inventory: async () => ({ candidates, complete: true }) })
  const apply = (...indices) => {
    const skills = indices.map(i => candidates[i].identity)
    selection.lifecycle.publish(agent.id, { revision: selection.lifecycle.peek(agent.id).revision + 1, skills })
    return provider.acceptSelection(skills, options)
  }
  apply(0, 1)
  const tool = createDelegateTool({
    ...deps,
    preflightLoadSkills: createSkillConsumerView({ provider }).preflightLoadSkills,
    loadSkill: (name, plan) => plan.read(name),
    resolveTarget: async () => { resolve(); return { label: 'quick', persona: 'worker' } },
  })
  return { started, reads, apply, controller, run: args => tool.execute(args, { agent, signal: controller.signal }) }
}

test('escalation reloads only still selected original identities, never stale prose or a same-name replacement', async () => {
  let version = 'first'
  const h = setup({ load: name => `${name}-${version}`, result() {
    if (version === 'first') {
      version = 'next'
      h.apply(1, 2)
      return { stopReason: 'completed', output: [{ type: 'text', text: 'ESCALATE: deep-plus\nfindings' }] }
    }
    return { stopReason: 'completed', output: [] }
  } })
  await h.run({ category: 'deep', prompt: 'task', load_skills: ['alpha', 'beta'] })
  assert.equal(h.started.length, 2)
  assert.deepEqual(h.reads, [0, 1, 1])
  const replacement = h.started[1].prompt.map(b => b.text).join('\n')
  assert.match(replacement, /beta-next/)
  assert.doesNotMatch(replacement, /alpha|beta-first/)
})
test('same-name replacement after reading cannot launch under the new selection', async () => {
  const h = setup({ resolve: () => h.apply(2) })
  await assert.rejects(h.run(task('alpha')), /selection changed/)
  assert.deepEqual(h.reads, [0])
  assert.deepEqual(h.started, [])
})

test('unavailable last body rejects even the first valid foreground item', async () => {
  const h = setup({ load: name => name === 'alpha' ? 'valid' : undefined })
  await assert.rejects(h.run({ tasks: [task('alpha'), task('beta')] }), /zero spawned.*beta.*body unavailable/)
  assert.deepEqual(h.started, [])
})

test('revocation and cancellation while loading prevent every start', async () => {
  for (const stop of [h => h.apply(), h => h.controller.abort()]) {
    const h = setup({ load: () => { stop(h); return 'obsolete' } })
    await assert.rejects(h.run({ tasks: [task('alpha'), task('beta')] }), /selection changed|aborted/)
    assert.deepEqual(h.reads, [0])
    assert.deepEqual(h.started, [])
  }
})

test('UTF-8 byte budget covers individual bodies and repeated batch insertions', async () => {
  for (const [count, size] of [[1, 90000], [6, 70000]]) {
    const h = setup({ load: () => '语'.repeat(size) })
    await assert.rejects(h.run({ tasks: Array.from({ length: count }, () => task('alpha')) }), /zero spawned.*budget/)
    assert.deepEqual(h.reads, [0])
    assert.deepEqual(h.started, [])
  }
})

test('cancellation releases a stalled reader without waiting for its late body', async () => {
  const pending = Promise.withResolvers()
  const h = setup({ load() { queueMicrotask(() => h.controller.abort()); return pending.promise } })
  const result = h.run(task('alpha'))
  const timer = setTimeout(() => pending.resolve('late'), 250)
  try {
    await assert.rejects(Promise.race([result, pending.promise]), /aborted/)
  } finally {
    clearTimeout(timer)
    pending.resolve('late')
    await result.catch(() => {})
  }
  assert.deepEqual(h.started, [])
})
