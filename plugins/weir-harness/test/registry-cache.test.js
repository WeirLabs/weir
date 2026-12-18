import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// Private module exports from 3.0.3. Only the entry points are refreshed
// during native update; linking happens before the host can request a restart.
const released = {
  'status/bridge': ['clearStatusBridge', 'emitSupervisionSettled', 'emitWorktreeQuestionSettled',
    'onSupervisionSettled', 'onWorktreeQuestionSettled', 'readStatusDetail', 'readStatusProbe', 'registerStatusProbe'],
  'core/doctrine': ['DOCTRINE', 'DOCTRINE_SECTION_NAME', 'DOCTRINE_SECTION_ORDER', 'DOCTRINE_VARIABLE_NAME'],
  'context-guard/handoff-evidence': ['finishHandoffEvidence', 'readHandoffEvidence'],
  'worktree/lane-views': ['createLaneViews'],
  'delegate/arguments': ['BATCH_LIMIT', 'IMPLICIT_GROUP_PREFIX', 'MODES', 'delegatePlan'],
  'delegate/child-composition': ['SPAWN_FACT_RECORD_TYPE', 'SPAWN_FACT_TYPE', 'childResumeRefusal', 'createChildComposition', 'validReceipt'],
}

test('native update links current entries with 3.0.3 dependencies retained', async t => {
  const surfaces = new Map(Object.entries(released).map(([path, names]) =>
    [new URL(`../src/${path}.js`, import.meta.url).href, names]))
  const hooks = registerHooks({
    load(url, context, next) {
      const names = surfaces.get(url)
      if (!names) return next(url, context)
      return { format: 'module', source: `export let ${names.join(', ')}`, shortCircuit: true }
    },
  })
  try {
    for (const url of surfaces.keys()) await import(url)
  } finally { hooks.deregister() }
  for (const [url, names] of surfaces) assert.deepEqual(Object.keys(await import(url)), names)

  for (const entry of ['notify', 'todo-driver', 'core', 'context-guard', 'delegate', 'worktree']) {
    await t.test(entry, async () => {
      const plugin = await import(`weir-harness/${entry}`)
      assert.equal(typeof plugin.apply, 'function')
    })
  }

  await t.test('task invalidation still reaches observers with the old bridge cached', async () => {
    const { onTaskExecutionChanged, emitTaskExecutionChanged } = await import('../src/status/task-events.js')
    const agent = { id: 'root' }, seen = []
    const off = onTaskExecutionChanged(instance => seen.push(instance))
    emitTaskExecutionChanged(agent)
    off()
    emitTaskExecutionChanged(agent)
    assert.equal(seen.length, 1)
    assert.equal(seen[0], agent)
  })
})
