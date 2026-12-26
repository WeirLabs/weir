import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, existsSync, rmSync, chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { apply as mount } from '../../src/taste/broker-plugin.js'
import { apply } from '../../src/taste/index.js'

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
})
