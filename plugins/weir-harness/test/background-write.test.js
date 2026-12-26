import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createBackground } from '../src/background/index.js'
import { openTasteDatabase } from '../src/taste/store/db.js'
import { TasteEntriesStore } from '../src/taste/store/entries.js'
import { channel } from 'node:diagnostics_channel'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

async function setup(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'private taste ')))
  const profileContext = { home, name: 'fixture' }
  const db = openTasteDatabase(join(home, 'weir/profiles/fixture/taste/taste.db'))
  const entries = new TasteEntriesStore(db)
  const entry = await entries.create({ when: 'debugging', prefer: 'logs', over: 'guesswork', because: 'evidence' })
  await db.close()
  const host = createBackground({ profileContext })
  const input = { entryId: entry.entryId, ownerId: null, expectedRevision: 1, tier: 'hot' }
  t.after(async () => {
    await host.close()
    assert.equal(dirname(realpathSync(home)), realpathSync(tmpdir()))
    rmSync(home, { recursive: true, force: true })
  })
  return { host, input, profileContext }
}

const allowed = { isCurrent: () => true }

test('Taste tier changes require current authority, ownership and revision under the write lock', async t => {
  const { host, input } = await setup(t)
  assert.equal((await host.run('tasteSetTier', input)).code, 'DENIED')
  assert.equal((await host.run('tasteSetTier', { ...input, ownerId: 'repo_0123456789abcdef' }, allowed)).code, 'CONFLICT')
  assert.deepEqual(await host.run('tasteSetTier', input, allowed), { ok: true, value: { revision: 2, tier: 'hot' } })
  assert.equal((await host.run('tasteSetTier', input, allowed)).code, 'CONFLICT')
  assert.deepEqual(await host.run('tasteTier', { entryId: input.entryId, ownerId: null }), { ok: true, value: { revision: 2, tier: 'hot' } })
})

test('lost commit receipt freezes only this entry until a fresh authoritative read', async t => {
  const { host, input, profileContext } = await setup(t)
  let lost = false
  const drop = ({ process: child }) => {
    child.once('spawn', () => {
      const emit = child.stdout.emit
      child.stdout.emit = function(event, ...args) {
        if (event === 'data' && args[0].includes('"revision":2')) { lost = true; return true }
        return emit.call(this, event, ...args)
      }
    })
  }
  channel('child_process').subscribe(drop)
  const outcome = await host.run('tasteSetTier', input, { ...allowed, timeoutMs: 1200 })
  channel('child_process').unsubscribe(drop)
  assert.ok(lost)
  assert.equal(outcome.code, 'UNKNOWN')
  await host.close()
  const next = createBackground({ profileContext })
  t.after(() => next.close())
  const change = { ...input, tier: 'warm', expectedRevision: 2 }
  assert.equal((await next.run('tasteSetTier', change, allowed)).code, 'PENDING')
  assert.equal((await next.run('sqliteReady')).ok, true)
  const readback = await next.run('tasteTier', { entryId: input.entryId, ownerId: null })
  assert.deepEqual(readback, { ok: true, value: { revision: 2, tier: 'hot' } })
  assert.deepEqual(await next.run('tasteSetTier', change, allowed), { ok: true, value: { revision: 3, tier: 'warm' } })
})

test('two hosts racing one revision publish exactly once', async t => {
  const { host, profileContext, input } = await setup(t)
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/background-competitor.js', import.meta.url))], {
    timeout: 8000, killSignal: 'SIGKILL', env: { HOME: profileContext.home, DSH_HOME: profileContext.home, ELECTRON_RUN_AS_NODE: '1' },
  })
  let data = ''
  child.stdout.on('data', chunk => { data += chunk })
  const close = once(child, 'close')
  child.stdin.end(JSON.stringify(input))
  const mine = await host.run('tasteSetTier', { ...input, tier: 'warm' }, allowed)
  assert.equal((await close)[0], 0)
  const both = [mine, JSON.parse(data)]
  assert.equal(both.filter(r => r.ok).length, 1)
  assert.equal(both.filter(r => r.code === 'CONFLICT').length, 1)
  assert.equal((await host.run('tasteTier', { entryId: input.entryId, ownerId: null })).value.revision, 2)
})

test('authority revoked while awaiting the helper prevents publication', async t => {
  const { host, input } = await setup(t)
  let current = true
  const pending = host.run('tasteSetTier', input, { isCurrent: () => current })
  await new Promise(resolve => setImmediate(resolve))
  current = false
  assert.equal((await pending).code, 'DENIED')
  assert.equal((await host.run('tasteTier', { entryId: input.entryId, ownerId: null })).value.revision, 1)
})

test('a lost switch receipt does not freeze another session and a switch read permits a new intent', async t => {
  const { host } = await setup(t)
  const drop = ({ process: child }) => child.once('spawn', () => {
    const emit = child.stdout.emit
    child.stdout.emit = function (event, ...args) {
      if (event === 'data' && args[0].includes('"enabled":false')) return true
      return emit.call(this, event, ...args)
    }
  })
  const change = { rootSessionId: 'first', enabled: false }
  channel('child_process').subscribe(drop)
  try {
    assert.equal((await host.run('tasteSetToggle', change, { ...allowed, timeoutMs: 1000 })).code, 'UNKNOWN')
  } finally { channel('child_process').unsubscribe(drop) }
  assert.equal((await host.run('tasteDefault', { ...change, rootSessionId: 'second' }, allowed)).value.data.enabled, false)
  assert.equal((await host.run('tasteDefault', change, allowed)).code, 'PENDING')
  assert.equal((await host.run('tasteToggle', { rootSessionId: 'first' })).value.data.enabled, false)
  assert.equal((await host.run('tasteSetToggle', { ...change, enabled: true }, allowed)).value.data.enabled, true)
})


test('lost file receipt requires the same export identity, not an unrelated database read', async t => {
  const { host, profileContext } = await setup(t)
  const transfer = crypto.randomUUID()
  const input = { transfer, stamp: Date.now(), format: 'jsonl', writeFile: true, sinceUpdatedAt: 0 }
  const drop = ({ process: child }) => child.once('spawn', () => {
    const emit = child.stdout.emit
    child.stdout.emit = function(event, ...args) {
      if (event === 'data' && args[0].includes('"saved":true')) return true
      return emit.call(this, event, ...args)
    }
  })
  channel('child_process').subscribe(drop)
  try {
    assert.equal((await host.run('tasteExport', input, { ...allowed, timeoutMs: 1000 })).code, 'UNKNOWN')
  } finally { channel('child_process').unsubscribe(drop) }
  assert.equal((await host.run('tasteReadback')).ok, true)
  assert.equal((await host.run('tasteExport', input, allowed)).code, 'PENDING')
  const receipt = await host.run('tasteExportReceipt', { transfer, stamp: input.stamp, format: input.format })
  assert.equal(receipt.value.data.saved, true)
  assert.deepEqual(readdirSync(join(profileContext.home, 'weir/profiles/fixture/taste/exports')), [receipt.value.data.fileName])
})
