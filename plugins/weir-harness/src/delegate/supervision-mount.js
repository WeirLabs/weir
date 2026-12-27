// Supervision mount: one group coordinator per parent session, the six
// effectors binding the coordinator to ctx.subagents/audit, the session/event
// feed with the settlement-notice ordering gate, and the settings-commit push
// into live coordinators. This module is a ctx adapter — per the jsconfig
// purity curation it stays out of include (same precedent as index.js and
// group-coordinator.js).
import { digestReport } from './status-tool.js'
import { limited } from '../process/deadline.js'
const drains = { active: 0, max: 32 }
import { recoveryRead } from '../shared/audit-recovery.js'
import { createGroupCoordinator } from './group-coordinator.js'
import { rehydrateSupervision, applyChildLogRecovery, recomputeGroupSettle } from './rehydrate.js'
import { auditFilePathOf, isTerminalStatus, latestCommittedTurn, readAuditTail } from '../shared/terminal-evidence.js'
import { AUDIT_TYPES } from '../shared/audit.js'
import { userTextMessage } from '../shared/user-message.js'
import { contentText } from '../shared/content-text.js'
import { emitSupervisionSettled } from '../status/bridge.js'

/** DSH's catalog includes transitive descendants and diagnostic rows. */
export async function listDirectChildren(subagents, parentId) {
  const entries = await subagents.listDescendants(parentId)
  const inactive = inactiveChildren(entries, parentId)
  return directChildren(entries, parentId).map(row =>
    row.activity === 'inactive' && !inactive.has(row.id) ? { ...row, activity: 'unknown' } : row)
}

// Never discard a conflicting diagnostic or descendant before checking uniqueness.
function inactiveChildren(entries, parentId, direct = false) {
  const seen = new Set(), inactive = new Map()
  for (const row of entries ?? []) {
    if (typeof row?.id !== 'string') continue
    if (seen.has(row.id)) inactive.delete(row.id)
    else if (row.activity === 'inactive' && (direct && row.kind === undefined && row.parentId === undefined ||
        row.kind === 'child' && row.parentId === parentId)) inactive.set(row.id, row)
    seen.add(row.id)
  }
  return inactive
}

function directChildren(entries, parentId) {
  return entries.filter((entry) => entry?.kind === 'child' && entry.parentId === parentId)
    .map(({ id, label, mode, name, activity }) => ({ id, label: label ?? '', mode, ...(typeof name === 'string' ? { name } : {}),
      ...(typeof activity === 'string' ? { activity } : {}) }))
}

const isRoot = (agent) => agent?.session && (agent.session.header?.delegationDepth ?? 0) === 0
/**
 * Mount the supervision subsystem on the plugin ctx.
 * @param {object} deps
 * @param {any} deps.ctx - plugin context (on / subagents / get / logger)
 * @param {any} deps.audit - createAudit(ctx) sink: (session, type, payload) => void
 * @param {any} deps.settings - weirSettings service handle (absent = no commit push)
 * @param {() => object} deps.supervisionNow - overlay getter for supervision tuning
 * @param {(child: object, parent: object, stillCold: () => boolean, onProven?: () => Promise<boolean>) => unknown} [deps.onColdTerminal]
 * @param {(childId: string, parent: object, current: () => boolean) => unknown} [deps.onChildSettled] - live lane settlement
 * @returns {{ coordinatorFor: (parent: object) => Promise<object>, childStatusFor: (parent: any, childId: string) => string | undefined, statusFor: (target: import('../status/bridge.js').StatusTarget) => import('../status/bridge.js').DelegateStatus | null, noteSpawnFact: (fact: { session?: object | null, childId: string, lane?: string, jobId?: string }) => void, dispose: () => void }}
 */
export function mountSupervision({ ctx, audit, settings, supervisionNow, onChildSettled, onColdTerminal, timeline, contact }) {
  // Supervised group coordinators, one per parent session.
  /** @type {Map<string, { coordinator: object, parent: object }>} */
  let closed = false
  const retired = new WeakSet()
  const coordinators = new Map()
  const pendingCoordinators = new Map()
  // Durable delegate/spawn facts per parent session (childId → { lane }): the
  // catalog cross-check consults them because DSH 0.2.1 reports every local
  // child as mode 'continuable' (see untrackedCatalogEntries). Live spawns
  // register through noteSpawnFact; a restart rebuild fills the same map from
  // the rehydrated state.
  /** @type {Map<string, Map<string, import('../status/bridge.js').Spawn>>} */
  const spawnFacts = new Map()
  function spawnFactsFor(parentId) {
    let facts = spawnFacts.get(parentId)
    if (!facts) {
      facts = new Map()
      spawnFacts.set(parentId, facts)
    }
    return facts
  }
  /** Record one child-composition spawn fact (live spawn or rehydrated). */
  function noteSpawnFact(fact) {
    const parentId = fact?.session?.id
    if (typeof parentId !== 'string' || parentId.length === 0) return
    if (typeof fact.childId !== 'string' || fact.childId.length === 0) return
    const owner = coordinators.get(parentId) ?? pendingCoordinators.get(parentId)
    owner?.reports?.delete(fact.childId)
    spawnFactsFor(parentId).set(fact.childId, { childId: fact.childId, lane: fact.lane, jobId: fact.jobId })
  }
  // STATUS/turn-end is a bookkeeping fact, never proof the driver stopped.
  // This gate exists even when Edit Lock is disabled in the composition.
  const quiescence = new Map()
  const handoffs = new Set()
  const endedRuns = new Map()
  function runtimeFor(id, agent = ctx.get?.('agents')?.get?.(id)) {
    let record = quiescence.get(id)
    if (!record || (agent && record.agent && agent !== record.agent)) {
      record = { ...Promise.withResolvers(), agent }
      quiescence.set(id, record)
    }
    if (!record.agent) record.agent = agent
    return record
  }
  const offCreated = ctx.on('agent/created', ({ agent }) => {
    if (isRoot(agent)) return eagerRehydrate(agent)
    runtimeFor(agent.id, agent)
  })
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
    if (isRoot(agent)) {
      dropRoot(agent)
      return
    }
    const record = quiescence.get(agent.id)
    if (record?.agent && record.agent !== agent) return
    const disposed = runtimeFor(agent.id, agent)
    disposed.finished = true
    disposed.resolve()
  })
  const offStart = ctx.on('subagent/start', ({ id, runId }) => {
    if (!runId || endedRuns.get(id)?.has(runId)) return
    const previous = runtimeFor(id)
    if (previous.finished || (previous.runId && previous.runId !== runId)) {
      quiescence.set(id, { ...Promise.withResolvers(), agent: previous.agent, runId })
      previous.resolve()
    } else previous.runId = runId
  })
  const offEnd = ctx.on('subagent/end', ({ id, runId }) => {
    const expected = quiescence.get(id)?.runId
    if (expected && expected !== runId) return
    if (runId) {
      const runs = endedRuns.get(id) ?? new Set()
      if (runs.has(runId)) return
      runs.add(runId)
      endedRuns.set(id, runs)
    }
    const runtime = runtimeFor(id)
    runtime.finished = true
    runtime.resolve()
  })

  function dropRoot(parent) {
    retired.add(parent)
    const { id } = parent
    const entry = coordinators.get(id)
    const pending = pendingCoordinators.get(id)
    if ((entry && entry.parent !== parent) || (pending && pending.parent !== parent)) return
    const children = new Set([
      ...(spawnFacts.get(id)?.keys() ?? []),
      ...(entry?.coordinator.snapshot().children.map((child) => child.id) ?? []),
      ...(pending?.events.filter(([session]) => session.id !== id).map(([session]) => session.id) ?? []),
    ])
    entry?.disposeDelivery()
    entry?.coordinator.dispose()
    pending?.abort.abort()
    pending?.disposeDelivery?.()
    coordinators.delete(id)
    pendingCoordinators.delete(id)
    spawnFacts.delete(id)
    for (const childId of children) {
      // Resolve captured waits so their closures can be released. Their
      // parent-incarnation gate below prevents a disposed root's handoff.
      quiescence.get(childId)?.resolve()
      quiescence.delete(childId)
      handoffs.delete(childId)
      endedRuns.delete(childId)
    }
  }

  function eagerRehydrate(parent) {
    void coordinatorFor(parent).catch(() => {
      if (!closed && !retired.has(parent)) ctx.logger?.warn?.('weir-delegate: supervision recovery unavailable')
    })
  }

  function coordinatorFor(parent) {
    if (closed || retired.has(parent)) return Promise.reject(new Error('supervision parent disposed during recovery'))
    const previous = coordinators.get(parent.id) ?? pendingCoordinators.get(parent.id)
    if (previous && previous.parent !== parent) dropRoot(previous.parent)
    const entry = coordinators.get(parent.id)
    if (entry) return Promise.resolve(entry.coordinator)
    const pending = pendingCoordinators.get(parent.id)
    if (pending?.promise) return pending.promise
    const build = { parent, changed: pending?.changed ?? new Set(), events: pending?.events ?? [], overflow: pending?.overflow, abort: new AbortController(), until: performance.now() + 1600 }
    pendingCoordinators.set(parent.id, build)
    build.promise = Promise.resolve().then(() => rebuild(build)).finally(() => {
      if (pendingCoordinators.get(parent.id) === build) {
        if (build.retry) build.promise = undefined
        else pendingCoordinators.delete(parent.id)
      }
    })
    return build.promise
  }

  async function rebuild(build) {
    const { parent, events } = build
    const isCurrent = () => pendingCoordinators.get(parent.id) === build || coordinators.get(parent.id)?.coordinator === coordinator
    let observed = ctx.get?.('agents')?.get?.(parent.id) === parent
    const currentParent = () => {
      const live = ctx.get?.('agents')?.get?.(parent.id)
      if (live === parent) observed = true
      return isCurrent() && (live === parent || (!observed && live === undefined))
    }
    const delivery = createParentDelivery(parent, currentParent, ctx.logger, audit)
    build.disposeDelivery = delivery.dispose
    const confirmations = new Map()
    const terminals = build.terminals = new Map()
    let pendingFacts = 0
    build.record = (fact, name = fact.group ?? coordinator.memberOf(fact.childId)?.group, coldIds = fact.recovered ? [fact.childId] : []) => {
      const receipt = audit(parent.session, `${AUDIT_TYPES.supervision}/${fact.kind}`, fact)
      // One prefix per batch. Capture the prefix at group settlement: a later
      // reuse of the name must neither unblock nor suppress this delivery.
      const prefix = Promise.all([confirmations.get(name) ?? true, receipt])
        .then(async ([previous, result]) => {
          if (!previous || result?.ok !== true || !currentParent()) return false
          // A cold report can become obsolete during the append itself. Use a
          // fresh host view, not the old catalog snapshot, before publication.
          if (!coldIds.length) return true
          const entries = await recoveryRead(() => ctx.subagents.listDescendants(parent.id), {
            signal: build.abort.signal, until: fact.recovered ? build.until : undefined,
          })
          const inactive = inactiveChildren(entries, parent.id)
          return currentParent() && coldIds.every(id => inactive.has(id) &&
            !quiescence.has(id) && ctx.get?.('agents')?.get?.(id) == null)
        }).catch(() => false)
      pendingFacts++
      void prefix.then(ok => {
        pendingFacts--
        if (!ok) build.uncertain = true
      })
      if (fact.kind === 'group-settled' || fact.kind === 'group-released') confirmations.delete(name)
      else confirmations.set(name, prefix)
      return prefix
    }
    const coordinator = createGroupCoordinator(
      {
        observedReports: catalog => {
          if (!build.reports?.size || !currentParent() || build.overflow || parent.session.id !== parent.id) return []
          const inactive = inactiveChildren(catalog, parent.id, true)
          for (const id of build.reports.keys()) {
            if (!inactive.has(id) || quiescence.has(id) ||
                ctx.get?.('agents')?.get?.(id) != null) build.reports.delete(id)
          }
          return [...build.reports.values()].map(report => ({ ...report }))
        },
        persistenceUncertain: () => build.uncertain === true,
        persistencePending: () => pendingFacts > 0,
        holdReason: childId => timeline?.reason(parent, childId),
        prepareResume: (childId, step, signal, current) => timeline.prepareResume(parent, childId, step, signal, () => currentParent() && current()),
        sendTo: async (childId, text, signal, sealed) => {
          // turn/end is still inside the old driver. Wait for its actual end
          // and for all nonce commits, then resolve the target afresh.
          const runtime = quiescence.get(childId)
          if (!runtime) throw new Error('Unknown supervised run. Re-delegate through the normal supervision or worktree flow.')
          await limited(drains, performance.now() + 5000, signal, () => Promise.all([runtime.promise, sealed]))
          const check = () => {
            if (!currentParent() || timeline.reason(parent, childId) || coordinator.memberOf(childId)?.status !== 'running') {
              throw new Error('Supervised attempt changed')
            }
          }
          check()
          if (quiescence.get(childId) !== runtime || !runtime.finished) throw new Error('Previous run changed')
          await contact(parent, childId, signal, () => ctx.subagents.sendMessage(parent, childId, [{ type: 'text', text }], { signal }),
            { automatic: true, check })
        },
        resumeTo: (childId, text, signal) =>
          ctx.subagents.sendMessage(parent, childId, [{ type: 'text', text }], { signal }),
        interruptChild: (childId) => {
          ctx.subagents.interrupt(childId, { kind: 'ancestor', agent: parent })
        },
        schedule: (delayMs, fn) => {
          const timer = setTimeout(() => { if (isCurrent()) fn() }, delayMs)
          timer.unref?.()
          return () => clearTimeout(timer)
        },
        onAudit: (note) => {
          audit(parent.session, AUDIT_TYPES.supervision, { note })
        },
        onFact: (fact) => {
          if (fact.kind === 'group-settled') {
            const ids = coordinator.snapshot().groups.find(group => group.name === fact.group)?.memberIds ?? []
            const guards = ids.map(id => terminals.get(id)?.current).filter(Boolean)
            const confirmed = build.record(fact, fact.group, ids.filter(id => terminals.get(id)?.cold))
            return { confirmed, current: () => guards.every(check => check()) }
          }
          const terminal = fact.kind === 'terminate' || (fact.kind === 'settle' && isTerminalStatus(fact.status))
          const runtime = terminal && !fact.recovered ? runtimeFor(fact.childId) : quiescence.get(fact.childId)
          const current = () => {
            const live = ctx.get?.('agents')?.get?.(fact.childId)
            return currentParent() && quiescence.get(fact.childId) === runtime && (!live || live === runtime?.agent) &&
              coordinator.memberOf(fact.childId)?.status === (fact.status ?? 'terminated') && !timeline?.reason(parent, fact.childId)
          }
          const confirmed = build.record(fact)
          if (fact.kind === 'settle' || fact.kind === 'terminate') {
            if (!fact.recovered && isCurrent()) timeline?.settle(parent, fact.childId, fact.status ?? 'terminated')
            const notify = () => { if (current()) emitSupervisionSettled(parent.id, fact.childId) }
            void confirmed.then(ok => { if (ok) notify() }).catch(() => ctx.logger?.warn?.('weir-delegate: settlement notification unavailable'))
          }
          if (terminal) terminals.set(fact.childId, { confirmed, current, cold: fact.recovered })
          if (terminal && !fact.recovered && !handoffs.has(fact.childId)) {
            handoffs.add(fact.childId)
            // Neither an end alone nor an audit receipt alone proves handoff.
            void Promise.all([runtime.promise, confirmed])
              .then(([, ok]) => { if (ok && runtime.finished && current()) return onChildSettled?.(fact.childId, parent, current) })
              .catch(error => {
                const note = `child ${fact.childId}: terminal handoff failed; lane remains bound: ${error?.message ?? error}`
                ctx.logger?.warn?.(note)
                audit(parent.session, AUDIT_TYPES.supervision, { note })
              })
          }
          return confirmed
        },
        notifyParent: delivery.enqueue,
        // Lane decisions for the catalog cross-check come from the durable
        // delegate/spawn facts (live-registered + rehydrated below).
        spawnFactOf: (childId) => spawnFacts.get(parent.id)?.get(childId),
      },
      supervisionNow(),
    )
    const { state, coldTurns } = await rehydrateForParent(build)
    if (!isCurrent()) throw new Error('supervision parent disposed during recovery')
    if (build.overflow) {
      state.unavailable = true
      state.confidence = 'partial'
      state.children = []
      state.groups = []
      state.recoveredGroup = undefined
      events.length = 0
    }
    if (state.unavailable) {
      build.overflow = false
      build.retry = true
      coordinator.hydrate(state)
      delivery.dispose()
      return coordinator
    }
    if (onColdTerminal && coldTurns.size) await reconcileColdChildren(state, parent, isCurrent, coldTurns, true, build)
    if (pendingCoordinators.get(parent.id) !== build) throw new Error('supervision parent disposed during recovery')
    for (const fact of state.spawnFacts ?? []) {
      const facts = spawnFactsFor(parent.id)
      if (!facts.has(fact.childId)) facts.set(fact.childId, fact)
    }
    coordinator.setSupervision(supervisionNow())
    if (timeline) await timeline.restore(parent, state.children, () => ({ signal: build.abort.signal, timeoutMs: build.until - performance.now(), isCurrent: currentParent }))
    if (!currentParent() || build.overflow) throw new Error('supervision parent disposed during recovery')
    coordinator.hydrate(state)
    coordinators.set(parent.id, { coordinator, parent, reports: build.reports, disposeDelivery: delivery.dispose })
    for (const [session, event] of events) onSessionEvent(session, event)
    events.length = 0
    // Audit deduplication must not suppress outstanding ledger reconciliation.
    if (onColdTerminal && coldTurns.size) await reconcileColdChildren(state, parent, isCurrent, coldTurns, false, build)
    return coordinator
  }

  async function reconcileColdChildren(state, parent, isCurrent, coldTurns, discoverAbort, build) {
    const agents = ctx.get?.('agents')
    if (typeof agents?.get !== 'function') return
    for (const child of state.children) {
      if (discoverAbort ? child.status !== 'running' : !isTerminalStatus(child.status) || child.recoveredParentAbort) continue
      const turn = coldTurns.get(child.id)
      if (!turn) continue
      const stillCold = () => performance.now() < build.until && isCurrent() && agents.get(parent.id) === parent &&
        agents.get(child.id) === undefined && !quiescence.has(child.id) && !timeline?.reason(parent, child.id) &&
        !build.events.some(([session]) => session.id === child.id) && !build.overflow
      if (!stillCold()) continue
      try {
        const parentAborted = turn.reason?.kind === 'aborted' && turn.reason.reason?.kind === 'parent'
        if (discoverAbort) {
          if (!parentAborted) continue
          const terminated = { ...child, status: 'terminated', report: 'Aborted (parent) before a terminal status was reported.' }
          await onColdTerminal(terminated, parent, stillCold, async () => {
            if (!stillCold()) return false
            // Only the locked handoff can prove that the binding host exited.
            // Persist before releasing the binding; replay can retry a release
            // interrupted after this fact, without duplicating it.
            const fact = { kind: 'terminate', childId: child.id, reason: terminated.report, recovered: true, evidence: 'committed-parent-abort' }
            const confirmed = build.record(fact, child.group)
            if (!await confirmed || !stillCold()) {
              state.confidence = 'partial'
              build.uncertain = true
              return false
            }
            build.terminals.set(child.id, { confirmed, current: stillCold, cold: true })
            state.persistedTerminalChildren.add(child.id)
            Object.assign(child, terminated, { recoveredParentAbort: true })
            return true
          }, { signal: build.abort.signal, timeoutMs: build.until - performance.now() })
        } else {
          const proof = build.terminals.get(child.id)
          if (!await proof?.confirmed || !proof.current()) continue
          if (stillCold()) await onColdTerminal(child, parent, stillCold, undefined, { signal: build.abort.signal, timeoutMs: build.until - performance.now() })
        }
      } catch (error) {
        ctx.logger?.warn?.(`weir-delegate: could not reconcile cold writer ${child.id}: ${error?.message ?? error}`)
      }
    }
    if (discoverAbort) recomputeGroupSettle(state)
  }

  /** Best-effort rehydration inputs for one parent: audit tail + catalog. */
  async function rehydrateForParent(build) {
    const { parent, abort, events, until } = build
    const budget = { signal: abort.signal, until }
    // Sessions without a workspace can track live activity in memory only.
    // Never pass a missing path to the reader or infer orphans from it.
    const file = auditFilePathOf(parent.session)
    const [tail, entries] = await Promise.all([
      file ? readAuditTail(file, undefined, abort.signal) : { records: [], partial: true },
      recoveryRead(() => ctx.subagents.listDescendants(parent.id), budget),
    ])
    const catalog = Array.isArray(entries) ? directChildren(entries, parent.id) : null
    const records = tail.records.filter(row => row?.session === parent.id)
    const state = rehydrateSupervision({ parentId: parent.id, records, catalogChildren: catalog ?? [] })
    if (!catalog || tail.partial) state.confidence = 'partial'
    // A gap can hide the group marker or a newer resume. Preserve what was
    // read, but do not synthesize missing settlements or an extra wake.
    state.incompleteTail = tail.partial || tail.missing
    if (tail.code || (!file && parent.session.header?.cwd !== undefined) || (file && !catalog)) {
      state.unavailable = true
      if (!catalog) return { state }
    }
    const sessionQuery = ctx.get?.('sessionQuery')
    const failed = () => { state.unavailable = true; state.confidence = 'partial' }
    const inactive = inactiveChildren(entries, parent.id)
    const claimed = new Set(records.filter(row => row?.type?.startsWith?.('weir/supervision/')).map(row => row.data?.childId))
    const registered = new Set(state.children.map(child => child.id))
    const cold = id => !abort.signal.aborted && !events.some(([session]) => session.id === id) &&
      !quiescence.has(id) && ctx.get?.('agents')?.get?.(id) == null
    // Gather child turns before publishing anything. A failed read remains
    // retryable; once we emit a new fact we cannot assume it wasn't written.
    const turns = new Map()
    state.unverified = new Set()
    if (state.incompleteTail) {
      // A gap can hide a resume or a previous signal. Never feed these turns
      // into orphan promotion, settlement, or cold handoff.
      const reports = build.reports = new Map()
      const excluded = new Set(state.spawnFacts.filter(f => f.lane === 'one-shot' || f.lane === 'continuable').map(f => f.childId))
      const unchanged = id => build.changed.size < 512 && !build.changed.has(id) && cold(id) &&
        !spawnFacts.get(parent.id)?.has(id)
      let remaining = 32
      for (const { id } of [...state.children, ...state.untracked]) {
        if (!inactive.has(id) || !id.trim() || id === parent.id || excluded.has(id) || !unchanged(id)) continue
        if (remaining-- <= 0 || performance.now() >= until) break
        const read = await recoveryRead(() => sessionQuery?.readSession?.(id), budget)
        if (read?.session?.id !== id || read.session.parentSession !== parent.id || read.session.origin !== 'subagent') continue
        const turn = latestCommittedTurn(read, { includeUserInput: true })
        if (turn?.reason?.kind === 'completed' && !turn.laterInput && turn.terminal?.report && unchanged(id)) {
          reports.set(id, { id, status: turn.terminal.status, report: digestReport(turn.terminal.report) })
        }
      }
    } else {
      for (const child of [...state.children, ...state.untracked]) {
        const { id } = child
        if (state.unavailable) break
        if (child.status === 'blocked' || !cold(id) || spawnFacts.get(parent.id)?.has(id) || !inactive.has(id) ||
            (!registered.has(id) && claimed.has(id))) continue
        const read = await recoveryRead(() => sessionQuery?.readSession?.(id), { ...budget, onTimeout: failed, onError: failed })
        if (read?.session?.id !== id || read.session.parentSession !== parent.id || read.session.origin !== 'subagent') continue
        const turn = latestCommittedTurn(read)
        if (turn && !turn.laterInput) turns.set(id, turn)
      }
    }
    const fresh = turns.size && !state.unavailable ? await recoveryRead(() => ctx.subagents.listDescendants(parent.id), budget) : entries
    if (turns.size && !Array.isArray(fresh)) failed()
    if (state.unavailable) return { state }
    const verified = inactiveChildren(fresh, parent.id)
    const currentTurn = id => cold(id) && !spawnFacts.get(parent.id)?.has(id) && verified.has(id) ? turns.get(id) : null
    const running = new Set(fresh?.filter(row => row?.kind === 'child' && row.parentId === parent.id && row.activity === 'running').map(row => row.id))
    for (const child of state.children) {
      if (!state.persistedTerminalChildren.has(child.id)) continue
      const turn = currentTurn(child.id)
      const matches = child.status === 'terminated' ? turn?.reason?.kind === 'aborted' && turn.reason.reason?.kind === 'parent' :
        turn?.reason?.kind === 'completed' && turn.terminal?.status === 'completed' && turn.terminal.report === child.report
      if (!matches) {
        if (running.has(child.id) ||
            events.some(([session, event]) => session.id === child.id && event.type === 'turn/start')) child.status = 'running'
        state.confidence = 'partial'
        build.uncertain = true
        state.unverified.add(child.id)
      } else {
        build.terminals.set(child.id, { confirmed: true, current: () => cold(child.id), cold: true })
      }
    }
    await applyChildLogRecovery(state, async (childId) => {
      const turn = currentTurn(childId)
      return turn?.reason?.kind === 'completed' ? turn.text : null
    })
    const coldTurns = new Map()
    for (const [id, turn] of turns) {
      if (verified.get(id)?.mode === 'continuable' && currentTurn(id)) coldTurns.set(id, turn)
    }
    return { state, coldTurns }
  }

  /** Find the entry owning a given child session id (event filter). */
  function entryOfChild(sessionId) {
    for (const entry of coordinators.values()) {
      if (entry.coordinator.ownsChild(sessionId)) return entry
    }
    return undefined
  }

  // Supervision feed: child assistant text + turn ends drive the state machine;
  // the parent's own log feeds the settlement-notice ordering gate. Parent-facing
  // signals are delivered through the coordinator's notifyParent effector
  // (timer-deferred dispatch), never synchronously from inside event dispatch.
  function onSessionEvent(session, event) {
    const owner = session.header?.parentSession
    if (owner && ['turn/start', 'user/message', 'agent/inbox/inserted', 'agent/inbox/spliced'].includes(event?.type)) {
      const entry = coordinators.get(owner) ?? pendingCoordinators.get(owner)
      entry?.reports?.delete(session.id)
      if (entry?.changed && entry.changed.size < 512) entry.changed.add(session.id)
    }
    const parentEntry = coordinators.get(session.id)
    if (parentEntry) {
      if (session.header && parentEntry.parent.session !== session) return
      // Strict ordering: the group-settled signal must follow every member's
      // built-in settlement notice, so observe them as they land in the parent log.
      if (event?.type === 'user/message' && event.data?.source?.kind === 'subagent-settled') {
        const senderId = event.data?.source?.senderSessionId
        if (typeof senderId === 'string' && senderId.length > 0) {
          parentEntry.coordinator.noteSettlementNotice(senderId)
        }
      }
      return
    }
    const entry = entryOfChild(session.id)
    if (!entry) {
      const parentId = session.header?.parentSession ?? session.id
      const build = pendingCoordinators.get(parentId)
      if (build && !coordinators.has(parentId) && ['turn/start', 'assistant/message', 'turn/end', 'user/message'].includes(event?.type)) {
        if (session.id === parentId && (session !== build.parent.session || event.type !== 'user/message' || event.data?.source?.kind !== 'subagent-settled')) return
        if (session.id !== parentId && event.type === 'user/message') return
        if (build.events.length >= 512) {
          build.overflow = true
          return
        }
        build.events.push([session, event])
      }
      return
    }
    if (session.header?.parentSession && session.header.parentSession !== entry.parent.id) return
    const runtime = runtimeFor(session.id)
    if (runtime?.agent?.session?.id && runtime.agent.session !== session) return
    const turn = event?.data?.turn
    if (runtime && Number.isSafeInteger(turn)) {
      if (turn < runtime.turn || turn <= runtime.endedTurn) return
      runtime.turn = turn
      if (event.type === 'turn/end') runtime.endedTurn = turn
    }
    if (event?.type === 'turn/start') entry.coordinator.beginTurn(session.id)
    if (event?.type === 'assistant/message') {
      const text = contentText(event.data?.message?.content)
      entry.coordinator.noteAssistantText(session.id, text)
      return
    }
    if (event?.type === 'turn/end') {
      void driveTurnEnd(entry, session.id, event.data?.reason)
    }
  }
  const offSession = ctx.on('session/event', onSessionEvent)
  for (const agent of ctx.get?.('agents')?.list?.() ?? []) {
    if (isRoot(agent)) void eagerRehydrate(agent)
  }

  async function driveTurnEnd(entry, childId, reason) {
    try {
      await entry.coordinator.onTurnEnd(childId, reason)
    } catch (error) {
      audit(entry.parent.session, AUDIT_TYPES.supervision, { note: `turn-end processing failed for child ${childId}: ${String(error?.message ?? error)}` })
    }
  }

  // Volatile settings commits: read-time resolution already covers every new
  // delegation, but a coordinator is long-lived (one per parent session), so its
  // supervision parameters must be pushed into the live instances too. Mirrors
  // src/lsp/index.js: the same broadcast that re-registers the LSP surface
  // refreshes the supervision tuning here.
  const offSettings = settings?.onChange?.(() => {
    const supervision = supervisionNow()
    for (const entry of coordinators.values()) entry.coordinator.setSupervision?.(supervision)
  })

  const dispose = () => {
    closed = true
    offSettings?.()
    for (const off of [offCreated, offDisposed, offStart, offEnd, offSession]) if (typeof off === 'function') off()
    for (const entry of coordinators.values()) { entry.coordinator.dispose(); entry.disposeDelivery() }
    for (const build of pendingCoordinators.values()) { build.abort.abort(); build.disposeDelivery?.() }
    coordinators.clear()
    pendingCoordinators.clear()
    spawnFacts.clear()
    for (const record of quiescence.values()) record.resolve()
    quiescence.clear()
    handoffs.clear()
    endedRuns.clear()
  }

  // Do not call coordinatorFor here: it can rehydrate, reconcile and audit.
  function childStatusFor(parent, childId) {
    const entry = coordinators.get(parent?.id)
    if (!entry || entry.parent !== parent || ctx.get?.('agents')?.get(parent.id) !== parent) return undefined
    const member = entry.coordinator.memberOf(childId)
    return member?.id === childId ? member.status : undefined
  }
  function statusFor({ agent }) {
    if (!isRoot(agent) || ctx.get?.('agents')?.get?.(agent.id) !== agent) return null
    const entry = coordinators.get(agent.id)
    if (entry && entry.parent !== agent) return null
    const spawns = spawnFacts.get(agent.id)
    if (!entry && !spawns) return null
    const { children, groups } = entry?.coordinator.snapshot() ?? { children: [], groups: [] }
    return { children, groups, spawns: [...(spawns?.values() ?? [])].map(fact => ({ ...fact })) }
  }
  function hold(parent, id, reason) {
    const entry = coordinators.get(parent.id)
    if (entry?.parent === parent) entry.coordinator.hold(id, reason)
  }
  return { hold, coordinatorFor, childStatusFor, statusFor, noteSpawnFact, dispose }
}

// The coordinator orders readiness (including settlement-notice fallbacks).
// This queue orders actual acceptance, independently for each group name.
function createParentDelivery(parent, isCurrent, logger, audit) {
  const queues = new Map()
  const timers = new Set()

  function enqueue(text, name, confirmation) {
    if (!isCurrent()) return
    let queue = queues.get(name)
    if (!queue) queues.set(name, queue = [])
    queue.push({ message: userTextMessage(text, 'weir-delegate'), confirmation })
    if (queue.length === 1) schedule(name, queue, 1)
  }

  function schedule(name, queue, attempt) {
    const timer = setTimeout(async () => {
      timers.delete(timer)
      if (!isCurrent() || queues.get(name) !== queue) return
      try {
        const { message, confirmation } = queue[0]
        const accepted = await confirmation.confirmed
        if (!isCurrent() || queues.get(name) !== queue) return
        if (!accepted) logger?.warn?.('weir-delegate: group signal suppressed; audit persistence uncertain')
        else if (confirmation.current()) await (parent.status === 'idle' ? parent.followup(message) : parent.steer(message))
      } catch (error) {
        if (!isCurrent() || queues.get(name) !== queue) return
        logger?.warn?.(`weir-delegate: group-settled signal delivery (attempt ${attempt}) failed: ${error?.message ?? error}`)
        if (attempt < 3) { schedule(name, queue, attempt + 1); return }
        audit(parent.session, AUDIT_TYPES.supervision, { group: name, note: `group-settled signal delivery failed after ${attempt} attempts: ${String(error?.message ?? error)}` })
      }
      if (!isCurrent() || queues.get(name) !== queue) return
      queue.shift()
      if (queue.length) schedule(name, queue, 1)
      else queues.delete(name)
    }, 200 * (attempt - 1))
    timers.add(timer)
    timer.unref?.()
  }

  return { enqueue, dispose() {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    queues.clear()
  } }
}
