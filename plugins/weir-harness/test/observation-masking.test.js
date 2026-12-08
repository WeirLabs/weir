import assert from 'node:assert/strict'
import test from 'node:test'
import * as masking from '../src/context-guard/observation-masking.js'

const options = { maskKeepRecentSteps: 6, maskMinResultChars: 1500, maskMinReclaimTokens: 12000 }
const result = (seq, fields = {}) => ({ seq, originalSeq: seq, absoluteStep: 1, toolName: 'bash',
  anchorPaths: [], anchorPathsComplete: true, charCount: 2500, originalCharCount: 2500,
  supersededByEdit: false, mutation: false, masked: false, isError: false,
  ...fields })
const quote = (entry) => ({ pointer: masking.formatObservationPointer(entry, 10), shadowedTokens: 6155, reclaimedTokens: 6000 })

test('selects one priced batch at the inclusive floor and prioritizes superseded observations', () => {
  const ordinary = result(1)
  const superseded = result(2, { toolName: 'read', supersededByEdit: true, targetPath: '/src/a.js' })
  const results = [ordinary, superseded]
  const batch = masking.selectObservationMasks(results, 10, options, quote)
  assert.deepEqual(batch.entries.map(entry => entry.seq), [2, 1])
  assert.equal(batch.reclaimedTokens, 12000)
  assert.match(batch.entries[0].pointer, /read.*\/src\/a\.js.*2500 characters.*9 steps ago/s)
  assert.match(batch.entries[0].pointer, /reread_observation\(\{"seq":2\}\)/)
  assert.equal(masking.selectObservationMasks(results, 10, { ...options, maskMinReclaimTokens: 12001 }, quote), null)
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
  ]
  const lookedUp = []
  const batch = masking.selectObservationMasks(observations, 10, options, entry => { lookedUp.push(entry.seq); return quote(entry) })
  assert.deepEqual(lookedUp, [1, 6])
  assert.deepEqual(batch.entries.map(entry => entry.seq), [1, 6])
  const noOriginal = masking.selectObservationMasks(observations, 10, options, entry => entry.seq === 1 ? null : quote(entry))
  assert.equal(noOriginal, null)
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
  const { Session, SessionStore } = await load('dsh-session')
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
  ctx.reflect.provide('llm', {})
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
  const step = () => dispatch.waterfall('agent/pre-step', { turn: 8, step: 1, messages: [], signal, modelSelection },
    () => Promise.resolve({ kind: 'enter', messages: [] }))
  const resolve = () => tools.resolve({ agent, signal, modelSelection })
  const off = await resolve()
  assert.equal(tools.get('reread_observation', agent, off), undefined)
  off.dispose()
  const revision = session.seq
  const before = meter.measure(session).totalTokens
  await step()
  assert.equal(session.seq, revision)
  let audit
  ctx.on('weir/observation-masking', value => { audit = value.data })
  const publications = []
  ctx.on('session/event', (current, event) => {
    if (current === session && event.seq >= revision) publications.push({ type: event.type, committedThrough: session.seq,
      current: session.currentBatchPublication?.seq, seq: event.seq })
  })
  settings.observationMaskingEnabled = true
  const on = await resolve()
  const reader = tools.get('reread_observation', agent, on)
  assert.ok(reader)
  on.dispose()
  const decision = await step()
  const after = meter.measure(session).totalTokens
  assert.equal(decision.messages.length, 0)
  assert.equal(publications.length, 4, JSON.stringify({ before, after, revision, seq: session.seq, audit, decision }))
  assert.ok(publications.every(row => row.committedThrough === revision + 4 && row.current === row.seq))
  assert.deepEqual(publications.map(row => row.type), ['compaction/prune', 'tool/result', 'compaction/prune', 'tool/result'])
  assert.ok(!session.surface.nodes.includes(trimmed) && !session.surface.nodes.includes(shell.seq))
  assert.ok(session.surface.nodes.includes(anchor.seq) && session.surface.nodes.includes(edit.seq))
  assert.ok(session.surface.nodes.includes(prunes.find(row => row.originalSeq === failure.seq).replacementSeq))
  assert.equal(before - after, audit.estimatedReclaimedTokens)
  assert.deepEqual(await reader.execute({ seq: stale.seq }, { agent, signal }), { content: stale.data.message.content })
  const lease = await ctx.get('sessionQuery').observeSession(session.id, { signal, projectionMode: 'none' })
  try {
    const replay = Session.create(session.id, structuredClone(lease.events), lease.header)
    assert.deepEqual(replay.surface.nodes, session.surface.nodes)
    assert.equal(meter.measure(replay).totalTokens, after)
  } finally { lease[Symbol.dispose]() }
  t.diagnostic(JSON.stringify({ before, after, delta: before - after, audit, nativeTrimTarget: trimmed, publications }))
})
