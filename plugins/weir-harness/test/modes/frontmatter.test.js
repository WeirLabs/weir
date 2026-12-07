import test from 'node:test'
import assert from 'node:assert/strict'
import { parseModeMarkdown, serializeModeMarkdown } from '../../src/modes/frontmatter.js'
import { resolveModePolicy } from '../../src/modes/schema.js'
import { createModeStore } from '../../src/modes/loader.js'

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

test('the supplied modes are all read-only', () => {
  const { modes, diagnostics } = createModeStore().catalog()
  assert.deepEqual(diagnostics, [])
  assert.deepEqual(modes.map(row => row.id), ['architect', 'ask', 'review'])
  for (const { definition, scope } of modes) {
    const policy = resolveModePolicy(definition, scope)
    assert.equal(policy.tools.preset, 'readonly')
    assert.equal(policy.tools.bash, 'readonly')
    assert.deepEqual(policy.orchestration, { delegation: 'readonly-only', todoDriver: false, worktree: 'deny' })
    assert.ok(policy.instructions.length > 0)
  }
})
