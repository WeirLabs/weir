// Live, exact-agent evidence. Receipts constrain replays; they never populate this
// index. A dispatch gets one contribution per item, not per label or group name.
import { userTextMessage } from '../shared/user-message.js'
import { assertCurrent, holdReason, readScope } from './timeline.js'

const activeJob = job => ['running', 'stopping'].includes(job?.status)
const unavailable = () => ({ unknown: true, waiting: [], review: [], evidence: [], independent: [], recheck: [] })

export function createTimelineEvidence(ctx, scopeFor, receiptFor) {
  const parents = new Map()
  let disposed = false
  const current = agent => !disposed && ctx.get('agents')?.get(agent.id) === agent
  function reason(parent, id) {
    const row = parents.get(parent)?.get(id)
    if (!row) return
    const { assignment } = row
    return assignment.held ??= holdReason(assignment, readScope(scopeFor, parent))
  }
  function observe(hold) {
    return ctx.inject?.(['weirTaskExecution'], scope => {
      function changed(parent, withdrawn = false) {
        const rows = parents.get(parent)
        if (!rows) return
        const live = withdrawn ? null : readScope(scopeFor, parent)
        for (const row of rows.values()) {
          const why = holdReason(row.assignment, live)
          if (!why) continue
          row.assignment.held = why
          if (row.channel === 'supervised') hold(parent, row.id, why)
        }
      }
      const off = scope.weirTaskExecution.onScopeChange(changed)
      return () => {
        off()
        for (const parent of parents.keys()) changed(parent, true)
      }
    })
  }
  function authorizeReplay(agent, receipt) {
    const parent = ctx.get('agents')?.get(receipt.parentId)
    const row = parents.get(parent)?.get(agent.id)
    if (!row || JSON.stringify(row.assignment.ref) !== JSON.stringify(receipt.timeline) ||
        row.channel === 'one-shot' || (row.channel === 'supervised' && row.status !== 'running')) {
      throw new Error('No live Timeline assignment; authorize the work and resume explicitly')
    }
    assertCurrent(row.assignment, { scopeFor }, parent)
  }
  function restore(parent, children) {
    for (const child of children) {
      let receipt
      try { receipt = receiptFor(parent, child.id) } catch { continue }
      if (!receipt?.timeline || receipt.lane !== 'supervised') continue
      if (child.status === 'running' && !ctx.get('agents')?.get(child.id)) {
        child.status = 'blocked'
        child.report = 'Timeline execution not restored; confirm scope before explicit resume.'
      }
    }
  }
  function prepareResume(parent, id) {
    const prior = parents.get(parent)?.get(id)
    const receipt = prior ? null : receiptFor(parent, id)
    const ref = prior?.assignment.ref ?? receipt?.timeline
    if (!ref) return
    const assignment = { ref, epoch: readScope(scopeFor, parent)?.epoch, path: 'resume_agent' }
    const check = () => assertCurrent(assignment, { scopeFor }, parent)
    check()
    const row = publish(parent, { assignment }, { id }, 'supervised')
    if (!row) throw new Error('Timeline parent unavailable')
    row.run = (prior?.run ?? 0) + 1
    row.lane = prior?.lane ?? (!receipt?.readOnly ? receipt?.worktree?.laneId : undefined)
    return { check, rollback() {
      const rows = parents.get(parent)
      if (rows?.get(id) !== row) return
      if (prior) rows.set(id, prior)
      else rows.delete(id)
    } }
  }
  function childOf(agent) {
    const parentId = agent?.session?.header?.parentSession
    if (!parentId) return
    const parent = ctx.get('agents')?.get(parentId)
    if (parents.get(parent)?.has(agent.id)) return parent
  }
  const offStep = ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const parent = childOf(agent)
    const why = parent && reason(parent, agent.id)
    if (!why) return decision
    const message = userTextMessage(`${why}. Stop work on this entire assignment now. Do not call tools. Report completed evidence and the blocker through your existing final report contract.`, 'weir-supervision')
    return { ...decision, messages: [...decision.messages, message] }
  })
  const offGuard = ctx.tools?.guard?.(exec => {
    const parent = childOf(exec.agent)
    const why = parent && reason(parent, exec.agent.id)
    if (why) return `${why}. Stop and report to the parent.`
  })
  function publish(parent, item, started, channel, binding, jobId) {
    if (!item.assignment || !current(parent)) return
    let rows = parents.get(parent)
    if (!rows) parents.set(parent, rows = new Map())
    const row = { assignment: item.assignment, id: started.id, channel, jobId,
      lane: binding && !binding.spec.readOnly ? binding.lane.id : undefined,
      status: 'running', accepted: new Map(), run: 0 }
    rows.set(row.id, row)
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

  function snapshot(parent, scope, updates) {
    if (!current(parent) || !scope?.tree || scope.revoked || scope.epoch == null) return unavailable()
    const live = readScope(scopeFor, parent)
    if (live?.epoch !== scope.epoch || live.tree !== scope.tree || live.revoked) return unavailable()
    const waiting = new Set(), review = new Set(), evidence = new Set(), recheck = new Set()
    const contributions = new Map()
    const jobs = new Map(ctx.get('jobs').list(parent.id).filter(job => job.owner === parent.id).map(job => [job.id, job]))
    const lanes = ctx.get('weirWorktreeLanes')
    const revisions = new Map()
    const eligible = new Set([...scope.eligible, ...scope.done, ...scope.blocked])
    for (const row of parents.get(parent)?.values() ?? []) {
      const { assignment, id, jobId } = row
      if (assignment.epoch !== scope.epoch || assignment.ref.tree !== scope.tree) continue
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
          if (replacement?.lane === row.lane && replacement.assignment.epoch === scope.epoch &&
              assignment.ref.tasks.every(task => replacement.assignment.ref.tasks.includes(task))) continue
          lane = { state: 'superseded' }
        }
      }
      const pending = ['working', 'checking', 'awaiting-approval'].includes(lane?.state) || row.status === 'running' || activeJob(job)
      const verified = !row.lane || (lane?.tree && ['disabled', 'passed'].includes(lane.verification) &&
        (lane.state === 'landable' || (['landed','kept','cleaned'].includes(lane.state) && lane.merge)))
      const ready = verified && row.status === 'completed' && (!jobId || (job?.status === 'completed' && row.pulled))
      const delivery = [id, row.run, jobId, row.status]
      const key = JSON.stringify([...delivery, row.lane, lane?.tree, lane?.merge, lane?.verification])
      for (const task of assignment.ref.tasks) {
        if (!eligible.has(task) || scope.paused.includes(task)) continue
        if (pending) waiting.add(task)
        else {
          evidence.add(JSON.stringify(delivery))
          if (lane?.tree) evidence.add(JSON.stringify([row.lane, lane.tree, lane.merge]))
        }
        if (!contributions.has(task)) contributions.set(task, [])
        const requiresMerge = row.lane && scope.requireMerge?.includes(task)
        contributions.get(task).push({ row, ready: ready && (!requiresMerge || lane?.merge), key })
      }
    }
    for (const [id, parts] of contributions) {
      if (waiting.has(id)) continue
      const complete = parts.every(part => part.ready)
      if (complete && updates?.includes(id)) for (const { row, key } of parts) row.accepted.set(id, key)
      if (!complete || parts.some(({ row, key }) => row.accepted.get(id) !== key)) {
        review.add(id)
        if (complete && scope.blocked.includes(id)) recheck.add(id)
      }
    }
    // Active/pending, lack of an owner and disjoint paths are NOT independence.
    const independent = (scope.independent ?? []).filter(id => scope.eligible.includes(id) && !waiting.has(id))
    return { unknown: false, waiting: [...waiting], review: [...review], evidence: [...evidence], independent, recheck: [...recheck] }
  }
  function tasksFor(parent, scope) {
    try { return snapshot(parent, scope) } catch { return unavailable() }
  }
  function tasksUpdated(parent, scope, ids) {
    try { snapshot(parent, scope, ids) } catch { /* Absent proof cannot accept a contribution. */ }
  }
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => { parents.delete(agent) })
  return { observe, authorizeReplay, restore, prepareResume, reason, publish, replace, settle, tasksFor, tasksUpdated,
    dispose() { disposed = true; offGuard?.(); offStep?.(); offResult?.(); offDisposed?.(); parents.clear() } }
}
