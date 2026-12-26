import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir, hostname } from 'node:os'
import { createBlackboardStorage, locateSession, decodeRecord } from '../../src/blackboard/storage.js'
import { createDurableBlackboard, resolveDurableRoot } from '../../src/blackboard/durable.js'
import { createBlackboardRemoteService } from '../../src/blackboard/remote.js'

const ID = 'session-root'
const entry = { holderId: ID, key: 'knowledge', entryType: 'contract', summary: 'A nonempty summary.', content: 'durable body', ttlMs: 60000 }
async function fixture(t, options = {}) {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'weir-bb-')))
  const cwd = join(home, 'workspace')
  const dir = join(home, 'sessions', 'workspace', ID)
  await fs.mkdir(dir, { recursive: true })
  const log = join(dir, 'session.v4.jsonl')
  await fs.writeFile(log, JSON.stringify({ type: 'session', version: 4, id: ID, cwd }) + '\n')
  const storage = createBlackboardStorage({ home, ...options })
  const board = createDurableBlackboard({ storage, ...options.runtime })
  board.bind(ID, cwd)
  t.after(async () => { await board.clearRuntime(ID); assert.equal(await fs.realpath(home), home); await fs.rm(home, { recursive: true, force: true }) })
  return { home, cwd, dir, log, side: log + '_bb', storage, board }
}

// A fork-shaped Session fixture: depth-0 (delegationDepth absent — the real
// DSH fork header shape) carrying parentSession, with no sidecar of its own.
async function forkSession(f, id, parentSession) {
  const dir = join(f.home, 'sessions', 'workspace', id)
  await fs.mkdir(dir)
  await fs.writeFile(join(dir, 'session.v4.jsonl'), JSON.stringify({ type: 'session', version: 4, id, cwd: f.cwd, parentSession }) + '\n')
  return { dir, log: join(dir, 'session.v4.jsonl'), side: join(dir, 'session.v4.jsonl_bb') }
}

test('empty creation; durable entries, counts, promotion; authority never restored', async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.board.list(ID), { entries: [], total: 0 })
  assert.deepEqual(JSON.parse(await fs.readFile(f.side, 'utf8')).entries, [])
  await f.board.write(ID, entry)
  await f.board.read(ID, ['knowledge', 'knowledge'])
  await f.board.apply(ID, { holderId: ID, key: entry.key, ttlMs: 60000 })
  await f.board.apply(ID, { holderId: 'child', key: entry.key, ttlMs: 60000 })
  await f.board.markPromoted(ID, { key: entry.key, destination: 'runtime-map' })
  const other = createDurableBlackboard({ storage: createBlackboardStorage({ home: f.home }) })
  const rows = await other.entriesOf(ID)
  assert.equal(rows[0].summary, entry.summary)
  assert.equal(rows[0].content, entry.content)
  assert.equal(rows[0].readCount, 2)
  assert.equal(rows[0].subscribeCount, 1)
  assert.equal(rows[0].promoted.destination, 'runtime-map')
  assert.deepEqual(await other.tokensOf(ID), [])
  assert.deepEqual(await other.subscriptionsOf(ID), [])
  assert.equal((await other.write(ID, entry)).status, 'promoted')
  const record = JSON.parse(await fs.readFile(f.side, 'utf8'))
  assert.deepEqual(Object.keys(record).sort(), ['entries', 'revision', 'rootSessionId', 'schemaVersion'])
})

test('restarted non-promoted board rejects unconsumed old authority', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  await f.board.apply(ID, { holderId: ID, key: entry.key, ttlMs: 60000 })
  const cold = createDurableBlackboard({ storage: createBlackboardStorage({ home: f.home }) })
  assert.equal((await cold.write(ID, entry)).status, 'no-authority')
})

for (const op of ['create', 'file-fsync', 'rename']) test(`${op} failure preserves bytes, token and notices`, async t => {
  let failing = false
  const f = await fixture(t, { hook: async stage => { if (failing && stage === op) throw new Error('disk fault') } })
  await f.board.write(ID, entry)
  await f.board.apply(ID, { holderId: ID, key: entry.key, ttlMs: 60000 })
  await f.board.apply(ID, { holderId: 'child', key: entry.key, ttlMs: 60000 })
  const before = await fs.readFile(f.side, 'utf8')
  const notices = []
  f.board.onRelease(e => notices.push(e))
  failing = true
  await assert.rejects(f.board.write(ID, { ...entry, content: 'new' }), /disk fault/)
  assert.equal(await fs.readFile(f.side, 'utf8'), before)
  assert.equal((await f.board.tokensOf(ID))[0].holder, ID)
  assert.equal(notices.length, 0)
  failing = false
  await f.board.write(ID, { ...entry, content: 'new' })
  assert.equal(notices.length, 1)
})

test('uncertain directory fsync confirms authoritative bytes before publishing', async t => {
  let fail = false
  const f = await fixture(t, { hook: async op => { if (fail && op === 'dir-fsync') throw new Error('sync failed') } })
  await f.board.ensure(ID)
  fail = true
  assert.equal((await f.board.write(ID, entry)).status, 'created')
  assert.equal(decodeRecord(await fs.readFile(f.side, 'utf8'), ID).entries[0].content, entry.content)
})

test('paused fsync serializes expiry, successor acquisition and holder disposal', async t => {
  let clock = 1000
  let armed = false, unblock, reached
  const paused = new Promise(resolve => { reached = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const f = await fixture(t, { runtime: { now: () => clock }, hook: async op => { if (armed && op === 'file-fsync') { armed = false; reached(); await gate } } })
  await f.board.write(ID, entry)
  await f.board.apply(ID, { holderId: ID, key: entry.key, ttlMs: 5 })
  armed = true
  const writing = f.board.write(ID, { ...entry, content: 'committed' })
  await paused
  clock = 1015
  const disposed = f.board.releaseHolder(ID)
  const successor = f.board.apply(ID, { holderId: 'child', key: entry.key, ttlMs: 60000 })
  await new Promise(resolve => setTimeout(resolve, 15))
  unblock()
  await writing
  await disposed
  assert.equal((await successor).status, 'granted')
  assert.equal((await f.board.tokensOf(ID))[0].holder, 'child')
})

test('concurrent reads are serialized and no successful counter update is lost', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  await Promise.all(Array.from({ length: 12 }, () => f.board.read(ID, [entry.key])))
  assert.equal((await f.board.entriesOf(ID))[0].readCount, 12)
})

test('v4 to v5/compression migration preserves content and does not touch host files', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  await fs.writeFile(join(f.dir, 'session.lock'), 'host-owned')
  await fs.writeFile(join(f.dir, 'session.v5.jsonl'), JSON.stringify({ type: 'session', version: 5, id: ID, cwd: f.cwd }) + '\n')
  assert.equal((await f.board.entriesOf(ID))[0].summary, entry.summary)
  await assert.rejects(fs.stat(f.side), { code: 'ENOENT' })
  assert.ok(await fs.stat(join(f.dir, 'session.v5.jsonl_bb')))
  assert.equal(await fs.readFile(join(f.dir, 'session.lock'), 'utf8'), 'host-owned')
  assert.ok(await fs.stat(f.log))
})

for (const kind of ['corrupt', 'schema', 'identity', 'conflict']) test(`${kind} records fail closed and preserve original bytes`, async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  let text = await fs.readFile(f.side, 'utf8')
  if (kind === 'corrupt') text = '{'
  if (kind === 'schema') text = text.replace('"schemaVersion":1', '"schemaVersion":99')
  if (kind === 'identity') text = text.replace(ID, 'wrong-root')
  await fs.writeFile(f.side, text)
  if (kind === 'conflict') await fs.writeFile(join(f.dir, 'session.v3.jsonl_bb'), text.replace('durable body', 'other body'))
  await assert.rejects(f.board.list(ID))
  assert.equal(await fs.readFile(f.side, 'utf8'), text)
})

test('log-only deletion preserves bytes; full directory deletion is never recreated', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  const bytes = await fs.readFile(f.side, 'utf8')
  assert.equal(await fs.realpath(f.log), f.log); await fs.unlink(f.log)
  await assert.rejects(f.board.write(ID, entry), /log unavailable/)
  assert.equal(await fs.readFile(f.side, 'utf8'), bytes)
  assert.equal(await fs.realpath(f.dir), f.dir); await fs.rm(f.dir, { recursive: true })
  await assert.rejects(f.board.list(ID), /log unavailable/)
  await assert.rejects(fs.stat(f.dir), { code: 'ENOENT' })
})

test('locator refuses traversal, wrong cwd/id, ambiguous directories and symlinks', async t => {
  const f = await fixture(t)
  await assert.rejects(locateSession(f.home, '../root'))
  await assert.rejects(locateSession(f.home, ID, '/wrong'))
  const second = join(f.home, 'sessions', 'other', ID)
  await fs.mkdir(second, { recursive: true }); await fs.copyFile(f.log, join(second, 'session.v4.jsonl'))
  await assert.rejects(locateSession(f.home, ID), /ambiguous/)
  assert.equal(await fs.realpath(second), second); await fs.rm(second, { recursive: true })
  await fs.writeFile(f.log, JSON.stringify({ type: 'session', version: 4, id: 'foreign', cwd: f.cwd }) + '\n')
  await assert.rejects(locateSession(f.home, ID), /mismatch/)
  assert.equal(await fs.realpath(f.log), f.log); await fs.unlink(f.log)
  await fs.symlink(join(f.home, 'missing'), f.log)
  await assert.rejects(locateSession(f.home, ID), /untrusted/)
})

test('a same-PID different nonce is never proof a writer or lock died', async t => {
  const f = await fixture(t, { timeoutMs: 10 })
  await fs.writeFile(join(f.dir, 'weir-blackboard.lock'), JSON.stringify({ schemaVersion: 1, host: hostname(), pid: process.pid, token: 'old-module' }))
  await assert.rejects(f.board.list(ID), /live\/unknown/)
  assert.equal(await fs.realpath(join(f.dir, 'weir-blackboard.lock')), join(f.dir, 'weir-blackboard.lock')); await fs.unlink(join(f.dir, 'weir-blackboard.lock'))
  await fs.writeFile(join(f.dir, 'weir-blackboard.writer'), JSON.stringify({ schemaVersion: 1, host: hostname(), pid: process.pid, token: 'old-module' }))
  // The writer check must reach the critical section even on a busy CI host.
  const storage = createBlackboardStorage({ home: f.home })
  t.after(() => storage.close())
  await assert.rejects(storage.transact(ID, f.cwd, assert.fail), /another live/)
})

test('remote audit does not count and delayed rejection cannot report success', async t => {
  const f = await fixture(t)
  const agent = { id: ID }
  const remote = createBlackboardRemoteService({ bridge: () => ({ kernel: f.board, boardOf: async () => ID, ttlMs: () => 60000 }) })
  assert.deepEqual(await remote.write(agent, entry), { ok: true, revision: 1 })
  assert.equal((await remote.read(agent, { keys: [entry.key] })).entries[0].readCount, 0)
  const bad = createBlackboardRemoteService({ bridge: () => ({ kernel: { write: async () => { await Promise.resolve(); throw new Error('late fault') } }, boardOf: async () => ID, ttlMs: () => 60000 }) })
  assert.deepEqual(await bad.write(agent, entry), { ok: false, error: 'blackboard write failed: late fault' })
})

test('nested cold ancestry resolves root and never creates child sidecars', async t => {
  const f = await fixture(t)
  const childDir = join(f.home, 'sessions', 'workspace', 'child-parent')
  await fs.mkdir(childDir)
  await fs.writeFile(join(childDir, 'session.v4.jsonl'), JSON.stringify({ type: 'session', version: 4, id: 'child-parent', cwd: f.cwd, delegationDepth: 1, parentSession: ID }) + '\n')
  const runtime = { storage: f.storage, kernel: f.board, flushed: new WeakSet() }
  const ctx = { get: () => undefined }
  const root = await resolveDurableRoot(ctx, { id: 'grandchild', session: { header: { id: 'grandchild', cwd: f.cwd, delegationDepth: 2, parentSession: 'child-parent' } } }, runtime)
  assert.equal(root, ID)
  assert.deepEqual(await fs.readdir(childDir), ['session.v4.jsonl'])
})


test('two processes preserve every successful commit and reject competing authority', async t => {
  const { execFile } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const worker = fileURLToPath(new URL('./worker.js', import.meta.url))
  const f = await fixture(t)
  const run = key => new Promise((resolve, reject) => execFile(process.execPath, [worker, f.home, key], (error, out) => error ? reject(error) : resolve(JSON.parse(out.trim()))))
  const outcomes = await Promise.all(['alpha', 'beta'].map(run))
  const successful = outcomes.flatMap((out, i) => out.ok ? [['alpha', 'beta'][i]] : [])
  assert.ok(successful.length >= 1)
  const { entries: rows } = await f.board.list(ID)
  for (const key of successful) assert.ok(rows.some(row => row.key === key))
  await f.board.write(ID, { ...entry, key: 'successor' })
  assert.equal((await f.board.list(ID)).total, successful.length + 1)
})

test('SIGKILLed lock owner is reclaimed; a live paused holder is never stolen', async t => {
  const { spawn } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const f = await fixture(t, { timeoutMs: 30 })
  const child = spawn(process.execPath, [fileURLToPath(new URL('./worker.js', import.meta.url)), f.home, 'crashed', 'lock'], { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', () => reject(new Error('worker exited before lock'))) })
  await assert.rejects(f.board.list(ID), /live\/unknown/)
  const exited = new Promise(resolve => child.once('exit', resolve))
  child.kill('SIGKILL'); await exited
  // Recovery now includes identity checks, fsync and a yielding retry in the
  // same budget. Use the production budget after testing live contention.
  const recovered = createDurableBlackboard({ storage: createBlackboardStorage({ home: f.home }) })
  recovered.bind(ID, f.cwd)
  await recovered.write(ID, entry)
  assert.equal((await f.board.entriesOf(ID))[0].content, entry.content)
})


test('compression basename migration keeps one sidecar and identical entries', async t => {
  const { zstdCompressSync } = await import('node:zlib')
  const f = await fixture(t)
  await f.board.write(ID, entry)
  const before = await f.board.entriesOf(ID)
  const bytes = await fs.readFile(f.log)
  await fs.writeFile(f.log + '.zstd', zstdCompressSync(bytes))
  await assert.rejects(f.board.list(ID), /ambiguous canonical/)
  assert.equal(await fs.realpath(f.log), f.log); await fs.unlink(f.log)
  assert.deepEqual(await f.board.entriesOf(ID), before)
  await assert.rejects(fs.stat(f.side), { code: 'ENOENT' })
  assert.ok(await fs.stat(f.log + '.zstd_bb'))
})

test('failed initial creation cannot claim an empty durable sidecar exists', async t => {
  const f = await fixture(t, { hook: async op => { if (op === 'create') throw new Error('no permission') } })
  await assert.rejects(f.board.ensure(ID), /no permission/)
  await assert.rejects(fs.stat(f.side), { code: 'ENOENT' })
})

test('sidecar symlinks are rejected without modifying their referent', async t => {
  const f = await fixture(t)
  const target = join(f.home, 'foreign')
  await fs.writeFile(target, 'keep me')
  await fs.symlink(target, f.side)
  await assert.rejects(f.board.ensure(ID), /untrusted/)
  assert.equal(await fs.readFile(target, 'utf8'), 'keep me')
})


test('late mount catches up existing root; disposal and remount keep durable entries', async t => {
  const { createBlackboardPlugin } = await import('../../src/blackboard/index.js')
  const f = await fixture(t)
  const session = { id: ID, header: { id: ID, cwd: f.cwd, version: 4, delegationDepth: 0 } }
  let agent = { id: ID, session }
  const handlers = new Map(), provided = new Map()
  let flushes = 0
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { home: f.home, name: 'weir-it' }
      if (name === 'sessions') return { get: id => id === ID ? session : undefined, flush: async () => { flushes++; return true } }
      if (name === 'sessionPersistence') return { stat: async () => ({ header: session.header }) }
      if (name === 'agents') return { list: () => [agent], get: id => id === ID ? agent : undefined }
    },
    tools: { register() {}, view: () => ({ visible: new Set() }) },
    systemPrompt: { section: () => () => {}, variable: () => () => {} },
    reflect: { provide: (name, service) => provided.set(name, service) },
    on: (name, handler) => { handlers.set(name, handler); return () => handlers.delete(name) },
    logger: { warn() {} }, emit() {}, effect() {},
  }
  const mount = createBlackboardPlugin()
  const dispose = mount(ctx)
  const deadline = Date.now() + 3000
  while (true) {
    try { await fs.stat(f.side); break } catch (error) { if (Date.now() >= deadline) throw error; await new Promise(resolve => setTimeout(resolve, 5)) }
  }
  assert.equal(flushes, 1)
  assert.deepEqual(JSON.parse(await fs.readFile(f.side, 'utf8')).entries, [])
  const service = provided.get('weirBlackboard')
  await service.write({ agent }, entry)
  await service.apply({ agent }, entry.key)
  await handlers.get('agent/disposed')({ agent })
  await service.releaseHolder(ID)
  assert.deepEqual(await service.tokensOf(ID), [])
  // The host process remains alive, but its final board participant is gone:
  // a second process can now adopt the board rather than being falsely locked.
  const { execFile } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const outcome = await new Promise((resolve, reject) => execFile(process.execPath, [fileURLToPath(new URL('./worker.js', import.meta.url)), f.home, 'handoff'], (error, out) => error ? reject(error) : resolve(JSON.parse(out.trim()))))
  assert.equal(outcome.ok, true, JSON.stringify(outcome))
  assert.equal((await service.entriesOf(ID)).find(row => row.key === entry.key).content, entry.content)
  await dispose()
  agent = { id: ID, session } // a disposed incarnation cannot be re-admitted
  const disposeAgain = mount(ctx)
  assert.equal((await provided.get('weirBlackboard').read({ agent }, [entry.key])).found[0].content, entry.content)
  await disposeAgain()
})


test('disposal queued during first admission revokes the unpublished token', async t => {
  let unblock, reached, once = true
  const paused = new Promise(resolve => { reached = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const f = await fixture(t, { hook: async op => { if (once && op === 'create') { once = false; reached(); await gate } } })
  const applying = f.board.apply(ID, { holderId: ID, key: entry.key, ttlMs: 60000 })
  await paused
  const disposed = f.board.releaseHolder(ID)
  unblock()
  await applying; await disposed
  assert.deepEqual(await f.board.tokensOf(ID), [])
})

test('volatile revocation still works when the durable log has disappeared', async t => {
  const f = await fixture(t)
  await f.board.apply(ID, { holderId: ID, key: entry.key, ttlMs: 60000 })
  const before = await fs.readFile(f.side)
  assert.equal(await fs.realpath(f.log), f.log); await fs.unlink(f.log)
  await f.board.releaseHolder(ID)
  assert.deepEqual(await f.board.tokensOf(ID), [])
  assert.deepEqual(await fs.readFile(f.side), before)
})


test('depth-zero fork resolves as its own root and starts as a snapshot of the source board', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  const id = 'session-fork'
  const dir = join(f.home, 'sessions', 'workspace', id)
  await fs.mkdir(dir)
  await fs.writeFile(join(dir, 'session.v4.jsonl'), JSON.stringify({ type: 'session', version: 4, id, cwd: f.cwd, delegationDepth: 0, parentSession: ID }) + '\n')
  const root = await resolveDurableRoot({ get: () => undefined }, { id }, { storage: f.storage, kernel: f.board, flushed: new WeakSet() })
  assert.equal(root, id)
  // The first resolution seeded the fork board from the source; from then on
  // the two boards drift independently (a later source write never arrives).
  assert.deepEqual((await f.board.list(id)).entries.map(row => row.key), [entry.key])
  await f.board.write(ID, { ...entry, key: 'after-fork' })
  assert.deepEqual((await f.board.list(id)).entries.map(row => row.key), [entry.key])
})

test('fork seeding failure degrades to an empty board with a warning', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  const id = 'session-fork'
  await forkSession(f, id, 'session-missing')
  const warnings = []
  const ctx = { get: () => undefined, logger: { warn: text => warnings.push(String(text)) } }
  const root = await resolveDurableRoot(ctx, { id }, { storage: f.storage, kernel: f.board, flushed: new WeakSet() })
  assert.equal(root, id)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /fork seeding failed/)
  assert.deepEqual(await f.board.list(id), { entries: [], total: 0 })
})

test('seedFork copies entries, counts and promotion into the fork root board', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  await f.board.write(ID, { ...entry, key: 'editable', entryType: 'map', content: 'editable body' })
  await f.board.read(ID, ['knowledge'])
  await f.board.apply(ID, { holderId: ID, key: 'editable', ttlMs: 60000 })
  await f.board.apply(ID, { holderId: 'child', key: 'editable', ttlMs: 60000 })
  await f.board.markPromoted(ID, { key: 'knowledge', destination: 'runtime-map' })
  const fork = await forkSession(f, 'session-fork', ID)
  assert.equal(await f.storage.seedFork('session-fork', ID, f.cwd), true)
  const record = JSON.parse(await fs.readFile(fork.side, 'utf8'))
  assert.equal(record.rootSessionId, 'session-fork')
  assert.equal(record.revision, 0)
  assert.equal(record.entries.length, 2)
  const knowledge = record.entries.find(row => row.key === 'knowledge')
  const editable = record.entries.find(row => row.key === 'editable')
  assert.equal(knowledge.content, 'durable body')
  assert.equal(knowledge.readCount, 1)
  assert.equal(knowledge.promoted.destination, 'runtime-map')
  assert.equal(editable.content, 'editable body')
  assert.equal(editable.subscribeCount, 1)
  // A later transact on the fork reads the seeded entries as previous…
  let previous
  await f.storage.transact('session-fork', f.cwd, entries => { previous = entries; return { entries, publish: () => null } })
  assert.equal(previous.length, 2)
  // …and the durable kernel serves them through the ordinary read path.
  f.board.bind('session-fork', f.cwd)
  assert.equal((await f.board.read('session-fork', ['knowledge'], { count: false })).found[0].content, 'durable body')
})

test('seedFork without a source sidecar is a no-op', async t => {
  const f = await fixture(t)
  const fork = await forkSession(f, 'session-fork', ID)
  assert.equal(await f.storage.seedFork('session-fork', ID, f.cwd), false)
  assert.deepEqual(await fs.readdir(fork.dir), ['session.v4.jsonl'])
})

test('seedFork never overwrites or merges an initialized fork board', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  await forkSession(f, 'session-fork', ID)
  f.board.bind('session-fork', f.cwd)
  await f.board.write('session-fork', { ...entry, key: 'fork-own', content: 'fork body' })
  assert.equal(await f.storage.seedFork('session-fork', ID, f.cwd), false)
  assert.deepEqual((await f.board.list('session-fork')).entries.map(row => row.key), ['fork-own'])
})

test('seedFork from a delegated source ascends to the chain root board', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  // Two-level chain: the root owns the sidecar; the delegated child has none.
  const childDir = join(f.home, 'sessions', 'workspace', 'child-parent')
  await fs.mkdir(childDir)
  await fs.writeFile(join(childDir, 'session.v4.jsonl'), JSON.stringify({ type: 'session', version: 4, id: 'child-parent', cwd: f.cwd, delegationDepth: 1, parentSession: ID }) + '\n')
  const fork = await forkSession(f, 'session-fork', 'child-parent')
  assert.equal(await f.storage.seedFork('session-fork', 'child-parent', f.cwd), true)
  const record = JSON.parse(await fs.readFile(fork.side, 'utf8'))
  assert.equal(record.rootSessionId, 'session-fork')
  assert.deepEqual(record.entries.map(row => row.content), ['durable body'])
  assert.deepEqual(await fs.readdir(childDir), ['session.v4.jsonl'])
})

test('seedFork refuses conflicting source sidecars and creates nothing', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  await fs.writeFile(join(f.dir, 'session.v3.jsonl_bb'), (await fs.readFile(f.side, 'utf8')).replace('durable body', 'other body'))
  const fork = await forkSession(f, 'session-fork', ID)
  await assert.rejects(f.storage.seedFork('session-fork', ID, f.cwd), /conflicting sidecars/)
  assert.deepEqual(await fs.readdir(fork.dir), ['session.v4.jsonl'])
})

test('seedFork refuses a corrupt source sidecar and creates nothing', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  await fs.writeFile(f.side, '{')
  const fork = await forkSession(f, 'session-fork', ID)
  await assert.rejects(f.storage.seedFork('session-fork', ID, f.cwd), /corrupt sidecar/)
  assert.deepEqual(await fs.readdir(fork.dir), ['session.v4.jsonl'])
})

test('seedFork fails when the source session log is unavailable', async t => {
  const f = await fixture(t)
  const fork = await forkSession(f, 'session-fork', 'session-missing')
  await assert.rejects(f.storage.seedFork('session-fork', 'session-missing', f.cwd), /log unavailable/)
  await assert.rejects(f.storage.seedFork('session-fork', '../escape', f.cwd), /invalid Session identity/)
  assert.deepEqual(await fs.readdir(fork.dir), ['session.v4.jsonl'])
})

test('seedFork leaves source bytes, writer authority and locks untouched', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  const sideBefore = await fs.readFile(f.side, 'utf8')
  const writerBefore = await fs.readFile(join(f.dir, 'weir-blackboard.writer'), 'utf8')
  const fork = await forkSession(f, 'session-fork', ID)
  assert.equal(await f.storage.seedFork('session-fork', ID, f.cwd), true)
  assert.equal(await fs.readFile(f.side, 'utf8'), sideBefore)
  assert.equal(await fs.readFile(join(f.dir, 'weir-blackboard.writer'), 'utf8'), writerBefore)
  assert.deepEqual((await fs.readdir(fork.dir)).sort(), ['session.v4.jsonl', 'session.v4.jsonl_bb'])
  for (const dir of [f.dir, fork.dir]) {
    assert.ok(!(await fs.readdir(dir)).some(name => name === 'weir-blackboard.lock' || name.startsWith('weir-blackboard.lock.') || name.endsWith('.tmp')))
  }
})

test('unsafe generation numbers and relative header cwd cannot select a write target', async t => {
  const f = await fixture(t)
  await fs.writeFile(f.log, JSON.stringify({ type: 'session', version: 4, id: ID, cwd: '../relative' }) + '\n')
  await assert.rejects(f.board.list(ID), /cwd mismatch/)
  await fs.writeFile(join(f.dir, 'session.v9007199254740993.jsonl'), '{}')
  await assert.rejects(f.board.list(ID), /generation number/)
  await assert.rejects(fs.stat(f.side), { code: 'ENOENT' })
})

async function mountedFixture(t) {
  const { createBlackboardPlugin } = await import('../../src/blackboard/index.js')
  const { runtimeBlackboard } = await import('../../src/blackboard/durable.js')
  const f = await fixture(t)
  const agents = new Map()
  const agent = { id: ID, session: { header: { id: ID, cwd: f.cwd, delegationDepth: 0 } } }
  agents.set(ID, agent)
  function mount(stat = async () => true, flush = async () => true, warn = () => {}) {
    const handlers = new Map(), provided = new Map()
    const ctx = {
      get(name) {
        if (name === 'profileContext') return { home: f.home, name: 'weir-it' }
        if (name === 'agents') return { get: id => agents.get(id), list: () => [] }
        if (name === 'sessionPersistence') return { stat }
        if (name === 'sessions') return { flush }
      },
      tools: { register() {} }, systemPrompt: { section: () => () => {}, variable: () => () => {} },
      reflect: { provide: (name, value) => provided.set(name, value) },
      on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name) },
      logger: { warn }, emit() {}, effect() {},
    }
    const dispose = createBlackboardPlugin()(ctx)
    const runtime = runtimeBlackboard(ctx)
    t.after(dispose)
    return { dispose, handlers, runtime, service: provided.get('weirBlackboard') }
  }
  return { ...f, agents, agent, mount }
}
async function secondHost(home) {
  const { execFile } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  return new Promise((resolve, reject) => execFile(process.execPath, [fileURLToPath(new URL('./worker.js', import.meta.url)), home, 'handoff'], (error, out) => error ? reject(error) : resolve(JSON.parse(out.trim()))))
}

test('unmount before Agent disposal releases final writer for second host', async t => {
  const f = await mountedFixture(t), m = f.mount()
  await m.service.write({ agent: f.agent }, entry)
  await m.dispose()
  f.agents.delete(ID)
  m.handlers.get('agent/disposed')?.({ agent: f.agent })
  assert.equal((await secondHost(f.home)).ok, true)
})

test('unmount does not revoke another mounted participant of the same Agent', async t => {
  const f = await mountedFixture(t), a = f.mount(), b = f.mount()
  await a.service.apply({ agent: f.agent }, entry.key)
  await b.service.apply({ agent: f.agent }, entry.key)
  await a.dispose()
  assert.equal((await b.service.tokensOf(ID))[0].holder, ID)
  assert.equal((await secondHost(f.home)).ok, false)
  await b.dispose()
  assert.equal((await secondHost(f.home)).ok, true)
})

for (const face of ['tool', 'remote']) test(`${face} apply paused in ensure cannot grant after disposal`, async t => {
  const f = await mountedFixture(t), m = f.mount()
  let resume, reached
  const gate = new Promise(resolve => { resume = resolve })
  const paused = new Promise(resolve => { reached = resolve })
  const ensure = m.runtime.kernel.ensure
  m.runtime.kernel.ensure = async id => { await ensure(id); reached(); await gate }
  const pending = face === 'tool' ? m.service.apply({ agent: f.agent }, entry.key) : createBlackboardRemoteService().apply(f.agent, { key: entry.key })
  const rejected = assert.rejects(pending, /disposed|inactive/)
  await paused
  f.agents.delete(ID)
  const disposal = m.handlers.get('agent/disposed')({ agent: f.agent })
  resume()
  await rejected
  await disposal
  assert.deepEqual(await m.service.tokensOf(ID), [])
  assert.equal((await secondHost(f.home)).ok, true)
  m.runtime.kernel.ensure = ensure
  const replacement = { ...f.agent }
  f.agents.set(ID, replacement)
  assert.equal((await m.service.apply({ agent: replacement }, entry.key)).status, 'granted')
  assert.equal((await m.service.tokensOf(ID))[0].holder, ID)
})

test('unmount during ensure fences pending calls and drains writer before remount', async t => {
  const f = await mountedFixture(t), a = f.mount()
  let resume, reached
  const gate = new Promise(resolve => { resume = resolve })
  const paused = new Promise(resolve => { reached = resolve })
  const ensure = a.runtime.kernel.ensure
  a.runtime.kernel.ensure = async id => { await ensure(id); reached(); await gate }
  const rejected = assert.rejects(a.service.apply({ agent: f.agent }, entry.key), /inactive/)
  await paused
  const closing = a.dispose()
  const b = f.mount()
  const replacement = b.service.apply({ agent: f.agent }, 'replacement')
  resume()
  await rejected; await closing
  assert.equal((await replacement).status, 'granted')
  assert.deepEqual((await b.service.tokensOf(ID)).map(row => row.key), ['replacement'])
  a.runtime.kernel.ensure = ensure
  assert.equal((await secondHost(f.home)).ok, false)
  await b.dispose()
  assert.equal((await secondHost(f.home)).ok, true)
})

test('distinct mounted child survives root mount removal and stale disposal', async t => {
  const f = await mountedFixture(t), a = f.mount(), b = f.mount()
  const child = { id: 'child', session: { header: { id: 'child', cwd: f.cwd, delegationDepth: 1, parentSession: ID } } }
  f.agents.set(child.id, child)
  await a.service.apply({ agent: f.agent }, 'root-key')
  await b.service.apply({ agent: child }, 'child-key')
  await a.dispose()
  assert.deepEqual((await b.service.tokensOf(ID)).map(row => row.holder), ['child'])
  assert.equal((await secondHost(f.home)).ok, false)
  const replacement = { ...child }
  f.agents.set(child.id, replacement)
  await b.service.apply({ agent: replacement }, 'replacement')
  await b.handlers.get('agent/disposed')({ agent: child })
  assert.deepEqual((await b.service.tokensOf(ID)).map(row => row.key), ['replacement'])
  await b.dispose()
  assert.equal((await secondHost(f.home)).ok, true)
})

for (const face of ['tool', 'remote']) test(`${face} disposal while apply is in flight rejects result and drains authority`, async t => {
  const f = await mountedFixture(t), m = f.mount()
  let resume, reached
  const gate = new Promise(resolve => { resume = resolve })
  const paused = new Promise(resolve => { reached = resolve })
  const apply = m.runtime.kernel.apply
  m.runtime.kernel.apply = async (...args) => { reached(); await gate; return apply(...args) }
  const pending = face === 'tool' ? m.service.apply({ agent: f.agent }, entry.key) : createBlackboardRemoteService().apply(f.agent, { key: entry.key })
  const rejected = assert.rejects(pending, /disposed/)
  await paused
  f.agents.delete(ID)
  const disposed = m.handlers.get('agent/disposed')({ agent: f.agent })
  resume()
  await rejected; await disposed
  assert.deepEqual(await m.service.tokensOf(ID), [])
  assert.equal((await secondHost(f.home)).ok, true)
  m.runtime.kernel.apply = apply
})


test('schema v1 lineage survives cold recovery and fork; reads never persist derived fields', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  const legacy = await fs.readFile(f.side, 'utf8')
  assert.equal(Object.hasOwn(decodeRecord(legacy, ID).entries[0], 'supersedes'), false)
  const newer = { ...entry, key: 'newer', supersedes: [entry.key] }
  await f.board.write(ID, newer)
  const before = await fs.readFile(f.side, 'utf8')
  const record = JSON.parse(before)
  assert.equal(record.schemaVersion, 1)
  assert.deepEqual(record.entries[1].supersedes, [entry.key])
  assert.equal(Object.hasOwn(record.entries[0], 'supersededBy'), false)

  const cold = createDurableBlackboard({ storage: createBlackboardStorage({ home: f.home }) })
  const { entries, total } = await cold.list(ID, { query: 'KNOWLEDGE nonempty' })
  assert.equal(total, 2)
  assert.deepEqual(entries.map(row => row.supersededBy), [['newer']])
  assert.deepEqual((await cold.read(ID, ['newer'], { count: false })).found[0].supersedes, [entry.key])
  assert.equal(await fs.readFile(f.side, 'utf8'), before)

  const forkId = 'session-lineage-fork'
  const fork = await forkSession(f, forkId, ID)
  assert.equal(await f.storage.seedFork(forkId, ID, f.cwd), true)
  assert.deepEqual(decodeRecord(await fs.readFile(fork.side, 'utf8'), forkId).entries[1].supersedes, [entry.key])
  assert.deepEqual((await cold.read(forkId, [entry.key], { count: false })).found[0].supersededBy, ['newer'])

  await f.board.apply(ID, entry)
  assert.equal((await f.board.deleteKey(ID, entry)).status, 'deleted')
  const dangling = await fs.readFile(f.side, 'utf8')
  assert.deepEqual(decodeRecord(dangling, ID).entries[0].supersedes, [entry.key])
  assert.equal(Object.hasOwn((await cold.entriesOf(ID))[0], 'supersedes'), false)
  assert.equal(await fs.readFile(f.side, 'utf8'), dangling)
  await f.board.apply(ID, newer)
  await f.board.write(ID, { ...newer, supersedes: undefined })
  assert.equal(Object.hasOwn(decodeRecord(await fs.readFile(f.side, 'utf8'), ID).entries[0], 'supersedes'), false)
})

test('schema v1 refuses malformed lineage and never revives derived links', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  const record = JSON.parse(await fs.readFile(f.side, 'utf8'))
  for (const supersedes of [null, 'missing', [3], ['bad key'], ['missing', 'missing'], [entry.key]]) {
    record.entries[0].supersedes = supersedes
    assert.throws(() => decodeRecord(JSON.stringify(record), ID), /supersedes|key/)
  }
  record.entries[0].supersedes = ['missing']
  record.entries[0].supersededBy = ['not-durable']
  const [decoded] = decodeRecord(JSON.stringify(record), ID).entries
  assert.deepEqual(decoded.supersedes, ['missing'])
  assert.equal(Object.hasOwn(decoded, 'supersededBy'), false)
})

test('seed publication refuses an initialized sidecar that appeared while syncing', async t => {
  const id = 'session-fork'
  const empty = JSON.stringify({ schemaVersion: 1, rootSessionId: id, revision: 0, entries: [] })
  const f = await fixture(t, { hook: async (op, path) => {
    if (op === 'rename' && path === child.side) await fs.writeFile(path, empty, { flag: 'wx' })
  } })
  const child = await forkSession(f, id, ID)
  await f.board.write(ID, entry)
  await assert.rejects(f.storage.seedFork(id, ID, f.cwd), /changed|initialized/)
  assert.equal(await fs.readFile(child.side, 'utf8'), empty)
})

test('fork rechecks lock identity before commit and leaves a replacement untouched', async t => {
  const id = 'session-fork'
  const f = await fixture(t, { hook: async (op, path) => {
    if (op !== 'rename' || path !== child.side) return
    await fs.copyFile(lock, lock + '.replacement')
    assert.equal(await fs.realpath(lock), lock)
    await fs.rename(lock + '.replacement', lock)
  } })
  const child = await forkSession(f, id, ID)
  const lock = join(child.dir, 'weir-blackboard.lock')
  await f.board.write(ID, entry)
  await assert.rejects(f.storage.seedFork(id, ID, f.cwd), /lock/)
  assert.deepEqual((await fs.readdir(child.dir)).sort(), ['session.v4.jsonl', 'weir-blackboard.lock'])
})

test('frozen wall time cannot extend lock contention or leak a candidate', async () => {
  const { runFaultProbe } = await import('../helpers/fault-probe.js')
  const probe = await runFaultProbe(new URL('../fixtures/blackboard-header-lock.js', import.meta.url), { timeoutMs: 2000 })
  assert.deepEqual(probe.result, { refused: true, files: ['session.v4.jsonl', 'weir-blackboard.lock'] })
  assert.ok(probe.heartbeats > 0 && probe.secondBeforeResult)
  assert.equal(probe.second, 'responsive')
})

test('fork refuses a replaced canonical log even with identical header and basename', async t => {
  const id = 'session-fork'
  const f = await fixture(t, { hook: async (op, path) => {
    if (op !== 'rename' || path !== child.side) return
    await fs.copyFile(child.log, child.log + '.new')
    assert.equal(await fs.realpath(child.log), child.log)
    await fs.rename(child.log + '.new', child.log)
  } })
  const child = await forkSession(f, id, ID)
  await f.board.write(ID, entry)
  await assert.rejects(f.storage.seedFork(id, ID, f.cwd), /changed/)
  assert.deepEqual(await fs.readdir(child.dir), ['session.v4.jsonl'])
})

test('mounted creation reserves source order synchronously and consecutive forks see independent boards', async t => {
  const f = await mountedFixture(t), m = f.mount()
  await m.service.write({ agent: f.agent }, entry)
  await m.service.apply({ agent: f.agent }, entry.key)
  async function fork(id, source) {
    const dir = join(f.home, 'sessions', 'workspace', id)
    await fs.mkdir(dir)
    const header = { type: 'session', version: 4, id, cwd: f.cwd, isSeeded: true }
    await fs.writeFile(join(dir, 'session.v4.jsonl'), JSON.stringify(header) + '\n')
    const agent = { id, session: { header } }
    f.agents.set(id, agent)
    m.runtime.forkSources.set(id, source)
    assert.equal(m.handlers.get('agent/created')({ agent }), undefined)
    return agent
  }
  const child = await fork('first', ID)
  await m.runtime.kernel.write(ID, { ...entry, key: 'later' })
  const next = await fork('second', child.id)
  await m.service.write({ agent: child }, { ...entry, key: 'after' })
  assert.deepEqual((await m.service.list({ agent: next })).entries.map(e => e.key), ['knowledge'])
  assert.deepEqual(await m.service.tokensOf(child.id), [])
  await m.dispose()
})

test('oversized valid sidecars are neither loaded nor replaced; oversized mutations leave tokens intact', async t => {
  const f = await fixture(t)
  await f.board.write(ID, entry)
  await f.board.apply(ID, entry)
  const before = await fs.readFile(f.side, 'utf8')
  const content = 'a'.repeat(4 * 1024 * 1024)
  await assert.rejects(f.board.write(ID, { ...entry, content }), /limit/)
  assert.equal((await f.board.tokensOf(ID))[0].holder, ID)
  assert.equal(await fs.readFile(f.side, 'utf8'), before)
  const oversized = before.replace('durable body', content)
  await fs.writeFile(f.side, oversized)
  await assert.rejects(f.board.ensure(ID), /limit/)
  assert.equal(await fs.readFile(f.side, 'utf8'), oversized)
})

for (const stage of ['initial', 'update', 'migration']) test(`${stage} publication preserves a competing sidecar installed during fsync`, async t => {
  let target
  const other = JSON.stringify({ schemaVersion: 1, rootSessionId: ID, revision: 99, entries: [] })
  const f = await fixture(t, { hook: async (op, path) => {
    if (op === 'rename' && path === target) await fs.writeFile(target, other)
  } })
  if (stage !== 'initial') await f.board.write(ID, entry)
  target = f.side
  if (stage === 'migration') {
    const log = join(f.dir, 'session.v5.jsonl')
    await fs.writeFile(log, JSON.stringify({ type: 'session', version: 5, id: ID, cwd: f.cwd }) + '\n')
    target = log + '_bb'
  }
  await assert.rejects(f.board.write(ID, { ...entry, key: 'more' }))
  assert.equal(await fs.readFile(target, 'utf8'), other)
  if (stage === 'migration') assert.equal(JSON.parse(await fs.readFile(f.side)).entries[0].key, entry.key)
})

test('a replaced publication temp is neither committed nor removed', async t => {
  let temp, armed = false
  const f = await fixture(t, { hook: async (op, path) => {
    if (armed && op === 'file-fsync') {
      temp = path
      await fs.writeFile(path + '.replacement', 'foreign')
      assert.equal(await fs.realpath(path), path)
      await fs.rename(path + '.replacement', path)
    }
  } })
  await f.board.write(ID, entry)
  const original = await fs.readFile(f.side)
  armed = true
  await assert.rejects(f.board.write(ID, { ...entry, key: 'another' }))
  assert.deepEqual(await fs.readFile(f.side), original)
  assert.equal(await fs.readFile(temp, 'utf8'), 'foreign')
})

test('a stalled root cannot delay independent board access or disposal', async t => {
  const f = await mountedFixture(t)
  const started = Promise.withResolvers(), blocked = Promise.withResolvers()
  const m = f.mount(id => {
    if (id !== 'slow') return true
    started.resolve()
    return blocked.promise
  })
  const slow = { id: 'slow', session: { header: { id: 'slow', cwd: f.cwd } } }
  f.agents.set(slow.id, slow)
  assert.equal(m.handlers.get('agent/created')({ agent: slow }), undefined)
  await started.promise
  const independent = (async () => {
    await m.service.write({ agent: f.agent }, entry)
    await m.handlers.get('agent/disposed')({ agent: f.agent })
    return 'released'
  })()
  let timeout
  try {
    const result = await Promise.race([independent, new Promise(resolve => { timeout = setTimeout(resolve, 1800, 'stalled') })])
    assert.equal(result, 'released')
  } finally {
    clearTimeout(timeout)
    blocked.resolve(false)
    await independent
  }
})

test('the preparation deadline includes time queued behind a stalled root', async t => {
  const f = await mountedFixture(t)
  const blocked = Promise.withResolvers()
  const m = f.mount(() => blocked.promise)
  const start = performance.now()
  m.handlers.get('agent/created')({ agent: f.agent })
  const pending = m.service.apply({ agent: f.agent }, entry.key)
  try {
    await assert.rejects(pending, /timeout|expired|inactive/)
    assert.ok(performance.now() - start < 6500, 'a queued request must not receive a second five seconds')
  } finally { blocked.resolve(false) }
  assert.deepEqual(await m.service.tokensOf(ID), [])
})

test('status stays unknown between fork admission and actual publication', async t => {
  const { readStatusDetail } = await import('../../src/status/bridge.js')
  const f = await mountedFixture(t), m = f.mount()
  await m.service.write({ agent: f.agent }, entry)
  const id = 'fork-count'
  const child = await forkSession(f, id, ID)
  const agent = { id, session: { header: JSON.parse(await fs.readFile(child.log)) } }
  f.agents.set(id, agent)
  const lock = join(child.dir, 'weir-blackboard.lock')
  await fs.writeFile(lock, JSON.stringify({ schemaVersion: 1, pid: process.pid, host: hostname(), token: 'live' }))
  m.handlers.get('agent/created')({ agent })
  const status = () => readStatusDetail('blackboard', { agent, session: agent.session, sessionId: id })
  try {
    for (let i = 0; i < 100 && !(await fs.readdir(child.dir)).some(name => name.endsWith('.candidate')); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok((await fs.readdir(child.dir)).some(name => name.endsWith('.candidate')))
    assert.equal(await status(), null)
  } finally {
    assert.equal(await fs.realpath(lock), lock)
    await fs.unlink(lock)
  }
  assert.equal((await m.service.list({ agent })).total, 1)
  assert.deepEqual(await status(), { entryCount: 1 })
})

test('an immediate fork of a preparing fork cannot be overtaken by a source write', async t => {
  const f = await mountedFixture(t)
  const gate = Promise.withResolvers()
  const m = f.mount(id => id === 'first' ? gate.promise : true)
  await m.service.write({ agent: f.agent }, entry)
  const fork = async (id, source) => {
    const dir = join(f.home, 'sessions', 'workspace', id)
    await fs.mkdir(dir)
    const header = { type: 'session', version: 4, id, cwd: f.cwd, isSeeded: true }
    await fs.writeFile(join(dir, 'session.v4.jsonl'), JSON.stringify(header) + '\n')
    const agent = { id, session: { header } }
    f.agents.set(id, agent)
    m.runtime.forkSources.set(id, source)
    m.handlers.get('agent/created')({ agent })
    return agent
  }
  const first = await fork('first', ID)
  const second = await fork('second', first.id)
  const later = m.runtime.kernel.write(first.id, { ...entry, holderId: first.id, key: 'later' })
  const listing = m.service.list({ agent: second })
  gate.resolve(true)
  await later
  assert.deepEqual((await listing).entries.map(e => e.key), ['knowledge'])
  assert.equal((await m.service.list({ agent: first })).total, 2)
})

test('fork of a cold delegated source excludes later root writes even before ancestry is known', async t => {
  const f = await mountedFixture(t)
  const gate = Promise.withResolvers()
  const m = f.mount(id => id === 'fork' ? gate.promise : true)
  await m.service.write({ agent: f.agent }, entry)
  const parent = await forkSession(f, 'delegated', ID)
  const header = JSON.parse(await fs.readFile(parent.log))
  await fs.writeFile(parent.log, JSON.stringify({ ...header, delegationDepth: 1 }) + '\n')
  const child = await forkSession(f, 'fork', 'delegated')
  const agent = { id: 'fork', session: { header: JSON.parse(await fs.readFile(child.log)) } }
  f.agents.set(agent.id, agent)
  m.handlers.get('agent/created')({ agent })
  const later = m.service.write({ agent: f.agent }, { ...entry, key: 'later' })
  try { await Promise.race([later, new Promise(resolve => setTimeout(resolve, 300))]) } finally { gate.resolve(true) }
  await later
  assert.deepEqual((await m.service.list({ agent })).entries.map(e => e.key), ['knowledge'])
})

test('only the final mount closes its probe handle, and old references cannot restart it', async t => {
  const f = await mountedFixture(t), a = f.mount(), b = f.mount()
  await a.service.list({ agent: f.agent })
  await a.dispose()
  await b.service.list({ agent: f.agent })
  await b.dispose()
  await assert.rejects(b.runtime.storage.locate(ID), /CLOSED/)
  const next = f.mount()
  await next.service.list({ agent: f.agent })
  await assert.rejects(b.runtime.storage.locate(ID), /CLOSED/)
})

test('a captured source cannot seed a different or non-seeded on-disk identity', async t => {
  const f = await mountedFixture(t), m = f.mount()
  await m.service.write({ agent: f.agent }, entry)
  const id = 'wrong-disk'
  const child = await forkSession(f, id, undefined)
  const agent = { id, session: { header: { id, isSeeded: true, cwd: f.cwd } } }
  f.agents.set(id, agent)
  m.runtime.forkSources.set(id, ID)
  await assert.rejects(m.service.list({ agent }), /mismatch/)
  await assert.rejects(fs.stat(child.side), { code: 'ENOENT' })
})

for (const phase of ['stat', 'flush']) test(`public apply cancels a hung ${phase} and discards late persistence`, async t => {
  const f = await mountedFixture(t)
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  const wait = () => { started.resolve(); return pending.promise }
  let flushes = 0
  const m = f.mount(phase === 'stat' ? wait : () => true, () => { flushes++; return phase === 'flush' ? wait() : true })
  const ctl = new AbortController()
  const rejected = assert.rejects(m.service.apply({ agent: f.agent, signal: ctl.signal }, entry.key))
  await started.promise
  const start = performance.now()
  ctl.abort()
  await rejected
  pending.resolve(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(performance.now() - start < 500, 'cancellation waited for the preparation deadline')
  assert.equal(flushes, phase === 'stat' ? 0 : 1)
  assert.deepEqual(await m.service.tokensOf(ID), [])
  assert.deepEqual(await fs.readdir(f.dir), ['session.v4.jsonl'])
})

test('cancelled queued applies free their slots without overtaking another mount', async t => {
  const f = await mountedFixture(t)
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  const a = f.mount(() => { started.resolve(); return pending.promise }), b = f.mount()
  const owner = a.service.apply({ agent: f.agent }, 'first')
  await started.promise
  const ctl = new AbortController()
  const waiting = Array.from({ length: 63 }, () => assert.rejects(b.service.apply({ agent: f.agent, signal: ctl.signal }, 'cancelled')))
  let timeout, successor
  try {
    ctl.abort()
    await Promise.race([Promise.all(waiting), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('still queued')), 500) })])
    successor = b.service.apply({ agent: f.agent }, 'second')
  } finally {
    clearTimeout(timeout)
    pending.resolve(true)
    await owner
  }
  assert.equal((await successor).status, 'granted')
  assert.deepEqual((await b.service.tokensOf(ID)).map(token => token.key), ['first', 'second'])
})

test('dispose shares one grace window with writer cleanup and leaves foreign locks alone', async t => {
  const f = await mountedFixture(t), m = f.mount()
  await m.service.write({ agent: f.agent }, entry)
  await m.service.apply({ agent: f.agent }, entry.key)
  const lock = join(f.dir, 'weir-blackboard.lock')
  const prior = await fs.readFile(f.side)
  const owner = JSON.stringify({ schemaVersion: 1, pid: process.pid, host: hostname(), token: 'other' })
  await fs.writeFile(lock, owner, { flag: 'wx' })
  const start = performance.now()
  const closing = m.dispose()
  await assert.rejects(m.service.apply({ agent: f.agent }, 'late'), /inactive/)
  await closing
  assert.ok(performance.now() - start < 2100, 'cleanup started another lock budget')
  assert.equal(await fs.readFile(lock, 'utf8'), owner)
  assert.deepEqual(await fs.readFile(f.side), prior)
  assert.deepEqual((await fs.readdir(f.dir)).filter(name => name.endsWith('.candidate')), [])
  assert.equal(await fs.realpath(lock), lock)
  await fs.unlink(lock)
  const next = f.mount()
  assert.equal((await next.service.write({ agent: f.agent }, entry)).status, 'no-authority')
  assert.equal((await secondHost(f.home)).ok, false)
})

test('unmount withdraws queued requests without waiting for a live mount or revoking its holder', async t => {
  const f = await mountedFixture(t)
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  const live = f.mount(() => { started.resolve(); return gate.promise }), retiring = f.mount()
  const owner = live.service.apply({ agent: f.agent }, entry.key)
  await started.promise
  const rejected = assert.rejects(retiring.service.apply({ agent: f.agent }, 'queued'))
  const start = performance.now()
  try {
    await Promise.all([retiring.dispose(), rejected])
    assert.ok(performance.now() - start < 2100)
  } finally { gate.resolve(true) }
  assert.equal((await owner).status, 'granted')
  await assert.rejects(retiring.service.releaseHolder(ID), /inactive/)
  await assert.rejects(retiring.service.dropBoard(ID), /inactive/)
  assert.deepEqual((await live.service.tokensOf(ID)).map(t => t.key), [entry.key])
})

test('closing a source behind a live fork bounds cleanup without cancelling the fork or losing writer isolation', async t => {
  const f = await mountedFixture(t), source = f.mount()
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  const live = f.mount(id => {
    if (id !== 'fork') return true
    started.resolve()
    return gate.promise
  })
  await source.service.write({ agent: f.agent }, entry)
  await source.service.apply({ agent: f.agent }, entry.key)
  const child = await forkSession(f, 'fork', ID)
  const agent = { id: 'fork', session: { header: JSON.parse(await fs.readFile(child.log)) } }
  f.agents.set(agent.id, agent)
  const listing = live.service.list({ agent })
  await started.promise
  const start = performance.now()
  try {
    await source.dispose()
    assert.ok(performance.now() - start < 2100, 'cleanup was queued behind the live fork')
  } finally { gate.resolve(true) }
  assert.equal((await listing).total, 1)
  assert.equal((await live.service.write({ agent: f.agent }, entry)).status, 'no-authority')
  assert.equal((await secondHost(f.home)).ok, false)
})

test('an apply cancelled during final unlock cannot publish a late token', async t => {
  const f = await mountedFixture(t), m = f.mount()
  await m.service.write({ agent: f.agent }, entry)
  const ctl = new AbortController()
  const { syncBuiltinESMExports } = await import('node:module')
  const unlink = fs.unlink
  let locks = 0
  const mock = t.mock.method(fs.default, 'unlink', async path => {
    // A known board is locked once for ensure, then for arbitration.
    if (path === join(f.dir, 'weir-blackboard.lock') && ++locks === 2) ctl.abort()
    return unlink(path)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(m.service.apply({ agent: f.agent, signal: ctl.signal }, entry.key))
    assert.ok(ctl.signal.aborted)
    assert.equal((await m.service.write({ agent: f.agent }, entry)).status, 'no-authority')
  } finally { mock.mock.restore(); syncBuiltinESMExports() }
})

test('cancelling a delivered write reports uncertainty and never reuses the prior grant', async t => {
  const f = await mountedFixture(t), m = f.mount()
  const exec = { agent: f.agent }
  await m.service.write(exec, entry)
  await m.service.apply(exec, entry.key)
  const ctl = new AbortController(), delivered = Promise.withResolvers(), resume = Promise.withResolvers()
  const { syncBuiltinESMExports } = await import('node:module')
  const rename = fs.rename
  const mock = t.mock.method(fs.default, 'rename', async (from, to) => {
    await rename(from, to)
    if (to === f.side) { delivered.resolve(); await resume.promise }
  })
  syncBuiltinESMExports()
  const changed = { ...entry, content: 'committed' }
  const writing = m.service.write({ ...exec, signal: ctl.signal }, changed)
  let timeout
  try {
    await delivered.promise
    const queued = assert.rejects(m.service.apply(exec, entry.key), /pending/)
    ctl.abort()
    await Promise.race([assert.rejects(writing, /unconfirmed/), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('stuck after delivery')), 500) })])
    await assert.rejects(m.service.apply(exec, entry.key), /pending/)
    await queued
  } finally {
    clearTimeout(timeout)
    resume.resolve()
    mock.mock.restore(); syncBuiltinESMExports()
    await writing.catch(() => {})
  }
  assert.equal((await m.service.entriesOf(ID))[0].content, 'committed')
  assert.equal((await m.service.write(exec, entry)).status, 'no-authority')
})

test('unconfirmed post-rename bytes cannot authorize replay or consume unrelated grants', async t => {
  let fail = false, committed
  const f = await fixture(t, { hook: async stage => {
    if (!fail || stage !== 'dir-fsync') return
    committed = await fs.readFile(f.side)
    await fs.writeFile(f.side, 'unreadable')
    throw new Error('lost acknowledgement')
  } })
  await f.board.write(ID, entry)
  await f.board.apply(ID, entry)
  await f.board.apply(ID, { ...entry, key: 'other' })
  fail = true
  await assert.rejects(f.board.write(ID, { ...entry, content: 'committed' }), /unconfirmed/)
  fail = false
  await fs.writeFile(f.side, committed)
  assert.equal((await f.board.write(ID, entry)).status, 'no-authority')
  assert.deepEqual((await f.board.tokensOf(ID)).map(t => t.key), ['other'])
})

test('full admission reports a lost fork window and never seeds a newer source on retry', async t => {
  const f = await mountedFixture(t), warnings = []
  const started = Promise.withResolvers(), gate = Promise.withResolvers()
  const m = f.mount(id => {
    if (id !== 'busy') return true
    started.resolve()
    return gate.promise
  }, undefined, message => warnings.push(message))
  await m.service.write({ agent: f.agent }, entry)
  const busy = { id: 'busy', session: { header: { id: 'busy', cwd: f.cwd } } }
  f.agents.set(busy.id, busy)
  const ctl = new AbortController()
  const requests = Array.from({ length: 64 }, () => assert.rejects(m.service.list({ agent: busy, signal: ctl.signal })))
  await started.promise
  const forks = []
  try {
    for (const id of ['legacy', 'ordinary']) {
      const child = await forkSession(f, id, id === 'legacy' ? ID : undefined)
      const header = { ...JSON.parse(await fs.readFile(child.log)), isSeeded: true }
      await fs.writeFile(child.log, JSON.stringify(header) + '\n')
      const agent = { id, session: { header } }
      f.agents.set(id, agent)
      forks.push(agent)
      if (id === 'ordinary') m.runtime.forkSources.set(id, ID)
      assert.equal(m.handlers.get('agent/created')({ agent }), undefined)
      await assert.rejects(m.service.list({ agent }), /busy/)
    }
  } finally {
    ctl.abort()
    await Promise.all(requests)
    gate.resolve(false)
  }
  await m.service.write({ agent: f.agent }, { ...entry, key: 'later' })
  for (const agent of forks) assert.equal((await m.service.list({ agent })).total, 0)
  assert.equal(warnings.filter(message => message.includes('fork seeding failed')).length, 2)
})

test('a delayed writer cleanup probe cannot remove a remounted writer or keep repeating', async t => {
  const f = await mountedFixture(t), original = f.mount()
  const exec = { agent: f.agent }
  await original.service.write(exec, entry)
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  const { syncBuiltinESMExports } = await import('node:module')
  const stat = fs.lstat
  let calls = 0
  const mock = t.mock.method(fs.default, 'lstat', async path => {
    if (path === f.log && ++calls === 1) { started.resolve(); await gate.promise }
    return stat(path)
  })
  syncBuiltinESMExports()
  const start = performance.now()
  const closing = original.dispose()
  try {
    await started.promise
    await closing
    assert.ok(performance.now() - start < 2100)
    const replacement = f.mount()
    await replacement.service.apply(exec, entry.key)
    gate.resolve()
    assert.equal((await replacement.service.write(exec, entry)).status, 'updated')
    assert.equal((await secondHost(f.home)).ok, false)
  } finally {
    gate.resolve()
    mock.mock.restore(); syncBuiltinESMExports()
    await closing
  }
})

test('closing cancels a live service snapshot lock wait and leaves no retry behind', async t => {
  const f = await mountedFixture(t), m = f.mount()
  const lock = join(f.dir, 'weir-blackboard.lock')
  const owner = JSON.stringify({ schemaVersion: 1, pid: process.pid, host: hostname(), token: 'other' })
  await fs.writeFile(lock, owner, { flag: 'wx' })
  const pending = assert.rejects(m.service.entriesOf(ID))
  const candidates = async () => (await fs.readdir(f.dir)).filter(name => name.endsWith('.candidate'))
  for (let i = 0; i < 100 && !(await candidates()).length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal((await candidates()).length, 1)
  const start = performance.now()
  await Promise.all([pending, m.dispose()])
  assert.ok(performance.now() - start < 2100)
  assert.deepEqual(await candidates(), [])
  assert.equal(await fs.readFile(lock, 'utf8'), owner)
})
