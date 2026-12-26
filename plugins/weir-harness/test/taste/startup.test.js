import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replay } from '../../scripts/replay-taste-startup.js'

function noGit(mode) {
  const output = replay(mode)
  assert.equal(typeof output, 'string', JSON.stringify(output))
  const [rounds, startup] = output.split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rounds, { scans: 0, reads: 0 })
  assert.equal(startup.scans + startup.reads, 0)
  assert.equal(startup.closed, true)
}

test('three bound groups among ten registrations need no Git across two rounds and root startup', () => noGit('bound'))
test('an unbound ordinary UUID is not a Git candidate', () => noGit('uuid'))
test('a hint shared by an inactive and active owner cannot match', () => noGit('duplicate'))
test('a clone registered during discovery invalidates the apparent unique match', () => {
  assert.match(replay('late'), /"closed":true/)
})
test('manual association during discovery succeeds and wins over the Git match', () => {
  assert.match(replay('manual'), /"closed":true/)
})
