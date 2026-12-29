import { tasteRegistry } from '../helpers/taste-workspace-registry.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TasteBroker } from '../../src/taste/broker.js'
import { openTasteDatabase } from '../../src/taste/store/db.js'
import { TasteEntriesStore } from '../../src/taste/store/entries.js'
import { exportJsonBackup } from '../../src/taste/store/export.js'
import { writeLegacyTaste, legacyEntry, legacyDevice, legacyRevision, historyOwner, patchOwner, orphanOwner } from '../helpers/taste-legacy-fixture.js'

const draftOwner = 'repo_1000000000000001'
const origin = 'example.test/namespace/shared'
const ambiguousOwner = `repo_${createHash('sha256').update(origin).digest('hex').slice(0, 16)}`
function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'weir-taste-upgrade-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

for (const version of [1, 2, 3]) test(`SQLite v${version} upgrades once with one portable owner directory and intact history`, async t => {
  const root = setup(t)
  const file = join(root, 'taste.db')
  const bindings = [['Drafts', draftOwner], ['clone-a', ambiguousOwner], ['clone-b', ambiguousOwner]].map(([name, id]) => {
    const path = join(root, name)
    mkdirSync(path)
    if (id === ambiguousOwner) {
      mkdirSync(join(path, '.git'))
      writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\nurl=https://${origin}.git\n`)
    }
    return [path, id, name]
  })
  const snapshot = writeLegacyTaste(file, { version, repoKey: draftOwner, bindings, tombstone: true })
  let database = openTasteDatabase(file)
  try {
    const store = new TasteEntriesStore(database)
    assert.equal(database.db.prepare('PRAGMA user_version').get().user_version, 4)
    assert.deepEqual(exportJsonBackup(store).owners.map(owner => owner.ownerId).sort(), [draftOwner, ambiguousOwner, historyOwner, patchOwner, orphanOwner].sort())
    assert.deepEqual(database.db.prepare('SELECT owner_id,path FROM workspace_bindings').all().map(row => ({ ...row })), [{ owner_id: draftOwner, path: bindings[0][0] }])
    assert.equal(exportJsonBackup(store).owners.find(owner => owner.ownerId === ambiguousOwner).gitHint, ambiguousOwner)
    const entry = store.get(legacyEntry)
    assert.deepEqual([entry.ownerId, entry.originDeviceId, entry.revision, entry.userLocked, entry.deletedAt, entry.appliedCount], [draftOwner, legacyDevice, 2, true, 200, 3])
    assert.equal(entry.pendingSuggestions[0].patch.ownerId, patchOwner)
    assert.equal(store.listEvidence(legacyEntry)[0].excerpt, 'Private evidence')
    assert.equal(store.getCaptureCursor('session-old').lastSeq, 2)
    assert.equal(store.listSuppressions()[0].ownerId, orphanOwner)
    assert.equal(store.revisions(legacyEntry)[0].snapshot.ownerId, historyOwner)
    assert.equal(store.revisions(legacyEntry)[0].revisionId, legacyRevision)
    assert.equal(database.db.prepare('SELECT snapshot_json FROM taste_revisions').get().snapshot_json, snapshot)
    const restored = await store.rollbackRevision(legacyEntry, 1)
    assert.equal(restored.ownerId, historyOwner)
    assert.equal(restored.entryId, legacyEntry)
    assert.equal(restored.revision, 3)
    assert.equal(restored.deletedAt, null)
    assert.equal(store.list({ ownerId: historyOwner, query: 'drafting' }).length, 1)
    assert.equal(store.list({ ownerId: draftOwner, query: 'drafting' }).length, 0)
    const before = exportJsonBackup(store, { exportedAt: 1 })
    await database.close()
    database = openTasteDatabase(file)
    assert.deepEqual(exportJsonBackup(new TasteEntriesStore(database), { exportedAt: 1 }), before)
    assert.deepEqual(database.db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { await database.close() }
})

test('failed SQLite owner migration rolls back schema and original data', t => {
  const file = join(setup(t), 'taste.db')
  writeLegacyTaste(file, { repoKey: draftOwner, invalid: true })
  assert.throws(() => openTasteDatabase(file), SyntaxError)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
    assert.equal(db.prepare('SELECT repo_key FROM taste_entries').get().repo_key, draftOwner)
    assert.equal(db.prepare('SELECT snapshot_json FROM taste_revisions').get().snapshot_json, '{invalid')
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='taste_owners'").get(), undefined)
  } finally { db.close() }
})
test('an inconclusive legacy remote stays unbound and can match after repair', async t => {
  const home = setup(t), path = join(home, 'clone')
  mkdirSync(join(path, '.git'), { recursive: true })
  const row = { id: 'clone', path, title: 'Project', sessionIds: [] }
  const broker = new TasteBroker({ profileContext: { home, name: 'migration' },
    workspaceRegistry: tasteRegistry([row]) })
  t.after(() => broker.close())
  const file = broker.databasePath()
  mkdirSync(join(file, '..'), { recursive: true })
  writeLegacyTaste(file, { repoKey: ambiguousOwner, bindings: [[path, ambiguousOwner, 'Project']] })
  await broker.reconcileWorkspaces()
  assert.equal((await broker.listWorkspaces()).workspaces[0].ownerId, null)
  writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\nurl=https://${origin}.git\n`)
  await broker.reconcileWorkspaces()
  assert.equal((await broker.listWorkspaces()).workspaces[0].ownerId, ambiguousOwner)
})
