import test from 'node:test'
import assert from 'node:assert/strict'
import { A, B, checkRequest } from '../spikes/orchestrator-instructions/check.mjs'

const name = 'orchestrator:custom-instructions'
const message = text => ({ role: 'system', source: { sections: [{ name, state: 'active', order: 650, contentIndex: 0 }] }, content: [{ text }] })

test('withdrawal permits history but not a missing update or a stale projection', () => {
  const messages = [message(A), message(B), message('')]
  checkRequest(messages, '', '')
  assert.throws(() => checkRequest(messages.slice(0, 2), '', ''))
  assert.throws(() => checkRequest(messages, B, ''))
})

test('reject missing evidence, duplicate or expanded text and child leaks outside system sections', () => {
  checkRequest([message(A)], A, A)
  assert.throws(() => checkRequest([], '', ''))
  for (const body of [A + A, A.replace('{{model}}', 'mock-1'), A + B]) {
    assert.throws(() => checkRequest([message(body)], body, A))
  }
  assert.throws(() => checkRequest([{ role: 'developer', content: [{ text: A }] }], '', '', true))
})
