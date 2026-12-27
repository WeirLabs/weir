import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, writeFile, symlink } from 'node:fs/promises'
import { resolveSkillRoots, discoverSkillInventory } from '../src/capabilities/skill-inventory.js'
import { createSkillSelectionProvider } from '../src/capabilities/skill-selection-provider.js'
import { supplementalSkillKnown } from '../src/capabilities/skill-selection-plugin.js'

const installed = { skip: !process.versions.electron || !process.env.DSH_INSTALL_DIR }
const names = ['dsh-doc', 'dsh-upgrade-plugin']
const preset = () => join(process.env.DSH_INSTALL_DIR, '..', 'dsh-agent-preset', 'skills')

test('creative preset exposes and loads both installed development Skills by selected identity', installed, async t => {
  const roots = await resolveSkillRoots({ customSkillDirs: [preset()], includeDefaultRoots: false })
  const inventory = () => discoverSkillInventory({ roots, machineId: 'archive-test' })
  const snapshot = await inventory()
  assert.equal(snapshot.complete, true)
  assert.deepEqual(snapshot.candidates.map(c => c.name).sort(), names)
  const view = createSkillSelectionProvider({ control: { invalidate() {} }, inventory,
    readSelection: async () => snapshot.candidates.map(c => c.identity) })
  t.after(() => view.dispose?.())
  const options = { cwd: process.cwd(), scope: { session: { id: 'archive' } } }
  const { candidates } = await view.list(options)
  for (const name of names) {
    const result = await view.get(candidates.find(c => c.name === name), options)
    assert.equal(result?.name, name)
    assert.ok(result.content.length > 0)
  }
})

test('supplemental lookup recognizes only installed development Skills', installed, async () => {
  for (const name of names) assert.equal(await supplementalSkillKnown([preset()], name), true, name)
  assert.equal(await supplementalSkillKnown([preset()], 'office'), false)
})

test('a lookalike app.asar directory keeps ordinary links, digest checks and size limits', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lookalike-'))
  const root = join(home, 'app.asar/dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills')
  const file = join(root, 'dsh-doc/SKILL.md')
  await mkdir(join(root, 'dsh-doc'), { recursive: true })
  const text = '---\nname: dsh-doc\ndescription: local\n---\n'
  await writeFile(file, text + 'local')
  const alias = join(home, 'alias')
  await symlink(root, alias, 'junction')
  const roots = await resolveSkillRoots({ customSkillDirs: [alias], includeDefaultRoots: false })
  const inventory = () => discoverSkillInventory({ roots, machineId: 'local' })
  const [row] = (await inventory()).candidates
  assert.match((await row.load()).content, /local/)
  await writeFile(file, text + 'other')
  await assert.rejects(row.load(), /changed/)
  await writeFile(file, text + 'x'.repeat(2 * 1024 * 1024))
  assert.equal((await inventory()).candidates[0].reason, 'too-large')
  assert.equal(await supplementalSkillKnown([root], 'dsh-doc'), false)
})
