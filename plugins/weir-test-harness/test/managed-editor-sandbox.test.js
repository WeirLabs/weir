import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { extract, textChunks } from '../src/mock-kit.js'
import scenario from '../src/scenarios/managed-editor-sandbox.js'

function load(file) {
  const path = new URL(`./fixtures/traces/managed-editor-sandbox/${file}.jsonl`, import.meta.url)
  return readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
}

test('exercise requests workspace-write on each mutation and stops after the echo', () => {
  const message = (role, text) => ({ role, content: [{ type: 'text', text }] })
  const messages = [message('user', 'managed-editor-sandbox:exercise')]
  const options = { sessionId: 'exercise', messages }
  const next = () => [...scenario.decide(options, extract(options))]
  const replies = ['Created', '1#RV| alpha\n2#RH| keep', 'Applied', 'write: anchor echo']
  for (const [i, name] of ['write', 'read', 'hash_edit', 'write'].entries()) {
    const chunks = next()
    const calls = chunks.filter(c => c.type === 'block-end').map(c => c.block)
    assert.deepEqual(calls.map(c => c.name), [name])
    const [call] = calls
    assert.equal(call.id, `exercise-${i}`)
    const args = JSON.parse(call.arguments)
    if (name !== 'read') {
      assert.equal(args.sandbox_permissions, 'workspace-write')
      assert.match(args.justification, /\S/)
    }
    messages.push({ role: 'assistant', content: calls }, { ...message('tool', replies[i]), toolCallId: call.id })
  }
  assert.deepEqual(next(), [...textChunks('Done')])
})

test('a clean second exit cannot mask a missing first exit code', async () => {
  const run = await scenario.run({ runProductionPreset: (_, preset) => ({ code: preset === 'weir' ? null : 0, stderr: '' }) })
  assert.notEqual(run.code, 0)
})

for (const [label, mutate] of [
  ['missing result', root => root.tools.splice(5, 1)],
  ['wrong session mode', root => { root.mode = 'workspace-write' }],
  ['unexpected approval', root => root.policyEvents.push('approval/asked')],
  ['missing approval policy', root => { delete root.approval }],
  ['wrong permission', root => { root.tools[4].args.sandbox_permissions = 'danger-full-access' }],
  ['blank reason', root => { root.tools[6].args.justification = '  ' }],
  ['missing permission', root => { delete root.tools[0].args.sandbox_permissions }],
  ['duplicate call', root => root.tools.push(root.tools[0])],
  ['unmanaged writer', (_, requests) => { requests[0].managedToolInRequest = [false] }],
  ['duplicate writer', (_, requests) => { requests[1].tools.push('write') }],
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
