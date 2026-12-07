import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { findAll, makeReactRuntime } from './helpers/react-test-helpers.js'

const { exports: modes } = await loadClientChunk('lib/client.mode-model.js')
const { exports: capabilities } = await loadClientChunk('lib/client.capability-model.js')
const t = key => modes.dictionaries.zh[key]
const identity = (scope, name) => ({ scope, name, root: `/${scope}`, opaqueId: `${scope}-${name}` })
const selected = identity('user', 'tdd')
const sibling = identity('project', 'tdd')
const unavailable = identity('user', 'broken')
const hidden = identity('user', 'hidden')
const row = (identity, status = 'parsed') => ({ name: identity.name, scope: identity.scope, identity, status })

test('Capabilities only pins exact applied and invocable Skill rows; a draft checkbox never pins', async () => {
  const runtime = makeReactRuntime()
  const jsx = (type, props) => ({ type, ...props })
  const stub = name => name === 'react' ? runtime.react : { jsx, jsxs: jsx }
  const { exports: ui } = await loadClientChunk('lib/client.weir-ui.js', stub)
  const { exports: manager } = await loadClientChunk('lib/client.capability-manager.js', stub)
  const calls = []
  const skill = { kind: 'skill', name: 'tdd', id: 'tdd' }
  let projection = { active: null, pending: null, warnings: [] }
  const channel = { catalog: async () => ({ enabledSkills: [skill, { kind: 'skill', name: 'broken', id: 'broken' }] }) }
  const execute = (sid, target) => modes.executeMode({ execute: async (...args) => {
    calls.push(args)
    return { ok: true, value: { result: { kind: 'success' } } }
  } }, sid, target)
  const props = {
    model: capabilities, sessionId: 's1', useProjection: key => { assert.equal(key, 'weirMode'); return projection },
    loadModePin: async () => ({ model: modes, channel, ui, execute, t }),
    fetchListing: async () => ({ skills: [row(selected), row(sibling), row(unavailable, 'missing'), row(hidden)], mcpServers: [] }),
    fetchReceipt: async () => ({ status: 'applied', revision: 1, warnings: [], effective: {
      skills: ['tdd', 'broken', 'hidden'], skillIdentities: [selected, unavailable, hidden], mcpServers: [], digest: 'a'.repeat(64),
    } }), fetchConditions: async () => [],
  }
  const render = () => { runtime.begin(); const tree = manager.CapabilityManagerPanel(props); runtime.effects(); return tree }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  render(); await settle(); render(); await settle()
  let tree = render()
  const pin = tree => {
    const buttons = findAll(tree, item => item.type === manager.ModePinButton)
    assert.equal(buttons.length, 1)
    return manager.ModePinButton(buttons[0])
  }
  const controls = pin(tree)
  assert.equal(controls['aria-pressed'], false)
  assert.equal(controls['aria-label'], '固定为模式：tdd')
  assert.equal(controls.title, controls['aria-label'])
  assert.equal(ui.WeirIcon(controls.children).width, 16)
  const checkbox = findAll(tree, item => item['aria-label'] === 'tdd — project' && item.checked === false)[0]
  assert.ok(checkbox)
  checkbox.onChange()
  tree = render()
  assert.equal(pin(tree)['aria-pressed'], false)
  assert.deepEqual(calls, [])
  await controls.onClick()
  projection = { ...projection, pending: skill }
  assert.equal(pin(render())['aria-pressed'], false)
  projection = { ...projection, active: skill, pending: null }
  const pressed = pin(render())
  assert.equal(pressed['aria-pressed'], true)
  assert.equal(pressed['aria-label'], '取消固定模式：tdd')
  await pressed.onClick()
  assert.deepEqual(calls, [['s1', '/mode pin tdd', []], ['s1', '/mode off', []]])
})
