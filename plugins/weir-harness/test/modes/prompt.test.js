import test from 'node:test'
import assert from 'node:assert/strict'
import { createModeSkills, registerModePrompt } from '../../src/modes/prompt.js'

test('mode variable follows current assembly and never renders for delegated children', async () => {
  let section, variable, assemble, active, drift, selected = true, body = 'First body'
  const ctx = { systemPrompt: { section: value => { section = value }, variable: (name, fn) => { assert.equal(name, 'weir_active_mode'); variable = fn } }, on: (event, fn) => { assert.equal(event, 'system-prompt/assemble'); assemble = fn } }
  const candidate = { provider: 'weir-selected', name: 'tdd', invocation: { userInvocable: true }, description: 'Test', metadata: { color: 'blue' } }
  const provider = { list: async () => ({ complete: true, candidates: [{ ...candidate, selected }] }), get: async () => ({ ...candidate, content: body }) }
  const skills = createModeSkills({ providerFor: () => provider })
  const runtime = { policyFor: () => active, setDrift: (_agent, value) => { drift = value }, skillWarning: () => 'Pinned Skill unavailable.' }
  registerModePrompt(ctx, runtime, skills)
  assert.deepEqual(section, { name: 'weir:custom-mode', order: 640, text: '{{weir_active_mode}}' })
  const root = { agent: { id: 's', session: { header: {} } } }
  const child = { agent: { id: 'c', session: { header: { delegationDepth: 1 } } } }
  const render = async context => {
    const presentation = { sections: [section], contexts: [], variables: { weir_active_mode: variable(context) } }
    return (await assemble(presentation, context, async () => presentation)).variables.weir_active_mode
  }
  assert.equal(await render(root), '')
  active = { kind: 'file', instructions: 'Review only.' }
  assert.equal(await render(root), 'Review only.')
  assert.equal(await render(child), '')
  active = { kind: 'skill', id: 'tdd' }
  assert.equal(await render(root), 'First body')
  body = 'Updated body'
  assert.equal(await render(root), 'Updated body')
  assert.equal((await skills.list(root.agent))[0].color, 'blue')
  assert.equal(await render(child), '')
  selected = false
  assert.equal(await render(root), '')
  assert.equal(drift, 'Pinned Skill unavailable.')
})
