import test from 'node:test'
import assert from 'node:assert/strict'
import { createModeRuntime } from '../../src/modes/preset-runtime.js'
import { foldModeState, initialModeState, transitionReceipt } from '../../src/modes/projection.js'
import { createModeStore } from '../../src/modes/loader.js'

const review = { kind: 'file', id: 'review', name: 'Review', scope: 'builtin' }
function setup() {
  const listeners = new Map(), swaps = [], audits = []
  let state = initialModeState(), change
  const session = {}, agent = { session }
  const ctx = { on: (event, fn) => listeners.set(event, fn), sessionProjections: { onChanged: fn => { change = fn } } }
  const runtime = createModeRuntime({ ctx, projection: { stateOf: () => state }, storeFor: () => createModeStore(), skills: {},
    toolGate: { sync: (_agent, policy) => swaps.push(policy?.id ?? null) }, audit: (_, type) => audits.push(type) })
  const emit = (type, data) => { state = foldModeState(state, { type, data }); change(session, 'weirMode') }
  const next = () => Promise.resolve({ kind: 'enter', messages: [], startsRequestSeries: true })
  return { listeners, swaps, audits, agent, runtime, emit, next }
}

test('last step retains policy; the next captures promoted policy before narration', async () => {
  const { listeners, swaps, audits, agent, runtime, emit, next } = setup()
  listeners.get('agent/created')({ agent })
  emit('turn/start')
  emit('command/run', { commandId: 'c', name: 'mode', args: 'review' })
  emit('command/done', { commandId: 'c', kind: 'success', text: transitionReceipt('Queued.', { target: review }) })
  assert.deepEqual(swaps, [null])
  assert.equal(runtime.policyFor(agent), null)
  assert.equal(runtime.toolAllowedFor(agent, 'write'), true)
  assert.equal((await listeners.get('agent/pre-step')({ agent }, next)).messages.length, 0)
  emit('step/end')
  assert.equal(runtime.policyFor(agent).tools.bash, 'readonly')
  assert.deepEqual(swaps, [null, 'review'])
  assert.equal(runtime.todoDriverEnabledFor(agent), false)
  assert.equal(runtime.toolAllowedFor(agent, 'write'), false)
  assert.equal(runtime.toolAllowedFor(agent, 'lsp_rename'), false)
  assert.equal(runtime.toolAllowedFor(agent, 'lsp_definition'), true)
  const decision = await listeners.get('agent/pre-step')({ agent }, next)
  assert.equal(decision.startsRequestSeries, true)
  assert.match(decision.messages[0].content[0].text, /<system-reminder>\n\[mode changed: Review\]/)
  assert.deepEqual(audits, ['mode-switched'])
  assert.deepEqual((await listeners.get('agent/pre-step')({ agent }, next)).messages, [])
})

test('a recovered agent installs projected restrictions during creation', () => {
  const { listeners, swaps, agent, emit } = setup()
  emit('command/run', { commandId: 'c', name: 'mode', args: 'review' })
  emit('command/done', { commandId: 'c', kind: 'success', text: transitionReceipt('Mode: Review.', { target: review }) })
  listeners.get('agent/created')({ agent })
  assert.deepEqual(swaps, ['review'])
})
