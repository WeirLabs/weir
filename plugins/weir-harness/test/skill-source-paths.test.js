
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, symlink, mkdir, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceKeyOf } from '../src/capabilities/preset-library.js'

test('workspace aliases share defaults but an unresolved link cannot create another workspace', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'ws-'))
  const alias = join(cwd, 'alias')
  await symlink(cwd, alias)
  assert.equal(await workspaceKeyOf({ cwd: alias }), await workspaceKeyOf({ cwd }))
  const loop = join(cwd, 'loop')
  await symlink(loop, loop)
  await assert.rejects(async () => workspaceKeyOf({ cwd: loop }), /workspace/i)
})

import { findProjectRoot, discoverSkillInventory, resolveSkillRoots } from '../src/capabilities/skill-inventory.js'

test('an inaccessible inner Git marker cannot lend the outer project its skills', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const outer = await mkdtemp(join(tmpdir(), 'git-'))
  const inner = join(outer, 'inner')
  await mkdir(join(outer, '.git'))
  await mkdir(inner)
  await writeFile(join(inner, '.git'), 'gitdir: elsewhere')
  await chmod(inner, 0)
  try {
    await assert.rejects(findProjectRoot(inner), /project/i)
  } finally { await chmod(inner, 0o700) }
  assert.equal(await findProjectRoot(inner), inner)
})

import { partitionUnresolvedSkills } from '../src/capabilities/skill-applicability.js'

test('a dangling project alias does not prove a draft skill belongs elsewhere', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'project-'))
  const path = join(projectRoot, '.agents', 'skills')
  await mkdir(join(projectRoot, '.agents'))
  await symlink(join(projectRoot, 'missing'), path)
  const identity = { scope: 'project', name: 'here', root: join(projectRoot, 'missing') }
  const roots = [{ scope: 'project', projectRoot, path }]
  assert.deepEqual(await partitionUnresolvedSkills([identity], { roots, complete: true }), { skipped: [], unknown: ['here'] })
})

import { supplementalSkillKnown } from '../src/capabilities/skill-selection-plugin.js'

test('only bounded matching supplemental skills can justify skipping an unresolved name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'supplement-'))
  await mkdir(join(root, 'example'))
  const file = join(root, 'example', 'SKILL.md')
  const header = '---\nname: example\ndescription: Example\n---\n'
  await writeFile(file, header)
  assert.equal(await supplementalSkillKnown([root], 'example'), true)
  await writeFile(file, header + 'x'.repeat(3 * 1024 * 1024))
  assert.equal(await supplementalSkillKnown([root], 'example'), false)
})

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

test('a writerless supplemental FIFO is not knowledge and cannot stall other names', { skip: process.platform === 'win32', timeout: 3000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'fifo-'))
  await mkdir(join(root, 'pipe'))
  await promisify(execFile)('mkfifo', [join(root, 'pipe', 'SKILL.md')])
  assert.equal(await supplementalSkillKnown([root], 'pipe'), false)
  await mkdir(join(root, 'ok'))
  await writeFile(join(root, 'ok', 'SKILL.md'), '---\nname: ok\n---\n')
  assert.equal(await supplementalSkillKnown([root], 'ok'), true)
})

test('writerless flat and directory Skills are diagnosed without suppressing healthy metadata', { skip: process.platform === 'win32', timeout: 3000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ordinary-'))
  await mkdir(join(root, 'pipe'))
  await promisify(execFile)('mkfifo', [join(root, 'pipe', 'SKILL.md'), join(root, 'flat.md')])
  await writeFile(join(root, 'good.md'), '---\nname: good\ndescription: Healthy\n---\nBody')
  const roots = await resolveSkillRoots({ includeDefaultRoots: false, customSkillDirs: [root] })
  const result = await discoverSkillInventory({ roots, machineId: 'test' })
  assert.equal(result.complete, false)
  assert.deepEqual(result.candidates.map(row => row.reason ?? row.name), ['not-regular', 'good', 'not-regular'])
})
