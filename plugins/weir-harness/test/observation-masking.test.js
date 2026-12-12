import assert from 'node:assert/strict'
import test from 'node:test'
import * as masking from '../src/context-guard/observation-masking.js'

const options = { maskKeepRecentSteps: 6, maskMinResultChars: 1500, maskMinReclaimTokens: 12000, reuseSteps: 30, effectivePenaltyRatio: 25 }
const result = (seq, fields = {}) => ({ seq, originalSeq: seq, absoluteStep: 1, toolName: 'bash',
  anchorPaths: [], anchorPathsComplete: true, charCount: 2500, originalCharCount: 2500,
  supersededByEdit: false, mutation: false, masked: false, isError: false,
  ...fields })
const node = (seq, tokens = 6155, heuristicTokens = tokens) => ({ seq, tokens, heuristicTokens })
const quote = (entry, measured) => ({ pointer: masking.formatObservationPointer(entry, 10), visibleTokens: measured.tokens, pointerTokens: 155 })
const select = (entries, nodes, overrides, price = quote) => masking.selectObservationMasks(entries, 10, { ...options, ...overrides }, nodes, price)

test('selects one priced batch at the inclusive floor in surface order, not by age or edit status', () => {
  const ordinary = result(1, { seq: 99 }) // A native trim kept the earlier surface position.
  const superseded = result(2, { toolName: 'read', supersededByEdit: true, targetPath: '/src/a.js' })
  const results = [superseded, ordinary], nodes = [node(99), node(2)]
  const batch = select(results, nodes)
  assert.deepEqual(batch.entries.map(entry => entry.seq), [99, 2])
  assert.equal(batch.reclaimedTokens, 12000)
  assert.equal(batch.invalidatedTokens, 310)
  assert.match(batch.entries[1].pointer, /read.*\/src\/a\.js.*2500 characters.*9 steps ago/s)
  assert.match(batch.entries[1].pointer, /reread_observation\(\{"seq":2\}\)/)
  assert.equal(select(results, nodes, { maskMinReclaimTokens: 12001 }), null)
})

test('design vectors: score 388000 at 50k context and 483500 instead of -829500 at the older read', () => {
  const early = result(1, { toolName: 'read', supersededByEdit: true }), late = result(3)
  const price = (entry, measured) => ({ ...quote(entry, measured), pointerTokens: entry.seq === 1 ? 100 : 300 })
  const score = batch => 30 * batch.reclaimedTokens - 25 * batch.invalidatedTokens
  const low = select([late], [node(2, 18_000), node(3, 21_900), node(4, 10_100)], {}, price)
  assert.equal(score(low), 388000)
  const quotes = []
  const best = select([early, late], [node(1, 3500), node(2, 56_500), node(3, 25_000), node(4, 10_000)], {}, (entry, measured) => {
    quotes.push(entry.seq)
    return price(entry, measured)
  })
  assert.deepEqual(best.entries.map(entry => entry.seq), [3])
  assert.deepEqual([best.reclaimedTokens, best.invalidatedTokens, score(best)], [24_700, 10_300, 483500])
  assert.deepEqual(quotes, [1, 3])
})

test('keeps recent, failed, short, ambiguous and mutating results out before quoting', () => {
  const observations = [
    result(1, { isError: true }),
    result(2, { seq: 32, toolName: 'read', anchorPaths: ['/a', '/b'] }),
    result(3, { toolName: 'grep', anchorPaths: ['/a'] }),
    result(4, { toolName: 'grep', anchorPathsComplete: false }),
    result(5, { absoluteStep: 5 }),
    result(6, { absoluteStep: 4, charCount: 1500 }),
    result(7, { charCount: 1499 }),
    result(8, { toolName: 'lsp_rename' }),
    result(9, { mutation: true }),
    result(10, { toolName: 'hash_edit' }),
    result(11, { toolName: 'lsp_symbols', masked: true }),
    result(12, { isError: true, toolName: 'delegate' }),
    result(13, { absoluteStep: 0 }),
    result(14, { toolName: 'lsp_unknown' }),
    ...['write', 'delegate', 'ask_user_question', 'skill', 'compact_context'].map((toolName, i) => result(15 + i, { toolName })),
  ]
  const nodes = observations.map(entry => node(entry.seq))
  const lookedUp = []
  const batch = select(observations, nodes, { effectivePenaltyRatio: 0 }, (entry, measured) => { lookedUp.push(entry.seq); return quote(entry, measured) })
  assert.deepEqual(lookedUp, [1, 6])
  assert.deepEqual(batch.entries.map(entry => entry.seq), [1, 6])
  assert.equal(select(observations, nodes, {}, (entry, measured) => entry.seq === 1 ? null : quote(entry, measured)), null)
})


test('compares exact large products, rejects nonpositive scores and keeps the later equal-score cut', () => {
  const price = (entry, measured) => ({ ...quote(entry, measured), pointerTokens: entry.seq === 1 ? 2 : 0 })
  const entries = [result(1), result(2)]
  const policy = { maskMinReclaimTokens: 1, reuseSteps: 1, effectivePenaltyRatio: 1 }
  const tied = select(entries, [node(1, 4), node(2, 2)], policy, price)
  assert.deepEqual(tied.entries.map(entry => entry.seq), [2])
  const huge = Number.MAX_SAFE_INTEGER
  assert.equal(select([result(1)], [node(1, 11), node(2, 7)], policy, price), null, 'zero score')
  assert.equal(select([result(1)], [node(1, 10), node(2, 7)], policy, price), null, 'negative score')
  // Choosing the earlier cut adds 3D - 2α = 1, despite both products exceeding 2^53.
  const saving = 6_004_799_503_160_661
  const exact = select(entries, [node(1, saving + 2), node(2, 2)], { ...policy, reuseSteps: 3, effectivePenaltyRatio: huge }, price)
  assert.deepEqual(exact.entries.map(entry => entry.seq), [1, 2])
})

test('matches an exhaustive subset oracle on small mixed surfaces', () => {
  const base = { reuseSteps: 3, effectivePenaltyRatio: 2, maskMinReclaimTokens: 2 }
  for (let mask = 0; mask < 64; mask++) for (const penalty of [0, 2, 7]) {
    const nodes = [node(91, 5), node(4, 1 + (mask % 4)), node(10, 10), node(12, 9), node(15, 7), node(20, 4)]
    const quotes = nodes.map((measured, index) => mask & (1 << index) ? Math.max(0, measured.tokens - 2) : 0)
    const entries = nodes.filter((_node, index) => quotes[index] > 0).map(({ seq }) => result(seq)).reverse()
    let best = null
    for (let subset = 1; subset < 1 << nodes.length; subset++) {
      const chosen = nodes.map((_node, index) => index).filter(index => subset & (1 << index))
      if (chosen.some(index => !quotes[index])) continue
      const cut = chosen[0]
      const d = chosen.reduce((sum, index) => sum + quotes[index], 0)
      const s = nodes.slice(cut).reduce((sum, row) => sum + row.tokens, 0) - d
      const score = 3 * d - penalty * s
      if (d >= 2 && score > 0 && (!best || score > best.score || (score === best.score && cut > best.cut))) {
        best = { score, cut, d, s, seqs: chosen.map(index => nodes[index].seq) }
      }
    }
    const actual = select(entries, nodes, { ...base, effectivePenaltyRatio: penalty }, (entry, measured) => ({ ...quote(entry, measured), pointerTokens: 2 }))
    assert.deepEqual(actual && [actual.entries.map(entry => entry.seq), actual.reclaimedTokens, actual.invalidatedTokens], best && [best.seqs, best.d, best.s])
  }
})

test('requires a positional and internally consistent measurement, independent of total pressure', () => {
  const surface = [90, 13] // Pruned node followed by a lower seq attachment.
  const nodes = [node(90, 6200), node(13, 900, 100)]
  const measurement = { logRevision: 100, totalTokens: 50_000, surfaceTokens: 7100, nodes }
  assert.equal(masking.alignedMeasurement(measurement, 100, surface), true)
  for (const wrong of [{ logRevision: 99 }, { nodes: [...nodes].reverse() }, { nodes: nodes.slice(1) },
    { nodes: [node(90, 6200), node(90, 900)] }, { nodes: [node(90, -6200), nodes[1]] }, { nodes: [node(90, 6200, NaN), nodes[1]] },
    { surfaceTokens: 7000 }, { totalTokens: 1.5 }, { nodes: [node(90, Number.MAX_SAFE_INTEGER), nodes[1]] }]) {
    assert.equal(masking.alignedMeasurement({ ...measurement, ...wrong }, 100, surface), false)
  }
  assert.equal(masking.alignedMeasurement({ ...measurement, nodes: [nodes[0], node(90, 900)] }, 100, [90, 90]), false)
  const policy = { maskMinReclaimTokens: 1, effectivePenaltyRatio: 0 }
  const entries = [result(90), result(13)]
  for (const wrong of [{ visibleTokens: 899 }, { pointerTokens: -1 }, { pointerTokens: Infinity }]) {
    assert.equal(select(entries, [nodes[0], node(13, 900)], policy, (entry, measured) => ({ ...quote(entry, measured), ...entry.seq === 13 && wrong })), null)
  }
  assert.equal(select(entries, nodes, policy), null, 'text quote conflicts with heuristicTokens')
  const valid = select(entries, nodes, policy, (entry, measured) => entry.seq === 13 ? null : quote(entry, measured))
  assert.deepEqual([valid.reclaimedTokens, valid.invalidatedTokens], [6045, 1055], 'unreadable attachment stays in the suffix')
  const noSavings = select(entries, [nodes[0], node(13, 900)], policy, (entry, measured) => ({ ...quote(entry, measured), pointerTokens: entry.seq === 13 ? 900 : 155 }))
  assert.deepEqual(noSavings.entries.map(entry => entry.seq), [90])
})

test('uses the origin of a native trim and never formats command text as a recovery hint', () => {
  const entry = result(50, { originalSeq: 2, argsPreview: 'secret token', targetPath: 'secret command' })
  const pointer = masking.formatObservationPointer(entry, 10)
  assert.match(pointer, /bash: 2500 characters, 9 steps ago/)
  assert.match(pointer, /reread_observation\(\{"seq":2\}\)/)
  assert.doesNotMatch(pointer, /secret|rerun/)
})

// Optional installed-runtime canary; no profile, provider calls or disk session.
// ELECTRON_RUN_AS_NODE=1 <Desktop executable> --test <this file>
test('installed DSH publishes the entire batch atomically and reprices live and replayed surfaces', {
  skip: !process.versions.electron || !process.env.WEIR_MASK_NATIVE_PACKAGES,
}, async t => {
  const load = name => import(`${process.env.WEIR_MASK_NATIVE_PACKAGES}/${name}/lib/index.js`)
  const { apply } = await import('../src/context-guard/index.js')
  const { Context } = await load('cordis')
  const { Session, SessionStore, interruptedTurnClosers } = await load('dsh-session')
  const { SessionQueryEngine } = await load('dsh-session-query')
  const { agentEvents } = await load('dsh-agent')
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  for (const name of ['dsh-session-projection', 'dsh-token-meter', 'dsh-system-prompt', 'dsh-tools', 'dsh-compaction-tool-result-pruner']) {
    await ctx.plugin((await load(name)).default)
  }
  await ctx.plugin(SessionQueryEngine)
  const session = ctx.get('sessions').create('observation-mask-probe')
  const agent = { id: session.id, session, status: 'running', inject() { throw Error('unexpected injection') } }
  const settings = { maskMinReclaimTokens: 1400 }
  ctx.reflect.provide('agents', { get: id => id === agent.id ? agent : undefined })
  ctx.reflect.provide('weirSettings', { get: () => settings })
  ctx.reflect.provide('llm', { imageRequestPricing() {} })
  ctx.reflect.provide('compaction', {})
  await ctx.plugin({ inject: ['tools', 'agents', 'tokenMeter', 'compaction', 'llm', 'sessionProjections'], apply })
  const dispatch = agentEvents(ctx, agent)
  const signal = new AbortController().signal
  const modelSelection = { provider: 'mock', model: 'mask' }
  session.append('request/context', { ...modelSelection, contextWindow: 9000 })
  const position = { turn: 1, step: 1 }
  session.append('step/start', position)
  function result(name, args, body) {
    const callId = `call-${session.seq}`
    const call = session.append('tool/call', { ...position, name, arguments: JSON.stringify(args), callId })
    return session.append('tool/result', { ...position, message: { id: callId, role: 'tool', source: { kind: 'tool', callId },
      toolCallId: callId, content: [{ type: 'text', text: body }] } }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
  }
  const stale = result('read', { file_path: '/probe/old' }, 'stale\n'.repeat(1800))
  const edit = result('hash_edit', { file_path: '/probe/old' }, 'edit output')
  const anchor = result('read', { file_path: '/probe/current' }, '1#YY| anchor\n'.repeat(470))
  const shell = result('bash', { command: 'ls # private argv' }, 'stdout\n'.repeat(900))
  const failure = result('bash', { command: 'ls missing' }, 'failure\n'.repeat(1900) + '[exit code: 2]')
  session.append('step/end', position)
  for (let turn = 2; turn <= 7; turn++) {
    session.append([['turn/start', { turn }], ['step/start', { turn, step: 1 }], ['step/end', { turn, step: 1 }], ['turn/end', { turn, reason: { kind: 'completed' } }]])
  }
  const prunes = ctx.get('toolResultPruner').pruneSession(session).pruned
  const trimmed = prunes.find(row => row.originalSeq === stale.seq).replacementSeq
  const meter = ctx.get('tokenMeter')
  const tools = ctx.get('tools')
  const step = () => dispatch.waterfall('agent/pre-step', { turn: 9, step: 1, messages: [], signal, modelSelection },
    () => Promise.resolve({ kind: 'enter', messages: [] }))
  const resolve = () => tools.resolve({ agent, signal, modelSelection })
  const off = await resolve()
  assert.equal(tools.get('reread_observation', agent, off), undefined)
  off.dispose()
  const initialRevision = session.seq
  const oldPressure = meter.measure(session).totalTokens
  await step()
  assert.equal(session.seq, initialRevision)
  const audits = []
  ctx.on('weir/observation-masking', value => audits.push(value.data))
  settings.observationMaskingEnabled = true
  const on = await resolve()
  const reader = tools.get('reread_observation', agent, on)
  assert.ok(reader)
  on.dispose()
  await step()
  assert.equal(session.seq, initialRevision, 'the previous 63.6% canary now yields to compaction')
  assert.equal(audits.length, 0)
  assert.equal((100 * oldPressure / 9000).toFixed(1), '63.6')

  // Use the same visible surface with an independent provider usage baseline.
  session.append('request/context', { ...modelSelection, contextWindow: 1_000_000 })
  const current = { turn: 8, step: 1 }
  session.append('step/start', current)
  session.append('request/header', { header: { config: modelSelection }, reason: 'initial', startsSeries: true })
  session.append('assistant/message', { ...current, stream: [], usage: { inputTokens: 49_999, outputTokens: 1 },
    message: { id: 'assistant-baseline', role: 'assistant', source: { kind: 'model', ...modelSelection }, content: [{ type: 'text', text: 'ok' }] },
  }, { surfaceOp: 'append' })
  session.append('step/end', current)
  const revision = session.seq
  const measured = meter.measure(session)
  const before = measured.totalTokens
  assert.ok(before >= 50_000 && before < 50_100)
  assert.notEqual(before, measured.surfaceTokens)
  const publications = []
  ctx.on('session/event', (sessionSeen, event) => {
    if (sessionSeen === session && event.seq >= revision) publications.push({ type: event.type, committedThrough: session.seq,
      current: session.currentBatchPublication?.seq, seq: event.seq })
  })
  const decision = await step()
  const after = meter.measure(session).totalTokens
  assert.equal(decision.messages.length, 0)
  assert.equal(publications.length, 2, JSON.stringify({ before, after, revision, seq: session.seq, audits, decision }))
  assert.ok(publications.every(row => row.committedThrough === revision + 2 && row.current === row.seq))
  assert.deepEqual(publications.map(row => row.type), ['compaction/prune', 'tool/result'])
  assert.ok(session.surface.nodes.includes(trimmed), 'earlier superseded read is eligible but lowers the suffix score')
  assert.ok(!session.surface.nodes.includes(shell.seq))
  assert.ok(session.surface.nodes.includes(anchor.seq) && session.surface.nodes.includes(edit.seq))
  assert.ok(session.surface.nodes.includes(prunes.find(row => row.originalSeq === failure.seq).replacementSeq))
  assert.equal(audits.length, 1)
  const cut = measured.nodes.findIndex(node => node.seq === shell.seq)
  assert.deepEqual(audits[0], { maskedCount: 1, estimatedReclaimedTokens: before - after,
    estimatedInvalidatedTokens: measured.nodes.slice(cut).reduce((sum, row) => sum + row.tokens, 0) - (before - after),
    cacheState: 'unknown', effectivePenaltyRatio: 25, reuseSteps: 30 })
  assert.ok(before > after && before / 1_000_000 < 0.55)
  settings.observationMaskingEnabled = false
  const disabled = await resolve()
  const disabledReader = tools.get('reread_observation', agent, disabled)
  assert.ok(disabledReader)
  disabled.dispose()
  assert.deepEqual(await disabledReader.execute({ seq: shell.seq }, { agent, signal }), { content: shell.data.message.content })
  await assert.rejects(disabledReader.execute({ seq: stale.seq }, { agent, signal }), /not a masked observation/)
  await assert.rejects(disabledReader.execute({ seq: edit.seq }, { agent, signal }), /not a masked observation/)
  const lease = await ctx.get('sessionQuery').observeSession(session.id, { signal, projectionMode: 'none' })
  try {
    const prune = lease.events[revision], replacement = lease.events[revision + 1], target = shell.seq
    assert.deepEqual(prune.data, { shadowedRange: { start: target, end: target }, shadowedSeqs: [target],
      shadowedTokenCount: measured.nodes[cut].heuristicTokens })
    assert.deepEqual(replacement.sourceEventSeqs, [target])
    assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: target, endSeq: target })
    assert.deepEqual({ ...replacement.data, message: { ...replacement.data.message, content: shell.data.message.content } }, shell.data)
    assert.equal(lease.events.filter(event => event.type === 'tool/call' && event.data.callId === shell.data.message.toolCallId).length, 1)
    const replay = Session.create(session.id, structuredClone(lease.events), lease.header)
    assert.deepEqual(replay.surface.nodes, session.surface.nodes)
    assert.equal(meter.measure(replay).totalTokens, after)
  } finally { lease[Symbol.dispose]() }
  t.diagnostic(JSON.stringify({ oldPressure, oldWindow: 9000, before, after, delta: before - after, audit: audits[0], nativeTrimTarget: trimmed, publications }))

  await t.test('interrupted unstarted call reusing the ID leaves the disabled reader available', async () => {
    const pending = { turn: 9, step: 1 }, callId = shell.data.message.toolCallId
    session.append([
      ['turn/start', { turn: pending.turn }],
      ['step/start', pending],
      ['assistant/message', { ...pending, stream: [], message: { id: 'assistant-interrupted', role: 'assistant',
        source: { kind: 'model', ...modelSelection }, content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: '{}' }] } },
      { surfaceOp: 'append' }],
    ])
    const observation = await ctx.get('sessionQuery').observeSession(session.id, { signal, projectionMode: 'none' })
    let closers
    try { closers = interruptedTurnClosers(observation.events) }
    finally { observation[Symbol.dispose]() }
    const [result, stepEnd, turnEnd] = closers
    assert.equal(result.data.error.code, 'TOOL_NOT_STARTED')
    assert.equal(result.data.message.toolCallId, callId)
    session.append([[result.type, result.data, { surfaceOp: result.surfaceOp }], [stepEnd.type, stepEnd.data], [turnEnd.type, turnEnd.data]])
    assert.deepEqual(await reader.execute({ seq: shell.seq }, { agent, signal }), { content: shell.data.message.content })
    const admitted = await resolve()
    try { assert.equal(tools.get('reread_observation', agent, admitted), reader) }
    finally { admitted.dispose() }
  })
  const pointerSeq = revision + 1
  session.append('tool/result', {
    ...shell.data, message: { ...shell.data.message, content: [{ type: 'text', text: 'ordinary host result' }] },
  }, { surfaceOp: { op: 'replace', startSeq: pointerSeq, endSeq: pointerSeq }, sourceEventSeqs: [pointerSeq] })
  await t.test('same-slot native replacement revokes readback', async () => {
    await assert.rejects(reader.execute({ seq: shell.seq }, { agent, signal }), /not a masked observation/)
  })
  await t.test('same-slot native replacement hides disabled reader', async () => {
    const admitted = await resolve()
    try { assert.equal(tools.get('reread_observation', agent, admitted), undefined) }
    finally { admitted.dispose() }
  })
})
