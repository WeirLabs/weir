import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openTasteDatabase } from '../../src/taste/store/db.js'
import { TasteEntriesStore, tasteFingerprint } from '../../src/taste/store/entries.js'
import { rebuildFts } from '../../src/taste/store/fts.js'
import { bindWorkspace, resolveRepoIdentity } from '../../src/taste/store/repo-key.js'
import { CURRENT_SCHEMA_VERSION, SCHEMA_V1 } from '../../src/taste/store/schema.js'

const example = { when: 'Designing a storage layer', prefer: 'Use SQLite', over: 'Use flat files', because: 'Transactions are atomic' }
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const fixture = async (t, path = ':memory:') => {
  const db = openTasteDatabase(path)
  t.after(() => db.close())
  return { db, store: new TasteEntriesStore(db) }
}
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'weir-taste-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('WAL schema initializes durable IDs, foreign keys and a monotonic store version', async t => {
  const root = directory(t)
  const path = join(root, 'taste.db')
  const { db, store } = await fixture(t, path)
  const pragma = key => Object.values(db.db.prepare(`PRAGMA ${key}`).get())[0]
  assert.equal(pragma('journal_mode'), 'wal')
  assert.equal(pragma('busy_timeout'), 3000)
  assert.equal(pragma('foreign_keys'), 1)
  assert.equal(pragma('user_version'), CURRENT_SCHEMA_VERSION)
  const created = await store.create(example)
  assert.match(created.entryId, uuid)
  assert.match(created.originDeviceId, uuid)
  assert.equal(created.status, 'active')
  assert.equal(created.userLocked, true)
  assert.equal(created.revision, 1)
  assert.equal(store.storeVersion(), 1)
  await db.close()
  const { store: reopened } = await fixture(t, path)
  assert.deepEqual(reopened.get(created.entryId), created)
  assert.equal(reopened.storeVersion(), 1)
  assert.equal((await reopened.create(example)).originDeviceId, created.originDeviceId)
  assert.equal(reopened.storeVersion(), 2)
})

test('v1 upgrades local runtime tables without changing v1 data, revisions or FTS', async t => {
  const file = join(directory(t), 'v1.db')
  const v1 = new DatabaseSync(file)
  v1.exec(`${SCHEMA_V1}; PRAGMA user_version=1; PRAGMA foreign_keys=ON;
    INSERT INTO meta VALUES ('device_id','v1-device'), ('store_version','12');`)
  const store = new TasteEntriesStore({ db: v1, write: fn => fn(v1) })
  const original = store.create({ ...example, scope: 'workspace', repoKey: 'repo_aabbccddeeff0011', status: 'rejected' })
  const originalEvidence = store.addEvidence({ entryId: original.entryId, sessionId: 'session-a', seqStart: 1, seqEnd: 4,
    excerpt: 'v1 evidence', triggerKind: 'explicit_preference', legacySourceKey: 'legacy:test' })
  store.advanceCaptureCursor('session-a', 7, 123)
  const before = ['taste_entries', 'taste_revisions', 'taste_suppressions', 'taste_evidence', 'taste_fts', 'capture_cursors', 'meta'].map(table =>
    [table, v1.prepare(`SELECT * FROM ${table}`).all()])
  v1.close()
  const { db, store: migrated } = await fixture(t, file)
  assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, CURRENT_SCHEMA_VERSION)
  for (const [table, rows] of before) assert.deepEqual(db.db.prepare(`SELECT * FROM ${table}`).all(), rows, table)
  assert.deepEqual(migrated.list({ query: 'SQLite' }), [original])
  assert.deepEqual(migrated.listEvidence(original.entryId), [originalEvidence])
  assert.equal(migrated.storeVersion(), 13)
  assert.deepEqual(db.db.prepare('PRAGMA table_info(taste_doc_suggestions)').all().map(col => col.name),
    ['suggestion_id', 'repo_key', 'repo_label', 'title', 'content', 'target_doc', 'session_id', 'status', 'created_at', 'updated_at'])
  assert.equal((await migrated.addDocSuggestion({ title: 'A fact', content: 'Reproducible evidence.', targetDoc: 'docs/design.md' })).status, 'pending')
})

test('evidence is local, bounded and newest-first; cursor updates are monotonic', async t => {
  const { store } = await fixture(t)
  const { entryId } = await store.create(example)
  const first = await store.addEvidence({ entryId, sessionId: 'one', seqStart: 0, seqEnd: 2, excerpt: 'x'.repeat(450), triggerKind: 'question_answer' })
  const second = await store.addEvidence({ entryId, sessionId: 'two', excerpt: 'newer', triggerKind: 'question_answer' })
  assert.equal(first.excerpt.length, 400)
  assert.deepEqual(store.listEvidence(entryId), [second, first])
  assert.equal(store.hasEvidenceFromSession(entryId, 'one'), true)
  assert.equal(store.hasEvidenceFromSession(entryId, 'other'), false)
  assert.equal(store.hasEvidenceFromSession(entryId, null), false)
  await assert.rejects(store.addEvidence({ entryId, seqStart: 5, seqEnd: 4, excerpt: 'bad range', triggerKind: 'question_answer' }), { code: 'INVALID_INPUT' })
  assert.equal(store.getCaptureCursor('one'), null)
  await Promise.all([store.advanceCaptureCursor('one', 9, 80), store.advanceCaptureCursor('one', 4, 70), store.advanceCaptureCursor('one', 12)])
  assert.deepEqual(store.getCaptureCursor('one'), { sessionId: 'one', lastSeq: 12, lastExtractedAt: 80 })
  assert.equal(store.storeVersion(), 1, 'local evidence and cursor updates do not invalidate prompt cache')
})

test('a future schema is rejected without changing database bytes', t => {
  const file = join(directory(t), 'future.db')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA user_version=99')
  db.close()
  const before = readFileSync(file)
  assert.throws(() => openTasteDatabase(file), { code: 'SCHEMA_TOO_NEW' })
  assert.deepEqual(readFileSync(file), before)
})

test('future schema version held in a live WAL is rejected without checkpointing either file', t => {
  const file = join(directory(t), 'future-wal.db')
  const db = new DatabaseSync(file)
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=${CURRENT_SCHEMA_VERSION + 1}; CREATE TABLE future (key TEXT);`)
    const before = [file, `${file}-wal`].map(path => [path, readFileSync(path)])
    assert.throws(() => openTasteDatabase(file), { code: 'SCHEMA_TOO_NEW' })
    for (const [path, bytes] of before) assert.deepEqual(readFileSync(path), bytes)
  } finally { db.close() }
})

test('validates tuple lengths, enums, categories, exceptions and repository metadata', async t => {
  const { store } = await fixture(t)
  for (const patch of [ { when: ' ' }, { prefer: 'x'.repeat(401) }, { over: null }, { because: 'x'.repeat(601) },
    { status: 'unknown' }, { scope: 'private' }, { tier: 'cold' }, { categories: ['other'] }, { exceptions: 'never' },
    { exceptions: [2] }, { prefer: 'Open /Users/alice/work/repo' }, { exceptions: ['Only at C:\\Work\\Repo'] }, { scope: 'workspace' }, { scope: 'workspace', repoKey: '/Users/name', repoLabel: 'repo' },
    { scope: 'workspace', repoKey: 'repo_aabbccddeeff0011', repoLabel: '/Users/name' } ]) {
    await assert.rejects(store.create({ ...example, ...patch }), { code: 'INVALID_INPUT' })
  }
  assert.throws(() => store.create({ ...example, actor: 'server' }), { code: 'INVALID_INPUT' })
  assert.deepEqual(store.list(), [])
  assert.equal(store.storeVersion(), 0)
  const valid = await store.create({ ...example, because: 'x'.repeat(600), categories: ['ui', 'coding', 'ui'], exceptions: [' A ', 'A'] })
  assert.deepEqual(valid.categories, ['coding', 'ui'])
  assert.deepEqual(valid.exceptions, ['A'])
})

test('search safely handles Chinese phrases and punctuation alongside literal English query syntax', async t => {
  const { store, db } = await fixture(t)
  const a = { repoKey: 'repo_aabbccddeeff0011', repoLabel: 'Acme/alpha' }
  const b = { repoKey: 'repo_aabbccddeeff0022', repoLabel: 'Acme/beta' }
  const one = await store.create({ ...example, prefer: '用纯文本处理错误', categories: ['coding', 'general'], scope: 'workspace', ...a })
  const two = await store.create({ ...example, prefer: '用纯文本处理错误', scope: 'workspace', ...b, status: 'trial' })
  const global = await store.create({ ...example, prefer: 'SQLite OR JSON? Never NEAR arbitrary syntax', tier: 'warm' })
  assert.deepEqual(store.list({ repoKey: a.repoKey, query: '纯文本， “transactions”！', categories: ['coding', 'general'], statuses: ['active'], limit: 1 }).map(x => x.entryId), [one.entryId])
  assert.deepEqual(store.list({ repoKey: b.repoKey, query: '处理错误', scope: 'workspace', status: 'trial' }).map(x => x.entryId), [two.entryId])
  assert.deepEqual(store.list({ repoKey: b.repoKey, query: '"OR" (NEAR) * + :', tier: 'warm' }).map(x => x.entryId), [global.entryId])
  assert.equal(store.list({ query: '？？！ " --', repoKey: a.repoKey }).length, 2)
  await db.write(db => rebuildFts(db))
  assert.equal(store.list({ search: '纯文本', repoKey: a.repoKey }).length, 1)
  await store.update(one.entryId, { prefer: 'New format' })
  assert.equal(store.list({ query: '纯文本', repoKey: a.repoKey }).length, 0)
  assert.equal(store.list({ query: 'New format', repoKey: a.repoKey }).length, 1)
})

test('user lock proposes edits without losing prose; suggestion actions keep immutable history', async t => {
  const { store } = await fixture(t)
  const first = await store.create(example)
  const proposed = await store.update(first.entryId, { prefer: 'A revised approach', addExceptions: ['Emergency fixes'] }, { actor: 'auto_refine' })
  assert.equal(proposed.prefer, first.prefer)
  assert.deepEqual(proposed.exceptions, [])
  assert.equal(proposed.pendingSuggestions.length, 1)
  assert.equal(proposed.revision, 2)
  await assert.rejects(store.update(first.entryId, { because: 'Stale update' }, { expectedRevision: 1 }), { code: 'REVISION_CONFLICT' })
  await store.update(first.entryId, { exceptions: ['User exception'] })
  const accepted = await store.acceptPendingSuggestion(first.entryId, proposed.pendingSuggestions[0].suggestionId)
  assert.deepEqual(accepted.exceptions, ['User exception', 'Emergency fixes'])
  assert.equal(accepted.prefer, 'A revised approach')
  const proposedAgain = await store.update(first.entryId, { prefer: 'Not this one' }, { actor: 'auto_extract' })
  const dismissed = await store.dismissPendingSuggestion(first.entryId, proposedAgain.pendingSuggestions[0].suggestionId)
  assert.equal(dismissed.prefer, accepted.prefer)
  assert.deepEqual(dismissed.pendingSuggestions, [])
  const restored = await store.rollbackRevision(first.entryId, 1)
  assert.equal(restored.revision, 7)
  assert.equal(restored.prefer, example.prefer)
  assert.deepEqual(restored.exceptions, [])
  const revisions = store.revisions(first.entryId)
  assert.deepEqual(revisions.map(x => x.revision), [7, 6, 5, 4, 3, 2, 1])
  assert.deepEqual(revisions.at(-1).snapshot, first)
  assert.equal(revisions.at(-2).actor, 'auto_refine')
})

test('status, tiers, tombstones, suppressions and hard deletion remain consistent', async t => {
  const { store, db } = await fixture(t)
  const { entryId } = await store.create(example)
  await store.setTier(entryId, 'hot')
  await store.setStatus(entryId, 'rejected', { actor: 'user', summary: 'Do not suggest again' })
  const [suppression] = store.listSuppressions()
  assert.equal(suppression.summary, 'Do not suggest again')
  assert.equal(suppression.fingerprint, tasteFingerprint({ ...example, prefer: 'use sqlite!' }))
  await store.rollbackRevision(entryId, 2)
  assert.deepEqual(store.listSuppressions(), [])
  const suppressed = db.db.prepare('SELECT * FROM taste_suppressions').get()
  assert.equal(suppressed.revision, 2)
  assert.ok(suppressed.deleted_at)
  await store.setStatus(entryId, 'rejected')
  assert.equal((await store.removeSuppression(store.listSuppressions()[0].suppressionId)).removed, true)
  assert.deepEqual(store.listSuppressions(), [])
  const tombstone = await store.softDelete(entryId)
  assert.ok(tombstone.deletedAt)
  assert.deepEqual(store.list({ query: 'SQLite' }), [])
  assert.equal(store.list({ includeDeleted: true, query: 'SQLite' }).length, 1)
  await store.rollbackRevision(entryId, 1)
  assert.equal(store.list({ query: 'SQLite' }).length, 1)
  await db.write(db => db.prepare(`INSERT INTO taste_evidence(evidence_id, entry_id, excerpt, trigger_kind, created_at)
    VALUES ('evidence', ?, 'local evidence', 'test', 0)`).run(entryId))
  await store.hardDelete(entryId)
  assert.equal(store.get(entryId), null)
  assert.deepEqual(store.revisions(entryId), [])
  assert.equal(db.db.prepare('SELECT count(*) AS count FROM taste_evidence').get().count, 0)
})

test('repository identities normalize clone URLs and worktree links and do not sync local paths', async t => {
  const root = directory(t)
  const clone = join(root, 'clone')
  const other = join(root, 'other')
  const worktree = join(root, 'linked')
  mkdirSync(join(clone, '.git', 'worktrees', 'linked'), { recursive: true })
  mkdirSync(join(other, '.git'), { recursive: true })
  mkdirSync(join(worktree, 'subdir'), { recursive: true })
  writeFileSync(join(clone, '.git', 'config'), '[remote "origin"]\n url = https://user:password@GitHub.com/WeirLabs/weir.git/\n')
  writeFileSync(join(other, '.git', 'config'), '[remote "origin"]\n url = git@github.com:WeirLabs/weir\n')
  writeFileSync(join(worktree, '.git'), 'gitdir: ../clone/.git/worktrees/linked\n')
  writeFileSync(join(clone, '.git', 'worktrees', 'linked', 'commondir'), '../..\n')
  const repo = resolveRepoIdentity(clone)
  assert.deepEqual(resolveRepoIdentity(other), repo)
  assert.deepEqual(resolveRepoIdentity(worktree), repo)
  assert.deepEqual(resolveRepoIdentity(join(worktree, 'subdir')), repo)
  assert.equal(repo.repoLabel, 'WeirLabs/weir')
  const plain = join(root, 'no-repo')
  mkdirSync(plain)
  const alias = join(root, 'alias')
  symlinkSync(plain, alias, 'junction')
  assert.deepEqual(resolveRepoIdentity(alias), resolveRepoIdentity(plain))
  assert.notEqual(resolveRepoIdentity(plain).repoKey, repo.repoKey)
  assert.equal(resolveRepoIdentity(plain).repoLabel, 'no-repo')
  const { db, store } = await fixture(t)
  const binding = await bindWorkspace(db, clone)
  assert.deepEqual(binding, repo)
  assert.deepEqual(await bindWorkspace(db, clone), repo)
  const entry = await store.create({ ...example, ...binding, scope: 'workspace', workspaceKey: clone })
  await store.setStatus(entry.entryId, 'rejected')
  for (const name of ['taste_entries', 'taste_revisions', 'taste_suppressions', 'meta']) {
    const json = JSON.stringify(db.db.prepare(`SELECT * FROM ${name}`).all())
    assert.ok(!json.includes(root) && !json.includes('password'), name)
  }
  assert.ok(db.db.prepare('SELECT workspace_key FROM workspace_bindings').get().workspace_key.endsWith('/clone'))
})

test('usage stats are bounded to known fields and recall does not invalidate prompt order', async t => {
  const { store } = await fixture(t)
  const { entryId } = await store.create(example)
  assert.equal(await store.incrementStats([entryId, entryId, 'missing'], 'recall_count'), 1)
  assert.equal(store.get(entryId).recallCount, 1)
  assert.equal(store.storeVersion(), 1)
  await store.incrementStats([entryId], 'overridden_count')
  assert.equal(store.get(entryId).overriddenCount, 1)
  await store.incrementStats([entryId], 'applied_count')
  assert.equal(store.get(entryId).appliedCount, 1)
  assert.equal(store.storeVersion(), 2)
  assert.throws(() => store.incrementStats([entryId], 'status'), { code: 'INVALID_INPUT' })
})
