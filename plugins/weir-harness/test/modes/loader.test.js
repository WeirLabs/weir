import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createModeStore } from '../../src/modes/loader.js'

export function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'weir-mode-test-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, 'project'), profileRoot = join(base, 'profile')
  mkdirSync(cwd)
  return { base, cwd, profileRoot, store: createModeStore({ cwd, profileRoot }) }
}

test('discover overrides and isolate malformed files across roots', t => {
  const { store, cwd } = fixture(t)
  store.save({ scope: 'profile', definition: { id: 'review', name: 'Profile Review' } })
  const row = store.save({ scope: 'project', definition: { id: 'review', name: 'Project Review' } })
  assert.deepEqual(row.overrides, ['profile', 'builtin'])
  writeFileSync(join(cwd, '.weir', 'modes', 'broken.md'), '---\ninvalid yaml\n---\n')
  const catalog = store.catalog()
  assert.equal(catalog.definitions.filter(row => row.id === 'review').length, 3)
  assert.equal(catalog.modes.find(row => row.id === 'review').name, 'Project Review')
  assert.equal(catalog.diagnostics.length, 1)
  assert.match(catalog.diagnostics[0].message, /Line 2/)
  store.delete({ scope: 'project', id: 'review' })
  assert.equal(store.catalog().modes.find(row => row.id === 'review').scope, 'profile')
})

test('duplicate rejects collisions and filesystem operations reject links and traversal', t => {
  const { store, cwd, base, profileRoot } = fixture(t)
  const copy = store.duplicate({ sourceScope: 'builtin', id: 'review', scope: 'profile' })
  assert.equal(copy.id, 'review-copy')
  assert.throws(() => store.duplicate({ sourceScope: 'builtin', id: 'review', scope: 'profile', newId: copy.id }), /already exists/)
  assert.throws(() => store.delete({ scope: 'profile', id: '../outside' }), /mode id/)
  const outside = join(base, 'outside.md')
  writeFileSync(outside, 'untouched')
  symlinkSync(outside, join(profileRoot, 'modes', 'redirect.md'))
  assert.throws(() => store.save({ scope: 'profile', definition: { id: 'redirect', name: 'Redirect' } }), /plain mode file/)
  assert.throws(() => store.delete({ scope: 'profile', id: 'redirect' }), /plain mode file/)
  symlinkSync(profileRoot, join(cwd, '.weir'), 'dir')
  assert.throws(() => store.save({ scope: 'project', definition: { id: 'escape', name: 'Escape' } }), /plain mode directory/)
  assert.equal(readFileSync(outside, 'utf8'), 'untouched')
  assert.deepEqual(readdirSync(join(profileRoot, 'modes')).sort(), ['redirect.md', 'review-copy.md'])
})
