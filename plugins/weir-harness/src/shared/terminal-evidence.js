// Terminal evidence — the single definition site for what proves a supervised
// child reached a terminal state: the STATUS/REPORT parser, the terminal-status
// predicate (its JSDoc carries the one blocked-vs-terminal rule every consumer
// refers to), and the two best-effort cold readers (the bounded audit-JSONL
// tail; a child log's final assistant text). Delegate supervision and worktree
// zombie-lane reconciliation both import from here, so neither subsystem
// reaches into the other for this concept.
//
// Load-bearing tolerance semantics (zombie-lane safety): readAuditTail's 256KB
// bounded window and error tolerance (missing/unreadable → no evidence, a partial first
// line dropped, malformed lines skipped) make an aged-out fact degrade to "no
// evidence", never to a wrong release. Keep them byte-exact.
//
// Ports & adapters: the readers take their services as parameters (never ctx).
// node: imports are the src/shared precedent (audit.js);
// the node:-free constraint guards the delegate composition root, not shared.
import { submitAudit } from '../background/audit-pool.js'
import { TAIL_BYTES } from '../background/audit-contract.js'
import { dirname, join } from 'node:path'
import { contentText } from './content-text.js'

/** Parse a child's final assistant text into a terminal status, or null. */
export function parseTerminalStatus(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const match = /^STATUS:[ \t]*(completed|blocked)[ \t]*$/m.exec(text)
  if (!match) return null
  const reportMatch = /^REPORT:[ \t]*([\s\S]*)$/m.exec(text.slice(match.index))
  return { status: match[1], report: (reportMatch?.[1] ?? '').trim() }
}

/**
 * Single exit for the terminal-status predicate: statuses that count toward
 * group completion (blocked waits for a resume, so it is NOT terminal here).
 */
export function isTerminalStatus(status) {
  return status === 'completed' || status === 'terminated'
}

/** Audit JSONL location for one session (cold-safe channel; may not exist). */
export function auditFilePathOf(session) {
  const cwd = session?.header?.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  return join(cwd, '.weir', 'audit.jsonl')
}

/** Only the fixed mirror is addressable. Failure is not a successful empty read. */
export async function readAuditTail(filePath, maxBytes = TAIL_BYTES, signal = undefined) {
  const root = typeof filePath === 'string' ? dirname(dirname(filePath)) : ''
  if (!root || filePath !== join(root, '.weir', 'audit.jsonl') || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    return { records: [], code: 'INVALID', partial: true }
  }
  const result = await submitAudit({ op: 'tail', root, maxBytes: Math.min(maxBytes, TAIL_BYTES) }, signal)
  return result.ok ? result.value : { records: [], code: result.code, partial: true }
}

// Read only the child's own latest matched turn. The installed host persists
// inbox inserts as splices; a later insert is not part of this terminal turn.
export function latestCommittedTurn(read, { includeUserInput = false } = {}) {
  const inherited = read?.inheritedEventCount
  if (!Array.isArray(read?.events) || !Number.isSafeInteger(inherited) || inherited < 0) return null
  const events = read.events.slice(inherited)
  const isBoundary = event => event?.type === 'turn/end' || event?.type === 'turn/start'
  const end = events.findLastIndex(isBoundary)
  if (end < 0 || events[end].type !== 'turn/end') return null
  const { turn, reason } = events[end].data ?? {}
  const start = events.slice(0, end).findLastIndex(isBoundary)
  if (start < 0 || events[start].type !== 'turn/start' || !Number.isSafeInteger(turn) || events[start].data?.turn !== turn) return null
  const laterInput = events.slice(end + 1).some(event => (includeUserInput && event?.type === 'user/message') ||
    event?.type === 'agent/inbox/inserted' ||
    (event?.type === 'agent/inbox/spliced' && event.data?.inserted?.length > 0))
  const final = events.slice(start + 1, end).findLast(event => event?.type === 'assistant/message')
  const text = final?.data?.turn === turn && !final.data.interrupted ? contentText(final.data.message?.content) : null
  return { reason, laterInput, terminal: parseTerminalStatus(text), text }
}

/**
 * L3 reader: last assistant text of a child session, or null when unreadable.
 * @param {object} sessionQuery - DSH sessionQuery service
 * @param {string} childId
 * @returns {Promise<string | null>}
 */
export async function readChildFinalText(sessionQuery, childId) {
  const read = await sessionQuery.readSession(childId)
  const events = read?.events ?? []
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type !== 'assistant/message') continue
    const content = event?.data?.message?.content
    if (!Array.isArray(content)) continue
    const text = contentText(content)
    if (text.length > 0) return text
    return null
  }
  return null
}
