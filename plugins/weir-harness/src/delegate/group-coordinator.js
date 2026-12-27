// Supervised group coordinator: registry state machine for grouped delegation.
// Pure logic (no DSH imports) — the mount layer (index.js/tool.js) feeds it
// session events and injects the effectors (sendMessage/interrupt/timers).
import { isTerminalStatus, parseTerminalStatus } from '../shared/terminal-evidence.js'
import { parseEscalation } from './escalate.js'
import { childResumeRefusal } from './child-composition.js'

export const SUPERVISION_CONTRACT = `

## Terminal status contract (supervised delegation)

You are a SUPERVISED child. You must end your work with exactly one status report:

STATUS: completed
REPORT: <what you delivered, with evidence>

or

STATUS: blocked
REPORT: <what blocks you, what you tried, what you need>

Rules:
- These are your ONLY verdicts. You may NOT declare the task unnecessary or abandon it — that judgment belongs to your parent.
- Use blocked only for genuine blockers you cannot clear yourself (missing access, failing provider, ambiguous requirements). Your parent can resume you with context, redirect the task with a fresh child, or terminate it.
- If you need escalation to another category (such as deep-plus), use STATUS: blocked with the recommended target and findings in REPORT:. Do not return a bare ESCALATE: line.
- Put STATUS on its own line, REPORT: on the next line. Nothing after the report matters.`

export const DEFAULT_SUPERVISION = {
  maxRetries: 5,
  initialBackoffMs: 30_000,
  maxBackoffMs: 300_000,
}

/** Bounded wait for the last settlement notice before the fallback delivery. */
export const SIGNAL_FALLBACK_MS = 1000

/**
 * Canonical member record shape: eight fields, fixed order. The single source
 * every construction site converges on (registerMember, hydrate, rehydrate).
 * Status/report defaults express a fresh spawn; rebuild callers pass their own
 * (e.g. hydrate's `status ?? 'unknown'`) explicitly at the call site.
 */
export function createMemberRecord({ id, name = id, group = 'unknown', status = 'running', report = '' }) {
  return { id, name, group, status, report, retries: 0, lastText: '' }
}

/** Canonical group record shape. memberIds is copied into the record. */
export function createGroupRecord(name, { sealed = false, settled = false, memberIds = [] } = {}) {
  return { name, memberIds: [...memberIds], sealed, settled }
}

/**
 * Single exit for the untracked-catalog predicate: catalog children the
 * supervision registry does not track AND no one-shot/continuable spawn fact
 * claims. The row shape is { id, label, mode } (mode is passed through
 * verbatim: DSH 0.2.1 reports every local child as 'continuable' and may also
 * report 'external', so the catalog mode no longer discriminates lanes — the
 * durable spawn facts do).
 * `isTracked(id)` is the caller's registry lookup. `spawnFactOf(id)` returns
 * the durable delegate/spawn fact for a weir-spawned child (lane included):
 * one-shot and plain-continuable children must never be resurrected as
 * supervision orphans, while a supervised child normally IS tracked and a
 * supervised child missing from the fact chain stays visible as an orphan
 * (never hidden). Only a fact-less orphan (not spawned by this weir build)
 * keeps the promoted/recovered semantics.
 * @param {object[]} entries - DSH catalog children
 * @param {(id: string) => boolean} isTracked
 * @param {(id: string) => { lane?: string } | undefined} [spawnFactOf]
 */
export function untrackedCatalogEntries(entries, isTracked, spawnFactOf) {
  const untracked = []
  for (const entry of entries ?? []) {
    if (!entry || typeof entry !== 'object') continue
    if (isTracked(entry.id)) continue
    const lane = spawnFactOf?.(entry.id)?.lane
    if (lane === 'one-shot' || lane === 'continuable') continue
    untracked.push({ id: entry.id, label: entry.label ?? '', mode: entry.mode,
      ...(['running', 'inactive'].includes(entry.activity) ? { activity: entry.activity } : {}) })
  }
  return untracked
}

/**
 * Create the coordinator for one parent agent's supervised delegations.
 * Effectors are injected so the state machine stays testable:
 * @param {object} deps
 * @param {(childId: string, text: string) => Promise<void>} deps.sendTo - deliver a user message to a child (sendMessage)
 * @param {(childId: string, text: string) => Promise<void>} [deps.resumeTo] - explicit supervised resume; never used by automatic retries
 * @param {(childId: string) => void} deps.interruptChild - interrupt a running child
 * @param {(delayMs: number, fn: () => void) => void} deps.schedule - delayed retry scheduler
 * @param {(reason: string) => void} [deps.onAudit]
  * @param {(fact: object) => void} [deps.onFact] - structured supervision facts (durability)
 * @param {(text: string, group: string) => void} [deps.notifyParent] - deliver a parent-facing signal (timer-deferred followup)
 * @param {(childId: string) => { lane?: string } | undefined} [deps.spawnFactOf] - durable delegate/spawn fact for one child id (lane decides orphan resurrection; see untrackedCatalogEntries)
  */
export function createGroupCoordinator(deps, config = {}) {
  const cfg = { ...DEFAULT_SUPERVISION, ...config }
  /** @type {Map<string, { id: string, name: string, group: string, status: string, report: string, retries: number, lastText: string }>} */
  const children = new Map()
  // A retry belongs to one admission, not to the durable child ID. A staged
  // message can still be cancelled by the host until inbox acceptance.
  const pending = new Map()
  function cancel(child) {
    const ticket = pending.get(child)
    if (!ticket) return
    pending.delete(child)
    ticket.cancel?.()
    ticket.abort.abort()
  }
  function hold(childId, reason) {
    const child = children.get(childId)
    if (!child || child.status !== 'running' || !pending.has(child)) return
    if (pending.get(child).counted) child.retries--
    settle(child, 'blocked', reason)
  }
  function beginTurn(childId) {
    const child = children.get(childId)
    if (child) { cancel(child); child.lastText = '' }
  }
  /** @type {Map<string, ReturnType<typeof createGroupRecord>>} */
  const groups = new Map()
  // Attach the suppression to this batch, never to a reusable group name.
  const suppressSignal = new WeakSet()
  /** Settlement notices observed in the parent log, per member id (ordering gate). */
  const noticesSeen = new Set()
  const pendingSignals = new Map()
  const pendingByMember = new Map()
  /** Coordination state (no outbox — parent signals go through deps.notifyParent). */
  let meta

  function groupLive(name) {
    const group = groups.get(name)
    return group !== undefined && !group.settled
  }

  /**
   * Call-level gate: a group name must be free before its batch is assigned.
   * A settled group's name is reusable (a new group, not an insertion).
   */
  function assertGroupAvailable(name) {
    if (meta?.unavailable) throw new Error('Supervision recovery unavailable; retry later.')
    if (groupLive(name)) {
      throw new Error(`delegate: group "${name}" is already live and does not accept insertion`)
    }
  }

  /** Register one freshly spawned supervised member (call-level gate did the check). */
  function registerMember({ id, name, group }) {
    children.set(id, createMemberRecord({ id, name, group }))
    let entry = groups.get(group)
    if (!entry || entry.settled) {
      entry = createGroupRecord(group)
      entry.admitted = Promise.withResolvers()
      groups.set(group, entry)
    }
    entry.memberIds.push(id)
    deps.onFact?.({ kind: 'spawn', childId: id, name, group })
    return entry
  }

  /** Seal a group after its batch is fully registered. */
  function sealGroup(name, memberIds) {
    const entry = groups.get(name)
    if (entry) {
      if (memberIds) entry.memberIds = [...memberIds]
      entry.sealed = true
      entry.admitted?.resolve()
      deps.onFact?.({ kind: 'seal', group: name, memberIds: [...entry.memberIds] })
      settleGroup(entry)
    }
  }

  function memberByRef(ref) {
    if (children.has(ref)) return children.get(ref)
    const matches = [...children.values()].filter((child) => child.name === ref)
    if (matches.length > 1) {
      throw new Error(`ambiguous supervised child name "${ref}" matches ${matches.length} children (${matches.map((child) => child.id).join(', ')}) — address the child by its id`)
    }
    return matches[0]
  }

  /** Ownership query: is this child session supervised by this coordinator? */
  function ownsChild(id) {
    return children.has(id)
  }

  /**
   * Look up one member by id or name. Returns a shallow COPY without
   * `lastText` (internal nudge input) — holders cannot mutate the registry.
   */
  function memberOf(ref) {
    const child = memberByRef(ref)
    if (!child) return undefined
    const { lastText: _dropped, ...row } = child
    return row
  }

  /**
   * Whole-registry snapshot for rendering: every value is a copy (member
   * records minus lastText, group rows with a copied memberIds array, meta as
   * a per-key copy of the hydrate-written shape — null before any hydrate).
   */
  function snapshot() {
    return {
      children: [...children.values()].map((child) => {
        const { lastText: _dropped, ...row } = child
        return row
      }),
      groups: [...groups.values()].map((group) => ({
        name: group.name,
        memberIds: [...group.memberIds],
        sealed: group.sealed,
        settled: group.settled,
      })),
      meta: meta == null
        ? null
        : {
            confidence: meta.confidence,
            ...(meta.unavailable ? { unavailable: true } : {}),
            ...(meta.incompleteTail ? { incompleteTail: true } : {}),
            ...(deps.persistenceUncertain?.() ? { persistenceUncertain: true } : {}),
            ...(deps.persistencePending?.() ? { persistencePending: true } : {}),
            untracked: [...(meta.untracked ?? [])],
            hydrated: meta.hydrated,
          },
    }
  }

  /** Catalog cross-check: catalog children this registry does not track (spawn-fact aware). */
  function untrackedAgainstCatalog(entries) {
    return untrackedCatalogEntries(entries, (id) => children.has(id), deps.spawnFactOf)
  }

  function noteAssistantText(childId, text) {
    const child = children.get(childId)
    if (child && typeof text === 'string' && text.length > 0) child.lastText = text
  }

  function settle(child, status, report) {
    cancel(child)
    child.status = status
    child.report = report
    deps.onFact?.({ kind: 'settle', childId: child.id, status, report: report ?? '' })
    settleGroup(groups.get(child.group))
  }

  /**
   * Decide once per sealed batch. A replayed group fact suppresses signaling,
   * not settlement: the fact is written before any delivery, not as a receipt.
   * @param {ReturnType<typeof createGroupRecord> | undefined} entry
   * @param {boolean} [replay] - omit for live settlement
   */
  function settleGroup(entry, replay) {
    if (!entry?.sealed || entry.settled || entry.memberIds.length === 0) return
    if (!entry.memberIds.every((id) => isTerminalStatus(children.get(id)?.status))) return
    entry.settled = true
    if (suppressSignal.has(entry)) return
    const confirmation = deps.onFact?.({ kind: 'group-settled', group: entry.name })

    // Only live batches wait for actual terminal notices. A cold batch enters
    // the same queue ready, without consuming (or pretending to have seen) any.
    const missing = new Set(replay ? [] : entry.memberIds.filter(id => !noticesSeen.delete(id)))
    queueSignal(entry.name, renderGroupSettled(entry.name, entry.memberIds.length), missing, confirmation)
  }

  /** Preserve same-name order even when an earlier batch needs the fallback. */
  function queueSignal(name, text, missing, confirmation) {
    const queue = pendingSignals.get(name) ?? []
    pendingSignals.set(name, queue)
    const delivery = { name, text, missing, confirmation, ready: missing.size === 0 }
    queue.push(delivery)
    for (const id of missing) pendingByMember.set(id, delivery)
    if (!delivery.ready) deps.schedule(SIGNAL_FALLBACK_MS, () => readySignal(delivery))
    flushSignals(name)
  }

  function readySignal(delivery) {
    if (delivery.ready) return
    delivery.ready = true
    for (const id of delivery.missing) pendingByMember.delete(id)
    delivery.missing.clear()
    flushSignals(delivery.name)
  }

  function flushSignals(name) {
    const queue = pendingSignals.get(name)
    while (queue?.[0]?.ready) {
      const { text, confirmation } = queue.shift()
      deps.notifyParent?.(text, name, confirmation)
    }
    if (queue?.length === 0) pendingSignals.delete(name)
  }

  /** Only log notices observed after the member's terminal status count. */
  function noteSettlementNotice(childId) {
    const child = children.get(childId)
    if (!isTerminalStatus(child?.status)) return
    const delivery = pendingByMember.get(childId)
    if (delivery) {
      pendingByMember.delete(childId)
      delivery.missing.delete(childId)
      if (delivery.missing.size === 0) readySignal(delivery)
      return
    }
    const entry = groups.get(child.group)
    if (entry && !entry.settled && entry.memberIds.includes(childId)) noticesSeen.add(childId)
  }

  /**
   * Classify a supervised child's turn end and act (nudge / backoff / settle).
   * @returns {Promise<'settled' | 'nudged' | 'retry-scheduled' | 'ignored'>}
   */
  async function onTurnEnd(childId, reason) {
    const child = children.get(childId)
    if (!child || child.status === 'completed' || child.status === 'terminated') return 'ignored'

    if (child.status === 'blocked' && deps.holdReason?.(childId)) return 'ignored'
    cancel(child)
    const kind = reason?.kind
    if (kind === 'completed') {
      const terminal = parseTerminalStatus(child.lastText)
      if (terminal) {
        settle(child, terminal.status, terminal.report)
        return 'settled'
      }
      const escalation = parseEscalation(child.lastText)
      if (escalation) {
        settle(child, 'blocked', `Escalation requested (${escalation.target}): ${escalation.findings}`.trimEnd())
        return 'settled'
      }
    }

    if (kind === 'aborted') {
      const cause = reason?.reason?.kind
      if (cause === 'user') {
        // A user interruption is intentional: never auto-continue.
        settle(child, 'blocked', 'Interrupted by the user before a terminal status was reported.')
        return 'settled'
      }
      settle(child, 'terminated', `Aborted (${cause ?? 'unknown cause'}) before a terminal status was reported.`)
      return 'settled'
    }

    const held = deps.holdReason?.(childId)
    if (held) {
      settle(child, 'blocked', held)
      return 'settled'
    }
    if (child.retries >= cfg.maxRetries) {
      const report = kind === 'error'
        ? `Supervised continuation exhausted: ${cfg.maxRetries} consecutive provider-error retries failed (${reason?.error?.message ?? 'unknown error'}).`
        : kind === 'completed'
          ? `Supervised continuation exhausted: the child ended ${cfg.maxRetries} time(s) without a STATUS report.`
          : `Supervised continuation exhausted after turn end '${kind}'.`
      settle(child, 'blocked', report)
      deps.onAudit?.(`child ${child.name}: continuation exhausted (${kind === 'error' ? 'provider errors' : 'no status'})`)
      return 'settled'
    }
    const ticket = { abort: new AbortController(), counted: true }
    pending.set(child, ticket)
    child.retries++
    if (kind !== 'error') return deliver(child, ticket, false)
    const delay = Math.min(cfg.initialBackoffMs * 2 ** (child.retries - 1), cfg.maxBackoffMs)
    deps.onAudit?.(`child ${child.name}: retry in ${delay}ms`)
    const dispose = deps.schedule(delay, () => deliver(child, ticket, true))
    if (typeof dispose === 'function') ticket.cancel = dispose
    return 'retry-scheduled'
  }

  async function deliver(child, ticket, retry) {
    if (ticket.fired || pending.get(child) !== ticket) return 'ignored'
    ticket.fired = true
    const held = deps.holdReason?.(child.id)
    if (held) hold(child.id, held)
    if (pending.get(child) !== ticket || child.status !== 'running') return 'settled'
    try {
      await deps.sendTo(child.id, retry ? RETRY_MESSAGE : NUDGE_MESSAGE, ticket.abort.signal, groups.get(child.group)?.admitted?.promise)
      return 'nudged'
    } catch (error) {
      if (pending.get(child) === ticket) {
        const label = retry ? 'Retry' : 'Nudge'
        deps.onAudit?.(`child ${child.name}: ${label.toLowerCase()} delivery failed`)
        settle(child, 'blocked', `${label} delivery failed: ${String(error?.message ?? error)}`)
      }
      return 'settled'
    } finally {
      if (pending.get(child) === ticket) pending.delete(child)
    }
  }

  /** resume_agent: blocked → running with resume context. */
  async function resume(ref, context, step, signal) {
    const child = memberByRef(ref)
    if (!child) throw new Error(`resume_agent: no supervised child named "${ref}"`)
    if (child.status !== 'blocked') {
      throw new Error(`resume_agent: child "${child.name}" is ${child.status}, not blocked`)
    }
    signal?.throwIfAborted()
    if (pending.has(child)) throw new Error('resume_agent: another resume is pending')
    const ticket = { abort: new AbortController(), counted: false }
    pending.set(child, ticket)
    const { retries, lastText, report } = child
    const delivery = signal ? AbortSignal.any([signal, ticket.abort.signal]) : ticket.abort.signal
    const current = () => pending.get(child) === ticket && children.get(child.id) === child && !delivery.aborted
    let admission
    try {
      admission = await deps.prepareResume(child.id, step, delivery, current)
      delivery.throwIfAborted()
      if (!current() || child.status !== 'blocked') throw new Error('resume_agent: attempt superseded')
      admission.check()
      child.retries = 0
      child.lastText = ''
      child.status = 'running'
      deps.onFact?.({ kind: 'resume', childId: child.id })
      admission.check()
      delivery.throwIfAborted()
      const send = () => (deps.resumeTo ?? deps.sendTo)(child.id, renderResumeMessage(context), delivery)
      await admission.deliver(send)
      if (pending.get(child) === ticket) pending.delete(child)
    } catch (error) {
      if (pending.get(child) !== ticket) throw error
      admission?.rollback()
      if (child.status === 'blocked') {
        pending.delete(child)
        throw error
      }
      child.retries = retries
      child.lastText = lastText
      // Counter the tentative resume fact; the next process must also rebuild
      // this member as blocked, without changing its lane or previous report.
      settle(child, 'blocked', report)
      deps.onAudit?.(`child ${child.name}: resume delivery failed`)
      throw new Error(`resume_agent: could not deliver resume context to "${child.name}" — ${String((childResumeRefusal(error) ?? error)?.message ?? error)}`)
    }
    return { id: child.id, name: child.name, status: child.status }
  }

  /** terminate_agent: running → interrupt + terminated; else bookkeeping. */
  function terminate(ref, reason) {
    const child = memberByRef(ref)
    if (!child) throw new Error(`terminate_agent: no supervised child named "${ref}"`)
    if (child.status === 'terminated') return { id: child.id, name: child.name, status: child.status, interrupted: false }
    cancel(child)
    const wasRunning = child.status === 'running'
    if (wasRunning) deps.interruptChild(child.id)
    child.status = 'terminated'
    child.report = reason ?? (wasRunning ? 'Terminated by the main agent.' : 'Terminated by the main agent (state bookkeeping).')
    deps.onFact?.({ kind: 'terminate', childId: child.id, reason: child.report })
    settleGroup(groups.get(child.group))
    return { id: child.id, name: child.name, status: child.status, interrupted: wasRunning }
  }

  /**
   * Release a failed-batch group name: unsealed and fully terminated only.
   * A never-registered name (zero members spawned) releases as a no-op.
   */
  function releaseGroup(name) {
    const entry = groups.get(name)
    if (!entry) return
    if (entry.sealed) throw new Error(`delegate: group "${name}" is sealed and cannot be released`)
    const allTerminated = entry.memberIds.every((id) => children.get(id)?.status === 'terminated')
    if (!allTerminated) throw new Error(`delegate: group "${name}" has non-terminated members and cannot be released`)
    groups.delete(name)
    deps.onFact?.({ kind: 'group-released', group: name })
  }

  /**
   * Apply live supervision parameters (volatile settings commit). Unknown keys
   * are ignored by construction: only the three tuning values are copied, so a
   * caller cannot smuggle state into the coordinator through this door. The
   * registry (children/groups) is untouched — a settings edit must never reset
   * supervision state.
   */
  function setSupervision(config = {}) {
    if (config.maxRetries !== undefined) cfg.maxRetries = config.maxRetries
    if (config.initialBackoffMs !== undefined) cfg.initialBackoffMs = config.initialBackoffMs
    if (config.maxBackoffMs !== undefined) cfg.maxBackoffMs = config.maxBackoffMs
  }

  /**
   * Load a rehydrated state snapshot (restart rebuild). Fills the registry,
   * records rehydration meta and emits only missing settlements/signals.
   * @param {{ children: object[], groups: object[], untracked: object[], confidence: string, recovered?: Array<{ childId: string, status: string, report: string }>, persistedTerminalChildren?: Set<string>, persistedGroupSettled?: Set<string>, recoveredGroup?: { name: string, memberIds: string[] } }} state
   */
  function hydrate(state) {
    for (const child of state.children ?? []) {
      if (!children.has(child.id)) {
        children.set(child.id, createMemberRecord({
          id: child.id,
          name: child.name ?? child.id,
          group: child.group ?? 'unknown',
          status: child.status ?? 'unknown',
          report: child.report ?? '',
        }))
      }
    }
    for (const group of state.groups ?? []) {
      groups.set(group.name, createGroupRecord(group.name, {
        sealed: group.sealed === true,
        memberIds: group.memberIds ?? [],
      }))
    }
    meta = { unavailable: state.unavailable, incompleteTail: state.incompleteTail,
      confidence: state.confidence ?? 'partial', untracked: state.untracked ?? [], hydrated: true }
    if (meta.unavailable) return
    // A catalog orphan has no durable membership yet. Record the synthetic
    // group before its settle facts so a later replay can attach those facts.
    if (state.recoveredGroup) {
      const { name, memberIds } = state.recoveredGroup
      for (const id of memberIds) {
        const child = children.get(id)
        deps.onFact?.({ kind: 'spawn', childId: id, name: child.name, group: name })
      }
      deps.onFact?.({ kind: 'seal', group: name, memberIds })
    }
    // A durable terminal fact needs no replay. Newly recovered terminal
    // members still reach the lane handoff gate, which requires quiescence.
    const logRecovered = new Set((state.recovered ?? []).map((entry) => entry.childId))
    for (const child of children.values()) {
      if (!logRecovered.has(child.id) && state.persistedTerminalChildren?.has(child.id)) continue
      const evidence = logRecovered.has(child.id) ? 'session-log' : 'audit-replay'
      if (child.status === 'completed') {
        deps.onFact?.({ kind: 'settle', childId: child.id, status: child.status, report: child.report ?? '', recovered: true, evidence })
      } else if (child.status === 'terminated') {
        deps.onFact?.({ kind: 'terminate', childId: child.id, reason: child.report ?? '', recovered: true, evidence })
      }
    }
    for (const group of groups.values()) {
      // Replay already segmented spawn/seal/release by batch, so a same-name
      // fact belongs to this batch only if the replayer kept it.
      const unverified = group.memberIds.some(id => state.unverified?.has(id))
      if (unverified || state.incompleteTail || state.persistedGroupSettled?.has(group.name)) suppressSignal.add(group)
      if (!unverified || state.persistedGroupSettled?.has(group.name)) settleGroup(group, true)
    }
  }

  return {
    hold, beginTurn,
    dispose() { for (const child of pending.keys()) cancel(child) },
    registerMember,
    assertGroupAvailable,
    sealGroup,
    noteAssistantText,
    noteSettlementNotice,
    onTurnEnd,
    resume,
    terminate,
    releaseGroup,
    hydrate,
    setSupervision,
    groupLive,
    ownsChild,
    memberOf,
    snapshot,
    observedReports: catalog => deps.observedReports?.(catalog) ?? [],
    untrackedAgainstCatalog,
  }
}

const NUDGE_MESSAGE = `You ended without the required status report. Reply now with exactly:
STATUS: completed
REPORT: <what you delivered>
or
STATUS: blocked
REPORT: <what blocks you>`

const RETRY_MESSAGE = `Your previous turn ended on a provider error. Continue the task now, and remember to end with exactly:
STATUS: completed
REPORT: <what you delivered>
or
STATUS: blocked
REPORT: <what blocks you>`

function renderResumeMessage(context) {
  return `Your parent cleared your blocker. Resume the task with this context:

<resume_context>
${context}
</resume_context>

Continue the work, then end with exactly:
STATUS: completed
REPORT: <what you delivered>
or
STATUS: blocked
REPORT: <what blocks you>`
}

/** One-line group-settled signal: member bodies ride the built-in settlement notices. */
function renderGroupSettled(groupName, memberCount) {
  return `<supervised_group_settled group="${groupName}" members="${memberCount}">All ${memberCount} member(s) reached a terminal state.</supervised_group_settled>`
}
