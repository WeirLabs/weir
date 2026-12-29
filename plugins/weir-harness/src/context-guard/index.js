// One native maintenance opportunity per planned request. No retry timers,
// synthetic provider overflows, or interception of Agent.cancel.
import { randomUUID } from 'node:crypto'
import { computePressure, createPressureState, PRESSURE_DEFAULTS, renderAdvisory } from './pressure.js'
import { MODEL_HANDOFF_LIMITS, renderHandoffCard } from './handoff.js'
import { finishHandoffEvidence, readHandoffEvidence } from './handoff-evidence.js'
import { contextTrackerProjection, summarizeMasking } from './tracker.js'
import { OBSERVATION_MASKING_DEFAULTS } from './observation-masking.js'
import { createObservationMasking, maskingPolicy } from './masking-runtime.js'
import { cacheState, createMaskEvidence, foldMaskEvidence, sampleGrowth } from './masking-evidence.js'
import { classifyCompactionOutcome } from './compaction-outcome.js'
import { unconfirmedRequest } from './recovery.js'
import { userTextMessage } from '../shared/user-message.js'
import { isGenuineUserMessage, overlayConfig } from '../shared/runtime-messages.js'
import { createAudit, AUDIT_TYPES } from '../shared/audit.js'
import { registerStatusProbe } from '../status/bridge.js'

const name = 'weir-context-guard'
const inject = ['tools', 'agents', 'tokenMeter', 'compaction', 'llm', 'sessionProjections']
const DEFAULT_OPTIONS = { ...PRESSURE_DEFAULTS, ...OBSERVATION_MASKING_DEFAULTS }
const COMPACT_CONTEXT_DESCRIPTION = `Request native history compaction after saving key state at a safe subtask boundary. This call ends the turn and only queues a request, not a completed summary. A confirmed summary may resume still-authorized work once. If maintenance is busy or another wake wins, the request is blocked without background retry; wait for genuine user input before requesting again.`

// No execution service is an ordinary conversation, never permission to
// substitute projections. Its later appearance or disappearance changes scope.
function handoffSnapshot(ctx, agent) {
  try {
    const execution = ctx.get?.('weirTaskExecution')
    if (execution == null) return { epoch: null, task: null }
    const snapshot = execution.handoffFor(agent)
    if (snapshot?.valid === true && snapshot.epoch != null) return snapshot
  } catch (error) { ctx.logger?.warn?.(`context-guard: handoff scope unavailable: ${error}`) }
  return null
}

async function apply(ctx, config = {}) {
  const tracker = await ctx.sessionProjections.register(contextTrackerProjection)
  const nativeEndOf = (agent) => tracker.stateOf(agent.session).lastNativeCompactionEndSeq
  const audit = createAudit(ctx)
  const states = new Map() // Agent identity, not reusable session id.
  const mountFloors = new WeakMap((ctx.agents.list?.() ?? []).map(agent => [agent, agent.session.seq]))
  let disposed = false
  function stateOf(agent) {
    let state = states.get(agent)
    if (!state) {
      state = { key: '', version: 0, measurement: 0, pressure: createPressureState(), request: null, blocked: false, notice: null,
        lastDeliveredCompactionSeq: (mountFloors.get(agent) ?? agent.session.firstLiveSeq ?? agent.session.seq ?? 0) - 1, inputEpoch: 0, manual: null,
        maskPolicyKey: '', maskPolicyVersion: 0 }
      states.set(agent, state)
    }
    return state
  }
  function maskEvidenceOf(state, session) {
    if (state.maskSession !== session) {
      state.maskSession = session
      // Retain only the active route/header, never usage from the restored log.
      state.maskEvidence = createMaskEvidence(session.requestContext?.(), session.requestHeader?.()?.config)
    }
    return state.maskEvidence
  }
  function refreshMaskPolicy(state, opts) {
    const policy = maskingPolicy(opts)
    const key = JSON.stringify(policy)
    if (key !== state.maskPolicyKey) {
      state.maskPolicyKey = key
      state.maskPolicyVersion++
    }
    return policy
  }
  function restore(agent) {
    if (!unconfirmedRequest(agent.session.snapshotEvents?.() ?? [])) return
    const state = stateOf(agent)
    state.blocked = true
    state.notice = 'A previous planned compaction request is unconfirmed: no matching native summary/checkpoint settlement was found. Inspect the history and request a new attempt if needed; no background retry was restored.'
  }
  ctx.on('agent/created', ({ agent }) => restore(agent))
  const live = (agent) => !disposed && ctx.agents.get(agent.id) === agent
  const readOptions = () => overlayConfig(ctx, 'contextGuard', config, { defaults: DEFAULT_OPTIONS })
  const observationMasking = createObservationMasking(ctx, tracker, audit, live, readOptions)
  const pending = (request) => request && ['requested', 'waiting-boundary', 'attempting'].includes(request.kind)
  function record(agent, request, kind, details = {}) {
    audit(agent.session, AUDIT_TYPES.compaction, { requestId: request.id, sources: [...request.sources], kind, ...details })
  }
  function settle(agent, state, kind, details = {}) {
    const request = state.request
    if (!pending(request) && !(kind === 'cancelled' && request?.kind === 'applied' && !request.delivered)) return
    request.kind = kind
    if (kind !== 'applied') {
      request.modelHandoff = undefined
      request.detach?.(); request.detachMaintenance?.()
      if (request.endSeq !== undefined) state.lastDeliveredCompactionSeq = Math.max(state.lastDeliveredCompactionSeq, request.endSeq)
      request.controller.abort({ kind: 'hook', reason: `planned compaction ${kind}` })
      state.blocked = true
      state.notice = `Planned compaction ${kind} (${request.id}). ${details['reason'] ?? 'No confirmed summary is available.'} No background retry is scheduled. You may request a new compaction after this genuine user interaction.`
    }
    record(agent, request, kind, details)
  }
  function fresh(agent) {
    const state = stateOf(agent)
    const opts = readOptions()
    if (!Number.isFinite(opts.softThreshold) || !Number.isFinite(opts.hardThreshold) || !(0 < opts.softThreshold && opts.softThreshold < opts.hardThreshold && opts.hardThreshold < 1)) {
      settle(agent, state, 'cancelled', { reason: 'Invalid guard thresholds: require 0 < softThreshold < hardThreshold < 1.' })
      throw new Error('Context guard requires 0 < softThreshold < hardThreshold < 1')
    }
    const route = agent.session.requestContext?.() ?? {}
    const key = JSON.stringify([opts.enabled, opts.softThreshold, opts.hardThreshold, route.provider, route.model, route.contextWindow])
    if (state.key !== key) {
      if (state.key) settle(agent, state, 'cancelled', { reason: 'Guard configuration or model route changed.' })
      state.key = key
      state.version++
      state.pressure = createPressureState(opts)
      state.ratio = undefined
    }
    return { state, opts, route, policy: refreshMaskPolicy(state, opts) }
  }
  function bindAbort(agent, state, signal) {
    if (!signal) return () => {}
    const captured = state.request
    const abort = () => { if (state.request === captured) settle(agent, state, 'cancelled', { reason: 'Active work was interrupted.' }) }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    return () => signal.removeEventListener('abort', abort)
  }
  // Bind only the opaque generation, never a copy of the accepted plan. A
  // checkpoint cannot transfer permission to the plan current at delivery.
  function bindHandoff(agent, state) {
    const snapshot = handoffSnapshot(ctx, agent)
    return snapshot && { session: agent.session, input: state.inputEpoch, epoch: snapshot.epoch }
  }
  function revalidate(agent, state, binding) {
    if (!binding || !live(agent) || states.get(agent) !== state || binding.session !== agent.session || binding.input !== state.inputEpoch) return null
    const snapshot = handoffSnapshot(ctx, agent)
    return snapshot && snapshot.epoch === binding.epoch ? snapshot : null
  }
  async function gather(agent, state, binding, signal) {
    if (signal?.aborted || !revalidate(agent, state, binding)) return null
    const evidence = await readHandoffEvidence(ctx, agent, signal)
    return !signal?.aborted && revalidate(agent, state, binding) ? evidence : null
  }
  function request(agent, source, signal) {
    const { state, opts } = fresh(agent)
    if (!live(agent) || !opts.enabled || state.blocked || signal?.aborted) return null
    if (pending(state.request)) {
      if (!revalidate(agent, state, state.request.binding)) {
        settle(agent, state, 'cancelled', { reason: 'The execution scope changed.' })
        return null
      }
      state.request.sources.add(source)
      return state.request
    }
    if (state.request?.kind === 'applied' && !state.request.delivered) return null
    const binding = bindHandoff(agent, state)
    if (!binding) return null
    state.request = {
      id: randomUUID(), kind: 'requested', sources: new Set([source]), binding,
      acceptedSeq: agent.session.seq, generation: agent.session.surface?.replaceGeneration,
      version: state.version, controller: new AbortController(), ended: false, delivered: false,
    }
    state.request.detach = bindAbort(agent, state, signal)
    record(agent, state.request, 'requested')
    return state.request
  }
  async function evaluate(agent, boundary, signal) {
    if (!live(agent) || agent.session.currentBatchPublication) return
    const { state, opts, route } = fresh(agent)
    if (!opts.enabled || state.blocked || signal?.aborted) return
    const version = state.version, evaluation = ++state.measurement
    const policyVersion = state.maskPolicyVersion, inputEpoch = state.inputEpoch
    const session = agent.session
    const routeRevision = maskEvidenceOf(state, session).routeRevision
    const generation = session.surface?.replaceGeneration
    let window = route.contextWindow
    if (!window && route.provider && route.model) {
      try { window = (await ctx.llm.resolveModelInfo(route.provider, route.model))?.context?.contextWindow }
      catch (error) { ctx.logger?.warn?.(`context-guard: context window unavailable: ${error}`); return }
    }
    const evaluationCurrent = () => live(agent) && session === agent.session && version === state.version &&
      evaluation === state.measurement && routeRevision === state.maskEvidence.routeRevision && !signal?.aborted && !session.currentBatchPublication
    const { policy } = fresh(agent)
    if (!evaluationCurrent() || generation !== session.surface?.replaceGeneration) return
    // One reading after route resolution funds both planning and pressure.
    const measured = ctx.tokenMeter.measure(session)
    let tokens = measured?.totalTokens
    const evidence = state.maskEvidence = sampleGrowth(state.maskEvidence, measured?.logRevision === session.seq ? tokens : undefined, route)
    let ownGeneration = generation
    const compactionAvailable = () => !pending(state.request) && !state.manual && !(state.request?.kind === 'applied' && !state.request.delivered)
    if (policy && compactionAvailable() && policyVersion === state.maskPolicyVersion && state.inputEpoch === inputEpoch) {
      const revision = session.seq, contentGeneration = session.surface?.contentGeneration
      const currentRequest = state.request
      const canCommit = () => {
        const currentOptions = readOptions()
        refreshMaskPolicy(state, currentOptions)
        const currentRoute = session.requestContext?.() ?? {}
        return evaluationCurrent() && currentOptions.enabled && !state.blocked && state.inputEpoch === inputEpoch &&
          currentOptions.softThreshold === opts.softThreshold && currentOptions.hardThreshold === opts.hardThreshold &&
          currentRoute.provider === route.provider && currentRoute.model === route.model && currentRoute.contextWindow === route.contextWindow &&
          compactionAvailable() && state.request === currentRequest && policyVersion === state.maskPolicyVersion
      }
      const committed = await observationMasking.mask(agent, policy, measured, window, cacheState(evidence, route), evidence, signal, canCommit)
      fresh(agent)
      if (!evaluationCurrent() || (committed?.generation ?? generation) !== session.surface?.replaceGeneration) return
      ownGeneration = committed?.generation ?? generation
      if (committed && committed.revision === session.seq) tokens = committed.measurement?.totalTokens
      else if (revision !== session.seq || contentGeneration !== session.surface?.contentGeneration) {
        // An unrelated append or projection could invalidate the plan without
        // invalidating the boundary. Still evaluate the latest pressure.
        tokens = ctx.tokenMeter.measure(session)?.totalTokens
      }
    }
    const pressure = computePressure(tokens, window)
    state.ratio = pressure
    const decision = state.pressure.evaluate(pressure, boundary)
    if (decision.kind === 'force' && state.inputEpoch === inputEpoch) request(agent, 'hard', signal)
    // The awaited pre-step waterfall delivers advisories without append reentry.
    const advisory = decision.kind === 'advise' && !pending(state.request) ? renderAdvisory(pressure) : undefined
    return { advisory, generation: ownGeneration }
  }
  async function evaluateBoundary(agent, signal) {
    if (!live(agent)) return
    const { advisory } = (await evaluate(agent, 'turn', signal)) ?? {}
    if (!live(agent)) return
    const state = stateOf(agent)
    if (pending(state.request) && state.request.kind === 'requested') state.request.kind = 'waiting-boundary'
    if (advisory && live(agent) && !signal?.aborted && !pending(state.request) && !state.blocked) {
      agent.inject(userTextMessage(advisory, 'weir-context-guard'))
    }
  }
  function handoffMessage(agent, state, binding, evidence, request) {
    if (!evidence) return null
    let cut
    try { cut = finishHandoffEvidence(ctx, agent, tracker, evidence) }
    catch (error) { ctx.logger?.warn?.(`context-guard: handoff projection unavailable: ${error}`) }
    const snapshot = revalidate(agent, state, binding)
    if (!snapshot) return null
    const message = userTextMessage(renderHandoffCard({ sessionId: agent.session.id, ...cut, task: snapshot.task,
      modelHandoff: request?.modelHandoff, settledRequestId: request?.id }), 'weir-context-guard')
    return revalidate(agent, state, binding) ? message : null
  }
  function markDelivered(state, request, endSeq) {
    state.lastDeliveredCompactionSeq = Math.max(state.lastDeliveredCompactionSeq, endSeq)
    if (!request) return
    request.delivered = true
    request.modelHandoff = undefined
    request.detach?.(); request.detachMaintenance?.()
  }
  function deliver(agent, state, request, evidence) {
    if (!live(agent)) return
    const { opts } = fresh(agent)
    if (!opts.enabled || state.request !== request || request.kind !== 'applied' || request.delivered || request.controller.signal.aborted) return
    const message = handoffMessage(agent, state, request.binding, evidence, request)
    if (!message || request.delivered || state.request !== request || request.kind !== 'applied' ||
        nativeEndOf(agent) !== request.endSeq || agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length) {
      if (state.request === request) settle(agent, state, 'cancelled', { reason: 'The summary was confirmed, but the handoff was superseded.' })
      return
    }
    markDelivered(state, request, request.endSeq) // Before publishing to the native inbox.
    try {
      if (agent.status === 'running') agent.inject(message)
      else agent.followup(message)
    } catch (error) {
      state.blocked = true
      state.notice = 'Compaction produced a summary, but continuation delivery was unconfirmed. Inspect the summary and continue manually; compaction will not be repeated.'
      record(agent, request, 'resume-blocked', { reason: String(error) })
    }
  }
  async function deliverCoalescedAtIdle(agent, state, request) {
    if (request.delivered || request.idleDeliveryOffered) return
    request.idleDeliveryOffered = true
    try {
      const evidence = await agent.runMaintenance(async (signal) => {
        request.detachMaintenance = bindAbort(agent, state, signal)
        return gather(agent, state, request.binding, request.controller.signal)
      })
      deliver(agent, state, request, evidence)
    } catch (error) {
      // A competing native wake owns the next boundary. Leave the verified
      // checkpoint for pre-step; never schedule a second idle attempt.
      if (live(agent) && agent.status !== 'running' && state.request === request) {
        settle(agent, state, 'cancelled', { reason: `Coalesced continuation could not acquire idle maintenance: ${String(error)}` })
      }
    }
  }
  function attempt(agent) {
    const { state, opts, route } = fresh(agent)
    const current = state.request
    if (!live(agent) || !opts.enabled || state.manual || !pending(current) || !current.ended) return
    if (agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length) {
      settle(agent, state, 'blocked', { reason: 'Another wake was already queued before maintenance.' })
      return
    }
    if (!revalidate(agent, state, current.binding)) {
      settle(agent, state, 'cancelled', { reason: 'The execution scope changed before maintenance.' })
      return
    }
    current.kind = 'attempting'
    state.manual = current
    let evidence
    let result
    try {
      // No await before DSH admission. Public idle is only an opportunity.
      result = ctx.compaction.compactNow({
        session: agent.session,
        options: { provider: route.provider, model: route.model },
        model: agent.model, // DSH checks the live selection after a summary route failure.
        runMaintenance: (job) => agent.runMaintenance(async (signal) => {
          current.detachMaintenance = bindAbort(agent, state, signal)
          const result = await job(signal)
          // Keep evidence gathering within the existing cancellable maintenance
          // opportunity. This is not delivery: compactNow must still return.
          if (result != null && state.request === current) {
            evidence = await gather(agent, state, current.binding, current.controller.signal)
          }
          return result
        }),
      }, current.controller.signal, current.id)
    } catch (error) { failed(error); return }
    Promise.resolve(result).then((result) => {
      releaseManual()
      if (!live(agent)) return
      fresh(agent)
      if (state.request !== current || !pending(current)) return
      if (result == null) { settle(agent, state, 'noop', { reason: 'DSH found no safe useful range; no summary was created.' }); return }
      if (result.sourceCommandId !== current.id || !Number.isSafeInteger(result.summarySeq) || !Number.isSafeInteger(result.endSeq) || result.endSeq !== current.endSeq) {
        settle(agent, state, 'failed', { reason: 'DSH returned no matching verified native settlement.' }); return
      }
      state.lastDeliveredCompactionSeq = Math.max(state.lastDeliveredCompactionSeq, current.endSeq)
      settle(agent, state, 'applied', { summarySeq: result.summarySeq, compactionId: result.compactionId })
      deliver(agent, state, current, evidence)
      // Never reset hysteresis on success: only a low reading rearms it.
    }).catch(failed)
    function releaseManual() {
      if (state.manual === current) state.manual = null
      if (current.endSeq !== undefined) state.lastDeliveredCompactionSeq = Math.max(state.lastDeliveredCompactionSeq, current.endSeq)
    }
    function failed(error) {
      releaseManual()
      if (!live(agent) || state.request !== current || !pending(current)) return
      if (classifyCompactionOutcome(error) === 'busy') settle(agent, state, 'blocked', { reason: 'DSH maintenance was busy; the request remains unfinished.' })
      else {
        settle(agent, state, 'failed', { reason: String(error?.message ?? error), uncertain: ['commit', 'persistence'].includes(error?.code) })
        ctx.logger?.warn?.(`context-guard: compaction failed: ${error?.message ?? error}`)
      }
    }
  }
  const coordinator = {
    evaluateBoundary,
    blocksContinuation: (agent) => {
      const { state } = fresh(agent)
      return state.blocked || !!pending(state.request) || (state.request?.kind === 'applied' && !state.request.delivered)
    },
  }
  ctx.reflect.provide('weirCompactionCoordinator', coordinator)
  ctx.on('agent/turn-stopping', ({ agent, signal }) => evaluateBoundary(agent, signal))
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !live(agent)) return
    const state = stateOf(agent)
    const request = state.request
    if (request?.kind === 'applied' && !request.delivered) void deliverCoalescedAtIdle(agent, state, request)
    else attempt(agent)
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!live(agent) || !isGenuineUserMessage(message)) return
    const state = stateOf(agent)
    state.inputEpoch++
    const request = state.request
    if (request && !request.delivered && (request.kind === 'applied' || pending(request))) {
      settle(agent, state, 'cancelled', { reason: 'Genuine user input superseded continuation.' })
    }
  })
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    if (!live(agent)) return next()
    const { state, opts } = fresh(agent)
    const inputEpoch = state.inputEpoch, version = state.version
    const current = state.request
    const applied = current?.kind === 'applied' && !current.delivered ? current : undefined
    const endSeq = nativeEndOf(agent)
    const binding = applied ? applied.binding : state.native?.endSeq === endSeq ? state.native.binding : null
    const generation = agent.session.surface?.replaceGeneration
    const result = await evaluate(agent, 'step', signal)
    const advisory = result?.advisory
    const decision = await next()
    if (!live(agent)) return decision
    const interrupted = () => {
      if (!signal?.aborted && state.inputEpoch === inputEpoch) return false
      state.lastDeliveredCompactionSeq = Math.max(state.lastDeliveredCompactionSeq, endSeq)
      if (applied && state.request === applied) settle(agent, state, 'cancelled', { reason: 'Active work was interrupted.' })
      return true
    }
    if (interrupted() || decision.kind !== 'enter') return decision
    fresh(agent)
    const cardCurrent = () => version === state.version && state.request === current && !state.manual &&
      endSeq === nativeEndOf(agent) && (result?.generation ?? generation) === agent.session.surface?.replaceGeneration &&
      endSeq > state.lastDeliveredCompactionSeq && (!applied || (applied.kind === 'applied' && !applied.delivered))
    let card
    if (!opts.enabled) state.lastDeliveredCompactionSeq = Math.max(state.lastDeliveredCompactionSeq, endSeq)
    if (opts.enabled && !pending(current) && (!applied || applied.endSeq === endSeq) && cardCurrent()) {
      const evidence = await gather(agent, state, binding, signal)
      if (!live(agent) || interrupted()) return decision
      fresh(agent)
      if (cardCurrent()) {
        card = handoffMessage(agent, state, binding, evidence, applied)
        if (interrupted() || !cardCurrent()) return decision
        if (card) markDelivered(state, applied, endSeq)
        else if (applied) settle(agent, state, 'cancelled', { reason: 'The summary was confirmed, but the handoff was superseded.' })
        else state.lastDeliveredCompactionSeq = endSeq
      }
    }
    const genuine = messages.some(isGenuineUserMessage)
    const notice = genuine ? state.notice : null
    if (genuine) { state.notice = null; state.blocked = false }
    const text = notice ?? (!card && version === state.version ? advisory : undefined)
    if (!text && !card) return decision
    const appended = [...decision.messages]
    if (text) appended.push(userTextMessage(text, 'weir-context-guard'))
    if (card) appended.push(card)
    return { ...decision, messages: appended }
  })
  ctx.on('session/event', (session, event) => {
    const agent = ctx.agents.get(session.id)
    if (disposed || !agent || agent.session !== session) return
    const state = stateOf(agent), current = state.request
    state.maskEvidence = foldMaskEvidence(maskEvidenceOf(state, session), event)
    if (event.type === 'compaction/start' && !state.manual) {
      state.native = { id: event.data.compactionId, binding: pending(current) ? current.binding : bindHandoff(agent, state) }
    }
    if (event.type === 'compaction/end' && nativeEndOf(agent) === event.seq) {
      if (state.native?.id === event.data.compactionId) state.native.endSeq = event.seq
      // Own work is reserved until compactNow returns, including on failure.
      if (state.manual && event.data.sourceCommandId === state.manual.id) state.manual.endSeq = event.seq
      else if (!state.manual && pending(current) && event.seq >= current.acceptedSeq && current.nativeStarted === event.data.compactionId && agent.session.surface?.replaceGeneration > current.generation) {
        current.endSeq = event.seq
        settle(agent, state, 'applied', { compactionId: event.data.compactionId, endSeq: event.seq, origin: 'native' })
      } else if (current?.kind === 'applied' && !current.delivered && event.seq > current.endSeq) {
        settle(agent, state, 'cancelled', { reason: 'A newer native compaction superseded continuation.' })
      }
      return // Never wake inside session/event publication.
    }
    if (event.type === 'turn/end' && event.data?.reason?.kind === 'aborted') {
      state.lastDeliveredCompactionSeq = Math.max(state.lastDeliveredCompactionSeq, nativeEndOf(agent))
      settle(agent, state, 'cancelled', { reason: 'Turn interrupted.' })
      return
    }
    if (!pending(current)) return
    if (event.type === 'compaction/start' && event.seq >= current.acceptedSeq) current.nativeStarted = event.data.compactionId
    if (event.type === 'turn/end') current.ended = true
    else if (event.type === 'turn/start' && current.ended && current.kind !== 'attempting') {
      settle(agent, state, 'blocked', { reason: 'Another wake reached the next turn before maintenance.' })
    }
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const state = states.get(agent)
    if (state) settle(agent, state, 'cancelled', { reason: 'Agent disposed.' })
    states.delete(agent)
  })
  const refreshSettings = () => { for (const agent of states.keys()) fresh(agent) }
  ctx.on('loader/volatile-update', refreshSettings)
  // Loader deliveries are fiber-local. Subscribe to the settings row's relay
  // so a publish-and-revert there invalidates every in-flight masking plan.
  ctx.inject?.(['weirSettings'], scope => scope.weirSettings.onChange?.(refreshSettings))
  const compactTool = {
    name: 'compact_context', description: COMPACT_CONTEXT_DESCRIPTION,
    parameters: { type: 'object', properties: Object.fromEntries(Object.entries(MODEL_HANDOFF_LIMITS).map(([key, cap]) => [key, { type: 'string', description: `Optional handoff ${key.replace('_', ' ')} (up to ${cap} characters).` }])), required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: value.text }] },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('compact_context requires an owning agent session')
      const fields = {}
      for (const [key, cap] of Object.entries(MODEL_HANDOFF_LIMITS)) {
        if (args?.[key] === undefined) continue
        if (typeof args[key] !== 'string') return { queued: false, text: `Compaction not scheduled: ${key} must be a string.` }
        const value = args[key].trim().slice(0, cap).replace(/[\uD800-\uDBFF]$/u, '')
        if (value) fields[key] = value
      }
      const accepted = request(exec.agent, 'model', exec.signal)
      if (!accepted) return { queued: false, text: 'Compaction not scheduled: guard disabled, scope unavailable, interrupted, or blocked pending genuine user input.' }
      // Duplicate calls coalesce under the same identity; do not overwrite an
      // already accepted handoff or attach a payload to in-flight maintenance.
      if (!accepted.modelHandoff && accepted.kind !== 'attempting' && Object.keys(fields).length) {
        accepted.modelHandoff = { ...fields, requestId: accepted.id }
      }
      const echoed = Object.keys(MODEL_HANDOFF_LIMITS).flatMap(key => accepted.modelHandoff?.[key] ? [`${key}: ${JSON.stringify(accepted.modelHandoff[key])}`] : [])
      exec.concludeTurn?.()
      return { queued: true, requestId: accepted.id, text: `Compaction request ${accepted.id} queued, not completed. The turn will end. If maintenance is busy or another wake wins, it will be blocked without background retry.${echoed.length ? `\nAccepted model handoff:\n${echoed.join('\n')}` : ''}` }
    },
  }
  ctx.tools.register(compactTool)
  function ownsStatus(agent) {
    // Agents is shared across presets and retained revisions. Tool visibility
    // is not an ownership test for an isolated coordinator.
    const registry = ctx.get('agentPresets')
    const owner = registry?.serviceFor?.(agent, 'weirCompactionCoordinator')
    if (owner != null) return owner === coordinator
    // Only a preset-free Host or an empty mirror can lack the isolated service.
    const preset = registry?.composedPreset?.(agent.ctx) ?? agent.session.header?.agentPreset
    if (preset) {
      if (preset !== 'weir' && preset !== 'weir-creative') return false
      const revisions = registry?.inspectCompositions?.(agent.ctx)
      if (revisions?.length !== 1 || revisions[0].id !== preset || revisions[0].modules?.length !== 0) return false
    }
    return ctx.tools.get('compact_context', agent) === compactTool
  }
  const offStatusProbe = registerStatusProbe('contextGuard', ({ agent, session, sessionId }) => {
    if (!agent?.session || !live(agent) || (session !== undefined && session !== agent.session) ||
        (sessionId !== undefined && sessionId !== agent.session.id) || !ownsStatus(agent)) return null
    const state = states.get(agent)
    const opts = readOptions()
    const { enabled, softThreshold, hardThreshold } = opts
    const ratio = enabled ? state?.ratio ?? null : null
    return {
      ratio,
      level: ratio === null ? 'unknown' : ratio >= hardThreshold ? 'hard' : ratio >= softThreshold ? 'soft' : 'normal',
      compactionState: state?.blocked ? 'blocked' : pending(state?.request) ||
        (state?.request?.kind === 'applied' && !state.request.delivered) ? 'pending' : 'idle',
      masking: { enabled: Boolean(enabled && maskingPolicy(opts)), ...summarizeMasking(tracker.stateOf(agent.session)) },
    }
  })
  return () => {
    disposed = true
    offStatusProbe()
    for (const [agent, state] of states) settle(agent, state, 'cancelled', { reason: 'Coordinator disposed.' })
    states.clear()
  }
}
export { name, inject, apply }
