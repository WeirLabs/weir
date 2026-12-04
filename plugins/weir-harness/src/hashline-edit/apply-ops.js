// hash_edit op validation and application — pure core, fail-closed.
// Ops reference the ORIGINAL file state through `LINE#ID` anchors; every
// anchor is validated against current content before anything is computed.
// Any mismatch rejects the whole call with a mismatch report and zero writes.
import { findAnchorEcho, findShiftCandidates, formatAnchorWindow, parseAnchor, validateAnchor } from './anchors.js'
import { normalizeToLF } from './line-endings.js'

/**
 * @typedef {object} HashEditOp
 * @property {'replace' | 'append' | 'prepend'} op
 * @property {string} [pos] - anchor `N#XX` (replace: first line; append: after; prepend: before)
 * @property {string} [end] - inclusive end anchor for replace ranges
 * @property {string} text - content as ONE string, lines joined by '\n'
 *    ('' = empty content: pure deletion for replace, no-op for append/prepend)
 */

/**
 * Split an edit's `text` into lines: split at '\n', drop at most one trailing
 * empty element, preserve interior empty lines. `''` yields `[]`, so a
 * split-join round-trip can never add or drop a blank line.
 * @param {string} text
 * @returns {string[]}
 */
export function splitText(text) {
  const parts = normalizeToLF(text).split('\n')
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
  return parts
}
/**
 * Validate shape and payloads first, then the anchors and operation footprint.
 * @param {HashEditOp[]} ops
 * @param {string[]} lines
 * @returns {{ ok: true } | { ok: false, mismatches: string[], context?: string }}
 */
export function validateOps(ops, lines) {
  const mismatches = []
  const where = (index) => `edit ${index + 1} (${ops[index]?.op})`
  for (const [index, op] of ops.entries()) {
    if (!op || !['replace', 'append', 'prepend'].includes(op.op)) {
      mismatches.push(`${where(index)}: unknown op ${JSON.stringify(op?.op)}`)
    } else if (typeof op.text !== 'string') {
      mismatches.push(`${where(index)}: text must be a string (one string, \\n between lines) — call again with the corrected shape`)
    } else if (op.op !== 'replace' && op.end !== undefined) {
      mismatches.push(`${where(index)}: end anchor is only valid for replace ops`)
    }
  }
  if (mismatches.length) return { ok: false, mismatches }

  for (const [index, op] of ops.entries()) {
    const echo = findAnchorEcho(splitText(op.text), lines)
    if (echo) mismatches.push(`${where(index)}: anchor echo (${echo}|) in text — supply bare file content without N#XX| prefixes`)
  }
  if (mismatches.length) return { ok: false, mismatches }

  /** @type {import('./anchors.js').LineRange[]} */
  const ranges = []
  /** @type {{ start: number, end: number, index: number }[]} */
  const footprints = []
  const check = (index, field, raw) => {
    const anchor = parseAnchor(raw)
    if (!anchor) {
      mismatches.push(`${where(index)}: ${field} anchor ${JSON.stringify(raw)} is malformed (expected N#XX)`)
      return null
    }
    const result = validateAnchor(anchor, lines)
    if (result.ok) return anchor.line
    const n = anchor.line
    const shifted = result.found ? findShiftCandidates(anchor.id, lines, n) : []
    const hint = shifted.length ? `; id ${anchor.id} currently appears at line(s) ${shifted.join(', ')}` : ''
    mismatches.push(`${where(index)}: ${result.reason}${hint}`)
    ranges.push(n > lines.length ? [Math.max(1, lines.length - 5), lines.length] : [n - 3, n + 3])
    return null
  }

  for (const [index, op] of ops.entries()) {
    const pos = check(index, 'pos', op.pos)
    const end = op.op === 'replace' && op.end !== undefined ? check(index, 'end', op.end) : pos
    if (pos === null || end === null) continue
    if (end < pos) {
      mismatches.push(`${where(index)}: end anchor ${op.end} precedes pos anchor ${op.pos}`)
      continue
    }
    // Inclusive integer ranges are replacements; half-integer points are
    // insertion slots. Intersection then captures exactly the three conflicts.
    const slot = pos + (op.op === 'append' ? 0.5 : -0.5)
    footprints.push(op.op === 'replace' ? { start: pos, end, index } : { start: slot, end: slot, index })
  }
  if (mismatches.length) {
    const context = formatAnchorWindow(lines, ranges, { maxLines: 30, maxBytes: 4096 })
    return context ? { ok: false, mismatches, context } : { ok: false, mismatches }
  }

  footprints.sort((a, b) => a.start - b.start)
  for (let i = 1; i < footprints.length; i++) {
    const left = footprints[i - 1]
    const right = footprints[i]
    if (right.start <= left.end) {
      return { ok: false, mismatches: [`${where(left.index)} conflicts with ${where(right.index)}: overlapping replacements or insertion slots`] }
    }
  }
  return { ok: true }
}

/**
 * Apply validated ops bottom-up against the original line array.
 * Positions always reference the original file, so ops never disturb each
 * other's coordinates.
 * @param {string[]} lines - original file lines
 * @param {HashEditOp[]} ops - already validated ops
 * @returns {string[]} the new file lines
 */
export function applyOps(lines, ops) {
  const result = [...lines]
  // Indexed positions computed against the ORIGINAL array, applied bottom-up.
  const planned = []
  for (const op of ops) {
    // validateOps has already run: anchors parse and are in range. The guard
    // below is unreachable in practice and keeps the fail-closed invariant.
    const pos = parseAnchor(op.pos)
    if (!pos) continue
    if (op.op === 'replace') {
      const endAnchor = op.end === undefined ? null : parseAnchor(op.end)
      const endLine = endAnchor === null ? pos.line : endAnchor.line
      planned.push({ at: pos.line, deleteCount: endLine - pos.line + 1, insert: splitText(op.text) })
    } else if (op.op === 'append') {
      planned.push({ at: pos.line + 1, deleteCount: 0, insert: splitText(op.text) })
    } else {
      // prepend
      planned.push({ at: pos.line, deleteCount: 0, insert: splitText(op.text) })
    }
  }
  // At the same original coordinate, replace first so prepend sits before it.
  planned.sort((a, b) => b.at - a.at || b.deleteCount - a.deleteCount)
  for (const plan of planned) {
    // `at` is a 1-based line coordinate of the original file; splice is 0-based.
    const index = plan.at - 1
    result.splice(Math.max(0, index), plan.deleteCount, ...plan.insert)
  }
  return result
}

/** Render the fail-closed mismatch report (English template). */
export function renderMismatch(mismatches, contextBlock = '') {
  return [
    '>>> mismatch — hash_edit refused the call; the file was NOT modified.',
    '',
    ...mismatches.map((mismatch) => `>>> ${mismatch}`),
    ...(contextBlock ? ['', 'Current anchors near mismatch:', contextBlock] : []),
    '',
    'Re-read the file and copy the current anchors verbatim before retrying.',
  ].join('\n')
}
