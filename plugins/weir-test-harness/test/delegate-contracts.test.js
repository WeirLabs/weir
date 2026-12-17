import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extract } from '../src/mock-kit.js'
import scenario from '../src/scenarios/delegate-contracts.js'

function emit(subject, ...results) {
  const messages = [{ role: 'user', content: [{ type: 'text', text: `delegate-contracts:${subject}` }] }, ...results]
  const options = { sessionId: 'root', messages }
  return [...scenario.decide(options, extract(options))].find(c => c.type === 'block-end').block
}

test('recover only on the actual conflict instruction, once, dropping only agent', () => {
  const first = emit('single')
  const conflict = emit('conflict')
  const args = JSON.parse(first.arguments)
  assert.equal(first.name, 'delegate')
  assert.equal(Object.keys(args).length, 12)
  assert.equal(args.agent, '')
  assert.deepEqual(JSON.parse(conflict.arguments), { ...args, agent: 'advisor' })
  const message = { role: 'tool', toolCallId: conflict.id, isError: true,
    content: [{ type: 'text', text: 'Error: DELEGATE_INVALID_ARGUMENTS: category conflicts with agent.' }] }
  assert.equal(emit('conflict', message).type, 'text')
  message.content[0].text += ' Keep exactly one target; omit the other entirely.'
  const retry = emit('conflict', message)
  delete args.agent
  assert.deepEqual(JSON.parse(retry.arguments), args)
  assert.notEqual(retry.id, conflict.id)
  assert.equal(emit('conflict', message, message).type, 'text')
  assert.equal(emit('conflict', { ...message, toolCallId: 'unrelated' }).type, 'text')
})

test('child answers its delivered assignment despite later runtime reminders', () => {
  const { prompt } = JSON.parse(emit('single').arguments)
  const options = { sessionId: 'child', messages: [`Agent lead sent a message: \n${prompt}`, 'Reminder']
    .map(text => ({ role: 'user', content: [{ type: 'text', text }] })) }
  const answer = [...scenario.decide(options, extract(options))].find(c => c.type === 'block-end').block
  assert.equal(answer.text, 'child: 899')
})

const trace = new URL('./fixtures/traces/delegate-contracts/trace.jsonl', import.meta.url)
for (const [defect, mutate] of [
  ['stock writer in production', rows => { rows.find(r => r.managedToolInRequest?.declaration).managedToolInRequest.writers = ['Stock'] }],
  ['unrelated visible receipt', rows => { rows.find(r => r.managedResult).managedResult.callId = 'another' }],
  ['extra child', rows => rows.push(rows.find(r => r.kind === 'child'))],
  ['changed assignment', rows => { rows.find(r => r.source === 'agent-message').text += '!' }],
  ['job removed before settlement', rows => { rows.find(r => r.kind === 'settled').registered++ }],
  ['group registration', rows => rows.push({ type: 'weir/supervision/spawn' })],
  ['lane reservation', rows => rows.push({ type: 'weir/worktree/bind' })],
  ['reversed batch', rows => {
    for (const row of rows) {
      const receipt = row.managedResult ?? row
      if (receipt.text?.includes('missing-route')) receipt.text = receipt.text.split('\n\n---\n\n').reverse().join('\n\n---\n\n')
    }
  }],
]) {
  test(`replay rejects ${defect}`, () => {
    const records = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
    mutate(records)
    const failures = []
    scenario.assert({ records, code: 0, check(label, ok) { if (!ok) failures.push(label) } })
    assert.ok(failures.length)
  })
}
