import { describe, expect, it } from './helpers.js'
import { createClassifier, CLASSIFIER_MODES } from '../src/intent-gate/classifier.js'
import { compileIntentTable, DEFAULT_INTENTS } from '../src/intent-gate/matcher.js'
import { apply } from '../src/intent-gate/index.js'

const INTENTS = compileIntentTable(DEFAULT_INTENTS)

function fakeLlm(answer, options = {}) {
  const calls = []
  return {
    calls,
    stream: async function* (request) {
      calls.push(request)
      if (options.hang) {
        await new Promise(() => {}) // never resolves: timeout probe
      }
      if (options.error) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: options.error, code: 'X' } } }
        return
      }
      yield { type: 'text-delta', index: 0, text: answer }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

const OVERRIDE = { provider: 'mock', model: 'mock-1' }

describe('createClassifier', () => {
  it('returns null for regex and unknown modes', () => {
    expect(createClassifier({ mode: 'regex', llm: {} })).toBeNull()
    expect(createClassifier({ mode: 'wat', llm: {} })).toBeNull()
    expect(CLASSIFIER_MODES).toEqual(['regex', 'llm', 'jev'])
  })

  it('classifies a semantic hit through the llm sidecar', async () => {
    const audits = []
    const classify = createClassifier({ mode: 'llm', llm: fakeLlm('deep-work'), routeOverride: OVERRIDE })
    const hit = await classify('please grind through this whole task end to end', INTENTS, {
      agent: { id: 's1' },
      onAudit: (event) => audits.push(event),
    })
    expect(hit).toBe('deep-work')
    expect(audits).toEqual([{ mode: 'llm', hit: 'deep-work' }])
  })

  it('sends the intent catalog and a capped prompt to the sidecar', async () => {
    const llm = fakeLlm('none')
    const classify = createClassifier({ mode: 'llm', llm, routeOverride: OVERRIDE })
    await classify('x'.repeat(5000), INTENTS, { agent: { id: 's1' } })
    const request = llm.calls[0]
    expect(request.provider).toBe('mock')
    expect(request.model).toBe('mock-1')
    expect(request.maxTokens).toBe(16)
    expect(request.temperature).toBe(0)
    expect(request.system).toContain('deep-work')
    expect(request.system).toContain('think')
    expect(request.messages[0].content[0].text).toHaveLength(4000)
  })

  it('describes the writing intent with its configured summary in the catalog', async () => {
    const llm = fakeLlm('none')
    const classify = createClassifier({ mode: 'llm', llm, routeOverride: OVERRIDE })
    await classify('write a guide for the deployment flow', INTENTS, { agent: { id: 's1' } })
    const system = llm.calls[0].system
    expect(system).toContain('- writing: author a documentation-style deliverable (docs, README, guide, report) as the finished result')
    expect(system).not.toContain('writing: custom intent')
  })

  it('falls back to the session route when no override is configured', async () => {
    const llm = fakeLlm('none')
    const classify = createClassifier({ mode: 'llm', llm })
    await classify('hello there', INTENTS, {
      agent: { id: 's1', session: { requestContext: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } },
    })
    expect(llm.calls[0].provider).toBe('deepseek')
  })

  it('resolves the route override lazily at classification time', async () => {
    let current = {}
    const llm = fakeLlm('deep-work')
    const audits = []
    const classify = createClassifier({ mode: 'llm', llm, resolveRouteOverride: () => current })
    const onAudit = (e) => audits.push(e)
    // Overlay not visible yet: fail-open, the sidecar is never called.
    expect(await classify('first prompt without route', INTENTS, { agent: { id: 's1' }, onAudit })).toBeNull()
    expect(llm.calls).toHaveLength(0)
    expect(audits[0].fallback).toContain('no classifier route')
    // Overlay arrives after apply: the next (uncached) prompt uses it.
    current = OVERRIDE
    expect(await classify('second prompt with route', INTENTS, { agent: { id: 's1' }, onAudit })).toBe('deep-work')
    expect(llm.calls[0].provider).toBe('mock')
    expect(llm.calls[0].model).toBe('mock-1')
    expect(audits[1]).toEqual({ mode: 'llm', hit: 'deep-work' })
  })

  it('treats none / empty answers as no hit without fallback', async () => {
    const audits = []
    const classify = createClassifier({ mode: 'llm', llm: fakeLlm('none'), routeOverride: OVERRIDE })
    expect(await classify('just chatting', INTENTS, { agent: { id: 's1' }, onAudit: (e) => audits.push(e) })).toBeNull()
    expect(audits[0].fallback).toBeUndefined()
  })

  it('rejects unknown answers with a fallback audit', async () => {
    const audits = []
    const classify = createClassifier({ mode: 'llm', llm: fakeLlm('hallucinated-intent'), routeOverride: OVERRIDE })
    const hit = await classify('do something', INTENTS, { agent: { id: 's1' }, onAudit: (e) => audits.push(e) })
    expect(hit).toBeNull()
    expect(audits[0].fallback).toBe('unknown-answer')
  })

  it('fails open on timeout', async () => {
    const audits = []
    const llm = fakeLlm('', { hang: true })
    const classify = createClassifier({ mode: 'llm', llm, routeOverride: OVERRIDE, timeoutMs: 20 })
    const hit = await classify('slow prompt', INTENTS, { agent: { id: 's1' }, onAudit: (e) => audits.push(e) })
    expect(hit).toBeNull()
    expect(audits[0].fallback).toBe('timeout')
    expect(llm.calls[0].signal?.aborted).toBe(true)
  })

  it('fails open on stream errors', async () => {
    const audits = []
    const classify = createClassifier({ mode: 'llm', llm: fakeLlm('', { error: 'provider down' }), routeOverride: OVERRIDE })
    expect(await classify('any prompt', INTENTS, { agent: { id: 's1' }, onAudit: (e) => audits.push(e) })).toBeNull()
    expect(audits[0].fallback).toBe('error')
  })

  it('fails open when no route resolves', async () => {
    const audits = []
    const classify = createClassifier({ mode: 'llm', llm: fakeLlm('deep-work') })
    expect(await classify('no route here', INTENTS, { agent: { id: 's1' }, onAudit: (e) => audits.push(e) })).toBeNull()
    expect(audits[0].fallback).toMatch(/no classifier route/)
  })

  it('caches per session and prompt (one sidecar call per distinct prompt)', async () => {
    const llm = fakeLlm('research')
    const classify = createClassifier({ mode: 'llm', llm, routeOverride: OVERRIDE })
    const agentA = { id: 'A' }
    const agentB = { id: 'B' }
    await classify('same words', INTENTS, { agent: agentA })
    await classify('same words', INTENTS, { agent: agentA })
    await classify('same words', INTENTS, { agent: agentB })
    expect(llm.calls).toHaveLength(2)
  })

  it('jev mode fails open without an endpoint and classifies with one', async () => {
    const audits = []
    const noEndpoint = createClassifier({ mode: 'jev', llm: {}, jev: {} })
    expect(await noEndpoint('prompt', INTENTS, { agent: { id: 's1' }, onAudit: (e) => audits.push(e) })).toBeNull()
    expect(audits[0].fallback).toMatch(/jev\.endpoint/)

    const originalFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      expect(url).toBe('https://jev.example/decide')
      expect(JSON.parse(init.body).options).toContain('deep-work')
      return Response.json({ option: 'research' })
    }
    try {
      const classify = createClassifier({ mode: 'jev', llm: {}, jev: { endpoint: 'https://jev.example/decide' } })
      expect(await classify('investigate this library', INTENTS, { agent: { id: 's1' } })).toBe('research')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('intent-gate with a semantic classifier', () => {
  function fakeCtx(llm) {
    const handlers = {}
    const emitted = []
    return {
      handlers,
      emitted,
      llm,
      on(event, handler) {
        handlers[event] = handler
      },
      emit(type, record) {
        emitted.push({ type, record })
      },
    }
  }
  const promptMessage = (text) => ({ id: 'm1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const agentOf = (appended) => ({ id: 'session-1', session: { append: (type, data) => appended.push({ type, data }) } })
  const eligibleSelection = {
    selectionFor: () => ({
      provider: {
        list: async () => ({
          candidates: ['mcp-server-setup', 'deep-work', 'research'].map(name => ({
            name, provider: 'weir-selected', invocation: { modelInvocable: true, userInvocable: true },
          })),
        }),
      },
    }),
  }

  it('regex hit short-circuits the sidecar in llm mode', async () => {
    const llm = fakeLlm('research')
    const ctx = fakeCtx(llm)
    apply(ctx, { classifier: 'llm', classifierProvider: 'mock', classifierModel: 'mock-1' })
    await ctx.handlers['agent/pre-step'](
      { agent: agentOf([]), messages: [promptMessage('do deep work now')], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [] }),
    )
    expect(llm.calls).toHaveLength(0)
  })

  it('semantic hit injects like a keyword hit', async () => {
    const llm = fakeLlm('deep-work')
    const ctx = fakeCtx(llm)
    apply(ctx, { classifier: 'llm', classifierProvider: 'mock', classifierModel: 'mock-1' }, eligibleSelection)
    const result = await ctx.handlers['agent/pre-step'](
      { agent: agentOf([]), messages: [promptMessage('grind this task to full completion with evidence')], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [] }),
    )
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].content[0].text).toContain('deep-work')
    expect(llm.calls).toHaveLength(1)
  })

  it('semantic think hit records request-effort-unavailable suppression cleanly on DSH 0.3', async () => {
    const llm = fakeLlm('think')
    const ctx = fakeCtx(llm)
    apply(ctx, { classifier: 'llm', classifierProvider: 'mock', classifierModel: 'mock-1' })
    const agent = agentOf([])
    const res = await ctx.handlers['agent/pre-step'](
      { agent, messages: [promptMessage('reason very carefully about this proof')], turn: 3, step: 1 },
      async () => ({ kind: 'enter', messages: [] }),
    )
    expect(res.messages).toHaveLength(0)
    const hit = ctx.emitted.find((e) => e.type === 'weir/intent-hit')
    expect(hit?.record.data).toEqual({ intent: 'think', first: false, suppressed: 'request-effort-unavailable' })
  })

  it('classifier fallback passes the prompt through and records the audit', async () => {
    const llm = fakeLlm('', { error: 'provider down' })
    const ctx = fakeCtx(llm)
    apply(ctx, { classifier: 'llm', classifierProvider: 'mock', classifierModel: 'mock-1' })
    const result = await ctx.handlers['agent/pre-step'](
      { agent: agentOf([]), messages: [promptMessage('no keywords here')], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [] }),
    )
    expect(result.messages).toHaveLength(0)
    expect(ctx.emitted.some((e) => e.type === 'weir/intent-classify' && e.record.data.fallback)).toBe(true)
  })

  it('does not semantically revive negated MCP setup wording', async () => {
    const llm = fakeLlm('mcp-server-setup')
    const ctx = fakeCtx(llm)
    apply(ctx, { classifier: 'llm', classifierProvider: 'mock', classifierModel: 'mock-1' }, eligibleSelection)
    const result = await ctx.handlers['agent/pre-step'](
      { agent: agentOf([]), messages: [promptMessage('do not install an MCP server')], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [] }),
    )
    expect(result.messages).toHaveLength(0)
    expect(llm.calls).toHaveLength(1)
    expect(llm.calls[0].system).not.toContain('- mcp-server-setup:')
  })
  it('regex mode never touches the sidecar', async () => {
    const llm = fakeLlm('deep-work')
    const ctx = fakeCtx(llm)
    apply(ctx, {})
    await ctx.handlers['agent/pre-step'](
      { agent: agentOf([]), messages: [promptMessage('no keywords at all')], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [] }),
    )
    expect(llm.calls).toHaveLength(0)
  })
})

it('never uses a partial answer from a truncated or oversized model stream', async () => {
  for (const kind of ['oversize', 'length', 'missing', 'endless']) {
    let reads = 0
    const llm = { async *stream() {
      yield { type: 'text-delta', text: 'research ' }
      if (kind === 'oversize') yield { type: 'text-delta', text: 'x'.repeat(8192) }
      if (kind === 'endless') while (++reads < 10000) yield { type: 'usage' }
      if (kind !== 'missing') yield { type: 'finish', reason: { kind: kind === 'length' ? kind : 'stop' } }
    } }
    const classify = createClassifier({ mode: 'llm', llm, routeOverride: OVERRIDE })
    expect(await classify('hello', INTENTS)).toBeNull()
    expect(reads < 10000).toBe(true)
  }
})

it('aborts oversized Jev responses before accepting JSON', async () => {
  const original = globalThis.fetch
  let signal
  globalThis.fetch = async (_, options) => {
    signal = options.signal
    return Response.json({ option: 'research', padding: 'x'.repeat(65536) })
  }
  try {
    const classify = createClassifier({ mode: 'jev', jev: { endpoint: 'https://mock.invalid' } })
    expect(await classify('hello', INTENTS)).toBeNull()
    expect(signal.aborted).toBe(true)
  } finally { globalThis.fetch = original }
})

it('rejects oversize routes without invoking either transport', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; return Response.json({ option: 'research' }) }
  try {
    const llm = fakeLlm('research')
    const model = 'x'.repeat(65536)
    for (const mode of ['llm', 'jev']) {
      const classify = createClassifier({ mode, llm, routeOverride: { provider: 'mock', model }, jev: { endpoint: 'https://mock.invalid', model } })
      expect(await classify('hello', INTENTS)).toBeNull()
    }
    expect(llm.calls.length + calls).toBe(0)
  } finally { globalThis.fetch = original }
})
