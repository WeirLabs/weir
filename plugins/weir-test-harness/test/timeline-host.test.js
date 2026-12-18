import assert from 'node:assert/strict'
import test from 'node:test'
import { checkMount } from '../spikes/timeline/check.mjs'

test('a default preset or a host mirror cannot stand in for the actual production mount', () => {
  const row = { composed: 'weir', selected: 'weir', host: [], requests: [{ tools: ['stop_continuation'] }] }
  checkMount(row, 'weir')
  assert.throws(() => checkMount(row, 'weir-creative'))
  assert.throws(() => checkMount({ ...row, composed: null }, 'weir'))
  assert.throws(() => checkMount({ ...row, host: ['stop_continuation'] }, 'weir'))
  assert.throws(() => checkMount({ ...row, requests: [] }, 'weir'))
})
