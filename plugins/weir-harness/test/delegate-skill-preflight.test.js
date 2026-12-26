import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSkillConsumerView } from '../src/capabilities/consumer-view.js'
import { createSkillSelectionProvider } from '../src/capabilities/skill-selection-provider.js'
import { createDelegateTool } from '../src/delegate/tool.js'

const task = name => ({ category: 'quick', prompt: 'test', load_skills: [name] })
function setup({ resolve = () => {}, load = name => name } = {}) {
  const agent = { id: 'parent', session: { id: 'parent', header: { cwd: '/ws' } } }
  const controller = new AbortController()
  const options = { scope: agent, cwd: '/ws' }
  const started = [], reads = []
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
  const apply = (...indices) => provider.acceptSelection(indices.map(i => candidates[i].identity), options)
  apply(0, 1)
  const tool = createDelegateTool({
    preflightLoadSkills: createSkillConsumerView({ provider }).preflightLoadSkills,
    loadSkill: (name, plan) => plan.read(name),
    resolveTarget: async () => { resolve(); return { label: 'quick' } },
    subagents: { async startActivation(spec) {
      started.push(spec)
      return { childId: spec.childId, result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose() {} }
    } },
  })
  return { started, reads, apply, controller, run: args => tool.execute(args, { agent, signal: controller.signal }) }
}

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
