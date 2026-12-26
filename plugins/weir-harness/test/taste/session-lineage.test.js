import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { TasteBroker } from '../../src/taste/broker.js'
import { createTasteRemoteService } from '../../src/taste/remote.js'

function fixture(t, sessionQuery, agents = new Map()) {
  const home = mkdtempSync(join(tmpdir(), 'taste-lineage-'))
  const broker = new TasteBroker({ profileContext: { home, name: 'test' }, sessionQuery, agents })
  t.after(async () => {
    await broker.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { broker, home, rpc: createTasteRemoteService({ broker: () => broker }) }
}

const lineage = id => ({ complete: true, root: { header: { id } } })

test('a cold session can turn off auto-answer and read back the traced root choice', async t => {
  const { rpc } = fixture(t, { async traceSession(id, signal) {
    signal.throwIfAborted()
    return lineage(id === 'child' ? 'root' : id)
  } })
  const choice = await rpc.setSessionAutoAnswer({ sessionId: 'child', enabled: false })
  assert.equal(choice.ok, true, JSON.stringify(choice))
  assert.equal(choice.value.rootSessionId, 'root')
  assert.equal((await rpc.sessionAutoAnswer({ sessionId: 'root' })).value.enabled, false)
})

test('a late child toggle cannot undo a newer choice from another child of the same root', async t => {
  const slow = Promise.withResolvers(), started = Promise.withResolvers()
  const { rpc } = fixture(t, { async traceSession(id) {
    if (id === 'first') { started.resolve(); await slow.promise }
    return lineage('root')
  } })
  const old = rpc.setSessionAutoAnswer({ sessionId: 'first', enabled: true })
  await started.promise
  const latest = await rpc.setSessionAutoAnswer({ sessionId: 'second', enabled: false })
  slow.resolve()
  assert.equal(latest.value.enabled, false)
  assert.equal((await old).ok, false)
  assert.equal((await rpc.sessionAutoAnswer({ rootSessionId: 'root' })).value.enabled, false)
})

test('17 history rows share one cold lookup without losing records or their order', async t => {
  let reads = 0
  const { rpc, broker, home } = fixture(t, { async readSession(id) {
    assert.equal(arguments.length, 1)
    reads++
    return { session: { id, cwd: home } }
  } })
  for (let i = 0; i < 17; i++) await broker.autoAnswerStore.createCase({
    rootSessionId: 'past', callId: `call-${i}`, questions: [{ id: 'q', question: 'First?' }],
    proposedAnswers: [{ id: 'q', selected: ['yes'] }], rationale: 'test', citedEntryIds: [], graceMs: 5000,
  })
  const rows = (await rpc.autoAnswerHistory({ limit: 100 })).value
  assert.equal(rows.length, 17)
  assert.equal(new Set(rows.map(row => row.callId)).size, 17)
  assert.equal(reads, 1)
})

test('uncooperative cold queries expire together, keep capacity charged and never publish late writes', { timeout: 8000 }, async t => {
  const gate = Promise.withResolvers()
  let reads = 0, traces = 0
  const { rpc, home } = fixture(t, {
    async readSession(id) { reads++; await gate.promise; return { session: { id, cwd: home } } },
    async traceSession() { traces++; await gate.promise; return lineage('root') },
  })
  assert.ok((await rpc.setSessionAutoAnswer({ rootSessionId: 'root', enabled: false })).ok)
  const start = performance.now()
  const timer = setTimeout(gate.resolve, 5600)
  t.after(() => { clearTimeout(timer); gate.resolve() })
  const sessionId = 'cold'
  const pending = Promise.all([rpc.overview({ sessionId }), rpc.listWorkspaces({ sessionId }),
    rpc.sessionAutoAnswer({ sessionId }), rpc.setSessionAutoAnswer({ sessionId, enabled: true }),
    rpc.createEntry({ sessionId, entry: { when: 'In tests', prefer: 'Small tests', over: 'Long tests', because: 'Clear' } }),
  ])
  assert.ok((await rpc.listEntries({})).ok)
  const results = await pending
  assert.ok(results.every(r => !r.ok), JSON.stringify(results))
  assert.ok(performance.now() - start < 5400)
  assert.deepEqual([reads, traces], [1, 1])
  const retry = await rpc.setSessionAutoAnswer({ sessionId, enabled: true })
  assert.equal(retry.ok, false)
  assert.equal(traces, 1)
  gate.resolve()
  assert.equal((await rpc.sessionAutoAnswer({ rootSessionId: 'root' })).value.enabled, false)
  assert.deepEqual((await rpc.listEntries({})).value, [])
  assert.ok((await rpc.setSessionAutoAnswer({ sessionId, enabled: true })).ok)
})

test('cold workspace answers cannot publish after the requested session goes live', async t => {
  const agents = new Map(), gate = Promise.withResolvers(), started = Promise.withResolvers()
  const { rpc, home } = fixture(t, { async readSession(id) {
    started.resolve()
    await gate.promise
    return { session: { id, cwd: home } }
  } }, agents)
  const sessionId = 'cold'
  const pending = [rpc.overview({ sessionId }), rpc.listWorkspaces({ sessionId }),
    rpc.createEntry({ sessionId, entry: { when: 'In tests', prefer: 'Small tests', over: 'Long tests', because: 'Clear' } })]
  await started.promise
  agents.set(sessionId, { session: { id: sessionId, header: { cwd: home } } })
  gate.resolve()
  assert.deepEqual((await Promise.all(pending)).map(r => r.ok), [false, false, false])
  assert.deepEqual((await rpc.listEntries({})).value, [])
  assert.ok((await rpc.overview({ sessionId })).ok)
})

test('changing the live child instance during a trace invalidates both the view and the toggle', async t => {
  const agents = new Map(), gate = Promise.withResolvers(), started = Promise.withResolvers()
  const { rpc, home } = fixture(t, { async traceSession() {
    started.resolve()
    await gate.promise
    return { complete: true, root: { header: { id: 'root', cwd: home } } }
  } }, agents)
  const sessionId = 'child'
  const replace = () => agents.set(sessionId, { session: { id: sessionId, header: { delegationDepth: 1 } } })
  replace()
  const pending = [rpc.overview({ sessionId }), rpc.sessionAutoAnswer({ sessionId }),
    rpc.setSessionAutoAnswer({ sessionId, enabled: true })]
  await started.promise
  replace()
  gate.resolve()
  assert.deepEqual((await Promise.all(pending)).map(r => r.ok), [false, false, false])
  assert.equal((await rpc.sessionAutoAnswer({ rootSessionId: 'root' })).value.source, 'fallback')
  const choice = await rpc.setSessionAutoAnswer({ sessionId, enabled: false })
  assert.equal(choice.value.rootSessionId, 'root')
  assert.equal((await rpc.overview({ sessionId })).value.workspace.title, basename(home))
})

test('a queued workspace save cannot publish into a replacement session after resolution', async t => {
  const agents = new Map()
  const { rpc, home } = fixture(t, {}, agents)
  const sessionId = 'root'
  const replace = () => agents.set(sessionId, { session: { id: sessionId, header: { cwd: home } } })
  replace()
  const pending = rpc.createEntry({ sessionId, entry: { when: 'In tests', prefer: 'Small tests', over: 'Long tests', because: 'Clear' } })
  await t.waitFor(async () => assert.equal((await rpc.readiness({})).value.storage.state, 'loading'), { interval: 1 })
  replace()
  assert.equal((await pending).ok, false)
  assert.deepEqual((await rpc.listEntries({})).value, [])
})

test('history rechecks all root instances at publication, including earlier rows', async t => {
  const agents = new Map(), seen = []
  const { broker, rpc, home } = fixture(t, { async readSession(id) {
    seen.push(id)
    if (seen.length === 2) agents.set(seen[0], { session: { id: seen[0], header: { cwd: home } } })
    return { session: { id, cwd: home } }
  } }, agents)
  for (const rootSessionId of ['a', 'b']) await broker.autoAnswerStore.createCase({
    rootSessionId, callId: 'call', questions: [{ id: 'q', question: 'First?' }],
    proposedAnswers: [{ id: 'q', selected: ['yes'] }], rationale: 'test', citedEntryIds: [], graceMs: 5000,
  })
  assert.equal((await rpc.autoAnswerHistory({})).ok, false)
  assert.equal((await rpc.autoAnswerHistory({})).value.length, 2)
})

test('historical feedback uses a single lookup and returns the committed receipt', async t => {
  let reads = 0
  const { broker, rpc, home } = fixture(t, { async readSession(id) {
    if (++reads > 1) throw new Error('service offline')
    return { session: { id, cwd: home } }
  } })
  const row = await broker.autoAnswerStore.createCase({ rootSessionId: 'past', callId: 'call',
    questions: [{ id: 'q', question: 'First?' }], proposedAnswers: [{ id: 'q', selected: ['yes'] }],
    rationale: 'test', citedEntryIds: [], graceMs: 5000 })
  await broker.autoAnswerStore.transitionCase(row.caseId, ['grace_countdown'], { state: 'applied', finalAnswers: row.proposedAnswers })
  const receipt = await rpc.acknowledgeCase({ caseId: row.caseId })
  assert.equal(receipt.value?.feedbackState, 'acknowledged')
  assert.equal(reads, 1)
})

test('a disposed session cannot initialize its default on a later retry', async t => {
  const agents = new Map()
  const { broker, rpc } = fixture(t, {}, agents)
  const session = { id: 'root', header: { id: 'root' } }
  agents.set(session.id, { session })
  const pending = broker.initSessionAutoAnswerDefault(session)
  agents.clear()
  await assert.rejects(pending)
  await broker.reconcileWorkspaces()
  assert.equal((await rpc.sessionAutoAnswer({ rootSessionId: 'root' })).value.source, 'fallback')
})

test('closing an overloaded mount detaches callers but does not recycle unconfirmed Host slots', async t => {
  const gate = Promise.withResolvers(), calls = []
  const query = { async traceSession(id, signal) {
    calls.push(signal)
    await gate.promise
    return lineage(id)
  } }
  try {
    for (const expected of [4, 8, 8]) {
      const { rpc, broker } = fixture(t, query)
      const pending = Array.from({ length: 60 }, (_, i) => rpc.sessionAutoAnswer({ sessionId: String(i) }))
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(calls.length, expected)
      await broker.close()
      assert.ok(calls.every(signal => signal.aborted))
      assert.ok((await Promise.all(pending)).every(result => !result.ok))
      assert.equal((await rpc.sessionAutoAnswer({ sessionId: 'closed' })).ok, false)
    }
  } finally { gate.resolve() }
})

test('a superseded child cannot reuse the previous generation’s delayed trace', async t => {
  const agents = new Map(), gate = Promise.withResolvers(), started = Promise.withResolvers()
  const { rpc } = fixture(t, { async traceSession() {
    started.resolve()
    await gate.promise
    return lineage('old')
  } }, agents)
  const sessionId = 'child'
  const replace = () => agents.set(sessionId, { session: { id: sessionId, header: { delegationDepth: 1 } } })
  replace()
  const first = rpc.sessionAutoAnswer({ sessionId })
  await started.promise
  replace()
  const next = rpc.setSessionAutoAnswer({ sessionId, enabled: true })
  gate.resolve()
  assert.equal((await first).ok, false)
  assert.equal((await next).ok, false)
  assert.equal((await rpc.sessionAutoAnswer({ rootSessionId: 'old' })).value.source, 'fallback')
})

test('a trace marking a delegated session as its own root never authorizes a child row', async t => {
  const { rpc, broker } = fixture(t, { async traceSession(id) {
    return { complete: true, root: { header: { id, origin: 'subagent', delegationDepth: 1 } } }
  } })
  assert.equal((await rpc.setSessionAutoAnswer({ sessionId: 'child', enabled: true })).ok, false)
  assert.equal(await broker.entries.getSessionAutoAnswer('child'), null)
})
