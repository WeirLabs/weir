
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

import { findProjectRoot } from '../src/capabilities/skill-inventory.js'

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
