import { isShellJob } from './shell-job.js'
// One live driver for both native plans. Never recover execution from history.
import { createContinuationState, DEFAULTS } from './state-machine.js'
import { AUDIT_TYPES, createAudit } from '../shared/audit.js'
import { userTextMessage } from '../shared/user-message.js'
import { decide, evidenceFor, progressTracker } from './decision.js'
import { injectOrWarn, isGenuineUserMessage, overlayConfig } from '../shared/runtime-messages.js'
import { onWorktreeQuestionSettled, registerStatusProbe } from '../status/bridge.js'
import { emitTaskExecutionChanged } from '../status/task-events.js'
import { argumentError, isRecord, nonBlank } from '../shared/tool-arguments.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { createScope, emptyScope } from './scope.js'
import { authorizeTaskSteps } from './step-authorization.js'

export const name = 'weir-todo-driver'
export const inject = ['tools', 'agents', 'sessionProjections', 'std:timer']

export function apply(ctx, config = {}) {
  const audit = createAudit(ctx)
  const opts = overlayConfig(ctx, 'todoDriver', config, { defaults: DEFAULTS })
  const live = new Map(), listeners = new Set(), disposers = [], disposed = new WeakSet()
  let closed = false

  const child = agent => isDelegatedChild({ agent }) || agent?.session?.header?.origin === 'subagent'
  const localHandoffs = new WeakMap()
  function owns(agent) {
    if (closed || !agent?.session || disposed.has(agent)) return false
    const { id, header } = agent.session
    if (header?.origin === 'side' || ctx.agents.get(id) !== agent) return false
    const registry = ctx.get('agentPresets')
    const preset = registry?.composedPreset?.(agent.ctx) ?? header?.agentPreset
    if (preset && preset !== 'weir' && preset !== 'weir-creative') return false
    const owner = registry?.serviceFor?.(agent, 'weirTaskExecution')
    if (owner != null) return owner === service
    // The Host mirror can be preset-free or retain an empty preset for
    // notification routing. A missing service in a real composition is a veto.
    if (preset) {
      const revisions = registry?.inspectCompositions?.(agent.ctx)
      if (revisions?.length !== 1 || revisions[0].id !== preset || revisions[0].modules?.length !== 0) return false
    }
    return ctx.tools.get('stop_continuation', agent) === stopTool
  }
  function lookup(agent) {
    const row = live.get(agent)
    return row?.session === agent?.session && owns(agent) ? row : undefined
  }
  function cancel(row) {
    const ticket = row.ticket
    if (!ticket) return
    row.ticket = null
    ticket.cancel?.()
    emitTaskExecutionChanged(row.agent)
  }
  function invalidate(row) {
    row.snapshot = Symbol('handoff')
    row.retryWake = row.handoffWake = row.compacting = row.compacted = null
    cancel(row)
    for (const listener of [...listeners]) {
      try { listener(row.agent) } catch { ctx.logger?.warn?.('Task scope listener failed') }
    }
  }
  function attach(agent) {
    if (child(agent) || !owns(agent)) {
      if (live.has(agent)) detach(agent, false)
      return
    }
    for (const prior of live.keys()) if (prior !== agent && prior.id === agent.id) detach(prior)
    if (live.has(agent)) return
    const row = { agent, session: agent.session, claims: new Set(), progress: progressTracker(), budget: createContinuationState(opts), snapshot: Symbol('handoff'), interactions: new Set() }
    row.scope = createScope(ctx, agent, () => invalidate(row))
    row.steps = authorizeTaskSteps(agent)
    // RC4 has no structured job ID in the notice. Pair the notice with a
    // locally observed, uncollected shell settlement from this exact request.
    const shells = new Map()
    row.offJobs = ctx.get('jobs')?.events?.subscribe({ owner: agent.id }, event => {
      const { job } = event
      if (job?.owner !== agent.id || !isShellJob(job)) return
      if (event.type === 'registered') {
        const epoch = row.scope.goalEpoch
        if (epoch) shells.set(job.id, epoch)
      } else if (event.type === 'settled' || event.type === 'removed') {
        const epoch = shells.get(job.id)
        shells.delete(job.id)
        if (!epoch || event.type !== 'settled' || event.cause !== 'producer' || event.awaited) return
        // RC4 notifies owner listeners before the scoped tool-jobs listener,
        // which inserts the notice synchronously. Never save a spare credit.
        row.settling = epoch
        queueMicrotask(() => { row.settling = null })
      }
    })
    live.set(agent, row)
    row.scope.sample()
  }
  function detach(agent, permanent = true) {
    const row = live.get(agent)
    if (permanent) disposed.add(agent)
    if (!row) return
    live.delete(agent)
    row.offJobs?.()
    row.steps.dispose()
    invalidate(row)
  }
  function bySession(session) {
    const row = lookup(ctx.agents.get(session.id))
    return row?.session === session ? row : undefined
  }
  const service = {
    autoFor(agent) { return lookup(agent)?.scope.read().scope ?? emptyScope() },
    dispatchFor(agent, step) {
      const row = lookup(agent)
      if (!row) return
      const { assignment } = row.scope.read()
      if (assignment.reason === 'PLAN_RESTRICTED' || assignment.reason === 'SOURCE_UNAVAILABLE') return assignment
      if (row.queued || !step || row.admitted !== step || row.ended) return Object.freeze({ reason: 'STALE_REQUEST' })
      if (assignment.reason) return assignment
      if (assignment.closed) return Object.freeze({ reason: 'NO_LIVE_GOAL' })
      if (!row.currentTurn && !row.shellTurn || !admitted(row, step)) return Object.freeze({ reason: 'STALE_REQUEST' })
      return assignment
    },
    assignmentFor(agent) { return lookup(agent)?.scope.read().assignment },
    onScopeChange(listener) {
      if (!closed) listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    handoffFor(agent) {
      // A delegated worker owns its local conversation, never a task grant.
      // The coordinator separately checks its session, input and cancellation.
      if (child(agent) && owns(agent)) {
        if (!localHandoffs.has(agent)) localHandoffs.set(agent, Symbol('local handoff'))
        return { epoch: localHandoffs.get(agent), valid: true, task: null }
      }
      const row = lookup(agent)
      if (!row) return { epoch: null, valid: false, task: null }
      const read = row.scope.read()
      const { scope, todos, pending, problem, cut, pauseResult } = read
      const evidence = evidenceFor(ctx, row, read)
      const valid = row.budget.armed && (!scope.tree || row.currentTurn) && !problem && !pauseResult && !scope.revoked && !cut.planning && !row.queued &&
        !evidence?.unknown && (!scope.paused.length || !!scope.eligible.length)
      const task = todos?.length ? { source: 'todo', todos } : scope.tree ? {
        source: 'timeline', tree: scope.tree, active: scope.active, pending, blocked: scope.blocked, waiting: evidence.waiting.filter(id => scope.eligible.includes(id)),
      } : null
      const identity = JSON.stringify([valid, task, scope.paused, evidence?.evidence])
      if (row.lastHandoff !== identity) row.snapshot = Symbol('handoff')
      row.lastHandoff = identity
      return { epoch: row.snapshot, valid, task: valid ? task : null }
    },
  }
  ctx.reflect.provide('weirTaskExecution', service)
  const on = (event, fn) => disposers.push(ctx.on(event, fn))
  on('agent/created', ({ agent }) => { attach(agent) })
  // Blank live sessions can join a revision after agent/created. Selection
  // broadcasts are also used for refresh: never reset an unchanged owner.
  on('agent-preset/selected', id => { attach(ctx.agents.get(id)) })
  on('agent/disposed', ({ agent }) => { detach(agent) })
  on('session/disposed', session => {
    for (const row of live.values()) if (row.session === session) detach(row.agent)
  })
  on('agent/inbox/claimed', ({ agent, message }) => {
    const row = lookup(agent)
    if (row && isGenuineUserMessage(message)) row.claims.add(message.id)
  })
  on('system-prompt/assemble', (_presentation, { agent, toolStep }, next) => {
    const row = lookup(agent)
    row?.steps.capture(toolStep)
    if (row && toolStep?.agent === agent) {
      row.proposed = toolStep
      row.inputs = row.claims
      row.claims = new Set()
    }
    return next()
  })
  on('tools/change', () => {
    for (const row of live.values()) {
      row.steps.narrow()
      try { if (lookup(row.agent)) row.scope.sample() } catch { cancel(row) }
    }
  })
  function admitted(row, step) {
    if (!step || row.admitted !== step || row.ended || row.queued) return false
    try { return ![...row.agent.inbox.nextTurn, ...row.agent.inbox.nextStep].some(isGenuineUserMessage) }
    catch { return false }
  }
  on('tools/pre-execute', (exec, next) => {
    const row = lookup(exec.agent)
    if (row && (exec.name === 'todo_write' || admitted(row, exec.toolStep))) {
      // A committed step can verify an existing delivery without permission
      // to dispatch, register new work or drive automatic continuation.
      row.scope.begin(exec, row.currentTurn ? 'automatic' : row.shellTurn ? 'shell' : 'delivery')
    }
    return next()
  })
  on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (exec.name !== 'timeline_read' || result.isError !== true || result.error?.info?.code !== 'TIMELINE_INVALID_ARGUMENT' ||
        decision.kind !== 'accept' || Object.hasOwn(decision, 'content') || Object.hasOwn(decision, 'value') ||
        exec.signal.aborted || !isRecord(exec.arguments) || !lookup(exec.agent) ||
        !exec.definition || ctx.tools.get(exec.name, exec.agent) !== exec.definition) return decision
    const fields = Object.keys(exec.arguments)
    const mixed = fields.includes('task') && (fields.includes('status') || fields.includes('limit')) ||
      fields.length > 1 && (fields.includes('report') || fields.includes('annotation'))
    if (!mixed) return decision
    const text = 'Choose one: task with optional tree (no status or limit), a list with tree/status/limit, or report or annotation alone. Omit unused fields, including empty strings.'
    return { ...decision, content: [...result.content, { type: 'text', text }] }
  })
  on('tools/result', (exec, result) => {
    const row = lookup(exec.agent)
    if (!row) return
    if (exec.name === 'timeline_pull' || exec.name === 'timeline_read') {
      try {
        const read = row.scope.read()
        row.progress.checked(exec, result, read, evidenceFor(ctx, row, read))
      } catch { /* A malformed read cannot certify a dependency check. */ }
      return
    }
    if (exec.name === 'timeline_tasks' && !admitted(row, exec.toolStep)) return
    try { row.scope.finish(exec, result) } catch { row.scope.interrupt() }
  })
  disposers.push(ctx.sessionProjections.onChanged?.((session, key) => {
    if (!['timeline', 'plan', 'todos', 'userQuestions'].includes(key)) return
    const row = bySession(session)
    if (!row) return
    const cut = row.scope.sample()
    if (cut.interaction !== false) cancel(row)
  }))
  function decision(row, read, phase) {
    try { return decide(ctx, row, read, opts, phase) }
    catch { return { state: 'unknown', reason: 'evidence' } }
  }
  function freeze(row, reason, notice, state = 'failed') {
    row.stopKind = reason
    row.stopState = state
    row.budget.onStopContinuation(notice)
    row.scope.interrupt(reason === 'budget' || reason === 'progress' ? 'freeze' : 'terminal')
    audit(row.session, AUDIT_TYPES.continuationBlocked, { notice })
    ctx.logger?.warn?.(`todo-driver: ${notice}`)
  }
  function deliver(row, verdict, retry) {
    const { agent } = row
    const message = userTextMessage(verdict.message, 'weir-todo-driver')
    row.sending = message.id
    if (retry) row.retryWake = message.id
    // RC2 steer/followup are synchronous void methods. Verify this precise
    // message in the insertion event or queue, not the method's return value.
    const sent = injectOrWarn(ctx, `todo-driver: could not ${retry ? 'queue' : 'steer'} continuation for "${agent.id}"`, () => {
      if (retry) agent.followup(message)
      else agent.steer(message)
      return row.inserted === message.id || [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(item => item.id === message.id)
    })
    row.sending = null
    if (row.inserted === message.id || sent) {
      row.budget.delivered(retry)
      if (!retry) row.progress.sent()
    } else freeze(row, 'delivery', 'Task continuation delivery was not confirmed.')
    emitTaskExecutionChanged(agent)
  }
  function schedule(row, delay, read, verdict) {
    const { agent } = row
    const ticket = { at: Date.now() + delay }
    const fire = () => {
      if (row.ticket !== ticket) return
      row.ticket = null
      try {
        if (!lookup(agent) || agent.status !== 'idle') return
        const current = row.scope.read()
        if (current.version !== read.version) return
        const next = decision(row, current, 'retry')
        if (next.message && next.message === verdict.message && row.scope.version === read.version && !row.ticket) deliver(row, next, true)
      } finally { emitTaskExecutionChanged(agent) }
    }
    row.ticket = ticket
    try {
      ticket.cancel = ctx.get('std:timer').timeout(fire, Math.max(0, delay))
      emitTaskExecutionChanged(agent)
    } catch { cancel(row) }
  }
  on('agent/inbox/inserted', ({ agent, message }) => {
    const row = lookup(agent)
    if (!row) return
    if (row.settling && message.source?.kind === 'tool-jobs' && message.source.form === 'notice') {
      row.shell = { id: message.id, epoch: row.settling }
      row.settling = null
    }
    if (row.sending === message.id) { row.inserted = message.id; return }
    if (message.source?.kind === 'weir-context-guard' && row.compacted && row.compacted === row.scope.version) {
      row.handoffWake = message.id
      row.compacted = null
    }
    if (isGenuineUserMessage(message)) {
      row.admitted = row.proposed = null
      row.queued = true
      row.scope.interrupt('queued')
    }
    cancel(row)
  })
  on('agent/error', ({ agent, error }) => {
    const row = lookup(agent)
    if (row) row.error = error
  })
  on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const row = lookup(agent)
    if (!row || row.turn !== turn || row.ended || row.evaluating) return
    const before = row.scope.read()
    row.evaluating = true
    try {
      const coordinator = ctx.get('weirCompactionCoordinator')
      if (coordinator) await coordinator.evaluateBoundary(agent, signal)
    } catch { return } finally { row.evaluating = false }
    if (lookup(agent) !== row || row.ended || row.turn !== turn) return
    const read = row.scope.read()
    const eligible = !signal?.aborted && !row.error && !row.ticket && before.version === read.version
    const verdict = eligible && decision(row, read, 'boundary')
    const result = row.budget.decideAtTurnStopping({ signal, error: row.error, eligible: !!verdict?.message })
    if (!row.budget.armed && !row.stopKind) {
      row.stopKind = 'interrupt'
      row.scope.interrupt('terminal')
    }
    if (result.kind === 'continue' && row.scope.version === read.version) deliver(row, verdict, false)
    else if (result.kind === 'blocked') freeze(row, 'budget', 'Task continuation budget exhausted.', 'blocked')
    else if (verdict?.state === 'stalled') freeze(row, 'progress', 'No new progress after task review.', 'stalled')
  })
  on('worktree/question', (session, question) => {
    const row = bySession(session)
    if (row) { row.interactions.add(question); cancel(row) }
  })
  disposers.push(onWorktreeQuestionSettled((id, question) => lookup(ctx.agents.get(id))?.interactions.delete(question)))
  on('session/event', (session, event) => {
    if (event.type === 'turn/start') attach(ctx.agents.get(session.id))
    const row = bySession(session)
    if (!row) return
    const data = event.data
    switch (event.type) {
      case 'user/message':
        if (!isGenuineUserMessage(event)) {
          const kind = data.source?.kind
          if (kind === 'tool-jobs' && data.id && data.id === row.shell?.id) {
            row.shellTurn = row.shell.epoch === row.scope.goalEpoch
            row.shell = null
          }
          if (row.currentTurn || row.ended || !data.id) break
          if (kind === 'weir-todo-driver' && row.retryWake === data.id ||
            kind === 'weir-context-guard' && row.handoffWake === data.id) row.currentTurn = true
          else if (['tool-jobs', 'subagent-settled', 'weir-delegate'].includes(kind)) {
            // A label is not proof of delivery. Require fresh contributions
            // certified by the delegation owner against this exact grant.
            const facts = evidenceFor(ctx, row, row.scope.read())
            if (facts && !facts.unknown && facts.evidence.some(key => !row.previousEvidence?.has(key))) row.currentTurn = true
          }
          if (row.currentTurn) row.retryWake = row.handoffWake = null
          break
        }
        if (!row.inputs?.delete(data.id)) row.admitted = null
        row.currentTurn = true
        row.queued = false
        row.stopKind = row.stopState = row.error = null
        row.budget.onUserMessage()
        row.progress = progressTracker()
        row.scope.reset()
        break
      case 'turn/start':
        row.claims.clear()
        row.turn = data.turn
        row.admitted = row.proposed = null
        row.shellTurn = row.currentTurn = false
        row.compacted = row.compacting = null
        row.ended = false
        row.error = null
        row.compaction = false
        cancel(row)
        row.scope.newTurn()
        break
      case 'compaction/start':
        row.compacting = row.currentTurn && { id: data.compactionId, version: row.scope.version }
        break
      case 'compaction/end':
        if (data.compactionId && row.compacting?.id === data.compactionId && !data.error) row.compacted = row.compacting.version
        row.compacting = null
        break
      // The host assembles AFTER claiming inputs but BEFORE committing the
      // step and its user messages. A later insertion invalidates both slots.
      case 'step/start':
        row.admitted = row.proposed
        row.proposed = null
        row.scope.step()
        break
      case 'step/end': row.admitted = null; break
      case 'todo/write': row.scope.wrote(); break
      case 'approval/asked': row.interactions.add(data.id); cancel(row); break
      case 'approval/decided': row.interactions.delete(data.id); break
      case 'tool/call':
        if (['ask_user_question', 'exit_plan_mode'].includes(data.name)) row.interactions.add(data.callId)
        break
      case 'tool/result': row.interactions.delete(data.message.toolCallId); break
      case 'turn/end': {
        if (row.turn !== data.turn || row.ended) return
        row.settling = null
        row.ended = true
        const read = row.scope.read()
        row.previousEvidence = new Set(evidenceFor(ctx, row, read)?.evidence)
        row.retryWake = row.handoffWake = null
        const verdict = data.reason?.kind === 'error' && decision(row, read, 'reserve')
        const result = row.budget.decideTurnEnd(data.reason, !!verdict?.message)
        if (!row.budget.armed && !row.stopKind) {
          row.stopKind = 'interrupt'
          row.scope.interrupt('terminal')
        }
        if (result.kind === 'blocked') freeze(row, 'budget', result.notice)
        if (result.kind === 'continue' && read.version === row.scope.version) schedule(row, result.delayMs, read, verdict)
        break
      }
    }
  })
  const stopTool = {
    name: 'stop_continuation',
    description: `Stop automatic task continuation only for a genuine overall blocker such as missing permission, a user decision or repeated identical failures. Continue independent authorized work first. Supply a concrete reason. This does not pause a tree or suppress settlement notices. New user input permits reassessment, not automatic resumption.`,
    parameters: {
      type: 'object', properties: { reason: { type: 'string', description: 'State the concrete blocker in a non-blank string.' } }, required: ['reason'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: `Continuation stopped: ${value.reason}` }] },
    async execute(args, exec) {
      if (!isRecord(args) || !nonBlank(args.reason)) {
        throw argumentError('STOP_CONTINUATION_INVALID_REASON',
          ['Supply an object with reason: a non-blank string describing the concrete blocker.'],
          'This request did not stop continuation.')
      }
      const row = lookup(exec.agent)
      if (!row || exec.signal?.aborted) throw Error('stop_continuation requires a live owning main agent')
      const reason = args.reason.trim()
      if (row.budget.armed || row.stopKind === 'progress' || row.stopKind === 'budget') {
        row.stopKind = 'stop'
        row.stopState = null
        row.budget.onStopContinuation(reason)
        row.scope.interrupt('terminal')
        audit(row.session, AUDIT_TYPES.continuationStop, { reason })
      }
      return { stopped: true, reason }
    },
  }
  ctx.tools.register(stopTool)
  function probeRow({ agent, sessionId, session }) {
    const row = lookup(agent)
    return row && row.session === session && session.id === sessionId ? row : null
  }
  disposers.push(registerStatusProbe('taskGuidance', target => {
    const row = probeRow(target)
    if (!row?.budget.armed || target.toolStep?.agent !== row.agent) return null
    return row.scope.guidance(target.toolStep)
  }))
  disposers.push(registerStatusProbe('todoDriver', target => {
    const row = probeRow(target)
    if (!row) return null
    const read = row.scope.inspect()
    const { source, todos, scope } = read
    const retrying = !!row.ticket && !read.problem && read.cut.planning === false
    const { state, reason } = retrying ? { state: 'retrying', reason: 'provider' } : decision(row, read, 'status')
    const { armed, consecutive, stopReason, errorStreak } = row.budget
    const facts = read.assignment?.tree && evidenceFor(ctx, row, read)
    return { enabled: opts.enabled, armed, consecutive, maxConsecutive: opts.maxConsecutive,
      retrying, retryAt: retrying ? row.ticket.at : null, pausedReason: stopReason,
      source, todos: todos?.length ? { total: todos.length, completed: todos.filter(t => t.status === 'completed').length } : null,
      retryCount: errorStreak, state, reason, unresolved: !!facts?.unresolved || !!facts?.unknown || !['idle', 'done'].includes(state) && (state !== 'disabled' || !!scope.tree || !!todos?.some(t => t.status !== 'completed')) }
  }))
  return () => {
    closed = true
    for (const agent of live.keys()) detach(agent)
    listeners.clear()
    for (const dispose of disposers.splice(0)) dispose?.()
  }
}
