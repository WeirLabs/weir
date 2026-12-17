// Weir todo driver: continues the session while todos remain unfinished.
// Normal continuation steers at the sanctioned agent/turn-stopping boundary;
// the provider-error path schedules a counted, delayed Agent.followup from a
// timer (never inside an event dispatch — session appends reject reentry).
// Plain ESM, ctx-only.
import { createContinuationState, DEFAULTS, isProviderError, renderContinuation } from './state-machine.js'
import { AUDIT_TYPES, createAudit } from '../shared/audit.js'
import { userTextMessage } from '../shared/user-message.js'
import { injectOrWarn, isGenuineUserMessage, overlayConfig } from '../shared/runtime-messages.js'
import { registerStatusProbe } from '../status/bridge.js'
import { liveProjection } from '../shared/session-state.js'
import { argumentError, isRecord, nonBlank } from '../shared/tool-arguments.js'

const name = 'weir-todo-driver'
const inject = ['tools', 'agents']

const STOP_CONTINUATION_DESCRIPTION = `Stop the todo continuation driver for this session. Call this ONLY when remaining todos are genuinely blocked: a decision only the user can make, a missing credential or permission, or repeated identical failures. Provide the concrete reason. Continuation stays off until the user's next message.`

const apply = (ctx, config = {}) => {
  const audit = createAudit(ctx)
  // Settings overlay (absent service = no-op): todoDriver section wins over row config.
  const opts = overlayConfig(ctx, 'todoDriver', config, { defaults: DEFAULTS })
  /** Per-session continuation states. */
  const states = new Map()
  /** Per-session pending delayed-continuation timer handles. */
  const timers = new Map()
  const retryDeadlines = new Map()
  /** Sessions whose current/last turn errored on a provider failure. */
  const providerErrorPending = new Map()

  function stateOf(sessionId) {
    let state = states.get(sessionId)
    if (!state) {
      state = createContinuationState(opts)
      states.set(sessionId, state)
    }
    return state
  }

  function remainingTodos(session) {
    // RC1 clears todos on turn/start and reports stopped reducers via meta.
    // Never fall back to scanning historical todo/write events when a projection
    // registry exists.
    const projections = ctx.get('sessionProjections')
    if (projections) {
      const todos = liveProjection(projections, session, 'todos')
      return Array.isArray(todos) ? todos.filter((todo) => todo.status !== 'completed').map((todo) => todo.content) : []
    }
    const events = session.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event.type === 'todo/write' && Array.isArray(event.data?.todos)) {
        return event.data.todos.filter((todo) => todo.status !== 'completed').map((todo) => todo.content)
      }
    }
    return []
  }

  // Host-plane jobs are scoped to their owning session, not descendant agents.
  function jobsRunningOf(session) {
    try {
      return ctx.get('jobs')?.list(session.id).some((job) => job.status === 'running' || job.status === 'stopping') ?? false
    } catch (error) {
      ctx.logger?.warn?.(`todo-driver: could not list jobs for "${session.id}": ${error?.message ?? error}`)
      return false
    }
  }

  function cancelTimer(sessionId) {
    const handle = timers.get(sessionId)
    if (handle !== undefined) {
      clearTimeout(handle)
      timers.delete(sessionId)
      retryDeadlines.delete(sessionId)
    }
  }

  const modeBlocks = agent => agent && ctx.get?.('weirModes')?.todoDriverEnabledFor(agent) === false
  const compactionBlocks = (agent) => agent && ctx.get?.('weirCompactionCoordinator')?.blocksContinuation(agent) === true
  function inboxHasPendingUserInput(agent) {
    try {
      const queues = [agent?.inbox?.nextTurn, agent?.inbox?.nextStep]
      for (const queue of queues) {
        if (!Array.isArray(queue)) continue
        for (const message of queue) {
          if (isGenuineUserMessage(message)) return true
        }
      }
      return false
    } catch {
      return false
    }
  }

  /** Delayed followup continuation for the provider-error path. */
  function scheduleRetry(session, delayMs) {
    const fire = () => {
      cancelTimer(session.id)
      const agent = ctx.agents.get(session.id)
      if (!agent || modeBlocks(agent) || inboxHasPendingUserInput(agent)) return
      const remaining = remainingTodos(session)
      if (remaining.length === 0) return
      if (!stateOf(session.id).armed) return
      if (jobsRunningOf(agent.session)) return
      if (compactionBlocks(agent)) return
      injectOrWarn(ctx, `todo-driver: could not queue continuation for "${session.id}"`, () => {
        agent.followup(userTextMessage(renderContinuation(remaining), 'weir-todo-driver'))
      })
    }
    cancelTimer(session.id)
    const setTimer = ctx.setTimeout ?? globalThis.setTimeout
    timers.set(session.id, setTimer(fire, Math.max(0, delayMs)))
    retryDeadlines.set(session.id, Date.now() + Math.max(0, delayMs))
  }

  // The sanctioned continuation boundary: steer and the turn runs on.
  function continueAtBoundary({ agent, signal }) {
    if (modeBlocks(agent) || compactionBlocks(agent)) return
    if (!opts.enabled) return
    const state = stateOf(agent.id)
    const remaining = remainingTodos(agent.session)
    const decision = state.decideAtTurnStopping({
      todosRemain: remaining.length > 0,
      jobsRunning: jobsRunningOf(agent.session),
      signal,
      error: providerErrorPending.get(agent.id),
    })
    if (decision.kind !== 'continue') return
    injectOrWarn(ctx, `todo-driver: could not steer continuation for "${agent.id}"`, () => {
      agent.steer(userTextMessage(renderContinuation(remaining), 'weir-todo-driver'))
    })
  }
  ctx.on('agent/turn-stopping', (payload) => {
    const coordinator = ctx.get?.('weirCompactionCoordinator')
    if (!coordinator) return continueAtBoundary(payload)
    // Evaluate before spending any budget, independently of listener order.
    return Promise.resolve(coordinator.evaluateBoundary(payload.agent, payload.signal))
      .then(() => continueAtBoundary(payload))
  })

  // Mark provider failures as they happen; the turn boundary owns the retry.
  ctx.on('agent/error', ({ agent, error }) => {
    if (isProviderError(error)) providerErrorPending.set(agent.id, error)
  })

  // Bookkeeping from the durable turn/end reason feed.
  ctx.on('session/event', (session, event) => {
    if (event.type === 'user/message') {
      // Only genuine user input (source.kind 'user') rearms; all runtime injections are skipped.
      if (isGenuineUserMessage(event)) {
        cancelTimer(session.id)
        providerErrorPending.delete(session.id)
        stateOf(session.id).onUserMessage()
      }
      return
    }
    if (event.type !== 'turn/end') return
    if (!opts.enabled) return
    const reason = event.data?.reason
    if (reason?.kind !== 'aborted' && modeBlocks(ctx.agents.get(session.id))) {
      cancelTimer(session.id)
      providerErrorPending.delete(session.id)
      return
    }
    // Cancellation bookkeeping wins; all other counters freeze while yielding.
    if (reason?.kind !== 'aborted' && compactionBlocks(ctx.agents.get(session.id))) {
      cancelTimer(session.id)
      return
    }
    const state = stateOf(session.id)
    const decision = state.decideTurnEnd(reason, remainingTodos(session).length > 0)
    if (reason?.kind !== 'error') providerErrorPending.delete(session.id)
    if (decision.kind === 'continue') {
      scheduleRetry(session, decision.delayMs)
    } else if (decision.kind === 'blocked') {
      audit(session, AUDIT_TYPES.continuationBlocked, { notice: decision.notice })
      ctx.logger?.warn?.(`todo-driver: ${decision.notice}`)
    }
  })

  ctx.tools.register({
    name: 'stop_continuation',
    description: STOP_CONTINUATION_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'State the concrete blocker in a non-blank string.' },
      },
      required: ['reason'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: `Continuation stopped: ${value.reason}` }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('stop_continuation requires an owning agent session')
      if (!isRecord(args) || !nonBlank(args.reason)) {
        throw argumentError('STOP_CONTINUATION_INVALID_REASON',
          ['Supply an object with reason: a non-blank string describing the concrete blocker.'],
          'This request did not stop continuation.')
      }
      const reason = args.reason.trim()
      stateOf(exec.agent.id).onStopContinuation(reason)
      cancelTimer(exec.agent.id)
      providerErrorPending.delete(exec.agent.id)
      audit(exec.agent.session, AUDIT_TYPES.continuationStop, { reason })
      return { stopped: true, reason }
    },
  })

  const offStatusProbe = registerStatusProbe('todoDriver', ({ agent, sessionId }) => {
    if (!agent || ctx.agents.get(sessionId) !== agent) return null
    const state = states.get(sessionId)
    const retryAt = retryDeadlines.get(sessionId) ?? null
    return {
      enabled: opts.enabled, armed: state?.armed ?? true, consecutive: state?.consecutive ?? 0,
      maxConsecutive: opts.maxConsecutive, retrying: retryAt !== null, retryAt,
      pausedReason: state?.stopReason ?? null,
    }
  })
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
    cancelTimer(agent.id)
    states.delete(agent.id)
    providerErrorPending.delete(agent.id)
  })
  // Dispose: drop all pending timers.
  return () => {
    offStatusProbe()
    if (typeof offDisposed === 'function') offDisposed()
    for (const handle of timers.values()) clearTimeout(handle)
    timers.clear()
    retryDeadlines.clear()
    states.clear()
    providerErrorPending.clear()
  }
}

export { name, inject, apply }
