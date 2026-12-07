import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { makeRunView } from '../src/run-view.js'
import grouped from '../src/scenarios/grouped.js'

const trace = fileURLToPath(new URL('./fixtures/traces/grouped/trace.jsonl', import.meta.url))

function delegationCheck(selectRequests) {
  const checks = new Map()
  const view = makeRunView({ trace, stdout: '', stderr: '', code: 0 }, {
    check: (label, ok) => checks.set(label, ok),
  })
  view.requests = selectRequests(view.requests)
  assert.ok(view.requests.length > 0, 'the replay must contain matching request records')
  grouped.assert(view)
  return checks.get('parent delegated a supervised group')
}

test('grouped requires an emitted delegate call, not just worktree_open or an offered delegate', () => {
  assert.equal(delegationCheck(requests => requests), true)
  assert.equal(delegationCheck(requests => requests.filter(r =>
    r.emittedNames.includes('worktree_open') && r.tools.includes('delegate'),
  )), false)
})
