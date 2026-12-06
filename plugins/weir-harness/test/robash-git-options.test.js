import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkGitArgs, DEFAULT_TABLES } from '../src/delegate/robash-guard-core.js'

const allowed = new Set([...DEFAULT_TABLES.robashGitAllow, 'unknown-inspection'])

test('Git admits ordinary read-only forms using exact options and value arity', () => {
  for (const args of [
    ['status', '-sb', '--porcelain=v2', '--', 'src'],
    ['log', '--oneline', '-5', '--graph', '--all'],
    ['log', '-n', '10', '--format=%h %s', 'HEAD', '--', 'src'],
    ['diff', '--cached', '--stat', '-U3', 'HEAD', '--', '-literal-path'],
    ['diff', '--name-only', '--diff-filter=AM', '--', 'src'],
    ['show', '--no-patch', 'HEAD'],
    ['blame', '-L', '1,5', '--', 'src/index.js'],
    ['-c', 'core.quotepath=false', 'status'],
    ['grep', '-in', '-e', '-literal-pattern', '--', 'src'],
  ]) assert.equal(checkGitArgs(args, allowed), undefined, JSON.stringify(args))
})

test('Git rejects unsupported option shapes and subcommands without a proven grammar', () => {
  for (const args of [
    ['status', '--fixture-option'], ['status', '-sZ'], ['status', '--short=invalid'],
    ['log', '--max-c', '5'], ['log', '-n'], ['log', '--max-count=word'],
    ['diff', '--fixture-option=value'], ['show', '-Z'], ['rev-parse', '--fixture-option'],
    ['unknown-inspection'], ['-c', 'status.fixture=1', 'status'],
  ]) assert.match(checkGitArgs(args, allowed) ?? '', /read-only agent/, JSON.stringify(args))
})
