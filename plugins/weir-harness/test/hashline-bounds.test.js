import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measure } from '../scripts/measure-diff.js'

test('4k localized replacement stays inside a small RSS envelope', () => {
  const sample = measure(4000)
  assert.deepEqual(sample.changedSpans, [[2001, 2001]])
  assert.ok(sample.rssMiB < 48, JSON.stringify(sample))
})

import { diffResult } from '../src/hashline-edit/diff.js'

test('distant edits retain separate contexts and a dense comparison fails explicitly', () => {
  const rows = Array.from({ length: 4000 }, (_, i) => `line ${i}`)
  const result = diffResult('file', rows.join('\n'), rows.with(4, 'a').with(3995, 'b').join('\n'))
  assert.deepEqual(result.changedSpans, [[5, 5], [3996, 3996]])
  assert.equal(result.fragments.length, 2)
  assert.equal(result.fragments[0].newText, 'line 1\nline 2\nline 3\na\nline 5\nline 6\nline 7')
  assert.throws(() => diffResult('file', 'a\n'.repeat(600), 'b\n'.repeat(600)), /diff budget/)
})
