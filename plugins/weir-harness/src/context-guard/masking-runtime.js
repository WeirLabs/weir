import { formatObservationPointer, OBSERVATION_READ_TOOL, selectObservationMasks } from './observation-masking.js'
import { AUDIT_TYPES } from '../shared/audit.js'

const isText = content => content?.length > 0 && content.every(block => block.type === 'text' && typeof block.text === 'string')
const matchesResult = (event, seq, entry) => event?.seq === seq && event.type === 'tool/result' &&
  event.data.turn === entry.turn && event.data.step === entry.step && event.data.message.toolCallId === entry.callId
const originalOf = (events, entry) => {
  const original = events[entry.originalSeq]
  return matchesResult(original, entry.originalSeq, entry) && original.surfaceOp === 'append' &&
    isText(original.data.message.content) ? original : null
}

export function maskingPolicy(options) {
  const { observationMaskingEnabled, maskTriggerThreshold, maskMinReclaimTokens, maskKeepRecentSteps, maskMinResultChars } = options
  if (observationMaskingEnabled !== true || !Number.isFinite(maskTriggerThreshold) || !(maskTriggerThreshold > 0 && maskTriggerThreshold < 1) ||
    ![maskMinReclaimTokens, maskKeepRecentSteps, maskMinResultChars].every(value => Number.isSafeInteger(value) && value >= 0)) return null
  return { trigger: Math.min(maskTriggerThreshold, options.softThreshold - 0.12), maskMinReclaimTokens, maskKeepRecentSteps, maskMinResultChars }
}

export function createObservationMasking(ctx, tracker, audit, isLive, readOptions) {
  const query = () => ctx.get?.('sessionQuery')
  const readerAvailable = agent => typeof query()?.observeSession === 'function' && ctx.tools.get?.(OBSERVATION_READ_TOOL, agent) === readTool

  async function observe(session, signal) {
    return query().observeSession(session.id, { signal, projectionMode: 'none' })
  }
  // A live observation borrows the actual Session's frozen header object. The
  // cursor and header together reject a stale lease or a different incarnation.
  const exact = (lease, session, revision) => lease.source === 'live' && lease.header === session.header && lease.cursor === revision - 1

  async function mask(agent, policy, pressure, signal, canCommit) {
    if (!policy || pressure === undefined || pressure < policy.trigger || !readerAvailable(agent)) return
    const session = agent.session
    if (session.currentBatchPublication) return
    const revision = session.seq
    const { replaceGeneration, contentGeneration } = session.surface
    const before = tracker.stateOf(session)
    if (before.native || !Object.keys(before.surfaceResults).length) return
    const nodes = [...session.surface.nodes]
    const active = new Set(nodes)
    const results = Object.values(before.surfaceResults).filter(entry => active.has(entry.seq))
    if (!results.length) return
    const stillCurrent = () => !signal?.aborted && isLive(agent) && agent.session === session && canCommit() &&
      !session.currentBatchPublication && session.seq === revision && tracker.stateOf(session) === before &&
      session.surface.replaceGeneration === replaceGeneration && session.surface.contentGeneration === contentGeneration &&
      session.surface.nodes.length === nodes.length && session.surface.nodes.every((seq, index) => seq === nodes[index]) && readerAvailable(agent)
    if (!stillCurrent()) return

    try {
      const lease = await observe(session, signal)
      let plan, batch
      try {
        if (!stillCurrent() || !exact(lease, session, revision)) return
        let events
        plan = selectObservationMasks(results, before.absoluteStep, policy, entry => {
          events ??= lease.events
          const event = events[entry.seq]
          const original = originalOf(events, entry)
          if (!original || !matchesResult(event, entry.seq, entry) || original.data.message.id !== event.data.message.id) return null
          const visible = session.deriveEventMessage(event)
          // Don't drop rich blocks even when a message projection hides them,
          // or reprice a node whose projected payload differs from the log.
          if (!isText(event.data.message.content) || visible?.content !== event.data.message.content) return null
          const pointer = formatObservationPointer(entry, before.absoluteStep)
          const shadowedTokens = ctx.tokenMeter.estimateMessage(visible)
          const replacementTokens = ctx.tokenMeter.estimateMessage({ ...visible, content: [{ type: 'text', text: pointer }] })
          if (!Number.isSafeInteger(shadowedTokens) || !Number.isSafeInteger(replacementTokens) || replacementTokens < 0) return null
          return { pointer, shadowedTokens, reclaimedTokens: shadowedTokens - replacementTokens }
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
      const generation = session.surface.replaceGeneration
      audit(session, AUDIT_TYPES.observationMasking, { maskedCount: plan.entries.length, estimatedReclaimedTokens: plan.reclaimedTokens })
      return generation
    } catch {
      if (!signal?.aborted) ctx.logger?.warn?.('context-guard: observation masking could not verify or commit the batch')
    }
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
        const active = new Set(session.surface.nodes)
        const entry = Object.values(tracker.stateOf(session).surfaceResults).find(entry => entry.masked && entry.originalSeq === seq && active.has(entry.seq))
        const original = entry && originalOf(lease.events, entry)
        if (!original) throw new Error('This sequence is not a masked observation on the current surface.')
        return { content: original.data.message.content }
      } finally { lease[Symbol.dispose]() }
    },
  }
  ctx.tools.register(readTool, { when: ({ agent }) => {
    if (!query()?.observeSession) return false
    const opts = readOptions()
    return Boolean((opts.enabled && maskingPolicy(opts)) ||
      Object.values(tracker.stateOf(agent.session).surfaceResults).some(entry => entry.masked))
  } })

  return { mask }
}
