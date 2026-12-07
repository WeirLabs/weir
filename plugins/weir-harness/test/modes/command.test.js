import test from 'node:test'
import assert from 'node:assert/strict'
import { createModeCommand } from '../../src/modes/command.js'
import { createModeSkills } from '../../src/modes/prompt.js'
import { createModeStore } from '../../src/modes/loader.js'
import { initialModeState } from '../../src/modes/projection.js'

test('/mode reads, writes, and refuses a Skill outside accepted selection', async () => {
  let chosen = false, queued = false, calls = 0
  const candidate = { name: 'tdd', provider: 'weir-selected', invocation: { userInvocable: true }, metadata: { icon: 'beaker' } }
  const provider = { list: async () => ({ complete: true, candidates: [{ ...candidate, selected: chosen }] }), get: async () => ({ ...candidate, content: 'Test first.' }) }
  const skills = createModeSkills({ providerFor: () => provider })
  const command = createModeCommand({ runtime: { state: initialModeState, status: initialModeState, openTurn: () => queued }, storeFor: () => createModeStore(), skills,
    coordinate: async () => { calls++; return { warnings: [] } } })
  const invoke = rawInput => command.handler({ rawInput, agent: { id: 's', session: {} } })
  assert.match((await invoke('list')).text, /review — Review/)
  assert.match((await invoke('status')).text, /Default/)
  assert.match((await invoke('pin tdd')).text, /Enable it in Capabilities first/)
  assert.equal(calls, 0)
  chosen = true
  assert.match((await invoke('pin tdd')).text, /Mode: tdd/)
  assert.match((await invoke('pin tdd')).text, /beaker/)
  queued = true
  assert.match((await invoke('review')).text, /Mode queued: Review/)
  assert.equal(calls, 3)
  assert.equal((await invoke('../review')).kind, 'error')
})
