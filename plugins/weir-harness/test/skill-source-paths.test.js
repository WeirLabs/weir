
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
