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
    const events = [], batches = [], reads = [], released = [], measurements = [], appendAttempts = []
    const toolOptions = new Map()
    const settingsListeners = new Set()
    const weirSettings = { get: () => settings, onChange(callback) {
      settingsListeners.add(callback)
      return () => settingsListeners.delete(callback)
    } }
    const publishSettings = updates => {
      Object.assign(settings, updates)
      for (const listener of settingsListeners) listener()
    }
    let route = { provider: 'mock', model: 'test', contextWindow: options.window ?? 100000 }, header
    const contents = (message) => message.content.filter(block => block.type === 'text').map(block => block.text).join('')
    const price = (message) => 4 + Math.ceil(contents(message).length / 4)
    const session = options.shared?.session ?? {
      id: 's1', seq: 10, firstLiveSeq: 10, header: options.masking ? { id: 's1', createdAt: 1 } : { cwd: '/workspace' },
      surface: { replaceGeneration: 0, contentGeneration: 0, nodes: [] },
      requestContext: () => route,
      requestHeader: () => header,
      snapshotEvents: () => [],
      deriveEventMessage: event => options.project ? options.project(event) : event.data.message,
      get currentBatchPublication() { return publishing ? events.at(-1) : undefined },
      append(batch) {
        if (!options.masking || !Array.isArray(batch) || publishing) throw new Error('non-batch or reentrant append')
        appendAttempts.push(batch)
        if (options.rejectBatch) throw new Error('fixture rejects complete batch')
        batches.push(batch)
        const committed = batch.map(([type, data, envelope]) => publish(type, data, envelope))
        for (const [i, [type, data]] of batch.entries()) if (type === 'compaction/prune') {
          tokens -= data.shadowedTokenCount - price(batch[i + 1][1].message)
        }
        if (options.afterMask !== undefined) tokens = options.afterMask
        return committed
      },
    }
    const agent = options.shared?.agent ?? {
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
      get: (key) => key === 'weirSettings' ? weirSettings : services[key],
      inject(deps, effect) {
        assert.deepEqual(deps, ['weirSettings'])
        return effect({ weirSettings })
      },
      tools: {
        register: (tool, registration) => { registered.push(tool); toolOptions.set(tool.name, registration) },
        include: (registry) => {
          toolOptions.set('reread_observation', { when: ({ agent: target }) => Boolean(registry.get('reread_observation', target)) })
          const def = registry.get('reread_observation', agent)
          const proxy = { name: 'reread_observation', _registry: registry, execute: (args, exec) => {
            const current = registry.get('reread_observation', exec?.agent)
            if (!current) return Promise.reject(new Error('Tool "reread_observation" is not available for this session.'))
            return current.execute(args, exec)
          } }
          registered.push(def ?? proxy)
          return () => {}
        },
        get: (name, scope) => {
          const hit = registered.findLast(tool => tool.name === name)
          if (hit?._registry) return hit._registry.get(name, scope ?? agent)
          return hit
        },
      },
      agents: options.shared?.ctx.agents ?? { get: (id) => agents.get(id) },
      tokenMeter: { estimateMessage: price, measure(current) {
        assert.equal(current, session)
        measurements.push({ revision: session.seq, tokens })
        if (batches.length && options.failRemeasure) {
          options.failRemeasure = false
          throw new Error('fixture rejects observation after commit')
        }
        const nodes = session.surface.nodes.map(seq => {
          const event = events[seq - session.firstLiveSeq]
          const heuristicTokens = event?.data.message ? price(event.data.message) : 0
          return { seq, heuristicTokens, tokens: heuristicTokens + (event?.data.message?.content.some(block => block.type === 'image') ? 200 : 0) }
        })
        const measurement = { totalTokens: tokens, logRevision: session.seq, surfaceTokens: nodes.reduce((sum, node) => sum + node.tokens, 0), nodes }
        return options.measurement ? options.measurement(measurement) : measurement
      } }, llm: {},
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
          events: Object.fromEntries(events.map(event => [event.seq, event])), [Symbol.dispose]() { released.push(lease.cursor) } }
        reads.push(lease.cursor)
        return options.observe ? options.observe(lease, signal) : lease
      },
    }
    function publish(type, data = {}, envelope = {}) {
      const committed = { type, data, seq: session.seq++, ...envelope }
      events.push(committed)
      if (type === 'request/context') route = data
      if (type === 'request/header') header = data.header
      if (envelope.surfaceOp === 'append') session.surface.nodes.push(committed.seq)
      if (envelope.surfaceOp?.op === 'replace') {
        const start = session.surface.nodes.indexOf(envelope.surfaceOp.startSeq)
        const end = session.surface.nodes.indexOf(envelope.surfaceOp.endSeq)
        if (start >= 0 && end >= start) session.surface.nodes.splice(start, end - start + 1, committed.seq)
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
      publishSettings, toolOptions,
      batches, reads, released, measurements, appendAttempts, events, registered, publish,
      trackerDefinition: () => definition,
      tokens: (value) => { tokens = value },
      request: async (args = {}) => {
        await mounted
        return registered.find((tool) => tool.name === 'compact_context').execute(args, { agent, signal: turnAbort.signal, concludeTurn() {} })
      },
    }
  }

  it('accepts the exact Host mirror tool only for an empty or preset-free composition', async () => {
    const h = harness()
    const dispose = await h.mounted
    try {
      const read = () => readStatusProbe('contextGuard', { agent: h.agent, sessionId: h.session.id })
      const modules = []
      h.services.agentPresets = {
        composedPreset: () => 'weir', serviceFor: () => undefined,
        inspectCompositions: () => [{ id: 'weir', modules }],
      }
      assert.equal(read()?.compactionState, 'idle')
      modules.push({ moduleName: 'other' })
      assert.equal(read(), null)
      modules.pop()
      h.ctx.tools.get = () => ({ name: 'compact_context' })
      assert.equal(read(), null)
    } finally { dispose() }
  })
  for (const ownerFirst of [false, true]) {
    it(`reads pending from the retained coordinator (owner registered ${ownerFirst ? 'first' : 'last'})`, async () => {
      const first = harness()
      const second = harness(0.5, { shared: first })
      const [owner, other] = ownerFirst ? [first, second] : [second, first]
      const { agent, session } = first
      const target = { agent, session, sessionId: session.id }
      const read = overrides => readStatusProbe('contextGuard', { ...target, ...overrides })
      const dispose = await Promise.all([first.mounted, second.mounted])
      try {
        const registry = {
          composedPreset: () => 'weir-creative',
          serviceFor: (current, key) => current === agent ? owner.services[key] : undefined,
        }
        for (const mount of [owner, other]) mount.services.agentPresets = registry
        await owner.event('turn/start', { turn: 1 })
        await owner.event('user/message', { source: { kind: 'user' } }, { surfaceOp: 'append' })
        assert.equal((await owner.request()).queued, true)
        owner.ctx.tools.get = () => undefined
        assert.equal(read()?.compactionState, 'pending')
        assert.equal(read({ session: { ...session } }), null)
        assert.equal(read({ sessionId: 'other' }), null)
        registry.serviceFor = (_, key) => other.services[key]
        assert.equal(read()?.compactionState, 'idle')
        registry.serviceFor = () => undefined
        assert.equal(read(), null)
      } finally {
        for (const off of dispose) off()
      }
    })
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

  function timeline(h) {
    const task = { source: 'timeline', tree: 'tree-a', active: ['check'], pending: ['ship'], waiting: ['ship'], blocked: ['ask'] }
    const scope = { epoch: Symbol('scope'), valid: true, task }
    h.services.weirTaskExecution = { handoffFor: agent => agent === h.agent ? { ...scope } : null }
    return scope
  }

  it('native Todo handoff uses the execution cut, not the projection under a replaced source', async () => {
    const h = harness(0.5, { projections: { todos: [{ status: 'pending', content: 'obsolete' }] } })
    const scope = timeline(h)
    scope.task = { source: 'todo', todos: [{ status: 'in_progress', content: 'current' }, { status: 'pending', content: 'next' }] }
    await nativeCheckpoint(h)
    const card = allText(await h.preStep())
    assert.match(card, /Todos:\n- in_progress: "current"\n- pending: "next"/)
    assert.doesNotMatch(card, /obsolete|Timeline/)
    assert.deepEqual([h.followups, h.injected], [[], []])
  })

  it('ordinary conversation with no plan can compact without reading an old Todo', async () => {
    for (const registered of [true, false]) {
      const h = harness(0.5, { projections: { todos: [{ status: 'pending', content: 'obsolete' }] } })
      if (registered) timeline(h).task = null
      assert.equal((await h.request()).queued, true)
      await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
      assert.equal(h.followups.length, 1)
      assert.doesNotMatch(allText({ messages: h.followups }), /obsolete|Timeline|Todos:/)
    }
  })

  it('superseding input between acceptance and idle never becomes part of the old request', async () => {
    const h = harness()
    await h.request({ decisions: 'obsolete' })
    h.handlers['agent/inbox/inserted']({ agent: h.agent, message: { source: { kind: 'user' } } })
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    assert.deepEqual([h.compactions, h.followups], [[], []])
    assert.doesNotMatch(allText(await h.preStep([{ source: { kind: 'user' } }])), /obsolete/)
  })
  for (const route of ['manual', 'hard', 'native', 'coalesced']) {
    it(`${route} carries one current Timeline snapshot, never the superseded Todo`, async () => {
      let reads = 0
      const h = harness(route === 'hard' ? 0.95 : 0.5, { projections: {
        get todos() { reads++; return [{ status: 'pending', content: 'obsolete' }] },
      } })
      timeline(h)
      await h.mounted
      if (route === 'manual' || route === 'coalesced') assert.equal((await h.request({ goal: 'current' })).queued, true)
      if (route === 'hard') await h.stopping()
      if (route === 'native' || route === 'coalesced') await nativeCheckpoint(h)
      if (route !== 'native') {
        assert.equal(h.services.weirCompactionCoordinator.blocksContinuation(h.agent), true)
        await h.event('turn/end', { reason: { kind: 'completed' } })
        await h.idle(); await h.idle()
      }
      const step = await h.preStep()
      assert.equal(h.followups.length, route === 'native' ? 0 : 1)
      assert.equal(step.messages.length, route === 'native' ? 1 : 0)
      const text = allText({ messages: [...h.followups, ...step.messages] })
      assert.match(text, /tree: "tree-a"\n- active: "check"\n- waiting: "ship"\n- blocked: "ask"/)
      assert.doesNotMatch(text, /pending: "ship"|obsolete|Todos:/)
      assert.equal(reads, 0)
      assert.equal((await h.preStep()).messages.length, 0)
      assert.equal(h.injected.length, 0)
      assert.equal(h.compactions.length, ['manual', 'hard'].includes(route) ? 1 : 0)
    })
  }

  for (const route of ['manual', 'native', 'coalesced']) {
    for (const change of ['pause', 'switch', 'unload', 'input', 'stop', 'ABA']) {
      it(`${route}: ${change} during evidence collection consumes the old checkpoint without delivery`, async () => {
        const h = harness(), scope = timeline(h)
        const reading = Promise.withResolvers(), release = Promise.withResolvers()
        h.services.weirBlackboard = { list() { reading.resolve(); return release.promise } }
        if (route !== 'native') await h.request({ goal: 'superseded goal' })
        if (route !== 'manual') await nativeCheckpoint(h)
        if (route !== 'native') await h.event('turn/end', { reason: { kind: 'completed' } })
        const step = route === 'native' ? h.preStep() : h.idle()
        await reading.promise
        switch (change) {
          case 'pause': scope.valid = false; break
          case 'switch': scope.epoch = Symbol(); scope.task = { source: 'todo', todos: [{ status: 'pending', content: 'replacement' }] }; break
          case 'ABA': scope.epoch = Symbol(); break
          case 'unload': delete h.services.weirTaskExecution; break
          case 'input': h.handlers['agent/inbox/inserted']({ agent: h.agent, message: { source: { kind: 'user' } } }); break
          case 'stop': (route === 'native' ? h.turnAbort : h.maintenanceAbort).abort({ kind: 'user' }); break
        }
        release.resolve({ entries: [] })
        const result = await step
        if (result) assert.equal(result.messages.length, 0)
        await h.idle(); await h.idle()
        timeline(h)
        const later = await h.handlers['agent/pre-step']({ agent: h.agent, messages: [], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
        assert.doesNotMatch(allText(later), /Handoff Card|superseded goal|tree-a|replacement/)
        assert.deepEqual([h.followups, h.injected], [[], []])
      })
    }
  }

  it('refuses invalid scopes before acceptance and before maintenance, including same-ID remounts', async () => {
    const h = harness(), scope = timeline(h)
    scope.valid = false
    assert.equal((await h.request()).queued, false)
    scope.valid = true
    assert.equal((await h.request({ goal: 'not for another tree' })).queued, true)
    timeline(h)
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    assert.deepEqual([h.compactions, h.followups], [[], []])
  })

  it('checks the native generation before starting any optional evidence read', async () => {
    const h = harness(), scope = timeline(h)
    let reads = 0
    h.services.weirBlackboard = { list() { reads++ } }
    await nativeCheckpoint(h)
    scope.epoch = Symbol()
    assert.equal((await h.preStep()).messages.length, 0)
    assert.equal(reads, 0)
  })

  it('revalidates after rendering, not only before collecting host evidence', async () => {
    const h = harness(), scope = timeline(h)
    await h.request()
    Object.defineProperty(scope.task, 'tree', { get() { scope.valid = false; return 'revoked' } })
    await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    assert.equal(scope.valid, false)
    assert.deepEqual([h.followups, h.injected], [[], []])
  })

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
    const h = harness()
    const task = { source: 'todo', todos: [
      { content: 'keep migrating', status: 'in_progress' },
      { content: 'compare checkpoint', status: 'pending' },
      { content: 'finished setup', status: 'completed' },
    ] }
    const epoch = Symbol('todo')
    h.services.weirTaskExecution = { handoffFor: agent => ({ epoch, valid: agent === h.agent, task }) }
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

  it('exposes the live selector when DSH checks the model after a summary failure', async () => {
    const h = harness()
    const selected = { provider: 'mock', model: 'next' }
    h.agent.model = { current: () => selected }
    let fallback
    h.ctx.compaction.compactNow = agent => agent.runMaintenance(async () => {
      fallback = agent.model.current()
      throw new Error('summary provider unavailable')
    })
    await h.request(); await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
    assert.equal(fallback, selected)
    assert.ok(h.audits.some(a => a.kind === 'failed' && a.reason === 'summary provider unavailable'))
    assert.equal(h.followups.length, 0)
  })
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
    async function observation(h, position, name, args, text, meta, extra = []) {
      const callId = `call-${h.session.seq}`
      const call = await h.event('tool/call', { ...position, name, callId, arguments: JSON.stringify(args) })
      return h.event('tool/result', { ...position, message: { id: callId, role: 'tool', toolCallId: callId,
        source: { kind: 'tool', callId }, content: [{ type: 'text', text }, ...extra] }, ...(meta && { meta }) },
      { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
    }
    const route = { provider: 'mock', model: 'test', contextWindow: 1_000_000 }
    const zeroUsage = { inputTokens: 100, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 101 }
    async function actualStep(h, turn, { usage, initialize, onlyAttempt, interrupted } = {}) {
      const position = { turn, step: 1 }
      await h.event('turn/start', { turn })
      await h.event('step/start', position)
      if (initialize) {
        await h.event('request/header', { header: { config: route }, reason: 'initial', startsSeries: true })
        await h.event('request/context', route)
      }
      if (onlyAttempt) await h.event('assistant/attempt', position)
      else await h.event('assistant/message', { ...position, usage, interrupted, message: {
        id: `assistant-${turn}`, role: 'assistant', source: { kind: 'model', ...route }, content: [{ type: 'text', text: 'ok' }],
      } }, { surfaceOp: 'append' })
      await h.event('step/end', position)
      await h.event('turn/end', { turn, reason: { kind: onlyAttempt ? 'error' : 'completed' } })
    }
    async function prepare(h) {
      const result = (...args) => observation(h, { turn: 1, step: 1 }, ...args)
      await h.event('step/start', { turn: 1, step: 1 })
      const old = await result('read', { file_path: '/repo/a.js' }, 'stale'.repeat(1600))
      await result('hash_edit', { file_path: '/repo/a.js' }, 'mutation stays')
      const anchor = await result('read', { file_path: '/repo/b.js' }, 'real anchor\n'.repeat(150))
      const shell = await result('bash', { command: 'ls # secret-command' }, 'stdout\n'.repeat(999) + 'abc', { cwd: '/repo' }, [{ type: 'text', text: 'defg' }])
      const failure = await result('bash', { command: 'ls missing' }, 'error\n'.repeat(300) + '\n[exit code: 2]')
      const rich = await result('web_fetch', {}, 'text with image\n'.repeat(110), undefined, [{ type: 'image', attachment: { attachmentId: 'img' } }])
      await h.event('step/end', { turn: 1, step: 1 })
      for (let turn = 2; turn <= 7; turn++) {
        await h.event('step/start', { turn, step: 1 }); await h.event('step/end', { turn, step: 1 })
      }
      return { old, shell, anchor, failure, rich }
    }

    it('checkNoSideEffects: default-off then live opt-in commits one priced batch and offers exact readback', async () => {
      const h = harness(0.60, { masking: true, window: 1_000_000, afterMask: 51_000 })
      const { old, shell, anchor, failure, rich } = await prepare(h)
      const beforeEnable = h.session.seq
      const when = h.toolOptions.get('reread_observation').when
      assert.equal(when({ agent: h.agent, signal: h.turnAbort.signal }), false, 'no flagged candidates needs no async admission')
      await h.preStep()
      assert.deepEqual([h.batches.length, h.reads.length, h.audits.length], [0, 0, 0])
      const status = () => readStatusProbe('contextGuard', { agent: h.agent })
      assert.deepEqual(status().masking, { enabled: false, batchCount: 0, maskedCount: 0, activeMaskedCount: 0, totalShadowedTokens: 0, totalReclaimedTokens: 0 })
      assert.equal(h.session.seq, beforeEnable)
      h.tokens(50_000)
      const before = h.ctx.tokenMeter.measure(h.session)
      Object.assign(h.settings, maskingOptions)
      const decision = await h.preStep()
      assert.deepEqual(decision.messages, [])
      assert.deepEqual(h.measurements.slice(-2), [{ revision: beforeEnable, tokens: 50_000 }, { revision: beforeEnable + 4, tokens: 51_000 }])
      assert.equal(status().ratio, 0.051, 'use the post-commit measurement, not pre-commit pressure minus net reclaim')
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
      assert.match(anchor.data.message.content[0].text, /real anchor/)
      const actual = h.ctx.tokenMeter.measure(h.session)
      const reclaimed = before.surfaceTokens - actual.surfaceTokens
      assert.ok(reclaimed > 3000)
      assert.deepEqual(h.audits, [{ maskedCount: 2, estimatedReclaimedTokens: reclaimed,
        estimatedInvalidatedTokens: actual.surfaceTokens, cacheState: 'unknown', effectivePenaltyRatio: 25, reuseSteps: 30 }])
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
      await assert.rejects(reread.execute({ seq: shell.seq }, { ...exec, agent: { ...h.agent } }), /owning session|not available/i)
      await assert.rejects(reread.execute({ seq: 1_000_000 }, exec), /not a masked observation/i)
      assert.equal(h.session.seq, beforeEnable + 4, 'readback neither executes tools nor appends to the log')
      const shellPointer = h.events.at(-1).seq
      await h.event('user/message', { source: { kind: 'user' } },
        { surfaceOp: { op: 'replace', startSeq: shellPointer, endSeq: shellPointer }, sourceEventSeqs: [shellPointer] })
      await assert.rejects(reread.execute({ seq: shell.seq }, exec), /not a masked observation/i)
    })

    it('only admits and reads the current pointer in its own result slot', async () => {
      let projectedSeq, observe = lease => lease
      const h = harness(0.5, { masking: true, window: 1_000_000, observe: lease => observe(lease),
        project: event => event.seq === projectedSeq
          ? { ...event.data.message, content: [{ type: 'text', text: 'projected host result' }] } : event.data.message })
      const first = { turn: 1, step: 1 }, later = { turn: 2, step: 1 }
      await h.event('step/start', first)
      const a = await observation(h, first, 'bash', { command: 'ls' }, 'a'.repeat(8000))
      await h.event('step/end', first)
      await h.event('step/start', later)
      // Like DSH, skip an empty assistant message and allow a provider to repeat its call ID.
      await h.event('assistant/message', later, { surfaceOp: 'append' })
      const call = await h.event('tool/call', { ...later, callId: a.data.message.toolCallId, name: 'bash', arguments: '{"command":"ls"}' })
      const b = await h.event('tool/result', { ...later, message: { ...a.data.message, id: 'second-result', content: [{ type: 'text', text: 'b'.repeat(8000) }] } },
        { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
      await h.event('step/end', later)
      async function replace(event, text) {
        return h.event('tool/result', { ...event.data, message: { ...event.data.message, content: [{ type: 'text', text }] } },
          { surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq }, sourceEventSeqs: [event.seq] })
      }
      await replace(a, 'native-trimmed\n' + 'a'.repeat(7000))
      h.publishSettings({ ...maskingOptions, maskKeepRecentSteps: 0 })
      await h.stopping()
      const pointers = h.events.slice(-4).filter(event => event.type === 'tool/result')
      assert.equal(pointers.length, 2)
      const [pointerA, pointerB] = pointers
      h.publishSettings({ observationMaskingEnabled: false })
      await h.event('step/start', { turn: 3, step: 1 }) // Recorded age must not change.
      const exec = { agent: h.agent, signal: h.turnAbort.signal }
      const reader = h.ctx.tools.get('reread_observation')
      const visible = () => h.toolOptions.get(reader.name).when(exec)
      const read = seq => reader.execute({ seq }, exec)
      assert.equal(visible(), true)
      assert.deepEqual(await read(a.seq), { content: a.data.message.content }, 'reread the original, not the native trim')
      assert.deepEqual(h.released, h.reads, 'readback releases its observation lease')
      observe = async lease => { await h.event('step/end', { turn: 3, step: 1 }); return lease }
      await assert.rejects(read(a.seq), /could not verify the owning session/)
      assert.deepEqual(h.released, h.reads, 'failed readback releases the stale observation too')
      observe = lease => { lease[Symbol.dispose](); return undefined }
      await assert.rejects(read(a.seq), /could not verify the owning session/)
      observe = lease => lease
      projectedSeq = pointerA.seq
      await assert.rejects(read(a.seq), /not a masked observation/)
      projectedSeq = undefined
      await replace(pointerA, '[Weir masked observation] malformed')
      await assert.rejects(read(a.seq), /not a masked observation/)
      projectedSeq = pointerB.seq
      await assert.rejects(read(b.seq), /not a masked observation/)
      projectedSeq = undefined
      assert.deepEqual(await read(b.seq), { content: b.data.message.content })
      // A canonical pointer copied into the other occurrence of the same call ID
      // grants nothing, even though both results still have old V3 mask flags.
      await replace(pointerB, pointerA.data.message.content[0].text)
      for (const seq of [a.seq, b.seq]) await assert.rejects(read(seq), /not a masked observation/)
      h.publishSettings({ observationMaskingEnabled: true })
      const reads = h.reads.length
      assert.equal(visible(), true, 'opt-in admission stays synchronous')
      assert.equal(h.reads.length, reads, 'opt-in admission does not borrow a lease')
      for (const seq of [a.seq, b.seq]) await assert.rejects(read(seq), /not a masked observation/)
    })

    it('rereads a job output pointer without touching the job service or its cursor', async () => {
      const h = harness(0.5, { masking: true, window: 1_000_000 })
      const position = { turn: 1, step: 1 }
      await h.event('step/start', position)
      const job = await observation(h, position, 'job_output', { job_id: 'j1' }, 'recorded job output\n'.repeat(700))
      await h.event('step/end', position)
      h.publishSettings({ ...maskingOptions, maskKeepRecentSteps: 0 })
      await h.stopping()
      assert.equal(h.batches.length, 1)
      h.publishSettings({ observationMaskingEnabled: false })
      let cursor = 17
      h.services.jobs = { read: () => cursor++, readAt: () => cursor++, get: () => cursor++ }
      const reader = h.ctx.tools.get('reread_observation')
      const revision = h.session.seq
      assert.deepEqual(await reader.execute({ seq: job.seq }, { agent: h.agent, signal: h.turnAbort.signal }), { content: job.data.message.content })
      assert.equal(cursor, 17)
      assert.equal(h.session.seq, revision)
    })

    it('remeasures after route lookup and evaluates pressure even if masking does not borrow a lease', async () => {
      const h = harness(0.50, { masking: true, window: 1_000_000 })
      await prepare(h)
      Object.assign(h.settings, maskingOptions)
      const { contextWindow, ...selection } = route
      await h.event('request/context', selection)
      let finishLookup
      h.ctx.llm.resolveModelInfo = (provider, model) => new Promise(done => {
        assert.deepEqual({ provider, model }, selection)
        finishLookup = done
      })
      const boundary = h.stopping()
      assert.equal(h.measurements.length, 0, 'no stale pre-resolution reading')
      h.tokens(750_000)
      finishLookup({ context: { contextWindow } })
      await boundary
      assert.equal(h.reads.length, 0)
      assert.equal(h.measurements.length, 1)
      assert.match(h.injected[0].content[0].text, /75%/)
      h.ctx.llm.resolveModelInfo = () => ({ context: { contextWindow } })
      h.tokens(900_000)
      await h.stopping(); await h.event('turn/end', { reason: { kind: 'completed' } }); await h.idle()
      assert.equal(h.compactions.length, 1)
      assert.equal(h.batches.length, 0)
    })

    for (const [name, usage, expected] of [['warm', { ...zeroUsage, cacheReadTokens: 15, totalTokens: 116 }, false],
      ['unknown', { ...zeroUsage, cacheWriteTokens: undefined }, false], ['suspected cold', zeroUsage, true]]) {
      it(`uses only live usage evidence for high-context admission: ${name}`, async () => {
        const h = harness(4.5, { masking: true, window: 1_000_000 })
        await prepare(h)
        await actualStep(h, 8, { initialize: true, usage })
        await actualStep(h, 9, { usage })
        Object.assign(h.settings, maskingOptions)
        await h.stopping()
        assert.equal(h.reads.length, 0, 'the first two samples cannot waive the cap')
        await actualStep(h, 10, { usage })
        await h.stopping()
        assert.equal(h.batches.length, Number(expected))
        assert.equal(h.reads.length, Number(expected))
        if (expected) {
          assert.equal(h.audits[0].cacheState, 'suspected-cold')
          assert.equal(h.audits[0].effectivePenaltyRatio, 0)
          assert.equal(h.audits[0].reuseSteps, 30)
          assert.deepEqual(h.released, h.reads)
        }
      })
    }

    it('does not attribute a replaced Agent’s cache samples to another Agent with the same id', async () => {
      const h = harness(4.5, { masking: true, window: 1_000_000 })
      await prepare(h)
      for (let turn = 8; turn < 11; turn++) await actualStep(h, turn, { initialize: turn === 8, usage: zeroUsage })
      h.handlers['agent/disposed']({ agent: h.agent })
      const replacement = { ...h.agent }
      h.agents.set(replacement.id, replacement)
      Object.assign(h.settings, maskingOptions)
      await h.services.weirCompactionCoordinator.evaluateBoundary(replacement, h.turnAbort.signal)
      assert.deepEqual([h.reads.length, h.batches.length], [0, 0])
    })

    for (const settleNative of [false, true]) {
      it(`cooldown counts durable successes, even after remount; confirmed new cycle=${settleNative}`, async () => {
        const h = harness(0.5, { masking: true, window: 1_000_000 })
        await prepare(h)
        Object.assign(h.settings, maskingOptions)
        await h.stopping()
        assert.equal(h.batches.length, 1)
        const position = { turn: 8, step: 1 }
        await h.event('step/start', position)
        const second = await observation(h, position, 'glob', {}, 'large retained listing\n'.repeat(1200))
        await h.event('step/end', position)
        for (let turn = 9; turn < 14; turn++) await actualStep(h, turn)
        await actualStep(h, 14, { onlyAttempt: true })
        await actualStep(h, 15, { interrupted: true })
        await h.event('request/context', { ...route, model: 'other' })
        await h.event('request/context', route)
        await nativeCheckpoint(h, { id: 'empty', checkpoint: false })
        await nativeCheckpoint(h, { id: 'failed', error: ['failed'] })
        const dispose = await h.mounted
        dispose()
        await apply(h.ctx, {})
        h.publishSettings({ maskKeepRecentSteps: 0, observationMaskingEnabled: false })
        h.publishSettings({ observationMaskingEnabled: true })
        h.tokens(50_000)
        await h.stopping()
        assert.equal(h.batches.length, 1, 'five successes do not satisfy cooldown')
        assert.ok(h.session.surface.nodes.includes(second.seq))
        if (settleNative) await nativeCheckpoint(h, { id: 'confirmed' })
        else await actualStep(h, 16)
        await h.stopping()
        assert.equal(h.batches.length, 2)
        assert.ok(!h.session.surface.nodes.includes(second.seq))
      })
    }

    it('a policy-only ABA neither cancels an accepted compaction nor prevents its native handoff', async () => {
      let finish
      const h = harness(0.5, { run: sourceCommandId => new Promise(resolve => {
        finish = async () => resolve(await nativeCheckpoint(h, { sourceCommandId, turn: null }))
      }) })
      Object.assign(h.settings, maskingOptions)
      await h.request()
      await h.event('turn/end', { reason: { kind: 'completed' } })
      await h.idle()
      for (const value of [40, 25]) h.publishSettings({ maskPenaltyRatio: value })
      assert.equal(h.compactions[0].signal.aborted, false)
      await finish()
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(h.audits.map(audit => audit.kind), ['requested', 'applied'])
      assert.equal(h.followups.length, 1)
    })

    it('does not retry a published batch if its immediate pressure read fails', async () => {
      const h = harness(0.5, { masking: true, window: 1_000_000, failRemeasure: true })
      await prepare(h)
      Object.assign(h.settings, maskingOptions)
      await h.stopping()
      assert.equal(readStatusProbe('contextGuard', { agent: h.agent }).ratio, null)
      assert.equal(h.batches.length, 1)
      assert.equal(h.audits.length, 1)
      assert.match(h.warns[0], /committed but pressure/)
      await h.stopping()
      assert.equal(h.appendAttempts.length, 1)
    })

    for (const corrupt of [
      ({ logRevision }) => ({ logRevision: logRevision - 1 }),
      ({ nodes }) => ({ nodes: nodes.slice(1) }),
      ({ nodes }) => ({ nodes: [...nodes].reverse() }),
      ({ surfaceTokens }) => ({ surfaceTokens: surfaceTokens + 1 }),
      ({ nodes }) => ({ nodes: nodes.map(node => ({ ...node, heuristicTokens: node.heuristicTokens + 1 })) }),
    ]) {
      it(`rejects malformed or contradictory measurement: ${corrupt}`, async () => {
        const h = harness(0.5, { masking: true, window: 1_000_000, measurement: value => ({ ...value, ...corrupt(value) }) })
        await prepare(h)
        Object.assign(h.settings, maskingOptions)
        await h.stopping()
        assert.equal(h.appendAttempts.length, 0)
        assert.equal(h.audits.length, 0)
        assert.deepEqual(h.released, h.reads)
        assert.equal(readStatusProbe('contextGuard', { agent: h.agent }).ratio, 0.05)
      })
    }

    it('never borrows below 32000 or on the exclusive yield line; a failing floor does not write', async () => {
      const h = harness(0.31999, { masking: true, window: 1_000_000 })
      await prepare(h)
      Object.assign(h.settings, maskingOptions, { maskMinReclaimTokens: 10000 })
      await h.stopping()
      assert.equal(h.reads.length, 0)
      h.tokens(600_000)
      await h.stopping()
      assert.equal(h.reads.length, 0)
      h.tokens(32_000)
      await h.stopping()
      assert.equal(h.reads.length, 1)
      assert.equal(h.batches.length, 0)
      h.settings.maskMinReclaimTokens = 2000
      await h.stopping()
      assert.equal(h.batches.length, 1)
      await h.stopping()
      assert.equal(h.reads.length, 2, 'post-mask pressure crossed below the trigger')
    })

    for (const outcome of ['foreign observation', 'prepared lease', 'old cursor', 'missing original', 'stale surface', 'same-length reorder',
      'abort', 'disabled', 'policy ABA', 'route change', 'request header change', 'new input', 'hidden reader', 'lost reader', 'no query',
      'pending compaction', 'active native compaction', 'compaction during lease', 'rejected append', 'publication reentry', 'stale after release']) {
      it(`fails closed: ${outcome}`, async () => {
        const h = harness(0.50, { masking: true, window: 1_000_000, rejectBatch: outcome === 'rejected append', async observe(lease) {
          if (outcome === 'foreign observation') return { ...lease, header: { ...lease.header } }
          if (outcome === 'prepared lease') return { ...lease, source: 'prepared' }
          if (outcome === 'old cursor') return { ...lease, cursor: lease.cursor - 1 }
          if (outcome === 'missing original') lease.events = {}
          if (outcome === 'stale surface') h.session.surface.contentGeneration++
          if (outcome === 'same-length reorder') h.session.surface.nodes.reverse()
          if (outcome === 'abort') h.turnAbort.abort()
          if (outcome === 'disabled') h.settings.observationMaskingEnabled = false
          if (outcome === 'policy ABA') for (const value of [40, 25]) h.publishSettings({ maskPenaltyRatio: value })
          if (outcome === 'route change') h.publish('request/context', { ...route, model: 'other' })
          if (outcome === 'request header change') h.session.requestHeader = () => ({ config: route })
          if (outcome === 'new input') h.handlers['agent/inbox/inserted']({ agent: h.agent, message: { source: { kind: 'user' } } })
          if (outcome === 'lost reader') h.ctx.tools.get = () => undefined
          if (outcome === 'compaction during lease') await h.request()
          if (outcome === 'stale after release') {
            const release = lease[Symbol.dispose]
            lease[Symbol.dispose] = () => { release(); h.session.surface.nodes.reverse() }
          }
          return lease
        } })
        await prepare(h)
        Object.assign(h.settings, maskingOptions)
        if (outcome === 'hidden reader') h.ctx.tools.get = () => undefined
        if (outcome === 'no query') delete h.services.sessionQuery
        if (outcome === 'pending compaction') await h.request()
        if (outcome === 'active native compaction') await h.event('compaction/start', { compactionId: 'active', turn: 2 })
        if (outcome === 'publication reentry') Object.defineProperty(h.session, 'currentBatchPublication', { value: h.events.at(-1) })
        const revision = h.session.seq
        await h.preStep()
        assert.equal(h.session.seq, revision + Number(outcome === 'route change'))
        assert.equal(h.batches.length, 0)
        assert.equal(h.appendAttempts.length, Number(outcome === 'rejected append'))
        assert.ok(!h.audits.some(record => 'maskedCount' in record))
        const skippedLease = ['hidden reader', 'no query', 'pending compaction', 'active native compaction', 'publication reentry'].includes(outcome)
        assert.equal(h.reads.length, skippedLease ? 0 : 1)
        assert.deepEqual(h.released, h.reads)
      })
    }
  })
})
