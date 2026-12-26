// Session blackboard panel (slice 2, tasks 2.3/2.4): the model chunk's wire
// channel against a mocked carrier (the panel's ctx.remote stand-in), the
// list shaping (group/filter/search), the token countdown, the contention →
// watch flow, poll-refresh staleness by updatedAt, and the editor draft —
// plus a view smoke test over the panel chunk's render states.
import { describe, expect, it, test } from './helpers.js'
import { loadClientChunk } from './helpers/load-client-chunk.js'

const loadModel = () => loadClientChunk('lib/client.blackboard-model.js')

/** A mocked channel adapter standing in for the composition root's gateway channel: records every call and answers per method with the folded envelope shape ({ ok, value } | { ok: false, error }) the adapter contract guarantees. Carrier throws / missing-connection folds are the adapter's own contract — pinned in test/client-channel-adapter.test.js. */
function fakeRemote(handlers) {
  const calls = []
  const rawCall = (endpoint, payload) => {
    calls.push({ endpoint, payload })
    const method = endpoint.split('/')[1]
    const handler = handlers[method]
    if (!handler) return Promise.resolve({ ok: false, error: { code: 'gateway/invocation-unavailable', message: 'no active Remote method exports this endpoint' } })
    return Promise.resolve().then(() => handler(payload.args.args, payload.args.agentId))
  }
  return { calls, rawCall }
}

const okEnvelope = (value) => ({ ok: true, value })

const ROWS = [
  { key: 'alpha-map', entryType: 'map', summary: 'where things live', readCount: 4, subscribeCount: 1, updatedAt: 1000 },
  { key: 'beta-contract', entryType: 'contract', summary: 'what holds', readCount: 2, subscribeCount: 0, updatedAt: 2000 },
  { key: 'gamma-map', entryType: 'map', summary: 'second region', readCount: 1, subscribeCount: 2, updatedAt: 3000 },
  { key: 'delta-deadend', entryType: 'deadend', summary: 'what does not work', readCount: 7, subscribeCount: 0, updatedAt: 4000 },
]

describe('client.blackboard-model: wire channel against a mocked carrier', () => {
  it('sends every verb to POST /api/weirBlackboard/<method> with { agentId, args } and folds the envelopes', async () => {
    const { exports: model } = await loadModel()
    const remote = fakeRemote({
      list: () => okEnvelope({ entries: [] }),
      read: () => okEnvelope({ entries: [] }),
      apply: () => okEnvelope({ acquired: true, token: 'tok-1', expiresAt: 9999 }),
      write: () => okEnvelope({ ok: true, revision: 1 }),
      remove: () => okEnvelope({ ok: true }),
    })
    const channel = model.createBlackboardChannel(remote.rawCall, 'session-1')
    await channel.list()
    await channel.list({ type: 'map', query: 'layout' })
    await channel.read(['a', 'b'])
    await channel.apply('alpha-map')
    await channel.write({ key: 'k', entryType: 'map', summary: 'f', content: 'body' })
    await channel.remove('k')
    expect(remote.calls.map((call) => call.endpoint)).toEqual([
      'weirBlackboard/list', 'weirBlackboard/list', 'weirBlackboard/read',
      'weirBlackboard/apply', 'weirBlackboard/write', 'weirBlackboard/remove',
    ])
    // the pinned wire shape: one JSON args object plus the agentId lookup,
    // wrapped in the gateway's single-args envelope
    expect(remote.calls[0].payload).toEqual({ args: { agentId: 'session-1', args: {} } })
    expect(remote.calls[1].payload).toEqual({ args: { agentId: 'session-1', args: { type: 'map', query: 'layout' } } })
    expect(remote.calls[2].payload).toEqual({ args: { agentId: 'session-1', args: { keys: ['a', 'b'] } } })
    expect(remote.calls[3].payload).toEqual({ args: { agentId: 'session-1', args: { key: 'alpha-map' } } })
    expect(remote.calls[4].payload).toEqual({ args: { agentId: 'session-1', args: { key: 'k', entryType: 'map', summary: 'f', content: 'body' } } })
    expect(remote.calls[5].payload).toEqual({ args: { agentId: 'session-1', args: { key: 'k' } } })
  })

  it('a failure envelope passes the channel through untouched', async () => {
    const { exports: model } = await loadModel()
    const failing = fakeRemote({ list: () => ({ ok: false, error: { code: 'gateway/internal', message: 'blackboard remote is not offered (non-Weir preset or unmounted bridge)' } }) })
    const channel = model.createBlackboardChannel(failing.rawCall, 's')
    const folded = await channel.list()
    expect(folded.ok).toBe(false)
    expect(folded.error.message).toContain('not offered')
    // Carrier throws and the defensive envelope normalization are the
    // composition root adapter's contract — pinned in
    // test/client-channel-adapter.test.js; the chunk no longer re-folds.
  })
})

describe('client.blackboard-model: wire channel slice-3 verbs', () => {
  it('sends the slice-3 verbs requestPromotion and markPromoted to the pinned endpoints', async () => {
    const { exports: model } = await loadModel()
    const remote = fakeRemote({
      requestPromotion: () => okEnvelope({ ok: true }),
      markPromoted: () => okEnvelope({ ok: true, destination: 'docs/spikes.md' }),
    })
    const channel = model.createBlackboardChannel(remote.rawCall, 'session-1')
    await channel.requestPromotion()
    await channel.markPromoted('alpha-map', 'docs/spikes.md')
    expect(remote.calls.map((call) => call.endpoint)).toEqual(['weirBlackboard/requestPromotion', 'weirBlackboard/markPromoted'])
    expect(remote.calls[0].payload).toEqual({ args: { agentId: 'session-1', args: {} } })
    expect(remote.calls[1].payload).toEqual({ args: { agentId: 'session-1', args: { key: 'alpha-map', destination: 'docs/spikes.md' } } })
  })
})


describe('client.blackboard-model: resolveBoardSession (the panel root resolution)', () => {
  it('posts the browsing session id as a bare JSON agentId (NO inner args) and folds the root id', async () => {
    const { exports: model } = await loadModel()
    const remote = fakeRemote({ resolve: () => okEnvelope({ sessionId: 'root-1' }) })
    const result = await model.resolveBoardSession(remote.rawCall, 'child-1')
    expect(remote.calls).toHaveLength(1)
    expect(remote.calls[0].endpoint).toBe('weirBlackboard/resolve')
    // the pinned resolve wire shape: { args: { agentId } } — no inner args,
    // no agent lookup (a subagent-owned session cannot pass the lookup)
    expect(remote.calls[0].payload).toEqual({ args: { agentId: 'child-1' } })
    expect(result).toEqual({ ok: true, sessionId: 'root-1' })
  })

  it('an ok envelope without a usable session id or a failure envelope folds to { ok:false }', async () => {
    const { exports: model } = await loadModel()
    const badPayload = fakeRemote({ resolve: () => okEnvelope({}) })
    expect((await model.resolveBoardSession(badPayload.rawCall, 'c')).ok).toBe(false)
    const emptyId = fakeRemote({ resolve: () => okEnvelope({ sessionId: '' }) })
    expect((await model.resolveBoardSession(emptyId.rawCall, 'c')).ok).toBe(false)
    const failing = fakeRemote({ resolve: () => ({ ok: false, error: { code: 'gateway/internal', message: 'down' } }) })
    expect((await model.resolveBoardSession(failing.rawCall, 'c'))).toEqual({ ok: false, error: { code: 'gateway/internal', message: 'down' } })
    // carrier throws fold adapter-side (test/client-channel-adapter.test.js)
  })
})

describe('client.blackboard-model: promotion (slice 3: button state, outcomes, promoted rows)', () => {
  it('promotionButtonState enables exactly when a non-promoted entry exists', async () => {
    const { exports: model } = await loadModel()
    expect(model.promotionButtonState([])).toEqual({ enabled: false, candidateCount: 0 })
    expect(model.promotionButtonState(ROWS)).toEqual({ enabled: true, candidateCount: 4 })
    const allPromoted = ROWS.map((row) => ({ ...row, promoted: { destination: 'docs/spikes.md', at: 1 } }))
    expect(model.promotionButtonState(allPromoted)).toEqual({ enabled: false, candidateCount: 0 })
    const mixed = [{ ...ROWS[0], promoted: { destination: 'agents-pointer', at: 2 } }, ROWS[1]]
    expect(model.promotionButtonState(mixed)).toEqual({ enabled: true, candidateCount: 1 })
  })

  it('entryRowOf normalizes the promoted marker defensively and applyOutcomeOf folds the promoted refusal', async () => {
    const { exports: model } = await loadModel()
    const row = model.entryRowOf({ ...ROWS[0], promoted: { destination: 'runtime-map', at: 42 } })
    expect(row.promoted).toEqual({ destination: 'runtime-map', at: 42 })
    expect(model.entryRowOf({ ...ROWS[0], promoted: 'garbage' }).promoted).toBeUndefined()
    expect(model.entryRowOf(ROWS[0]).promoted).toBeUndefined()
    expect(model.applyOutcomeOf(okEnvelope({ acquired: false, promoted: true, destination: 'docs/spikes.md' }))).toEqual({ kind: 'promoted', destination: 'docs/spikes.md' })
  })

  it('promotionOutcomeOf and markPromotedOutcomeOf fold the remote shapes', async () => {
    const { exports: model } = await loadModel()
    expect(model.promotionOutcomeOf(okEnvelope({ ok: true }))).toEqual({ kind: 'requested' })
    expect(model.promotionOutcomeOf({ ok: false, error: { message: 'main agent is not live' } })).toEqual({ kind: 'failed', message: 'main agent is not live' })
    expect(model.markPromotedOutcomeOf(okEnvelope({ ok: true, destination: 'docs/spikes.md' }))).toEqual({ kind: 'marked', destination: 'docs/spikes.md', already: false })
    expect(model.markPromotedOutcomeOf(okEnvelope({ ok: true, destination: 'docs/spikes.md', alreadyPromoted: true }))).toEqual({ kind: 'marked', destination: 'docs/spikes.md', already: true })
    expect(model.markPromotedOutcomeOf(okEnvelope({ ok: false, error: 'blackboard key "k" does not exist' })).kind).toBe('failed')
  })
})

describe('client.blackboard-model: outcome categorizers', () => {
  it('listOutcomeOf normalizes rows defensively and reports failures', async () => {
    const { exports: model } = await loadModel()
    const outcome = model.listOutcomeOf(okEnvelope({
      entries: [
        ...ROWS,
        { key: 'sparse' }, // missing everything else
      ],
    }))
    expect(outcome.kind).toBe('ok')
    expect(outcome.rows).toHaveLength(5)
    expect(outcome.rows[4]).toEqual({
      key: 'sparse', entryType: 'unknown',
      summary: '',
      readCount: 0, subscribeCount: 0, updatedAt: 0,
    })
    expect(outcome.rows[0].content).toBeUndefined()
    expect(model.listOutcomeOf({ ok: false, error: { code: 'gateway/internal', message: 'down' } })).toEqual({ kind: 'failed', message: 'down' })
  })

  it('readOutcomeOf reports unknown keys by absence, never as an error', async () => {
    const { exports: model } = await loadModel()
    const withContent = { ...ROWS[0], content: 'full body' }
    const outcome = model.readOutcomeOf(okEnvelope({ entries: [withContent] }), ['alpha-map', 'ghost-key'])
    expect(outcome.kind).toBe('ok')
    expect(outcome.entries[0].content).toBe('full body')
    expect(outcome.missing).toEqual(['ghost-key'])
    expect(model.readOutcomeOf({ ok: false, error: { message: 'down' } }, ['a']).kind).toBe('failed')
  })

  it('applyOutcomeOf: acquired carries token+expiresAt, contention carries the holder and the auto-subscription', async () => {
    const { exports: model } = await loadModel()
    expect(model.applyOutcomeOf(okEnvelope({ acquired: true, token: 't', expiresAt: 1234 })))
      .toEqual({ kind: 'acquired', token: 't', expiresAt: 1234 })
    expect(model.applyOutcomeOf(okEnvelope({ acquired: false, holder: 'agent-b', subscribed: true })))
      .toEqual({ kind: 'contended', holder: 'agent-b', subscribed: true })
    expect(model.applyOutcomeOf({ ok: false, error: { message: 'down' } }).kind).toBe('failed')
  })

  it('writeOutcomeOf / removeOutcomeOf fold the remote’s { ok:false, error } domain failures into values', async () => {
    const { exports: model } = await loadModel()
    expect(model.writeOutcomeOf(okEnvelope({ ok: true, revision: 3 }))).toEqual({ kind: 'saved', revision: 3 })
    const noAuthority = model.writeOutcomeOf(okEnvelope({ ok: false, error: 'write authority for "k" is not held by this session; acquire it first' }))
    expect(noAuthority.kind).toBe('failed')
    expect(noAuthority.message).toContain('not held')
    expect(model.writeOutcomeOf({ ok: false, error: { message: 'down' } }).kind).toBe('failed')
    expect(model.removeOutcomeOf(okEnvelope({ ok: true }))).toEqual({ kind: 'removed' })
    expect(model.removeOutcomeOf(okEnvelope({ ok: false, error: 'blackboard key "k" does not exist' })).kind).toBe('failed')
  })
})

describe('client.blackboard-model: grouping, filter, search', () => {
  it('filters by exact entryType and by the kernel haystack (key + summary, case-insensitive)', async () => {
    const { exports: model } = await loadModel()
    expect(model.filterEntries(ROWS, { type: 'map' }).map((row) => row.key)).toEqual(['alpha-map', 'gamma-map'])
    expect(model.filterEntries(ROWS, { query: 'WHAT HOLDS' }).map((row) => row.key)).toEqual(['beta-contract'])
    expect(model.filterEntries(ROWS, { query: 'does not work' }).map((row) => row.key)).toEqual(['delta-deadend'])
    expect(model.filterEntries(ROWS, { query: 'alpha' }).map((row) => row.key)).toEqual(['alpha-map'])
    expect(model.filterEntries(ROWS, { type: 'map', query: 'second' }).map((row) => row.key)).toEqual(['gamma-map'])
    // empty/blank queries and unknown types filter nothing
    expect(model.filterEntries(ROWS, { query: '   ' })).toHaveLength(4)
    expect(model.filterEntries(ROWS, { type: 'nope' })).toHaveLength(4)
    expect(model.filterEntries(ROWS, {})).toHaveLength(4)
    expect(model.filterEntries(ROWS, { query: 'nothing matches this' })).toHaveLength(0)
  })

  it('groups by entryType in the enum order with key-sorted rows; unknown types trail', async () => {
    const { exports: model } = await loadModel()
    const exotic = { key: 'zzz-custom', entryType: 'custom-kind', summary: 'x', readCount: 0, subscribeCount: 0, updatedAt: 5000 }
    const groups = model.groupEntries([...ROWS, exotic])
    expect(groups.map((group) => group.type)).toEqual(['map', 'contract', 'deadend', 'custom-kind'])
    expect(groups[0].rows.map((row) => row.key)).toEqual(['alpha-map', 'gamma-map'])
    expect(groups[2].rows[0].key).toBe('delta-deadend')
    expect(model.groupEntries([])).toEqual([])
    expect(model.ENTRY_TYPES).toEqual(['map', 'contract', 'deadend', 'wiring', 'recipe', 'why'])
  })
})

describe('client.blackboard-model: token countdown', () => {
  it('held while the budget lasts, expired at zero', async () => {
    const { exports: model } = await loadModel()
    expect(model.tokenCountdownOf(10_000, 4_000)).toEqual({ phase: 'held', remainingMs: 6_000 })
    expect(model.tokenCountdownOf(10_000, 10_000)).toEqual({ phase: 'expired', remainingMs: 0 })
    expect(model.tokenCountdownOf(10_000, 10_001).phase).toBe('expired')
    expect(model.tokenCountdownOf(undefined, 0).phase).toBe('expired')
  })

  it('formats the remaining budget compactly', async () => {
    const { exports: model } = await loadModel()
    expect(model.formatRemainingMs(59_000)).toBe('59s')
    expect(model.formatRemainingMs(61_000)).toBe('1m 01s')
    expect(model.formatRemainingMs(2_520_000)).toBe('42m 00s')
    expect(model.formatRemainingMs(3_780_000)).toBe('1h 03m')
    expect(model.formatRemainingMs(0)).toBe('0s')
    expect(model.formatRemainingMs(-5)).toBe('0s')
  })
})

describe('client.blackboard-model: contention → subscribe-and-notify flow', () => {
  it('the full watch lifecycle against the mocked carrier: contended apply → watching → acquired flip releases with the expiry', async () => {
    const { exports: model } = await loadModel()
    // The key starts held by another agent, then frees.
    let free = false
    const remote = fakeRemote({
      apply: () => free
        ? okEnvelope({ acquired: true, token: 'tok-2', expiresAt: 88_000 })
        : okEnvelope({ acquired: false, holder: 'agent-b', subscribed: true }),
    })
    const channel = model.createBlackboardChannel(remote.rawCall, 'session-1')
    // 1. the user's edit click is contended — the server auto-subscribed us
    const first = model.applyOutcomeOf(await channel.apply('alpha-map'))
    expect(first).toEqual({ kind: 'contended', holder: 'agent-b', subscribed: true })
    // 2. the panel enters the watch state
    let watch = model.watchStart('alpha-map', first.holder)
    expect(watch).toEqual({ phase: 'watching', key: 'alpha-map', holder: 'agent-b', pollErrors: 0 })
    // 3. polls while contended keep watching (holder refreshes, no error debt)
    watch = model.watchAfterPoll(watch, model.applyOutcomeOf(await channel.apply('alpha-map')))
    expect(watch.phase).toBe('watching')
    expect(watch.holder).toBe('agent-b')
    // 4. the key frees: the poll's apply itself grants the authority
    free = true
    const flip = model.applyOutcomeOf(await channel.apply('alpha-map'))
    expect(flip.kind).toBe('acquired')
    watch = model.watchAfterPoll(watch, flip)
    expect(watch).toEqual({ phase: 'released', key: 'alpha-map', expiresAt: 88_000 })
    // 5. the countdown runs from the released expiry
    expect(model.tokenCountdownOf(watch.expiresAt, 80_000)).toEqual({ phase: 'held', remainingMs: 8_000 })
  })

  it('carrier failures count toward the give-up cap, then the watch fails explicitly', async () => {
    const { exports: model } = await loadModel()
    let watch = model.watchStart('k', 'agent-b')
    const failure = { kind: 'failed', message: 'offline' }
    watch = model.watchAfterPoll(watch, failure)
    expect(watch).toEqual({ phase: 'watching', key: 'k', holder: 'agent-b', pollErrors: 1 })
    watch = model.watchAfterPoll(watch, failure)
    expect(watch.pollErrors).toBe(2)
    watch = model.watchAfterPoll(watch, failure)
    expect(watch).toEqual({ phase: 'failed', key: 'k', message: 'offline' })
    // a successful contended poll resets the error debt
    let recovered = model.watchStart('k', 'agent-b')
    recovered = model.watchAfterPoll(recovered, failure)
    recovered = model.watchAfterPoll(recovered, { kind: 'contended', holder: 'agent-c', subscribed: true })
    expect(recovered).toEqual({ phase: 'watching', key: 'k', holder: 'agent-c', pollErrors: 0 })
    // a settled watch ignores further polls
    const released = { phase: 'released', key: 'k', expiresAt: 1 }
    expect(model.watchAfterPoll(released, failure)).toBe(released)
    expect(model.WATCH_GIVE_UP_AFTER).toBe(3)
  })
})

describe('client.blackboard-model: poll refresh staleness by updatedAt', () => {
  it('diffs listings into changed (updatedAt moved) and removed keys', async () => {
    const { exports: model } = await loadModel()
    const prev = [
      { key: 'a', updatedAt: 100 },
      { key: 'b', updatedAt: 200 },
      { key: 'c', updatedAt: 300 },
    ]
    const next = [
      { key: 'a', updatedAt: 100 }, // untouched
      { key: 'b', updatedAt: 250 }, // written elsewhere
      { key: 'd', updatedAt: 400 }, // new elsewhere
    ]
    expect(model.staleKeysOf(prev, next)).toEqual({ changed: ['b'], removed: ['c'] })
    expect(model.staleKeysOf([], next)).toEqual({ changed: [], removed: [] })
    expect(model.staleKeysOf(prev, prev)).toEqual({ changed: [], removed: [] })
  })

  it('the open detail re-reads only when its row moved; disappearance is the gone branch', async () => {
    const { exports: model } = await loadModel()
    const detail = { key: 'b', updatedAt: 200 }
    expect(model.detailNeedsReread(detail, [{ key: 'b', updatedAt: 250 }])).toBe(true)
    expect(model.detailNeedsReread(detail, [{ key: 'b', updatedAt: 200 }])).toBe(false)
    expect(model.detailNeedsReread(detail, [])).toBe(false) // absent row → view's gone branch, not a re-read
    expect(model.detailNeedsReread(null, [{ key: 'b', updatedAt: 250 }])).toBe(false)
  })
})

describe('client.blackboard-model: editor draft', () => {
  it('seeds empty/update drafts and validates against the kernel gate', async () => {
    const { exports: model } = await loadModel()
    expect(model.emptyEditorDraft()).toEqual({ key: '', entryType: 'map', summary: '', content: '' })
    const entry = {
      key: 'alpha-map', entryType: 'map',
      summary: 'f',
      content: 'body', readCount: 1, subscribeCount: 0, updatedAt: 1,
    }
    expect(model.editorDraftFromEntry(entry)).toEqual({ key: 'alpha-map', entryType: 'map', summary: 'f', content: 'body' })
    // every required field named
    const blank = model.editorErrorsOf(model.emptyEditorDraft())
    expect(blank).toEqual({ key: 'required', summary: 'required', content: 'required' })
    // the kernel key rule: letter/digit first, then letters digits . _ - /
    expect(model.editorErrorsOf({ ...entry, key: '-bad' }).key).toBe('invalid')
    expect(model.editorErrorsOf({ ...entry, key: 'has space' }).key).toBe('invalid')
    expect(model.editorErrorsOf({ ...entry, entryType: 'nope' }).entryType).toBe('invalid')
    expect(model.editorErrorsOf(model.editorDraftFromEntry(entry))).toEqual({})
    // the write payload trims and re-assembles the summary triple
    expect(model.editorWritePayload({ key: ' k ', entryType: 'why', summary: ' f ', content: 'body' }))
      .toEqual({ key: 'k', entryType: 'why', summary: 'f', content: 'body' })
  })
})

// ---- view smoke test: render states over the panel chunk ----

function makeReactStub(counts) {
  const reactState = []
  let hookCursor = 0
  return {
    reset() { reactState.length = 0 },
    begin() { hookCursor = 0 },
    useState(initial) {
      counts.useState += 1
      const at = hookCursor++
      if (!(at in reactState)) reactState[at] = [typeof initial === 'function' ? initial() : initial, (next) => {
        reactState[at][0] = typeof next === 'function' ? next(reactState[at][0]) : next
      }]
      return reactState[at]
    },
    useEffect(fn, deps) {
      counts.useEffect += 1
      const at = hookCursor++
      const slot = reactState[at]
      // Faithful-enough deps tracking: no deps array runs every render; a
      // deps array re-runs only when an element moved (Object.is) — the
      // channel-keyed effects re-run when the resolved board id swapped the
      // channel, exactly like React.
      const changed = slot === undefined || deps === undefined || slot.deps === undefined || deps.length !== slot.deps.length || deps.some((dep, index) => !Object.is(dep, slot.deps[index]))
      if (changed) { slot?.cleanup?.(); reactState[at] = { cleanup: fn(), deps } }
      return undefined
    },
    useMemo(fn, deps) {
      const slot = this.useRef(null)
      if (!slot.current || deps.some((d, i) => !Object.is(d, slot.current.deps[i]))) slot.current = { deps, value: fn() }
      return slot.current.value
    },
    useRef(initial) {
      const at = hookCursor++
      if (!(at in reactState)) reactState[at] = { current: initial }
      return reactState[at]
    },
  }
}

const requireStubFor = (reactStub) => (name) => {
  if (name === 'react') return reactStub
  if (name === 'react/jsx-runtime') return { jsx: (t, p) => ({ __type: t, ...(p ?? {}) }), jsxs: (t, p) => ({ __type: t, ...(p ?? {}) }) }
  throw new Error(`unexpected require ${name}`)
}

function findAll(node, pred, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  return findAll(node.children, pred, out)
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

test('the panel renders loading → grouped list → detail → create form with a stable hook count', async () => {
  const counts = { useState: 0, useEffect: 0 }
  const reactStub = makeReactStub(counts)
  const { exports: model } = await loadModel()
  const { exports: panel } = await loadClientChunk('lib/client.blackboard-panel.js', requireStubFor(reactStub))
  const { BlackboardPanel } = panel
  const entry = { ...ROWS[0], content: 'the full evidence body' }
  let changes = 0
  const remote = fakeRemote({
    list: () => okEnvelope({ entries: ROWS }),
    read: () => okEnvelope({ entries: [entry] }),
    apply: () => okEnvelope({ acquired: true, token: 'token', expiresAt: Date.now() + 5000 }),
    write: () => okEnvelope({ ok: true, revision: 1 }),
  })
  const props = {
    sessionId: 's1',
    model,
    t: (key) => key, // every dictionary lookup "misses" → in-code fallbacks render
    callBoard: remote.rawCall,
    onBoardChanged: () => { changes++ },
    pollMs: 0, // no intervals under the synchronous effect stub
    watchMs: 0,
  }
  reactStub.reset()
  const renders = []
  const renderOnce = () => {
    counts.useState = 0
    counts.useEffect = 0
    reactStub.begin()
    const out = BlackboardPanel(props)
    renders.push(`${counts.useState}/${counts.useEffect}`)
    return out
  }

  // loading: the a11y status line announces the state
  renderOnce()
  await flush()
  // the resolve round-trip precedes the channel: one more settle before the list lands
  renderOnce()
  await flush()
  const loaded = renderOnce()
  expect(findAll(loaded, (node) => node.children === '4 entries')).toHaveLength(1)
  // type filter chips: All + the six entry types (localizable labels → raw fallbacks here)
  expect(findAll(loaded, (node) => node['aria-pressed'] !== undefined)).toHaveLength(7)
  // group titles in enum order with counts (map ×2, contract ×1, deadend ×1)
  const groupTitles = findAll(loaded, (node) => node.style?.position === 'sticky')
  expect(groupTitles).toHaveLength(3)
  // rows carry the usage counts through the meta template
  expect(findAll(loaded, (node) => node.children === '4 reads · 1 watching')).toHaveLength(1)
  // the search input is present
  expect(findAll(loaded, (node) => node.placeholder === 'Search')).toHaveLength(1)

  // open the detail of the first row (rows render role="button")
  const row = findAll(loaded, (node) => node.role === 'button' && typeof node.onClick === 'function')[0]
  row.onClick()
  renderOnce() // mirror the detail ref before the read settles
  await flush()
  const detail = renderOnce()
  expect(findAll(detail, (node) => node.children === 'the full evidence body')).toHaveLength(1)
  expect(findAll(detail, (node) => node.children === 'Edit')).toHaveLength(1)
  expect(findAll(detail, (node) => node.children === 'Delete')).toHaveLength(1)
  // the summary + content blocks render
  for (const label of ['Summary', 'Content']) {
    expect(findAll(detail, (node) => node.children === label).length).toBeGreaterThanOrEqual(1)
  }

  // back to the list, then open the create form
  const back = findAll(detail, (node) => node['aria-label'] === 'Back')[0]
  back.onClick()
  renderOnce()
  await flush()
  const listAgain = renderOnce()
  const createButton = findAll(listAgain, (node) => node['aria-label'] === 'New entry' && typeof node.onClick === 'function')[0]
  createButton.onClick()
  const form = renderOnce()
  // the type select offers the six enum values
  const typeSelect = findAll(form, (node) => node.__type === 'select')[0]
  expect(typeSelect.children.map((option) => option.value)).toEqual(['map', 'contract', 'deadend', 'wiring', 'recipe', 'why'])
  // saving an empty draft refuses client-side and names every required field
  const save = findAll(form, (node) => node.children === 'Save' && typeof node.onClick === 'function')[0]
  save.onClick()
  const validated = renderOnce()
  expect(findAll(validated, (node) => node.children === 'Required.').length).toBe(3)
  // no write ever hit the wire
  expect(remote.calls.filter((call) => call.endpoint === 'weirBlackboard/write')).toHaveLength(0)
  expect(changes).toBe(0)
  const fields = findAll(validated, node => ['input', 'textarea'].includes(node.__type) && typeof node.onChange === 'function')
  for (const node of fields) if (!node.placeholder?.startsWith('Entry keys')) node.onChange({ target: { value: node.__type === 'textarea' ? 'evidence' : 'new-key' } })
  findAll(renderOnce(), node => node.children === 'Save')[0].onClick()
  await flush()
  expect(changes).toBe(1)

  // hook-count stability across every transition (React #310 guard)
  expect(new Set(renders).size).toBe(1)
  expect(counts.useEffect).toBeGreaterThanOrEqual(1)
})

test('the panel settles the explicit unavailable state when the channel degrades', async () => {
  const counts = { useState: 0, useEffect: 0 }
  const reactStub = makeReactStub(counts)
  const { exports: model } = await loadModel()
  const { exports: panel } = await loadClientChunk('lib/client.blackboard-panel.js', requireStubFor(reactStub))
  const remote = fakeRemote({
    list: () => ({ ok: false, error: { code: 'gateway/internal', message: 'blackboard remote is not offered (non-Weir preset or unmounted bridge)' } }),
  })
  const props = { sessionId: 's1', model, t: (key) => key, callBoard: remote.rawCall, pollMs: 0, watchMs: 0 }
  reactStub.reset()
  reactStub.begin()
  panel.BlackboardPanel(props)
  await flush()
  // the resolve round-trip precedes the channel: one more settle before the list lands
  reactStub.begin()
  panel.BlackboardPanel(props)
  await flush()
  reactStub.begin()
  const rendered = panel.BlackboardPanel(props)
  // StatePanel is a function component the jsx stub never invokes — its
  // props (title/description/action) sit on the element object itself.
  const statePanels = findAll(rendered, (node) => node.title === 'Blackboard unavailable for this session.')
  expect(statePanels).toHaveLength(1)
  // the server's own failure text surfaces as the description
  expect(String(statePanels[0].description)).toContain('not offered')
  // and the retry affordance re-calls the listing
  statePanels[0].action.onClick()
  await flush()
  expect(remote.calls.filter((call) => call.endpoint === 'weirBlackboard/list').length).toBeGreaterThanOrEqual(2)
})

test('the panel renders the promoted badge, disables editing, and gates the promotion button', async () => {
  const counts = { useState: 0, useEffect: 0 }
  const reactStub = makeReactStub(counts)
  const { exports: model } = await loadModel()
  const { exports: panel } = await loadClientChunk('lib/client.blackboard-panel.js', requireStubFor(reactStub))
  const { BlackboardPanel } = panel
  const promoted = { ...ROWS[0], promoted: { destination: 'docs/spikes.md', at: 5000 } }
  const rows = [promoted, ROWS[1]]
  const remote = fakeRemote({
    list: () => okEnvelope({ entries: rows }),
    read: () => okEnvelope({ entries: [{ ...promoted, content: 'durable copy already landed' }] }),
    requestPromotion: () => okEnvelope({ ok: true }),
  })
  const props = {
    sessionId: 's1',
    model,
    t: (key) => key,
    callBoard: remote.rawCall,
    pollMs: 0,
    watchMs: 0,
  }
  reactStub.reset()
  const renderOnce = () => {
    counts.useState = 0
    counts.useEffect = 0
    reactStub.begin()
    return BlackboardPanel(props)
  }
  renderOnce()
  await flush()
  // the resolve round-trip precedes the channel: one more settle before the list lands
  renderOnce()
  await flush()
  const loaded = renderOnce()
  // The header shows the promotion button (a non-promoted entry exists) and the promoted row shows the badge.
  expect(findAll(loaded, (node) => node['aria-label'] === 'Evaluate for promotion')).toHaveLength(1)
  expect(findAll(loaded, (node) => node.children === 'promoted')).toHaveLength(1)
  // Open the promoted entry's detail: the badge renders, Edit/Delete are gone, the read-only note shows.
  const row = findAll(loaded, (node) => node.role === 'button' && typeof node.onClick === 'function')[0]
  row.onClick()
  renderOnce()
  await flush()
  const detail = renderOnce()
  expect(findAll(detail, (node) => node.children === 'promoted')).toHaveLength(1)
  expect(findAll(detail, (node) => node.children === 'Edit')).toHaveLength(0)
  expect(findAll(detail, (node) => node.children === 'Delete')).toHaveLength(0)
  expect(findAll(detail, (node) => typeof node.children === 'string' && node.children.includes('read-only'))).toHaveLength(1)
  // The promotion button works: clicking it calls requestPromotion and reports the notice.
  const promoteButton = findAll(loaded, (node) => node['aria-label'] === 'Evaluate for promotion')[0]
  promoteButton.onClick()
  await flush()
  const after = renderOnce()
  expect(findAll(after, (node) => typeof node.children === 'string' && node.children.includes('promotion-evaluation request'))).toHaveLength(1)
  expect(remote.calls.some((call) => call.endpoint === 'weirBlackboard/requestPromotion')).toBe(true)
})

test('the panel binds the root board resolve names and shows the parent-board note on a subagent page', async () => {
  const counts = { useState: 0, useEffect: 0 }
  const reactStub = makeReactStub(counts)
  const { exports: model } = await loadModel()
  const { exports: panel } = await loadClientChunk('lib/client.blackboard-panel.js', requireStubFor(reactStub))
  const remote = fakeRemote({
    resolve: () => okEnvelope({ sessionId: 'root-1' }),
    list: () => okEnvelope({ entries: ROWS }),
  })
  const props = { sessionId: 'child-1', model, t: (key) => key, callBoard: remote.rawCall, pollMs: 0, watchMs: 0 }
  reactStub.reset()
  const renderOnce = () => {
    counts.useState = 0
    counts.useEffect = 0
    reactStub.begin()
    return panel.BlackboardPanel(props)
  }
  renderOnce()
  await flush()
  renderOnce()
  await flush()
  const loaded = renderOnce()
  // the channel keys on the resolved root: every board verb targets the root id
  const lists = remote.calls.filter((call) => call.endpoint === 'weirBlackboard/list')
  expect(lists.length).toBeGreaterThanOrEqual(1)
  expect(lists.every((call) => call.payload.args.agentId === 'root-1')).toBe(true)
  // the parent-board note renders on the list view
  expect(findAll(loaded, (node) => node.children === "Showing the parent conversation's board.")).toHaveLength(1)
  // and the list itself loaded through the root channel
  expect(findAll(loaded, (node) => node.children === '4 entries')).toHaveLength(1)
})

test('a failed resolve falls back to the browsing session id without the parent-board note', async () => {
  const counts = { useState: 0, useEffect: 0 }
  const reactStub = makeReactStub(counts)
  const { exports: model } = await loadModel()
  const { exports: panel } = await loadClientChunk('lib/client.blackboard-panel.js', requireStubFor(reactStub))
  // no resolve handler: the gateway's invocation-unavailable envelope folds to { ok:false }
  const remote = fakeRemote({
    list: () => okEnvelope({ entries: ROWS }),
  })
  const props = { sessionId: 'child-1', model, t: (key) => key, callBoard: remote.rawCall, pollMs: 0, watchMs: 0 }
  reactStub.reset()
  const renderOnce = () => {
    counts.useState = 0
    counts.useEffect = 0
    reactStub.begin()
    return panel.BlackboardPanel(props)
  }
  renderOnce()
  await flush()
  renderOnce()
  await flush()
  const loaded = renderOnce()
  // the fallback keeps the browsing id — the pre-resolve behavior
  const lists = remote.calls.filter((call) => call.endpoint === 'weirBlackboard/list')
  expect(lists.length).toBeGreaterThanOrEqual(1)
  expect(lists.every((call) => call.payload.args.agentId === 'child-1')).toBe(true)
  expect(findAll(loaded, (node) => node.children === "Showing the parent conversation's board.")).toHaveLength(0)
  expect(findAll(loaded, (node) => node.children === '4 entries')).toHaveLength(1)
})

test('echo-guard: the pre-registration window renders in-code fallbacks, and a late registration swaps in the real strings without a remount', async () => {
  // The dictionary for the panel rides the blackboard chunk's data face and
  // registers when the chunk arrives (lib/client.js registerChunkDictionaries).
  // This pins the contract for the window in between: the slot-bound t echoes
  // the raw key, the panel's echo-guard (lib/client.blackboard-panel.js) shows
  // the in-code fallback; once the registration lands, the revision re-render
  // resolves the real string on the SAME mounted instance (hook state kept).
  const counts = { useState: 0, useEffect: 0 }
  const reactStub = makeReactStub(counts)
  const { exports: model } = await loadModel()
  const { exports: panel } = await loadClientChunk('lib/client.blackboard-panel.js', requireStubFor(reactStub))
  const remote = fakeRemote({ list: () => okEnvelope({ entries: ROWS }) })
  const base = { sessionId: 's1', model, t: (key) => key, callBoard: remote.rawCall, pollMs: 0, watchMs: 0 }
  reactStub.reset()
  const renderOnce = (props) => {
    reactStub.begin()
    return panel.BlackboardPanel(props)
  }
  renderOnce(base)
  await flush()
  renderOnce(base)
  await flush()
  const fallbackTree = renderOnce(base)
  // unregistered: in-code fallbacks, never the raw dotted keys
  expect(findAll(fallbackTree, (node) => node.children === '4 entries')).toHaveLength(1)
  expect(findAll(fallbackTree, (node) => node.placeholder === 'Search')).toHaveLength(1)
  expect(findAll(fallbackTree, (node) => node.children === 'blackboard.entries')).toHaveLength(0)

  // registered (late): the same instance re-renders the registered strings
  const registered = { ...base, t: (key) => ({ 'blackboard.entries': '{n} entries · registered', 'blackboard.search': 'Search · registered' })[key] ?? key }
  const resolvedTree = renderOnce(registered)
  expect(findAll(resolvedTree, (node) => node.children === '4 entries · registered')).toHaveLength(1)
  expect(findAll(resolvedTree, (node) => node.placeholder === 'Search · registered')).toHaveLength(1)
})
