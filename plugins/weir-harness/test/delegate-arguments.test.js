import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDelegateTool } from '../src/delegate/tool.js'
import { createGroupCoordinator } from '../src/delegate/group-coordinator.js'
import { createSpawnHarness } from './helpers/spawn-harness.js'

const item = Object.freeze({ category: 'general-low', prompt: '  TASK: compute 37 × 24 + 11\n' })
const probe = Object.freeze({ ...item, name: 'probe', task_summary: 'Arithmetic', mode: 'one-shot',
  run_in_background: false, tasks: Object.freeze([]), load_skills: Object.freeze([]),
  agent: '', group: '', model: '', worktree: '' })

function harness({ forced = false, busy = false } = {}) {
  const effects = []
  const coordinator = createGroupCoordinator({ schedule() {} })
  const lanes = {
    enabled: () => true, modeOf: () => forced, childSettled: async () => null,
    prepareBind: async (_, id) => {
      effects.push(`bind:${id}`)
      if (busy) throw new Error('LANE_BUSY')
      return { lane: { id }, spec: { laneId: id, lanePath: '/lane', scope: null, readOnly: false, current: () => true }, contract: `contract:${id}`, commit() {}, rollback() {} }
    },
  }
  const surface = createSpawnHarness({
    result: () => ({ output: [{ type: 'text', text: '899' }], stopReason: 'completed' }),
    deps: {
      lanes: () => lanes,
      coordinatorFor: () => { effects.push('group'); return coordinator },
      jobs: { start: () => { effects.push('job'); return 'job-1' } },
      preflightLoadSkills: () => effects.push('skills'),
      resolveTarget: async task => {
        effects.push(task.category ?? task.agent)
        if (task.category === 'missing') throw new Error('unknown_target')
        return { persona: 'worker', label: task.name ?? task.task_summary ?? 'default', agentOptions: { model: task.model },
          ...(task.agent ? { readOnly: true, robash: { enabled: false }, toolFilter: { allow: ['read'] } } : {}) }
      },
    },
  })
  const tool = createDelegateTool(surface.deps)
  const run = args => tool.execute(Object.freeze(args), { agent: { id: 'parent-session', session: { id: 'parent-session', header: { cwd: '/repo' } } } })
  async function refuse(args, path) {
    await assert.rejects(run(args), error => {
      assert.match(error.message, /^DELEGATE_INVALID_ARGUMENTS: .*No child, job, supervised group or lane reservation/s)
      assert.match(error.message, path)
      assert.equal(error.code, 'DELEGATE_INVALID_ARGUMENTS')
      assert.ok(error.message.length <= 1024)
      assert.doesNotMatch(error.message, /SECRET|TypeError|\n\s+at /)
      return true
    })
    assert.deepEqual(effects, [])
    assert.equal(surface.children.length, 0)
  }
  return { ...surface, effects, tool, run, refuse }
}

test('Timeline preflight rejects malformed and ineligible references before all channels', async () => {
  const timeline = { tree: 'T', tasks: ['a'] }
  const { refuse, deps } = harness()
  await refuse({ ...item, timeline }, /timeline/)
  deps.execution = () => ({ assignmentFor() {}, dispatchFor: () => ({ tree: 'T', epoch: 1, task: id =>
    id === 'a' ? { identity: 'a', permit: 'a', declared: true } : id === 'b' ? { reason: 'PAUSED' } : undefined }) })
  for (const [bad, suffix] of [
    [null, ''], [{ ...timeline, extra: 'SECRET' }, ''], [{ tasks: ['a'] }, '.tree'],
    [{ tree: ' ' }, '.tree'], [{ tree: 'T' }, '.tasks'], [{ ...timeline, tasks: [] }, '.tasks'],
    [{ ...timeline, tasks: 'a' }, '.tasks'], [{ ...timeline, tasks: ['a', 'a'] }, '.tasks[1]'],
    [{ ...timeline, tasks: ['a', null] }, '.tasks[1]'], [{ ...timeline, tasks: [' '] }, '.tasks[0]'],
    [{ ...timeline, tasks: ['SECRET'] }, '.tasks[0]'], [{ ...timeline, tasks: ['a','b'] }, '.tasks[1]'],
    [{ ...timeline, tree: 'other' }, '.tree'],
  ]) {
    for (const route of [{}, { group: 'g' }, { run_in_background: true }, { mode: 'continuable' }]) {
      for (const index of [0, 2]) {
        const tasks = [item, item, item].with(index, { ...item, timeline: bad })
        await refuse({ ...route, tasks, timeline, worktree: 'lane' }, new RegExp(`tasks\\[${index}\\]\\.timeline${suffix.replaceAll('[', '\\[').replaceAll(']', '\\]')}`))
      }
    }
  }
})

test('full-field single prompt starts once with untouched assignment and visible answer', async () => {
  const { run, tool, effects, spawned } = harness()
  const result = await run(probe)
  assert.deepEqual(effects, ['skills', 'general-low'])
  assert.equal(spawned.length, 1)
  assert.deepEqual(spawned[0].prompt, [{ type: 'text', text: item.prompt }])
  assert.equal(result.results[0].id, 'child-1')
  assert.match(tool.output.render(probe, result)[0].text, /899/)
})

test('only changing agent conflicts; removing it alone succeeds', async () => {
  const { run, refuse } = harness()
  const conflict = { ...probe, agent: 'advisor' }
  await refuse(conflict, /^(?!.*(?:tasks|model)).*category.*agent.*omit/is)
  const { agent, ...corrected } = conflict
  assert.equal((await run(corrected)).results[0].text, '899')
})

test('empty model is not a category override even without tasks', async () => {
  const { tasks, ...single } = probe
  assert.equal((await harness().run(single)).background, false)
})

test('classifies workload by populated form, never by count', async () => {
  const { refuse, run } = harness()
  for (const args of [null, [], 'bad', 0]) await refuse(args, /object/)
  for (const args of [{}, { tasks: [] }, { prompt: ' ' }, { ...item, tasks: [item] }]) await refuse(args, /prompt.*tasks/)
  await refuse({ tasks: Array(17).fill(item) }, /16/)
  await refuse({ tasks: [item, {}] }, /tasks\[1\].prompt/)
  for (const tasks of [null, {}, '']) await refuse({ ...item, tasks }, /tasks.*array/)
  await refuse({ tasks: [item], prompt: null }, /prompt.*string/)
  const bad = { ...item, category: 'missing' }
  await assert.rejects(run({ ...bad, tasks: [] }), /^Error: unknown_target$/)
  const batch = await run({ prompt: ' ', tasks: [bad] })
  assert.deepEqual(batch.results, [{ label: 'missing', status: 'error', text: 'unknown_target' }])
  assert.equal((await run({ prompt: '', tasks: Array(16).fill(item) })).results.length, 16)
})

test('effective targets keep sources and cannot clear a default by sending blanks', async () => {
  const { refuse, run, spawned, effects } = harness()
  await refuse({ category: 'deep', tasks: [{ prompt: 'p', agent: 'finder' }] }, /top-level category.*tasks\[0\].agent.*omit/i)
  await refuse({ agent: 'finder', tasks: [item] }, /tasks\[0\].category.*top-level agent.*omit/i)
  await refuse({ model: 'm', tasks: [{ ...item, model: '  ' }] }, /top-level model.*tasks\[0\].category/)
  await run({ category: 'deep', tasks: [{ ...item, agent: ' ', name: '', task_summary: 'label' }] })
  assert.equal(spawned[0].label, 'label')
  assert.deepEqual(effects, ['skills', 'general-low'])
})

test('skills inherit unless explicitly cleared; model placeholders inherit', async () => {
  const { refuse, run, spawned } = harness()
  await refuse({ ...item, load_skills: 'x' }, /load_skills.*array/)
  for (const invalid of [' ', null, 0]) await refuse({ tasks: [{ ...item, load_skills: ['x', invalid] }] }, /tasks\[0\].load_skills\[1\]/)
  await run({ agent: 'finder', model: 'base', load_skills: Object.freeze(['x']), tasks: [
    { prompt: 'first' }, { prompt: 'second', model: '', load_skills: [] }, { prompt: 'third', model: 'other' },
  ] })
  const byTask = ['first', 'second', 'third'].map(text => spawned.find(s => s.prompt.at(-1).text === text))
  assert.deepEqual(byTask.map(s => s.agentOptions.model), ['base', 'base', 'other'])
  assert.deepEqual(byTask.map(s => s.prompt.length), [2, 1, 2])
  assert.match(byTask[0].prompt[0].text, /skill-body/)
})

test('requires actual agreeing booleans before admitting jobs or foreground calls', async () => {
  const { refuse, run, effects } = harness()
  for (const value of ['false', 0, null]) {
    await refuse({ ...item, run_in_background: value }, /run_in_background.*boolean/)
    await refuse({ tasks: [item, { ...item, run_in_background: value }] }, /tasks\[1\].run_in_background.*boolean/)
  }
  for (const flag of [undefined, false, true]) {
    await refuse({ run_in_background: flag, tasks: [{ ...item, run_in_background: !flag }] }, /tasks\[0\].run_in_background.*top-level.*omit/i)
  }
  assert.equal((await run({ tasks: [{ ...item, run_in_background: false }] })).background, false)
  assert.equal((await run({ run_in_background: true, tasks: [{ ...item, run_in_background: true }] })).background, true)
  assert.equal(effects.filter(e => e === 'job').length, 1)
})

test('malformed late items reject every scheduling path before skill, lane or group admission', async () => {
  const { refuse, run } = harness()
  for (const options of [{}, { group: 'team' }, { run_in_background: true }]) {
    await refuse({ ...options, worktree: 'a', tasks: [item, null, { ...item, agent: 'SECRET' }] },
      /tasks\[1\].*object.*tasks\[2\].category.*tasks\[2\].agent.*omit/is)
    for (const key of ['model', 'worktree', 'name', 'task_summary', 'agent', 'category', 'load_skills', 'mode', 'prompt']) {
      await refuse({ ...options, worktree: 'a', tasks: [item, { ...item, [key]: null }] }, new RegExp(`tasks\\[1\\].${key}`))
    }
  }
  assert.equal((await run({ group: 'team', tasks: [item] })).supervised, true)
})

test('group is call-only and incompatible with explicit modes and background', async () => {
  const { refuse } = harness()
  await refuse({ ...item, group: null }, /group.*string/)
  await refuse({ ...item, group: 'lane:SECRET' }, /reserved/)
  await refuse({ tasks: [{ ...item, group: '' }] }, /tasks\[0\].group/)
  await refuse({ ...item, mode: '' }, /mode.*one-shot.*continuable/)
  await refuse({ group: 'team', tasks: [{ ...item, mode: 'one-shot' }] }, /tasks\[0\].mode.*group/)
  await refuse({ group: 'team', mode: 'one-shot', tasks: [item] }, /mode.*group/)
  await refuse({ group: 'team', run_in_background: true, tasks: [item] }, /group.*run_in_background/)
  await refuse({ run_in_background: true, tasks: [{ ...item, mode: 'continuable' }] }, /tasks\[0\].mode.*run_in_background/)
})

test('inherited conflicts count once before the diagnostic cap', async () => {
  const tasks = [{ prompt: 'A' }, { prompt: 'B' }, { prompt: 'C' }, { prompt: 'D' }, null]
  await harness().refuse({ category: 'quick', agent: 'advisor', tasks },
    /^DELEGATE_INVALID_ARGUMENTS: top-level category conflicts with top-level agent.*\ntasks\[4\]: .*object.*\nNo child/)
})

for (const prompt of [null, 'SECRET']) {
  test(`bounded item errors follow a ${prompt === null ? 'malformed' : 'conflicting'} top-level prompt`, async () => {
    const tasks = [{ category: 'quick', prompt: 'a' }, null, { category: 'quick', agent: 'advisor', prompt: 'SECRET' }]
    await harness().refuse({ prompt, tasks },
      /: .*prompt.*\ntasks\[1\]: .*object.*\ntasks\[2\]\.category conflicts with tasks\[2\]\.agent.*omit.*\nNo child/)
  })
}

test('malformed forms retain unrelated option errors without inspecting oversized batches', async () => {
  const { refuse } = harness()
  await refuse({ tasks: null, mode: false }, /tasks: .*array.*\nmode: .*\nNo child/)
  const tasks = Array(17).fill(null)
  Object.defineProperty(tasks, 0, { get: () => assert.fail('oversized batch inspected') })
  await refuse({ tasks, group: null }, /tasks is capped.*\ngroup: .*string.*\nNo child/)
})

test('diagnostics cap issues in input order and omit untrusted keys, modes and prompts', async () => {
  const secret = 'SECRET\n'.repeat(1000)
  const tasks = Array(6).fill({ category: 'quick', mode: secret, prompt: secret, [secret]: true })
  await harness().refuse({ tasks }, /^(?!.*tasks\[4\]).*tasks\[0\].mode.*tasks\[1\].mode.*tasks\[2\].mode.*tasks\[3\].mode.*omitted/s)
})

for (const forced of [false, true]) {
  test(`blank overrides cannot bypass inherited lane (forced=${forced})`, async () => {
    for (const worktree of ['', ' ', undefined, 'other']) {
      const lane = worktree === 'other' ? 'other' : 'a'
      const args = { worktree: 'a', tasks: [{ ...item, worktree }] }
      const blocked = harness({ forced, busy: true })
      const result = await blocked.run(args)
      assert.deepEqual(blocked.effects, ['skills', 'general-low', `bind:${lane}`])
      assert.equal(blocked.children.length, 0)
      assert.match(result.results[0].text, /LANE_BUSY/)
      const allowed = harness({ forced })
      await allowed.run(args)
      assert.equal(allowed.spawned[0].prompt.at(-1).text, `contract:${lane}`)
      assert.equal(allowed.children[0].applied.guards.length, 1)
    }
  })
}

test('declaration shows executable minimal examples and all effective item fields', async () => {
  const { tool, run } = harness()
  const { description, parameters } = tool
  assert.equal(parameters.type, 'object')
  const { tasks, ...fields } = parameters.properties
  assert.equal(tasks.maxItems, 16)
  assert.ok(!tasks.minItems)
  assert.deepEqual(tasks.items.required, ['prompt'])
  assert.equal(tasks.items.properties.group, undefined)
  for (const key of ['category', 'agent', 'name', 'task_summary', 'model', 'worktree', 'prompt', 'mode', 'run_in_background', 'load_skills']) {
    const expected = key === 'load_skills' ? 'array' : key === 'run_in_background' ? 'boolean' : 'string'
    for (const props of [fields, tasks.items.properties]) assert.equal(props[key].type, expected)
  }
  assert.deepEqual(tasks.items.properties.mode.enum, ['one-shot', 'continuable'])
  assert.match(description, /omit unused fields/i)
  assert.match(description, /model.*category/i)
  assert.match(description, /TASK:.*DELIVERABLE.*SCOPE.*VERIFY.*STOP WHEN/)
  const examples = [...description.matchAll(/delegate\((\{.*\})\)/g)].map(match => JSON.parse(match[1]))
  assert.deepEqual(examples.map(e => Object.keys(e).sort()), [['category', 'prompt'], ['agent', 'prompt'], ['tasks']])
  for (const example of examples) assert.equal((await run(example)).background, false)
})
