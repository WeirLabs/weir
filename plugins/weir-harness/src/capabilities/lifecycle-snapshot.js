// Creation is synchronous and never bails on success. Roots start denied and
// publish from one bounded preparation per incarnation. Delegated children
// consume one fully prepared inheritance in the creation window. Storage
// publication is not atomic with Host session creation.
import { readEffective } from './lifecycle-preload.js'
import { consumeInheritance } from './lifecycle-admission.js'
import { digestOf } from './store/record.js'
import { isSegment } from './store/paths.js'
import { openCapabilityStore } from './store/store.js'
import { mcpIncarnationMatches } from './mcp-gate.js'
import { skillIdentityKey } from './skill-identity.js'
import { peekForkSource } from '../shared/fork-provenance.js'
import { limited } from '../process/deadline.js'

const inheritancePool = { active: 0, max: 32 }

// Operates only on private, verified JSON, never on the Host or caller objects.
function freezeCandidate(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeCandidate(child)
    Object.freeze(value)
  }
  return value
}

/** origin marker of a captured inherited snapshot payload. */
export const INHERITED_ORIGIN = 'inherited'

/**
 * @typedef {{ state: 'ready', sessionId: string, revision: number, skills: unknown[], mcpServers: string[], mcpIncarnations?: Record<string, string|null>,
 *   captured: { parentSessionId: string, parentRevision: number | null, capturedAt: number } | null }} ReadySnapshot
 * @typedef {{ state: 'blocked', sessionId: string, reason: 'corrupt'|'unknown-schema'|'torn'|'unreadable'|'unsupported'|'defaults' }} BlockedSnapshot
 * @typedef {ReadySnapshot | BlockedSnapshot} LifecycleSnapshot
 * @typedef {{ revision: number, skills?: unknown[], mcpServers?: string[], mcpIncarnations?: Record<string, string|null>,
 *   captured?: { parentSessionId: string, parentRevision: number | null, capturedAt: number } | null }} SnapshotInput
 */

export function normalizeMcpIncarnations(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return Object.fromEntries(Object.entries(value).filter(([, incarnation]) => incarnation === null || typeof incarnation === 'string'))
}

export function mcpIncarnationsFor(servers, mapping) {
  const normalized = normalizeMcpIncarnations(mapping)
  if (!normalized) return undefined
  return Object.fromEntries(servers.filter(identity => Object.hasOwn(normalized, identity)).map(identity => [identity, normalized[identity]]))
}

export function createLifecycleSnapshots(options = {}) {
  const warn = text => { try { options.warn?.(text) } catch { /* diagnostics are advisory */ } }
  const now = options.now ?? Date.now
  const store = options.store ?? openCapabilityStore({
    root: options.root,
    platform: options.platform,
    profileContext: options.profileContext,
    now,
  })
  const support = store.support
  /** @type {Map<string, LifecycleSnapshot>} */
  const snapshots = new Map()
  const pending = new Map()
  const owners = new Map()
  const candidates = new WeakMap()
  const admissions = new WeakMap()
  // At most 32 outstanding launch windows per mount. Replacing a reservation
  // invalidates the old candidate before any write, even if the new one fails.
  const reservations = new Map()
  const retired = new WeakSet()
  const lifetime = new AbortController()
  let disposed = false

  /**
   * Publish after verified preparation, child capture or accepted Apply.
   * The stored snapshot is frozen; readers never receive mutable state.
   * @param {string} sessionId @param {SnapshotInput} next
   * @returns {ReadySnapshot}
   */
  function publish(sessionId, next) {
    if (!isSegment(sessionId)) throw new TypeError(`invalid lifecycle snapshot session: ${JSON.stringify(sessionId)}`)
    if (!Number.isSafeInteger(next?.revision) || /** @type {number} */ (next?.revision) < 0) {
      throw new TypeError(`invalid lifecycle snapshot revision: ${JSON.stringify(next?.revision)}`)
    }
    /** @type {ReadySnapshot} */
    const snapshot = Object.freeze({
      state: 'ready',
      sessionId,
      revision: next.revision,
      skills: freezeCandidate(structuredClone(Array.isArray(next.skills) ? next.skills : [])),
      mcpServers: Object.freeze((Array.isArray(next.mcpServers) ? next.mcpServers : []).slice()),
      ...(normalizeMcpIncarnations(next.mcpIncarnations) ? { mcpIncarnations: Object.freeze(normalizeMcpIncarnations(next.mcpIncarnations)) } : {}),
      captured: next.captured ? Object.freeze({ ...next.captured }) : null,
    })
    if (!disposed) snapshots.set(sessionId, snapshot)
    pending.get(sessionId)?.cancel()
    return snapshot
  }

  /**
   * Pin the fail-closed BLOCKED marker (6.4 root-session rule): an
   * unreadable/corrupt/unknown-schema/torn record yields an empty Skill
   * view and refused managed MCP calls, never a full-discovery fallback.
   * @param {string} sessionId @param {BlockedSnapshot['reason']} reason
   * @returns {BlockedSnapshot}
   */
  function markBlocked(sessionId, reason, inherited = false) {
    if (!isSegment(sessionId)) throw new TypeError(`invalid lifecycle snapshot session: ${JSON.stringify(sessionId)}`)
    /** @type {BlockedSnapshot} */
    const snapshot = Object.freeze({ state: 'blocked', sessionId, reason, ...(inherited ? { inherited } : {}) })
    if (!disposed) snapshots.set(sessionId, snapshot)
    pending.get(sessionId)?.cancel()
    return snapshot
  }

  /** Memory-only lookup (6.3 inheritance checks; preload freshness guard). @param {string} sessionId @returns {LifecycleSnapshot | null} */
  function peek(sessionId) {
    return snapshots.get(sessionId) ?? null
  }

  // A source already running its own preparation supplies THAT promise (also
  // for fork-of-fork), not a later lookup. Pin warm revision zero as well.
  function prepare(sessionId, { header = {}, initial, settled } = {}) {
    if (disposed || !isSegment(sessionId)) return Promise.resolve(null)
    if (peek(sessionId)) return Promise.resolve(peek(sessionId))
    if (pending.has(sessionId)) return pending.get(sessionId).promise
    const parentId = header.parentSession ?? (header.isSeeded ? peekForkSource(sessionId) : undefined)
    const fork = parentId !== sessionId && (parentId != null || header.isSeeded === true)
    const source = fork && isSegment(parentId) ? peek(parentId) : null
    const preparing = fork && !source ? pending.get(parentId) : null
    // A live source whose initial inventory was incomplete can retry for
    // itself. This fork cannot substitute its own workspace's baseline.
    const unresolvedSource = fork && !source && !preparing && owners.has(parentId)
    const deadline = performance.now() + 5000
    if (pending.size >= 32) return Promise.resolve(markBlocked(sessionId, 'unreadable', fork))
    const ticket = {}
    const controller = new AbortController()
    const current = () => !disposed && pending.get(sessionId) === ticket && !peek(sessionId)
    const check = () => {
      if (!current() || performance.now() >= deadline) throw new Error('selection preparation expired')
    }
    const restore = async () => {
      const own = await readEffective(store, sessionId, check)
      check()
      if (own) return own
      if (fork) {
        if (!isSegment(parentId) || unresolvedSource) throw new Error('missing or unresolved source')
        if (preparing) await preparing.promise
        const parent = source ?? (preparing ? preparing.produced : await readEffective(store, parentId, check))
        check()
        // A changed cold source cannot prove the version at creation.
        if ((!source && !preparing && (peek(parentId) || pending.has(parentId))) || parent?.reason || (preparing && !parent)) {
          throw new Error('unverified source')
        }
        if (parent) {
          return writeInheritance(sessionId, parentId, parent, {}, check)
        }
      }
      return initial ? initial(check, { signal: controller.signal, owner: controller, until: deadline }) : null
    }
    // Queue work after the listener returns. Logical cancellation seals this
    // ticket; the store retains physical occupancy until each call settles.
    ticket.promise = new Promise(resolve => {
      const finish = next => {
        if (ticket.done) return
        ticket.done = true
        clearTimeout(ticket.timer)
        controller.abort()
        if (current() && next) {
          if (next.reason) {
            markBlocked(sessionId, next.reason, next.inherited)
            warn(`selection unavailable for session "${sessionId}": ${next.reason}`)
          } else ticket.produced = publish(sessionId, next)
          try { settled?.(peek(sessionId), next) } catch { warn('selection invalidation failed') }
        }
        const same = pending.get(sessionId) === ticket
        if (same) pending.delete(sessionId)
        resolve(same ? peek(sessionId) : null)
      }
      ticket.cancel = () => finish(null)
      const failed = () => finish({ reason: 'unreadable', inherited: fork })
      ticket.timer = setTimeout(failed, 5000)
      pending.set(sessionId, ticket)
      Promise.resolve().then(restore).then(finish, failed)
    })
    return ticket.promise
  }

  function forget(agent) {
    const id = agent?.session?.id
    if (!id || owners.get(id) !== agent) return false
    retired.add(agent)
    owners.delete(id)
    snapshots.delete(id)
    reservations.delete(id)
    pending.get(id)?.cancel()
    return true
  }

  function close() {
    disposed = true
    lifetime.abort()
    owners.clear()
    snapshots.clear()
    reservations.clear()
    for (const ticket of pending.values()) ticket.cancel()
  }

  /**
   * Creation-time inheritance (6.3). The base is the parent's accepted set
   * VERBATIM at creation, or the child's own previous snapshot on an explicit
   * resume/escalation — intersected with the CURRENT parent accepted set,
   * then narrowed by the delegation constraints (read-only/tool/depth).
   * Intersection only: a resumed subagent never regains a capability the
   * parent removed, never receives one the parent added later, constraints
   * never widen, and a live subagent's snapshot is simply never recomputed
   * (messaging a live child produces no agent/created, so no recapture).
   * @param {unknown[]} parentSkills @param {unknown[] | null} previousChildSkills
   * @param {{ allowSkills?: unknown[] }} [constraints]
   * @returns {unknown[]}
   */
  function deriveInheritedSkills(parentSkills, previousChildSkills, constraints = {}) {
    const parent = Array.isArray(parentSkills) ? parentSkills : []
    const base = previousChildSkills == null ? parent.slice() : intersectIdentities(previousChildSkills, parent)
    if (!Array.isArray(constraints.allowSkills)) return base
    return intersectIdentities(base, constraints.allowSkills)
  }

  /** @param {unknown[]} skills @param {unknown[]} allowed @returns {unknown[]} */
  function intersectIdentities(skills, allowed) {
    const keys = new Set()
    for (const identity of Array.isArray(allowed) ? allowed : []) {
      try { keys.add(skillIdentityKey(identity)) } catch { /* unidentifiable entries cannot authorize */ }
    }
    return (Array.isArray(skills) ? skills : []).filter(identity => {
      try { return keys.has(skillIdentityKey(identity)) } catch { return false }
    })
  }

  /** String-set counterpart for managed MCP identities. @param {unknown[]} values @param {unknown[]} allowed @returns {string[]} */
  function intersectStrings(values, allowed) {
    const keep = new Set(Array.isArray(allowed) ? allowed : [])
    return (Array.isArray(values) ? values : []).filter(value => typeof value === 'string' && keep.has(value))
  }

  // The store validates the envelope and digest, not the inherited payload.
  function verifyPrevious(record, parentId, source) {
    const value = record?.payload
    const stamps = value?.mcpIncarnations
    if (record?.kind !== 'ok' || value?.origin !== INHERITED_ORIGIN || value.parent?.sessionId !== parentId ||
        !Number.isSafeInteger(value.parent.revision) || value.parent.revision < 0 || !Number.isFinite(value.capturedAt) ||
        !Array.isArray(value.skills) || !Array.isArray(value.mcpServers) ||
        !value.mcpServers.every(id => typeof id === 'string' && id.length) ||
        (stamps !== undefined && (!stamps || typeof stamps !== 'object' || Array.isArray(stamps) ||
          !Object.values(stamps).every(v => v === null || (typeof v === 'string' && v.length))))) {
      throw new Error('unverified previous inheritance')
    }
    value.skills.forEach(skillIdentityKey)
    if (source && (source.revision !== record.revision || digestOf(value) !== digestOf({
      origin: INHERITED_ORIGIN, parent: { sessionId: parentId, revision: source.captured.parentRevision },
      capturedAt: source.captured.capturedAt, skills: source.skills,
      mcpServers: source.mcpServers, mcpIncarnations: source.mcpIncarnations,
    }))) throw new Error('live inheritance differs from storage')
  }

  // A read-only precondition, not an admission or a reservation. In particular,
  // a failed lane claim must not advance the inherited revision.
  async function previousInheritance(id, parent, { signal, until = Infinity }, current) {
    const deadline = Math.min(performance.now() + 5000, until)
    const cancelled = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
    const owner = owners.get(id), source = peek(id)
    const check = () => {
      if (current() !== true || disposed || cancelled.aborted || !(performance.now() < deadline) ||
          !isSegment(id) || id === parent.sessionId || parent.state !== 'ready' || peek(parent.sessionId) !== parent ||
          pending.has(id) || reservations.has(id) && reservations.get(id).deadline > performance.now() ||
          owners.get(id) !== owner || peek(id) !== source || Boolean(owner) !== Boolean(source) ||
          source && source.captured?.parentSessionId !== parent.sessionId) throw new Error('unverified previous child')
      return true
    }
    return limited(inheritancePool, deadline, cancelled, async () => {
      check()
      const record = await store.read({ kind: 'inherited', sessionId: id })
      check()
      verifyPrevious(record, parent.sessionId, source)
      return Object.freeze({ sessionId: id, revision: record.revision, digest: record.digest, check })
    })
  }

  /**
   * Storage only, never admission. Pass the exact accepted parent snapshot
   * from this mount. Omit previousChildId for a new reservation (CAS 0);
   * use childId for explicit resume (including a still-live incarnation), or
   * the earlier ID for escalation to a new reservation. Never call on a live
   * message. `until` is an absolute performance.now() deadline, capped at 5 s.
   *
   * checkAttempt is a repeatable, synchronous memory guard: throw on lost
   * attempt, owner, reservation or cancellation. Recheck after awaiting. Bind
   * candidate.previous to the prior launch receipt, not just a file or ID.
   * Only after private receipt confirmation may the caller arm a one-use
   * admission tied to this mount, parent agent/snapshot, child incarnation,
   * attempt and candidate revision/digest. Revalidate and consume synchronously
   * before use. Rejection forbids admission, not proof of rollback: reconcile
   * storage before retrying. No fallback to a fresh attempt or audit data.
   * @param {string} childId
   * @param {ReadySnapshot} parent
   * @param {{previousChildId?: string, expectedPrevious?: {sessionId:string, revision:number, digest:string}, allowSkills?: unknown[], allowMcpServers?: string[],
   *   signal?: AbortSignal, until?: number}} constraints
   * @param {() => void | boolean} checkAttempt
   */
  async function prepareInherited(childId, parent, constraints = {}, checkAttempt) {
    const { signal, until = Infinity, allowSkills, allowMcpServers, previousChildId: sourceId } = constraints
    const hasSource = 'previousChildId' in constraints
    const expected = constraints.expectedPrevious
    if (!isSegment(childId) || (hasSource && !isSegment(sourceId)) ||
        (allowSkills !== undefined && !Array.isArray(allowSkills)) ||
        (allowMcpServers !== undefined && !Array.isArray(allowMcpServers))) {
      throw new Error('invalid inheritance constraints')
    }
    const deadline = Math.min(performance.now() + 5000, until)
    const cancelled = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
    const limits = structuredClone({ allowSkills, allowMcpServers, previousChildId: sourceId })
    const source = peek(sourceId)
    const sourceOwner = owners.get(sourceId)
    const resume = sourceId === childId
    const reservation = { deadline, sourceId }
    const check = () => {
      const valid = /** @type {unknown} */ (checkAttempt())
      if (valid !== undefined && valid !== true) {
        if (valid instanceof Promise) void valid.catch(() => {})
        throw new Error('invalid inheritance attempt')
      }
      if (disposed || cancelled.aborted || performance.now() >= deadline || parent?.state !== 'ready' ||
          reservations.get(childId) !== reservation ||
          parent.sessionId === childId || peek(parent.sessionId) !== parent ||
          pending.has(childId) || (!resume && (owners.has(childId) || peek(childId))) ||
          pending.has(sourceId) || owners.get(sourceId) !== sourceOwner || peek(sourceId) !== source ||
          ((source || sourceOwner) && source?.captured?.parentSessionId !== parent.sessionId)) {
        throw new Error('invalid inheritance authority')
      }
    }
    const candidate = await limited(inheritancePool, deadline, cancelled, async () => {
      for (const [id, prior] of reservations) {
        if (prior.deadline <= performance.now() || prior.sourceId === childId) reservations.delete(id)
      }
      if (!reservations.has(childId) && reservations.size >= 32) throw new Error('Too many inheritance reservations')
      reservations.set(childId, reservation)
      check()
      if (!resume) {
        const own = await store.read({ kind: 'selection', sessionId: childId })
        check()
        if (own.kind !== 'absent') throw new Error('unavailable child ID')
      }
      let previous = null
      if (hasSource) {
        if (sourceId === parent.sessionId) throw new Error('invalid previous child')
        previous = await store.read({ kind: 'inherited', sessionId: sourceId })
        check()
        verifyPrevious(previous, parent.sessionId, source)
        if (expected && (sourceId !== expected.sessionId || previous.revision !== expected.revision || previous.digest !== expected.digest)) {
          throw new Error('previous inheritance changed before reservation')
        }
      }
      return freezeCandidate(await writeInheritance(childId, parent.sessionId, parent, limits, check, previous))
    })
    check()
    candidates.set(candidate, { check, checkAttempt, deadline, cancelled })
    return candidate
  }

  async function writeInheritance(sessionId, parentId, parent, constraints, check, previous = null) {
    check()
    const payload = inheritedPayload(parentId, parent, previous, constraints)
    if (previous) {
      // An absent mapping is legacy; a present mapping with no key denies.
      // Keep explicit null stamps even when the current parent is unmapped.
      const stamps = parent.mcpIncarnations
      payload.mcpServers = payload.mcpServers.filter(id => (!stamps || Object.hasOwn(stamps, id)) &&
        mcpIncarnationMatches(previous.payload, id, { incarnation: stamps?.[id] }))
      payload.mcpIncarnations = mcpIncarnationsFor(payload.mcpServers, stamps ?? previous.payload.mcpIncarnations)
    }
    const unit = { kind: 'inherited', sessionId }
    const revision = constraints.previousChildId === sessionId ? previous.revision : 0
    // Different units have different locks. Check the escalation source under
    // target CAS and again after publication; this is not a two-unit transaction.
    const verifySource = async () => {
      check()
      const latest = await store.read({ kind: 'inherited', sessionId: constraints.previousChildId })
      check()
      if (latest.kind !== 'ok' || latest.revision !== previous.revision || latest.digest !== previous.digest) throw new Error('previous inheritance changed')
    }
    const result = await store.commit(unit, revision, async current => {
      if (previous && !revision) await verifySource()
      if (revision && digestOf(current) !== digestOf(previous.payload)) throw new Error('previous inheritance changed')
      return payload
    }, { check })
    check()
    if (result.status !== 'committed') throw new Error('capture failed')
    if (previous && !revision) await verifySource()
    const verified = await store.read(unit)
    check()
    if (verified.kind !== 'ok' || verified.revision !== result.revision || digestOf(verified.payload) !== digestOf(payload)) {
      throw new Error('unverified inheritance')
    }
    return {
      ...capturedSnapshot(verified.payload, verified.revision), sessionId, digest: verified.digest,
      previous: previous ? { sessionId: constraints.previousChildId, revision: previous.revision, digest: previous.digest } : null,
    }
  }

  function inheritedPayload(parentSessionId, parent, current, constraints) {
    const capturedAt = now()
    // 6.3: an existing record means an explicit resume/escalation — the
    // child's previous snapshot intersected with the CURRENT parent set
    // (removed capabilities never return, added ones never arrive). A fresh
    // capture starts from the parent verbatim. Constraints narrow further.
    const previousSkills = current?.kind === 'ok'
      ? (Array.isArray(/** @type {Record<string, unknown>} */ (current.payload)?.skills) ? /** @type {unknown[]} */ (/** @type {Record<string, unknown>} */ (current.payload).skills) : [])
      : null
    const parentSkills = parent.skills
    const skills = deriveInheritedSkills(parentSkills, previousSkills, constraints)
    const parentMcp = parent.mcpServers
    const previousMcp = current?.kind === 'ok' && Array.isArray(/** @type {Record<string, unknown>} */ (current.payload)?.mcpServers)
      ? /** @type {string[]} */ (/** @type {Record<string, unknown>} */ (current.payload).mcpServers)
      : null
    let mcpServers = previousMcp == null ? parentMcp.slice() : intersectStrings(previousMcp, parentMcp)
    if (Array.isArray(constraints.allowMcpServers)) mcpServers = intersectStrings(mcpServers, constraints.allowMcpServers)
    const mcpIncarnations = mcpIncarnationsFor(mcpServers, parent?.mcpIncarnations)
    return {
      skills: structuredClone(skills),
      mcpServers,
      ...(mcpIncarnations ? { mcpIncarnations } : {}),
      origin: INHERITED_ORIGIN,
      parent: { sessionId: parentSessionId, revision: parent.revision },
      capturedAt,
    }
  }

  function capturedSnapshot(payload, revision) {
    return { ...payload, revision, captured: { parentSessionId: payload.parent.sessionId,
      parentRevision: payload.parent.revision, capturedAt: payload.capturedAt } }
  }

  function authorized(agent) {
    const proof = admissions.get(agent)
    if (!proof) return true
    try {
      return proof.session === agent.session && proof.snapshot === peek(agent.session.id) && proof.current(agent)
    } catch { return false }
  }
  const lifecycle = {
    checkInherited(candidate, checkAttempt) {
      const attempt = candidates.get(candidate)
      if (!attempt || attempt.checkAttempt !== checkAttempt) throw new Error('Invalid inheritance attempt')
      attempt.check()
    },
    async confirmInherited(candidate, checkAttempt) {
      const check = () => lifecycle.checkInherited(candidate, checkAttempt)
      check()
      const { deadline, cancelled } = candidates.get(candidate)
      await limited(inheritancePool, deadline, cancelled, async () => {
        const previous = candidate.previous
        const evidence = previous && previous.sessionId !== candidate.sessionId ? [previous, candidate] : [candidate]
        for (const proof of evidence) {
          check()
          const current = await store.read({ kind: 'inherited', sessionId: proof.sessionId })
          check()
          if (current.kind !== 'ok' || current.revision !== proof.revision || current.digest !== proof.digest) {
            throw new Error('Changed inheritance before handoff')
          }
        }
      })
    },
    admitInherited(agent) {
      const { candidate, checkAttempt, childCurrent, admitted } = consumeInheritance(lifecycle)
      const attempt = candidates.get(candidate)
      candidates.delete(candidate)
      if (!attempt || attempt.checkAttempt !== checkAttempt || retired.has(agent) ||
          agent?.session?.id !== candidate.sessionId || agent.id !== candidate.sessionId ||
          agent.session.header?.delegationDepth !== 1 || agent.session.header.parentSession !== candidate.parent.sessionId) {
        throw new Error('Invalid inheritance owner')
      }
      attempt.check()
      if (!childCurrent(agent)) throw new Error('Invalid inheritance target')
      reservations.delete(candidate.sessionId)
      owners.set(candidate.sessionId, agent)
      const snapshot = publish(candidate.sessionId, candidate)
      admissions.set(agent, { session: agent.session, snapshot, current: childCurrent })
      admitted(agent)
    },
    support, publish, markBlocked, peek, prepareInherited, prepare, forget, close,
    previousInheritance,
    adoptRoot(agent, preparation) {
      if (disposed || retired.has(agent) || owners.has(agent.id) || agent.session.id !== agent.id ||
          !isSegment(agent.id) || (agent.session.header.delegationDepth ?? 0) !== 0) return
      owners.set(agent.id, agent)
      void prepare(agent.id, { ...preparation, header: agent.session.header })
    },
    owns: agent => Boolean(agent && !retired.has(agent) && owners.get(agent.session?.id) === agent),
    snapshotFor(id, agent) {
      const owner = owners.get(id)
      if (agent?.session?.header?.delegationDepth > 0 && owner !== agent) return null
      if (retired.has(agent) || (agent && owner && agent !== owner)) return null
      if (agent && !authorized(agent)) return null
      return peek(id)
    },
    active(agent) {
      if (disposed || retired.has(agent)) return false
      // Provider caches are keyed by session and cwd. Even a cache hit must
      // belong to the admitted object; an ID-only management key is not it.
      const owner = owners.get(agent?.session?.id)
      if (owner?.session.header?.delegationDepth > 0) return owner === agent && authorized(agent)
      return !(agent?.session?.header?.delegationDepth > 0)
    },
    ready: id => pending.get(id)?.promise ?? Promise.resolve(peek(id)),
    agentCreated({ agent } = {}, preparation = {}) {
      const sessionId = agent?.session?.id
      const header = agent?.session?.header ?? {}
      if (!isSegment(sessionId)) {
        if (header.delegationDepth > 0) throw new Error('invalid subagent session id')
        return
      }
      if (header.delegationDepth > 0) {
        lifecycle.admitInherited(agent)
        return
      }
      const prior = owners.get(sessionId)
      if (prior && prior !== agent) forget(prior)
      if (disposed) return
      if (!prior) {
        pending.get(sessionId)?.cancel()
        snapshots.delete(sessionId)
      }
      owners.set(sessionId, agent)
      void prepare(sessionId, { ...preparation, header })
    },
  }
  return lifecycle
}
