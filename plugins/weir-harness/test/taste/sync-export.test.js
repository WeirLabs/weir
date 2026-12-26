import { openTasteDatabase } from '../../src/taste/store/db.js'
import { TasteEntriesStore } from '../../src/taste/store/entries.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TasteBroker } from '../../src/taste/broker.js'
import { createTasteAudit } from '../../src/taste/audit.js'
import { flushAudit } from '../../src/shared/audit.js'
import { createTasteRemoteService } from '../../src/taste/remote.js'
import { TasteContractError } from '../../src/taste/store/contracts.js'
import { assertNoLocalPaths, canonicalJson, computeDecayHints, exportJsonBackup, exportMarkdown,
  TASTE_EXPORT_DIR, TASTE_EXPORT_MAX_BYTES, writeTasteExportFile } from '../../src/taste/store/export.js'
import { compareVersions, exportSyncOps, importSyncOps, parseSyncOpsJsonl } from '../../src/taste/store/sync.js'

const day = 86_400_000
const tuple = { when: 'Reviewing architecture', prefer: 'Use small modules', over: 'Use one large module', because: 'Focused code is easier to review' }
const jsonl = (...ops) => ops.map(op => `${JSON.stringify(op)}\n`).join('')
const sha256 = value => createHash('sha256').update(value).digest('hex')
const close = (code, secret = '') => error => error instanceof TasteContractError && error.code === code && (!secret || !error.message.includes(secret))
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'weir-taste-sync-'))
  const brokers = []
  t.after(async () => {
    await Promise.all(brokers.map(broker => broker.close()))
    await Promise.all(brokers.map(broker => flushAudit(dirname(broker.databasePath()))))
    rmSync(root, { recursive: true, force: true })
  })
  const device = (name, audit) => {
    const home = join(root, name)
    const broker = new TasteBroker({ profileContext: { home, name: 'sync-test' }, audit })
    brokers.push(broker)
    const db = openTasteDatabase(broker.databasePath())
    t.after(() => db.close())
    return { broker, store: new TasteEntriesStore(db), remote: createTasteRemoteService({ broker: () => broker }), home }
  }
  return { root, device }
}

function repoAt(home) {
  const path = join(home, 'my-repo')
  mkdirSync(path, { recursive: true })
  execFileSync('git', ['init', '-q', path])
  execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'https://example.test/team/my-repo.git'])
  return path
}

test('Markdown and JSON backup export only authoritative data, with a canonical checksum', async t => {
  const { device } = fixture(t)
  const { broker, store, remote, home } = device('alice-laptop')
  const workspaceKey = repoAt(home)
  const scoped = await broker.remember({ ...tuple, scope: 'workspace' }, { header: { cwd: workspaceKey } })
  await store.addEvidence({ entryId: scoped.entryId, sessionId: 'secret-session-id', excerpt: `Secret excerpt at ${workspaceKey}`, triggerKind: 'explicit_preference' })
  await store.setSessionAutoAnswer('secret-session-id', true)
  await store.advanceCaptureCursor('secret-session-id', 1, 10)
  for (const status of ['active', 'trial', 'candidate', 'disabled', 'rejected']) await store.create({ ...tuple, status, prefer: `Preference-${status}` })
  const tombstone = await store.create({ ...tuple, prefer: 'Hidden tombstone' })
  await store.softDelete(tombstone.entryId)
  const rejected = store.listSuppressions()[0]
  await store.removeSuppression(rejected.suppressionId)
  await store.create({ ...tuple, status: 'rejected', prefer: 'Suppressed prose' })

  const markdownView = exportMarkdown(store)
  assert.equal(markdownView.entryCount, 5)
  for (const title of ['Global', 'Workspace: my-repo', 'Active', 'Trial', 'Candidate', 'Disabled', 'Suppressions (1)']) {
    assert.ok(markdownView.markdown.includes(title), title)
  }
  for (const field of ['When', 'Prefer', 'Over', 'Because', 'Exceptions', 'Categories', 'Tier', 'Status']) assert.ok(markdownView.markdown.includes(`**${field}:**`))
  assert.doesNotMatch(markdownView.markdown, /Hidden tombstone|Preference-rejected/)
  const backup = exportJsonBackup(store, { exportedAt: 123 })
  const { integrity, ...body } = backup
  assert.deepEqual(integrity, { algorithm: 'sha256', value: sha256(canonicalJson(body)) })
  assert.equal(canonicalJson({ z: [null, { b: 1, a: 2 }], 10: 1, 2: 0 }), '{"10":1,"2":0,"z":[null,{"a":2,"b":1}]}')
  assert.equal(backup.kind, 'weir-taste-backup')
  assert.equal(backup.formatVersion, 2)
  assert.equal(backup.exportedAt, 123)
  assert.equal(backup.originDeviceId, scoped.originDeviceId)
  assert.deepEqual(backup.counts, { entries: 8, revisions: 9, suppressions: 2 })
  assert.ok(backup.entries.find(entry => entry.entryId === tombstone.entryId).deletedAt)
  assert.ok(backup.suppressions.find(item => item.suppressionId === rejected.suppressionId).deletedAt)
  for (const [method, field, filename] of [['exportMarkdown', 'markdown', 'preferences'], ['exportJsonBackup', 'json', 'backup'], ['exportSyncOps', 'jsonl', 'ops']]) {
    const saved = await remote[method]({})
    assert.equal(saved.ok, true)
    const { value } = saved
    assert.equal(value.saved, true)
    assert.match(value.fileName, new RegExp(`^taste-${filename}-\\d+-[a-f0-9]{8}\\.(md|json|jsonl)$`))
    assert.equal(value.sha256, sha256(value[field]))
    assert.equal(value.bytes, Buffer.byteLength(value[field]))
    assert.equal(readFileSync(join(dirname(broker.databasePath()), TASTE_EXPORT_DIR, value.fileName), 'utf8'), value[field])
    assert.doesNotMatch(JSON.stringify(value), /alice-laptop|secret-session-id|Secret excerpt|workspaceKey|\"file\":/)
    const preview = await remote[method]({ writeFile: false })
    assert.equal(preview.value.fileName, null)
    assert.equal(preview.value.saved, false)
  }
})

test('atomic writer uses owner-only permissions and never widens or leaves failed files', t => {
  const { root } = fixture(t)
  const path = join(root, 'exports')
  const input = { prefix: 'taste-ops', extension: 'jsonl', content: '偏好\n' }
  const result = writeTasteExportFile(path, input)
  assert.equal(result.bytes, Buffer.byteLength(input.content))
  assert.equal(result.sha256, sha256(input.content))
  assert.equal(statSync(path).mode & 0o777, 0o700)
  assert.equal(statSync(result.file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(path), [result.name])
  const error = new Error(`synthetic failure at ${path}`)
  for (const fs of [
    { writeFileSync(file, content, options) { writeFileSync(file, content, options); throw error } },
    { chmodSync() { throw error } },
    { renameSync() { throw error } },
  ]) {
    assert.throws(() => writeTasteExportFile(path, input, { fs }), close('EXPORT_WRITE_FAILED', path))
    assert.deepEqual(readdirSync(path), [result.name])
  }
  assert.throws(() => writeTasteExportFile(path, { ...input, content: '测'.repeat(Math.floor(TASTE_EXPORT_MAX_BYTES / 3) + 1) }), { code: 'EXPORT_TOO_LARGE' })
  chmodSync(path, 0o500)
  try {
    assert.throws(() => writeTasteExportFile(path, input), close('EXPORT_WRITE_FAILED', path))
    assert.equal(statSync(path).mode & 0o777, 0o500)
    assert.deepEqual(readdirSync(path), [result.name])
  } finally { chmodSync(path, 0o700) }
})

test('two clones sync lock-protected edits, exceptions, FTS tombstones and suppression lift', async t => {
  const { device } = fixture(t)
  const a = device('alice-laptop'), b = device('bob-workstation')
  const alice = repoAt(a.home), bob = repoAt(b.home)
  const target = a.broker.workspaces.targetForSession({ header: { cwd: alice } })
  const initial = await a.broker.entries.create({ ...tuple, status: 'active', actor: 'auto_refine' }, { target })
  const initialOps = (await a.broker.exportSyncOps({ writeFile: false }))
  assert.doesNotMatch(initialOps.jsonl, /alice-laptop|workspaceKey|appliedCount/)
  assert.equal(initialOps.jsonl.endsWith('\n'), true)
  assert.equal(initialOps.sha256, sha256(initialOps.jsonl))
  assert.equal((await b.broker.importSyncOps(initialOps)).created, 1)
  const { entryId } = initial
  await b.broker.reconcileWorkspaces({ session: { header: { cwd: bob } } })
  const [visible] = await b.broker.listEntries({ ownerId: initial.ownerId, status: 'active', query: 'small modules' })
  assert.deepEqual(visible, initial)
  assert.match(b.broker.renderTier1({ agent: { session: { header: { cwd: bob } } } }), /Use small modules/)
  assert.notEqual((await a.broker.exportJsonBackup({ writeFile: false })).counts.entries, 0)
  await a.store.update(entryId, { prefer: 'Use small typed modules', exceptions: ['Exception A'] })
  await b.store.update(entryId, { prefer: 'Use feature folders', exceptions: ['Exception B'], reinforcements: 2, tier: 'hot' }, { actor: 'auto_refine' })
  await b.store.incrementStats([entryId], 'recall_count')
  const originalA = (await a.broker.exportSyncOps({ writeFile: false }))
  const originalB = (await b.broker.exportSyncOps({ writeFile: false }))
  const versionA = a.store.storeVersion()
  assert.deepEqual(await a.broker.importSyncOps(originalB), { totalOps: 1, created: 0, merged: 1, skipped: 0, protectedCount: 1 })
  assert.equal(a.store.storeVersion(), versionA + 1)
  assert.equal((await b.broker.importSyncOps(originalA)).merged, 1)
  for (const { store } of [a, b]) {
    const row = store.get(entryId)
    assert.equal(row.prefer, 'Use small typed modules')
    assert.deepEqual(row.exceptions, ['Exception A', 'Exception B'])
    assert.equal(row.userLocked, true)
    assert.equal(row.tier, 'auto')
    assert.equal(row.reinforcements, 2)
    assert.equal(row.pendingSuggestions.length, 1)
    assert.deepEqual(row.pendingSuggestions[0].patch, { prefer: 'Use feature folders' })
    assert.equal(store.revisions(entryId)[0].actor, 'sync')
  }
  assert.equal(b.store.get(entryId).recallCount, 1)
  assert.equal(b.store.revisions(entryId)[0].snapshot.recallCount, 1)
  assert.equal(a.store.get(entryId).recallCount, 0)
  const mergedVersion = a.store.storeVersion()
  const revisionIds = a.store.revisions(entryId).map(row => row.revisionId)
  const replay = await a.broker.importSyncOps(originalB)
  assert.deepEqual([replay.created, replay.merged, replay.skipped], [0, 0, replay.totalOps])
  assert.equal(a.store.storeVersion(), mergedVersion)
  assert.deepEqual(a.store.revisions(entryId).map(row => row.revisionId), revisionIds)
  await b.broker.importSyncOps((await a.broker.exportSyncOps({ writeFile: false })))
  assert.equal((await a.broker.exportSyncOps({ writeFile: false })).jsonl, (await b.broker.exportSyncOps({ writeFile: false })).jsonl)

  const rejected = await a.store.create({ ...tuple, prefer: 'Suppress duplicate captures', status: 'rejected' })
  const suppression = a.store.listSuppressions()[0]
  const tombstone = await a.store.softDelete(entryId)
  const deletions = (await a.broker.exportSyncOps({ writeFile: false }))
  await b.broker.importSyncOps(deletions)
  assert.equal(b.store.get(entryId).deletedAt, tombstone.deletedAt)
  assert.equal(b.store.database.db.prepare('SELECT count(*) AS n FROM taste_fts WHERE entry_id=?').get(entryId).n, 0)
  assert.equal(b.store.list({ query: 'typed modules' }).length, 0)
  assert.equal(b.store.listSuppressions()[0].entryId, rejected.entryId)
  await b.broker.importSyncOps(originalA)
  assert.notEqual(b.store.get(entryId).deletedAt, null)
  await a.store.removeSuppression(suppression.suppressionId)
  const lift = (await a.broker.exportSyncOps({ writeFile: false }))
  assert.equal(parseSyncOpsJsonl(lift.jsonl).find(op => op.suppressionId === suppression.suppressionId).op, 'delete')
  await b.broker.importSyncOps(lift)
  assert.deepEqual(b.store.listSuppressions(), [])
  await b.broker.importSyncOps(deletions)
  assert.deepEqual(b.store.listSuppressions(), [])
  assert.deepEqual(await b.broker.importSyncOps(lift), { totalOps: 3, created: 0, merged: 0, skipped: 3, protectedCount: 0 })
})

test('inclusive delta ordering and version tie-breaking are stable across packet order', async t => {
  const { device } = fixture(t)
  const { store } = device('source')
  const first = await store.create(tuple)
  const second = await store.create({ ...tuple, status: 'rejected' })
  await store.database.write(db => {
    db.exec('UPDATE taste_entries SET created_at=1, updated_at=10; UPDATE taste_suppressions SET created_at=1, updated_at=10')
  })
  const exported = exportSyncOps(store, { sinceUpdatedAt: 10 })
  assert.equal(exported.latestUpdatedAt, 10)
  const ids = exported.ops.map(op => op.entryId ?? op.suppressionId)
  assert.deepEqual(ids, [...ids].sort())
  assert.equal(exportSyncOps(store, { sinceUpdatedAt: 11 }).jsonl, '')
  assert.equal(exportSyncOps(store, { sinceUpdatedAt: 11 }).latestUpdatedAt, 11)
  const base = exported.ops.find(op => op.entryId === first.entryId)
  const contenders = [
    { ...base, originDeviceId: '10000000-0000-4000-8000-000000000001', payload: { ...base.payload, prefer: 'Earlier tie' } },
    { ...base, originDeviceId: '20000000-0000-4000-8000-000000000001', payload: { ...base.payload, prefer: 'Later tie' } },
    { ...base, revision: 2, updatedAt: 9, payload: { ...base.payload, prefer: 'Higher revision' } },
  ]
  assert.ok(compareVersions(contenders[0], contenders[1]) < 0)
  assert.ok(compareVersions(contenders[1], contenders[2]) < 0)
  const x = device('x').store, y = device('y').store
  const version = x.storeVersion()
  await importSyncOps(x, jsonl(...contenders))
  await importSyncOps(y, jsonl(...[...contenders].reverse()))
  assert.equal(x.storeVersion(), version + 1)
  assert.deepEqual(x.get(first.entryId), y.get(first.entryId))
  assert.equal(x.get(first.entryId).prefer, 'Higher revision')
  assert.equal(y.get(second.entryId), null)
  assert.equal((await importSyncOps(x, jsonl(...contenders))).skipped, 3)
})

test('tombstoned entries require strictly higher revision and user lock for restoration', async t => {
  const { device } = fixture(t)
  const a = device('source').store, b = device('target').store
  const entry = await a.create(tuple)
  const active = exportSyncOps(a).ops[0]
  const tombstone = await a.softDelete(entry.entryId)
  await importSyncOps(b, exportSyncOps(a).jsonl)
  const incoming = { ...active, revision: tombstone.revision + 1, updatedAt: tombstone.updatedAt + 1 }
  assert.equal((await importSyncOps(b, jsonl({ ...incoming, payload: { ...incoming.payload, userLocked: false } }))).skipped, 1)
  assert.equal((await importSyncOps(b, jsonl({ ...incoming, revision: tombstone.revision }))).skipped, 1)
  assert.equal((await importSyncOps(b, jsonl(incoming))).merged, 1)
  assert.equal(b.get(entry.entryId).deletedAt, null)
  assert.equal(b.list({ query: 'small modules' })[0].entryId, entry.entryId)
})

test('independent rejections of the same entry deterministically preserve one suppression', async t => {
  const { device } = fixture(t)
  const a = device('source').store, b = device('target').store
  const entry = await a.create(tuple)
  await importSyncOps(b, exportSyncOps(a).jsonl)
  await a.setStatus(entry.entryId, 'rejected')
  await b.setStatus(entry.entryId, 'rejected')
  const fromA = exportSyncOps(a).jsonl, fromB = exportSyncOps(b).jsonl
  await importSyncOps(a, fromB)
  await importSyncOps(b, fromA)
  assert.equal(a.listSuppressions().length, 1)
  assert.deepEqual(a.listSuppressions(), b.listSuppressions())
  assert.deepEqual(exportJsonBackup(a).suppressions, exportJsonBackup(b).suppressions)
  assert.equal((await importSyncOps(a, fromB)).skipped, 2)
  assert.equal((await importSyncOps(b, fromA)).skipped, 2)
})

test('exception union keeps the deterministic cap and preserves overflow as reviewable suggestions', async t => {
  const { device } = fixture(t)
  const a = device('source').store, b = device('target').store
  const list = Array.from({ length: 32 }, (_, index) => `Exception ${String(index).padStart(2, '0')}`)
  const entry = await a.create({ ...tuple, exceptions: list })
  const older = exportSyncOps(a).ops[0]
  const incoming = { ...older, originDeviceId: randomUUID(), payload: { ...older.payload, exceptions: ['Extra exception'], userLocked: false } }
  await importSyncOps(b, jsonl(incoming))
  assert.equal((await importSyncOps(a, jsonl(incoming))).merged, 1)
  assert.equal((await importSyncOps(b, jsonl(older))).merged, 1)
  for (const store of [a, b]) {
    assert.deepEqual(store.get(entry.entryId).exceptions, list)
    assert.deepEqual(store.get(entry.entryId).pendingSuggestions[0].patch, { exceptions: ['Extra exception'] })
  }
  assert.equal((await importSyncOps(a, jsonl(incoming))).skipped, 1)
  assert.deepEqual(a.get(entry.entryId).pendingSuggestions, b.get(entry.entryId).pendingSuggestions)
})

test('invalid ops fail closed before any SQLite write; unsafe stored sync prose cannot be exported', async t => {
  const { device } = fixture(t)
  const a = device('source').store, b = device('target').store
  const entry = await a.create(tuple)
  const valid = exportSyncOps(a).ops[0]
  let writes = 0
  t.mock.method(b.database, 'write', () => { writes++; throw new Error('A malformed packet opened the transaction') })
  const hostPath = '/alice-laptop/private/file.txt'
  const badPackets = ['{', ...[
    null, { ...valid, formatVersion: 3 }, { ...valid, entryId: 'not-a-uuid' }, { ...valid, revision: 0 }, { ...valid, createdAt: valid.updatedAt + 1 },
    { ...valid, op: 'delete' }, { ...valid, extra: true }, { ...valid, payload: { ...valid.payload, status: 'unexpected' } },
    { ...valid, payload: { ...valid.payload, userLocked: 1 } }, { ...valid, payload: { ...valid.payload, ownerId: 'repo_aabbccddeeff0011' } },
    { ...valid, payload: { ...valid.payload, prefer: `Use ${hostPath}` } }, { ...valid, payload: { ...valid.payload, exceptions: ['/tmp'] } },
    { ...valid, payload: { ...valid.payload, pendingSuggestions: [{ suggestionId: randomUUID(), actor: 'sync', createdAt: 0, patch: { prefer: hostPath } }] } },
  ].map(value => JSON.stringify(value))]
  for (const packet of badPackets) await assert.rejects(importSyncOps(b, `${jsonl(valid)}\n${packet}\n`), close('INVALID_SYNC_OPS', hostPath))
  assert.equal(writes, 0)
  assert.equal(b.storeVersion(), 0)
  assert.deepEqual(b.list(), [])
  assert.deepEqual(parseSyncOpsJsonl(`\r\n${jsonl(valid).replace('\n', '\r\n')}\n`), [valid])
  for (const text of [hostPath, '/root', 'C:\\private\\file', '\\\\server\\folder', 'file:///private/folder']) {
    assert.throws(() => assertNoLocalPaths([{ nested: text }], 'sync data'), close('LOCAL_PATH_FORBIDDEN', text))
  }
  assert.doesNotThrow(() => assertNoLocalPaths({ url: 'https://example.test/path/to/docs', relative: 'docs/guide.md' }))
  await a.database.write(db => db.prepare('UPDATE taste_entries SET prefer_text=? WHERE entry_id=?').run(hostPath, entry.entryId))
  for (const exportFn of [exportMarkdown, exportJsonBackup, exportSyncOps]) assert.throws(() => exportFn(a), close('LOCAL_PATH_FORBIDDEN', hostPath))
})

test('decay hints flag repeated overrides and stale non-pinned unused entries without mutation', () => {
  const base = { entryId: 'unused', prefer: 'Review this', status: 'active', tier: 'warm', deletedAt: null, updatedAt: 0, appliedCount: 0, recallCount: 0, overriddenCount: 0 }
  const entries = [base,
    { ...base, entryId: 'overridden', tier: 'hot', status: 'trial', appliedCount: 5, overriddenCount: 3 },
    { ...base, entryId: 'equal-counts', appliedCount: 2, overriddenCount: 2 },
    { ...base, entryId: 'too-few-overrides', appliedCount: 3, overriddenCount: 2 },
    { ...base, entryId: 'pinned', tier: 'hot' }, { ...base, entryId: 'recalled', recallCount: 1 },
    { ...base, entryId: 'recent', updatedAt: 1 }, { ...base, entryId: 'deleted', deletedAt: 1 },
    ...['disabled', 'rejected', 'candidate'].map(status => ({ ...base, entryId: status, status, overriddenCount: 9 })),
  ]
  const before = structuredClone(entries)
  const hints = computeDecayHints(entries, { now: 60 * day })
  assert.deepEqual(hints.map(({ entryId, reason }) => [entryId, reason]), [
    ['equal-counts', 'frequently_overridden'], ['overridden', 'frequently_overridden'], ['unused', 'stale_unused'],
  ])
  assert.equal(hints[0].daysSinceUpdate, 60)
  assert.deepEqual(entries, before)
})

test('broker sync emits only action and numeric counts to the runtime and disk audit', async t => {
  const { device } = fixture(t)
  const records = []
  const audit = createTasteAudit({ emit: (type, record) => { if (type === 'weir/taste/sync') records.push(record) } })
  const { broker, remote, home } = device('private-path', audit)
  await broker.createEntry(tuple)
  await remote.exportMarkdown({ writeFile: false })
  await remote.exportJsonBackup({ writeFile: false })
  const result = await remote.exportSyncOps({ writeFile: false })
  await remote.importSyncOps({ jsonl: result.value.jsonl })
  assert.equal((await remote.importSyncOps({ jsonl: '{' })).error.code, 'INVALID_SYNC_OPS')
  audit('sync', { action: 'export-json', count: 2, prefer: tuple.prefer, file: home, repoKey: 'secret', protectedCount: -1, merged: '1' }, { root: dirname(broker.databasePath()) })
  assert.deepEqual(records.map(record => record.data), [
    { action: 'export-markdown', count: 1 }, { action: 'export-json', count: 1 }, { action: 'export-ops', count: 1 },
    { action: 'import-ops', count: 1, created: 0, merged: 0, skipped: 1, protectedCount: 0 }, { action: 'export-json', count: 2 },
  ])
  await flushAudit(dirname(broker.databasePath()))
  const disk = readFileSync(join(dirname(broker.databasePath()), '.weir', 'audit.jsonl'), 'utf8')
  assert.deepEqual(disk.trim().split('\n').map(JSON.parse).filter(record => record.type === 'weir/taste/sync'), records)
  assert.doesNotMatch(JSON.stringify(records), /Use small modules|private-path|secret/)
})
