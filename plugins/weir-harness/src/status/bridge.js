// The profile observer cannot see isolated preset services. Mounts publish
// narrow read faces here, not the services that can change orchestration.
/**
 * @typedef {{ sessionId: string, session?: any, agent?: any }} StatusTarget
 * @typedef {{ id: string, name?: string, group?: string, status: string, retries?: number, report?: string, summary?: string }} Member
 * @typedef {{ childId: string, lane?: string, label?: string, jobId?: string }} Spawn
 * @typedef {{ children: readonly Member[], groups: readonly { name: string, memberIds: readonly string[] }[], spawns?: readonly Spawn[] }} DelegateStatus
 * @typedef {'idle'|'active'|'waiting'|'paused'|'blocked'|'stalled'|'review'|'stopped'|'retrying'|'failed'|'unknown'|'done'|'disabled'|'revoked'} TaskState
 * @typedef {'input'|'queue'|'interaction'|'plan'|'mode'|'disabled'|'jobs'|'children'|'compaction'|'pause'|'dependency'|'review'|'progress'|'interrupt'|'stop'|'provider'|'budget'|'delivery'|'scope'|'source'|'projection'|'evidence'|'range'|'busy'} TaskReason
 * @typedef {{ enabled: boolean, armed: boolean, consecutive: number, maxConsecutive: number,
 *   retrying: boolean, retryAt: number | null, pausedReason: string | null,
 *   source: 'todo'|'timeline'|null, todos: {total: number, completed: number}|null,
 *   state: TaskState, reason: TaskReason|null, retryCount: number, unresolved: boolean }} TodoDriverStatus
 * @typedef {(agent: any) => void} TaskListener
 * @typedef {{ ratio: number | null, level: 'normal' | 'soft' | 'hard' | 'unknown', compactionState: 'idle' | 'pending' | 'blocked' }} ContextStatus
 * @typedef {{ id: string, label: string }} ModeStatus
 * @typedef {{ enabled: boolean, activeCount: number, landableCount: number, dirtyCount: number }} WorktreeStatus
 * @typedef {{ entryCount: number }} BlackboardStatus
 * @typedef {{ delegate: DelegateStatus, todoDriver: TodoDriverStatus, contextGuard: ContextStatus, modes: ModeStatus }} LiveProbes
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
  return () => { entries.delete(token) }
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

/** @template {keyof DetailProbes} K @param {K} key @param {StatusTarget} target */
export async function readStatusDetail(key, target) {
  for (const { read } of probes.get(key) ?? []) {
    try {
      const value = /** @type {DetailProbes[K] | null} */ (await read(target))
      if (value != null) return value
    } catch { /* Missing or unreadable detail never blocks status. */ }
  }
  return null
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

/** @type {Set<{ listener: TaskListener }>} */
const taskListeners = new Set()

/** Invalidation only; listeners can read a fresh snapshot for this exact Agent.
 * @param {TaskListener} listener */
export function onTaskExecutionChanged(listener) {
  const entry = { listener }
  taskListeners.add(entry)
  return () => { taskListeners.delete(entry) }
}

/** @param {any} agent */
export function emitTaskExecutionChanged(agent) {
  for (const { listener } of [...taskListeners]) {
    try { listener(agent) } catch { /* Observers never own execution. */ }
  }
}
export function clearStatusBridge() {
  probes.clear()
  supervisionListeners.clear()
  questionListeners.clear()
  taskListeners.clear()
}
