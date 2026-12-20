import test from 'node:test'
import assert from 'node:assert/strict'
import { stable } from '../spikes/cross-turn-doctrine/check.mjs'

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
