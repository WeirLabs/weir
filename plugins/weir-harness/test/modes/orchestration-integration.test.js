import test from 'node:test'
import assert from 'node:assert/strict'
import { apply as delegate } from '../../src/delegate/index.js'
import { apply as todoDriver } from '../../src/todo-driver/index.js'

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

test('mode suppression does not consume the continuation cap, including on provider errors', () => {
  let enabled = true, steered = 0, retries = 0
  const listeners = new Map()
  const session = { id: 's', snapshotEvents: () => [{ type: 'todo/write', data: { todos: [{ status: 'pending', content: 'Task' }] } }] }
  const agent = { id: 's', session, steer: () => { steered++ }, followup: () => { retries++ } }
  const timers = []
  const ctx = { get: key => key === 'weirModes' ? { todoDriverEnabledFor: () => enabled } : undefined, agents: { get: () => agent }, on: (event, fn) => listeners.set(event, fn),
    tools: { register() {} }, setTimeout: fn => { timers.push(fn); return 1 } }
  const dispose = todoDriver(ctx, { maxConsecutive: 2 })
  const stop = () => listeners.get('agent/turn-stopping')({ agent })
  const error = () => listeners.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'error', error: { status: 503 } } } })
  stop()
  enabled = false
  stop(); error()
  assert.equal(steered, 1)
  assert.equal(timers.length, 0)
  enabled = true
  stop(); stop()
  assert.equal(steered, 2)
  error()
  assert.equal(timers.length, 1)
  enabled = false
  timers[0]()
  assert.equal(retries, 0)
  dispose()
})
