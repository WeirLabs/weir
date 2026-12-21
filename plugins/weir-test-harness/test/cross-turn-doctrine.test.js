import test from 'node:test'
import assert from 'node:assert/strict'
import { stable, isolated, promptCost, readFailure } from '../spikes/cross-turn-doctrine/check.mjs'

test('a stable follow-up requires two observations and no transient retraction', () => {
  const row = { system: 'same', updates: [], runtime: [] }
  stable(row, [row, row])
  assert.throws(() => stable(row, [row]))
  assert.throws(() => stable(row, [{ ...row, updates: ['orchestrator:task-guidance'] }, row]))
  assert.throws(() => stable(row, [row, { ...row, system: 'longer' }]))
})

test('stable snapshots cannot be re-emitted and absent system data is not evidence', () => {
  const row = { system: 'same', updates: [], runtime: [] }
  assert.throws(() => stable(row, [row, { ...row, runtime: ['duplicate'] }]))
  const missing = { updates: [], runtime: [] }
  assert.throws(() => stable(missing, [missing, missing]))
})

test('child isolation catches copied root guidance outside named sections', () => {
  const text = 'Bind Timeline work using tree and tasks.'
  const child = { messages: [{ content: 'Check' }], tools: [{ name: 'read' }] }
  isolated(child, [text])
  child.tools[0].description = `Unexpected: ${text}`
  assert.throws(() => isolated(child, [text]))
})

test('first request measures actual tool declarations including delegate parameters', () => {
  const parameters = { type: 'object', properties: { timeline: { type: 'object' } } }
  const tools = [{ name: 'delegate', parameters }, { name: 'read' }]
  const cost = promptCost('12345', tools)
  assert.equal(cost.system.chars, 5)
  assert.equal(cost.system.estimatedTokens, 2)
  assert.equal(cost.toolCount, 2)
  assert.equal(cost.tools.chars, JSON.stringify(tools).length)
  assert.equal(cost.delegateSchema.chars, JSON.stringify(parameters).length)
  assert.throws(() => promptCost('12345', tools.slice(1)))
})

test('a recovery hint can supplement but never replace the native failure', () => {
  const info = { code: 'TIMELINE_INVALID_ARGUMENT', name: 'TimelineError' }
  const result = { isError: true, error: { info } }
  const native = 'Error: Use either task or a status query'
  const block = text => ({ type: 'text', text })
  const check = (...content) => readFailure({ ...result, content }, native)
  assert.equal(check(block(native)).hint, '')
  assert.equal(check(block(native), block('Omit limit.')).hint, 'Omit limit.')
  assert.equal(check(block(native + ' Omit limit.')).hint, 'Omit limit.')
  assert.throws(() => check(block('Omit limit.')))
  assert.throws(() => readFailure({ ...result, isError: false, content: [block(native)] }, native))
  assert.throws(() => check(block(native + 'x'.repeat(1025))))
})
