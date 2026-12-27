import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from './helpers.js'
import { listDirectChildren, mountSupervision } from '../src/delegate/supervision-mount.js'
import { createStatusTool } from '../src/delegate/status-tool.js'
import { resumeEvidence } from './helpers/child-admission.js'
const evidence = (parent, id) => resumeEvidence(parent, id, { writerBindingOf: async () => 'unbound' })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }

// Duck ctx: only the four faces the mount consumes (on / subagents / get /
// logger), plus the audit sink as a plain recorder.
function makeMount({ timeline, receipt, settings, supervisionNow, subagents = {}, onChildSettled, onColdTerminal, sessionQuery, live = [] } = {}) {
  const handlers = new Map()
  const warnings = []
  const audits = []
  const sent = []
  const interrupts = []
  const ctx = {
    on: (event, fn) => handlers.set(event, fn),
    subagents: {
      sendMessage: async (agent, childId, content, opts) => {
        sent.push({ agent, childId, content, opts })
      },
      interrupt: (childId, opts) => {
        interrupts.push({ childId, opts })
      },
      listDescendants: async () => [],
      ...subagents,
    },
    get: (name) => name === 'agents' ? { list: () => live, get: id => live.find(agent => agent.id === id) } : name === 'sessionQuery' ? sessionQuery : undefined,
    logger: { warn: (message) => warnings.push(message) },
  }
  const audit = (session, type, payload) => { audits.push({ session, type, payload }); return receipt?.(type) ?? { ok: true } }
  const mount = mountSupervision({ ctx, timeline, audit, settings, supervisionNow: supervisionNow ?? (() => ({})), onChildSettled, onColdTerminal })
  const feed = (session, event) => handlers.get('session/event')(session, event)
  return { mount, handlers, warnings, audits, sent, interrupts, feed }
}

function fakeParent({ id = 'p1', status = 'idle', steer } = {}) {
  const parent = {
    id,
    session: { id, header: {} },
    status,
    steered: [],
    followedUp: [],
    steer: steer ?? ((message) => parent.steered.push(message)),
    followup: (message) => parent.followedUp.push(message),
  }
  return parent
}

function liveSettings(initial = {}) {
  const listeners = new Set()
  const sections = { ...initial }
  return {
    service: {
      get: (key) => sections[key],
      onChange: (callback) => {
        listeners.add(callback)
        return () => listeners.delete(callback)
      },
    },
    commit(section, value) {
      sections[section] = value
      for (const callback of listeners) callback()
    },
    listenerCount: () => listeners.size,
  }
}

describe('mountSupervision coordinator registry', () => {
  it('caches one coordinator per parent instance', async () => {
    const { mount } = makeMount()
    const parent = fakeParent()
    const first = await mount.coordinatorFor(parent)
    expect(await mount.coordinatorFor(parent)).toBe(first)
    expect(await mount.coordinatorFor(fakeParent({ id: 'p1', status: 'streaming' }))).not.toBe(first)
    expect(await mount.coordinatorFor(fakeParent({ id: 'p2' }))).not.toBe(first)
  })

  it('maps effectors onto ctx.subagents and the audit sink', async () => {
    const parent = fakeParent()
    const { mount, sent, interrupts, audits } = makeMount({ timeline: await evidence(parent, 'c2'), live: [parent] })
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate({
      children: [
        { id: 'c1', name: 'c1', group: 'g', status: 'running' },
        { id: 'c2', name: 'c2', group: 'g', status: 'blocked' },
      ],
      groups: [],
      untracked: [],
      confidence: 'full',
    })

    coordinator.terminate('c1', 'stale')
    expect(interrupts).toEqual([{ childId: 'c1', opts: { kind: 'ancestor', agent: parent } }])
    expect(audits.some((a) => a.type === 'supervision/terminate' && a.session === parent.session)).toBeTruthy()

    await coordinator.resume('c2', 'cleared')
    expect(sent).toHaveLength(1)
    expect(sent[0].agent).toBe(parent)
    expect(sent[0].childId).toBe('c2')
    expect(sent[0].content[0].type).toBe('text')
    expect(sent[0].content[0].text).toContain('resume_context')
    expect(audits.some((a) => a.type === 'supervision/resume')).toBeTruthy()
  })

  it('routes onAudit notes to AUDIT_TYPES.supervision when delivery fails', async () => {
    const parent = fakeParent()
    const { mount, audits } = makeMount({ timeline: await evidence(parent, 'c1'), live: [parent],
      subagents: {
        sendMessage: async () => {
          throw new Error('inbox closed')
        },
      },
    })
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate({ children: [{ id: 'c1', name: 'c1', group: 'g', status: 'blocked' }], groups: [], untracked: [], confidence: 'full' })
    await expect(async () => coordinator.resume('c1', 'go')).rejects.toThrow(/could not deliver resume context/)
    const note = audits.find((a) => a.type === 'supervision' && a.session === parent.session)
    expect(note.payload.note).toContain('resume delivery failed')
  })
})

describe('mountSupervision eager lifecycle', () => {
  function durableParent(test) {
    const parent = fakeParent()
    const cwd = mkdtempSync(join(tmpdir(), 'weir-supervision-'))
    test.after(() => rmSync(cwd, { recursive: true, force: true }))
    parent.session.header.cwd = cwd
    mkdirSync(join(cwd, '.weir'))
    const facts = [{ kind: 'spawn', childId: 'c1', group: 'g' }, { kind: 'seal', group: 'g', memberIds: ['c1'] }]
    writeFileSync(join(cwd, '.weir', 'audit.jsonl'), facts.map((data) => JSON.stringify({ session: parent.id, type: `weir/supervision/${data.kind}`, data })).join('\n') + '\n')
    return parent
  }

  it('treats an INVALID audit location as unavailable and retries after repair', async t => {
    const parent = durableParent(t)
    const cwd = parent.session.header.cwd
    parent.session.header.cwd = 'relative'
    const { mount } = makeMount()
    t.after(() => mount.dispose())
    const uncertain = await mount.coordinatorFor(parent)
    assert.equal(uncertain.snapshot().meta.unavailable, true)
    assert.throws(() => uncertain.assertGroupAvailable('g'), /unavailable/)
    parent.session.header.cwd = cwd
    assert.equal((await mount.coordinatorFor(parent)).memberOf('c1').status, 'running')
  })
  it('ignores a previous committed turn when the catalog already has a running activation', async t => {
    const parent = durableParent(t)
    const { mount, audits } = makeMount({ live: [parent],
      subagents: { listDescendants: async () => [{ kind: 'child', id: 'c1', parentId: parent.id, activity: 'running' }] },
      sessionQuery: { readSession: async () => ({ session: { id: 'c1', parentSession: parent.id, origin: 'subagent' }, inheritedEventCount: 0, events: [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'STATUS: completed' }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ] }) },
    })
    t.after(() => mount.dispose())
    const c = await mount.coordinatorFor(parent)
    assert.equal(c.memberOf('c1').status, 'running')
    assert.deepEqual(audits, [])
  })
  async function show(mount, parent, catalog = async () => []) {
    const status = createStatusTool({ coordinatorFor: mount.coordinatorFor, listDirectChildren: catalog })
    const value = await status.execute({}, { agent: parent })
    return status.output.render({}, value)[0].text
  }

  function recordCompletion(parent, suffix = '') {
    const data = { kind: 'settle', childId: 'c1', status: 'completed', report: 'ok' }
    appendFileSync(join(parent.session.header.cwd, '.weir', 'audit.jsonl'),
      JSON.stringify({ session: parent.id, type: 'weir/supervision/settle', data }) + '\n' + suffix)
  }
  const inactive = { kind: 'child', id: 'c1', mode: 'continuable', activity: 'inactive', parentId: 'p1' }
  const committed = () => ({ session: { id: 'c1', parentSession: 'p1', origin: 'subagent' }, inheritedEventCount: 0, events: [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'STATUS: completed\nREPORT: ok' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ] })

  it('shows a read-only child report across audit gaps without settling or inventing membership', async t => {
    for (const gap of ['torn', 'missing', 'truncated', 'unreadable']) {
      const parent = durableParent(t)
      const file = join(parent.session.header.cwd, '.weir', 'audit.jsonl')
      if (gap === 'torn') appendFileSync(file, '{broken')
      if (gap === 'truncated') appendFileSync(file, JSON.stringify({ padding: 'x'.repeat(300000) }) + '\n')
      if (gap === 'missing' || gap === 'unreadable') {
        parent.session.header.cwd = mkdtempSync(join(parent.session.header.cwd, 'empty-'))
        if (gap === 'unreadable') mkdirSync(join(parent.session.header.cwd, '.weir', 'audit.jsonl'), { recursive: true })
      }
      const catalog = () => [inactive]
      const releases = []
      const { mount, audits } = makeMount({ live: [parent], subagents: { listDescendants: catalog },
        sessionQuery: { readSession: committed }, onColdTerminal: child => releases.push(child.id) })
      t.after(() => mount.dispose())
      const text = await show(mount, parent, catalog)
      assert.match(text, /Read-only.*uncertain/i, gap)
      assert.match(text, /c1.*STATUS: completed.*REPORT: ok/, gap)
      const c = await mount.coordinatorFor(parent)
      assert.equal(c.memberOf('c1')?.status, gap === 'torn' ? 'running' : undefined)
      assert.deepEqual([...audits, ...releases, ...parent.followedUp], [])
    }
  })
  it('withdraws an observation on ambiguous ownership or newer child input', async t => {
    const parent = durableParent(t)
    appendFileSync(join(parent.session.header.cwd, '.weir', 'audit.jsonl'), '{')
    let rows = [inactive]
    const subagents = { listDescendants: () => rows }
    const { mount, feed } = makeMount({ live: [parent], subagents, sessionQuery: { readSession: committed } })
    t.after(() => mount.dispose())
    const status = () => show(mount, parent, id => listDirectChildren(subagents, id))
    assert.match(await status(), /REPORT: ok/)
    rows = [inactive, { ...inactive, kind: 'diagnostic' }]
    assert.doesNotMatch(await status(), /REPORT: ok/)
    rows = [inactive]
    feed({ id: 'c1', header: { parentSession: parent.id } }, { type: 'user/message' })
    assert.doesNotMatch(await status(), /REPORT: ok/)
  })
  it('rejects a stale report even if input arrives during the child read', async t => {
    const parent = durableParent(t)
    writeFileSync(join(parent.session.header.cwd, '.weir', 'audit.jsonl'), '{')
    const catalog = () => [inactive]
    const { mount, feed } = makeMount({ subagents: { listDescendants: catalog }, sessionQuery: { readSession() {
      feed({ id: 'c1', header: { parentSession: parent.id } }, { type: 'agent/inbox/inserted' })
      return committed()
    } } })
    t.after(() => mount.dispose())
    assert.doesNotMatch(await show(mount, parent, catalog), /REPORT: ok/)
  })
  it('only shows matching direct subagent logs with no later input or unfinished turn', async t => {
    const parent = durableParent(t)
    writeFileSync(join(parent.session.header.cwd, '.weir', 'audit.jsonl'), '{')
    const catalog = () => ['valid', 'foreign', 'wrong', 'fork', 'input', 'next', 'queued'].map(id => ({ ...inactive, id }))
    const { mount } = makeMount({ subagents: { listDescendants: catalog }, sessionQuery: { readSession(id) {
      const log = committed()
      log.session.id = id === 'wrong' ? 'other' : id
      if (id === 'foreign') log.session.parentSession = 'other'
      if (id === 'fork') log.session.origin = 'fork'
      if (id === 'input') log.events.push({ type: 'user/message' })
      if (id === 'next') log.events.push({ type: 'turn/start', data: { turn: 2 } })
      if (id === 'queued') log.events.push({ type: 'agent/inbox/spliced', data: { inserted: [{}] } })
      return log
    } } })
    t.after(() => mount.dispose())
    const text = await show(mount, parent, catalog)
    assert.match(text, /valid.*REPORT: ok/)
    assert.equal(text.match(/REPORT: ok/g)?.length, 1)
  })
  it('keeps a supervised dispatch visible but skips both ordinary spawn lanes on a torn tail', async t => {
    const parent = durableParent(t)
    const lanes = ['supervised', 'one-shot', 'continuable']
    const catalog = () => lanes.map((_, i) => ({ ...inactive, id: `c${i + 1}` }))
    const file = join(parent.session.header.cwd, '.weir', 'audit.jsonl')
    lanes.forEach((lane, i) => appendFileSync(file, JSON.stringify({ session: parent.id,
      type: 'weir/delegate/spawn', data: { lane, childId: `c${i + 1}` } }) + '\n'))
    appendFileSync(file, '{')
    const reads = []
    const { mount } = makeMount({ subagents: { listDescendants: catalog }, sessionQuery: {
      readSession(id) { reads.push(id); return committed() },
    } })
    t.after(() => mount.dispose())
    assert.match(await show(mount, parent, catalog), /c1.*REPORT: ok/)
    assert.deepEqual(reads, ['c1'])
  })
  it('reports known activity when untracked membership is uncertain', async t => {
    const parent = durableParent(t)
    writeFileSync(join(parent.session.header.cwd, '.weir', 'audit.jsonl'), '{broken')
    const catalog = () => [{ ...inactive, activity: 'running' }]
    const { mount } = makeMount({ live: [parent], subagents: { listDescendants: catalog } })
    t.after(() => mount.dispose())
    const text = await show(mount, parent, catalog)
    assert.match(text, /c1.*running/)
    assert.match(text, /uncertain/)
    assert.doesNotMatch(text, /not spawned by this session/)
  })
  it('shows conflicting activity rather than only a historical completion', async t => {
    const parent = durableParent(t)
    recordCompletion(parent)
    const catalog = () => [{ ...inactive, activity: 'running' }]
    const { mount } = makeMount({ live: [parent], subagents: { listDescendants: catalog } })
    t.after(() => mount.dispose())
    const text = await show(mount, parent, catalog)
    assert.match(text, /running/)
    assert.match(text, /report: ok/)
    assert.match(text, /uncertain/)
  })
  it('never promotes a live one-shot spawn while recovery waits on the catalog', async t => {
    const parent = durableParent(t)
    const catalog = Promise.withResolvers()
    const { mount, audits } = makeMount({ live: [parent], subagents: { listDescendants: () => catalog.promise },
      sessionQuery: { readSession: () => ({ ...committed(), session: { ...committed().session, id: 'plain' } }) } })
    t.after(() => mount.dispose())
    const pending = mount.coordinatorFor(parent)
    mount.noteSpawnFact({ session: parent.session, childId: 'plain', lane: 'one-shot' })
    catalog.resolve([{ ...inactive, id: 'plain' }])
    const c = await pending
    assert.equal(c.memberOf('plain'), undefined)
    assert.deepEqual(audits, [])
  })
  it('rechecks the catalog after a cold group receipt, even for a stored settle', async t => {
    const parent = durableParent(t)
    recordCompletion(parent)
    const gate = Promise.withResolvers()
    const row = { ...inactive }
    const { mount, audits } = makeMount({ live: [parent], subagents: { listDescendants: () => [{ ...row }] },
      sessionQuery: { readSession: committed }, receipt: () => gate.promise })
    t.after(() => mount.dispose())
    await mount.coordinatorFor(parent)
    assert.deepEqual(audits.map(row => row.type), ['supervision/group-settled'])
    row.activity = 'running'
    gate.resolve({ ok: true })
    await sleep(20)
    assert.deepEqual(parent.followedUp, [])
    assert.match(await show(mount, parent), /uncertain/)
  })
  it('does not infer an unsent signal when the last live member settles after a recovery gap', async t => {
    const parent = durableParent(t)
    appendFileSync(join(parent.session.header.cwd, '.weir', 'audit.jsonl'), '{broken')
    const { mount, audits } = makeMount({ live: [parent] })
    t.after(() => mount.dispose())
    const c = await mount.coordinatorFor(parent)
    c.terminate('c1')
    c.noteSettlementNotice('c1')
    await sleep(15)
    assert.deepEqual(parent.followedUp, [])
    assert.deepEqual(audits.map(row => row.type), ['supervision/terminate'])
  })
  for (const condition of ['running', 'unknown', 'absent', 'disputed', 'later-input', 'new-run', 'catalog-changed']) {
    it(`does not wake or hand off a stored terminal after ${condition}`, async t => {
      const parent = durableParent(t)
      recordCompletion(parent)
      let rows = [{ ...inactive }]
      if (condition === 'running') rows[0].activity = 'running'
      if (condition === 'unknown') delete rows[0].activity
      if (condition === 'absent') rows = []
      if (condition === 'disputed') rows.push({ kind: 'diagnostic', id: 'c1' })
      const calls = []
      const { mount, audits, handlers } = makeMount({ live: [parent],
        subagents: { listDescendants: () => structuredClone(rows) },
        sessionQuery: { readSession() {
          if (condition === 'new-run') handlers.get('subagent/start')({ id: 'c1', runId: 'new' })
          if (condition === 'catalog-changed') rows[0].activity = 'running'
          const log = committed()
          if (condition === 'later-input') log.events.push({ type: 'agent/inbox/inserted' })
          return log
        } },
        onColdTerminal: child => calls.push(child.id),
      })
      t.after(() => mount.dispose())
      const text = await show(mount, parent, () => rows)
      await sleep(15)
      assert.deepEqual([calls, audits, parent.followedUp], [[], [], []])
      assert.match(text, /uncertain/)
      assert.match(text, /c1/)
    })
  }
  for (const fault of ['catalog-error', 'catalog-timeout', 'child-error', 'stored-child-error', 'stored-child-timeout']) {
    it(`retries ${fault} before cold settlement and handoff, never replaying a late answer`, async t => {
      const parent = durableParent(t)
      const stored = fault.startsWith('stored') || fault.startsWith('catalog')
      if (stored) recordCompletion(parent)
      const late = Promise.withResolvers(), calls = []
      let fail = true
      function read(source, value) {
        if (!fail || !fault.includes(source)) return value
        if (fault.endsWith('timeout')) return late.promise
        throw new Error('read failed')
      }
      const { mount, audits } = makeMount({ live: [parent],
        subagents: { listDescendants: () => read('catalog', [inactive]) },
        sessionQuery: { readSession: () => read('child', committed()) },
        onColdTerminal(child, _parent, cold) { if (cold()) calls.push(child.id) },
      })
      t.after(() => mount.dispose())
      const first = await mount.coordinatorFor(parent)
      assert.equal(first.memberOf('c1').status, stored ? 'completed' : 'running')
      late.resolve(fault.includes('catalog') ? [inactive] : committed())
      await sleep(15)
      assert.deepEqual([calls, audits, parent.followedUp], [[], [], []])
      assert.equal(first.snapshot().meta.unavailable, true)
      fail = false
      const [a, b] = await Promise.all([mount.coordinatorFor(parent), mount.coordinatorFor(parent)])
      assert.equal(a, b)
      assert.equal(a.memberOf('c1').status, 'completed')
      await t.waitFor(() => assert.equal(parent.followedUp.length, 1))
      assert.deepEqual(calls, ['c1'])
      assert.deepEqual(audits.map(row => row.type), [...stored ? [] : ['supervision/settle'], 'supervision/group-settled'])
    })
  }
  it('never hands off an old settle across a trailing gap even with a matching child log', async t => {
    const parent = durableParent(t)
    recordCompletion(parent, '{"type":"weir/supervision/resu')
    const calls = []
    const { mount, audits } = makeMount({ live: [parent], subagents: { listDescendants: () => [inactive] },
      sessionQuery: { readSession: committed }, onColdTerminal: child => calls.push(child.id) })
    t.after(() => mount.dispose())
    const text = await show(mount, parent)
    assert.match(text, /completed/)
    assert.match(text, /uncertain/)
    assert.deepEqual([calls, audits, parent.followedUp], [[], [], []])
  })
  it('distinguishes a verified empty registry from missing, damaged or truncated evidence without blocking new groups', async t => {
    for (const content of ['', null, '{broken', 'x'.repeat(300000) + '\n']) {
      const parent = durableParent(t)
      const file = join(parent.session.header.cwd, '.weir', 'audit.jsonl')
      if (content === null) parent.session.header.cwd = mkdtempSync(join(parent.session.header.cwd, 'empty-'))
      else writeFileSync(file, content)
      const { mount } = makeMount({ live: [parent] })
      t.after(() => mount.dispose())
      const text = await show(mount, parent)
      if (content === '') assert.match(text, /No supervised children/)
      else {
        assert.doesNotMatch(text, /No supervised (children|groups)/)
        assert.match(text, /uncertain/)
      }
      const c = await mount.coordinatorFor(parent)
      c.assertGroupAvailable('new')
      c.registerMember({ id: 'fresh', group: 'new' })
      c.sealGroup('new')
      c.terminate('fresh')
      c.noteSettlementNotice('fresh')
      await t.waitFor(() => assert.equal(parent.followedUp.length, 1))
    }
  })
  it('shows pending confirmation until every critical receipt settles', async t => {
    const parent = durableParent(t)
    const terminal = Promise.withResolvers()
    const { mount } = makeMount({ live: [parent], receipt: type => type === 'supervision/terminate' ? terminal.promise : { ok: true } })
    t.after(() => mount.dispose())
    const c = await mount.coordinatorFor(parent)
    c.terminate('c1')
    c.noteSettlementNotice('c1')
    const pending = await show(mount, parent)
    assert.match(pending, /pending/i)
    assert.match(pending, /terminated/)
    assert.deepEqual(parent.followedUp, [])
    terminal.resolve({ ok: true })
    await t.waitFor(() => assert.equal(parent.followedUp.length, 1))
    assert.doesNotMatch(await show(mount, parent), /pending|uncertain/i)
  })
  it('exposes unconfirmed terminal persistence without retrying an unknown write', async t => {
    const parent = durableParent(t)
    const { mount, audits, handlers } = makeMount({ live: [parent],
      receipt: type => type === 'supervision/terminate' ? { ok: false, code: 'TIMEOUT' } : { ok: true },
    })
    t.after(() => mount.dispose())
    const c = await mount.coordinatorFor(parent)
    c.terminate('c1')
    handlers.get('subagent/end')({ id: 'c1', runId: 'one' })
    c.noteSettlementNotice('c1')
    await sleep(20)
    const { createStatusTool } = await import('../src/delegate/status-tool.js')
    const status = createStatusTool({ coordinatorFor: mount.coordinatorFor, listDirectChildren: async () => [] })
    const result = await status.execute({}, { agent: parent })
    assert.match(status.output.render({}, result)[0].text, /persistence is uncertain/)
    assert.equal(result.children[0].status, 'terminated')
    assert.equal(audits.filter(row => row.type === 'supervision/terminate').length, 1)
    assert.deepEqual(parent.followedUp, [])
  })
  it('retries a timed-out child read without replaying its late answer or duplicating the group wake', async t => {
    const parent = durableParent(t)
    const timeout = Promise.withResolvers()
    let reads = 0
    const log = { session: { id: 'c1', parentSession: parent.id, origin: 'subagent' }, inheritedEventCount: 0, events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'STATUS: completed' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ] }
    const { mount, audits } = makeMount({ live: [parent],
      subagents: { listDescendants: async () => [{ kind: 'child', id: 'c1', parentId: parent.id, activity: 'inactive' }] },
      sessionQuery: { readSession: () => ++reads === 1 ? timeout.promise : log },
    })
    t.after(() => mount.dispose())
    const first = await mount.coordinatorFor(parent)
    assert.equal(first.memberOf('c1').status, 'running')
    assert.equal(first.snapshot().meta.unavailable, true)
    timeout.resolve(log)
    await flush()
    assert.deepEqual(audits, [])
    const next = await Promise.all([mount.coordinatorFor(parent), mount.coordinatorFor(parent)])
    assert.equal(next[0], next[1])
    assert.equal(next[0].memberOf('c1').status, 'completed')
    await sleep(20)
    assert.equal(reads, 2)
    assert.equal(parent.followedUp.length, 1)
    assert.deepEqual(audits.map(row => row.type), ['supervision/settle', 'supervision/group-settled'])
  })
  it('does not persist or wake an apparently settled batch across a malformed tail gap', async t => {
    const parent = durableParent(t)
    const data = { kind: 'settle', childId: 'c1', status: 'completed', report: 'done' }
    const file = join(parent.session.header.cwd, '.weir', 'audit.jsonl')
    appendFileSync(file, '\n' + JSON.stringify({ session: parent.id, type: 'weir/supervision/settle', data }) + '\n{"type":"weir/supervision/group-settled"')
    const { mount, audits } = makeMount({ live: [parent] })
    t.after(() => mount.dispose())
    const c = await mount.coordinatorFor(parent)
    assert.equal(c.memberOf('c1').status, 'completed')
    assert.equal(c.snapshot().meta.confidence, 'partial')
    await sleep(20)
    assert.deepEqual(audits, [])
    assert.deepEqual(parent.followedUp, [])
  })
  it('defers cold release until the recovered terminal receipt, never trusting lost or stale proof', async t => {
    for (const abort of [true, false]) for (const outcome of ['lost', 'active', 'catalog-change', 'confirmed']) {
      const parent = durableParent(t)
      const started = Promise.withResolvers(), receipt = Promise.withResolvers()
      const releases = []
      const live = [parent]
      const entry = { kind: 'child', parentId: parent.id, id: 'c1', mode: 'continuable', activity: 'inactive' }
      const { mount, audits } = makeMount({ live, subagents: { listDescendants: async () => [{ ...entry }] },
        sessionQuery: { readSession: async () => ({ session: { id: 'c1', parentSession: parent.id, origin: 'subagent' }, inheritedEventCount: 0, events: [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'STATUS: completed' }] } } },
          { type: 'turn/end', data: { turn: 1, reason: abort ? { kind: 'aborted', reason: { kind: 'parent' } } : { kind: 'completed' } } },
        ] }) },
        receipt(type) {
          if (type === `supervision/${abort ? 'terminate' : 'settle'}`) { started.resolve(); return receipt.promise }
          return { ok: true }
        },
        async onColdTerminal(child, _parent, stillCold, onProven) {
          if (onProven && await onProven() !== true) return
          if (stillCold()) releases.push(child.id)
        },
      })
      t.after(() => mount.dispose())
      const pending = mount.coordinatorFor(parent)
      await started.promise
      await flush()
      assert.deepEqual(releases, [])
      if (outcome === 'active') live.push({ id: 'c1' })
      if (outcome === 'catalog-change') entry.activity = 'running'
      receipt.resolve({ ok: outcome !== 'lost' })
      const c = await pending
      await sleep(15)
      const accepted = outcome === 'confirmed'
      assert.deepEqual(releases, accepted ? ['c1'] : [], `${abort}/${outcome}`)
      assert.equal(parent.followedUp.length, Number(accepted))
      if (abort) assert.equal(c.memberOf('c1').status, accepted ? 'terminated' : 'running')
      assert.equal(audits.filter(row => ['supervision/settle', 'supervision/terminate'].includes(row.type)).length, 1)
      mount.dispose()
    }
  })
  it('only reconciles committed cold terminal members, even when audit already has their settle', async (t) => {
    for (const test of ['committed', 'report-only', 'running', 'unavailable', 'blocked', 'disputed']) {
      const parent = durableParent(t)
      const report = 'finished fixture'
      const status = test === 'blocked' ? 'blocked' : 'completed'
      const data = { kind: 'settle', childId: 'c1', status, report }
      appendFileSync(join(parent.session.header.cwd, '.weir', 'audit.jsonl'), '\n' + JSON.stringify({ session: parent.id, type: 'weir/supervision/settle', data }) + '\n')
      const entry = { kind: 'child', id: 'c1', parentId: parent.id, mode: 'continuable', activity: test === 'running' ? 'running' : 'inactive' }
      const received = []
      const { mount, audits } = makeMount({
        live: [parent],
        subagents: { listDescendants: async () => test === 'disputed' ? [entry, { kind: 'diagnostic', id: 'c1' }] : [entry] },
        sessionQuery: { readSession: async () => {
          if (test === 'unavailable') throw new Error('fixture unavailable')
          return { session: { id: 'c1', parentSession: parent.id, origin: 'subagent' }, inheritedEventCount: 0, events: [
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: `STATUS: ${status}\nREPORT: ${report}` }] } } },
            ...(test === 'report-only' ? [] : [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]),
          ] }
        } },
        onColdTerminal: (child, _parent, stillCold) => received.push([child.id, stillCold()]),
      })
      await mount.coordinatorFor(parent)
      assert.deepEqual(received, test === 'committed' ? [['c1', true]] : [], test)
      assert.equal(audits.filter(row => row.type === 'supervision/settle').length, 0, test)
      mount.dispose()
    }
  })

  it('recovers an unrecorded parent abort only after exact cold handoff proof', async (t) => {
    for (const sample of ['proven', 'live-host', 'blocked', 'user', 'unknown-cause', 'newer-start', 'mismatched-turn', 'other-owner', 'live-child', 'pending-input']) {
      const parent = durableParent(t)
      const live = [parent]
      if (sample === 'live-child') live.push({ id: 'c1' })
      if (sample === 'blocked') {
        const data = { kind: 'settle', childId: 'c1', report: 'waiting', status: 'blocked' }
        appendFileSync(join(parent.session.header.cwd, '.weir', 'audit.jsonl'), '\n' + JSON.stringify({ session: parent.id, type: 'weir/supervision/settle', data }) + '\n')
      }
      const calls = []
      const { mount, audits } = makeMount({
        live,
        subagents: { listDescendants: async () => [{ kind: 'child', id: 'c1', parentId: parent.id, mode: 'continuable', activity: 'inactive' }] },
        sessionQuery: { readSession: async () => ({
          session: { id: 'c1', parentSession: sample === 'other-owner' ? 'other' : parent.id, origin: 'subagent' },
          inheritedEventCount: 0,
          events: [
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'turn/end', data: { turn: sample === 'mismatched-turn' ? 2 : 1, reason: { kind: 'aborted', reason: { kind: sample === 'user' ? 'user' : sample === 'unknown-cause' ? 'legacy' : 'parent' } } } },
            ...(sample === 'newer-start' ? [{ type: 'turn/start', data: { turn: 2 } }] : []),
            ...(sample === 'pending-input' ? [{ type: 'agent/inbox/spliced', data: { inserted: [{ id: 'queued' }] } }] : []),
          ],
        }) },
        async onColdTerminal(child, _parent, stillCold, onProven) {
          calls.push([child.id, child.status, stillCold()])
          if (sample === 'proven') assert.equal(await onProven(), true)
        },
      })
      const coordinator = await mount.coordinatorFor(parent)
      const proven = sample === 'proven'
      assert.equal(coordinator.memberOf('c1').status, proven ? 'terminated' : sample === 'blocked' ? 'blocked' : 'running', sample)
      assert.equal(coordinator.snapshot().groups[0].settled, proven, sample)
      assert.deepEqual(calls, proven || sample === 'live-host' ? [['c1', 'terminated', true]] : [], sample)
      assert.equal(audits.filter(row => row.type === 'supervision/terminate' && row.payload.recovered).length, Number(proven), sample)
      mount.dispose()
    }
  })

  it('uses just the direct child catalog rows, excluding diagnostics', async () => {
    const rows = await listDirectChildren({ listDescendants: async (parentId) => [
      { kind: 'child', id: 'c1', parentId, mode: 'continuable', name: 'worker' },
      { kind: 'child', id: 'grandchild', parentId: 'c1' },
      { kind: 'diagnostic', id: 'broken', parentId },
    ] }, 'p1')
    assert.deepEqual(rows, [{ id: 'c1', label: '', mode: 'continuable', name: 'worker' }])
  })

  for (const atMount of [false, true]) {
    it(`drives child events during eager root recovery ${atMount ? 'at mount' : 'at creation'}`, async (test) => {
      const parent = durableParent(test)
      const catalog = Promise.withResolvers()
      let reads = 0
      const live = atMount ? [parent] : []
      const { mount, audits, feed, handlers } = makeMount({ live, subagents: {
        listDescendants: () => { reads++; return catalog.promise },
      } })
      // A created event may overlap the mount-time scan; both use one rebuild.
      const created = handlers.get('agent/created')({ agent: parent })
      await flush()
      assert.equal(reads, 1)
      const session = { id: 'c1', header: { parentSession: parent.id, delegationDepth: 1 } }
      feed(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: completed\nREPORT: shipped' }] } } })
      feed(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      // A plain continuable also finished during the rebuild. Discard its
      // event on drain rather than adding it back to the queue.
      feed({ ...session, id: 'untracked' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      catalog.resolve([])
      assert.equal(created, undefined)
      const coordinator = await mount.coordinatorFor(parent)
      assert.ok(audits.some(({ type, payload }) => type === 'supervision/settle' && payload.status === 'completed' && !payload.recovered))
      assert.equal(coordinator.memberOf('c1').status, 'completed')
      handlers.get('agent/disposed')({ agent: parent })
      const replacement = fakeParent()
      live.splice(0, live.length, replacement)
      assert.notEqual(await mount.coordinatorFor(replacement), coordinator)
      assert.equal(reads, 2)
    })
  }

  it('does not install an in-flight coordinator after its root is disposed', async (test) => {
    const parent = durableParent(test)
    const catalog = Promise.withResolvers()
    let reads = 0
    const { mount, handlers } = makeMount({ subagents: { listDescendants: () => ++reads === 1 ? catalog.promise : [] } })
    const created = handlers.get('agent/created')({ agent: parent })
    const pending = mount.coordinatorFor(parent)
    const rejected = assert.rejects(pending, /disposed during recovery/)
    await flush()
    handlers.get('agent/disposed')({ agent: parent })
    const successor = fakeParent()
    const active = await mount.coordinatorFor(successor)
    catalog.resolve([])
    await created
    await rejected
    assert.equal(await mount.coordinatorFor(successor), active)
    assert.equal(reads, 2)
  })
})

describe('mountSupervision notifyParent policy', () => {
  const settledGroup = {
    children: [{ id: 'c1', name: 'c1', group: 'g', status: 'completed' }],
    groups: [{ name: 'g', sealed: true, settled: true, memberIds: ['c1'] }],
    untracked: [],
    persistedTerminalChildren: new Set(['c1']),
    confidence: 'full',
  }

  it('follows up when the parent is idle, with the weir-delegate source tag', async () => {
    const { mount } = makeMount()
    const parent = fakeParent({ status: 'idle' })
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate(settledGroup) // re-emits the group-settled signal
    await sleep(20)
    expect(parent.followedUp).toHaveLength(1)
    expect(parent.steered).toHaveLength(0)
    expect(parent.followedUp[0].content[0].text).toContain('supervised_group_settled')
    expect(parent.followedUp[0].source.kind).toBe('weir-delegate')
  })

  it('steers into the current turn when the parent is busy', async () => {
    const { mount } = makeMount()
    const parent = fakeParent({ status: 'streaming' })
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate(settledGroup)
    await sleep(20)
    expect(parent.steered).toHaveLength(1)
    expect(parent.followedUp).toHaveLength(0)
  })

  it('retries a failed delivery with backoff and succeeds on a later attempt', async () => {
    let failures = 1
    const parent = fakeParent({
      status: 'streaming',
      steer(message) {
        if (failures > 0) {
          failures -= 1
          return Promise.reject(new Error('turn locked'))
        }
        parent.steered.push(message)
        return undefined
      },
    })
    const { mount, warnings } = makeMount()
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate(settledGroup)
    await sleep(20) // attempt 1 (delay 0) fails
    expect(parent.steered).toHaveLength(0)
    await sleep(250) // attempt 2 lands after the 200ms backoff
    expect(parent.steered).toHaveLength(1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('attempt 1')
  })

  for (const mode of ['transient', 'exhausted', 'disposed']) {
    it(`orders delivery of reused groups through ${mode} failure`, async () => {
      const attempts = []
      const delivered = []
      const first = Promise.withResolvers()
      const started = Promise.withResolvers()
      const parent = fakeParent({ status: 'streaming', async steer(message) {
        const text = message.content[0].text
        const key = text.includes('group="other"') ? 'other' : text.includes('members="1"') ? 'old' : 'new'
        attempts.push(key)
        if (key === 'old' && attempts.filter(item => item === 'old').length === 1) {
          started.resolve()
          await first.promise
        }
        if (key === 'old' && mode === 'exhausted') throw new Error('fixture rejection')
        delivered.push(key)
      } })
      const { mount, audits, handlers } = makeMount()
      const c = await mount.coordinatorFor(parent)
      const wave = async (group, ids) => {
        for (const id of ids) c.registerMember({ id, group })
        c.sealGroup(group)
        for (const id of ids) {
          c.noteAssistantText(id, 'STATUS: completed\nREPORT: fixture')
          await c.onTurnEnd(id, { kind: 'completed' })
          c.noteSettlementNotice(id)
        }
      }
      const keepAlive = sleep(20)
      await wave('g', ['old'])
      await Promise.race([started.promise, keepAlive])
      assert.deepEqual(attempts, ['old'])
      await wave('g', ['new1', 'new2'])
      await wave('other', ['other'])
      await sleep(20)
      assert.deepEqual(delivered, ['other'])
      if (mode === 'disposed') handlers.get('agent/disposed')({ agent: parent })
      first.reject(new Error('parent temporarily unavailable'))
      await sleep(mode === 'exhausted' ? 700 : 280)
      assert.deepEqual(delivered, mode === 'disposed' ? ['other'] : mode === 'exhausted' ? ['other', 'new'] : ['other', 'old', 'new'])
      assert.equal(attempts.filter(item => item === 'old').length, mode === 'disposed' ? 1 : mode === 'exhausted' ? 3 : 2)
      assert.equal(audits.filter(row => row.type === 'supervision' && row.payload.note?.includes('delivery failed after 3 attempts')).length, Number(mode === 'exhausted'))
      mount.dispose()
    })
  }

  it('audits the final failure after three attempts', async () => {
    const parent = fakeParent({ status: 'streaming', steer: () => Promise.reject(new Error('nope')) })
    const { mount, warnings, audits } = makeMount()
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate(settledGroup)
    await sleep(700) // attempts at 0 / 200 / 400ms, then the terminal audit
    expect(warnings).toHaveLength(3)
    const note = audits.find((a) => a.type === 'supervision' && a.payload?.note?.includes('delivery failed after 3 attempts'))
    expect(note).toBeTruthy()
    expect(note.session).toBe(parent.session)
  })
})

describe('mountSupervision session/event feed', () => {
  it('drives settle from child text + turn/end and gates the signal on the parent notice', async () => {
    const { mount, feed, audits } = makeMount()
    const parent = fakeParent({ status: 'idle' })
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate({
      children: [{ id: 'c1', name: 'c1', group: 'g', status: 'running' }],
      groups: [{ name: 'g', sealed: true, memberIds: ['c1'] }],
      untracked: [],
      confidence: 'full',
    })

    feed({ id: 'c1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: completed\nREPORT: shipped' }] } } })
    feed({ id: 'c1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await sleep(20)
    expect(audits.some((a) => a.type === 'supervision/settle' && a.payload?.status === 'completed')).toBeTruthy()
    // Ordering gate: the member's settlement notice has not been observed yet,
    // so the group-settled signal stays pending (fallback is 1000ms out).
    await sleep(20)
    expect(parent.followedUp).toHaveLength(0)

    feed(parent.session, { type: 'user/message', data: { source: { kind: 'subagent-settled', senderSessionId: 'c1' } } })
    await sleep(20)
    expect(parent.followedUp).toHaveLength(1)
    expect(parent.followedUp[0].content[0].text).toContain('supervised_group_settled')
  })

  it('ignores events from sessions no coordinator tracks', async () => {
    const { mount, feed, audits } = makeMount()
    await mount.coordinatorFor(fakeParent())
    feed({ id: 'stray' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'x' }] } } })
    feed({ id: 'stray' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await sleep(20)
    expect(audits).toHaveLength(0)
  })

  it('audits turn-end processing failures instead of throwing from dispatch', async () => {
    const { mount, feed, audits } = makeMount()
    const parent = fakeParent()
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate({ children: [{ id: 'c1', name: 'c1', group: 'g', status: 'running' }], groups: [], untracked: [], confidence: 'full' })
    coordinator.onTurnEnd = async () => {
      throw new Error('state machine exploded')
    }
    feed({ id: 'c1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await sleep(20)
    const note = audits.find((a) => a.type === 'supervision' && a.payload?.note?.includes('turn-end processing failed for child c1'))
    expect(note).toBeTruthy()
  })
})

describe('mountSupervision lane settlement forwarding (resumable-lane-workers D1)', () => {
  // A member reaching a TERMINAL outcome frees its worktree lane through
  // onChildSettled; a blocked member stands by for resume_agent, so its lane
  // binding must survive. The blocked fact still rides the audit channel.
  function mountWithLane() {
    const settled = []
    const kit = makeMount({ onChildSettled: (childId, parent) => settled.push({ childId, parentId: parent.id }) })
    return { ...kit, settled }
  }

  async function runningChild(mount, parent, id = 'c1') {
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate({
      children: [{ id, name: id, group: 'g', status: 'running' }],
      groups: [{ name: 'g', sealed: true, memberIds: [id] }],
      untracked: [],
      confidence: 'full',
    })
    return coordinator
  }

  async function settleTurn(feed, id, status) {
    feed({ id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `STATUS: ${status}\nREPORT: r` }] } } })
    feed({ id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await sleep(20)
  }

  it('a blocked settle writes the audit fact but does NOT free the lane', async () => {
    const { mount, feed, audits, settled } = mountWithLane()
    const parent = fakeParent()
    await runningChild(mount, parent)
    await settleTurn(feed, 'c1', 'blocked')
    expect(audits.some((a) => a.type === 'supervision/settle' && a.payload?.status === 'blocked' && a.payload?.childId === 'c1')).toBeTruthy()
    expect(settled).toHaveLength(0)
  })

  it('a completed settle frees the lane', async () => {
    const { mount, feed, settled, handlers } = mountWithLane()
    const parent = fakeParent()
    await runningChild(mount, parent)
    await settleTurn(feed, 'c1', 'completed')
    expect(settled).toEqual([])
    handlers.get('subagent/end')({ id: 'c1', stopReason: 'completed' })
    await sleep(0)
    expect(settled).toEqual([{ childId: 'c1', parentId: 'p1' }])
  })

  it('terminating a blocked member frees the lane via the terminate fact', async () => {
    const { mount, feed, audits, settled, handlers } = mountWithLane()
    const parent = fakeParent()
    const coordinator = await runningChild(mount, parent)
    await settleTurn(feed, 'c1', 'blocked')
    handlers.get('agent/disposed')({ agent: { id: 'c1' } })
    expect(settled).toHaveLength(0)
    coordinator.terminate('c1', 'redirected')
    await sleep(20)
    expect(audits.some((a) => a.type === 'supervision/terminate' && a.payload?.childId === 'c1')).toBeTruthy()
    expect(settled).toEqual([{ childId: 'c1', parentId: 'p1' }])
  })

  it('a terminated settle (non-user abort) frees the lane', async () => {
    const { mount, feed, audits, settled, handlers } = mountWithLane()
    const parent = fakeParent()
    await runningChild(mount, parent)
    feed({ id: 'c1' }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'crash' } } } })
    await sleep(20)
    expect(audits.some((a) => a.type === 'supervision/settle' && a.payload?.status === 'terminated')).toBeTruthy()
    expect(settled).toEqual([])
    handlers.get('subagent/end')({ id: 'c1', stopReason: 'aborted' })
    await sleep(0)
    expect(settled).toEqual([{ childId: 'c1', parentId: 'p1' }])
  })
})

describe('mountSupervision settings lifecycle', () => {
  it('pushes committed supervision parameters into live coordinators', async () => {
    const live = liveSettings()
    let supervision = {}
    const { mount, feed, audits } = makeMount({ settings: live.service, supervisionNow: () => supervision })
    const parent = fakeParent()
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate({ children: [{ id: 'c1', name: 'c1', group: 'g', status: 'running' }], groups: [], untracked: [], confidence: 'full' })

    supervision = { maxRetries: 0 }
    live.commit('delegate', { supervisionMaxRetries: 0 })
    feed({ id: 'c1' }, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'boom' } } } })
    await sleep(20)
    // maxRetries 0 (pushed on commit): the error turn settles blocked at once
    // instead of scheduling a backoff retry.
    expect(audits.some((a) => a.payload?.note?.includes('continuation exhausted (provider errors)'))).toBeTruthy()
    expect(coordinator.snapshot().children[0].status).toBe('blocked')
  })

  it('dispose unsubscribes the onChange listener', async () => {
    const live = liveSettings()
    const { mount } = makeMount({ settings: live.service })
    expect(live.listenerCount()).toBe(1)
    mount.dispose()
    expect(live.listenerCount()).toBe(0)
  })

  it('mounts and disposes cleanly without a settings service', async () => {
    const { mount } = makeMount({ settings: undefined })
    await mount.coordinatorFor(fakeParent())
    mount.dispose()
  })
})

describe('supervision without the retired Edit Lock lifecycle bridge', () => {
  // The disposition acknowledgement that used to join the lane handoff is gone,
  // so runtime quiescence (agent/disposed or a runId-bearing subagent/end) is
  // the only gate. The D1 block above already proves a terminal fact alone
  // frees nothing; these pin the two cases it cannot: stale quiescence from an
  // earlier incarnation, and a release that itself fails.
  it('ignores quiescence already observed by an earlier incarnation', async () => {
    const settled = []
    const parent = fakeParent()
    const { mount, handlers } = makeMount({ timeline: await evidence(parent, 'child'), live: [parent], onChildSettled: (childId) => settled.push(childId) })
    const first = { id: 'child' }
    const second = { id: 'child' }
    handlers.get('agent/created')({ agent: first })
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.registerMember({ id: 'child', name: 'child', group: 'g' })
    coordinator.noteAssistantText('child', 'STATUS: blocked\nREPORT: wait')
    await coordinator.onTurnEnd('child', { kind: 'completed' })
    handlers.get('subagent/end')({ id: 'child', runId: 'old', stopReason: 'completed' })
    await coordinator.resume('child', 'ready')
    handlers.get('agent/created')({ agent: second })
    coordinator.noteAssistantText('child', 'STATUS: completed\nREPORT: done')
    await coordinator.onTurnEnd('child', { kind: 'completed' })
    handlers.get('subagent/end')({ id: 'child', runId: 'old', stopReason: 'completed' })
    handlers.get('agent/disposed')({ agent: first })
    await flush()
    expect(settled).toEqual([])
    handlers.get('subagent/end')({ id: 'child', runId: 'new', stopReason: 'completed' })
    await flush()
    expect(settled).toEqual(['child'])
  })

  it('keeps the lane bound and reports a failed handoff', async () => {
    const { mount, handlers, warnings, audits } = makeMount({ onChildSettled: () => { throw new Error('lane release refused') } })
    const coordinator = await mount.coordinatorFor(fakeParent())
    coordinator.hydrate({ children: [{ id: 'c1', name: 'c1', group: 'g', status: 'running' }], groups: [], untracked: [], confidence: 'full' })
    coordinator.noteAssistantText('c1', 'STATUS: completed\nREPORT: done')
    await coordinator.onTurnEnd('c1', { kind: 'completed' })
    handlers.get('subagent/end')({ id: 'c1', runId: 'run-1', stopReason: 'completed' })
    await flush()
    expect(warnings.some((message) => /lane release refused/.test(message))).toBeTruthy()
    expect(audits.some((entry) => entry.type === 'supervision' && /lane remains bound/.test(entry.payload.note))).toBeTruthy()
  })

  it('resume delivers the context directly and leaves the member blocked on failure', async () => {
    const parent = fakeParent()
    const { mount } = makeMount({ timeline: await evidence(parent, 'c'), live: [parent] })
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.hydrate({ children: [{ id: 'c', name: 'c', group: 'g', status: 'blocked' }], groups: [], untracked: [], confidence: 'full' })
    expect((await coordinator.resume('c', 'continue')).status).toBe('running')

    const next = fakeParent()
    const failing = makeMount({ timeline: await evidence(next, 'c'), live: [next], subagents: { sendMessage: async () => { throw new Error('delivery rejected') } } })
    const strict = await failing.mount.coordinatorFor(next)
    strict.hydrate({ children: [{ id: 'c', name: 'c', group: 'g', status: 'blocked' }], groups: [], untracked: [], confidence: 'full' })
    await expect(() => strict.resume('c', 'continue')).rejects.toThrow(/delivery rejected/)
    expect(strict.snapshot().children[0].status).toBe('blocked')
  })
})

it('bounds cold child reads, preserves untracked activity and ignores late evidence', async () => {
  const parent = fakeParent()
  const log = Promise.withResolvers()
  const { mount, audits } = makeMount({
    live: [parent],
    subagents: { listDescendants: async () => [{ kind: 'child', parentId: 'p1', id: 'c', activity: 'running' }] },
    sessionQuery: { readSession: () => log.promise },
  })
  const coordinator = await Promise.race([mount.coordinatorFor(parent), sleep(1800).then(() => null)])
  assert.ok(coordinator)
  assert.equal(coordinator.snapshot().meta.untracked[0].id, 'c')
  log.resolve({ session: { id: 'c', parentSession: 'p1' }, inheritedEventCount: 0, events: [] })
  await flush()
  assert.deepEqual(audits, [])
  mount.dispose()
})

it('does not wake ahead of group confirmation or after a failed member mirror', async () => {
  for (const ok of [false, true]) {
    const parent = fakeParent()
    const group = Promise.withResolvers()
    const { mount, feed } = makeMount({ receipt: type => type === 'supervision/group-settled' ? group.promise : Promise.resolve({ ok }) })
    const coordinator = await mount.coordinatorFor(parent)
    coordinator.registerMember({ id: 'c', name: 'worker', group: 'g' })
    coordinator.sealGroup('g')
    coordinator.terminate('c')
    feed(parent.session, { type: 'user/message', data: { source: { kind: 'subagent-settled', senderSessionId: 'c' } } })
    await sleep(30)
    assert.equal(parent.followedUp.length, 0)
    group.resolve({ ok: true })
    await sleep(30)
    assert.equal(parent.followedUp.length, Number(ok))
    mount.dispose()
  }
})

it('does not reuse ended-run quiescence for a later run on the same agent', async () => {
  const settled = []
  const parent = fakeParent()
  const { mount, handlers } = makeMount({ onChildSettled: id => settled.push(id) })
  const coordinator = await mount.coordinatorFor(parent)
  coordinator.registerMember({ id: 'c', name: 'worker', group: 'g' })
  handlers.get('subagent/start')({ id: 'c', runId: 'a' })
  handlers.get('subagent/end')({ id: 'c', runId: 'a' })
  handlers.get('subagent/start')({ id: 'c', runId: 'b' })
  coordinator.terminate('c')
  handlers.get('subagent/end')({ id: 'c', runId: 'a' })
  await flush()
  assert.deepEqual(settled, [])
  handlers.get('subagent/end')({ id: 'c', runId: 'b' })
  await flush()
  assert.deepEqual(settled, ['c'])
  mount.dispose()
})

it('does not resurrect an already-settled orphan from truncated history', async t => {
  const parent = fakeParent()
  const cwd = mkdtempSync(join(tmpdir(), 'weir-truncated-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, '.weir'))
  parent.session.header.cwd = cwd
  const rows = [{ kind: 'settle', childId: 'c', status: 'completed' }, { kind: 'group-settled', group: 'g' }]
  writeFileSync(join(cwd, '.weir', 'audit.jsonl'), 'x'.repeat(300000) + '\n' + rows.map(data => JSON.stringify({ session: parent.id, type: `weir/supervision/${data.kind}`, data })).join('\n') + '\n')
  const { mount, audits } = makeMount({
    live: [parent], subagents: { listDescendants: async () => [{ kind: 'child', parentId: 'p1', id: 'c', activity: 'inactive' }] },
    sessionQuery: { readSession: async () => ({ session: { id: 'c', parentSession: 'p1', origin: 'subagent' }, inheritedEventCount: 0, events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'STATUS: completed' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ] }) },
  })
  const c = await mount.coordinatorFor(parent)
  assert.equal(c.snapshot().meta.confidence, 'partial')
  await sleep(30)
  assert.deepEqual(audits, [])
  assert.equal(parent.followedUp.length, 0)
  mount.dispose()
})

it('gates the live handoff, status notification and group wake on this run’s terminal receipt', async t => {
  const { onSupervisionSettled } = await import('../src/status/bridge.js')
  for (const outcome of ['confirmed', 'lost', 'new-run', 'replaced']) {
    const parent = fakeParent()
    const live = [parent]
    const terminal = Promise.withResolvers()
    const settled = [], notices = []
    const off = onSupervisionSettled((_parent, child) => notices.push(child))
    const { mount, handlers } = makeMount({ live, onChildSettled: id => settled.push(id),
      receipt: type => type === 'supervision/terminate' ? terminal.promise : { ok: true } })
    t.after(() => { off(); mount.dispose() })
    const c = await mount.coordinatorFor(parent)
    c.registerMember({ id: 'c', group: 'g' })
    c.sealGroup('g')
    handlers.get('subagent/start')({ id: 'c', runId: 'one' })
    c.terminate('c')
    c.noteSettlementNotice('c')
    handlers.get('subagent/end')({ id: 'c', runId: 'one' })
    await flush()
    assert.deepEqual([settled, notices, parent.followedUp], [[], [], []])
    if (outcome === 'new-run') handlers.get('subagent/start')({ id: 'c', runId: 'two' })
    if (outcome === 'replaced') live[0] = fakeParent()
    terminal.resolve(outcome === 'lost' ? { ok: false, code: 'TIMEOUT' } : { ok: true })
    handlers.get('subagent/end')({ id: 'c', runId: 'one' })
    await sleep(15)
    const expected = outcome === 'confirmed' ? ['c'] : []
    assert.deepEqual(settled, expected, outcome)
    assert.deepEqual(notices, expected, outcome)
    assert.equal(parent.followedUp.length, expected.length, outcome)
    off(); mount.dispose()
  }
})
