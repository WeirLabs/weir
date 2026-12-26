// Minimal line-based unified diff: changed regions with context lines.
// No dependencies; deterministic; used for hash_edit result rendering.
import { formatAnchorWindow } from './anchors.js'
import { splitLogicalLines } from './line-endings.js'

/** @typedef {import('./anchors.js').LineRange} LineRange */
const CONTEXT_LINES = 3

export function checkBudget(ok) {
  if (!ok) throw new Error('diff budget exceeded; no files written')
}

// Charge before splitting, including for short lines and multi-byte text.
export function diffBudget() {
  return { bytes: 256 * 1024, lines: 20000, nodes: 16384, work: 262144 }
}

export function chargeText(budget, text) {
  checkBudget(text.length <= budget.bytes)
  budget.bytes -= Buffer.byteLength(text)
  checkBudget(budget.bytes >= 0)
  budget.lines--
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) budget.lines--
  }
  checkBudget(budget.lines >= 0)
}

/**
 * @param {string} path
 * @param {string} before
 * @param {string} after
 * @param {Array<{start:number, removed:number, added:number}>} [regions]
 * @returns {string} unified-ish diff text (empty string when identical)
 */
export function unifiedDiff(path, before, after, budget = diffBudget(), regions = undefined) {
  return renderUnified(path, hunksFor(before, after, budget, regions))
}

/**
 * Structured per-hunk fragments of the same comparison, for persisted
 * presentation metadata (`meta.diffs`). Each fragment carries the hunk's
 * removed/added lines plus context on BOTH sides; `oldText` is null only
 * when the hunk has no old-side lines at all (e.g. file creation).
 * @param {string} path
 * @param {string} before
 * @param {string} after
 * @returns {Array<{ path: string, oldText: string | null, newText: string }>} one fragment per hunk, in file order
 */
export function diffFragments(path, before, after) {
  return fragmentsFor(path, hunksFor(before, after))
}

/**
 * One-pass comparison feeding both the rendered text and the persisted
 * metadata, so the two channels can never disagree.
 * @param {string} path
 * @param {string} before
 * @param {string} after
 * @param {Array<{start:number, removed:number, added:number}>} [regions]
 * @returns {{ text: string, fragments: Array<{ path: string, oldText: string | null, newText: string }>, changedSpans: LineRange[] }}
 */
export function diffResult(path, before, after, regions) {
  const hunks = hunksFor(before, after, diffBudget(), regions)
  return { text: renderUnified(path, hunks), fragments: fragmentsFor(path, hunks), changedSpans: changedSpansFor(hunks, after) }
}

/** @param {string[]} afterLines @param {LineRange[]} changedSpans */
export function formatUpdatedAnchors(afterLines, changedSpans) {
  return formatAnchorWindow(afterLines, changedSpans.map(([from, to]) => [from - 2, to + 2]), {
    maxLines: 40,
    maxBytes: Infinity,
  })
}

/**
 * Walk each hunk's contiguous change runs on the new side. A deletion-only
 * run has no added lines; seed its context at the first survivor after the
 * deletion (or the last remaining line at EOF).
 * @param {ReturnType<typeof computeHunks>} hunks
 * @param {string} after
 * @returns {LineRange[]}
 */
function changedSpansFor(hunks, after) {
  if (!hunks.length) return []
  const lineCount = splitLogicalLines(after).lines.length
  if (lineCount === 0) return []
  /** @type {LineRange[]} */
  const spans = []
  for (const hunk of hunks) {
    let n = hunk.newStart
    let start = 0
    for (const row of hunk.lines) {
      if (row[0] === ' ') {
        if (start) addSpan(start, n - 1)
        start = 0
      } else if (!start) {
        start = n
      }
      if (row[0] !== '-') n++
    }
    if (start) addSpan(start, n - 1)
  }
  return spans

  // Diff hunks keep their legacy trailing sentinel for presentation. Clamp
  // every changed run to lines that can actually be anchored in the file.
  function addSpan(start, end) {
    spans.push([Math.min(start, lineCount), Math.min(Math.max(start, end), lineCount)])
  }
}

/** @param {Array<{start:number, removed:number, added:number}>} [regions] */
function hunksFor(before, after, budget = diffBudget(), regions = undefined) {
  chargeText(budget, before)
  chargeText(budget, after)
  return computeHunks(before.split('\n'), after.split('\n'), budget, regions)
}

/** @param {string} path @param {ReturnType<typeof computeHunks>} hunks */
function renderUnified(path, hunks) {
  if (hunks.length === 0) return ''

  const output = [`--- a/${path}`, `+++ b/${path}`]
  for (const hunk of hunks) {
    const oldCount = hunk.oldLines.length
    const newCount = hunk.newLines.length
    output.push(`@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@`)
    for (const line of hunk.lines) output.push(line)
  }
  return output.join('\n')
}

/** @param {string} path @param {ReturnType<typeof computeHunks>} hunks */
function fragmentsFor(path, hunks) {
  return hunks.map((hunk) => ({
    path,
    oldText: hunk.oldLines.length > 0 ? hunk.oldLines.map((op) => op.line).join('\n') : null,
    newText: hunk.newLines.map((op) => op.line).join('\n'),
  }))
}


// Known spans constrain matching: a deletion in repeated text cannot drift
// to the last identical line. Compare any trailing newline sentinel separately.
function computeHunks(beforeLines, afterLines, budget, regions) {
  const ops = []
  let old = 0
  let next = 0
  for (const { start, removed, added } of regions ?? []) {
    while (old < start) {
      checkBudget(beforeLines[old] === afterLines[next++])
      ops.push({ tag: ' ', line: beforeLines[old++] })
    }
    const changes = compareRegion(beforeLines.slice(old, old + removed), afterLines.slice(next, next + added), budget)
    for (const op of changes) ops.push(op)
    old += removed
    next += added
  }
  const tail = compareRegion(beforeLines.slice(old), afterLines.slice(next), budget)
  return groupHunks(ops.concat(tail), CONTEXT_LINES)
}

function compareRegion(beforeLines, afterLines, budget) {
  let left = 0
  let a = beforeLines.length
  let b = afterLines.length
  while (left < a && left < b && beforeLines[left] === afterLines[left]) left++
  while (a > left && b > left && beforeLines[a - 1] === afterLines[b - 1]) { a--; b-- }
  const old = beforeLines.slice(left, a)
  const next = afterLines.slice(left, b)
  const equal = line => ({ tag: ' ', line })
  return beforeLines.slice(0, left).map(equal)
    .concat(diffOps(old, next, budget), beforeLines.slice(a).map(equal))
}

// Myers frontier with linked edit steps only (no copied paths or saved rows).
// Cap the entire search, including reconstruction nodes, independently of D².
function diffOps(a, b, budget) {
  const ops = []
  if (!a.length || !b.length) {
    for (const line of a) ops.push({ tag: '-', line })
    for (const line of b) ops.push({ tag: '+', line })
    return ops
  }
  /** @typedef {{x:number, y:number, insert:boolean, prev:Step|null}} Step */
  /** @type {Map<number,{x:number, step:Step|null}>} */
  const frontier = new Map([[1, { x: 0, step: null }]])
  let nodes = 32 * (a.length + b.length)
  for (let d = 0; d <= a.length + b.length; d++) {
    for (let k = -d; k <= d; k += 2) {
      checkBudget(--nodes >= 0 && --budget.nodes >= 0)
      const remove = frontier.get(k - 1)
      const add = frontier.get(k + 1)
      const insert = k === -d || Boolean(k !== d && remove && add && remove.x < add.x)
      const prev = insert ? add : remove
      if (!prev) throw new Error('invalid diff frontier')
      let x = prev.x + (insert ? 0 : 1)
      let y = x - k
      const step = d ? { x, y, insert, prev: prev.step } : null
      while (x < a.length && y < b.length) {
        budget.work -= 1 + Math.min(a[x].length, b[y].length)
        checkBudget(budget.work >= 0)
        if (a[x] !== b[y]) break
        x++; y++
      }
      frontier.set(k, { x, step })
      if (x !== a.length || y !== b.length) continue
      for (let edit = step; edit; edit = edit.prev) {
        while (x > edit.x) ops.push({ tag: ' ', line: a[--x] })
        if (edit.insert) ops.push({ tag: '+', line: b[edit.y - 1] })
        else ops.push({ tag: '-', line: a[--x] })
      }
      while (x) ops.push({ tag: ' ', line: a[--x] })
      return ops.reverse()
    }
  }
  throw new Error('diff could not be prepared; no files written')
}

/** Group ops into hunks, merging change regions separated by <= 2*context equals. */
function groupHunks(ops, context) {
  const changed = ops.map((op, index) => ({ ...op, index })).filter((op) => op.tag !== ' ')
  if (changed.length === 0) return []

  const hunks = []
  let start = Math.max(0, changed[0].index - context)
  let end = Math.min(ops.length, changed[0].index + 1 + context)
  for (let k = 1; k < changed.length; k++) {
    const index = changed[k].index
    if (index - end <= context) {
      end = Math.min(ops.length, index + 1 + context)
    } else {
      hunks.push([start, end])
      start = Math.max(0, index - context)
      end = Math.min(ops.length, index + 1 + context)
    }
  }
  hunks.push([start, end])

  let oldLine = 1
  const oldStarts = []
  for (let index = 0; index < ops.length; index++) {
    oldStarts.push(oldLine)
    if (ops[index].tag !== '+') oldLine++
  }
  let newLine = 1
  const newStarts = []
  for (let index = 0; index < ops.length; index++) {
    newStarts.push(newLine)
    if (ops[index].tag !== '-') newLine++
  }

  return hunks.map(([from, to]) => {
    const slice = ops.slice(from, to)
    return {
      oldStart: oldStarts[from],
      newStart: newStarts[from],
      oldLines: slice.filter((op) => op.tag !== '+'),
      newLines: slice.filter((op) => op.tag !== '-'),
      lines: slice.map((op) => `${op.tag}${op.line}`),
    }
  })
}
