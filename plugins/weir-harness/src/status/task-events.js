/** @typedef {(agent: any) => void} TaskListener */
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

export function clearTaskListeners() {
  taskListeners.clear()
}
