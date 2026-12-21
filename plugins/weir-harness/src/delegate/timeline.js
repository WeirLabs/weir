import { argumentError, isRecord, nonBlank } from '../shared/tool-arguments.js'

// Also used for cold receipts. Never normalize one ID to a different leaf.
export function invalidReference(ref) {
  if (!isRecord(ref) || Object.keys(ref).some(key => key !== 'tree' && key !== 'tasks')) return ''
  if (!nonBlank(ref.tree)) return '.tree'
  if (!Array.isArray(ref.tasks) || !ref.tasks.length) return '.tasks'
  const seen = new Set()
  for (const [i, id] of ref.tasks.entries()) {
    if (!nonBlank(id) || seen.has(id)) return `.tasks[${i}]`
    seen.add(id)
  }
  return null
}

const recovery = {
  SOURCE_UNAVAILABLE: 'Wait for a verifiable Timeline source.',
  PLAN_RESTRICTED: 'Complete native plan approval first.',
  STALE_REQUEST: 'Use only the latest admitted request.',
  NO_LIVE_GOAL: 'If execution is requested, start the requested work in timeline_tasks first.',
  TREE_MISMATCH: 'Check the selected goal and its actual tree ID.',
  TASK_UNKNOWN: 'Check the task ID in the selected tree.',
  NOT_LEAF: 'Use a requested leaf, not a group.',
  NOT_RUNNABLE: 'Resolve blockers first. Do not restart completed work.',
  PAUSED: 'Wait for confirmed user continuation. Independent work may proceed.',
  CONTROL_PENDING: 'Wait for user continuation to be confirmed and applied.',
  IDENTITY_CHANGED: 'Check the current task path and confirm the requested work.',
  OUT_OF_SCOPE: 'Check the user boundary. Register only requested work within it.',
}

export function readExecution(execution, purpose, parent, step = undefined) {
  try {
    const service = execution?.()
    if (purpose === 'dispatchFor' && typeof service?.assignmentFor !== 'function') return
    return service?.[purpose](parent, step)
  } catch { return undefined }
}

function issue(path, reason) {
  const key = Object.hasOwn(recovery, reason) ? reason : 'SOURCE_UNAVAILABLE'
  return `${path}: ${key}. ${recovery[key]}`
}

function admit(ref, path, view, issues) {
  if (!view?.epoch || !view.tree || typeof view.task !== 'function' || view.reason || view.tree !== ref.tree) {
    issues.push(issue(`${path}.tree`, view?.reason ?? (view?.epoch && view.tree !== ref.tree ? 'TREE_MISMATCH' : 'SOURCE_UNAVAILABLE')))
    return
  }
  const leaves = []
  for (const [i, id] of ref.tasks.entries()) {
    const leaf = view.task(id)
    if (!leaf?.permit || !leaf.identity || leaf.reason || !leaf.declared) {
      const reason = !leaf ? 'TASK_UNKNOWN' : leaf.reason ?? (leaf.declared === false ? 'OUT_OF_SCOPE' : 'SOURCE_UNAVAILABLE')
      issues.push(issue(`${path}.tasks[${i}]`, reason))
      if (issues.length > 4) break
    } else leaves.push(leaf)
  }
  return { ref, path, epoch: view.epoch, leaves }
}

export function preflightTimeline(items, batch, deps, exec) {
  if (!items.some(item => item.timeline)) return
  const view = readExecution(deps.execution, 'dispatchFor', exec.agent, exec.toolStep)
  const issues = []
  for (const [index, item] of items.entries()) {
    if (!item.timeline) continue
    const path = `${batch ? `tasks[${index}].` : ''}timeline`
    item.assignment = admit(item.timeline, path, view, issues)
    if (issues.length > 4) break
  }
  if (issues.length) throw argumentError('DELEGATE_INVALID_ARGUMENTS', issues,
    'No child, job, supervised group or lane reservation was created.')
}

export function resumeAssignment(prior, view) {
  const issues = []
  const assignment = admit(prior.ref, 'resume_agent', view, issues)
  if (issues.length || assignment.leaves.some((leaf, i) => leaf.identity !== prior.leaves[i].identity)) {
    throw new Error(`Timeline assignment paused or revoked. ${issues[0] ?? recovery.IDENTITY_CHANGED}`)
  }
  return assignment
}

export function holdReason(assignment, view) {
  if (assignment.held) return assignment.held
  if (view?.epoch === assignment.epoch && view.tree === assignment.ref.tree && !view.reason) {
    const leaves = assignment.ref.tasks.map(id => view.task(id))
    if (leaves.some(leaf => ['PAUSED', 'CONTROL_PENDING'].includes(leaf?.reason))) return 'Timeline assignment paused'
    if (leaves.every((leaf, i) => leaf?.permit && leaf.permit === assignment.leaves[i].permit &&
        leaf.identity === assignment.leaves[i].identity)) return
  }
  return 'Timeline assignment revoked or superseded'
}

export function assertCurrent(assignment, deps, parent) {
  if (!assignment) return
  const reason = assignment.held ??= holdReason(assignment, readExecution(deps.execution, 'assignmentFor', parent))
  if (reason) throw Object.assign(new Error(`${assignment.path}: ${reason}. Check current work and user controls.`), { code: 'TIMELINE_REVOKED' })
}
