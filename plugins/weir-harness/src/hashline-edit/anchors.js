// Hashline anchor codec: `LINE#ID` anchors derived from xxHash32 of line
// content. Whitespace-only lines are seeded by line number so identical
// blank lines at different positions still anchor distinctly.
import { xxh32 } from './xxhash32.js'

export const ANCHOR_ALPHABET = 'ZPMQVRWSNKTXJBYH'
export const ANCHOR_PATTERN = /^([0-9]+)#([ZPMQVRWSNKTXJBYH]{2})$/
const ANCHOR_ECHO_PATTERN = /^\s*(\d+)#([ZPMQVRWSNKTXJBYH]{2})\|/
const encoder = new TextEncoder()

/**
 * @param {number} lineNumber - 1-based
 * @param {string} lineText
 * @returns {string} the anchor id (two alphabet characters)
 */
export function anchorIdFor(lineNumber, lineText) {
  const whitespaceOnly = lineText.trim().length === 0
  const hash = xxh32(whitespaceOnly ? String(lineNumber) : lineText, whitespaceOnly ? lineNumber : 0)
  return ANCHOR_ALPHABET[(hash >>> 28) & 0xf] + ANCHOR_ALPHABET[(hash >>> 24) & 0xf]
}

/**
 * @param {number} lineNumber - 1-based
 * @param {string} lineText
 * @returns {string} `N#XX`
 */
export function anchorFor(lineNumber, lineText) {
  return `${lineNumber}#${anchorIdFor(lineNumber, lineText)}`
}

/**
 * Parse an anchor string.
 * @param {string | undefined} anchor
 * @returns {{ line: number, id: string } | null}
 */
export function parseAnchor(anchor) {
  if (typeof anchor !== 'string') return null
  const match = ANCHOR_PATTERN.exec(anchor)
  if (!match) return null
  return { line: Number(match[1]), id: match[2] }
}

/**
 * Validate an anchor against current file lines.
 * @param {{ line: number, id: string }} anchor
 * @param {string[]} lines - current file lines (0-based array)
 * @returns {{ ok: true } | { ok: false, reason: string, found?: string }}
 */
export function validateAnchor(anchor, lines) {
  if (anchor.line < 1 || anchor.line > lines.length) {
    return { ok: false, reason: `line ${anchor.line} is out of range (file has ${lines.length} lines)` }
  }
  const actual = anchorFor(anchor.line, lines[anchor.line - 1])
  if (actual !== `${anchor.line}#${anchor.id}`) {
    return {
      ok: false,
      reason: `anchor ${anchor.line}#${anchor.id} is stale; current line ${anchor.line} anchors as ${actual}`,
      found: actual,
    }
  }
  return { ok: true }
}

/**
 * Find a copied anchor prefix or an adjacent, sequential run. A lone literal
 * prefix that does not match the target file is allowed.
 * @param {string[]} candidateLines
 * @param {string[] | null} [existingLines]
 * @returns {string | null}
 */
export function findAnchorEcho(candidateLines, existingLines) {
  let previous = NaN
  for (const candidate of candidateLines) {
    const match = ANCHOR_ECHO_PATTERN.exec(candidate)
    const n = match ? Number(match[1]) : NaN
    if (match && Number.isSafeInteger(n)) {
      const anchor = `${n}#${match[2]}`
      if (existingLines && n >= 1 && n <= existingLines.length && anchor === anchorFor(n, existingLines[n - 1])) return anchor
      if (n === previous + 1) return anchor
    }
    previous = Number.isSafeInteger(n) ? n : NaN
  }
  return null
}

/** @param {string} id @param {string[]} lines @param {number} excludeLine @param {number} [limit] */
export function findShiftCandidates(id, lines, excludeLine, limit = 5) {
  const candidates = []
  for (let n = 1; n <= lines.length && candidates.length < limit; n++) {
    if (n !== excludeLine && anchorIdFor(n, lines[n - 1]) === id) candidates.push(n)
  }
  return candidates
}

/** @typedef {[number, number]} LineRange 1-based inclusive */

/**
 * Render sorted, merged ranges without producing an anchor for a partial line.
 * An omission note shares the byte budget, but does not count as a file line.
 * @param {string[]} lines
 * @param {LineRange[]} ranges
 * @param {{ maxLines: number, maxBytes: number, maxLineLength?: number }} limits
 */
export function formatAnchorWindow(lines, ranges, { maxLines, maxBytes, maxLineLength = 2000 }) {
  /** @type {LineRange[]} */
  const clipped = ranges.map(([from, to]) => [Math.max(1, from), Math.min(lines.length, to)])
  /** @type {LineRange[]} */
  const merged = []
  for (const range of clipped.sort((a, b) => a[0] - b[0])) {
    const [from, to] = range
    if (from > to) continue
    const last = merged.at(-1)
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to)
    else merged.push(range)
  }

  const total = merged.reduce((count, [from, to]) => count + to - from + 1, 0)
  const rows = []
  const sizes = []
  let bytes = 0
  render: for (const [from, to] of merged) {
    for (let n = from; n <= to; n++) {
      if (rows.length >= maxLines) break render
      const line = lines[n - 1]
      const row = line.length > maxLineLength
        ? `${n}| ${line.slice(0, maxLineLength)}...`
        : `${anchorFor(n, line)}| ${line}`
      const size = encoder.encode(row).length + (rows.length > 0 ? 1 : 0)
      if (bytes + size > maxBytes) break render
      bytes += size
      sizes.push(size)
      rows.push(row)
    }
  }
  if (rows.length < total) {
    // Make room for the omission note without exceeding the byte cap.
    while (true) {
      const note = `... (${total - rows.length} more lines omitted)`
      if (bytes + note.length + (rows.length > 0 ? 1 : 0) <= maxBytes) {
        rows.push(note)
        break
      }
      if (rows.length === 0) {
        // Tiny caller-supplied caps may not fit a full note.
        if (maxBytes >= 3) rows.push('...')
        break
      }
      rows.pop()
      bytes -= sizes.pop() ?? 0
    }
  }
  return rows.join('\n')
}
