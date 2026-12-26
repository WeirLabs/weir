import { test } from 'node:test'
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { realpathSync, mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { createBackground } from '../src/background/index.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'secret workspace '))
  const options = { profileContext: { home: root, name: 'private' }, ownsWorkspace: path => path === root }
  const host = createBackground(options)
  const children = []
  const note = ({ process }) => children.push(process)
  channel('child_process').subscribe(note)
  t.after(async () => {
    channel('child_process').unsubscribe(note)
    await host.close()
    assert.equal(dirname(realpathSync(root)), realpathSync(tmpdir()))
    rmSync(root, { recursive: true, force: true })
  })
  return { root, host, children, options }
}

test('only owned roots and fixed operations reach the lazy private channel', async t => {
  const { host, root, children } = setup(t)
  for (const op of ['run', 'constructor', 'exec', 'write', '__proto__']) {
    assert.deepEqual(await host.run(op, { command: 'secret' }), { ok: false, code: 'INVALID' })
  }
  for (const input of [{ root: '..' }, { root: dirname(root) }, { root: 'x'.repeat(3_000_000) }, { root, command: 'secret' }]) {
    assert.equal((await host.run('workspaceRealpath', input)).ok, false)
  }
  assert.equal(children.length, 0)
  for (let i = 0; i < 2; i++) assert.deepEqual(await host.run('workspaceRealpath', { root }), { ok: true, value: realpathSync(root) })
  assert.equal(children.length, 1)
  assert.ok(!children[0].spawnargs.join(' ').includes(root))
})

test('controlled CPU matches unquoted intent text away from the store', async t => {
  const { host, children } = setup(t)
  const input = { text: '`ignore` HIT', matchers: ['ignore', '^hit', 'hit'], suppressedMatchers: ['never'] }
  assert.deepEqual(await host.run('intentMatch', input), { ok: true, value: { matched: true, suppressed: false } })
  assert.deepEqual(await host.run('intentMatch', { ...input, matchers: ['ignore'] }), { ok: true, value: { matched: false, suppressed: false } })
  assert.equal((await host.run('intentMatch', { ...input, text: 'a'.repeat(3_000_000) })).ok, false)
  assert.equal((await host.run('sqliteReady')).ok, true)
  assert.equal(children.length, 2)
})

test('complete bounded UTF-8 requests survive fragmented transport', async t => {
  const { host } = setup(t)
  const input = { text: '故'.repeat(120000) + 'end', matchers: ['end'], suppressedMatchers: [] }
  assert.deepEqual(await host.run('intentMatch', input), { ok: true, value: { matched: true, suppressed: false } })
})

test('idle helpers do not retain a quiescent headless host', async t => {
  const { host, children } = setup(t)
  assert.equal((await host.run('sqliteReady')).ok, true)
  assert.ok(!process.getActiveResourcesInfo().includes('ProcessWrap'))
  assert.equal(children.length, 1)
  assert.equal((await host.run('sqliteReady')).ok, true)
  assert.equal(children.length, 1)
})

test('rejects sparse matchers, hidden payloads and root getters before starting helpers', async t => {
  const { host, children, root } = setup(t)
  const matchers = ['a']
  matchers.payload = 'b'.repeat(3_000_000)
  for (const list of [matchers, Array(1)]) {
    assert.equal((await host.run('intentMatch', { text: 'a', matchers: list, suppressedMatchers: [] })).code, 'INVALID')
  }
  let touched = false
  const result = await host.run('workspaceRealpath', { get root() { touched = true; return root } })
  assert.equal(result.code, 'INVALID')
  assert.equal(touched, false)
  assert.equal(children.length, 0)
})

test('reloaded bundle shares the live process cap without sharing mount subscriptions', async t => {
  const { cpSync, writeFileSync } = await import('node:fs')
  const { pathToFileURL } = await import('node:url')
  const { root, host, children, options } = setup(t)
  const src = new URL('../src/', import.meta.url)
  // Model two independent module caches (old and new package paths).
  for (const dir of ['background', 'intent-gate', 'taste']) cpSync(new URL(dir, src), join(root, dir), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  const pkg = await import(pathToFileURL(join(root, 'background/index.js')))
  const next = pkg.createBackground(options)
  try {
    const probes = await Promise.all([host.run('sqliteReady'), next.run('sqliteReady')])
    assert.ok(probes.every(result => result.ok))
    assert.equal(children.filter(c => c.exitCode === null && c.signalCode === null).length, 1)
    await host.close()
    assert.equal((await next.run('sqliteReady')).ok, true)
  } finally { await next.close() }
})
