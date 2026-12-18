// Live, exact-agent evidence. Receipts constrain replays; they never populate this
// index. A dispatch gets one contribution per item, not per label or group name.
import { holdReason, readScope } from './timeline.js'

const activeJob = job => ['running', 'stopping'].includes(job?.status)
const unavailable = () => ({ unknown: true, waiting: [], review: [], evidence: [], independent: [], recheck: [] })

export function createTimelineEvidence(ctx, scopeFor) {
  const parents = new Map()
  const current = agent => ctx.get('agents')?.get(agent.id) === agent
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
    const eligible = new Set([...scope.eligible, ...scope.done, ...scope.blocked])
    for (const row of parents.get(parent)?.values() ?? []) {
      const { assignment, id, jobId } = row
      if (assignment.epoch !== scope.epoch || assignment.ref.tree !== scope.tree) continue
      const job = jobs.get(jobId)
      const pending = row.status === 'running' || activeJob(job)
      const ready = row.status === 'completed' && (!jobId || (job?.status === 'completed' && row.pulled))
      const key = JSON.stringify([id, row.run, jobId, row.status])
      for (const task of assignment.ref.tasks) {
        if (!eligible.has(task) || scope.paused.includes(task)) continue
        if (pending) waiting.add(task)
        else evidence.add(key)
        if (!contributions.has(task)) contributions.set(task, [])
        contributions.get(task).push({ row, ready, key })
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
  return { publish, replace, settle, tasksFor, tasksUpdated,
    dispose() { offResult?.(); offDisposed?.(); parents.clear() } }
}
