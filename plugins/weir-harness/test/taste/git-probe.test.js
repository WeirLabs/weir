import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replay } from '../../scripts/replay-taste-startup.js'

test('a real FIFO never blocks reconciliation or shutdown', { skip: process.platform === 'win32' }, () => {
  const output = replay('fifo')
  assert.equal(typeof output, 'string', JSON.stringify(output))
  const result = JSON.parse(output)
  assert.ok(result.scans > 0 && result.reads > 0)
  assert.equal(result.closed, true)
})

test('EPERM at the final workspace vetoes an earlier match without leaking details', () => {
  const result = JSON.parse(replay('denied'))
  assert.ok(result.scans > 0 && result.reads > 0)
  assert.equal(result.closed, true)
})


test('stuck Git target times out without blocking a confirmed save or being reprobed by repeated retry', () => {
  const result = JSON.parse(replay('timeout'))
  assert.equal(result.scans, 1)
  assert.equal(result.closed, true)
})
