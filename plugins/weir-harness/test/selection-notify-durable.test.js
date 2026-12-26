// durable-pending-notice (D1/D2/D4/D5): the pending model-facing capability
// notice is a durable capability-store unit, not a process Map. Every test here
// drives the notifier over a REAL store root and stands a FRESH module instance
// (a restarted host process) beside it — the guarantee is "the obligation
// outlives the process that queued it", so a same-instance round trip proves
// nothing.
import { test, expect, storePlatformSkip } from './helpers.js'
import assert from 'node:assert/strict'
import { setTimeout as delay, setImmediate as turn } from 'node:timers/promises'
import { mkdtemp, readFile, realpath, rm, writeFile, mkdir } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createNodeFs } from '../src/capabilities/store/fs-adapter.js'
import { openCapabilityStore } from '../src/capabilities/store/store.js'
import { createStubLiveness } from './helpers/stub-liveness.js'
import { AUDIT_TYPES, createAudit } from '../src/shared/audit.js'
import { createSelectionNotifier } from '../src/capabilities/selection-notify.js'

const skip = storePlatformSkip
const SESSION = 'session-9b1d4f7a-1111-4c2d-8e3f-000000000001'
const OTHER = 'session-9b1d4f7a-2222-4c2d-8e3f-000000000002'
const NEVER = 'session-9b1d4f7a-3333-4c2d-8e3f-000000000003'
const unit = { kind: 'notice', sessionId: SESSION }
const noticePath = root => join(root, 'sessions', SESSION, 'notice.json')

/**
 * One store root plus two independent views of it: `notifier()` is this
 * process, `restart()` is the next host process (a fresh store handle AND a
 * fresh module instance over the same files).
 */
async function fixture(t) {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'weir-notice-durable-'))
  t.after(async () => {
    assert.equal(dirname(resolve(root)), base)
    assert.ok(root.startsWith(join(base, 'weir-notice-durable-')))
    await rm(root, { recursive: true, force: true })
  })
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness(), deadlineMs: 50 })
  const emitted = []
  const audit = createAudit({ emit: (type, record) => emitted.push({ type, record }) })
  const open = () => openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness() })
  return {
    root,
    store,
    emitted,
    audit,
    notifier: () => createSelectionNotifier({ store, audit }),
    restart: () => createSelectionNotifier({ store: open(), audit }),
    open,
  }
}

const noticeAudits = emitted => emitted.filter(entry => entry.type === `weir/${AUDIT_TYPES.capabilityNotice}`)
  .map(entry => entry.record.data)

test('2.1 a queued delta is durable: a fresh module instance over the same root reports the obligation', { skip }, async t => {
  const { store, notifier, restart } = await fixture(t)
  await notifier().queue(SESSION, { added: ['alpha', 'beta'], removed: [] })

  // The record itself: a normal store unit under sessions/<id>/notice.json.
  const record = await store.read(unit)
  expect(record.kind).toBe('ok')
  expect(record.payload).toEqual({ added: ['alpha', 'beta'], removed: [] })

  // The restart guarantee: nothing but the file carries the obligation.
  const restarted = restart()
  expect(await restarted.pending(SESSION)).toEqual({ added: ['alpha', 'beta'], removed: [], revision: 1 })
  expect(restarted.has(SESSION)).toBe(true)
  // A session that never applied owes nothing — an absent unit is not an error.
  expect(await restarted.pending(NEVER)).toBeNull()
  expect(restarted.has(NEVER)).toBe(false)
})

test('2.2 coalescing holds against the durable pending, including across a restart', { skip }, async t => {
  const { notifier, restart } = await fixture(t)
  await notifier().queue(SESSION, { added: ['x', 'y'], removed: [] })
  // A restarted process continues the same obligation instead of starting over.
  const restarted = restart()
  await restarted.queue(SESSION, { added: [], removed: ['x'] })
  // x was added then removed before the next request: net zero, out of both sets.
  expect(await restarted.pending(SESSION)).toEqual({ added: ['y'], removed: [], revision: 2 })
  // Re-queueing the same delta is a no-op — no new revision, no double announce.
  await restarted.queue(SESSION, { added: ['y'], removed: [] })
  expect(await restarted.pending(SESSION)).toEqual({ added: ['y'], removed: [], revision: 2 })
  // The last name nets out too: nothing is owed any more.
  await restarted.queue(SESSION, { added: [], removed: ['y'] })
  expect(await restarted.pending(SESSION)).toBeNull()
  expect(restarted.has(SESSION)).toBe(false)
  // Sessions are independent units.
  await restarted.queue(OTHER, { added: ['other'], removed: [] })
  expect(await restarted.pending(OTHER)).toEqual({ added: ['other'], removed: [], revision: 1 })
})

test('2.3 clear-on-delivery: the obligation outlives an unsent notice and is subtracted once delivered', { skip }, async t => {
  const { store, notifier, restart } = await fixture(t)
  const n = notifier()
  await n.queue(SESSION, { added: ['a'], removed: ['b'] })
  // Reading is not delivering: the obligation is still there afterwards.
  const pending = await n.pending(SESSION)
  expect(pending.added).toEqual(['a'])
  expect(await n.pending(SESSION)).toEqual({ added: ['a'], removed: ['b'], revision: 1 })

  const cleared = await n.clearDelivered(SESSION, pending)
  expect(cleared.status).toBe('cleared')
  // A fresh process sees no obligation, and neither does the local mirror.
  expect(await restart().pending(SESSION)).toBeNull()
  expect(n.has(SESSION)).toBe(false)
  expect(await n.pending(SESSION)).toBeNull()
  // The cleared unit keeps NO names (the payload is emptied, not deleted).
  expect((await store.read(unit)).payload).toEqual({ added: [], removed: [] })
  // A clear over an empty unit, or over a unit that never existed, is a no-op.
  const revision = (await store.read(unit)).revision
  expect((await n.clearDelivered(SESSION, { added: [], removed: [] })).status).toBe('empty')
  expect((await store.read(unit)).revision).toBe(revision)
  expect((await n.clearDelivered(NEVER, { added: [], removed: [] })).status).toBe('absent')
  expect((await store.read({ kind: 'notice', sessionId: NEVER })).kind).toBe('absent')
})

test('2.4 a lost clear race subtracts only the delivered names and leaves the concurrent delta pending', { skip }, async t => {
  const { notifier, restart } = await fixture(t)
  const n = notifier()
  await n.queue(SESSION, { added: ['alpha'], removed: [] })
  // The delivery read: revision 1, alpha owed.
  const delivered = await n.pending(SESSION)
  expect(delivered.revision).toBe(1)
  // Between the read and the clear CAS, another Apply merges its delta.
  const concurrent = restart()
  await concurrent.queue(SESSION, { added: ['beta'], removed: [] })
  expect(await concurrent.pending(SESSION)).toEqual({ added: ['alpha', 'beta'], removed: [], revision: 2 })

  // The clear CASes on the revision it read (1): it loses once, re-reads, and
  // subtracts exactly the names it injected.
  const cleared = await n.clearDelivered(SESSION, delivered, { revision: delivered.revision })
  expect(cleared.status).toBe('cleared')
  expect(await restart().pending(SESSION)).toEqual({ added: ['beta'], removed: [], revision: 3 })
})

test('2.4b a second consecutive clear conflict leaves the obligation intact (a repeat, never a loss)', { skip }, async t => {
  const { store, notifier } = await fixture(t)
  await notifier().queue(SESSION, { added: ['beta'], removed: [] })
  // A store whose CAS can never win: both the attempt and its one retry conflict.
  let attempts = 0
  const contested = { ...store, commit: async () => { attempts += 1; return { status: 'revision-conflict', revision: 99 } } }
  const stuck = createSelectionNotifier({ store: contested })
  const result = await stuck.clearDelivered(SESSION, await stuck.pending(SESSION))
  expect(result.status).toBe('revision-conflict')
  // Bounded: one attempt plus exactly one retry, then it gives up.
  expect(attempts).toBe(2)
  // Nothing was lost: the obligation is still on disk for the next boundary.
  expect((await store.read(unit)).payload).toEqual({ added: ['beta'], removed: [] })
  expect(await notifier().pending(SESSION)).toEqual({ added: ['beta'], removed: [], revision: 1 })
})

test('2.5 fail-closed: a locked unit throws on queue, a corrupt unit is never rewritten or turned into a notice', { skip }, async t => {
  const { root, store, emitted, notifier } = await fixture(t)
  await mkdir(join(root, 'sessions', SESSION), { recursive: true })
  // A live lock (the holder exists, so the lock is not reclaimable).
  await writeFile(join(root, 'sessions', SESSION, 'notice.lock'), JSON.stringify({
    schemaVersion: 1, ownerToken: 'feedfacefeedface', pid: process.pid, host: hostname(),
    startIdentity: { osStart: null, bootNonce: 'sync-capture' }, acquiredAt: Date.now(), leaseUntil: Date.now() + 60_000,
  }))
  // The queue write FAILS LOUDLY so the engine can degrade the response; it must
  // never be mistaken for a successful queue.
  await assert.rejects(notifier().queue(SESSION, { added: ['alpha'], removed: [] }), /locked/)
  expect(noticeAudits(emitted).at(-1).outcome).toBe('queue-failed')
  expect(noticeAudits(emitted).at(-1).status).toBe('locked')
  // A delivery attempt against the locked unit delivers nothing, deletes nothing.
  expect(notifier().has(SESSION)).toBe(false)
  expect(await notifier().pending(SESSION)).toBeNull()
  await rm(join(root, 'sessions', SESSION, 'notice.lock'))

  // A torn/corrupt record: never rewritten, never fabricated into a notice.
  await writeFile(noticePath(root), '{')
  const messages = []
  expect(await notifier().deliver(SESSION, messages)).toBe('unreadable')
  expect(messages).toHaveLength(0)
  expect(await readFile(noticePath(root), 'utf8')).toBe('{')
  await assert.rejects(notifier().queue(SESSION, { added: ['alpha'], removed: [] }), /corrupt/)
  expect(await readFile(noticePath(root), 'utf8')).toBe('{')
  expect(noticeAudits(emitted).at(-1).outcome).toBe('queue-failed')
  expect(noticeAudits(emitted).at(-1).status).toBe('corrupt')

  // An unsupported store has no durable queue — and no silent in-memory fallback.
  const unsupported = createSelectionNotifier({ store: openCapabilityStore({ root, platform: 'freebsd', liveness: createStubLiveness() }) })
  await assert.rejects(unsupported.queue(SESSION, { added: ['alpha'], removed: [] }), /unsupported/)
  expect(unsupported.has(SESSION)).toBe(false)
  expect(await unsupported.pending(SESSION)).toBeNull()
  void store
})

test('concurrent requests inject one durable notice only once', { skip }, async t => {
  const { notifier, restart } = await fixture(t)
  const n = notifier()
  await n.queue(SESSION, { added: ['alpha'] })
  const first = [], second = []
  assert.deepEqual(await Promise.all([n.deliver(SESSION, first), n.deliver(SESSION, second)]), ['delivered', 'absent'])
  assert.equal(first.length, 1)
  assert.equal(second.length, 0)
  assert.equal(await restart().pending(SESSION), null)
})

test('a late cold read cannot hide a notice published while the read was pending', { skip }, async t => {
  const { root, restart } = await fixture(t)
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  const fs = createNodeFs()
  let first = true
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness(), fs: {
    ...fs,
    async readText(path) {
      if (path !== noticePath(root) || !first) return fs.readText(path)
      first = false
      try { return await fs.readText(path) } finally { started.resolve(); await resume.promise }
    },
  } })
  const n = createSelectionNotifier({ store })
  const cold = n.pending(SESSION)
  await started.promise
  try { await n.queue(SESSION, { added: ['alpha'] }) } finally { resume.resolve() }
  await cold
  const messages = []
  assert.equal(await n.deliver(SESSION, messages), 'delivered')
  assert.match(messages[0].content[0].text, /Added: alpha/)
  assert.equal(await restart().pending(SESSION), null)
})

test('a stale delivery clears retained names but not removals and additions recreated under the same names', { skip }, async t => {
  const { notifier, restart } = await fixture(t)
  const n = notifier()
  await n.queue(SESSION, { added: ['alpha', 'stable'], removed: ['docs', 'old'] })
  const sent = await n.pending(SESSION)
  await restart().queue(SESSION, { removed: ['alpha'], added: ['docs'] })
  await restart().queue(SESSION, { added: ['alpha'], removed: ['docs'] })
  await restart().queue(SESSION, { added: ['beta'] })
  assert.equal((await n.clearDelivered(SESSION, sent, { revision: sent.revision })).status, 'cleared')
  const owed = await restart().pending(SESSION)
  assert.deepEqual(owed.added, ['alpha', 'beta'])
  assert.deepEqual(owed.removed, ['docs'])
  await restart().clearDelivered(SESSION, sent)
  assert.deepEqual((await restart().pending(SESSION)).added, ['alpha', 'beta'])
})

test('independent notice readers must win the unit lock and revision before injecting', { skip }, async t => {
  const { notifier, restart } = await fixture(t)
  const a = notifier(), b = restart()
  await a.queue(SESSION, { added: ['alpha'] })
  assert.ok(await b.pending(SESSION))
  const first = [], second = []
  const outcomes = await Promise.all([a.deliver(SESSION, first), b.deliver(SESSION, second)])
  assert.equal(first.length + second.length, 1)
  assert.deepEqual(outcomes.sort(), ['absent', 'delivered'])
  assert.equal(await restart().pending(SESSION), null)
})

test('failed acknowledgement retries the clear without injecting the same message again', { skip }, async t => {
  const { root, notifier, restart, emitted, audit } = await fixture(t)
  await notifier().queue(SESSION, { added: ['alpha'] })
  const fs = createNodeFs()
  let fail = true
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness(), fs: {
    ...fs,
    async rename(from, to) {
      if (fail && to === noticePath(root)) {
        fail = false
        throw new Error('private path')
      }
      return fs.rename(from, to)
    },
  } })
  const n = createSelectionNotifier({ store, audit })
  const first = [], next = []
  assert.equal(await n.deliver(SESSION, first), 'clear-failed')
  assert.equal(first.length, 1)
  assert.deepEqual((await restart().pending(SESSION)).added, ['alpha'])
  await restart().queue(SESSION, { added: ['beta'] })
  assert.equal(await n.deliver(SESSION, next), 'delivered')
  assert.equal(next.length, 1)
  assert.match(next[0].content[0].text, /Added: beta/)
  assert.doesNotMatch(next[0].content[0].text, /alpha/)
  assert.equal(await restart().pending(SESSION), null)
  assert.doesNotMatch(JSON.stringify(noticeAudits(emitted)), /private path|alpha|beta/)
})

test('abort settles both waiters before an uncooperative read releases, without consuming the notice', { skip }, async t => {
  const { store, notifier, restart } = await fixture(t)
  await notifier().queue(SESSION, { added: ['alpha'] })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const n = createSelectionNotifier({ store: { ...store, async read(unit) {
    const record = await store.read(unit)
    entered.resolve()
    await release.promise
    return record
  } } })
  const controller = new AbortController(), messages = []
  const head = n.deliver(SESSION, messages, controller.signal)
  await entered.promise
  const queued = n.deliver(SESSION, messages, controller.signal)
  controller.abort()
  try {
    assert.deepEqual(await Promise.race([Promise.all([head, queued]), delay(300, 'stalled')]), ['cancelled', 'cancelled'])
  } finally { release.resolve() }
  await turn()
  assert.equal(n.has(SESSION), false)
  assert.deepEqual(messages, [])
  assert.deepEqual((await restart().pending(SESSION)).added, ['alpha'])
})

test('cancelled reads still occupy finite capacity across notifier instances until actual completion', { skip }, async t => {
  const { store } = await fixture(t)
  const release = Promise.withResolvers()
  let reads = 0
  const slow = { ...store, async read(unit) {
    reads++
    await release.promise
    return { kind: 'absent', revision: 0 }
  } }
  for (let i = 0; i < 80; i++) {
    const controller = new AbortController()
    const attempt = createSelectionNotifier({ store: slow }).deliver('s' + i, [], controller.signal)
    await turn()
    controller.abort()
    await attempt
  }
  try {
    assert.ok(reads > 0 && reads <= 32, `started ${reads} uncooperative reads`)
    assert.equal(await createSelectionNotifier({ store }).deliver(OTHER, []), 'unreadable')
    await assert.rejects(createSelectionNotifier({ store }).pending(OTHER), /busy/)
  } finally { release.resolve() }
  await turn()
  assert.equal(await createSelectionNotifier({ store }).deliver(OTHER, []), 'absent')
})

test('one enqueue deadline covers a stalled merge and the next request; neither may run late', { skip }, async t => {
  const { store, notifier, restart } = await fixture(t)
  await notifier().queue(SESSION, { added: ['alpha'] })
  const release = Promise.withResolvers(), entered = Promise.withResolvers()
  let writes = 0
  const n = createSelectionNotifier({ timeoutMs: 100, store: {
    ...store,
    async read(unit) {
      const record = await store.read(unit)
      entered.resolve()
      await release.promise
      return record
    },
    async commit(...args) { writes++; return store.commit(...args) },
  } })
  const messages = []
  const save = n.queue(SESSION, { added: ['beta'] }).then(() => 'saved', e => e.message)
  await entered.promise
  const delivery = n.deliver(SESSION, messages)
  const check = n.pending(SESSION).then(() => 'settled', e => e.message)
  try {
    const outcomes = await Promise.race([Promise.all([save, delivery, check]), delay(600, 'waiting')])
    assert.notEqual(outcomes, 'waiting')
    assert.match(outcomes[0], /timeout/)
    assert.equal(outcomes[1], 'unreadable')
    assert.match(outcomes[2], /timeout/)
  } finally { release.resolve() }
  await turn()
  assert.deepEqual((await restart().pending(SESSION)).added, ['alpha'])
  assert.equal(writes, 0)
  assert.deepEqual(messages, [])
})

test('an unknown rename stays exclusive until it returns; a cached absence cannot hide its durable result', { skip }, async t => {
  const { root, restart } = await fixture(t)
  const fs = createNodeFs(), entered = Promise.withResolvers(), release = Promise.withResolvers()
  let renames = 0
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness(), fs: {
    ...fs,
    async rename(from, to) {
      if (to === noticePath(root) && ++renames === 1) {
        entered.resolve()
        await release.promise
      }
      return fs.rename(from, to)
    },
  } })
  const n = createSelectionNotifier({ store, timeoutMs: 350 })
  assert.equal(await n.pending(SESSION), null)
  const save = assert.rejects(n.queue(SESSION, { added: ['alpha'] }), /unknown/)
  await entered.promise
  const messages = []
  try {
    await save
    const second = createSelectionNotifier({ store, timeoutMs: 100 })
    await assert.rejects(second.queue(SESSION, { added: ['beta'] }), /unknown|timeout/)
    assert.equal(await second.deliver(SESSION, messages), 'unreadable')
    assert.deepEqual(messages, [])
    assert.equal(renames, 1)
  } finally { release.resolve() }
  assert.equal(await n.deliver(SESSION, messages), 'delivered')
  assert.match(messages[0].content[0].text, /Added: alpha\./)
  assert.equal(await restart().pending(SESSION), null)
  assert.equal(renames, 2)
})

test('a cancelled clear after injection settles by revision without a second injection', { skip }, async t => {
  const { store, notifier, restart } = await fixture(t)
  await notifier().queue(SESSION, { added: ['alpha'] })
  const controller = new AbortController()
  const n = createSelectionNotifier({ store })
  const messages = []
  messages.push = message => {
    Array.prototype.push.call(messages, message)
    controller.abort()
  }
  assert.equal(await n.deliver(SESSION, messages, controller.signal), 'cancelled')
  assert.equal(messages.length, 1)
  assert.deepEqual((await restart().pending(SESSION)).added, ['alpha'])
  const retry = []
  assert.equal(await n.deliver(SESSION, retry), 'absent')
  assert.deepEqual(retry, [])
  assert.equal(await restart().pending(SESSION), null)
})

test('a retained notifier with a warm empty view cannot miss a different mount’s publication', { skip }, async t => {
  const { notifier, restart } = await fixture(t)
  const retained = notifier(), messages = []
  assert.equal(await retained.deliver(SESSION, messages), 'absent')
  await restart().queue(SESSION, { added: ['beta'] })
  assert.equal(await retained.deliver(SESSION, messages), 'delivered')
  assert.match(messages[0].content[0].text, /Added: beta\./)
})

test('closing a notifier invalidates a stuck commit before injection and leaves the next mount the obligation', { skip }, async t => {
  const { root, notifier, restart } = await fixture(t)
  await notifier().queue(SESSION, { added: ['alpha'] })
  const raw = createNodeFs(), entered = Promise.withResolvers(), release = Promise.withResolvers()
  let reads = 0
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness(), fs: {
    ...raw,
    async readText(path, limit) {
      const text = await raw.readText(path, limit)
      if (path === noticePath(root) && ++reads === 2) {
        entered.resolve()
        await release.promise
      }
      return text
    },
  } })
  const n = createSelectionNotifier({ store }), messages = []
  const task = n.deliver(SESSION, messages)
  await entered.promise
  n.close()
  try {
    assert.equal(await Promise.race([task, delay(300, 'waiting')]), 'cancelled')
    await assert.rejects(n.queue(SESSION, { added: ['stale'] }), /cancelled/)
  } finally { release.resolve() }
  assert.deepEqual((await restart().pending(SESSION)).added, ['alpha'])
  assert.deepEqual(messages, [])
  assert.equal(n.has(SESSION), false)
})

test('a lost commit response requires authoritative reconciliation, not replay or cached absence', { skip }, async t => {
  const { store } = await fixture(t)
  let writes = 0
  const n = createSelectionNotifier({ store: { ...store, async commit(...args) {
    const result = await store.commit(...args)
    if (++writes === 1) throw new Error('lost response')
    return result
  } } })
  assert.equal(await n.pending(SESSION), null)
  await assert.rejects(n.queue(SESSION, { added: ['alpha'] }), /unknown/)
  assert.deepEqual((await n.pending(SESSION)).added, ['alpha'])
  assert.equal(writes, 1)
  assert.equal(await n.deliver(SESSION, []), 'delivered')
  assert.equal(writes, 2)
})

test('same-generation diagnostic readers share one physical read without sharing cancellation', { skip }, async t => {
  const { store, notifier } = await fixture(t)
  await notifier().queue(SESSION, { added: ['alpha'] })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let reads = 0
  const n = createSelectionNotifier({ store: { ...store, async read(unit) {
    reads++
    entered.resolve()
    await release.promise
    return store.read(unit)
  } } })
  const controller = new AbortController()
  const cancelled = assert.rejects(n.pending(SESSION, controller.signal), /cancelled/)
  const other = n.pending(SESSION)
  await entered.promise
  controller.abort()
  await cancelled
  release.resolve()
  assert.deepEqual((await other).added, ['alpha'])
  assert.equal(reads, 1)
})

test('a replaced lock during the CAS read prevents injection and is not released by the former owner', { skip }, async t => {
  const { root, notifier, restart } = await fixture(t)
  await notifier().queue(SESSION, { added: ['alpha'] })
  const raw = createNodeFs(), lock = join(root, 'sessions', SESSION, 'notice.lock')
  let reads = 0
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness(), fs: {
    ...raw,
    async readText(path, limit) {
      const text = await raw.readText(path, limit)
      if (path === noticePath(root) && ++reads === 2) {
        const owner = JSON.parse(await readFile(lock, 'utf8'))
        await writeFile(lock, JSON.stringify({ ...owner, ownerToken: 'feedface' }))
      }
      return text
    },
  } })
  const messages = []
  assert.equal(await createSelectionNotifier({ store }).deliver(SESSION, messages), 'unreadable')
  assert.equal(reads, 2)
  assert.deepEqual(messages, [])
  assert.equal(JSON.parse(await readFile(lock, 'utf8')).ownerToken, 'feedface')
  assert.deepEqual((await restart().pending(SESSION)).added, ['alpha'])
})
