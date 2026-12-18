import test from 'node:test'
import assert from 'node:assert/strict'
import { apply as delegate } from '../../src/delegate/index.js'
import { harness } from '../helpers/task-execution.js'

test('delegation guidance and admission share the current ceiling', async () => {
  let ceiling = 'readonly-only', render
  const tools = new Map()
  const modes = { delegationCeilingFor: () => ceiling }
  const ctx = { get: key => key === 'weirModes' ? modes : undefined,
    llm: { listProviders: () => [] }, subagents: { start: () => assert.fail('a writing delegate must not spawn') },
    tools: { register: tool => tools.set(tool.name, tool), guard: () => () => {} },
    systemPrompt: { section() {}, variable(_name, fn) { render = fn } }, on() {} }
  const dispose = delegate(ctx)
  const agent = { id: 'root', session: { header: {} } }
  assert.match(render({ agent }), /finder/)
  assert.doesNotMatch(render({ agent }), /\bdeep\b/)
  await assert.rejects(() => tools.get('delegate').execute({ category: 'deep', prompt: 'Edit' }, { agent }), /only read-only/)
  ceiling = 'deny'
  assert.equal(render({ agent }), '')
  await assert.rejects(() => tools.get('delegate').execute({ agent: 'finder', prompt: 'Read' }, { agent }), /does not allow delegation/)
  dispose()
})

test('mode suppression preserves delivery budget; a full cap cannot reserve a retry', async t => {
  const h = harness(t, { timeline: false, list: true, config: { maxConsecutive: 2 } })
  let enabled = true
  h.services.weirModes = { todoDriverEnabledFor: () => enabled }
  h.write(); await h.boundary()
  enabled = false
  h.start('runtime'); h.write(); await h.boundary(); h.end()
  assert.equal(h.steers.length, 1)
  assert.equal(h.timers.length, 0)
  enabled = true
  h.start('runtime'); h.write(); await h.boundary(); h.agent.inbox.nextStep = []; h.end()
  assert.equal(h.steers.length, 2)
  assert.equal(h.timers.length, 0)
  assert.equal(h.status().consecutive, 2)
})
