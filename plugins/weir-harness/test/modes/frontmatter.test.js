import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseModeMarkdown, serializeModeMarkdown } from '../../src/modes/frontmatter.js'
import { resolveModePolicy } from '../../src/modes/schema.js'
import { createModeStore } from '../../src/modes/loader.js'
import { createModeCommand } from '../../src/modes/command.js'
import { initialModeState } from '../../src/modes/projection.js'

test('parse nested maps, flow lists, route sequence and quoted comments', () => {
  const def = parseModeMarkdown(`---
id: deep-review
name: 'Reviewer''s choice'
color: "#aabbcc" # comment
skills: [finder, "test tool"]
tools:
  preset: readonly
  deny:
    - demo
model:
  chain:
    - provider: first
      model: 'a:b'
    - {provider: second, model: fallback}
  restoreOnExit: false
---

# Markdown

---
`)
  assert.equal(def.name, "Reviewer's choice")
  assert.equal(def.color, '#aabbcc')
  assert.equal(def.instructions, '# Markdown\n\n---')
  assert.deepEqual(def.model.chain, [{ provider: 'first', model: 'a:b' }, { provider: 'second', model: 'fallback' }])
  assert.deepEqual(parseModeMarkdown(serializeModeMarkdown(def)), def)
  assert.equal(resolveModePolicy(def, 'profile').tools.bash, 'readonly')
})

test('reject malformed YAML, policy typos, invalid paths and stem mismatches', () => {
  for (const invalid of ['id: escape\nname: A\nname: B', 'id: escape\nname: [broken', 'id: escape\nname: &alias A', 'id: escape\nname: A\ntools:\n  preset: readonli', 'id: escape\nname: A\n   misplaced: nope', 'id: escape\nname: A\n__proto__: pollution']) {
    assert.throws(() => parseModeMarkdown(`---\n${invalid}\n---\n`))
  }
  for (const id of ['../escape', 'a/b', 'a\\b', 'UPPER', 'status']) assert.throws(() => serializeModeMarkdown({ id, name: 'A' }), /mode id/)
  assert.throws(() => parseModeMarkdown('---\nid: ask\nname: A\n---\n', 'review'), /match filename/)
  assert.throws(() => parseModeMarkdown('---\nid: ask\nname: "bad\n---\n'), /Line 3/)
})

test('debug is bundled with full access while the other three built-ins remain read-only', () => {
  const { modes, diagnostics } = createModeStore().catalog()
  assert.deepEqual(diagnostics, [])
  assert.deepEqual(modes.map(row => row.id), ['architect', 'ask', 'debug', 'review'])
  for (const { definition, scope } of modes) {
    assert.equal(scope, 'builtin')
    const policy = resolveModePolicy(definition, scope)
    if (definition.id === 'debug') {
      assert.deepEqual([definition.icon, definition.color], ['bug', 'amber'])
      assert.deepEqual(policy.tools, { preset: 'all', bash: 'all', allow: null, deny: [] })
      assert.deepEqual(policy.orchestration, { delegation: 'allow', todoDriver: true, worktree: 'allow' })
      assert.match(policy.instructions, /reproduce.*hypotheses.*root cause.*regression.*remove/is)
    } else {
      assert.equal(policy.tools.preset, 'readonly')
      assert.equal(policy.tools.bash, 'readonly')
      assert.deepEqual(policy.orchestration, { delegation: 'readonly-only', todoDriver: false, worktree: 'deny' })
      assert.ok(policy.instructions.length > 0)
    }
  }
})

test('/mode lists and activates debug; a project definition shadows it without merging', async t => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'weir-debug-mode-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const store = createModeStore({ cwd })
  let active
  const command = createModeCommand({ runtime: { state: initialModeState, openTurn: () => false }, storeFor: () => store,
    coordinate: async (_agent, _state, policy) => { active = policy; return { warnings: [] } } })
  const agent = { id: 'main', session: { header: { cwd } } }
  const run = rawInput => command.handler({ agent, rawInput })
  assert.match((await run('list')).text, /^debug — Debug \(builtin\)$/m)
  assert.equal((await run('debug')).kind, 'success')
  assert.equal(active.scope, 'builtin')
  assert.match(active.instructions, /^Reproduce the failure first\./)
  assert.equal(active.tools.preset, 'all')
  store.save({ scope: 'project', definition: { id: 'debug', name: 'Project Debug', instructions: 'Project instructions.', tools: { preset: 'readonly' } } })
  const project = store.catalog().modes.find(mode => mode.id === 'debug')
  assert.deepEqual(project.overrides, ['builtin'])
  assert.equal(project.color, undefined)
  assert.equal((await run('debug')).kind, 'success')
  assert.equal(active.scope, 'project')
  assert.equal(active.instructions, 'Project instructions.')
  assert.equal(active.tools.preset, 'readonly')
})
