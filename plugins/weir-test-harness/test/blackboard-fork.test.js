import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import scenario from '../src/scenarios/blackboard-fork.js'

const fixture = new URL('./fixtures/traces/blackboard-fork/', import.meta.url)
const run = JSON.parse(readFileSync(new URL('run.json', fixture), 'utf8'))
const trace = readFileSync(new URL('trace.jsonl', fixture), 'utf8')

for (const [fault, mutate, expected] of [
  ['legacy create', row => { row.forkMeta = { method: 'create', sessionId: row.forkId, metaKeys: ['cwd', 'isSeeded'] } }, /createFromData/],
  ['explicit create mode', row => { row.forkMeta.mode = 'create' }, /createFromData/],
  ['unobserved mode', row => { delete row.forkMeta.mode }, /createFromData/],
  ['another session', row => { row.forkMeta.sessionId = 'other' }, /createFromData/],
  ['parented seed', row => { row.forkMeta.parentSession = 'parent' }, /createFromData/],
  ['unseeded data', row => { row.forkMeta.isSeeded = false }, /createFromData/],
  ['lost source entry', row => { row.sourceKeys.pop() }, /source board/],
  ['copied token', row => { row.forkTokensEmpty = false }, /volatile authority/],
  ['copied subscription', row => { row.forkSubscriptionsEmpty = false }, /volatile authority/],
]) {
  test(`blackboard-fork: replay rejects ${fault}`, () => {
    const records = trace.trim().split('\n').map(JSON.parse)
    mutate(records.find(row => row.kind === 'blackboard-fork-check'))
    const failures = []
    scenario.assert({ ...run, records, check(label, ok) { if (!ok) failures.push(label) } })
    assert.equal(failures.length, 1)
    assert.match(failures[0], expected)
  })
}
