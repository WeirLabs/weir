import test from 'node:test'
import assert from 'node:assert/strict'
import { foldModeState, modeProjection, transitionReceipt } from '../../src/modes/projection.js'

function pair(commandId, args, target, kind = 'success') {
  return [{ type: 'command/run', data: { commandId, name: 'mode', args } }, { type: 'command/done', data: { commandId, kind, text: transitionReceipt('Mode updated.', { target, warnings: [] }) } }]
}
const review = { kind: 'file', id: 'review', name: 'Review', scope: 'builtin' }
const off = { kind: 'off' }
const turn = { type: 'turn/start' }, step = { type: 'step/end' }, end = { type: 'turn/end' }
const replay = events => events.reduce(foldModeState, modeProjection.init())

test('idle switch replays native receipts and ignores unrelated or failed commands', () => {
  const events = [...pair('1', 'review', review), ...pair('2', 'off', off, 'error'), { type: 'plugin:mode', data: off }]
  assert.deepEqual(modeProjection.wire.view(replay(events)), { active: review, pending: null, warnings: [] })
  assert.equal(replay(pair('3', 'list', review)).active, null)
  assert.equal(replay(pair('4', 'ask', review)).active, null)
})

test('queued exit promotes at step/end or turn/end; reselecting active cancels', () => {
  const prefix = [...pair('1', 'review', review), turn, ...pair('2', 'off', off)]
  assert.deepEqual(modeProjection.wire.view(replay(prefix)), { active: review, pending: off, warnings: [] })
  for (const boundary of [step, end]) assert.deepEqual(modeProjection.wire.view(replay([...prefix, boundary])), { active: null, pending: null, warnings: [] })
  assert.deepEqual(modeProjection.wire.view(replay([...prefix, ...pair('3', 'review', review), step, end])), { active: review, pending: null, warnings: [] })
  assert.deepEqual(modeProjection.wire.view([...prefix, end].slice(0, 2).reduce(foldModeState, modeProjection.init())), { active: review, pending: null, warnings: [] })
})
