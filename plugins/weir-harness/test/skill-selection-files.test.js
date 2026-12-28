import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rename, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSkillSelectionPlugin } from '../src/capabilities/skill-selection-plugin.js'

test('partial file inventory shows other sources but cannot skip a supplemental name or rewrite Apply', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'skill-apply-'))
  const good = join(home, 'healthy'), bad = join(home, 'broken'), extra = join(home, 'extra')
  await mkdir(good)
  await mkdir(bad)
  await mkdir(join(extra, 'other'), { recursive: true })
  await writeFile(join(good, 'ok.md'), '---\nname: ok\ndescription: Good\n---\nBody')
  await writeFile(join(extra, 'other/SKILL.md'), '---\nname: other\ndescription: Other\n---\nBody')
  let command
  const ctx = {
    skills: { registerProvider(create) { create({ invalidate() {} }) }, layers: { global: { providers: new Map() } } },
    get(name) {
      if (name === 'profileContext') return { home, name: 'it' }
      if (name === 'commands') return { register(item) { if (item.name === 'capabilities') command = item } }
    },
    on() {}, emit() {}, effect(fn) { fn(); return () => {} },
  }
  // Apply opens its own stores. Exercise the supported POSIX path on Linux CI.
  if (process.platform === 'linux') t.mock.property(process, 'platform', 'darwin')
  createSkillSelectionPlugin()(ctx, { machineId: 'it', dshHome: home, agentsHome: home, customSkillDirs: [bad, good], supplementalSkillDirs: [extra] })
  const agent = { id: 'session-body', session: { id: 'session-body', header: { cwd: home } } }
  const call = async rawInput => JSON.parse((await command.handler({ agent, rawInput })).text)
  const apply = (requestId, expectedRevision, skills) => call(`apply ${JSON.stringify({ requestId, expectedRevision, skills, mcpServers: [] })}`)
  assert.equal((await apply('first', 0, ['ok'])).status, 'applied')
  assert.ok((await call('list')).skills.some(row => row.name === 'ok' && row.selected))
  await rename(bad, join(home, 'saved'))
  await symlink(bad, bad)
  const listing = await call('list')
  assert.ok(listing.skills.some(row => row.name === 'ok' && !row.selected))
  assert.ok(listing.skills.some(row => row.status === 'unparsed' && row.scope === 'custom'))
  const refusal = await apply('second', 1, ['other'])
  assert.equal(refusal.status, 'missing')
  assert.equal(refusal.skipped, undefined)
  await rename(bad, join(home, 'link'))
  await rename(join(home, 'saved'), bad)
  assert.ok((await call('list')).skills.some(row => row.name === 'ok' && row.selected))
  assert.equal((await apply('clear', 1, [])).status, 'applied')
})
