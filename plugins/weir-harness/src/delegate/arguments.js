import { argumentError, isBoolean, isRecord, nonBlank } from '../shared/tool-arguments.js'

export const BATCH_LIMIT = 16
export const MODES = Object.freeze(['one-shot', 'continuable'])
export const IMPLICIT_GROUP_PREFIX = 'lane:'

function invalid(issues) {
  return argumentError('DELEGATE_INVALID_ARGUMENTS', [...issues],
    'No child, job, supervised group or lane reservation was created.')
}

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
// Only these fields inherit. In particular, a blank override cannot unbind a lane.
function options(raw, path, issues) {
  const values = {}
  for (const key of ['category', 'agent', 'model', 'worktree', 'name', 'task_summary']) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'string') issues.add(`${path}${key}: supply a string or omit the field.`)
    else if (nonBlank(value)) values[key] = value
  }
  if (raw.mode !== undefined) {
    if (MODES.includes(raw.mode)) values.mode = raw.mode
    else issues.add(`${path}mode: unknown mode. Use 'one-shot' or 'continuable', or omit it.`)
  }
  if (raw.load_skills !== undefined) {
    if (!Array.isArray(raw.load_skills)) issues.add(`${path}load_skills: supply an array of skill names or omit it.`)
    else {
      values.load_skills = raw.load_skills
      for (const [index, skill] of raw.load_skills.entries()) {
        if (!nonBlank(skill)) issues.add(`${path}load_skills[${index}]: supply a non-blank skill name or remove this entry.`)
        if (issues.size > 4) break
      }
    }
  }
  if (raw.timeline !== undefined) {
    const defect = invalidReference(raw.timeline)
    if (defect !== null) issues.add(`${path}timeline${defect}: supply only tree and tasks (non-blank tree ID and a nonempty array of distinct non-blank leaf IDs).`)
    else values.timeline = Object.freeze({ tree: raw.timeline.tree, tasks: Object.freeze([...raw.timeline.tasks]) })
  }
  if (raw.run_in_background !== undefined && !isBoolean(raw.run_in_background)) {
    issues.add(`${path}run_in_background: use a JSON boolean (true or false) or omit it.`)
  }
  return values
}

/** Classify once, then validate effective options before any dispatch or reservation. */
export function delegatePlan(args) {
  if (!isRecord(args)) throw invalid(['Supply an arguments object with prompt or tasks.'])
  const issues = new Set()
  const { prompt, tasks, group, run_in_background: background = false } = args
  const batch = Array.isArray(tasks) && tasks.length > 0
  if (tasks !== undefined && !Array.isArray(tasks)) issues.add('tasks: supply an array or omit it for a single prompt.')
  if (prompt !== undefined && typeof prompt !== 'string') issues.add('prompt: supply a non-blank string or omit it for a batch.')
  if (!issues.size && nonBlank(prompt) === batch) {
    issues.add(`Provide either prompt (non-blank) or tasks (1-${BATCH_LIMIT} items). Omit the unused field entirely.`)
  }
  const oversized = batch && tasks.length > BATCH_LIMIT
  if (oversized) issues.add(`tasks is capped at ${BATCH_LIMIT} items. Split the batch.`)
  const canInspectItems = batch ? !oversized : !issues.size

  const defaults = options(args, '', issues)
  const groupName = nonBlank(group) ? group : undefined
  if (group !== undefined && typeof group !== 'string') issues.add('group: supply a string or omit it.')
  if (groupName?.startsWith(IMPLICIT_GROUP_PREFIX)) issues.add(`group: choose a name without the reserved "${IMPLICIT_GROUP_PREFIX}" prefix.`)
  if (groupName && background === true) issues.add('group and run_in_background cannot be combined. Omit group or set run_in_background to false.')
  if (groupName && defaults.mode) issues.add('mode and group cannot be combined. Omit mode for supervised groups.')
  if (!canInspectItems) throw invalid(issues)

  const items = []
  for (const [index, raw] of (batch ? tasks : [args]).entries()) {
    const path = batch ? `tasks[${index}].` : ''
    if (!isRecord(raw)) {
      issues.add(`tasks[${index}]: supply an object with a non-blank prompt.`)
      continue
    }
    const local = batch ? options(raw, path, issues) : {}
    const item = { ...defaults, ...local, prompt: raw.prompt }
    const source = key => batch && !local[key] && defaults[key] ? `top-level ${key}` : `${path}${key}`
    if (!nonBlank(item.prompt)) issues.add(`${path}prompt: provide a non-blank string.`)
    if (item.category && item.agent) {
      issues.add(`${source('category')} conflicts with ${source('agent')}. Keep exactly one target; omit the other entirely. To mix targets, remove the top-level default and set targets per item.`)
    } else if (!item.category && !item.agent && [args.category, args.agent, raw.category, raw.agent]
      .every(value => value === undefined || typeof value === 'string')) {
      issues.add(`${path}category or ${path}agent: provide exactly one non-blank target.`)
    }
    if (item.category && item.model) issues.add(`${source('model')} conflicts with ${source('category')}. Omit model or set it only on agent items.`)
    if (batch && raw.group !== undefined) issues.add(`${path}group: remove this field; set group only at the top level.`)
    if (batch && isBoolean(raw.run_in_background) && isBoolean(background) && raw.run_in_background !== background) {
      issues.add(`${path}run_in_background conflicts with the top-level setting (default false). Omit the item flag or split the calls.`)
    }
    if (groupName && local.mode) issues.add(`${path}mode and group cannot be combined. Omit mode for supervised groups.`)
    if (background === true && item.mode === 'continuable') {
      issues.add(`${source('mode')} "continuable" and run_in_background cannot be combined. Set run_in_background to false or use one-shot.`)
    }
    items.push(item)
  }
  if (issues.size) throw invalid(issues)
  return { batch, background, groupName, items }
}
