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

export function readScope(scopeFor, parent) {
  try { return scopeFor?.(parent) } catch { return undefined }
}

function ineligible(ref, scope) {
  if (scope?.epoch == null || scope.revoked !== false || scope.tree !== ref.tree ||
      !Array.isArray(scope.eligible) || !Array.isArray(scope.paused)) return '.tree'
  const i = ref.tasks.findIndex(id => !scope.eligible.includes(id) || scope.paused.includes(id))
  return i < 0 ? null : `.tasks[${i}]`
}

export function preflightTimeline(items, batch, deps, parent) {
  if (!items.some(item => item.timeline)) return
  const scope = readScope(deps.scopeFor, parent)
  for (const [index, item] of items.entries()) {
    if (!item.timeline) continue
    const defect = ineligible(item.timeline, scope)
    const path = `${batch ? `tasks[${index}].` : ''}timeline`
    if (defect !== null) throw argumentError('DELEGATE_INVALID_ARGUMENTS', [
      `${path}${defect}: unavailable; check the current execution scope and supply only eligible, unpaused leaves in that tree.`,
    ], 'No child, job, supervised group or lane reservation was created.')
    item.assignment = { ref: item.timeline, epoch: scope.epoch, path }
  }
}

export function holdReason(assignment, scope) {
  if (!assignment) return
  if (assignment.held) return assignment.held
  if (scope?.tree === assignment.ref.tree && assignment.ref.tasks.some(id => scope.paused?.includes(id))) return 'Timeline assignment paused'
  if (scope?.epoch !== assignment.epoch || ineligible(assignment.ref, scope) !== null) return 'Timeline execution scope revoked or superseded'
}

export function assertCurrent(assignment, deps, parent) {
  if (!assignment) return
  const reason = holdReason(assignment, readScope(deps.scopeFor, parent))
  if (reason) throw Object.assign(new Error(`${assignment.path}: ${reason}. Recheck the scope before dispatch.`), { code: 'TIMELINE_REVOKED' })
}
