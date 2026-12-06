// Supervision mount: one group coordinator per parent session, the six
// effectors binding the coordinator to ctx.subagents/audit, the session/event
// feed with the settlement-notice ordering gate, and the settings-commit push
// into live coordinators. This module is a ctx adapter — per the jsconfig
// purity curation it stays out of include (same precedent as index.js and
// group-coordinator.js).
import { createGroupCoordinator } from './group-coordinator.js'
import { rehydrateSupervision, applyChildLogRecovery } from './rehydrate.js'
import { auditFilePathOf, isTerminalStatus, parseTerminalStatus, readAuditTail, readChildFinalText } from '../shared/terminal-evidence.js'
import { AUDIT_TYPES } from '../shared/audit.js'
import { userTextMessage } from '../shared/user-message.js'
import { contentText } from '../shared/content-text.js'
import { SPAWN_FACT_RECORD_TYPE } from './child-composition.js'

/** DSH's catalog includes transitive descendants and diagnostic rows. */
export async function listDirectChildren(subagents, parentId) {
  const entries = await subagents.listDescendants(parentId)
  return entries.filter((entry) => entry?.kind === 'child' && entry.parentId === parentId)
    .map(({ id, label, mode, name }) => ({ id, label: label ?? '', mode, ...(typeof name === 'string' ? { name } : {}) }))
}

const isRoot = (agent) => agent?.session && (agent.session.header?.delegationDepth ?? 0) === 0
const isSupervisionFact = (record, id) => record?.session === id && (
  record.type?.startsWith?.('weir/supervision/') || (record.type === SPAWN_FACT_RECORD_TYPE && record.data?.lane === 'supervised')
)

/**
 * Mount the supervision subsystem on the plugin ctx.
 * @param {object} deps
 * @param {any} deps.ctx - plugin context (on / subagents / get / logger)
 * @param {any} deps.audit - createAudit(ctx) sink: (session, type, payload) => void
 * @param {any} deps.settings - weirSettings service handle (absent = no commit push)
 * @param {() => object} deps.supervisionNow - overlay getter for supervision tuning
 * @param {(child: object, parent: object, stillCold: () => boolean) => unknown} [deps.onColdTerminal]
 * @param {(childId: string, parent: object) => unknown} [deps.onChildSettled] - a member reached a terminal fact (worktree lane settlement)
 * @returns {{ coordinatorFor: (parent: object) => Promise<object>, noteSpawnFact: (fact: { session?: object | null, childId: string, lane?: string }) => void, dispose: () => void }}
 */
export function mountSupervision({ ctx, audit, settings, supervisionNow, onChildSettled, onColdTerminal }) {
  // Supervised group coordinators, one per parent session.
  /** @type {Map<string, { coordinator: object, parent: object }>} */
  const coordinators = new Map()
  const pendingCoordinators = new Map()
  // Durable delegate/spawn facts per parent session (childId → { lane }): the
  // catalog cross-check consults them because DSH 0.2.1 reports every local
  // child as mode 'continuable' (see untrackedCatalogEntries). Live spawns
  // register through noteSpawnFact; a restart rebuild fills the same map from
  // the rehydrated state.
  /** @type {Map<string, Map<string, { childId: string, lane?: string }>>} */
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
    spawnFactsFor(parentId).set(fact.childId, { childId: fact.childId, lane: typeof fact.lane === 'string' ? fact.lane : undefined })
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
    runtimeFor(agent.id, agent).resolve()
  })
  const offEnd = ctx.on('subagent/end', ({ id, runId }) => {
    if (runId) {
      const runs = endedRuns.get(id) ?? new Set()
      if (runs.has(runId)) return
      runs.add(runId)
      endedRuns.set(id, runs)
    }
    runtimeFor(id).resolve()
  })

  function dropRoot(parent) {
    const { id } = parent
    const entry = coordinators.get(id)
    const pending = pendingCoordinators.get(id)
    if ((entry && entry.parent !== parent) || (pending && pending.parent !== parent)) return
    const children = new Set([
      ...(spawnFacts.get(id)?.keys() ?? []),
      ...(entry?.coordinator.snapshot().children.map((child) => child.id) ?? []),
      ...(pending?.events.filter(([session]) => session.id !== id).map(([session]) => session.id) ?? []),
    ])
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
    if (coordinators.has(parent.id)) return
    const pending = pendingCoordinators.get(parent.id)
    if (pending) return pending.promise.then(() => undefined, warnRehydrate)
    const records = readAuditTail(auditFilePathOf(parent.session))
    if (records.some((record) => isSupervisionFact(record, parent.id))) {
      return coordinatorFor(parent, records).then(() => undefined, warnRehydrate)
    }
  }

  function warnRehydrate(error) {
    ctx.logger?.warn?.(`weir-delegate: eager supervision recovery failed: ${error?.message ?? error}`)
  }

  function coordinatorFor(parent, records) {
    const entry = coordinators.get(parent.id)
    if (entry) return Promise.resolve(entry.coordinator)
    const pending = pendingCoordinators.get(parent.id)
    if (pending) return pending.promise
    const build = { parent, events: [], promise: undefined }
    pendingCoordinators.set(parent.id, build)
    build.promise = Promise.resolve().then(() => rebuild(build, records)).finally(() => {
      if (pendingCoordinators.get(parent.id) === build) pendingCoordinators.delete(parent.id)
    })
    return build.promise
  }

  async function rebuild(build, records) {
    const { parent, events } = build
    const isCurrent = () => pendingCoordinators.get(parent.id) === build || coordinators.get(parent.id)?.coordinator === coordinator
    const coordinator = createGroupCoordinator(
      {
        sendTo: async (childId, text) => {
          await ctx.subagents.sendMessage(parent, childId, [{ type: 'text', text }], { signal: new AbortController().signal })
        },
        resumeTo: (childId, text) =>
          ctx.subagents.sendMessage(parent, childId, [{ type: 'text', text }], { signal: new AbortController().signal }),
        interruptChild: (childId) => {
          ctx.subagents.interrupt(childId, { kind: 'ancestor', agent: parent })
        },
        schedule: (delayMs, fn) => {
          const timer = setTimeout(() => { if (isCurrent()) fn() }, delayMs)
          timer.unref?.()
        },
        onAudit: (note) => {
          audit(parent.session, AUDIT_TYPES.supervision, { note })
        },
        onFact: (fact) => {
          audit(parent.session, `${AUDIT_TYPES.supervision}/${fact.kind}`, fact)
          // A settled or terminated member frees its worktree lane (the host
          // checks the lane) — TERMINAL outcomes only (resumable-lane-workers
          // D1), with terminality defined by the shared isTerminalStatus
          // predicate: a blocked member's binding must survive a possible
          // resume; the blocked fact still rides the audit channel.
          // Deferred: never run lane work inside the fact.
          const settlesLane = fact.kind === 'terminate' || (fact.kind === 'settle' && isTerminalStatus(fact.status))
          if (settlesLane && !fact.recovered && !handoffs.has(fact.childId)) {
            handoffs.add(fact.childId)
            const runtime = runtimeFor(fact.childId)
            // No observed quiescence means no automatic handoff, including
            // a cold bookkeeping fact. Lane reconciliation owns that case.
            // Runtime quiescence is the ONLY gate: the retired Edit Lock
            // disposition acknowledgement used to join here as well.
            void runtime.promise
              .then(() => { if (isCurrent()) return onChildSettled?.(fact.childId, parent) })
              .catch(error => {
                const note = `child ${fact.childId}: terminal handoff failed; lane remains bound: ${error?.message ?? error}`
                ctx.logger?.warn?.(note)
                audit(parent.session, AUDIT_TYPES.supervision, { note })
              })
          }
        },
        notifyParent: (text) => {
          // Reliable parent-facing delivery: timer-deferred, mirroring the
          // built-in settlement channel (sendWaking): steer into the current
          // turn when the parent is busy so the signal lands right after the
          // last member's settlement notice; followup wake when idle. Bounded
          // retry; the final failure is audited.
          const message = userTextMessage(text, 'weir-delegate')
          const deliver = (attempt) => {
            const delay = attempt === 1 ? 0 : 200 * (attempt - 1)
            const timer = setTimeout(() => {
              if (!isCurrent()) return
              let outcome
              try {
                outcome = parent.status === 'idle' ? parent.followup(message) : parent.steer(message)
              } catch (error) {
                outcome = Promise.reject(error)
              }
              Promise.resolve(outcome).catch((error) => {
                ctx.logger?.warn?.(`weir-delegate: group-settled signal delivery (attempt ${attempt}) failed: ${error?.message ?? error}`)
                if (attempt < 3) deliver(attempt + 1)
                else audit(parent.session, AUDIT_TYPES.supervision, { note: `group-settled signal delivery failed after ${attempt} attempts: ${String(error?.message ?? error)}` })
              })
            }, delay)
            timer.unref?.() // never hold the process for a pending signal delivery
          }
          deliver(1)
        },
        // Lane decisions for the catalog cross-check come from the durable
        // delegate/spawn facts (live-registered + rehydrated below).
        spawnFactOf: (childId) => spawnFacts.get(parent.id)?.get(childId),
      },
      supervisionNow(),
    )
    const state = await rehydrateForParent(parent, records)
    if (pendingCoordinators.get(parent.id) !== build) throw new Error('supervision parent disposed during recovery')
    for (const fact of state.spawnFacts ?? []) {
      const facts = spawnFactsFor(parent.id)
      if (!facts.has(fact.childId)) facts.set(fact.childId, fact)
    }
    coordinator.setSupervision(supervisionNow())
    coordinator.hydrate(state)
    coordinators.set(parent.id, { coordinator, parent })
    for (const [session, event] of events) onSessionEvent(session, event)
    // Audit deduplication must not suppress outstanding ledger reconciliation.
    if (onColdTerminal) await reconcileColdChildren(state, parent, isCurrent)
    return coordinator
  }

  async function reconcileColdChildren(state, parent, isCurrent) {
    const agents = ctx.get?.('agents')
    const query = ctx.get?.('sessionQuery')
    if (typeof agents?.get !== 'function' || typeof query?.readSession !== 'function') return
    const children = state.children.filter(child => isTerminalStatus(child.status))
    if (children.length === 0) return
    let entries
    try { entries = await ctx.subagents.listDescendants(parent.id) } catch { return }
    for (const child of children) {
      const stillCold = () => isCurrent() && agents.get(parent.id) === parent && agents.get(child.id) === undefined && !quiescence.has(child.id)
      const matches = entries.filter(row => row?.id === child.id)
      const entry = matches[0]
      if (!stillCold() || matches.length !== 1 || entry.kind !== 'child' || entry.parentId !== parent.id || entry.mode !== 'continuable' || entry.activity !== 'inactive') continue
      try {
        const read = await query.readSession(child.id)
        if (read?.session?.id !== child.id || read.session.parentSession !== parent.id || read.session.origin !== 'subagent') continue
        if (!committedTerminal(read.events.slice(read.inheritedEventCount), child)) continue
        if (stillCold()) await onColdTerminal(child, parent, stillCold)
      } catch (error) {
        ctx.logger?.warn?.(`weir-delegate: could not reconcile cold writer ${child.id}: ${error?.message ?? error}`)
      }
    }
  }

  /** Best-effort rehydration inputs for one parent: audit tail + catalog. */
  async function rehydrateForParent(parent, records = readAuditTail(auditFilePathOf(parent.session))) {
    let catalogChildren = []
    try {
      catalogChildren = await listDirectChildren(ctx.subagents, parent.id)
    } catch {
      // catalog unavailable: partial-confidence rebuild still proceeds
    }
    const state = rehydrateSupervision({ parentId: parent.id, records, catalogChildren })
    const sessionQuery = ctx.get?.('sessionQuery')
    if (sessionQuery?.readSession) {
      return applyChildLogRecovery(state, (childId) => readChildFinalText(sessionQuery, childId))
    }
    return state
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
    const parentEntry = coordinators.get(session.id)
    if (parentEntry) {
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
      if (build && !coordinators.has(parentId) && ['assistant/message', 'turn/end', 'user/message'].includes(event?.type)) {
        build.events.push([session, event])
      }
      return
    }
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
    offSettings?.()
    for (const off of [offCreated, offDisposed, offEnd, offSession]) if (typeof off === 'function') off()
    coordinators.clear()
    pendingCoordinators.clear()
    spawnFacts.clear()
    for (const record of quiescence.values()) record.resolve()
    quiescence.clear()
    handoffs.clear()
    endedRuns.clear()
  }

  return { coordinatorFor, noteSpawnFact, dispose }
}

/** A report not closed by its own committed turn is never release evidence. */
function committedTerminal(events, child) {
  const end = events.findLastIndex(event => event?.type === 'turn/end' || event?.type === 'turn/start')
  if (end < 0 || events[end].type !== 'turn/end') return false
  if (events.slice(end + 1).some(event => event?.type === 'agent/inbox/inserted')) return false
  const { turn, reason } = events[end].data ?? {}
  if (child.status === 'terminated') return reason?.kind === 'aborted' && reason.reason?.kind === 'parent'
  if (reason?.kind !== 'completed') return false
  for (let i = end - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'turn/start' || event?.type === 'turn/end') break
    if (event?.type !== 'assistant/message') continue
    if (event.data?.turn !== turn || event.data?.interrupted) return false
    const terminal = parseTerminalStatus(contentText(event.data?.message?.content))
    return terminal?.status === 'completed' && terminal.report === child.report
  }
  return false
}
