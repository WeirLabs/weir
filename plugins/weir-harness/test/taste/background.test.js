import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, existsSync, rmSync, chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { apply as mount } from '../../src/taste/broker-plugin.js'
import { apply } from '../../src/taste/index.js'
import { createTasteRemoteService } from '../../src/taste/remote.js'
import { createBackground } from '../../src/background/index.js'

const tuple = { when: 'Planning', prefer: 'Small changes', over: 'Giant batches', because: 'Review' }
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'taste-'))
  const storePath = join(home, 'custom store')
  const settings = { storePath, autoAnswerDefault: false }
  const services = new Map([['profileContext', { home, name: 'test' }], ['weirSettings', { get: () => settings }]])
  const listeners = [], tools = [], variables = new Map()
  const ctx = { get: key => services.get(key), reflect: { provide: (k,v) => services.set(k,v) }, emit() {},
    tools: { include: source => tools.push(source), register() {} }, systemPrompt: { section() {}, variable: (k,v) => variables.set(k,v) },
    on: (event, fn) => listeners.push({ event, fn }), effect() {} }
  const broker = mount(ctx)
  apply(ctx)
  t.after(async () => { await broker.close(); rmSync(home, { recursive: true, force: true }) })
  const agent = { session: { id: 'root', header: { cwd: home } } }
  const created = () => listeners.filter(l => l.event === 'agent/created').map(l => l.fn({ agent, source: 'startup' }))
  const step = () => listeners.find(l => l.event === 'agent/pre-step').fn({ agent }, async () => ({ kind: 'enter', messages: [] }))
  const render = () => variables.get('weir_taste_card')({ agent })
  const execute = (name, args) => tools.map(src => src.get(name, agent)).find(Boolean).execute(args, { agent })
  return { broker, home, storePath, created, render, step, execute, settings }
}

test('locked custom store does not hold root creation or prompt; ready snapshot reaches the next step once and tools share it', async t => {
  const { broker, home, storePath, created, render, step, execute, settings } = fixture(t)
  const seed = new (broker.constructor)({ profileContext: { home, name: 'test' }, config: { tasteStorePath: storePath } })
  await seed.remember(tuple, { header: { cwd: home } })
  await seed.close()
  const locker = new DatabaseSync(join(storePath, 'taste.db'))
  locker.exec('BEGIN IMMEDIATE')
  try {
    assert.deepEqual(created(), [undefined, undefined])
    settings.autoAnswerDefault = true
    assert.equal(render(), '')
    assert.deepEqual((await step()).messages, [])
    await new Promise(resolve => setImmediate(resolve))
  } finally { locker.close() }
  assert.equal((await broker.sessionAutoAnswer({ rootSessionId: 'root' })).enabled, false)
  assert.equal(render(), '')
  assert.match((await step()).messages[0].content[0].text, /Small changes/)
  const saved = await execute('taste_remember', { ...tuple, prefer: 'Focused review' })
  assert.deepEqual((await execute('taste_recall', { query: 'Focused' })).entries.map(e => e.entryId), [saved.entryId])
  assert.deepEqual((await step()).messages, [])
  assert.equal(existsSync(join(home, 'weir', 'profiles', 'test', 'taste')), false)
})

test('workspace tools and management share authoritative revisions without exposing SQLite', async t => {
  const { broker, home, execute, render } = fixture(t)
  await broker.reconcileWorkspaces({ existingOnly: true })
  assert.equal(existsSync(broker.databasePath()), false)
  const { entryId } = await execute('taste_remember', { ...tuple, scope: 'workspace' })
  const saved = await broker.getEntry({ entryId })
  assert.equal(saved.scope, 'workspace')
  assert.match(render(), /Small changes/)
  assert.deepEqual(await broker.recall({}, { header: { cwd: join(home, 'custom store') } }), [])
  await broker.updateEntry({ entryId, patch: { prefer: 'New plan' }, expectedRevision: 1 })
  await assert.rejects(broker.updateEntry({ entryId, patch: tuple, expectedRevision: 1 }), { code: 'REVISION_CONFLICT' })
  assert.equal((await execute('taste_recall', { query: 'plan' })).entries[0].prefer, 'New plan')
  assert.equal(broker.entries.database, undefined)
})

test('JSONL larger than a private frame remains one idempotent import', async t => {
  const { broker } = fixture(t)
  await broker.createEntry(tuple)
  const packet = await broker.exportSyncOps({ writeFile: false })
  const jsonl = ' '.repeat(2100000) + packet.jsonl
  assert.equal((await broker.importSyncOps({ jsonl })).skipped, 1)
  assert.equal((await broker.listEntries()).length, 1)
})


test('failed startup preserves the captured default and never downgrades a newer store', async t => {
  const { broker, storePath, settings } = fixture(t)
  mkdirSync(storePath)
  const db = new DatabaseSync(broker.databasePath())
  db.exec('PRAGMA user_version=99; CREATE TABLE future(value)')
  db.close()
  const bytes = readFileSync(broker.databasePath())
  await assert.rejects(broker.initSessionAutoAnswerDefault({ id: 'root' }), { code: 'SCHEMA_TOO_NEW' })
  assert.deepEqual(readFileSync(broker.databasePath()), bytes)
  settings.autoAnswerDefault = true
  const restored = new DatabaseSync(broker.databasePath())
  restored.exec('DROP TABLE future; PRAGMA user_version=0')
  restored.close()
  if (process.platform !== 'win32') {
    chmodSync(storePath, 0o500)
    try { await assert.rejects(broker.createEntry(tuple), { code: 'STORE_UNAVAILABLE' }) }
    finally { chmodSync(storePath, 0o700) }
  }
  await broker.reconcileWorkspaces()
  assert.equal((await broker.sessionAutoAnswer({ rootSessionId: 'root' })).enabled, false)
})

test('a large cold library still allows scoped FTS, full backup and validated snapshot', async t => {
  const { broker, home, storePath } = fixture(t)
  const seed = new (broker.constructor)({ profileContext: { home, name: 'test' }, config: { tasteStorePath: storePath } })
  await seed.createEntry(tuple)
  const { jsonl } = await seed.exportSyncOps({ writeFile: false })
  const original = JSON.parse(jsonl)
  const lines = Array.from({ length: 720 }, (_, i) => JSON.stringify({ ...original, entryId: crypto.randomUUID(),
    payload: { ...original.payload, prefer: '条'.repeat(380) + i, when: '件'.repeat(380), because: '例'.repeat(580) } }))
  await seed.importSyncOps({ jsonl: lines.join('\n') })
  await seed.close()
  assert.equal((await broker.listEntries({ query: 'Planning' })).length, 1)
  const backup = await broker.exportJsonBackup({ writeFile: false })
  assert.equal(JSON.parse(backup.json).entries.length, 721)
  const remote = createTasteRemoteService({ broker: () => broker })
  const reads = await Promise.all(Array.from({ length: 4 }, () => remote.listEntries({})))
  for (const result of reads) {
    assert.equal(result.ok, true, result.error?.code)
    assert.equal(result.value.length, 721)
    assert.deepEqual(new Set(result.value.map(e => e.entryId)), new Set([original.entryId, ...lines.map(line => JSON.parse(line).entryId)]))
  }
  assert.deepEqual((await remote.listEntries({ limit: 3 })).value, reads[0].value.slice(0, 3))
  const slice = await broker.renderChildSlice({ targetKind: 'category', targetName: 'deep', maxChars: 500 })
  assert.match(slice, /Small changes/)
  const before = remote.listEntries({})
  await broker.updateEntry({ entryId: original.entryId, patch: { prefer: 'Current preference' }, expectedRevision: 1 })
  const after = await remote.listEntries({})
  assert.equal((await before).value.find(e => e.entryId === original.entryId).revision, 1)
  assert.equal(after.value.find(e => e.entryId === original.entryId).revision, 2)
  assert.equal((await remote.readiness()).value.storage.state, 'ready')
  const tasks = createBackground({ profileContext: { home, name: 'test' }, tasteDirectory: storePath })
  const foreign = createBackground({ profileContext: { home, name: 'other' } })
  t.after(() => Promise.all([tasks.close(), foreign.close()]))
  const read = options => tasks.run('tasteList', { filter: {} }, options)
  let checks = 0
  const [revoked, retained, other] = await Promise.all([
    read({ isCurrent: () => ++checks <= 2 }), read(), foreign.run('tasteList', { filter: {} }),
  ])
  assert.equal(revoked.code, 'STALE')
  assert.equal(retained.value.data.length, 721)
  assert.equal(other.value.error, 'STORE_UNAVAILABLE')
  assert.equal((await tasks.run('tasteBatch', { transfer: crypto.randomUUID(), page: 1, source: 'tasteList' })).code, 'INVALID')
})

test('remote storage retry rechecks an unavailable library without replaying a successful write', async t => {
  const { broker } = fixture(t)
  const remote = createTasteRemoteService({ broker: () => broker })
  const entry = (await remote.createEntry(tuple)).value
  const db = new DatabaseSync(broker.databasePath())
  const version = db.prepare('PRAGMA user_version').get().user_version
  try {
    db.exec('PRAGMA user_version=99')
    assert.equal((await remote.listEntries({})).ok, false)
    const failed = (await remote.readiness()).value.storage
    assert.equal(failed.state, 'unavailable')
    assert.equal(failed.retryable, true)
    db.exec(`PRAGMA user_version=${version}`)
    const retry = () => remote.retry({ part: 'storage', generation: failed.generation })
    await Promise.all([retry(), retry()])
    const result = await remote.listEntries({})
    assert.deepEqual(result.value.map(e => [e.entryId, e.revision]), [[entry.entryId, 1]])
    assert.deepEqual((await retry()).value.storage, { state: 'ready', generation: failed.generation + 1, retryable: false })
  } finally { db.close() }
})

test('a queued write separates identical list reads even within one dispatch turn', async t => {
  const { broker, home, storePath } = fixture(t)
  const { entryId } = await broker.createEntry(tuple)
  const tasks = createBackground({ profileContext: { home, name: 'test' }, tasteDirectory: storePath })
  t.after(() => tasks.close())
  const read = () => tasks.run('tasteList', { filter: {} })
  const [old, write, current] = await Promise.all([read(), tasks.run('tasteStatus', {
    entryId, status: 'disabled', options: { actor: 'user', expectedRevision: 1 },
  }, { isCurrent: () => true }), read()])
  assert.equal(old.value.data[0].revision, 1)
  assert.equal(write.value.data.revision, 2)
  assert.equal(current.value.data[0].revision, 2)
})
