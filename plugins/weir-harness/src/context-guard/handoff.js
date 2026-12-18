// Pure rendering of a single post-compaction snapshot; no service reads or delivery.
import { ENTRY_TYPES, validateKey } from '../blackboard/kernel.js'
import { FINISHED, LANDABLE_FROM, STATES } from '../worktree/state.js'
import { HANDOFF_CONTINUATION } from './pressure.js'

const CARD_LIMIT = 6000
const BUDGETS = { task: 850, modified: 500, read: 500, verification: 350, lanes: 350, children: 300, model: 1280 }
export const MODEL_HANDOFF_LIMITS = Object.freeze({ goal: 300, next_step: 300, decisions: 600 })
const INTRO = `Structured Handoff Card\n${HANDOFF_CONTINUATION}\n\nHost-collected state`
// Reserve two separator characters for each possible section, including the board.
const BOARD_BUDGET = CARD_LIMIT - INTRO.length - Object.values(BUDGETS).reduce((sum, value) => sum + value + 2, 2)
const BOARD_HEADING = 'Blackboard pointers (read on demand with blackboard_read):'

/** @param {unknown} value */
function oneLine(value) {
  return typeof value === 'string'
    ? value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim()
    : ''
}

/** @param {string} character */
function escapeCharacter(character) {
  if (/[<>&`\[\]{}*_~!\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(character)) {
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  }
  if (character === '"' || character === '\\') return `\\${character}`
  return /[\uD800-\uDFFF]/u.test(character) ? '\uFFFD' : character
}

/** Bound the encoded data in UTF-16 units, without splitting code points or escapes.
 * @param {string} value @param {number} limit
 */
function quote(value, limit) {
  let text = '', lastLength = 0
  for (const character of value) {
    const piece = escapeCharacter(character)
    if (text.length + piece.length > limit) {
      if (text.length === limit) text = text.slice(0, -lastLength)
      return `"${text}…"`
    }
    text += piece
    lastLength = piece.length
  }
  return `"${text}"`
}

/** Add whole rows only. The budget includes the heading and omission marker.
 * @param {string} heading @param {Iterable<string>} rows @param {number} budget
 */
function section(heading, rows, budget) {
  const start = `${heading}\n`
  const omitted = '\n- …'
  let text = start
  for (const row of rows) {
    const next = `${text === start ? '' : '\n'}- ${row}`
    if (text.length + next.length + omitted.length > budget) return text + (text === start ? '- …' : omitted)
    text += next
  }
  return text === start ? '' : text
}

/** @typedef {{ status: string, content: string }} Todo */

/** @param {readonly Todo[]} todos */
function* todoRows(todos) {
  for (const status of ['in_progress', 'pending']) {
    for (const todo of todos) {
      if (todo?.status !== status) continue
      const text = oneLine(todo.content)
      if (text) yield `${status}: ${quote(text, 300)}`
    }
  }
}

/** @typedef {{ source: 'timeline', tree: string, active: string[], pending: string[], blocked: string[], waiting: string[] }} Timeline */
/** @typedef {Timeline | { source: 'todo', todos: readonly Todo[] }} Task */

// Unlike prose, references cannot be shortened or whitespace-normalized.
function reference(id) {
  if (typeof id !== 'string' || id.length > BUDGETS.task || !id.trim() || !id.isWellFormed()) return null
  const encoded = Array.from(id, escapeCharacter).join('')
  return encoded.length <= BUDGETS.task ? `"${encoded}"` : null
}

/** @param {Timeline} task */
function* leafRows(task) {
  // A delegated leaf may still be active/pending on the official tree.
  const waiting = new Set(task.waiting)
  /** @type {[string, string[]][]} */
  const groups = [
    ['active', task.active.filter(id => !waiting.has(id))],
    ['waiting', task.waiting], ['blocked', task.blocked],
    ['pending', task.pending.filter(id => !waiting.has(id))],
  ]
  for (let i = 0; groups.some(([, ids]) => i < ids.length); i++) {
    for (const [status, ids] of groups) {
      const id = reference(ids[i])
      if (id) yield `${status}: ${id}`
    }
  }
}

/** @param {Task | null} task */
function taskSection(task) {
  if (task?.source === 'todo') return section('Todos:', todoRows(task.todos), BUDGETS.task)
  if (task?.source !== 'timeline') return ''
  const tree = reference(task.tree)
  if (!tree) return ''
  const heading = `Timeline (in-scope references only):\n- tree: ${tree}`
  if (heading.length + '\n- …'.length > BUDGETS.task) return ''
  return section(heading, leafRows(task), BUDGETS.task) || heading
}

/** @param {readonly string[]} paths */
function* pathRows(paths) {
  for (const path of paths) {
    if (typeof path === 'string' && path.length) yield quote(path, 350)
  }
}

/** @typedef {{
 *   id: string, ownerSession: string, state: string, scope: readonly string[],
 *   branch?: string, currentBranch?: string | null, currentTree?: string | null, dirty?: boolean,
 *   landableTree?: string | null, check?: { enabled: boolean, tree?: string, finishedAt?: number },
 * }} Lane */

/** @typedef {{ id: string, status: string, label?: string }} Child */

/** @param {readonly Lane[]} lanes */
function* verificationRows(lanes) {
  for (const lane of lanes) {
    const { branch, currentBranch, check, currentTree, landableTree, dirty, state } = lane
    if (check?.enabled !== true || !Number.isFinite(check.finishedAt) || typeof dirty !== 'boolean') continue
    if (typeof branch !== 'string' || !branch || branch !== currentBranch) continue
    if (typeof currentTree !== 'string' || !currentTree || currentTree !== check.tree) continue
    const outcome = state === 'check-failed' ? 'failed'
      : (LANDABLE_FROM.includes(state) || state === 'awaiting-approval') && landableTree === currentTree ? 'passed' : null
    if (!outcome) continue
    const dirt = dirty ? 'dirty (uncommitted changes not covered)' : 'clean'
    yield `${quote(lane.id, 100)}: recorded ${outcome} for tree ${quote(currentTree, 100)}; working tree ${dirt}`
  }
}

/** @param {readonly Lane[]} lanes */
function* laneRows(lanes) {
  for (const lane of lanes) {
    const scope = lane.scope?.length ? quote(lane.scope.join(', '), 145) : lane.scope ? '(unrestricted)' : ''
    yield `${quote(lane.id, 100)}: ${lane.state}${scope ? `; scope: ${scope}` : ''}`
  }
}

/** @param {readonly Child[]} children */
function* childRows(children) {
  for (const child of children) {
    if (typeof child?.id !== 'string' || !child.id || (child.status !== 'running' && child.status !== 'blocked')) continue
    const label = oneLine(child.label)
    yield `${quote(child.id, 100)}: ${child.status}${label ? `; label: ${quote(label, 145)}` : ''}`
  }
}

/** @typedef {{ key: string, entryType: string, summary: string, updatedAt: number, supersededBy?: readonly string[] }} BoardEntry */

/** @param {BoardEntry} entry */
function isBoardPointer(entry) {
  if (!entry || entry.supersededBy?.length || !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt < 0 || !ENTRY_TYPES.includes(entry.entryType)) return false
  // Use the kernel's key contract, but reject even trailing line breaks in a pointer.
  try { validateKey(entry.key) } catch { return false }
  return !/\s/u.test(entry.key) && Boolean(oneLine(entry.summary))
}

/** @param {readonly BoardEntry[]} entries */
function blackboardSection(entries) {
  const pointers = entries.filter(isBoardPointer)
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, 8)
  if (!pointers.length) return ''
  const prefixes = pointers.map(({ key, entryType }) => `\n- \`${key}\` (${entryType}): `)
  const reserved = prefixes.reduce((sum, prefix) => sum + prefix.length + 2, BOARD_HEADING.length)
  // Share the remaining space across summaries so even long keys stay exact and retrievable.
  const summaryLimit = Math.min(200, Math.floor((BOARD_BUDGET - reserved) / pointers.length))
  return BOARD_HEADING + pointers.map((entry, index) => prefixes[index] + quote(oneLine(entry.summary), summaryLimit)).join('')
}

/** @typedef {{ requestId: string, goal?: unknown, next_step?: unknown, decisions?: unknown }} ModelHandoff */

/** @param {ModelHandoff | undefined} handoff @param {string | undefined} settledRequestId */
function* modelRows(handoff, settledRequestId) {
  if (!settledRequestId || settledRequestId !== handoff?.requestId) return
  const labels = /** @type {const} */ ({ goal: 'Goal', next_step: 'Next step', decisions: 'Decisions' })
  for (const field of /** @type {const} */ (['goal', 'next_step', 'decisions'])) {
    const text = oneLine(handoff[field])
    if (text) yield `${labels[field]}: ${quote(text, MODEL_HANDOFF_LIMITS[field])}`
  }
}

/** @typedef {{
 *   sessionId: string,
 *   task?: Task | null, modifiedPaths?: readonly string[], readPaths?: readonly string[],
 *   lanes?: readonly Lane[], children?: readonly Child[], blackboardEntries?: readonly BoardEntry[],
 *   settledRequestId?: string, modelHandoff?: ModelHandoff,
 * }} HandoffSnapshot */

/**
 * Call only after a confirmed native compaction. Supply current session data:
 * children must be session-scoped and their running/blocked state host-attested;
 * blackboardEntries are aggregates with lineage from the session board. Lane
 * verification additionally requires a live branch, tree and dirty observation
 * of the same managed lane record. Pass settledRequestId only for the matching
 * applied request; discard unsuccessful requests at the delivery boundary.
 * @param {HandoffSnapshot} snapshot
 * @returns {string}
 */
export function renderHandoffCard({
  sessionId, task = null, modifiedPaths = [], readPaths = [], lanes = [], children = [], blackboardEntries = [],
  settledRequestId, modelHandoff,
}) {
  const activeLanes = sessionId ? lanes.filter(lane => typeof lane?.id === 'string' && lane.id && lane.ownerSession === sessionId
    && STATES.includes(lane.state) && !FINISHED.includes(lane.state)) : []
  return [
    INTRO,
    taskSection(task),
    section('Modified paths:', pathRows(modifiedPaths), BUDGETS.modified),
    section('Recently read paths:', pathRows(readPaths), BUDGETS.read),
    section('Verification:', verificationRows(activeLanes), BUDGETS.verification),
    section('Active lanes:', laneRows(activeLanes), BUDGETS.lanes),
    section('Active children:', childRows(children), BUDGETS.children),
    blackboardSection(blackboardEntries),
    section('Model handoff (model-supplied):', modelRows(modelHandoff, settledRequestId), BUDGETS.model),
  ].filter(Boolean).join('\n\n')
}
