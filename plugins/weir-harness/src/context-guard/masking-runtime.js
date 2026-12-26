import { alignedMeasurement, formatObservationPointer, matchesObservationPointer, OBSERVATION_READ_TOOL, selectObservationMasks } from './observation-masking.js'
import { maskingInterval, reuseSteps, verifyMaskCooldown } from './masking-evidence.js'
import { AUDIT_TYPES } from '../shared/audit.js'

const isText = content => content?.length > 0 && content.every(block => block.type === 'text' && typeof block.text === 'string')
const matchesResult = (event, seq, entry) => event?.seq === seq && event.type === 'tool/result' &&
  event.data.turn === entry.turn && event.data.step === entry.step && event.data.message.toolCallId === entry.callId &&
  event.data.message.source?.kind === 'tool' && event.data.message.source.callId === entry.callId
const originalOf = (events, entry) => {
  const original = events[entry.originalSeq]
  return matchesResult(original, entry.originalSeq, entry) && original.surfaceOp === 'append' &&
    isText(original.data.message.content) ? original : null
}

// A tracker flag is only a candidate: authorization belongs to the current slot.
const originalForPointer = (session, events, active, entry) => {
  if (!entry?.masked || !active.has(entry.seq)) return null
  const current = events[entry.seq]
  if (!matchesResult(current, entry.seq, entry) || current.surfaceOp?.op !== 'replace') return null
  const original = originalOf(events, entry)
  return original && current.data.message.id === original.data.message.id &&
    matchesObservationPointer(session.deriveEventMessage(current), entry) ? original : null
}

export function maskingPolicy(options) {
  const { observationMaskingEnabled, maskTriggerThreshold, maskMinReclaimTokens, maskKeepRecentSteps, maskMinResultChars, maskPenaltyRatio, softThreshold } = options
  if (observationMaskingEnabled !== true || !Number.isFinite(maskTriggerThreshold) || !(maskTriggerThreshold > 0 && maskTriggerThreshold < 1) ||
    !Number.isSafeInteger(maskPenaltyRatio) || maskPenaltyRatio <= 0 ||
    ![maskMinReclaimTokens, maskKeepRecentSteps, maskMinResultChars].every(value => Number.isSafeInteger(value) && value >= 0)) return null
  return { maskTriggerThreshold, maskMinReclaimTokens, maskKeepRecentSteps, maskMinResultChars, maskPenaltyRatio, softThreshold }
}

export function createObservationMasking(ctx, tracker, audit, isLive, readOptions) {
  const query = () => ctx.get?.('sessionQuery')
  let includedReader
  const readerAvailable = agent => typeof query()?.observeSession === 'function' &&
    Boolean(includedReader?.get(OBSERVATION_READ_TOOL, agent)) &&
    ctx.tools.get?.(OBSERVATION_READ_TOOL, agent) === includedReader.get(OBSERVATION_READ_TOOL, agent)

  async function observe(session, signal) {
    return query().observeSession(session.id, { signal, projectionMode: 'none' })
  }
  // A live observation borrows the actual Session's frozen header object. The
  // cursor and header together reject a stale lease or a different incarnation.
  const exact = (lease, session, revision) => lease?.source === 'live' && lease.header === session.header && lease.cursor === revision - 1

  async function mask(agent, policy, measurement, window, cacheState, evidence, signal, canCommit) {
    const tokens = measurement?.totalTokens
    if (!maskingInterval(tokens, window, policy, cacheState) || !readerAvailable(agent)) return
    const budget = reuseSteps(evidence, tokens, window, policy.softThreshold)
    if (budget < 1) return
    const effectivePenaltyRatio = cacheState === 'suspected-cold' ? 0 : policy.maskPenaltyRatio
    const session = agent.session
    if (session.currentBatchPublication) return
    const revision = session.seq, header = session.header, requestHeader = session.requestHeader?.()
    const { replaceGeneration, contentGeneration, nodes: surface } = session.surface
    const before = tracker.stateOf(session)
    if (before.native || !Object.keys(before.surfaceResults).length) return
    const nodes = [...surface]
    if (!alignedMeasurement(measurement, revision, nodes)) return
    const active = new Set(nodes)
    const results = Object.values(before.surfaceResults).filter(entry => active.has(entry.seq))
    if (!results.length) return
    const stillCurrent = () => !signal?.aborted && isLive(agent) && agent.session === session && canCommit() &&
      !session.currentBatchPublication && session.seq === revision && session.header === header && session.requestHeader?.() === requestHeader &&
      tracker.stateOf(session) === before && session.surface.replaceGeneration === replaceGeneration && session.surface.contentGeneration === contentGeneration &&
      session.surface.nodes.length === nodes.length && session.surface.nodes.every((seq, index) => seq === nodes[index]) && readerAvailable(agent)
    if (!stillCurrent()) return

    let plan
    try {
      const lease = await observe(session, signal)
      let batch
      try {
        if (!stillCurrent() || !exact(lease, session, revision)) return
        const events = lease.events
        if (!verifyMaskCooldown(before, events, revision)) return
        plan = selectObservationMasks(results, before.absoluteStep, { ...policy, reuseSteps: budget, effectivePenaltyRatio }, measurement.nodes, entry => {
          const event = events[entry.seq]
          const original = originalOf(events, entry)
          if (!original || !matchesResult(event, entry.seq, entry) || original.data.message.id !== event.data.message.id) return null
          const visible = session.deriveEventMessage(event)
          // Don't drop rich blocks even when a message projection hides them,
          // or reprice a node whose projected payload differs from the log.
          if (!isText(event.data.message.content) || visible?.content !== event.data.message.content) return null
          const pointer = formatObservationPointer(entry, before.absoluteStep)
          return { pointer, visibleTokens: ctx.tokenMeter.estimateMessage(visible),
            pointerTokens: ctx.tokenMeter.estimateMessage({ ...visible, content: [{ type: 'text', text: pointer }] }) }
        })
        if (!plan) return
        batch = plan.entries.flatMap(({ seq, shadowedTokens, pointer }) => {
          const data = events[seq].data
          return [
            ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount: shadowedTokens }],
            ['tool/result', { ...data, message: { ...data.message, content: [{ type: 'text', text: pointer }] } },
              { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }],
          ]
        })
      } finally { lease[Symbol.dispose]() }
      if (!stillCurrent()) return
      // One synchronous append, never from a session/event listener. A rejected
      // batch publishes no partial price claims, and never emits a success audit.
      session.append(batch)
    } catch {
      if (!signal?.aborted) ctx.logger?.warn?.('context-guard: observation masking could not verify or commit the batch')
      return
    }

    // Commit is settled even if the post-commit observation fails. Do not
    // substitute estimated reclaim for pressure or retry a published batch.
    const generation = session.surface.replaceGeneration, committedRevision = session.seq
    let measured
    try { measured = ctx.tokenMeter.measure(session) }
    catch { ctx.logger?.warn?.('context-guard: observation masking committed but pressure could not be remeasured') }
    audit(session, AUDIT_TYPES.observationMasking, { maskedCount: plan.entries.length, estimatedReclaimedTokens: plan.reclaimedTokens,
      estimatedInvalidatedTokens: plan.invalidatedTokens, cacheState, effectivePenaltyRatio, reuseSteps: budget })
    return { generation, revision: committedRevision, measurement: measured }
  }

  // V3 keeps masked sticky for accounting and to prevent re-masking. Only
  // discovery needs the extra synchronous slot check; a retained definition
  // must still verify the original against the live lease below.
  function readerAllowed(agent, discovery) {
    if (!agent?.session || !query()?.observeSession) return false
    const opts = readOptions()
    if (opts.enabled && maskingPolicy(opts)) return true
    if (!isLive(agent)) return false
    const session = agent.session
    const active = new Set(session.surface?.nodes ?? [])
    return Object.values(tracker.stateOf(session).surfaceResults).some(entry => {
      if (!entry.masked || !active.has(entry.seq)) return false
      if (!discovery || typeof session.eventAt !== 'function') return true
      const current = session.eventAt(entry.seq)
      return matchesResult(current, entry.seq, entry) && current.surfaceOp?.op === 'replace' &&
        matchesObservationPointer(session.deriveEventMessage(current), entry)
    })
  }
  // The stock model-facing session query package is optional. Keep readback
  // available even for old active pointers after the user disables new masks.
  const readTool = {
    name: OBSERVATION_READ_TOOL,
    description: 'Read the recorded text of a Weir-masked tool result in this session without running the original tool again.',
    parameters: { type: 'object', properties: { seq: { type: 'integer', minimum: 0 } }, required: ['seq'], additionalProperties: false },
    output: { schema: { type: 'object', properties: { content: { type: 'array', items: {
      type: 'object', properties: { type: { type: 'string', const: 'text' }, text: { type: 'string' } }, required: ['type', 'text'],
    } } }, required: ['content'] }, render: (_args, value) => value.content },
    isConcurrencySafe: () => true,
    async execute({ seq }, { agent, signal }) {
      if (!readerAllowed(agent, false)) throw new Error(`Tool "${OBSERVATION_READ_TOOL}" is not available for this session.`)
      if (!agent || !isLive(agent) || !Number.isSafeInteger(seq) || seq < 0 || !query()?.observeSession) {
        throw new Error('Observation readback requires a live owning session and a valid sequence.')
      }
      const session = agent.session
      const lease = await observe(session, signal)
      try {
        signal?.throwIfAborted()
        if (!isLive(agent) || agent.session !== session || !exact(lease, session, session.seq)) {
          throw new Error('Observation readback could not verify the owning session.')
        }
        const entry = Object.values(tracker.stateOf(session).surfaceResults).find(entry => entry.masked && entry.originalSeq === seq)
        const original = originalForPointer(session, lease.events, new Set(session.surface.nodes), entry)
        if (!original) {
          throw new Error('This sequence is not a masked observation on the current surface.')
        }
        return { content: original.data.message.content }
      } finally { lease?.[Symbol.dispose]() }
    },
  }
  const visible = agent => {
    try { return readerAllowed(agent, true) } catch { return false }
  }
  includedReader = {
    definitions: [readTool],
    get: (name, agent) => name === readTool.name && visible(agent) ? readTool : undefined,
    getAll: agent => visible(agent) ? [readTool] : [],
  }
  if (ctx.tools.include) ctx.tools.include(includedReader)
  else ctx.tools.register(readTool)

  return { mask }
}
