import assert from 'node:assert/strict'
import { describe, expect, it } from './helpers.js'
import { createGroupCoordinator } from '../src/delegate/group-coordinator.js'
import { rehydrateSupervision, applyChildLogRecovery } from '../src/delegate/rehydrate.js'
import { SPAWN_FACT_RECORD_TYPE } from '../src/delegate/child-composition.js'

const record = (session, type, data) => ({ time: 1, session, type, data })

/**
 * One spawn-fact audit record in the shape the writer's sink stores: the
 * unprefixed audit type plus createAudit's single `weir/` prefix. Taking the
 * record type from the producer (never a literal) keeps this replayer's fixtures
 * pinned to what actually lands in .weir/audit.jsonl.
 */
const spawnFact = (session, data) => record(session, SPAWN_FACT_RECORD_TYPE, data)
const supervisionRecord = (fact) => record('parent-1', `weir/supervision/${fact.kind}`, fact)

describe('rehydrateSupervision', () => {
  it('replays spawn/seal/settle/resume/terminate facts into a full-confidence registry', () => {
    const records = [
      record('parent-1', 'weir/supervision/spawn', { kind: 'spawn', childId: 'c1', name: 'alpha', group: 'scan' }),
      record('parent-1', 'weir/supervision/spawn', { kind: 'spawn', childId: 'c2', name: 'beta', group: 'scan' }),
      record('parent-1', 'weir/supervision/seal', { kind: 'seal', group: 'scan', memberIds: ['c1', 'c2'] }),
      record('parent-1', 'weir/supervision/settle', { kind: 'settle', childId: 'c1', status: 'blocked', report: 'stuck' }),
      record('parent-1', 'weir/supervision/resume', { kind: 'resume', childId: 'c1' }),
      record('parent-1', 'weir/supervision/settle', { kind: 'settle', childId: 'c1', status: 'completed', report: 'done' }),
      record('parent-1', 'weir/supervision/terminate', { kind: 'terminate', childId: 'c2', reason: 'redirected' }),
    ]
    const state = rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: [] })
    expect(state.confidence).toBe('full')
    expect(state.factsSeen).toBe(7)
    const byId = Object.fromEntries(state.children.map((child) => [child.id, child]))
    expect(byId.c1.status).toBe('completed')
    expect(byId.c1.report).toBe('done')
    expect(byId.c2.status).toBe('terminated')
    expect(byId.c2.report).toBe('redirected')
    expect(state.groups).toEqual([
      { name: 'scan', memberIds: ['c1', 'c2'], sealed: true, settled: true },
    ])
    expect(state.untracked).toEqual([])
  })
  it('replays a group-released fact and drops the released group', () => {
    const records = [
      record('parent-1', 'weir/supervision/spawn', { kind: 'spawn', childId: 'c1', name: 'alpha', group: 'scan' }),
      record('parent-1', 'weir/supervision/terminate', { kind: 'terminate', childId: 'c1', reason: 'rollback' }),
      record('parent-1', 'weir/supervision/group-released', { kind: 'group-released', group: 'scan' }),
    ]
    const state = rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: [] })
    expect(state.groups).toEqual([]) // not live after rebuild
    expect(state.children).toHaveLength(1)
    expect(state.children[0].status).toBe('terminated')
  })

  it('reports partial confidence with fact-less catalog children as untracked orphans', () => {
    // DSH 0.2.1 reports every local child as 'continuable' (and may report
    // 'external'); the catalog mode no longer discriminates lanes, so BOTH
    // fact-less entries keep the orphan semantics (never silently dropped).
    const catalog = [
      { id: 'orphan-1', label: 'leftover', mode: 'continuable' },
      { id: 'job-1', label: 'one-shot', mode: 'one-shot' },
      { id: 'ext-1', label: 'external', mode: 'external' },
    ]
    const state = rehydrateSupervision({ parentId: 'parent-1', records: [], catalogChildren: catalog })
    expect(state.confidence).toBe('partial')
    expect(state.children).toEqual([])
    expect(state.untracked.map((entry) => [entry.id, entry.mode])).toEqual([
      ['orphan-1', 'continuable'],
      ['job-1', 'one-shot'],
      ['ext-1', 'external'],
    ])
  })

  it('never resurrects a one-shot or plain-continuable child claimed by a spawn fact', () => {
    const catalog = [
      { id: 'c-oneshot', label: 'one-shot job', mode: 'continuable' },
      { id: 'c-cont', label: 'continuable', mode: 'continuable' },
      { id: 'c-sup', label: 'supervised', mode: 'continuable' },
      { id: 'orphan-9', label: 'leftover', mode: 'continuable' },
    ]
    const records = [
      spawnFact('parent-1', { childId: 'c-oneshot', lane: 'one-shot', label: 'one-shot job', persona: 'P' }),
      spawnFact('parent-1', { childId: 'c-cont', lane: 'continuable', label: 'continuable', persona: 'P' }),
      spawnFact('parent-1', { childId: 'c-sup', lane: 'supervised', label: 'supervised', persona: 'P' }),
      // the supervised child's fact chain is present: the registry tracks it
      record('parent-1', 'weir/supervision/spawn', { kind: 'spawn', childId: 'c-sup', name: 'supervised', group: 'scan' }),
    ]
    const state = rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: catalog })
    expect(state.children.map((child) => child.id)).toEqual(['c-sup'])
    expect(state.untracked.map((entry) => entry.id)).toEqual(['orphan-9'])
    // the spawn facts are surfaced for the live coordinator's catalog check
    expect(state.spawnFacts.map((fact) => [fact.childId, fact.lane])).toEqual([
      ['c-oneshot', 'one-shot'],
      ['c-cont', 'continuable'],
      ['c-sup', 'supervised'],
    ])
  })

  it('keeps a supervised child with a broken fact chain visible as an orphan', () => {
    const catalog = [{ id: 'c-sup', label: 'supervised', mode: 'continuable' }]
    const records = [spawnFact('parent-1', { childId: 'c-sup', lane: 'supervised', label: 'supervised', persona: 'P' })]
    const state = rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: catalog })
    // Broken chain: the spawn fact still forbids treating it as a lost one-shot
    // child, but a supervised child missing from the registry is never hidden.
    expect(state.untracked.map((entry) => entry.id)).toEqual(['c-sup'])
  })

  it('consumes the single-prefixed spawn-fact record type the spawn writer stores', () => {
    // The writer's sink (createAudit) adds exactly one `weir/` prefix; a
    // double-prefixed `weir/weir/delegate/spawn` record would fall through to
    // "no spawn fact" and lose the lane in the catalog cross-check.
    expect(SPAWN_FACT_RECORD_TYPE).toBe('weir/delegate/spawn')
    const catalog = [{ id: 'c1', label: 'one-shot job', mode: 'continuable' }]
    const state = rehydrateSupervision({
      parentId: 'parent-1',
      records: [spawnFact('parent-1', { childId: 'c1', lane: 'one-shot' })],
      catalogChildren: catalog,
    })
    expect(state.spawnFacts.map((fact) => [fact.childId, fact.lane])).toEqual([['c1', 'one-shot']])
    expect(state.untracked).toEqual([])
  })

  it('ignores records from other sessions and non-supervision types', () => {
    const records = [
      record('other-session', 'weir/supervision/spawn', { kind: 'spawn', childId: 'x', name: 'nope', group: 'g' }),
      record('parent-1', 'weir/intent-hit', { kind: 'spawn', childId: 'y', name: 'nope', group: 'g' }),
      record('parent-1', 'weir/supervision/spawn', { kind: 'spawn', childId: 'c1', name: 'alpha', group: 'scan' }),
    ]
    const state = rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: [] })
    expect(state.children).toHaveLength(1)
    expect(state.children[0].id).toBe('c1')
  })

  it('recomputes group settle state from member statuses', () => {
    const records = [
      record('parent-1', 'weir/supervision/spawn', { kind: 'spawn', childId: 'c1', name: 'alpha', group: 'scan' }),
      record('parent-1', 'weir/supervision/seal', { kind: 'seal', group: 'scan', memberIds: ['c1'] }),
      record('parent-1', 'weir/supervision/group-settled', { kind: 'group-settled', group: 'scan' }),
    ]
    const state = rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: [] })
    // c1 is still running: the recomputed settle state wins over the stale fact.
    expect(state.groups[0].settled).toBe(false)
  })

  it('keeps the recorded durable status for children absent from the catalog', () => {
    const records = [
      record('parent-1', 'weir/supervision/spawn', { kind: 'spawn', childId: 'c1', name: 'alpha', group: 'scan' }),
      record('parent-1', 'weir/supervision/settle', { kind: 'settle', childId: 'c1', status: 'completed', report: 'done' }),
    ]
    const state = rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: [] })
    expect(state.children[0].status).toBe('completed')
    expect(state.untracked).toEqual([])
  })
})
describe('coordinator.hydrate', () => {
  function plainDeps() {
    const notifications = []
    const scheduled = []
    return {
      sendTo: async () => {},
      interruptChild: () => {},
      schedule: (delayMs, fn) => scheduled.push({ delayMs, fn }),
      scheduled,
      notifyParent: (text) => notifications.push(text),
      notifications,
    }
  }

  it('loads a rehydrated snapshot and signals proven settlement without a prior fact', () => {
    const deps = plainDeps()
    const coordinator = createGroupCoordinator(deps)
    const state = {
      children: [
        { id: 'c1', name: 'alpha', group: 'scan', status: 'completed', report: 'alpha done' },
        { id: 'c2', name: 'beta', group: 'scan', status: 'terminated', report: 'redirected' },
      ],
      groups: [{ name: 'scan', memberIds: ['c1', 'c2'], sealed: true, settled: true }],
      untracked: [],
      confidence: 'full',
    }
    coordinator.hydrate(state)
    expect(coordinator.snapshot().children.length).toBe(2)
    expect(coordinator.snapshot().meta.confidence).toBe('full')
    expect(coordinator.snapshot().meta.untracked).toEqual([])
    expect(deps.notifications).toHaveLength(1)
    expect(deps.notifications[0]).toContain('supervised_group_settled')
    expect(deps.notifications[0]).toContain('group="scan"')
    expect(deps.notifications[0]).toContain('members="2"')
    expect(deps.notifications[0]).not.toContain('alpha done')
    expect(deps.scheduled).toEqual([]) // cold recovery does not wait for old notices
  })

  for (const factSurvives of [true, false]) {
    it(`rebuilds after interruption before notification, ${factSurvives ? 'with' : 'without'} the batch fact`, async () => {
      const records = []
      const stopped = new Error('interrupted before notification')
      const groupFact = { kind: 'group-settled', group: 'scan' }
      const group = { name: 'scan', memberIds: ['c1'], sealed: true, settled: true }
      const live = plainDeps()
      const before = createGroupCoordinator({ ...live, onFact(fact) {
        records.push(supervisionRecord(fact))
        if (fact.kind === 'group-settled') throw stopped
      } })
      before.registerMember({ id: 'c1', group: 'scan' })
      before.sealGroup('scan')
      before.noteAssistantText('c1', 'STATUS: completed\nREPORT: report is not a group notification')
      await assert.rejects(before.onTurnEnd('c1', { kind: 'completed' }), error => error === stopped)
      expect(before.snapshot().groups).toEqual([group])
      expect(records.at(-1).data).toEqual(groupFact)
      expect(live.notifications).toEqual([])
      expect(live.scheduled).toEqual([]) // stopped at the fact, before even arming fallback

      if (!factSurvives) records.pop()
      const count = records.length
      // Only replay input survives. Each boot starts with a fresh registry and effects.
      for (let boot = 0; boot < 3; boot++) {
        const deps = plainDeps()
        const restored = createGroupCoordinator({ ...deps, onFact: fact => records.push(supervisionRecord(fact)) })
        restored.hydrate(rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: [] }))
        expect(restored.snapshot().groups).toEqual([group])
        expect(restored.memberOf('c1').status).toBe('completed')
        expect(deps.scheduled).toEqual([])
        expect(deps.notifications).toEqual(!factSurvives && boot === 0 ? [
          '<supervised_group_settled group="scan" members="1">All 1 member(s) reached a terminal state.</supervised_group_settled>',
        ] : [])
        expect(records.slice(count).map(({ data }) => data)).toEqual(factSurvives ? [] : [groupFact])
      }
    })
  }

  it('recovers a reused group only once across successive restarts', async () => {
    const records = []
    const append = (fact) => records.push(supervisionRecord(fact))
    for (const fact of [
      { kind: 'spawn', childId: 'old', group: 'lane:a-001' },
      { kind: 'seal', group: 'lane:a-001', memberIds: ['old'] },
      { kind: 'terminate', childId: 'old' },
      { kind: 'group-settled', group: 'lane:a-001' },
      { kind: 'spawn', childId: 'new', group: 'lane:a-001' },
      { kind: 'spawn', childId: 'new-peer', group: 'lane:a-001' },
      { kind: 'seal', group: 'lane:a-001', memberIds: ['new', 'new-peer'] },
      { kind: 'terminate', childId: 'new-peer' },
    ]) append(fact)
    const replay = () => rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: [] })
    const state = replay()
    expect(state.groups).toEqual([{ name: 'lane:a-001', memberIds: ['new', 'new-peer'], sealed: true, settled: false }])
    expect([...state.persistedGroupSettled]).toEqual([])
    expect([...state.persistedTerminalChildren]).toEqual(['old', 'new-peer'])
    const deps = plainDeps()
    const count = records.length
    createGroupCoordinator({ ...deps, onFact: append }).hydrate(await applyChildLogRecovery(state, async (id) => {
      expect(id).toBe('new')
      return 'STATUS: completed\nREPORT: recovered'
    }))
    expect(deps.notifications).toEqual([
      '<supervised_group_settled group="lane:a-001" members="2">All 2 member(s) reached a terminal state.</supervised_group_settled>',
    ])
    expect(deps.scheduled).toEqual([])
    expect(records.slice(count).map(({ data }) => data)).toEqual([
      { kind: 'settle', childId: 'new', status: 'completed', report: 'recovered', recovered: true, evidence: 'session-log' },
      { kind: 'group-settled', group: 'lane:a-001' },
    ])
    deps.notifications.length = 0
    createGroupCoordinator({ ...deps, onFact: append }).hydrate(replay())
    expect(deps.notifications).toHaveLength(0)
    expect(deps.scheduled).toEqual([])
    expect(records).toHaveLength(count + 2)
  })

  for (const [reason, memberIds, sealed, status] of [
    ['blocked member', ['c1'], true, 'blocked'],
    ['missing member evidence', ['c1', 'lost'], true, 'completed'],
    ['unsealed batch', ['c1'], false, 'completed'],
    ['empty batch', [], true, 'completed'],
  ]) {
    it(`does not signal on recovery: ${reason}`, () => {
      const records = [supervisionRecord({ kind: 'spawn', childId: 'c1', group: 'scan' })]
      if (sealed) records.push(supervisionRecord({ kind: 'seal', group: 'scan', memberIds }))
      records.push(supervisionRecord({ kind: 'settle', childId: 'c1', status }))
      const deps = plainDeps()
      const facts = []
      const coordinator = createGroupCoordinator({ ...deps, onFact: fact => facts.push(fact) })
      coordinator.hydrate(rehydrateSupervision({ parentId: 'parent-1', records, catalogChildren: [] }))
      expect(coordinator.snapshot().groups).toEqual([{ name: 'scan', memberIds, sealed, settled: false }])
      expect(deps.notifications).toEqual([])
      expect(deps.scheduled).toEqual([])
      expect(facts).toEqual([])
    })
  }

  it('records partial-confidence meta with untracked rows', () => {
    const coordinator = createGroupCoordinator(plainDeps())
    coordinator.hydrate({
      children: [],
      groups: [],
      untracked: [{ id: 'orphan-1', label: 'leftover', mode: 'continuable' }],
      confidence: 'partial',
    })
    expect(coordinator.snapshot().meta).toEqual({
      confidence: 'partial',
      untracked: [{ id: 'orphan-1', label: 'leftover', mode: 'continuable' }],
      hydrated: true,
    })
  })
})

describe('applyChildLogRecovery (L3)', () => {
  const readerOf = (texts) => async (childId) => texts[childId] ?? null

  it('promotes untracked catalog children with a terminal report into the recovered group', async () => {
    const state = {
      children: [],
      groups: [],
      untracked: [{ id: 'orphan-1', label: 'leftover', mode: 'continuable' }, { id: 'orphan-2', label: 'silent', mode: 'continuable' }],
      confidence: 'partial',
    }
    await applyChildLogRecovery(state, readerOf({ 'orphan-1': 'STATUS: completed\nREPORT: shipped before restart' }))
    expect(state.children).toHaveLength(1)
    expect(state.children[0]).toEqual({
      id: 'orphan-1',
      name: 'leftover',
      group: 'recovered',
      status: 'completed',
      report: 'shipped before restart',
      retries: 0,
      lastText: '',
    })
    expect(state.groups).toEqual([{ name: 'recovered', memberIds: ['orphan-1'], sealed: true, settled: true }])
    expect(state.untracked).toEqual([{ id: 'orphan-2', label: 'silent', mode: 'continuable' }])
  })

  it('refines running registry children whose settle fact was lost', async () => {
    const state = {
      children: [
        { id: 'c1', name: 'alpha', group: 'scan', status: 'completed', report: 'done', retries: 0, lastText: '' },
        { id: 'c2', name: 'beta', group: 'scan', status: 'running', report: '', retries: 0, lastText: '' },
      ],
      groups: [{ name: 'scan', memberIds: ['c1', 'c2'], sealed: true, settled: false }],
      untracked: [],
      confidence: 'full',
    }
    await applyChildLogRecovery(state, readerOf({ c2: 'STATUS: blocked\nREPORT: beta stuck' }))
    expect(state.children[1].status).toBe('blocked')
    expect(state.children[1].report).toBe('beta stuck')
    expect(state.groups[0].settled).toBe(false)
  })

  it('marks a group settled when recovery completes its last member', async () => {
    const state = {
      children: [
        { id: 'c1', name: 'alpha', group: 'scan', status: 'completed', report: 'done', retries: 0, lastText: '' },
        { id: 'c2', name: 'beta', group: 'scan', status: 'running', report: '', retries: 0, lastText: '' },
      ],
      groups: [{ name: 'scan', memberIds: ['c1', 'c2'], sealed: true, settled: false }],
      untracked: [],
      confidence: 'full',
    }
    await applyChildLogRecovery(state, readerOf({ c2: 'STATUS: completed\nREPORT: beta done' }))
    expect(state.groups[0].settled).toBe(true)
  })

  it('tolerates reader failures and keeps state honest', async () => {
    const state = {
      children: [{ id: 'c1', name: 'alpha', group: 'scan', status: 'running', report: '', retries: 0, lastText: '' }],
      groups: [{ name: 'scan', memberIds: ['c1'], sealed: true, settled: false }],
      untracked: [{ id: 'orphan-1', label: 'leftover', mode: 'continuable' }],
      confidence: 'partial',
    }
    await applyChildLogRecovery(state, async () => {
      throw new Error('no persistence')
    })
    expect(state.children[0].status).toBe('running')
    expect(state.untracked).toHaveLength(1)
    expect(state.groups[0].settled).toBe(false)
  })

  it('is a no-op when no reader is provided', async () => {
    const state = { children: [], groups: [], untracked: [], confidence: 'partial' }
    const out = await applyChildLogRecovery(state, undefined)
    expect(out).toBe(state)
  })
})
