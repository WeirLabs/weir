import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { checkMount, retryFailures } from '../spikes/timeline/check.mjs'

test('a default preset or a host mirror cannot stand in for the actual production mount', () => {
  const row = { composed: 'weir', selected: 'weir', host: [], requests: [{ tools: ['stop_continuation'] }] }
  checkMount(row, 'weir')
  assert.throws(() => checkMount(row, 'weir-creative'))
  assert.throws(() => checkMount({ ...row, composed: null }, 'weir'))
  assert.throws(() => checkMount({ ...row, host: ['stop_continuation'] }, 'weir'))
  assert.throws(() => checkMount({ ...row, requests: [] }, 'weir'))
})

// Start from an actual installed-host control, not a golden product defect.
function control(name) {
  const rows = readFileSync(new URL('../spikes/timeline/retries.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse)
  const row = rows.find(row => row.name === name && row.preset === 'weir')
  return { ...row, requests: row.requests.map(users => ({ users })), results: [] }
}

test('a clean exit cannot mask an observer failure, missing delivery or a phantom request', () => {
  const row = control('timer')
  assert.deepEqual(retryFailures(row), [])
  row.retry.faults.push(...control('fault').retry.faults)
  assert.deepEqual(retryFailures(row), ['listener'])
  row.requests.pop()
  row.inbox.pop()
  assert.deepEqual(retryFailures(row), ['listener', 'delivery'])
  const cancelled = control('timer-cancel')
  assert.deepEqual(retryFailures(cancelled), [])
  cancelled.requests.push({ users: [] })
  assert.deepEqual(retryFailures(cancelled), ['delivery'])
  cancelled.retry.quiet.requests++
  assert.ok(retryFailures(cancelled).includes('quiet window'))
})

test('queue evidence rejects changed IDs, dropped messages and reordered provider admission', () => {
  const row = control('queued')
  const fails = () => retryFailures(row).includes('queue order and IDs')
  assert.equal(fails(), false)
  row.requests[2].users.reverse()
  assert.equal(fails(), true)
  row.requests[2].users.reverse()
  const deadline = row.retry.snapshots.find(s => s.stage === 'deadline')
  const id = deadline.nextStep[0].id
  deadline.nextStep[0].id = 'rewritten'
  assert.equal(fails(), true)
  deadline.nextStep[0].id = id
  deadline.nextTurn.pop()
  assert.equal(fails(), true)
})
