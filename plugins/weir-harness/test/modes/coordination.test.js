import test from 'node:test'
import assert from 'node:assert/strict'
import { createModeCoordinator } from '../../src/modes/coordination.js'
import { initialModeState } from '../../src/modes/projection.js'
import { resolveModePolicy } from '../../src/modes/schema.js'

const route = model => ({ provider: 'provider', model })
function fixture() {
  let model = route('a'), accepted = { revision: 1, selection: { skills: ['a'], mcpServers: [] } }, permission = 'workspace-write'
  const selections = []
  const agent = { model: { current: () => model, select: value => { model = value; selections.push(value.model) } }, session: {} }
  const permissions = () => ({
    current: () => permission,
    resolve: sandbox => ({ sandbox, approval: 'ask' }),
    set: (_session, name) => { permission = name },
  })
  const capabilities = {
    preset: async (_agent, name) => name === 'preset' ? { skills: ['b'], mcpServers: ['loaded'] } : null,
    snapshot: async () => accepted,
    apply: async (_agent, selection, expected) => { assert.equal(expected, accepted.revision); accepted = { revision: expected + 1, selection }; return accepted.revision },
  }
  const llm = { listProviders: () => [{ id: 'provider' }], listModels: async () => [{ id: 'b' }, { id: 'c' }] }
  return { agent, coordinate: createModeCoordinator({ llm, capabilities, permissions }), accepted: () => accepted, permission: () => permission, capabilities, selections }
}

test('applies first available route and Capability Preset and restores both on exit', async () => {
  const { agent, coordinate, accepted, selections } = fixture()
  const state = initialModeState()
  state.activeRecord = await coordinate(agent, state, resolveModePolicy({ model: { chain: [route('missing'), route('b')] }, capabilityPreset: 'preset' }, 'profile'))
  assert.deepEqual(state.activeRecord.warnings, [])
  assert.deepEqual(selections, ['b'])
  assert.deepEqual(accepted().selection.skills, ['b'])
  await coordinate(agent, state, null)
  assert.deepEqual(selections, ['b', 'a'])
  assert.deepEqual(accepted().selection.skills, ['a'])
})

test('manual overrides survive and missing presets and permission escalation warn', async () => {
  const { agent, coordinate, accepted, capabilities, permission } = fixture()
  const state = initialModeState()
  state.activeRecord = await coordinate(agent, state, resolveModePolicy({ model: route('b'), capabilityPreset: 'preset', permissionPreset: 'danger-full-access' }, 'project'))
  assert.match(state.activeRecord.warnings[0], /Project modes cannot escalate/)
  assert.equal(permission(), 'workspace-write')
  await capabilities.apply(agent, { skills: ['manual'], mcpServers: [] }, 2)
  agent.model.select(route('c'))
  const result = await coordinate(agent, state, resolveModePolicy({ model: route('missing'), capabilityPreset: 'missing', permissionPreset: 'read-only' }, 'project'))
  assert.deepEqual(agent.model.current(), route('c'))
  assert.deepEqual(accepted().selection.skills, ['manual'])
  assert.equal(permission(), 'read-only')
  assert.equal(result.warnings.length, 2)
  assert.match(result.warnings[1], /Preset not found/)
})

test('cancelling a pending mode restores its preparatory model even with restore disabled', async () => {
  const { agent, coordinate, selections } = fixture()
  const state = initialModeState()
  state.pendingRecord = await coordinate(agent, state, resolveModePolicy({ model: { ...route('b'), restoreOnExit: false } }, 'profile'), { inTurn: true })
  await coordinate(agent, state, null, { cancel: true, inTurn: true })
  assert.deepEqual(selections, ['b', 'a'])
})

test('cancelling a queued exit returns to the active mode rather than its entry baseline', async () => {
  const { agent, coordinate, accepted } = fixture()
  const state = initialModeState()
  state.activeRecord = await coordinate(agent, state, resolveModePolicy({ model: route('b'), capabilityPreset: 'preset' }, 'profile'))
  state.pendingRecord = await coordinate(agent, state, null, { inTurn: true })
  assert.deepEqual(agent.model.current(), route('a'))
  assert.deepEqual(accepted().selection.skills, ['a'])
  const result = await coordinate(agent, state, null, { cancel: true, inTurn: true })
  assert.deepEqual(agent.model.current(), route('b'))
  assert.deepEqual(accepted().selection.skills, ['b'])
  assert.equal(result.rebasedCapabilitiesRevision, accepted().revision)
})
