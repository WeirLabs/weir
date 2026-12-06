import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createLegacyDecisionSchema } from '../helpers/legacy-decision-fixture.js'
import { inspectLegacyDecisionDb, importLegacyDecisionDb } from '../../src/taste/migration/legacy-decision.js'
import { openTasteDatabase } from '../../src/taste/store/db.js'
import { TasteEntriesStore } from '../../src/taste/store/entries.js'
import { TasteWorkspaces } from '../../src/taste/workspaces.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'weir-taste-migration-'))
  const dbPath = join(root, 'decision.db')
  const db = openTasteDatabase(':memory:')
  t.after(async () => { await db.close(); rmSync(root, { recursive: true, force: true }) })
  const entriesStore = new TasteEntriesStore(db)
  const workspaces = new TasteWorkspaces({ getRegistry: () => null })
  const migrate = options => {
    const pending = new Map()
    return importLegacyDecisionDb({ dbPath, entriesStore, resolveOwner: (db, cwd) => workspaces.importTarget(db, cwd, pending), ...options })
  }
  return { root, dbPath, db, entriesStore, migrate }
}
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const principle = (principleId, text, state = 'active') => ({ principleId, text, state, scope: {}, sources: [] })

function legacyFixture(dbPath, a, b, version) {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=WAL;')
  createLegacyDecisionSchema(db, version)
  const profileNamespace = version === 1 ? 'workspace_key' : 'legacy_origin_alias'
  const profile = db.prepare(`INSERT INTO agent_profiles (agent_id, ${profileNamespace}, name, state, scope_json, user_desc_rev, chain_json, archived_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, '{}', 2, '[]', ?, 0, 1)`)
  profile.run('profile-1', version === 1 ? a : null, 'One', 'enabled', null)
  profile.run('profile-2', version === 1 ? b : null, 'Two', 'archived', 1)
  profile.run('profile-3', version === 1 ? b : null, 'Three', 'disabled', null)
  for (const [agentId, kind, rev, text] of [
    ['profile-1', 'user', 1, 'Obsolete user description'], ['profile-1', 'user', 2, '当前偏好'], ['profile-1', 'generated', 9, 'Speculative text'],
    ['profile-2', 'user', 2, 'Archived text'], ['profile-3', 'user', 1, 'Cleared text'], ['profile-3', 'user', 2, '   '],
  ]) db.prepare('INSERT INTO agent_profile_revisions VALUES (?, ?, ?, ?, 0)').run(agentId, kind, rev, text)
  const snapshots = db.prepare(`INSERT INTO memory_snapshots (snapshot_id, agent_id, version, state, principles_json, generated_description_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '{}', 0, 1)`)
  for (const [snapshot, profile, version, state, principles] of [
    ['old', 'profile-1', 1, 'published', [principle('old', 'Old principle')]],
    ['latest', 'profile-1', 2, 'published', [principle('current', 'Private guidance at ' + a), principle('retired', 'Retired principle', 'retired')]],
    ['rolled', 'profile-1', 3, 'rolled_back', [principle('rollback', 'Rolled back principle')]],
    ['draft', 'profile-1', 4, 'draft', [principle('draft', 'Draft principle')]],
    ['archived', 'profile-2', 1, 'published', [principle('archived', 'Archived guidance')]],
  ]) snapshots.run(snapshot, profile, version, state, JSON.stringify(principles))
  if (version === 2) {
    db.prepare("UPDATE memory_snapshots SET namespace_workspace_key = CASE agent_id WHEN 'profile-1' THEN ? ELSE ? END").run(a, b)
    const add = db.prepare(`INSERT INTO memory_snapshots (snapshot_id, agent_id, version, zone, namespace_workspace_key, state, principles_json, generated_description_json, created_at, updated_at)
      VALUES (?, 'profile-1', ?, ?, ?, 'published', ?, '{}', 0, 1)`)
    add.run('public', 1, 'public', null, JSON.stringify([principle('published', 'Public guidance')]))
    add.run('another', 1, 'workspace', b, JSON.stringify([principle('current', 'Other workspace guidance')]))
  }
  db.close()
}

for (const version of [1, 2]) test(`v${version} import uses latest eligible rows, preserves scope, and leaves source bytes untouched`, async t => {
  const { root, dbPath, db, entriesStore, migrate } = fixture(t)
  const a = join(root, 'workspace-a'), b = join(root, 'workspace-b')
  mkdirSync(a); mkdirSync(b)
  legacyFixture(dbPath, a, b, version)
  const before = hash(dbPath)
  const expected = version === 1 ? 2 : 4
  assert.deepEqual(inspectLegacyDecisionDb(dbPath), { ok: true, schemaVersion: version, count: expected })
  const results = await Promise.all([migrate(), migrate()])
  assert.deepEqual(results.map(r => [r.imported, r.skipped]), [[expected, 0], [0, expected]])
  const entries = entriesStore.list()
  assert.equal(entries.length, expected)
  assert.ok(entries.every(entry => entry.status === 'active' && entry.userLocked && entry.revision === 1))
  assert.ok(entries.every(entry => entriesStore.revisions(entry.entryId)[0].actor === 'migration'))
  const desc = entries.find(entry => entry.prefer === '当前偏好')
  assert.equal(desc.scope, version === 1 ? 'workspace' : 'global')
  const principle = entries.find(entry => entry.prefer === 'Private guidance at the workspace')
  assert.match(principle.ownerId, /^[\da-f-]{36}$/)
  if (version === 1) assert.equal(desc.ownerId, principle.ownerId)
  if (version === 2) {
    assert.equal(entries.find(x => x.prefer === 'Public guidance').scope, 'global')
    assert.notEqual(entries.find(x => x.prefer === 'Other workspace guidance').ownerId, principle.ownerId)
  }
  assert.ok(!JSON.stringify(entries).includes(root))
  const sources = db.db.prepare('SELECT legacy_source_key, excerpt FROM taste_evidence').all()
  assert.equal(new Set(sources.map(x => x.legacy_source_key)).size, expected)
  assert.ok(sources.some(x => x.excerpt.includes(a)))
  assert.equal(hash(dbPath), before)
})

test('workspace-scoped migration does not rehome another workspace’s private guidance', async t => {
  const { root, dbPath, entriesStore, migrate } = fixture(t)
  const a = join(root, 'first'), b = join(root, 'second')
  legacyFixture(dbPath, a, b, 2)
  assert.equal((await migrate({ workspaceKey: b })).imported, 3)
  assert.ok(!entriesStore.list().some(x => x.prefer.startsWith('Private guidance')))
  assert.deepEqual(await migrate(), { ok: true, schemaVersion: 2, imported: 1, skipped: 3 })
})

test('missing, empty, unsupported and corrupt sources return explicit errors without destination writes', async t => {
  const { dbPath, entriesStore, migrate } = fixture(t)
  assert.equal(inspectLegacyDecisionDb(dbPath).error.code, 'LEGACY_MISSING')
  assert.equal((await migrate()).error.code, 'LEGACY_MISSING')
  assert.equal(existsSync(dbPath), false)
  const empty = new DatabaseSync(dbPath)
  assert.equal(inspectLegacyDecisionDb(dbPath).error.code, 'LEGACY_EMPTY')
  empty.exec('CREATE TABLE old (value); PRAGMA user_version=99;')
  empty.close()
  assert.equal(inspectLegacyDecisionDb(dbPath).error.code, 'LEGACY_UNSUPPORTED')
  writeFileSync(dbPath, 'not SQLite')
  const before = hash(dbPath)
  assert.equal((await migrate()).error.code, 'LEGACY_UNREADABLE')
  assert.equal(hash(dbPath), before)
  assert.equal(entriesStore.storeVersion(), 0)
})
