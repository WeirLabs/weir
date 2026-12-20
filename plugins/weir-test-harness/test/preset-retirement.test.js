import assert from 'node:assert/strict'
import test from 'node:test'
import scenario from '../src/scenarios/preset-retirement.js'

test('fresh requests require doctrine and reject even an empty retirement delta or a notice', () => {
  const system = { role: 'system', source: { sections: [{ name: 'orchestrator:doctrine', state: 'active', contentIndex: 0 }] }, content: [{ text: 'Instructions' }] }
  const clean = (...messages) => scenario.observe({ messages, transcript: '' }).cleanPrompt
  assert.equal(clean(), false)
  assert.equal(clean(system), true)
  assert.equal(clean(system, { role: 'system', source: { sections: [{ name: 'weir:custom-mode', state: 'retired' }] } }), false)
  assert.equal(clean(system, { role: 'user', source: { kind: 'weir-mode' } }), false)
})

function boot(preset) {
  const fact = { kind: 'preset-retirement', preset, selected: preset, sessionId: preset, applied: true,
    completed: true, commands: true, rpc: true, services: true, projections: true, todo: true, assembly: true }
  const request = { purpose: 'main', sessionId: preset, tools: ['read', 'write', 'hash_edit', 'delegate', 'todo_write'], cleanPrompt: true, skillListed: true }
  return { fact, requests: [{ ...request, emittedNames: ['todo_write'] }, { ...request, lastTool: 'Updated todo list: 0 pending' }] }
}

test('neither boot can pass on missing observations or a different session’s request', () => {
  for (const preset of ['weir', 'weir-creative']) {
    const passes = mutate => {
      const first = boot('weir'), second = boot('weir-creative')
      mutate(preset === 'weir' ? first : second)
      const checks = []
      scenario.assert({ code: 0, stderr: '', records: [first.fact], records2: [second.fact], requests: first.requests,
        requests2: second.requests, check: (_, ok) => checks.push(ok) })
      return checks.length > 0 && checks.every(Boolean)
    }
    assert.ok(passes(() => {}))
    for (const key of Object.keys(boot(preset).fact)) assert.ok(!passes(({ fact }) => delete fact[key]), key)
    assert.ok(!passes(({ requests }) => requests.pop()))
    assert.ok(!passes(({ requests }) => { requests[1].sessionId = 'other' }))
    assert.ok(!passes(({ requests }) => delete requests[0].cleanPrompt))
    assert.ok(!passes(({ requests }) => requests[0].tools.push('apply_patch')))
  }
})
