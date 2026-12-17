import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import scenario from '../src/scenarios/managed-editor-sandbox.js'

function load(file) {
  const path = new URL(`./fixtures/traces/managed-editor-sandbox/${file}.jsonl`, import.meta.url)
  return readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
}

for (const [label, mutate] of [
  ['missing result', root => root.tools.splice(5, 1)],
  ['wrong session mode', root => { root.mode = 'workspace-write' }],
  ['unexpected approval', root => root.policyEvents.push('approval/asked')],
  ['missing permission', root => { delete root.tools[0].args.sandbox_permissions }],
  ['duplicate call', root => root.tools.push(root.tools[0])],
  ['unmanaged writer', (_, requests) => { requests[0].managedToolInRequest = [false] }],
  ['wrong model receipt', (_, requests) => { requests[3].managedResult.callId = 'other' }],
  ['wrong emitted tool', (_, requests) => { requests[2].emittedNames = ['write'] }],
  ['echo published', root => { root.echo = '' }],
]) {
  test(`production editor replay rejects ${label}`, () => {
    const records = load('trace')
    const records2 = load('trace2')
    mutate(records2.find(r => r.kind === 'editor'), records2.filter(r => r.emitted))
    const failures = []
    scenario.assert({ code: 0, stderr: '', records, records2, check(name, ok) { if (!ok) failures.push(name) } })
    assert.ok(failures.length && failures.every(name => name.startsWith('weir-creative:')), failures.join(', '))
  })
}
