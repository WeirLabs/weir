import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverSkillInventory, resolveSkillRoots } from '../../src/capabilities/skill-inventory.js'
import { createSkillSelectionProvider } from '../../src/capabilities/skill-selection-provider.js'
import { createModeSkills, registerModePrompt } from '../../src/modes/prompt.js'
import { skillOptions } from '../../src/modes/coordination.js'
import { createModeCommand } from '../../src/modes/command.js'
import { foldModeState, initialModeState } from '../../src/modes/projection.js'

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

test('real selected Skill files carry per-field display precedence through list and pin load', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'weir-mode-skills-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fixtures = [
    ['both', 'icon: shield\ncolor: purple\nmetadata:\n  icon: bug\n  color: red', { icon: 'shield', color: 'purple' }, { icon: 'shield', color: 'purple' }],
    ['fallback', 'icon: 31\ncolor: "  cyan "\nmetadata:\n  icon: " bug "\n  color: blue', { color: 'cyan' }, { icon: 'bug', color: 'cyan' }],
    ['legacy', 'metadata:\n  icon: terminal\n  color: green', {}, { icon: 'terminal', color: 'green' }],
    ['omitted', 'icon: " "\ncolor: false\nmetadata:\n  icon: null\n  color: " "', {}, {}],
  ]
  for (const [name, fields] of fixtures) {
    await mkdir(join(root, name))
    await writeFile(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Description\n${fields}\n---\nBody`)
  }
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [root] })
  const inventory = (_options, previous) => discoverSkillInventory({ roots, previous, machineId: 'local' })
  const { candidates } = await inventory()
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, inventory, readSelection: async () => candidates.map(row => row.identity) })
  const skills = createModeSkills({ providerFor: () => provider })
  const agent = { id: 'main', session: { id: 'main', header: { cwd: root } } }
  const options = skillOptions(agent)
  const command = createModeCommand({ runtime: { state: initialModeState, openTurn: () => false }, skills, coordinate: async () => ({ warnings: [] }) })
  const selected = await provider.list(options)
  assert.equal(selected.complete, true)
  const badges = await skills.list(agent)
  const display = row => Object.fromEntries(Object.entries(row).filter(([key]) => key === 'icon' || key === 'color'))
  for (const [name, , rawDisplay, badgeDisplay] of fixtures) {
    const candidate = selected.candidates.find(row => row.name === name)
    assert.deepEqual(display(candidate), rawDisplay, `${name}: selection list`)
    assert.deepEqual(display(await provider.get(candidate, options)), rawDisplay, `${name}: selection get`)
    assert.deepEqual(display(badges.find(row => row.id === name)), badgeDisplay, `${name}: catalog badge`)
    const pinned = await skills.load(agent, name)
    assert.equal(pinned.instructions, 'Body')
    assert.deepEqual(display(pinned), badgeDisplay, `${name}: pin load`)
    const result = await command.handler({ agent, rawInput: `pin ${name}` })
    assert.equal(result.kind, 'success')
    const running = foldModeState(initialModeState(), { type: 'command/run', data: { name: 'mode', commandId: 'pin', args: `pin ${name}` } })
    const { active } = foldModeState(running, { type: 'command/done', data: { commandId: 'pin', ...result } })
    assert.equal(active.id, name)
    assert.deepEqual(display(active), badgeDisplay, `${name}: active projection badge`)
  }
})

test('direct and pinned bundle skills give the same conditional tracking and verification rules', async () => {
  const root = fileURLToPath(new URL('../../skills/', import.meta.url))
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [root] })
  const inventory = (_options, previous) => discoverSkillInventory({ roots, previous, machineId: 'local' })
  const { candidates } = await inventory()
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, inventory, readSelection: async () => candidates.map(row => row.identity) })
  const skills = createModeSkills({ providerFor: () => provider })
  const agent = { id: 'main', session: { id: 'main', header: { cwd: root } } }
  const options = skillOptions(agent)
  const selected = await provider.list(options)
  for (const [name, evidence] of [
    ['deep-work', 'TESTS ALONE NEVER PROVE DONE'],
    ['refactor', 'Post-step verification (MANDATORY)'],
    ['remove-ai-slops', 'Lock behavior with regression tests (non-negotiable)'],
  ]) {
    const candidate = selected.candidates.find(row => row.name === name && row.selected)
    const { content } = await provider.get(candidate, options)
    assert.equal((await skills.load(agent, name)).instructions, content)
    const text = content.replace(/\s+/g, ' ')
    assert.ok(text.includes(evidence))
    assert.match(text, /one tracker.*current owner.*prefer Timeline if writable, otherwise Todo if writable/)
    assert.match(text, /Never mirror between them.*neither writable/)
    assert.match(text, /Plan mode wait for approval.*Workers report evidence to the parent/)
    assert.doesNotMatch(text, /todo_write|timeline_(tree|tasks)/)
  }
})
