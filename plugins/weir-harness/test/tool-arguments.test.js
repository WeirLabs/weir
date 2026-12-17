import assert from 'node:assert/strict'
import { test } from 'node:test'
import { argumentError, isBoolean, isRecord, nonBlank, positiveNumber } from '../src/shared/tool-arguments.js'

test('field checks do not coerce or rewrite frozen arguments', () => {
  const input = Object.freeze({ text: '  data\n', list: Object.freeze([]), flag: false })
  assert.ok(isRecord(input) && nonBlank(input.text) && isBoolean(input.flag))
  assert.equal(input.text, '  data\n')
  for (const value of [input.missing, null, '', ' \t', 0, input.list]) {
    assert.deepEqual([isRecord(value), nonBlank(value), isBoolean(value), positiveNumber(value)], [false, false, false, false])
  }
  for (const value of [true, '15', Infinity, NaN, -1]) assert.equal(positiveNumber(value), false)
  assert.ok(positiveNumber(0.5))
  assert.equal(isBoolean('false'), false)
})

test('argument errors preserve code, issue order and effect across both limits', () => {
  const issues = Object.freeze(['first', 'second', 'third', 'fourth', 'fifth'])
  const error = argumentError('BAD_ARGS', issues, 'Nothing started.')
  assert.ok(error instanceof Error)
  assert.equal(error.code, 'BAD_ARGS')
  assert.match(error.message, /^BAD_ARGS: first.*second.*third.*fourth.*omitted.*Nothing started\.$/s)
  assert.doesNotMatch(error.message, /fifth/)
  const long = argumentError('BAD_ARGS', ['field: ' + 'x'.repeat(1024)], 'Nothing started.')
  assert.ok(long.message.length <= 1024)
  assert.match(long.message, /^BAD_ARGS: field: .*omitted.*Nothing started\.$/s)
})
