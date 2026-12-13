import { CONTEXT_TRACKER_KEY } from '../context-guard/tracker-key.js'
import { readStatusDetail, readStatusProbe } from './bridge.js'
import { liveProjection } from '../shared/session-state.js'

/**
 * @typedef {{ get?: (key: string) => any }} Host
 * @typedef {{ childId?: string, jobId?: string, label?: string, group?: string, retries?: number, summary?: string, lane: string, status: string, active: boolean }} ChildStatus
 * @typedef {{ startedAt: number | null, awaitingChildren: boolean, waitingUser: boolean, lastOutcome: string | null, subagentIds: ReadonlySet<string>, settling?: boolean }} NotifyState
 * @typedef {{ notifyState?: (id: string) => NotifyState | null }} SnapshotOptions
 */

/** @param {unknown} presetId */
export function isWeirPreset(presetId) {
  return presetId === 'weir' || presetId === 'weir-creative'
}

/** @template T @param {() => T} read @returns {T | null} */
function optional(read) {
  try { return read() ?? null } catch { return null }
}

/** @param {Host} ctx @param {any} session */
export function presetOf(ctx, session) {
  const registry = optional(() => ctx.get?.('agentPresets'))
  const preset = registry?.presetForSession
    ? optional(() => registry.presetForSession(session))
    : session?.header?.agentPreset
  return typeof preset === 'string' ? preset : null
}

/** @param {Host} ctx @param {any} session @param {Map<string, any>} [agents] */
export function rootIdOf(ctx, session, agents) {
  const seen = new Set()
  let current = session
  while (current?.id && !seen.has(current.id)) {
    seen.add(current.id)
    const header = current.header
    // Explicit depth zero distinguishes a fork from a delegated session.
    if (header?.delegationDepth === 0 && header.origin !== 'subagent') return current.id
    const parentId = header?.parentSession
    if (typeof parentId !== 'string' || !parentId) return current.id
    current = agents?.get(parentId)?.session ?? optional(() => ctx.get?.('sessions')?.get?.(parentId))
    if (!current) return parentId
  }
  return null
}

/** @param {Host} ctx @returns {Map<string, any>} */
function liveAgents(ctx) {
  const rows = optional(() => ctx.get?.('agents')?.list?.()) ?? []
  return new Map(rows.map((/** @type {any} */ agent) => [agent.id, agent]))
}

/** @param {Host} ctx @param {string} rootId @param {any} job */
export function childIdForJob(ctx, rootId, job) {
  if (job.childId) return job.childId
  const agent = optional(() => ctx.get?.('agents')?.get?.(rootId))
  return readStatusProbe('delegate', { sessionId: rootId, agent, session: agent?.session })?.spawns?.findLast(fact => fact.jobId === job.id)?.childId
}
/** @param {Host} ctx @param {string} rootId @param {Map<string, any>} [agents] */
export function collectChildren(ctx, rootId, agents = liveAgents(ctx)) {
  const agent = agents.get(rootId) ?? optional(() => ctx.get?.('agents')?.get?.(rootId))
  const delegate = readStatusProbe('delegate', { sessionId: rootId, session: agent?.session, agent })
  const spawns = new Map(delegate?.spawns?.map(fact => [fact.childId, fact]))
  const childByJob = new Map()
  for (const fact of delegate?.spawns ?? []) if (fact.jobId) childByJob.set(fact.jobId, fact.childId)
  /** @type {Map<string, ChildStatus>} */
  const children = new Map()
  /** @param {ChildStatus} child */
  function merge(child) {
    const key = child.childId ? `child:${child.childId}` : `job:${child.jobId}`
    children.set(key, { ...children.get(key), ...child })
  }

  for (const child of agents.values()) {
    if (child.id === rootId || rootIdOf(ctx, child.session, agents) !== rootId) continue
    const spawn = spawns.get(child.id)
    merge({ childId: child.id, lane: spawn?.lane ?? 'continuable', status: child.status ?? 'idle', active: child.status === 'running',
      label: spawn?.label ?? child.label, jobId: spawn?.jobId })
  }
  for (const job of optional(() => ctx.get?.('jobs')?.list?.(rootId)) ?? []) {
    if (job.kind !== 'subagent' || (job.owner != null && job.owner !== rootId)) continue
    if (job.status !== 'running' && job.status !== 'stopping') continue
    const childId = job.childId ?? childByJob.get(job.id)
    merge({ childId, jobId: job.id, lane: 'one-shot', status: job.status, active: true,
      ...(job.label ? { label: job.label } : {}), summary: job.summary ?? job.progress })
  }
  for (const member of delegate?.children ?? []) {
    const group = member.group ?? delegate?.groups.find(row => row.memberIds.includes(member.id))?.name
    const active = member.status === 'running'
    const retrying = active && (member.retries ?? 0) > 0 && agents.get(member.id)?.status !== 'running'
    const summary = member.summary || member.report
    merge({ childId: member.id, lane: group?.startsWith('lane:') ? group : 'group', group,
      status: retrying ? 'retrying' : member.status, active, retries: member.retries ?? 0,
      ...(member.name ? { label: member.name } : {}), ...(summary ? { summary } : {}) })
  }
  return [...children.values()]
}

/** @param {Host} ctx @param {string} rootId */
export function countActiveSubagents(ctx, rootId) {
  return collectChildren(ctx, rootId).filter(child => child.active).length
}

/** @param {string} rootStatus @param {number} active @param {number} blocked @param {NotifyState | null} state @param {boolean} retrying @param {string | undefined} compaction */
function phaseOf(rootStatus, active, blocked, state, retrying, compaction) {
  if (state?.waitingUser) return 'waiting_user'
  if (rootStatus === 'running') return 'running'
  if (rootStatus !== 'idle') return 'idle'
  if (active > 0) return 'waiting_children'
  if (state?.lastOutcome === 'failed' || state?.lastOutcome === 'stopped') return 'error_stopped'
  if (blocked > 0 || retrying || compaction === 'pending' || compaction === 'blocked') return 'needs_adjudication'
  return 'idle'
}

/** @param {Host} ctx @param {any} session @param {string} sessionId @param {SnapshotOptions} options @param {Map<string, any>} [agents] */
function readLive(ctx, session, sessionId, options, agents) {
  const presetId = presetOf(ctx, session)
  const isWeir = isWeirPreset(presetId)
  const agent = agents?.get(sessionId) ?? optional(() => ctx.get?.('agents')?.get?.(sessionId))
  const target = { sessionId, session, agent }
  const state = isWeir ? optional(() => options.notifyState?.(sessionId) ?? null) : null
  const rootStatus = agent?.status ?? 'idle'
  const children = isWeir ? collectChildren(ctx, sessionId, agents) : []
  const activeChildrenCount = children.filter(child => child.active).length
  const blockedChildrenCount = children.filter(child => child.status === 'blocked').length
  const todoDriver = isWeir ? readStatusProbe('todoDriver', target) : null
  const context = isWeir ? readStatusProbe('contextGuard', target) : null
  const retrying = !!todoDriver?.retrying || children.some(child => child.status === 'retrying')
  const phase = phaseOf(rootStatus, activeChildrenCount, blockedChildrenCount, state, !!todoDriver?.retrying, context?.compactionState)
  return { presetId, isWeir, target, state, rootStatus, children, activeChildrenCount, blockedChildrenCount, todoDriver, context, retrying, phase }
}

/** @param {any} projection @param {() => readonly any[] | undefined} events */
function todoProgress(projection, events) {
  const projected = projection?.todos ?? projection
  const todos = Array.isArray(projected) ? projected : optional(events)?.findLast(event => event.type === 'todo/write')?.data?.todos
  if (!Array.isArray(todos)) return null
  return { total: todos.length, completed: todos.filter(todo => todo?.status === 'completed').length }
}

/** @param {any} badge */
function modeBadge(badge) {
  return typeof badge?.id === 'string' ? { id: badge.id, label: badge.name ?? badge.id } : null
}

/** @param {NotifyState | null} state @param {number} at */
function episodeOf(state, at) {
  return state?.startedAt != null ? {
    startedAt: state.startedAt, elapsedMs: Math.max(0, at - state.startedAt), subagentCount: state.subagentIds.size,
  } : null
}

/** @param {Host} ctx @param {string} sessionId @param {SnapshotOptions} [options] */
export async function snapshotSession(ctx, sessionId, options = {}) {
  const updatedAt = Date.now()
  const session = optional(() => ctx.get?.('sessions')?.get?.(sessionId))
  if (session) {
    const { isWeir, presetId, phase, rootStatus, activeChildrenCount, blockedChildrenCount, children, target, state, todoDriver, context } = readLive(ctx, session, sessionId, options)
    const mode = isWeir ? readStatusProbe('modes', target) : null
    const todos = isWeir ? todoProgress(optional(() => liveProjection(ctx.get?.('sessionProjections'), session, 'todos')), () => session.snapshotEvents?.()) : null
    const [worktree, blackboard] = isWeir
      ? await Promise.all([readStatusDetail('worktree', target), readStatusDetail('blackboard', target)]) : [null, null]
    return { sessionId, isWeir, presetId, live: true, phase, rootStatus, activeChildrenCount, blockedChildrenCount, children,
      episode: episodeOf(state, updatedAt), notifyGate: { awaitingChildren: state?.awaitingChildren ?? false, settling: state?.settling ?? false, waitingUser: state?.waitingUser ?? false },
      telemetry: { mode, todos, todoDriver, context, worktree, blackboard }, updatedAt }
  }

  /** @type {any} */
  let observation
  /** @type {string | null} */
  let presetId = null
  /** @type {ReturnType<typeof todoProgress>} */
  let todos = null
  /** @type {ReturnType<typeof modeBadge>} */
  let mode = null
  /** @type {{ ratio: null, level: 'unknown', compactionState: 'idle', masking: { enabled: false, batchCount: number, maskedCount: number, activeMaskedCount: number, totalShadowedTokens: number, totalReclaimedTokens: number } } | null} */
  let context = null
  try {
    observation = await ctx.get?.('sessionQuery')?.observeSession?.(sessionId)
    const values = observation?.projections?.values
    const preset = values?.agentPreset ?? observation?.header?.agentPreset
    presetId = typeof preset === 'string' ? preset : null
    if (isWeirPreset(presetId)) {
      todos = todoProgress(values?.todos, () => observation?.events)
      mode = modeBadge(values?.['weirMode']?.active)
      const summary = values?.[CONTEXT_TRACKER_KEY]?.summary
      if (summary?.maskedCount > 0) context = { ratio: null, level: 'unknown', compactionState: 'idle', masking: { enabled: false, ...summary } }
    }
  } catch { /* A missing or unreadable session stays cold. */ }
  finally { optional(() => observation?.[Symbol.dispose]?.()) }
  return { sessionId, isWeir: isWeirPreset(presetId), presetId, live: false, phase: 'idle', rootStatus: 'cold',
    activeChildrenCount: 0, blockedChildrenCount: 0, children: [], episode: null,
    notifyGate: { awaitingChildren: false, settling: false, waitingUser: false },
    telemetry: { mode, todos, todoDriver: null, context, worktree: null, blackboard: null }, updatedAt }
}

/** @param {Host} ctx @param {readonly string[]} sessionIds @param {Pick<SnapshotOptions, 'notifyState'>} [options] */
export function snapshotSidebarBatch(ctx, sessionIds, options = {}) {
  const at = Date.now(), agents = liveAgents(ctx)
  const sessions = optional(() => ctx.get?.('sessions'))
  return Object.fromEntries([...new Set(sessionIds)].map(sessionId => {
    const session = optional(() => sessions?.get?.(sessionId))
    if (!session) return [sessionId, { isWeir: false, phase: 'idle', activeChildrenCount: 0, blockedChildrenCount: 0, retrying: false, elapsedMs: 0 }]
    const { isWeir, phase, activeChildrenCount, blockedChildrenCount, retrying, state } = readLive(ctx, session, sessionId, options, agents)
    return [sessionId, { isWeir, phase, activeChildrenCount, blockedChildrenCount, retrying, elapsedMs: episodeOf(state, at)?.elapsedMs ?? 0 }]
  }))
}
