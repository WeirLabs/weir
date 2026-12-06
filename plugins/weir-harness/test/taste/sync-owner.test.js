import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTasteDatabase } from '../../src/taste/store/db.js'
import { TasteEntriesStore } from '../../src/taste/store/entries.js'
import { exportJsonBackup, exportMarkdown } from '../../src/taste/store/export.js'
import { exportSyncOps, importSyncOps } from '../../src/taste/store/sync.js'
import { writeLegacyTaste, legacyEntry, legacyDevice, legacySuppression, orphanOwner, legacyTuple } from '../helpers/taste-legacy-fixture.js'

const repoKey = 'repo_bbbbbbbbbbbbbbbb'
const remoteDevice = 'badd0000-0000-4000-8000-000000000009'
// Real previously published v1 wire shape, not regenerated using the v2 codec.
const v1Entry = { kind: 'weir-taste-op', formatVersion: 1, entity: 'entry', op: 'upsert', entryId: legacyEntry,
  originDeviceId: legacyDevice, revision: 1, createdAt: 100, updatedAt: 200, deletedAt: null,
  payload: { scope: 'workspace', repoKey, repoLabel: 'Drafting', ...legacyTuple, exceptions: [], categories: ['writing'],
    tier: 'hot', status: 'active', userLocked: true, reinforcements: 4, pendingSuggestions: [] } }
const v1Suppression = { kind: 'weir-taste-op', formatVersion: 1, entity: 'suppression', op: 'upsert', suppressionId: legacySuppression,
  originDeviceId: legacyDevice, revision: 1, createdAt: 500, updatedAt: 500, deletedAt: null,
  payload: { scope: 'workspace', repoKey: orphanOwner, fingerprint: 'a'.repeat(64), summary: 'Legacy rejection', entryId: null } }
const line = op => JSON.stringify(op) + '\n'

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'weir-taste-portable-sync-')))
  const stores = []
  t.after(async () => {
    for (const { database } of stores) await database.close()
    rmSync(root, { recursive: true, force: true })
  })
  return (name, version) => {
    const cwd = join(root, name)
    mkdirSync(cwd)
    const file = join(cwd, 'taste.db')
    if (version) writeLegacyTaste(file, { version, repoKey, bindings: [[cwd, repoKey, 'Drafting']] })
    const store = new TasteEntriesStore(openTasteDatabase(file))
    stores.push(store)
    return { cwd, store }
  }
}

test('independent old SQLite upgrades and v1 packet reuse one owner, preserve locks and do not send bindings', async t => {
  const device = setup(t)
  const a = device('old-a', 3), b = device('old-b', 2), c = device('fresh')
  const originalA = a.store.get(legacyEntry)
  const oldWire = line(v1Entry) + line(v1Suppression)
  assert.equal((await importSyncOps(c.store, oldWire)).created, 2)
  assert.equal((await importSyncOps(c.store, oldWire)).skipped, 2)
  assert.equal(c.store.get(legacyEntry).ownerId, repoKey)
  assert.equal(c.store.listSuppressions()[0].ownerId, orphanOwner)
  for (const [from, to] of [[a, b], [b, a]]) {
    const packet = exportSyncOps(from.store)
    assert.equal((await importSyncOps(to.store, packet.jsonl)).skipped, 2)
    assert.equal((await importSyncOps(to.store, packet.jsonl)).skipped, 2)
    assert.equal(to.store.database.db.prepare('SELECT path FROM workspace_bindings').get().path, to.cwd)
    for (const text of [packet.jsonl, JSON.stringify(exportJsonBackup(from.store)), exportMarkdown(from.store).markdown]) {
      assert.doesNotMatch(text, /old-a|old-b|repoKey|repoLabel|workspace_id|workspaceId|Private evidence|Private frozen slice/)
    }
  }
  const update = { ...v1Entry, originDeviceId: remoteDevice, revision: 2, updatedAt: 250,
    payload: { ...v1Entry.payload, userLocked: false, prefer: 'Overwrite locked text', exceptions: ['Exception'] } }
  await importSyncOps(a.store, line(update))
  assert.equal(a.store.get(legacyEntry).prefer, originalA.prefer)
  assert.equal(a.store.get(legacyEntry).userLocked, true)
  assert.deepEqual(a.store.get(legacyEntry).exceptions, ['Exception'])
  assert.equal(exportJsonBackup(a.store).owners.filter(owner => owner.ownerId === repoKey).length, 1)
  assert.equal(c.store.database.db.prepare('SELECT count(*) AS n FROM workspace_bindings').get().n, 0)
})

test('a suppression-only inclusive v2 delta carries its older owner; descriptor changes do not win a revision', async t => {
  const device = setup(t)
  const { store: old } = device('source', 3)
  const { store: fresh } = device('receive')
  const packet = exportSyncOps(old, { sinceUpdatedAt: 500 })
  assert.equal(packet.opCount, 1)
  const op = JSON.parse(packet.jsonl)
  assert.equal(op.formatVersion, 2)
  assert.deepEqual(op.owners.map(owner => owner.ownerId), [orphanOwner])
  assert.equal(op.payload.ownerId, orphanOwner)
  assert.equal((await importSyncOps(fresh, packet.jsonl)).created, 1)
  const before = fresh.listSuppressions()
  const described = { ...op, owners: [{ ...op.owners[0], name: 'Portable rejection' }] }
  assert.equal((await importSyncOps(fresh, line(described))).skipped, 1)
  assert.deepEqual(fresh.listSuppressions(), before)
  for (const owners of [[], [...op.owners, ...op.owners], [{ ...op.owners[0], path: '/private/only' }], [{ ...op.owners[0], name: '/one' }]]) {
    await assert.rejects(importSyncOps(fresh, line({ ...op, owners })), { code: 'INVALID_SYNC_OPS' })
  }
  assert.deepEqual(fresh.listSuppressions(), before)
})
