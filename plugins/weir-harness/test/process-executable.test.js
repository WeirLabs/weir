import { describe, expect, it } from './helpers.js'
import { chmodSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { augmentedPath, extraBinDirectories, resolveExecutable } from '../src/process/index.js'

function binFixture(t, name, mode = 0o755) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'weir-bin-'))
  t.after(() => temp.remove())
  const bin = join(temp.path, name)
  // Resolution checks file permissions, not the contents of the executable.
  writeFileSync(bin, '#!/bin/sh\n')
  if (process.platform !== 'win32') chmodSync(bin, mode)
  return { dir: temp.path, bin }
}

describe('lsp executable resolution', async () => {
  it('prefers the subprocess service resolver', async () => {
    const subprocess = { resolveExecutable: async () => '/service/bin/thing' }
    expect(await resolveExecutable(subprocess, 'thing', [])).toBe('/service/bin/thing')
  })

  it('falls back to the extended directories when the service cannot resolve', async t => {
    const { dir, bin } = binFixture(t, 'custom-ls')
    const subprocess = { resolveExecutable: async () => {
      throw Object.assign(new Error('not found'), { code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
    } }
    expect(await resolveExecutable(subprocess, 'custom-ls', [dir], { platform: 'darwin' })).toBe(bin)
    expect(await resolveExecutable(subprocess, 'absent-thing', [dir], { platform: 'darwin' })).toBe(undefined)
  })

  it('passes absolute paths through when executable', async t => {
    const { dir, bin } = binFixture(t, 'abs-ls')
    expect(await resolveExecutable({}, bin, [], { platform: 'darwin' })).toBe(bin)
    expect(await resolveExecutable({}, join(dir, 'missing'), [], { platform: 'darwin' })).toBe(undefined)
  })

  // The execute bit is a POSIX property: NTFS grants X_OK to every existing
  // file, so this assertion would be vacuous on Windows and is skipped there.
  const posixOnly = process.platform === 'win32' ? it.skip : it
  posixOnly('rejects a regular file without the execute bit (POSIX)', async t => {
    const { dir, bin: plain } = binFixture(t, 'plain-ls', 0o644)
    expect(await resolveExecutable({}, plain, [], { platform: 'linux' })).toBe(undefined)
    expect(await resolveExecutable({}, 'plain-ls', [dir], { platform: 'linux' })).toBe(undefined)
  })

  it('lists the standard well-known directories with nvm versions', async () => {
    const dirs = await extraBinDirectories({ HOME: '/Users/tester' }, 'darwin')
    expect(dirs).toContain('/opt/homebrew/bin')
    expect(dirs).toContain('/usr/local/bin')
    expect(dirs).toContain(join('/Users/tester', '.npm-global', 'bin'))
    expect(dirs).toContain(join('/Users/tester', '.cargo', 'bin'))
  })

  it('augmentedPath prepends the extra directories and keeps the existing PATH', async () => {
    const path = await augmentedPath({ HOME: '/Users/tester', PATH: '/usr/bin:/bin' }, 'darwin')
    const segments = path.split(':')
    expect(segments[0]).toBe('/opt/homebrew/bin')
    expect(segments).toContain('/usr/bin')
    expect(segments).toContain('/bin')
    expect(new Set(segments).size).toBe(segments.length) // deduped
  })
})

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'

it('nvm bin directories are prepended in order and traversal overflow is not a partial PATH', async t => {
  const home = mkdtempDisposableSync(join(tmpdir(), 'weir-nvm-'))
  t.after(() => home.remove())
  const root = join(home.path, '.nvm', 'versions', 'node')
  mkdirSync(join(root, 'v22', 'bin'), { recursive: true })
  const path = () => augmentedPath({ HOME: home.path, PATH: '/usr/bin' }, 'darwin')
  assert.equal((await path()).split(':')[0], join(root, 'v22', 'bin'))
  for (let i = 0; i < 128; i++) mkdirSync(join(root, `v${i}.1`))
  await assert.rejects(async () => path(), /limit|unavailable/i)
})

it('rejects over-budget directory lists rather than reporting a missing command', async () => {
  await assert.rejects(resolveExecutable({}, 'missing', Array(5000).fill('/missing')), /limit/i)
})

it('an unavailable service does not prove absence and does not disclose its error', async () => {
  const service = { async resolveExecutable() { throw Object.assign(Error('private location'), { code: 'EIO' }) } }
  await assert.rejects(resolveExecutable(service, 'missing', []), error => /unavailable/i.test(error.message) && !/private/.test(error.message))
})

it('nvm path segments cannot inject an extra PATH entry', async t => {
  if (process.platform === 'win32') return t.skip('colon is not a Windows directory name')
  const home = mkdtempDisposableSync(join(tmpdir(), 'weir-path-'))
  t.after(() => home.remove())
  mkdirSync(join(home.path, '.nvm/versions/node/v20:.'), { recursive: true })
  await assert.rejects(augmentedPath({ HOME: home.path }, 'darwin'), /unavailable|invalid/i)
})
