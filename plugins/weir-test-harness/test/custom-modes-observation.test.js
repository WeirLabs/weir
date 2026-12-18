import assert from 'node:assert/strict'
import test from 'node:test'
import scenario from '../src/scenarios/custom-modes.js'

const sticky = 'Reproduce first.'
const review = 'Review the requested changes for correctness, regressions, security, and missing tests.'
const mode = { name: 'weir:custom-mode', state: 'active', contentIndex: 1, noticeIndex: [0] }
const doctrine = { name: 'orchestrator:doctrine', state: 'active', contentIndex: 0 }
const system = (sections, ...texts) => ({ role: 'system', source: { sections }, content: texts.map(text => ({ type: 'text', text })) })
const pinned = system([mode], 'updated', sticky)

function flags(messages) {
  const { sticky, review } = scenario.observe({ messages, transcript: '' })
  return { sticky, review }
}

test('unrelated section updates preserve the mode until its next replacement', () => {
  const messages = [pinned, system([doctrine], 'updated doctrine')]
  assert.deepEqual(flags(messages), { sticky: true, review: false })
  messages.push(system([mode], 'updated', review))
  assert.deepEqual(flags(messages), { sticky: false, review: true })
  messages.push(system([doctrine], 'another update'))
  assert.deepEqual(flags(messages), { sticky: false, review: true })
})

for (const [reason, update] of [
  ['removed', system([{ ...mode, state: 'removed' }], 'removed', sticky)],
  ['empty', system([mode], sticky, '')],
  ['missing body', system([mode], sticky)],
]) {
  test(`${reason} mode update does not restore earlier instructions`, () => {
    assert.deepEqual(flags([pinned, update]), { sticky: false, review: false })
  })
}

test('only the indexed mode body counts, not neighboring sections or notices', () => {
  const update = system([doctrine, { ...mode, contentIndex: 2, noticeIndex: [1] }], sticky, review, 'neutral')
  assert.deepEqual(flags([pinned, update]), { sticky: false, review: false })
})

test('unsectioned text and unrelated sections cannot establish a mode', () => {
  const messages = [system([doctrine], sticky), { role: 'system', content: [{ type: 'text', text: review }] }]
  const observed = scenario.observe({ messages, transcript: sticky, system: review })
  assert.equal(observed.review, false)
  assert.equal(observed.sticky, false)
})
