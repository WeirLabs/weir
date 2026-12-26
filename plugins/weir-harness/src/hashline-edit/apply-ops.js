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
 * Split normalized edit text, removing any residual line-final CR and at
 * most one trailing empty element. Preserve interior empty lines.
 * @param {string} text
 * @returns {string[]}
 */
export function splitText(text) {
  const parts = normalizeToLF(text).split('\n').map((line) => line.replace(/\r+$/, ''))
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
  return parts
}
/**
 * Validate shape and payloads first, then the anchors and operation footprint.
 * @param {HashEditOp[]} ops
 * @param {string[]} lines
 * @returns {{ ok: true } | { ok: false, category: 'shape' | 'anchor' | 'conflict', mismatches: string[], staleIndices?: Set<number>, context?: string }}
 */
export function validateOps(ops, lines) {
  const mismatches = []
  const where = (index, field = '') => `edits[${index}]${field} — edit ${index + 1} (${ops[index].op})`
  for (const [index, op] of ops.entries()) {
    if (mismatches.length > 4) break
    if (!op || typeof op !== 'object' || Array.isArray(op)) {
      mismatches.push(`edits[${index}]: supply an edit object with op, pos and text`)
      continue
    }
    if (!['replace', 'append', 'prepend'].includes(op.op)) {
      mismatches.push(`edits[${index}].op: unknown op; use replace, append or prepend`)
      continue
    }
    if (typeof op.text !== 'string') {
      mismatches.push(`${where(index, '.text')}: text must be a string (one string, \\n between lines) — call again with the corrected shape`)
    }
    if (op.end !== undefined && op.op !== 'replace') {
      mismatches.push(`${where(index, '.end')}: end anchor is only valid for replace ops; remove end`)
    } else if (op.end !== undefined && !parseAnchor(op.end)) {
      mismatches.push(`${where(index, '.end')}: malformed anchor; omit end for one line or supply an inclusive N#XX end for a range`)
    }
  }
  if (mismatches.length) return { ok: false, category: 'shape', mismatches }

  for (const [index, op] of ops.entries()) {
    const echo = findAnchorEcho(splitText(op.text), lines)
    if (echo) mismatches.push(`${where(index, '.text')}: anchor echo in text — supply bare file content without N#XX| prefixes`)
  }
  if (mismatches.length) return { ok: false, category: 'shape', mismatches }

  /** @type {import('./anchors.js').LineRange[]} */
  const ranges = []
  const staleIndices = new Set()
  /** @type {{ start: number, end: number, index: number }[]} */
  const footprints = []
  const check = (index, field, raw) => {
    const anchor = parseAnchor(raw)
    if (!anchor) {
      mismatches.push(`${where(index, `.${field}`)}: malformed anchor; supply N#XX`)
      return null
    }
    const result = validateAnchor(anchor, lines)
    if (result.ok) return anchor.line
    const n = anchor.line
    const shifted = result.found ? findShiftCandidates(anchor.id, lines, n) : []
    const hint = shifted.length ? `; id ${anchor.id} currently appears at line(s) ${shifted.join(', ')}` : ''
    if (result.found) staleIndices.add(mismatches.length)
    mismatches.push(`${where(index, `.${field}`)}: ${result.reason}${hint}`)
    ranges.push(n > lines.length ? [Math.max(1, lines.length - 5), lines.length] : [n - 3, n + 3])
    return null
  }

  for (const [index, op] of ops.entries()) {
    const pos = check(index, 'pos', op.pos)
    const end = op.op === 'replace' && op.end !== undefined ? check(index, 'end', op.end) : pos
    if (pos === null || end === null) continue
    if (end < pos) {
      mismatches.push(`${where(index, '.end')}: end precedes pos; supply an inclusive end at or after pos`)
      continue
    }
    // Inclusive integer ranges are replacements; half-integer points are
    // insertion slots. Intersection then captures exactly the three conflicts.
    const slot = pos + (op.op === 'append' ? 0.5 : -0.5)
    footprints.push(op.op === 'replace' ? { start: pos, end, index } : { start: slot, end: slot, index })
  }
  if (mismatches.length) {
    const context = formatAnchorWindow(lines, ranges, { maxLines: 30, maxBytes: 4096 })
    return { ok: false, category: ranges.length ? 'anchor' : 'shape', mismatches, staleIndices, context }
  }

  footprints.sort((a, b) => a.start - b.start)
  for (let i = 0; i < footprints.length && mismatches.length <= 4; i++) {
    const left = footprints[i]
    for (let j = i + 1; j < footprints.length && mismatches.length <= 4; j++) {
      const right = footprints[j]
      if (right.start > left.end) break
      mismatches.push(`${where(left.index)} conflicts with ${where(right.index)}: overlapping replacements or insertion slots`)
    }
  }
  if (mismatches.length) return { ok: false, category: 'conflict', mismatches }
  return { ok: true }
}

/**
 * Apply validated ops bottom-up against the original line array.
 * Positions always reference the original file, so ops never disturb each
 * other's coordinates.
 * @param {string[]} lines - original file lines
 * @param {HashEditOp[]} ops - already validated ops
 * @param {Array<{start:number, removed:number, added:number}>} [regions]
 * @returns {string[]} the new file lines
 */
export function applyOps(lines, ops, regions) {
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
      if (op.end !== undefined && !endAnchor) throw new Error('Invalid replace end anchor')
      const endLine = endAnchor?.line ?? pos.line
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
  // Forward order puts an insertion before a replacement at the same slot.
  if (regions) for (const plan of planned.reverse()) {
    regions.push({ start: plan.at - 1, removed: plan.deleteCount, added: plan.insert.length })
  }
  return result
}

/** Render the fail-closed mismatch report (English template). */
export function renderMismatch({ category, mismatches, staleIndices, context }) {
  const advice = {
    shape: 'Fix the indicated fields and call again with the corrected shape.',
    anchor: 'Re-read the file and copy the current anchors verbatim before retrying.',
    conflict: 'Merge overlapping edits or split them into calls using a consistent snapshot per call.',
  }
  const header = '>>> mismatch — hash_edit refused the call; the file was NOT modified.'
  let report = header
  // Stale anchors carry their own bounded relocation evidence, not shape errors.
  let remaining = 1024 - header.length - advice[category].length - 40
  let shown = 0
  let omitted = false
  for (const [index, mismatch] of mismatches.entries()) {
    const line = `\n>>> ${mismatch}`
    if (!staleIndices?.has(index)) {
      if (omitted || shown === 4 || line.length > remaining) {
        omitted = true
        continue
      }
      remaining -= line.length
      shown++
    }
    report += line
  }
  if (omitted) report += '\n>>> Additional issues omitted.'
  if (context) report += `\n\nCurrent anchors near mismatch:\n${context}`
  return `${report}\n\n${advice[category]}`
}
