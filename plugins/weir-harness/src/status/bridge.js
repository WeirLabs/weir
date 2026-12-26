import { clearTaskListeners } from './task-events.js'
import { detailBudget, subscribeDetail, retireDetail } from './detail.js'

// The profile observer cannot see isolated preset services. Mounts publish
// narrow read faces here, not the services that can change orchestration.
/**
 * @typedef {{ sessionId: string, session?: any, agent?: any, toolStep?: any, signal?: AbortSignal }} StatusTarget
 * @typedef {{ id: string, name?: string, group?: string, status: string, retries?: number, report?: string, summary?: string }} Member
 * @typedef {{ childId: string, lane?: string, label?: string, jobId?: string }} Spawn
 * @typedef {{ children: readonly Member[], groups: readonly { name: string, memberIds: readonly string[] }[], spawns?: readonly Spawn[] }} DelegateStatus
 * @typedef {'idle'|'active'|'waiting'|'paused'|'blocked'|'stalled'|'review'|'stopped'|'retrying'|'failed'|'unknown'|'done'|'disabled'|'revoked'} TaskState
 * @typedef {'input'|'queue'|'interaction'|'plan'|'disabled'|'jobs'|'children'|'compaction'|'pause'|'dependency'|'review'|'progress'|'interrupt'|'stop'|'provider'|'budget'|'delivery'|'scope'|'source'|'projection'|'evidence'|'range'|'busy'} TaskReason
 * @typedef {{ enabled: boolean, armed: boolean, consecutive: number, maxConsecutive: number,
 *   retrying: boolean, retryAt: number | null, pausedReason: string | null,
 *   source: 'todo'|'timeline'|null, todos: {total: number, completed: number}|null,
 *   state: TaskState, reason: TaskReason|null, retryCount: number, unresolved: boolean }} TodoDriverStatus
 * @typedef {{ ratio: number | null, level: 'normal' | 'soft' | 'hard' | 'unknown', compactionState: 'idle' | 'pending' | 'blocked' }} ContextStatus
 * @typedef {{ enabled: boolean, activeCount: number, landableCount: number, dirtyCount: number }} WorktreeStatus
 * @typedef {{ entryCount: number }} BlackboardStatus
 * @typedef {{ delegate: DelegateStatus, todoDriver: TodoDriverStatus, taskGuidance: 'timeline'|'todo', contextGuard: ContextStatus }} LiveProbes
 * @typedef {{ worktree: WorktreeStatus, blackboard: BlackboardStatus }} DetailProbes
 * @typedef {LiveProbes & DetailProbes} Probes
 * @typedef {(target: StatusTarget) => unknown} Probe
 * @typedef {(rootId: string, childId: string) => void} SupervisionListener
 */

/** @type {Map<keyof Probes, Set<{ read: Probe }>>} */
const probes = new Map()
/** @type {Set<{ listener: SupervisionListener }>} */
const supervisionListeners = new Set()

/**
 * @template {keyof Probes} K
 * @param {K} key
 * @param {(target: StatusTarget) => Probes[K] | null | (K extends keyof DetailProbes ? Promise<Probes[K] | null> : never)} read
 */
export function registerStatusProbe(key, read) {
  const entries = probes.get(key) ?? new Set()
  probes.set(key, entries)
  const token = { read }
  entries.add(token)
  return () => { if (entries.delete(token)) retireDetail(key, token) }
}

/** @template {keyof LiveProbes} K @param {K} key @param {StatusTarget} target */
export function readStatusProbe(key, target) {
  for (const { read } of probes.get(key) ?? []) {
    try {
      const value = /** @type {LiveProbes[K] | null} */ (read(target))
      if (value != null) return value
    } catch { /* An unavailable mount must not suppress other mounts. */ }
  }
  return null
}

// Copy only the wire fields: a broken optional probe must not break JSON serialization.
function detailValue(key, raw) {
  const count = value => Number.isSafeInteger(value) && value >= 0
  if (key === 'blackboard') {
    const { entryCount } = raw
    return count(entryCount) ? { entryCount } : null
  }
  const { enabled, activeCount, landableCount, dirtyCount } = raw
  return typeof enabled === 'boolean' && [activeCount, landableCount, dirtyCount].every(count)
    ? { enabled, activeCount, landableCount, dirtyCount } : null
}
/** @template {keyof DetailProbes} K @param {K} key @param {StatusTarget} target
 * @param {number} deadline @param {(current: () => boolean) => void} [witness]
 * @returns {Promise<DetailProbes[K] | null>} */
export async function readStatusDetail(key, target, deadline = performance.now() + detailBudget, witness) {
  const entries = probes.get(key)
  if (!entries?.size || target.signal?.aborted) return null
  const stop = new AbortController()
  const signal = target.signal ? AbortSignal.any([target.signal, stop.signal]) : stop.signal
  try {
    const { value, current } = await Promise.any([...entries].map(async token => {
      const current = () => entries.has(token)
      if (!current()) throw null
      const raw = await subscribeDetail(key, token, { ...target, deadline, signal },
        shared => token.read({ ...target, signal: shared }))
      const value = raw != null && current() ? detailValue(key, raw) : null
      if (value == null || !current()) throw null
      return { value, current }
    }))
    witness?.(current)
    return current() && !signal.aborted ? /** @type {DetailProbes[K]} */ (value) : null
  } catch { return null }
  finally { stop.abort() }
}

/** @param {SupervisionListener} listener */
export function onSupervisionSettled(listener) {
  const token = { listener }
  supervisionListeners.add(token)
  return () => { supervisionListeners.delete(token) }
}

/** @param {string} rootId @param {string} childId */
export function emitSupervisionSettled(rootId, childId) {
  for (const { listener } of [...supervisionListeners]) {
    try { listener(rootId, childId) } catch { /* Observers never own settlement. */ }
  }
}

/** @type {Set<(sessionId: string, question: object) => void>} */
const questionListeners = new Set()

/** @param {(sessionId: string, question: object) => void} listener */
export function onWorktreeQuestionSettled(listener) {
  questionListeners.add(listener)
  return () => { questionListeners.delete(listener) }
}

/** @param {string} sessionId @param {object} question */
export function emitWorktreeQuestionSettled(sessionId, question) {
  for (const listener of [...questionListeners]) {
    try { listener(sessionId, question) } catch { /* Status cannot affect the answer. */ }
  }
}

export function clearStatusBridge() {
  for (const [key, entries] of probes) {
    for (const token of entries) retireDetail(key, token)
    entries.clear()
  }
  probes.clear()
  supervisionListeners.clear()
  questionListeners.clear()
  clearTaskListeners()
}
