import { describe, expect, it } from './helpers.js'
import {
  computePressure,
  createPressureState,
  renderAdvisory,
  RESUME_AFTER_COMPACTION,
} from '../src/context-guard/pressure.js'
import { classifyCompactionOutcome } from '../src/context-guard/compaction-outcome.js'
import { apply } from '../src/context-guard/index.js'
import assert from 'node:assert/strict'
import { readStatusProbe } from '../src/status/bridge.js'

describe('classifyCompactionOutcome', () => {
  // The live-bug wording: the current host throws this busy variant whose
  // message matches none of the legacy regex words.
  const HOST_BUSY_MESSAGE = 'manual compaction requires an idle agent with no waking queued work'
  const cases = [
    // Row 1: structured string code 'busy' decides, whatever the message says.
    { name: 'structured busy code', error: { code: 'busy' }, expected: 'busy' },
    { name: 'structured busy code with regex-miss wording', error: { code: 'busy', message: HOST_BUSY_MESSAGE }, expected: 'busy' },
    // Row 2: any other string code fails, never falling back to the regex.
    { name: 'persistence code', error: { code: 'persistence', message: 'could not persist' }, expected: 'failed' },
    { name: 'commit code', error: { code: 'commit' }, expected: 'failed' },
    { name: 'changed code', error: { code: 'changed' }, expected: 'failed' },
    { name: 'summary code', error: { code: 'summary' }, expected: 'failed' },
    { name: 'cancelled code', error: { code: 'cancelled' }, expected: 'failed' },
    { name: 'unknown future code', error: { code: 'some-future-code', message: 'x' }, expected: 'failed' },
    // Counterexample: non-busy code whose message contains busy words must not re-queue.
    { name: 'non-busy code with busy words in message', error: { code: 'commit', message: 'commit failed while another job is active' }, expected: 'failed' },
    // Row 3: no string code — legacy message regex fallback (name as last resort).
    { name: 'legacy busy message', error: { message: 'agent is busy' }, expected: 'busy' },
    { name: 'legacy active message', error: { message: 'another compaction is active' }, expected: 'busy' },
    { name: 'legacy not-idle message', error: { message: 'agent is not idle' }, expected: 'busy' },
    { name: 'legacy running message', error: { message: 'compaction already running' }, expected: 'busy' },
    { name: 'legacy name fallback', error: { name: 'BusyError' }, expected: 'busy' },
    // Row 4: everything else fails.
    { name: 'plain unmatched message', error: { message: 'disk full' }, expected: 'failed' },
    { name: 'non-string code falls through to the regex', error: { code: 42, message: '42' }, expected: 'failed' },
    { name: 'empty object', error: {}, expected: 'failed' },
    { name: 'undefined error', error: undefined, expected: 'failed' },
    { name: 'null error', error: null, expected: 'failed' },
  ]
  for (const { name, error, expected } of cases) {
    it(`${name} → ${expected}`, () => {
      expect(classifyCompactionOutcome(error)).toBe(expected)
    })
  }
})

describe('computePressure', () => {
  it('computes the ratio', () => {
    expect(computePressure(72_000, 100_000)).toBe(0.72)
  })

  it('returns undefined when inputs are unknown', () => {
    expect(computePressure(undefined, 100_000)).toBeUndefined()
    expect(computePressure(1000, undefined)).toBeUndefined()
    expect(computePressure(1000, 0)).toBeUndefined()
  })
})

describe('pressure state', () => {
  it('advises once per soft crossing with hysteresis', () => {
    const state = createPressureState()
    expect(state.evaluate(0.75, 'step').kind).toBe('advise')
    expect(state.evaluate(0.78, 'step').kind).toBe('none') // already advised
    expect(state.evaluate(0.6, 'step').kind).toBe('none') // fell below: rearm
    expect(state.evaluate(0.8, 'step').kind).toBe('advise') // new crossing
  })

  it('forces only at turn boundaries', () => {
    const state = createPressureState()
    expect(state.evaluate(0.9, 'step').kind).toBe('advise') // mid-turn: advise
    expect(state.evaluate(0.91, 'turn').kind).toBe('force') // boundary: force
    expect(state.evaluate(0.92, 'turn').kind).toBe('none') // force once
  })

  it('resets after compaction', () => {
    const state = createPressureState()
    state.evaluate(0.9, 'turn')
    state.reset()
    expect(state.evaluate(0.91, 'turn').kind).toBe('force')
  })

  it('never fires when disabled or unknown', () => {
    const disabled = createPressureState({ enabled: false })
    expect(disabled.evaluate(0.95, 'turn').kind).toBe('none')
    const state = createPressureState()
    expect(state.evaluate(undefined, 'turn').kind).toBe('none')
  })

  it('honors custom thresholds', () => {
    const state = createPressureState({ softThreshold: 0.5, hardThreshold: 0.6 })
    expect(state.evaluate(0.55, 'turn').kind).toBe('advise')
    expect(state.evaluate(0.65, 'turn').kind).toBe('force')
  })
})

describe('templates', () => {
  it('advisory carries the percent and the tool name', () => {
    const text = renderAdvisory(0.74)
    expect(text).toContain('74%')
    expect(text).toContain('compact_context')
  })

  it('resume template instructs continuation', () => {
    expect(RESUME_AFTER_COMPACTION).toContain('Resume the task')
  })
})

describe('context-guard plugin', () => {
  function harness(pressure = 0.5, options = {}) {
    const handlers = {}, services = {}, registered = [], injected = [], followups = [], compactions = [], audits = [], warns = []
    const settings = { enabled: true, softThreshold: 0.72, hardThreshold: 0.88 }
    let tokens = pressure * 100000, publishing = false, phase = 'running'
    const turnAbort = new AbortController(), maintenanceAbort = new AbortController()
    let definition, trackerState
    const projections = options.projections ?? {}
    const events = [], batches = [], reads = []
    const contents = (message) => message.content.filter(block => block.type === 'text').map(block => block.text).join('')
    const price = (message) => 4 + Math.ceil(contents(message).length / 4)
    const session = {
      id: 's1', seq: 10, firstLiveSeq: 10, header: options.masking ? { id: 's1', createdAt: 1 } : { cwd: '/workspace' },
      surface: { replaceGeneration: 0, contentGeneration: 0, nodes: [] },
      requestContext: () => ({ provider: 'mock', model: 'test', contextWindow: 100000 }),
      snapshotEvents: () => [],
      deriveEventMessage: event => event.data.message,
      get currentBatchPublication() { return publishing ? events.at(-1) : undefined },
      append(batch) {
        if (!options.masking || !Array.isArray(batch) || publishing) throw new Error('non-batch or reentrant append')
        if (options.rejectBatch) throw new Error('fixture rejects complete batch')
        batches.push(batch)
        const committed = batch.map(([type, data, envelope]) => publish(type, data, envelope))
        for (const [i, [type, data]] of batch.entries()) if (type === 'compaction/prune') {
          tokens -= data.shadowedTokenCount - price(batch[i + 1][1].message)
        }
        return committed
      },
    }
    const agent = {
      id: 's1', session, get status() { return phase === 'maintenance' ? 'idle' : phase },
      inject(message) { if (publishing) throw new Error('append reentry'); injected.push(message) },
      followup(message) { if (publishing) throw new Error('append reentry'); followups.push(message) },
      runMaintenance(job) {
        if (phase !== 'idle') throw Object.assign(new Error('not idle'), { code: 'busy' })
        phase = 'maintenance'
        return Promise.resolve(job(maintenanceAbort.signal)).finally(() => { phase = 'idle' })
      },
    }
    const agents = new Map([[agent.id, agent]])
    const ctx = {
      reflect: { provide: (key, value) => { services[key] = value } },
      get: (key) => key === 'weirSettings' ? { get: () => settings } : services[key],
      tools: { register: (tool) => registered.push(tool), get: name => registered.find(tool => tool.name === name) },
      agents: { get: (id) => agents.get(id) },
      tokenMeter: { estimateMessage: price, measure: () => ({ totalTokens: tokens }) }, llm: {},
      sessionProjections: {
        async register(unit) {
          definition = unit
          trackerState = events.reduce(unit.apply, unit.init(session.header, 0))
          return { stateOf: (current) => { expect(current).toBe(session); return trackerState } }
        },
        snapshot(current, keys) {
          expect(current).toBe(session)
          return { values: Object.fromEntries(keys.filter(key => Object.hasOwn(projections, key)).map(key => [key, projections[key]])) }
        },
      },
      compaction: { compactNow(agentCtx, signal, sourceCommandId) {
        compactions.push({ agentCtx, signal, phase, publishing })
        if (options.error) return Promise.reject(options.error)
        return agentCtx.runMaintenance(async () => options.run ? options.run(sourceCommandId) : ('result' in options ? options.result : nativeCheckpoint({ session, event }, { turn: null, sourceCommandId })))
      } },
      emit: (_type, record) => audits.push(record.data),
      on: (event, handler) => { handlers[event] = handler },
      logger: { warn: (text) => warns.push(text) },
    }
    const mounted = apply(ctx, {})
    services.sessionQuery = options.masking && {
      async observeSession(id, { signal, projectionMode }) {
        assert.equal(id, session.id)
        assert.equal(projectionMode, 'none')
        const lease = { source: 'live', header: session.header, cursor: session.seq - 1,
          events: Object.fromEntries(events.map(event => [event.seq, event])), [Symbol.dispose]() {} }
        reads.push(lease.cursor)
        return options.observe ? options.observe(lease, signal) : lease
      },
    }
    function publish(type, data = {}, envelope = {}) {
      const committed = { type, data, seq: session.seq++, ...envelope }
      events.push(committed)
      if (envelope.surfaceOp === 'append') session.surface.nodes.push(committed.seq)
      if (envelope.surfaceOp?.op === 'replace' && type === 'tool/result') {
        session.surface.nodes.splice(session.surface.nodes.indexOf(envelope.surfaceOp.startSeq), 1, committed.seq)
        session.surface.replaceGeneration++; session.surface.contentGeneration++
      }
      if (definition) trackerState = definition.apply(trackerState, committed)
      publishing = true
      try { handlers['session/event'](session, committed) } finally { publishing = false }
      return committed
    }
    const event = async (type, data = {}, envelope = {}) => { await mounted; return publish(type, data, envelope) }
    const stopping = () => handlers['agent/turn-stopping']?.({ agent, turn: 1, signal: turnAbort.signal })
    const idle = async () => {
      await mounted
      phase = 'idle'
      await handlers['agent/status']?.({ agent, status: 'idle' })
      await new Promise(resolve => setImmediate(resolve))
    }
    const preStep = async (messages = [], next = async () => ({ kind: 'enter', messages })) => {
      await mounted
      return handlers['agent/pre-step']?.({ agent, turn: 2, step: 1, messages, signal: turnAbort.signal }, next)
    }
    return { ctx, handlers, services, settings, injected, followups, compactions, audits, warns, session, agent, agents, mounted, event, stopping, idle, preStep, turnAbort, maintenanceAbort,
      batches, reads, events, registered, publish,
      trackerDefinition: () => definition,
      tokens: (value) => { tokens = value },
      request: async (args = {}) => {
        await mounted
        return registered.find((tool) => tool.name === 'compact_context').execute(args, { agent, signal: turnAbort.signal, concludeTurn() {} })
      },
    }
  }

  async function nativeCheckpoint(h, { id = 'native', turn = 2, sourceCommandId, error, checkpoint = true } = {}) {
    const start = h.session.seq
    await h.event('user/message', { source: { kind: 'user' } }, { surfaceOp: 'append' })
    const lifecycle = { compactionId: id, turn, ...(sourceCommandId ? { sourceCommandId } : {}) }
    const startSeq = h.session.seq
    await h.event('compaction/start', lifecycle)
    const summarySeq = h.session.seq
    await h.event('compaction/summary', { ...lifecycle, summary: [{ type: 'text', text: 'summary' }], shadowedRange: { start, end: start } })
    if (checkpoint) {
      h.session.surface.replaceGeneration++
      await h.event('user/message', { source: { ...lifecycle, kind: 'compact-checkpoint' } },
        { surfaceOp: { op: 'replace', startSeq: start, endSeq: start }, sourceEventSeqs: [startSeq, summarySeq, start] })
    }
    const endSeq = h.session.seq
    await h.event('compaction/end', { ...lifecycle, ...(error ? { error } : {}) })
    return { compactionId: id, summarySeq, endSeq, ...(sourceCommandId ? { sourceCommandId } : {}) }
  }

  const allText = (step) => step.messages.flatMap(message => message.content ?? []).map(block => block.text).join('\n')

  it('adds a native automatic card to the same pre-step once, with only corroborated orchestration', async () => {
    const identities = ['running', 'blocked', 'conflict', 'cold-unknown', 'foreign-child', 'settled', 'duplicate', 'duplicate']
    const catalog = identities.map(id => ({ id, createdAt: 42, label: `catalog ${id}`, mode: 'continuable' }))
    const h = harness(0.5, { projections: { subagentCatalog: catalog } })
    for (const [id, parentSession] of [['running', 's1'], ['conflict', 's1'], ['foreign-child', 'other'], ['settled', 's1'], ['duplicate', 's1'], ['no-catalog', 's1']]) {
      h.agents.set(id, { id, session: { id, header: { origin: 'subagent', parentSession, createdAt: 42 } }, status: 'running' })
    }
    h.services.weirSupervisionEvidence = { childStatusFor(agent, id) {
      expect(agent).toBe(h.agent)
      return ({ blocked: 'blocked', conflict: 'blocked', 'foreign-child': 'blocked', settled: 'completed' })[id]
    } }
    const passed = { id: 'pass', ownerSession: 's1', state: 'landable', scope: ['src/**'], branch: 'weir/pass', currentBranch: 'weir/pass', currentTree: 'tree-1', dirty: false, landableTree: 'tree-1', check: { enabled: true, tree: 'tree-1', finishedAt: 1 } }
    h.services.weirWorktreeLanes = { handoffEvidence(session) {
      expect(session).toBe(h.session)
      return [passed, { ...passed, id: 'stale-lane', currentTree: 'tree-2' }, { ...passed, id: 'foreign-lane', ownerSession: 'other' }]
    } }
    await nativeCheckpoint(h)
    const step = await h.preStep()
    expect(step.messages).toHaveLength(1)
    expect(step.messages[0].role).toBe('user')
    const text = allText(step)
    for (const fragment of ['Structured Handoff Card', 'Verification:', '"pass": recorded passed', '"stale-lane": landable', '"running": running', '"blocked": blocked', 'catalog blocked']) expect(text).toContain(fragment)
    for (const absent of ['"stale-lane": recorded', 'foreign-lane', 'conflict', 'cold-unknown', 'foreign-child', 'settled', 'duplicate', 'no-catalog', 'Model handoff']) expect(text.includes(absent)).toBe(false)
    expect((await h.preStep()).messages).toHaveLength(0)
    expect(h.followups).toHaveLength(0)
    expect(h.injected).toHaveLength(0)
    expect(h.compactions).toHaveLength(0)
  })

  it('does not deliver from failed, incomplete, or pre-lifecycle native evidence', async () => {
    const h = harness()
    await nativeCheckpoint(h, { checkpoint: false })
    await nativeCheckpoint(h, { id: 'failed', error: ['commit failed'] })
    expect((await h.preStep()).messages).toHaveLength(0)
    await nativeCheckpoint(h, { id: 'restored' })
    h.session.firstLiveSeq = h.session.seq
    await h.mounted.then(dispose => dispose())
    await apply(h.ctx, {})
    expect((await h.preStep()).messages).toHaveLength(0)
  })

  it('coalesced native completion reaching idle wakes once with its matching handoff', async () => {
    const h = harness()
    await h.request({ goal: 'idle-coalesced goal' })
    await nativeCheckpoint(h)
    await h.event('turn/end', { reason: { kind: 'completed' } })
    await h.idle(); await h.idle()
    expect(h.followups).toHaveLength(1)
    expect(h.followups[0].content[0].text).toContain('idle-coalesced goal')
    expect(h.compactions).toHaveLength(0)
    expect((await h.preStep()).messages).toHaveLength(0)
  })

  it('does not deliver a manual card when Stop or genuine input wins during the evidence read', async () => {
    for (const cause of ['stop', 'input']) {
      const h = harness(0.5, { run: sourceCommandId => nativeCheckpoint(h, { turn: null, sourceCommandId }) })
      const reading = Promise.withResolvers(), release = Promise.withResolvers()
      h.services.weirWorktreeLanes = { handoffEvidence() { reading.resolve(); return release.promise } }
      await h.request({ goal: 'stale private goal' })
      await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
      await reading.promise
      if (cause === 'stop') h.maintenanceAbort.abort({ kind: 'user' })
      else h.handlers['agent/inbox/inserted']({ agent: h.agent, message: { source: { kind: 'user' } } })
      release.resolve([])
      await h.idle()
      expect(h.followups).toHaveLength(0)
      expect(h.injected).toHaveLength(0)
      expect(allText(await h.preStep([{ source: { kind: 'user' } }])).includes('stale private goal')).toBe(false)
    }
  })

  it('drops an abandoned request payload before any later independent checkpoint', async () => {
    for (const options of [{ result: null }, { error: { code: 'busy' } }, { error: { code: 'commit' } }]) {
      const h = harness(0.5, options)
      expect((await h.request({ decisions: 'old model text' })).queued).toBe(true)
      await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
      await nativeCheckpoint(h)
      const text = allText(await h.preStep())
      expect(text).toContain('Structured Handoff Card')
      expect(text.includes('old model text')).toBe(false)
      expect(h.followups).toHaveLength(0)
    }
  })

  it('suppresses a card superseded by a newer checkpoint while evidence is in flight', async () => {
    const h = harness()
    const reading = Promise.withResolvers(), release = Promise.withResolvers()
    h.services.weirWorktreeLanes = { handoffEvidence() { reading.resolve(); return release.promise } }
    await nativeCheckpoint(h)
    const step = h.preStep()
    await reading.promise
    await nativeCheckpoint(h, { id: 'newer' })
    release.resolve([])
    expect((await step).messages).toHaveLength(0)
    expect(allText(await h.preStep())).toContain('Structured Handoff Card')
    expect((await h.preStep()).messages).toHaveLength(0)
  })

  it('does not reoffer an automatic card when cancellation wins the pre-step waterfall', async () => {
    const h = harness()
    await nativeCheckpoint(h)
    expect((await h.preStep([], async () => {
      h.turnAbort.abort({ kind: 'user' })
      return { kind: 'enter', messages: [] }
    })).messages).toHaveLength(0)
    const step = await h.handlers['agent/pre-step']({ agent: h.agent, messages: [], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    expect(step.messages).toHaveLength(0)
  })

  it('blocks an already queued wake before maintenance and refuses invalid fields', async () => {
    const h = harness()
    expect((await h.request({ goal: 42 })).queued).toBe(false)
    expect(h.audits).toHaveLength(0)
    await h.request({ goal: 'do not reuse' })
    h.agent.inbox = { nextTurn: [{ source: { kind: 'user' } }] }
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    expect(h.compactions).toHaveLength(0)
    expect(h.followups).toHaveLength(0)
    expect(allText(await h.preStep([{ source: { kind: 'user' } }]))).toContain('Another wake was already queued')
  })

  it('does not treat a nominal successful manual result without the matching checkpoint as a handoff', async () => {
    const h = harness(0.5, { run: sourceCommandId => ({ sourceCommandId, compactionId: 'uncommitted', summarySeq: 12, endSeq: 14 }) })
    await h.request({ goal: 'uncommitted goal' })
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    expect(h.audits.some(a => a.kind === 'failed')).toBe(true)
    expect(h.followups).toHaveLength(0)
    expect(allText(await h.preStep()).includes('uncommitted goal')).toBe(false)
  })
  it('delivers one native card after manual compaction with bounded request fields and host evidence', async () => {
    const listCalls = []
    const h = harness(0.5, { projections: {
      todos: [
        { content: 'keep migrating', status: 'in_progress' },
        { content: 'compare checkpoint', status: 'pending' },
        { content: 'finished setup', status: 'completed' },
      ],
    } })
    h.services.weirBlackboard = { list: ({ agent }) => {
      listCalls.push(agent.session)
      return { entries: [
        { key: 'migration-fact', entryType: 'map', summary: 'mapping evidence', updatedAt: 12, content: 'SECRET BODY' },
        { key: 'outdated', entryType: 'map', summary: 'old fact', updatedAt: 20, supersededBy: ['migration-fact'] },
      ] }
    } }
    const accepted = await h.request({ goal: '迁移完成', next_step: 'n'.repeat(301), decisions: 'd'.repeat(601) })
    expect(accepted.queued).toBe(true)
    expect(accepted.text).toContain('迁移完成')
    expect(accepted.text).toContain('n'.repeat(300))
    expect(accepted.text.includes('n'.repeat(301))).toBe(false)
    expect(accepted.text.includes('d'.repeat(601))).toBe(false)
    await h.event('tool/call', { name: 'write', callId: 'write1', arguments: '{"file_path":"migrate.js"}', turn: 1, step: 1 })
    await h.event('tool/result', { message: { toolCallId: 'write1', content: [] }, meta: { operation: 'create', path: '/workspace/migrate.js', diffs: [{}] }, turn: 1, step: 1 }, { surfaceOp: 'append' })
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    expect(h.followups).toHaveLength(1)
    const message = h.followups[0]
    const text = message.content[0].text
    for (const fragment of ['Structured Handoff Card', 'Resume the task from the compaction summary', 'migrate.js', 'migration-fact', 'mapping evidence', '迁移完成', 'n'.repeat(300), 'd'.repeat(600)]) expect(text).toContain(fragment)
    expect(text.split('\n\n')).toContain('Todos:\n- in_progress: "keep migrating"\n- pending: "compare checkpoint"')
    for (const absent of ['Verification:', 'UNVERIFIED', 'outdated', 'SECRET BODY', 'finished setup']) expect(text.includes(absent)).toBe(false)
    expect(text.length <= 6000).toBe(true)
    expect(listCalls).toEqual([h.session])
    expect(h.trackerDefinition().key).toBe('weirContextTrackerV3')
    expect(typeof h.trackerDefinition().wire.view).toBe('function')
  })

  it('omits todos when DSH has no current projection, even after an earlier todo write', async () => {
    for (const projections of [{ todos: null }, {}]) {
      const h = harness(0.5, { projections })
      await h.event('todo/write', { todos: [{ content: 'stale todo', status: 'pending' }] })
      await h.event('turn/start', { turn: 2 })
      await nativeCheckpoint(h)
      const text = allText(await h.preStep())
      expect(text).toContain('Structured Handoff Card')
      expect(text.includes('Todos:')).toBe(false)
      expect(text.includes('stale todo')).toBe(false)
    }
  })

  it('does not attempt manual compaction inside the turn/end publication', async () => {
    const h = harness()
    const result = await h.request()
    expect(result.queued).toBe(true)
    expect(h.compactions).toHaveLength(0)
    await h.event('turn/end', { reason: { kind: 'completed' } })
    expect(h.compactions).toHaveLength(0)
    await h.idle()
    expect(h.compactions).toHaveLength(1)
    expect(h.compactions[0].publishing).toBe(false)
    expect(h.followups).toHaveLength(1)
    expect(h.followups[0].role).toBe('user')
    expect(h.followups[0].source.kind).toBe('weir-context-guard')
  })

  it('coalesces model and hard requests and resumes at most once', async () => {
    const h = harness(0.95)
    const first = await h.request(), second = await h.request()
    expect(typeof first.requestId).toBe('string')
    expect(second.requestId).toBe(first.requestId)
    await h.stopping()
    await h.event('turn/end', { reason: { kind: 'completed' } })
    await h.idle(); await h.idle()
    expect(h.compactions).toHaveLength(1)
    expect(h.followups).toHaveLength(1)
    expect(h.compactions[0].agentCtx.options).toEqual({ provider: 'mock', model: 'test' })
    await h.stopping(); await h.idle()
    expect(h.compactions).toHaveLength(1) // summary did not lower measured pressure
  })

  for (const error of [{ code: 'busy', message: 'no waking queued work' }, { message: 'already active' }]) {
    it(`busy becomes blocked without retry or idle-Stop wake: ${JSON.stringify(error)}`, async () => {
      const h = harness(0.95, { error })
      await h.request(); await h.stopping(); await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
      expect(h.audits.some((a) => a.kind === 'blocked')).toBe(true)
      expect(h.services.weirCompactionCoordinator.blocksContinuation(h.agent)).toBe(true)
      await h.idle(); await h.stopping(); await h.idle()
      expect(h.compactions).toHaveLength(1)
      expect(h.followups).toHaveLength(0)
      expect(h.warns).toHaveLength(0)
      await h.preStep([{ source: { kind: 'jobs' } }])
      expect(h.services.weirCompactionCoordinator.blocksContinuation(h.agent)).toBe(true)
      const next = await h.preStep([{ role: 'user', source: { kind: 'user' }, content: [] }])
      expect(next.messages.some((m) => m.content?.some((b) => b.text?.includes('blocked')))).toBe(true)
      expect(h.services.weirCompactionCoordinator.blocksContinuation(h.agent)).toBe(false)
      expect(h.followups).toHaveLength(0)
    })
  }

  it('a competing next turn blocks the queued request instead of attempting late', async () => {
    const h = harness()
    await h.request(); await h.event('turn/end', { reason: { kind: 'completed' } })
    await h.event('turn/start', { turn: 2 }); await h.idle()
    expect(h.compactions).toHaveLength(0)
    expect(h.services.weirCompactionCoordinator.blocksContinuation(h.agent)).toBe(true)
  })

  for (const result of [null, undefined]) {
    it(`does not claim a summary for ${result}`, async () => {
      const h = harness(0.95, { result })
      await h.request(); await h.stopping(); await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
      expect(h.followups).toHaveLength(0)
      expect(h.audits.some((a) => a.kind === 'noop')).toBe(true)
      await h.stopping(); await h.idle()
      expect(h.compactions).toHaveLength(1)
    })
  }

  it('structured commit failure remains failed and uncertain, never busy', async () => {
    const h = harness(0.5, { error: { code: 'commit', message: 'active commit failed' } })
    await h.request(); await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle(); await h.idle()
    expect(h.compactions).toHaveLength(1)
    expect(h.followups).toHaveLength(0)
    expect(h.audits.some((a) => a.kind === 'failed' && a.uncertain === true)).toBe(true)
  })

  it('observable turn cancellation suppresses pending work', async () => {
    const h = harness()
    await h.request()
    h.turnAbort.abort({ kind: 'user' })
    await h.event('turn/end', { reason: { kind: 'aborted', reason: { kind: 'user' } } }); await h.idle()
    expect(h.compactions).toHaveLength(0)
    expect(h.followups).toHaveLength(0)
  })

  it('maintenance cancellation suppresses a late successful result', async () => {
    let resolve
    const h = harness(0.5, { run: () => new Promise((done) => { resolve = done }) })
    await h.request(); await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    h.maintenanceAbort.abort({ kind: 'user' })
    resolve({ summarySeq: 12, compactionId: 'c1' }); await h.idle()
    expect(h.followups).toHaveLength(0)
  })

  it('live disabling invalidates an accepted request before idle', async () => {
    const h = harness()
    await h.request(); h.settings.enabled = false
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    expect(h.compactions).toHaveLength(0)
    expect((await h.request()).queued).toBe(false)
  })

  it('coalesces a verified native summary and replacement without manual compaction', async () => {
    const h = harness()
    await h.request({ goal: 'coalesced goal' })
    await nativeCheckpoint(h)
    const step = await h.preStep()
    expect(step.messages.some((m) => m.content?.some((b) => b.text?.includes('Resume the task')))).toBe(true)
    expect(allText(step)).toContain('coalesced goal')
    expect((await h.preStep()).messages).toHaveLength(0)
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    expect(h.compactions).toHaveLength(0)
    expect(h.followups).toHaveLength(0)
  })

  it('summary without a committed replacement does not count as native success', async () => {
    const h = harness()
    await h.request()
    await h.event('compaction/start', { compactionId: 'native' })
    await h.event('compaction/summary', { compactionId: 'native' })
    await h.event('compaction/end', { compactionId: 'native', error: ['commit failed'] })
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    expect(h.compactions).toHaveLength(1)
  })

  it('cold queued evidence blocks without inventing a queue or a summary', async () => {
    const h = harness()
    h.session.snapshotEvents = () => [
      { seq: 1, type: 'tool/call', data: { name: 'compact_context', callId: 'old' } },
      { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'old', content: [{ type: 'text', text: 'Compaction request old queued, not completed.' }] } } },
    ]
    await h.mounted
    await h.handlers['agent/created']?.({ agent: h.agent, source: 'resume' })
    expect(h.services.weirCompactionCoordinator.blocksContinuation(h.agent)).toBe(true)
    await h.idle()
    expect(h.compactions).toHaveLength(0)
    const step = await h.preStep([{ source: { kind: 'user' }, content: [] }])
    expect(step.messages.some((m) => m.content?.some((b) => b.text?.includes('unconfirmed')))).toBe(true)
  })

  it('rejects a stale asynchronous route measurement after settings change', async () => {
    const h = harness(0.95)
    let resolve
    h.session.requestContext = () => ({ provider: 'mock', model: 'unknown' })
    h.ctx.llm.resolveModelInfo = () => new Promise((done) => { resolve = done })
    await h.mounted
    const measurement = h.stopping()
    h.settings.hardThreshold = 0.99
    resolve({ context: { contextWindow: 100000 } })
    await measurement
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    expect(h.compactions).toHaveLength(0)
  })

  it('publishes a stopping-boundary soft advisory exactly once when no request is pending', async () => {
    const h = harness(0.75)
    await h.stopping(); await h.stopping()
    expect(h.injected).toHaveLength(1)
    expect(h.injected[0].content[0].text).toContain('75%')
    await h.request(); await h.stopping()
    expect(h.injected).toHaveLength(1)
  })

  it('a wake entering after maintenance receives a non-waking resume, not another turn', async () => {
    const h = harness()
    const compact = h.ctx.compaction.compactNow
    h.ctx.compaction.compactNow = (...args) => compact(...args).then((result) => {
      Object.defineProperty(h.agent, 'status', { value: 'running' })
      return result
    })
    await h.request(); await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    expect(h.followups).toHaveLength(0)
    expect(h.injected).toHaveLength(1)
  })

  it('live thresholds affect the next stopping decision', async () => {
    const h = harness(0.65)
    await h.stopping(); expect(h.compactions).toHaveLength(0)
    h.settings.softThreshold = 0.5; h.settings.hardThreshold = 0.6
    await h.stopping(); await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    expect(h.compactions).toHaveLength(1)
  })

  describe('native observation masking', () => {
    const maskingOptions = { observationMaskingEnabled: true, maskMinReclaimTokens: 2000 }
    async function prepare(h) {
      const result = async (name, args, text, meta, extra = []) => {
        const callId = `call-${h.session.seq}`
        const position = { turn: 1, step: 1 }
        const call = await h.event('tool/call', { ...position, name, callId, arguments: JSON.stringify(args) })
        return h.event('tool/result', { ...position, message: { id: callId, role: 'tool', toolCallId: callId,
          source: { kind: 'tool', callId }, content: [{ type: 'text', text }, ...extra] }, ...(meta && { meta }) },
        { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
      }
      await h.event('step/start', { turn: 1, step: 1 })
      const old = await result('read', { file_path: '/repo/a.js' }, 'stale'.repeat(1600))
      await result('hash_edit', { file_path: '/repo/a.js' }, 'mutation stays')
      const anchor = await result('read', { file_path: '/repo/b.js' }, '3#ZQ| real anchor\n'.repeat(450))
      const shell = await result('bash', { command: 'ls # secret-command' }, 'stdout\n'.repeat(1000), { cwd: '/repo' })
      const failure = await result('bash', { command: 'ls missing' }, 'error\n'.repeat(1200) + '\n[exit code: 2]')
      const rich = await result('web_fetch', {}, 'text with image\n'.repeat(1000), undefined, [{ type: 'image', attachment: { attachmentId: 'img' } }])
      await h.event('step/end', { turn: 1, step: 1 })
      for (let turn = 2; turn <= 7; turn++) {
        await h.event('step/start', { turn, step: 1 }); await h.event('step/end', { turn, step: 1 })
      }
      return { old, shell, anchor, failure, rich }
    }

    it('checkNoSideEffects: default-off then live opt-in commits one priced batch and offers exact readback', async () => {
      const h = harness(0.60, { masking: true })
      const { old, shell, anchor, failure, rich } = await prepare(h)
      const beforeEnable = h.session.seq
      await h.preStep()
      assert.deepEqual([h.batches.length, h.reads.length, h.audits.length], [0, 0, 0])
      const status = () => readStatusProbe('contextGuard', { agent: h.agent })
      assert.deepEqual(status().masking, { enabled: false, batchCount: 0, maskedCount: 0, activeMaskedCount: 0, totalShadowedTokens: 0, totalReclaimedTokens: 0 })
      assert.equal(h.session.seq, beforeEnable)
      h.tokens(74000)
      const before = h.ctx.tokenMeter.measure(h.session).totalTokens
      Object.assign(h.settings, maskingOptions)
      const decision = await h.preStep()
      assert.deepEqual(decision.messages, [], 'pressure advice sees the lower post-mask reading')
      assert.equal(h.batches.length, 1)
      assert.equal(h.session.seq, beforeEnable + 4)
      const batch = h.batches[0]
      assert.deepEqual(batch.map(([type]) => type), ['compaction/prune', 'tool/result', 'compaction/prune', 'tool/result'])
      for (const [i, original] of [old, shell].entries()) {
        const [, prune] = batch[i * 2], [, replacement, intent] = batch[i * 2 + 1]
        assert.deepEqual(prune, { shadowedRange: { start: original.seq, end: original.seq }, shadowedSeqs: [original.seq],
          shadowedTokenCount: h.ctx.tokenMeter.estimateMessage(original.data.message) })
        assert.deepEqual(intent, { surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq] })
        assert.deepEqual({ ...replacement, message: { ...replacement.message, content: original.data.message.content } }, original.data)
        assert.match(replacement.message.content[0].text, new RegExp(`"seq":${original.seq}`))
        assert.doesNotMatch(replacement.message.content[0].text, /secret-command/)
      }
      assert.ok([anchor, failure, rich].every(event => h.session.surface.nodes.includes(event.seq)))
      assert.match(anchor.data.message.content[0].text, /3#ZQ\| real anchor/)
      const reclaimed = before - h.ctx.tokenMeter.measure(h.session).totalTokens
      assert.ok(reclaimed > 3000)
      assert.deepEqual(h.audits, [{ maskedCount: 2, estimatedReclaimedTokens: reclaimed }])
      const summary = status().masking
      assert.deepEqual(summary, { enabled: true, batchCount: 1, maskedCount: 2, activeMaskedCount: 2, totalShadowedTokens: 3758, totalReclaimedTokens: 3692 })
      await h.stopping()
      assert.equal(h.batches.length, 1)
      const reread = h.registered.find(tool => tool.name === 'reread_observation')
      const exec = { agent: h.agent, signal: h.turnAbort.signal }
      h.settings.observationMaskingEnabled = false // Active pointers still work.
      assert.deepEqual(status().masking, { ...summary, enabled: false })
      assert.deepEqual(await reread.execute({ seq: shell.seq }, exec), { content: shell.data.message.content })
      await assert.rejects(reread.execute({ seq: anchor.seq }, exec), /not a masked observation/i)
      await assert.rejects(reread.execute({ seq: shell.seq }, { ...exec, agent: { ...h.agent } }), /owning session/i)
    })

    it('does not observe below the effective watermark and does not commit below the batch floor', async () => {
      const h = harness(0.47, { masking: true })
      await prepare(h)
      Object.assign(h.settings, maskingOptions, { softThreshold: 0.60, maskTriggerThreshold: 0.90, maskMinReclaimTokens: 10000 })
      await h.stopping()
      assert.equal(h.reads.length, 0)
      h.tokens(48000) // Exactly soft - 0.12, not the configured 0.90.
      await h.stopping()
      assert.equal(h.reads.length, 1)
      assert.equal(h.batches.length, 0)
      h.settings.maskMinReclaimTokens = 2000
      await h.stopping()
      assert.equal(h.batches.length, 1)
      await h.stopping()
      assert.equal(h.reads.length, 2, 'post-mask pressure crossed below the trigger')
    })

    for (const outcome of ['foreign observation', 'missing original', 'stale surface', 'abort', 'disabled', 'hidden reader',
      'pending compaction', 'active native compaction', 'rejected append', 'publication reentry']) {
      it(`fails closed: ${outcome}`, async () => {
        const h = harness(0.60, { masking: true, rejectBatch: outcome === 'rejected append', async observe(lease) {
          if (outcome === 'foreign observation') return { ...lease, header: { ...lease.header } }
          if (outcome === 'missing original') lease.events = {}
          if (outcome === 'stale surface') h.session.surface.contentGeneration++
          if (outcome === 'abort') h.turnAbort.abort()
          if (outcome === 'disabled') h.settings.observationMaskingEnabled = false
          return lease
        } })
        await prepare(h)
        Object.assign(h.settings, maskingOptions)
        if (outcome === 'hidden reader') h.ctx.tools.get = () => undefined
        if (outcome === 'pending compaction') await h.request()
        if (outcome === 'active native compaction') await h.event('compaction/start', { compactionId: 'active', turn: 2 })
        if (outcome === 'publication reentry') Object.defineProperty(h.session, 'currentBatchPublication', { value: h.events.at(-1) })
        const revision = h.session.seq
        await h.preStep()
        assert.equal(h.session.seq, revision)
        assert.equal(h.batches.length, 0)
        assert.ok(!h.audits.some(record => 'maskedCount' in record))
        if (['hidden reader', 'pending compaction', 'active native compaction', 'publication reentry'].includes(outcome)) assert.equal(h.reads.length, 0)
      })
    }
  })
})
