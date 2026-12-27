import { isShellJob } from '../todo-driver/shell-job.js'
// Live, exact-agent evidence. Receipts constrain replays; they never populate this
// index. A dispatch gets one contribution per item, not per label or group name.
import { userTextMessage } from '../shared/user-message.js'
import { assertCurrent, holdReason, readExecution, resumeAssignment } from './timeline.js'

const activeJob = job => ['running', 'stopping'].includes(job?.status)
const unavailable = () => ({ unknown: true, waiting: [], review: [], evidence: [], independent: [], recheck: [] })

export function createTimelineEvidence(ctx, execution, receiptFor, prepareReplay, captureAuthority) {
  const parents = new Map()
  const starting = new Map()
  const guards = new WeakMap()
  let supervision
  function track(parent, items) {
    const assignments = items.map(item => item.assignment).filter(Boolean)
    if (!assignments.length) return
    if (!starting.has(parent)) starting.set(parent, new Map())
    const pending = starting.get(parent)
    for (const assignment of assignments) pending.set(assignment, (pending.get(assignment) ?? 0) + 1)
    return () => {
      for (const assignment of assignments) {
        delete assignment.pendingId
        if (pending.get(assignment) === 1) pending.delete(assignment)
        else pending.set(assignment, pending.get(assignment) - 1)
      }
      if (!pending.size) starting.delete(parent)
    }
  }
  function protect(agent, parent, assignment) {
    if (assignment) guards.set(agent, { parent, assignment })
  }
  let disposed = false
  const current = agent => !disposed && ctx.get('agents')?.get(agent.id) === agent
  function reason(parent, id) {
    const assignment = parents.get(parent)?.get(id)?.assignment ??
      [...(starting.get(parent)?.keys() ?? [])].find(item => item.pendingId === id)
    if (!assignment) return
    return assignment.held ??= holdReason(assignment, readExecution(execution, 'assignmentFor', parent))
  }
  function observe(mount) {
    supervision = mount
    return ctx.inject?.(['weirTaskExecution'], scope => {
      function changed(parent, withdrawn = false) {
        const rows = parents.get(parent)
        if (!rows && !starting.has(parent)) return
        const live = withdrawn ? null : readExecution(execution, 'assignmentFor', parent)
        for (const assignment of starting.get(parent)?.keys() ?? []) {
          assignment.held ??= holdReason(assignment, live)
          if (assignment.pendingId && assignment.held) mount.hold(parent, assignment.pendingId, assignment.held)
        }
        for (const row of rows?.values() ?? []) {
          const why = holdReason(row.assignment, live)
          if (!why) continue
          row.assignment.held = why
          if (row.channel === 'supervised') mount.hold(parent, row.id, why)
        }
      }
      const off = scope.weirTaskExecution.onScopeChange(changed)
      return () => {
        off()
        for (const parent of new Set([...parents.keys(), ...starting.keys()])) changed(parent, true)
      }
    })
  }
  function checkContact(parent, receipt) {
    const row = parents.get(parent)?.get(receipt.childId)
    if (!row && !receipt.timeline) return
    if (!row || row.channel !== receipt.lane || JSON.stringify(row.assignment.ref) !== JSON.stringify(receipt.timeline) ||
        row.channel === 'supervised' && row.status !== 'running') throw new Error('No live Timeline assignment')
    assertCurrent(row.assignment, { execution }, parent)
  }
  function authorizeReplay(agent, receipt) {
    const parent = ctx.get('agents')?.get(receipt.parentId)
    const row = parents.get(parent)?.get(agent.id)
    if (!row || JSON.stringify(row.assignment.ref) !== JSON.stringify(receipt.timeline) ||
        row.channel === 'one-shot' || (row.channel === 'supervised' && row.status !== 'running')) {
      throw new Error('No live Timeline assignment; authorize the work and resume explicitly')
    }
    assertCurrent(row.assignment, { execution }, parent)
    protect(agent, parent, row.assignment)
  }
  async function restore(parent, children, options) {
    for (const child of children) {
      if (child.status !== 'running' || !current(parent) || ctx.get('agents').get(child.id)) continue
      let receipt
      try { receipt = await receiptFor(parent, child.id, options()) } catch { /* No permission to continue. */ }
      if (current(parent) && child.status === 'running' && !ctx.get('agents').get(child.id) && (!receipt || receipt.timeline)) {
        child.status = 'blocked'
        child.report = receipt ? 'Timeline execution not restored; confirm scope before explicit resume.' : 'Original assignment unverified. Re-delegate through the normal supervision or worktree flow.'
      }
    }
  }
  async function prepareResume(parent, id, step, signal, currentAttempt) {
    const until = performance.now() + 5000
    const prior = parents.get(parent)?.get(id)
    const assignment = prior && resumeAssignment(prior.assignment, readExecution(execution, 'dispatchFor', parent, step))
    const checkAuthority = captureAuthority(parent)
    const original = ctx.get('agents').get(id)
    const originalSession = original?.session
    let delivering = false
    let row
    const check = () => {
      checkAuthority()
      if (!delivering && (ctx.get('agents').get(id) !== original || original?.session !== originalSession)) throw new Error('Resume child changed')
      if (!current(parent) || !currentAttempt() || parents.get(parent)?.get(id) !== (row ?? prior)) throw new Error('Timeline parent or attempt unavailable')
      if (assignment) assertCurrent(assignment, { execution }, parent)
      return true
    }
    check()
    const receipt = await receiptFor(parent, id, { signal, isCurrent: check })
    check()
    if (!receipt || receipt.lane !== 'supervised' || JSON.stringify(receipt.timeline) !== JSON.stringify(assignment?.ref)) {
      throw new Error('Original Timeline task identity unavailable. Confirm the work and delegate afresh.')
    }
    const replay = await prepareReplay(parent, receipt, signal, check, { until })
    // Publish only at the synchronous delivery boundary; preparation never
    // lifts the previous run's hold, including on an already-live child.
    return { check: replay.check, deliver(send) {
      replay.check()
      if (assignment) {
        row = publish(parent, { assignment }, { id }, 'supervised')
        if (!row) throw new Error('Timeline parent unavailable')
        row.run = prior.run + 1
        row.mergeRequested = prior.mergeRequested
        row.lane = prior.lane
        const agent = ctx.get('agents')?.get(id)
        if (agent) protect(agent, parent, assignment)
      }
      delivering = true
      return replay.deliver(send)
    }, rollback() {
      const rows = parents.get(parent)
      if (!row || rows?.get(id) !== row || row.status !== 'running') return
      assignment.held = 'Timeline resume was not accepted'
      rows.set(id, prior)
    } }
  }
  function constraint(agent) {
    const guard = guards.get(agent)
    if (!guard) return
    const { parent, assignment } = guard
    if (!current(parent)) return 'Timeline parent revoked'
    return assignment.held ??= holdReason(assignment, readExecution(execution, 'assignmentFor', parent))
  }
  const offTurn = ctx.on('session/event', (session, event) => {
    if (!['turn/start', 'turn/end'].includes(event?.type) || !session.header?.parentSession) return
    const agents = ctx.get('agents')
    const parent = agents?.get(session.header.parentSession)
    const row = parents.get(parent)?.get(session.id)
    if (row?.channel !== 'continuable' || agents.get(session.id)?.session !== session) return
    const turn = event.data.turn
    if (event.type === 'turn/start') {
      if (!Number.isSafeInteger(turn) || turn <= row.turn) return
      if (row.run || row.status !== 'running') row.assignment.cohort = undefined
      row.turn = turn
      row.run++
      row.status = 'running'
    } else if (turn === row.turn && row.status === 'running') row.status = event.data.reason?.kind ?? 'error'
  })
  const offStep = ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const why = constraint(agent)
    if (!why) return decision
    const message = userTextMessage(`${why}. Stop work on this entire assignment now. Do not call tools. Report completed evidence and the blocker through your existing final report contract.`, 'weir-supervision')
    return { ...decision, messages: [...decision.messages, message] }
  })
  const offGuard = ctx.tools?.guard?.(exec => {
    const why = constraint(exec.agent)
    if (why) return `${why}. Stop and report to the parent.`
  })
  function publish(parent, item, started, channel, binding, jobId) {
    if (!item.assignment || !current(parent)) return
    let rows = parents.get(parent)
    if (!rows) parents.set(parent, rows = new Map())
    const row = { assignment: item.assignment, id: started.id, channel, jobId,
      lane: binding && !binding.spec.readOnly ? binding.lane.id : undefined,
      status: 'running', accepted: new Map(), run: 0 }
    if (row.lane) {
      // Rework on the same requested delivery does not cancel the requested
      // merge. Never transfer it to an unrelated lane, leaf or execution.
      row.mergeRequested = [...rows.values()].some(prior => prior.mergeRequested && prior.lane === row.lane &&
        prior.assignment.epoch === row.assignment.epoch && prior.assignment.ref.tasks.some(id => row.assignment.ref.tasks.includes(id)))
    }
    rows.set(row.id, row)
    delete item.assignment.pendingId
    if (channel === 'continuable') {
      void started.result?.then(result => {
        if (!row.run) row.status = result.stopReason
      }, () => { if (!row.run) row.status = 'error' })
    }
    return row
  }
  function replace(parent, row, childId) {
    const rows = parents.get(parent)
    if (!row || rows?.get(row.id) !== row) return
    rows.delete(row.id)
    row.id = childId
    rows.set(row.id, row)
  }
  function landRequested(parent, lane, childId) {
    const row = parents.get(parent)?.get(childId)
    if (!row || row.lane !== lane || !current(parent)) return
    row.mergeRequested = true
  }
  function settle(parent, id, status) {
    const row = parents.get(parent)?.get(id)
    if (row) row.status = status
  }
  const offResult = ctx.on('tools/result', (exec, result) => {
    if (exec?.name !== 'job_output' || result?.isError !== false) return
    const { job, text } = result.value ?? {}
    if (!job?.id || job.id !== exec.arguments?.job_id || job.status !== 'completed' || !text) return
    for (const row of parents.get(exec.agent)?.values() ?? []) {
      if (row.jobId === job.id && row.status === 'completed') row.pulled = true
    }
  })

  function matches(assignment, view, task) {
    if (!view?.epoch || view.epoch !== assignment.epoch || view.tree !== assignment.ref.tree) return false
    const leaf = view.task(task)
    return leaf?.identity && leaf.identity === assignment.leaves[assignment.ref.tasks.indexOf(task)]?.identity
  }
  // Physical Git checks are async. The driver only consumes their synchronous
  // conclusion for the exact same writer and ledger revision. Never spawn Git
  // in tasksFor (also used by status readers), or from a Session listener.
  async function verify(parent, signal) {
    const rows = parents.get(parent)
    if (!rows || signal?.aborted) return
    const scope = readExecution(execution, 'assignmentFor', parent)
    const lanes = ctx.get('weirWorktreeLanes')
    if (!scope?.tree || !lanes?.probeDelivery) return
    await Promise.all([...rows.values()].map(async row => {
      if (!row.lane || row.status !== 'completed' || !row.assignment.ref.tasks.some(id => matches(row.assignment, scope, id))) return
      const ticket = Symbol(), run = row.run
      row.probe = ticket
      row.verified = null
      try {
        const result = await lanes.probeDelivery(parent.session, row.lane, signal)
        if (result?.child === row.id && !signal?.aborted && row.probe === ticket && current(parent) &&
            rows.get(row.id) === row && row.run === run && row.status === 'completed') {
          const live = readExecution(execution, 'assignmentFor', parent)
          if (row.assignment.ref.tasks.some(id => matches(row.assignment, live, id))) row.verified = result
        }
      } catch { /* Unverified; no fallback to an earlier pass. */ }
    }))
  }
  const offCheck = ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'timeline_tasks') await verify(exec.agent, exec.signal)
    return next()
  })
  const offBoundary = ctx.on('agent/turn-stopping', ({ agent, signal }) => verify(agent, signal), { prepend: true })
  // One pass over published contributions. Acceptance and display cover all
  // matching assignments. Only the automatic intersection can unlock a wake.
  function snapshot(parent, view, scope, { updates, capture, display } = {}) {
    if (!current(parent) || !view?.tree || view.epoch == null) return unavailable()
    if (updates) {
      const live = readExecution(execution, 'assignmentFor', parent)
      if (live?.epoch !== view.epoch || live.tree !== view.tree) return unavailable()
      view = live
    }
    const waiting = new Set(), review = new Set(), evidence = new Set(), recheck = new Set()
    const contributions = new Map(), busy = new Set()
    const jobs = new Map(ctx.get('jobs').list(parent.id).filter(job => job.owner === parent.id).map(job => [job.id, job]))
    const lanes = ctx.get('weirWorktreeLanes')
    const revisions = new Map()
    const eligible = new Set(scope?.tree === view.tree && !scope.revoked ? [...scope.eligible, ...scope.done, ...scope.blocked] : [])
    let unresolved = false
    for (const row of parents.get(parent)?.values() ?? []) {
      const { assignment, id, jobId } = row
      if (assignment.epoch !== view.epoch || assignment.ref.tree !== view.tree) continue
      const tasks = assignment.ref.tasks.filter(task => matches(assignment, view, task))
      if (!tasks.length) continue
      const job = jobs.get(jobId)
      let lane
      if (row.lane && row.status !== 'running' && row.status !== 'blocked') {
        if (!revisions.has(row.lane)) revisions.set(row.lane, lanes?.deliveryFor?.(parent.session, row.lane))
        lane = revisions.get(row.lane)
        if (!lane) return unavailable()
        if (lane.child !== id) {
          // A published replacement supersedes a previous writer on this lane,
          // not unrelated members contributing to the same leaf.
          const replacement = parents.get(parent)?.get(lane.child)
          if (replacement?.lane === row.lane && tasks.every(task => matches(replacement.assignment, view, task))) continue
          lane = { state: 'superseded' }
        } else if (!capture && lanes.probeDelivery && ['landable', 'landed', 'kept', 'cleaned'].includes(lane.state) &&
            JSON.stringify(row.verified) !== JSON.stringify(lane)) {
          lane = { ...lane, state: row.verified?.state === 'stale' ? 'stale' : 'unconfirmed', verification: 'unknown' }
        }
      }
      const pending = ['working', 'checking', 'awaiting-approval'].includes(lane?.state) || row.status === 'running' || activeJob(job)
      const verified = !row.lane || (lane?.tree && ['disabled', 'passed'].includes(lane.verification) &&
        (lane.state === 'landable' || (['landed','kept','cleaned'].includes(lane.state) && lane.merge)))
      const ready = verified && row.status === 'completed' && (!jobId || (job?.status === 'completed' && row.pulled))
      const delivery = [id, row.run, jobId, row.status]
      const key = JSON.stringify([...delivery, row.lane, lane?.tree, lane?.merge, lane?.verification])
      for (const task of tasks) {
        const automatic = eligible.has(task)
        display?.push({ task, child: id, status: row.status, job: jobId, pull: jobId && !row.pulled,
          lane: row.lane, mergeRequested: row.mergeRequested, state: lane?.state, revision: lane?.tree, verification: lane?.verification, merge: lane?.merge })
        if (pending) {
          if (automatic) waiting.add(task)
          busy.add(row)
          unresolved = true
        } else if (automatic) {
          evidence.add(JSON.stringify(delivery))
          if (lane?.tree) evidence.add(JSON.stringify([row.lane, lane.tree, lane.merge]))
        }
        if (!contributions.has(task)) contributions.set(task, [])
        contributions.get(task).push({ row, pending, ready: ready && (!row.mergeRequested || lane?.merge), key })
      }
    }
    for (const [id, parts] of contributions) {
      if (parts.some(part => part.pending)) continue
      const complete = parts.every(part => part.ready)
      if (complete) {
        // Keep row identity as well as the immutable delivery key: replacing
        // a run or changing even one contributor invalidates this leaf's proof.
        capture?.set(id, new Map(parts.map(({ row, key }) => [row, key])))
        const before = updates?.get(id)
        if (before?.size === parts.length && parts.every(({ row, key }) => before.get(row) === key)) {
          for (const { row, key } of parts) row.accepted.set(id, key)
        }
      }
      if (!complete || parts.some(({ row, key }) => row.accepted.get(id) !== key)) {
        unresolved = true
        if (!eligible.has(id)) continue
        review.add(id)
        if (complete && scope.blocked.includes(id)) recheck.add(id)
      }
    }
    // Active/pending, lack of an owner and disjoint paths are NOT independence.
    const rows = parents.get(parent)
    const owned = id => rows?.get(id)?.assignment.epoch === view.epoch
    // A resident shell blocks new work, not an already accepted scope.
    const closing = scope?.done.length && !scope.eligible.length && !scope.blocked.length && !scope.paused.length && !review.size
    const unassigned = supervision?.statusFor({ agent: parent })?.children.some(member => member.status === 'running' && !owned(member.id)) ||
      ctx.get('agents').list().some(agent => agent.session.header?.parentSession === parent.id && agent.status === 'running' && !owned(agent.id)) ||
      [...jobs.values()].some(job => activeJob(job) && (!closing || !isShellJob(job)) && ![...(rows?.values() ?? [])].some(row => row.jobId === job.id && owned(row.id)))
    if (unassigned) for (const id of eligible) if (!scope.paused.includes(id)) waiting.add(id)
    // Only review an actual delivery beside still-busy, disjoint peers of
    // that same concurrent dispatch. No independence for a follow-up run,
    // unresolved verification, partial ownership or a different batch.
    const independent = []
    if (!unassigned && busy.size) for (const task of review) {
      const parts = contributions.get(task)
      const cohort = parts[0].row.assignment.cohort
      if (!cohort || waiting.has(task) || !parts.every(({ row, ready }) => ready &&
        row.assignment.cohort === cohort && row.assignment.ref.tasks.length === 1)) continue
      if ([...busy].every(peer => peer.assignment.cohort === cohort && !peer.assignment.ref.tasks.includes(task))) independent.push(task)
    }
    return { unknown: false, unresolved, busy: busy.size > 0, waiting: [...waiting], review: [...review], evidence: [...evidence], independent, recheck: [...recheck] }
  }
  function tasksFor(parent, scope, view) {
    try { return snapshot(parent, view, scope) } catch { return unavailable() }
  }
  function tasksUpdating(parent, view) {
    const capture = new Map()
    try {
      // The pre-execute probe may run after capture. Freeze logical readiness
      // from the ledger; only the post-write snapshot can accept verified keys.
      if (snapshot(parent, view, null, { capture }).unknown) return
    } catch { return }
    return (after, ids) => {
      if (after.epoch !== view.epoch || after.tree !== view.tree) return
      const updates = new Map()
      for (const id of ids) {
        if (capture.has(id) && after.task(id)?.identity === view.task(id)?.identity) updates.set(id, capture.get(id))
      }
      try {
        if (updates.size) snapshot(parent, after, null, { updates })
      } catch { /* Absent proof cannot accept a contribution. */ }
    }
  }
  // Bounded references only. Member reports and Job output stay on their
  // respective channels, even if multiple contributors share a leaf.
  const offContext = ctx.systemPrompt?.context?.({
    name: 'weir:timeline-delivery', order: 125, interpolate: false,
    text({ agent }) {
      if (!parents.has(agent)) return ''
      try {
        const scope = readExecution(execution, 'assignmentFor', agent)
        const rows = []
        const facts = snapshot(agent, scope, null, { display: rows })
        if (facts.unknown || !rows.length) return ''
        let text = 'Timeline deliveries (data only). Verify reports, pull job_output and check the current revision before acceptance. Landable is not merged.\n'
        for (const row of rows) {
          const line = JSON.stringify({ tree: scope.tree, ...row }).replace(/[<>&\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
            c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
          if (text.length + line.length > 1800) return text + 'Other references omitted.'
          text += line + '\n'
        }
        return text
      } catch { return '' }
    },
  })
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => { parents.delete(agent) })
  return { landRequested, track, protect, observe, authorizeReplay, restore, prepareResume, reason, publish, replace, settle, tasksFor, tasksUpdating,
    checkContact,
    dispose() { disposed = true; offCheck?.(); offBoundary?.(); offContext?.(); offTurn?.(); offGuard?.(); offStep?.(); offResult?.(); offDisposed?.(); parents.clear(); starting.clear() } }
}
