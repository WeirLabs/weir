// Task 12.4 of the session-capability-manager change: the model-facing
// removal notification (the D-E invariant). Net changes merge across queued
// applications; at the next safe request the merged notification rides WITH
// that request as a full UserMessage (shared helper shape) — it never
// creates a turn of its own, never runs inside a session/event listener as
// a synchronous followup, and the advisory text promises neither history
// erasure nor call retraction. A failed injection is audit/warn only and
// never affects the accepted commit.
//
// durable-pending-notice (D1/D2/D4/D5/D6): the queued obligation is a durable
// capability-store unit ({kind:'notice', sessionId} → sessions/<id>/notice.json),
// not process memory — an Apply that was accepted is owed a notice even if the
// host exits before the session's next request. The synchronous publication registers an ordered
// asynchronous write before invalidating the provider; the
// obligation is cleared only AFTER the text has actually been injected, by
// subtracting exactly the delivered names. Failing to read, write or clear
// never fabricates a notice, never deletes a damaged unit and never touches the
// accepted selection record — it is reported on the cold-safe audit channel
// (AUDIT_TYPES.capabilityNotice; counts, never names).
import { AUDIT_TYPES } from '../shared/audit.js'
import { userTextMessage } from '../shared/user-message.js'
import { NoticeStopped, noticeVersion, scheduleNotice } from './selection-notify-lifetime.js'

export const NOTIFY_SOURCE = 'weir-selection-notify'

/**
 * The accepted-set delta for the model-facing notice (apply-delta-durable-basis
 * D1): two `{ skills: identities[], mcpServers: string[] }` set objects in —
 * the durable pre-write accepted record and the just-committed payload — one
 * sorted `{ added, removed }` name delta out. Skill identities map to display
 * names (`identity?.name`), MCP server names pass through unchanged; nameless
 * entries never leak. Pure: the same inputs always yield the same delta, so
 * the committed branch and the recovery-'published' branch share it.
 * @param {{ skills?: unknown[], mcpServers?: string[] } | null | undefined} previousSets
 * @param {{ skills?: unknown[], mcpServers?: string[] } | null | undefined} acceptedSets
 * @returns {{ added: string[], removed: string[] }}
 */
export function selectionDelta(previousSets, acceptedSets) {
  const names = identities => new Set((Array.isArray(identities) ? identities : []).map(identity => String(identity?.name ?? '')).filter(Boolean))
  const servers = value => new Set(Array.isArray(value) ? value : [])
  const before = names(previousSets?.skills)
  const after = names(acceptedSets?.skills)
  const beforeMcp = servers(previousSets?.mcpServers)
  const afterMcp = servers(acceptedSets?.mcpServers)
  return {
    added: [...after].filter(name => !before.has(name)).concat([...afterMcp].filter(name => !beforeMcp.has(name))).sort(),
    removed: [...before].filter(name => !after.has(name)).concat([...beforeMcp].filter(name => !afterMcp.has(name))).sort(),
  }
}

/**
 * The merged net change set for one session (12.4): a name queued as added
 * then removed nets out of BOTH sets (and vice versa).
 * @param {{ added: string[], removed: string[] }} pending
 * @param {{ added?: string[], removed?: string[] }} delta
 */
export function mergeNetChanges(pending, delta) {
  const added = new Set(pending.added)
  const removed = new Set(pending.removed)
  for (const name of delta.added ?? []) {
    if (removed.has(name)) removed.delete(name)
    else added.add(name)
  }
  for (const name of delta.removed ?? []) {
    if (added.has(name)) added.delete(name)
    else removed.add(name)
  }
  return { added: [...added].sort(), removed: [...removed].sort() }
}

/**
 * The advisory text (English template, 12.4): states the merged change,
 * explicitly that this is an automated notice rather than a user message,
 * and the two boundaries — already handed-off calls may still complete, and
 * nothing in the history is retracted.
 * @param {{ added: string[], removed: string[] }} net
 */
export function notificationText(net) {
  const parts = []
  if (net.removed.length > 0) parts.push(`Removed: ${net.removed.join(', ')}.`)
  if (net.added.length > 0) parts.push(`Added: ${net.added.join(', ')}.`)
  if (parts.length === 0) return null
  return [
    '[Automated capability notice — not a user message]',
    `The capability selection for this session changed. ${parts.join(' ')}`,
    'Calls already handed off to a removed capability may still complete; no prior turn or call is retracted or erased from history.',
  ].join('\n')
}

/** The empty net: nothing is owed to the model. */
const NO_CHANGES = Object.freeze({ added: [], removed: [] })

/**
 * Normalize a stored notice payload into a net change set. Only non-empty
 * strings are names, both lists dedupe and sort, and a payload that is not an
 * object reads as an empty net: a damaged payload is NEVER turned into a
 * fabricated notice (the notice is advisory — nothing is owed when nothing
 * readable names a change).
 * @param {unknown} payload
 * @returns {{ added: string[], removed: string[] }}
 */
export function noticeNet(payload) {
  const value = /** @type {Record<string, unknown>} */ (payload !== null && typeof payload === 'object' ? payload : {})
  const names = list => Array.isArray(list)
    ? [...new Set(list.filter(name => typeof name === 'string' && name.length > 0))].sort()
    : []
  return { added: names(value.added), removed: names(value.removed) }
}

/** @param {{ added: string[], removed: string[] }} net */
const isEmptyNet = net => net.added.length === 0 && net.removed.length === 0

/** @param {{ added: string[], removed: string[] }} a @param {{ added: string[], removed: string[] }} b */
const sameNet = (a, b) => a.added.length === b.added.length && a.removed.length === b.removed.length
  && a.added.every((name, index) => name === b.added[index])
  && a.removed.every((name, index) => name === b.removed[index])

// Only names retained across a write need extra metadata. A name with no
// stamp (including a legacy record) dates from the record's own revision.
// Thus cancelling and later re-adding a name cannot revive its old stamp.
function since(payload, name, revision) {
  const value = payload?.since?.[name]
  return Number.isSafeInteger(value) && value > 0 && value <= revision ? value : revision
}

function noticePayload(payload, revision, net) {
  const previous = noticeNet(payload)
  const retained = []
  for (const side of ['added', 'removed']) {
    const names = new Set(previous[side])
    for (const name of net[side]) {
      if (names.has(name)) retained.push([name, since(payload, name, revision)])
    }
  }
  return retained.length ? { ...net, since: Object.fromEntries(retained) } : net
}

function subtractDelivered(payload, revision, delivered, observed) {
  const net = noticeNet(payload)
  for (const side of ['added', 'removed']) {
    const sent = new Set(delivered[side])
    net[side] = net[side].filter(name => !sent.has(name) || since(payload, name, revision) > observed)
  }
  return noticePayload(payload, revision, net)
}

/**
 * @typedef {{ added: string[], removed: string[] }} NetChange
 * @typedef {{ added: string[], removed: string[], revision: number }} PendingNotice
 * @typedef {{ support?: { root?: string }, read(unit: unknown): Promise<any>,
 *   commit(unit: unknown, expectedRevision: number, mutate: (payload: unknown, info: { revision: number }) => unknown, request: { check: () => void }): Promise<any> }} NoticeStore
 */

/**
 * Apply reserves its position before returning a Promise. The next request
 * waits for that write (including failure), without holding up other sessions.
 * @param {{ store?: NoticeStore, timeoutMs?: number, audit?: (session: { id?: string } | null, type: string, data?: unknown) => void }} [options]
 */
export function createSelectionNotifier({ store, timeoutMs = 5000, audit: emitAudit = () => {} } = {}) {
  /** @type {Map<string, { net: NetChange, revision: number, present: boolean, version: object }>} */
  const mirror = new Map()
  const mount = new AbortController()
  const coldReads = new Map()
  const target = id => JSON.stringify([store?.support?.root, id])
  // A push cannot be rolled back if persisting its clear subsequently fails.
  // Keep one acknowledgement until we reconcile with the durable revision.
  const acknowledgements = new Map()

  async function settleAcknowledgement(id, check) {
    const sent = acknowledgements.get(id)
    if (!sent) return true
    const result = await clearDelivered(id, check, sent)
    if (!['absent', 'empty', 'cleared'].includes(result.status)) return false
    acknowledgements.delete(id)
    return true
  }

  /** @param {string} sessionId */
  const unitOf = sessionId => ({ kind: 'notice', sessionId })

  /**
   * One audit record on the cold-safe channel (D7): counts, never names.
   * @param {string} sessionId @param {string} outcome @param {Record<string, unknown>} [data]
   */
  function note(sessionId, outcome, data = {}) {
    try { emitAudit({ id: sessionId }, AUDIT_TYPES.capabilityNotice, { outcome, ...data }) } catch { /* audit never breaks a turn */ }
  }

  /** @param {string} sessionId @param {{ net: NetChange, revision: number, present: boolean }} entry */
  function remember(sessionId, entry, version = noticeVersion(target(sessionId), true)) {
    mirror.delete(sessionId)
    if (mirror.size >= 64) mirror.delete(mirror.keys().next().value)
    mirror.set(sessionId, { ...entry, version })
  }
  function known(id) {
    const entry = mirror.get(id)
    return entry?.version === noticeVersion(target(id)) ? entry : undefined
  }

  /**
   * Queue a net delta for a session, merged with whatever is already durable.
   * Reject on failure so the engine can degrade the response.
   * @param {string} sessionId
   * @param {() => void} check
   * @param {{ added?: string[], removed?: string[] }} delta
   * @param {{ revision?: number }} [info] the accepted revision (diagnosis/audit)
   * @returns {Promise<NetChange>}
   */
  async function queue(sessionId, check, delta, info = {}) {
    const acceptedRevision = typeof info.revision === 'number' ? info.revision : undefined
    if (!store) {
      note(sessionId, 'queue-failed', { status: 'unavailable', revision: acceptedRevision })
      throw new Error('capability notice queue failed: unavailable')
    }
    if (!await settleAcknowledgement(sessionId, check)) {
      note(sessionId, 'queue-failed', { status: 'clear-failed', revision: acceptedRevision })
      throw new Error('capability notice queue failed: clear-failed')
    }
    // One retry on a lost CAS race (a foreign writer landed between read and
    // write); every other outcome fails loudly on the first attempt.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      check()
      let record
      try {
        record = await store.read(unitOf(sessionId))
      } catch {
        check()
        note(sessionId, 'queue-failed', { status: 'read-failed', revision: acceptedRevision })
        throw new Error('capability notice queue failed: read-failed')
      }
      check()
      if (record.kind !== 'ok' && record.kind !== 'absent') {
        // Never repaired by a rewrite: a damaged unit is reported and left alone.
        note(sessionId, 'queue-failed', { status: record.kind, revision: acceptedRevision })
        throw new Error(`capability notice queue failed: ${record.kind}`)
      }
      const previous = record.kind === 'ok' ? noticeNet(record.payload) : NO_CHANGES
      const merged = mergeNetChanges(previous, delta)
      if (sameNet(merged, previous)) {
        // Nothing changed (an absorbed re-queue): no write, no revision bump.
        remember(sessionId, { net: merged, revision: record.kind === 'ok' ? record.revision : 0, present: record.kind === 'ok' })
        note(sessionId, 'queued', { added: merged.added.length, removed: merged.removed.length, revision: acceptedRevision })
        return merged
      }
      check()
      const result = await store.commit(unitOf(sessionId), record.revision, (previous, { revision }) => noticePayload(previous, revision, merged), { check })
        .catch(() => ({ status: 'unknown' }))
      if (result.status === 'unknown') noticeVersion(target(sessionId), true)
      check()
      if (result.status === 'committed') {
        remember(sessionId, { net: merged, revision: result.revision, present: true })
        note(sessionId, 'queued', { added: merged.added.length, removed: merged.removed.length, revision: acceptedRevision })
        return merged
      }
      if (result.status === 'revision-conflict' && attempt === 0) continue
      note(sessionId, 'queue-failed', { added: merged.added.length, removed: merged.removed.length, status: result.status, revision: acceptedRevision })
      throw new Error(`capability notice queue failed: ${result.status}`)
    }
    /* c8 ignore next */
    throw new Error('capability notice queue failed: unsettled')
  }

  /**
   * Load what the durable unit says about this session, distinguishing the three
   * outcomes the boundary must not conflate (D5): nothing owed, an obligation,
   * or a unit that cannot be read. Concurrent readers of the same generation
   * share the I/O, never the subscriber's signal or delivery permission.
   * @param {string} sessionId
   * @param {() => void} check
   * @returns {Promise<{ kind: 'owed', net: NetChange, revision: number } | { kind: 'none' } | { kind: 'unreadable', status: string }>}
   */
  async function loadPending(sessionId, check) {
    check()
    const version = noticeVersion(target(sessionId))
    const cached = known(sessionId)
    if (cached) return cached.present && !isEmptyNet(cached.net)
      ? { kind: 'owed', net: cached.net, revision: cached.revision }
      : { kind: 'none' }
    if (!store) return { kind: 'none' }
    let record
    try {
      let read = coldReads.get(version)
      if (!read) {
        read = store.read(unitOf(sessionId)).finally(() => coldReads.delete(version))
        coldReads.set(version, read)
      }
      record = await read
    } catch {
      check()
      note(sessionId, 'unreadable', { status: 'read-failed' })
      return { kind: 'unreadable', status: 'read-failed' }
    }
    check()
    // The platform gate is not an error: no durable queue exists, and no
    // accepted selection can owe a notice here (the same store backs Apply).
    if (record.kind === 'unsupported') return { kind: 'none' }
    if (record.kind !== 'ok' && record.kind !== 'absent') {
      // Delivered nothing, deleted nothing: reported, never repaired.
      note(sessionId, 'unreadable', { status: record.kind })
      return { kind: 'unreadable', status: record.kind }
    }
    const present = record.kind === 'ok'
    const net = present ? noticeNet(record.payload) : NO_CHANGES
    // A diagnostic read can overlap a publication or clear. Never let it
    // regress the mirror or return an obligation that was already settled.
    const newer = known(sessionId)
    if (!newer && version !== noticeVersion(target(sessionId))) return { kind: 'unreadable', status: 'stale' }
    const current = newer ?? { net, revision: record.revision, present }
    remember(sessionId, current, newer?.version ?? version)
    return !isEmptyNet(current.net) ? { kind: 'owed', net: current.net, revision: current.revision } : { kind: 'none' }
  }

  /**
   * The obligation owed to this session right now, or null when nothing is owed
   * (absent unit, an empty unit, an unsupported store). A unit that cannot be
   * read rejects instead of being confused with an absent record.
   * @param {string} sessionId
   * @param {() => void} check
   * @returns {Promise<PendingNotice | null>}
   */
  async function pending(sessionId, check) {
    const state = await loadPending(sessionId, check)
    if (state.kind === 'unreadable') throw new Error('capability notice unreadable')
    return state.kind === 'owed' ? { ...structuredClone(state.net), revision: state.revision } : null
  }

  /**
   * Subtract exactly the delivered names (D4). A lost CAS race is retried once
   * against a fresh read — that retry is what preserves a concurrent Apply's
   * delta; a second conflict (or any other failure) leaves the pending intact,
   * which repeats a notice rather than losing one.
   * @param {string} sessionId
   * @param {() => void} check
   * @param {{ added?: string[], removed?: string[], revision?: number }} delivered
   * @param {{ revision?: number }} [info] the revision observed when delivering
   * @returns {Promise<{ status: string, revision?: number, kind?: string }>}
   */
  async function clearDelivered(sessionId, check, delivered, info = {}) {
    if (!store) return { status: 'unsupported' }
    const owed = noticeNet(delivered)
    const observed = info.revision ?? delivered.revision
    if (!isEmptyNet(owed) && (!Number.isSafeInteger(observed) || observed < 1)) return { status: 'missing-revision' }
    let expected = observed ?? null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      check()
      if (expected === null) {
        let record
        try {
          record = await store.read(unitOf(sessionId))
        } catch {
          check()
          note(sessionId, 'clear-failed', { status: 'read-failed' })
          return { status: 'read-failed' }
        }
        check()
        if (record.kind === 'unsupported') return { status: 'unsupported' }
        if (record.kind === 'absent') {
          remember(sessionId, { net: NO_CHANGES, revision: 0, present: false })
          return { status: 'absent' }
        }
        if (record.kind !== 'ok') {
          note(sessionId, 'clear-failed', { status: record.kind })
          return { status: 'unreadable', kind: record.kind }
        }
        // An empty obligation needs no write at all.
        if (isEmptyNet(noticeNet(record.payload))) {
          remember(sessionId, { net: NO_CHANGES, revision: record.revision, present: true })
          return { status: 'empty', revision: record.revision }
        }
        expected = record.revision
      }
      check()
      const result = await store.commit(unitOf(sessionId), expected, (payload, { revision }) =>
        subtractDelivered(payload, revision, owed, observed), { check }).catch(() => ({ status: 'unknown' }))
      if (result.status === 'unknown') noticeVersion(target(sessionId), true)
      check()
      if (result.status === 'committed') {
        remember(sessionId, { net: noticeNet(result.payload), revision: result.revision, present: true })
        note(sessionId, 'cleared', { added: owed.added.length, removed: owed.removed.length, revision: result.revision })
        return { status: 'cleared', revision: result.revision }
      }
      if (result.status === 'revision-conflict' && attempt === 0) {
        expected = null
        continue
      }
      note(sessionId, 'clear-failed', { added: owed.added.length, removed: owed.removed.length, status: result.status })
      return { status: result.status }
    }
    /* c8 ignore next */
    return { status: 'unsettled' }
  }

  /**
   * Deliver the pending notice into the session's next request boundary:
   * read → build → inject → clear (D4). The obligation is cleared only after the
   * message landed, so a failed injection leaves it for the next boundary — the
   * old consume-before-push lost it silently.
   * @param {string} sessionId @param {unknown[] | unknown} messages
   * @param {() => void} check
   * @returns {Promise<'cancelled'|'absent'|'delivered'|'injection-failed'|'clear-failed'|'unreadable'>}
   */
  async function deliver(sessionId, messages, check) {
    if (!await settleAcknowledgement(sessionId, check)) return 'clear-failed'
    if (!store) return 'absent'
    for (let attempt = 0; attempt < 2; attempt++) {
      const state = await loadPending(sessionId, check)
      if (state.kind === 'unreadable') return 'unreadable'
      if (state.kind !== 'owed') return 'absent'
      check()
      const counts = { added: state.net.added.length, removed: state.net.removed.length }
      // A second reader can have the same cached obligation. Only the winner
      // of the locked CAS may push; throwing from mutate aborts the clear.
      let injecting = false, injected = false
      let result
      try {
        result = await store.commit(unitOf(sessionId), state.revision, () => {
          if (acknowledgements.size >= 64) throw new NoticeStopped('busy')
          check()
          injecting = true
          if (!Array.isArray(messages)) throw new TypeError('messages is not an array')
          const message = userTextMessage(notificationText(state.net), NOTIFY_SOURCE)
          check()
          messages.push(message)
          injected = true
          // Injection is irrevocable even if the request aborts inside push.
          acknowledgements.set(sessionId, { ...state.net, revision: state.revision })
          note(sessionId, 'delivered', counts)
          return NO_CHANGES
        }, { check })
      } catch (error) {
        if (error instanceof NoticeStopped) throw error
        check()
        if (injecting && !injected) {
          note(sessionId, 'injection-failed', counts)
          return 'injection-failed'
        }
        result = { status: 'unknown' }
      }
      if (result.status === 'unknown') noticeVersion(target(sessionId), true)
      if (injected && result.status === 'committed') acknowledgements.delete(sessionId)
      check()
      if (result.status === 'committed') {
        remember(sessionId, { net: NO_CHANGES, revision: result.revision, present: true })
        note(sessionId, 'cleared', { ...counts, revision: result.revision })
        return 'delivered'
      }
      mirror.delete(sessionId)
      if (!injected && result.status === 'revision-conflict' && attempt === 0) continue
      note(sessionId, injected ? 'clear-failed' : 'unreadable', { ...counts, status: result.status })
      return injected ? 'clear-failed' : 'unreadable'
    }
    return 'unreadable'
  }

  // Diagnostic only: never synchronously read a cold session.
  const has = sessionId => !isEmptyNet(known(sessionId)?.net ?? NO_CHANGES)

  async function submit(id, outcome, work, { signal, diagnostic, current } = {}) {
    const active = signal ? AbortSignal.any([mount.signal, signal]) : mount.signal
    try { return await scheduleNotice(target(id), work, { timeoutMs, signal: active, diagnostic, current }) }
    catch (error) {
      if (error instanceof NoticeStopped) {
        if (error.message === 'unknown') noticeVersion(target(id), true)
        note(id, outcome, { status: error.message })
      }
      throw error
    }
  }

  return {
    queue: (id, delta, info) => submit(id, 'queue-failed', check => queue(id, check, delta, info)),
    async deliver(id, messages, signal, current = () => true) {
      try {
        return await submit(id, 'unreadable', check => deliver(id, messages, check), { signal, current })
      } catch (error) {
        return signal?.aborted || mount.signal.aborted || error instanceof NoticeStopped && error.message === 'cancelled' ? 'cancelled' : 'unreadable'
      }
    },
    clearDelivered: (id, delivered, info) => submit(id, 'clear-failed', check => clearDelivered(id, check, delivered, info))
      .catch(() => ({ status: 'unreadable' })),
    pending: (id, signal) => submit(id, 'unreadable', check => pending(id, check), { signal, diagnostic: true }),
    has,
    close() {
      mount.abort()
      mirror.clear()
      coldReads.clear()
      acknowledgements.clear()
    },
  }
}
