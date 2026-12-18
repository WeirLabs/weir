import { argumentError } from '../shared/tool-arguments.js'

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
