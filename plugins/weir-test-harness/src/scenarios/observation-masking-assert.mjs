import { ACTIVE_EDIT, CHANGED_SOURCE, COLD, DONE, HIGH, OLD_EDIT, ORIGINAL, PREFIX, READER, RECENT, RECLAIM_FLOOR, WINDOW,
  anchor, callId, fixturePath, pointerSeq } from './observation-masking.js'

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const integer = n => Number.isSafeInteger(n) && n >= 0
const isReplace = r => r.type === 'tool/result' && r.surfaceOp?.op === 'replace'
const isPointer = r => isReplace(r) && r.text?.startsWith(PREFIX)
const sameStep = (a, b) => a.turn === b.turn && a.step === b.step
const isAudit = r => r.kind === 'session-event' && r.type === 'weir/observation-masking'
const observationRows = (rows, session) => rows.filter(r => r.session === session && r.kind === 'masking-event')
const callsFor = (rows, tag) => rows.filter(r => r.type === 'tool/call' && r.callId === callId(tag))
const originalFor = (rows, tag) => rows.find(r => r.type === 'tool/result' && r.surfaceOp === 'append' && r.callId === callId(tag))

function readback(rows, tag, source) {
  const [call, duplicate] = callsFor(rows, tag)
  const result = originalFor(rows, tag)
  return !duplicate && call?.name === READER && call.args?.seq === source?.seq && result?.isError === false &&
    source?.contentHash && result.contentHash === source.contentHash
}

// A forward, exhaustive calculation over the three explicitly scripted cuts.
// Do not import the product planner, evidence fold, tracker or pointer parser.
function costEvidence(pre, samples, candidates) {
  if (!pre || !samples.length || pre.quotes?.length !== candidates.length ||
      !equal(pre.surface, pre.nodes?.map(node => node.seq)) || new Set(pre.surface).size !== pre.surface.length ||
      !pre.nodes.every(n => [n.tokens, n.heuristicTokens].every(integer)) ||
      pre.nodes.reduce((sum, n) => sum + n.tokens, 0) !== pre.surfaceTokens) return null
  const values = samples.slice(-7).map(r => r.tokens)
  const growth = values.slice(1).map((value, i) => Math.max(0, value - values[i]))
  const perStep = Math.max(1024, Math.ceil(growth.reduce((sum, v) => sum + v, 0) / growth.length))
  const K = Math.min(30, Math.floor((Math.floor(pre.route.contextWindow * pre.soft) - pre.totalTokens) / perStep))
  const quotes = candidates.map((original, i) => {
    const q = pre.quotes[i]
    const position = pre.surface.indexOf(q.seq)
    const node = pre.nodes[position]
    return original && q.seq === original.seq && q.chars === original.chars && integer(q.pointerTokens) &&
      q.tokens === node?.tokens && q.tokens === node?.heuristicTokens && q.tokens > q.pointerTokens
      ? { ...q, position, net: q.tokens - q.pointerTokens } : null
  })
  if (!quotes.every(Boolean)) return null
  return { K, quotes, cuts: quotes.map(({ position }, i) => {
    const D = quotes.slice(i).reduce((sum, q) => sum + q.net, 0)
    const S = pre.nodes.slice(position).reduce((sum, node) => sum + node.tokens, 0) - D
    return { D, S, score: K * D - pre.penalty * S }
  }) }
}

export function assertMaskingRun(run, id, high) {
  const session = run.sessionId ?? run.records.find(r => r.kind === 'production-preset-selected')?.session
  const live = run.records.filter(r => r.session === session)
  const fact = (kind, predicate = () => true) => live.find(r => r.kind === `masking-${kind}` && predicate(r))
  const native = observationRows(live, session)
  const coldRows = observationRows(run.records2, session)
  const requests = run.requests.filter(r => r.sessionId === session && r.purpose === 'main')
  const at = row => run.records.indexOf(row)
  const ordered = (...rows) => rows.every((r, i) => at(r) >= 0 && (!i || at(rows[i - 1]) < at(r)))
  const initial = fact('setting', r => r.phase === 'initial')
  const enabled = fact('setting', r => r.phase === 'enable')
  const disabled = fact('setting', r => r.phase === 'disable')
  const pre = fact('decision')
  const post = fact('boundary')
  const files = fact('files')
  const preset = live.find(r => r.kind === 'production-preset-selected')
  const original = tag => originalFor(native, tag)
  const [early, stale, source, active, failure, recent] = ['early', 'superseded', 'source', 'active', 'failure', 'recent'].map(original)
  const candidates = [early, stale, source]
  const [staleEdit, activeEdit] = ['superseded-edit', 'active-edit'].map(original)
  const writes = native.filter(r => r.type === 'tool/call' && ['write', 'edit', 'hash_edit'].includes(r.name))
  const seenPointers = native.filter(isPointer)
  const maskPrunes = seenPointers.map(replace => native.find(r => r.seq === replace.seq - 1 && r.type === 'compaction/prune'))
  const audits = live.filter(isAudit)
  const before = requests.filter(r => ordered(r, enabled))
  const nextRequest = requests.find(r => ordered(pre, post, r))
  const nextInput = fact('input', r => ordered(post, r))
  const samples = live.filter(r => r.kind === 'masking-pressure-sample')
  const math = costEvidence(pre, samples, candidates)
  const [earlyCut, winningCut, shellCut] = math?.cuts ?? []
  const ratio = pre?.totalTokens / pre?.route?.contextWindow
  const ends = native.filter(r => r.type === 'turn/end')
  const shellName = callsFor(native, 'source')[0]?.name
  const latestStep = native.filter(r => r.type === 'step/start' && r.seq < pre?.logRevision).at(-1)
  const age = result => latestStep?.step - result?.step

  run.check('isolated CLI completed on the production preset with only native Session events',
    run.code === 0 && run.stdout.trim().split(/\s+/).join(' ') === (high ? HIGH : `${DONE} ${COLD}`) &&
    preset?.preset === 'weir' && !preset.hostTools.includes(READER) && ends.length === 1 && ends[0].reason === 'completed' &&
    native.every((r, i) => r.seq === i && !r.type.startsWith('weir/')) &&
    !native.some(r => ['compaction/start', 'compaction/summary', 'compaction/end'].includes(r.type)) &&
    !/did not activate|pending \(waiting for service:/.test(run.stderr), `${run.stdout}\n${run.stderr}`)

  run.check('fresh default-off has real pressure, zero Weir rewrites, and no model reader',
    initial?.enabled === false && enabled?.before === false && enabled.enabled === true && before.length >= 13 &&
    before.every(r => !r.tools.includes(READER)) && seenPointers.every(r => ordered(enabled, r)) &&
    audits.every(r => ordered(enabled, r)) && samples.some(r => ordered(r, enabled) && r.tokens >= 32_000) &&
    ordered(early, stale, staleEdit, source, active, failure, enabled, recent, pre) &&
    live.some(r => r.kind === 'masking-input' && ordered(r, enabled) &&
      r.toolContent?.some(pair => equal(pair, [early.callId, early.contentHash]))))

  run.check('pre-step has an exact live lease, reader, and room below the old trigger and compaction yield',
    pre?.guardEnabled === true && pre.enabled === true && pre.reader === true && pre.source === 'live' && !pre.aborted && !pre.publishing &&
    pre.cursor === pre.logRevision - 1 && pre.route?.contextWindow === WINDOW &&
    pre.floor === RECLAIM_FLOOR && pre.trigger === 0.55 && pre.soft === 0.72 && pre.penalty === 25 && pre.keep === 6 && pre.minChars === 1500 &&
    ratio < pre.trigger && ratio < pre.soft - 0.12 && (high ? pre.totalTokens >= 200_000 : pre.totalTokens >= 32_000 && pre.totalTokens < 200_000) &&
    pre.totalTokens !== pre.surfaceTokens && samples.at(-1)?.revision === pre.logRevision && samples.at(-1)?.tokens === pre.totalTokens &&
    native[pre.cursor]?.type === 'step/end', `C=${pre?.totalTokens}, W=${pre?.route?.contextWindow}`)

  const header = native.filter(r => r.type === 'request/header' && r.seq < pre?.logRevision).at(-1)
  const end = native[pre?.cursor]
  const response = end && native.find(r => r.type === 'assistant/message' && sameStep(r, end))
  const usage = response?.usage
  run.check('latest committed model step has explicit positive same-route cache reads',
    usage?.cacheReadTokens > 0 && ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].every(key => integer(usage[key])) &&
    usage.inputTokens === (high ? 429_000 : 29_000) && usage.cacheReadTokens === 20_000 && usage.cacheWriteTokens === 0 &&
    response.surfaceOp === 'append' && !response.interrupted && ordered(header, response, end, pre) &&
    equal(header.route, response.route) && equal(response.route, [pre.route.provider, pre.route.model]) &&
    native.some(r => r.type === 'step/start' && sameStep(r, end) && ordered(r, response)) && pre.baseline?.kind === 'usage' &&
    equal(pre.baseline.usage, usage) && pre.baseline.tokens === usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens &&
    pre.totalTokens === pre.baseline.tokens + pre.surfaceDeltaTokens)

  run.check('three eligible quotes make the early cut uneconomic and the two-result suffix profitable',
    math?.K === 30 && samples.length >= 7 && math.quotes.every((q, i) => candidates[i].allText && !candidates[i].isError &&
      candidates[i].exitCode === 0 && q.age === age(candidates[i]) && q.age >= pre.keep && q.chars >= pre.minChars) &&
    ordered(early, stale, staleEdit, source) && callsFor(native, 'early')[0]?.name === shellName && ['bash', 'pwsh'].includes(shellName) &&
    ['early', 'source'].every(tag => callsFor(native, tag)[0].args.command ===
      (shellName === 'bash' ? `cat ${fixturePath(id, tag)}` : `Get-Content -Raw ${fixturePath(id, tag)}`)) &&
    callsFor(native, 'superseded')[0]?.name === 'read' && writes[0]?.name === 'hash_edit' &&
    writes[0].args?.file_path === fixturePath(id, 'superseded') && writes[0].callId === staleEdit?.callId && !staleEdit.isError &&
    files?.supersededFirstLine === OLD_EDIT && earlyCut.D >= pre.floor && earlyCut.score < 0 &&
    winningCut.D >= pre.floor * 1.25 && winningCut.score > 0 && shellCut.D < pre.floor,
    `K=${math?.K}, cuts=${JSON.stringify(math?.cuts)}`)

  const expectedInput = () => pre?.surface?.map(seq => native[seq]).filter(r => r?.type === 'tool/result')
    .map(original => [original.callId, (seenPointers.find(r => r.surfaceOp.startSeq === original.seq) ?? original).contentHash])
  if (high) {
    run.check('high warm next request keeps originals without any Weir pointer, batch, or success audit',
      Boolean(nextRequest?.tools.includes(READER)) && !disabled && seenPointers.length === 0 && audits.length === 0 &&
      post?.revision === pre?.logRevision && post?.tokens === pre?.totalTokens &&
      ordered(post, nextInput, nextRequest) && Array.isArray(nextInput.toolContent) && equal(nextInput.toolContent, expectedInput()))
    return
  }

  const winners = [stale, source]
  const batch = [maskPrunes[0], seenPointers[0], maskPrunes[1], seenPointers[1]]
  const expectedSurface = pre?.surface.map(seq => seenPointers.find(r => r.surfaceOp.startSeq === seq)?.seq ?? seq)
  run.check('two native prune/replace pairs publish one fully committed batch',
    seenPointers.length === 2 && batch.every(Boolean) && ordered(pre, ...batch, post) &&
    batch.every((r, i) => r.seq === pre.logRevision + i && r.publication === r.seq && r.tail === pre.logRevision + 4 && equal(r.surface, expectedSurface)) &&
    winners.every((result, i) => {
      const [prune, replacement] = batch.slice(i * 2)
      return result && equal(prune.shadowedRange, { start: result.seq, end: result.seq }) && equal(prune.shadowedSeqs, [result.seq]) &&
        prune.shadowedTokenCount === pre.quotes[i + 1].tokens && replacement.pointerTokens === pre.quotes[i + 1].pointerTokens &&
        replacement.surfaceOp.startSeq === result.seq && replacement.surfaceOp.endSeq === result.seq &&
        equal(replacement.sourceEventSeqs, [result.seq]) && replacement.callId === result.callId && replacement.identity === result.identity &&
        pointerSeq(replacement.text) === result.seq
    }))

  run.check('real TokenMeter falls immediately and the single subsequent audit matches the independent quote',
    post?.revision === pre?.logRevision + 4 && pre.totalTokens - post.tokens >= RECLAIM_FLOOR && batch.every(r => r?.tokens === post.tokens) &&
    audits.length === 1 && ordered(batch.at(-1), audits[0], post) && winningCut &&
    equal(Object.entries(audits[0].data).sort(), Object.entries({ maskedCount: 2, estimatedReclaimedTokens: winningCut.D,
      estimatedInvalidatedTokens: winningCut.S, cacheState: 'warm', effectivePenaltyRatio: 25, reuseSteps: math.K }).sort()),
    `before=${pre?.totalTokens}, publication=${batch[0]?.tokens}, after=${post?.tokens}, audit=${JSON.stringify(audits[0]?.data)}`)

  run.check('next model input changes only the two winners and preserves the early result and protected content',
    ordered(post, nextInput, nextRequest) && Array.isArray(nextInput.toolContent) && equal(nextInput.toolContent, expectedInput()) &&
    [early, active, failure, recent, original('ballast-a'), original('ballast-b')].every(r =>
      r && nextInput.toolContent.some(pair => equal(pair, [r.callId, r.contentHash]))) &&
    age(active) >= pre.keep && active.chars >= pre.minChars && failure.exitCode > 0 && age(failure) >= pre.keep && failure.chars >= pre.minChars &&
    failure === native.filter(r => r.type === 'tool/result' && r.seq < pre.logRevision && (r.isError || r.exitCode !== 0)).at(-1) &&
    age(recent) < pre.keep && recent.chars >= pre.minChars && recent.text.startsWith(RECENT) &&
    writes.length === 2 && writes[1].args?.file_path === fixturePath(id, 'active') && !activeEdit?.isError &&
    writes[1].args?.edits?.[0]?.pos === anchor(active.text) && activeEdit?.text.startsWith('hash_edit applied') &&
    native.filter(r => r.type === 'tool/call' && r.name === 'read' && r.args?.file_path === fixturePath(id, 'active')).length === 1 &&
    files?.activeFirstLine === ACTIVE_EDIT)

  const on = callsFor(native, 'on')[0], off = callsFor(native, 'off')[0]
  const rejected = callsFor(native, 'rejected')[0], refused = original('rejected')
  run.check('model follows the active pointer before and after disabling; arbitrary seq discloses nothing',
    disabled?.before === true && disabled.enabled === false && ordered(post, nextRequest, on, disabled, off, refused) &&
    nextRequest.tools.includes(READER) && nextRequest.emittedNames.includes(READER) &&
    requests.some(r => ordered(disabled, r, off) && r.tools.includes(READER) && r.emittedNames.includes(READER)) &&
    rejected?.name === READER && rejected.args?.seq === 0 && refused?.isError === true &&
    refused.text.includes('not a masked observation') && !refused.text.includes('MASKING_ORIGINAL_ONLY'))

  const originalCommand = callsFor(native, 'source')[0]?.args?.command
  const executions = [...live, ...run.records2.filter(r => r.session === session)].filter(r => r.kind === 'masking-source-execution')
  run.check('both live readbacks match original text blocks byte for byte with no source re-execution',
    source?.text.startsWith(ORIGINAL) && readback(native, 'on', source) && readback(native, 'off', source) &&
    files?.sourceNow === CHANGED_SOURCE && callsFor(native, 'source').length === 1 &&
    [...native, ...coldRows].filter(r => r.type === 'tool/call' && r.name === shellName && r.args?.command === originalCommand).length === 1 &&
    executions.length === 1 && executions[0].name === shellName && executions[0].command === originalCommand && !executions[0].failed)

  const cold = run.records2.find(r => r.kind === 'masking-cold' && r.session === session)
  const resumed = run.records2.find(r => r.kind === 'masking-resumed' && r.session === session)
  const coldRequest = run.requests2.find(r => r.sessionId === session && r.purpose === 'main')
  const coldInput = run.records2.find(r => r.kind === 'masking-input' && r.session === session)
  run.check('fresh process reopens the same persisted cut and retrieves original bytes with masking off',
    cold?.source === 'prepared' && cold.wasLive === false && cold.enabled === false && integer(cold.pid) && cold.pid !== initial?.pid &&
    resumed?.source === 'resume' && resumed.preset === 'weir' &&
    cold.eventCount === native.length && cold.eventCount === files?.eventCount && cold.eventHash === files.eventHash &&
    cold.surfaceHash === files.surfaceHash && cold.tokens === files.tokens && cold.surface.includes(active?.seq) &&
    seenPointers.length === 2 && seenPointers.every(r => cold.surface.includes(r.seq) && !cold.surface.includes(r.surfaceOp.startSeq)) &&
    coldRequest?.tools.includes(READER) && coldRequest.emittedNames.includes(READER) &&
    run.records2.indexOf(coldInput) < run.records2.indexOf(coldRequest) &&
    coldInput?.toolContent?.some(pair => equal(pair, [source?.callId, seenPointers[1]?.contentHash])) &&
    readback(coldRows, 'cold', source) && coldRows.some(r => r.type === 'turn/end' && r.reason === 'completed') &&
    !coldRows.some(isPointer) && !run.records2.some(r => r.session === session && isAudit(r)))
}
