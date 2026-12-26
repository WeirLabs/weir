// Keep charging abandoned reads until actual settlement, including across reloads.
const poolsKey = Symbol.for('weir.status.detail.pools.v1')
const pools = globalThis[poolsKey] ??= new Map()

export const detailBudget = 1000

/** @param {string} kind @param {object} owner @param {any} target
 * @param {(signal: AbortSignal) => unknown} read @returns {Promise<any>} */
export function subscribeDetail(kind, owner, target, read) {
  const { sessionId, session, agent, presetId, mount, signal, deadline = performance.now() + detailBudget } = target
  if (signal?.aborted || performance.now() >= deadline) return Promise.resolve(null)
  const pool = pools.get(kind) ?? new Set()
  pools.set(kind, pool)
  for (const flight of pool) {
    if (flight.owner === owner && flight.sessionId === sessionId && flight.session === session && flight.agent === agent &&
        flight.presetId === presetId && flight.mount === mount) {
      return flight.join(signal)
    }
  }
  if (pool.size >= 32) return Promise.resolve(null)

  const controller = new AbortController()
  const listeners = new Set()
  let done = false
  function finish(value) {
    if (done) return
    done = true
    clearTimeout(timer)
    for (const listener of listeners) listener(value)
  }
  function cancel() {
    if (done) return
    finish(null)
    controller.abort()
  }
  function join(subscriber) {
    if (done || listeners.size >= 32 || performance.now() >= deadline) return Promise.resolve(null)
    return new Promise(resolve => {
      const deliver = value => {
        listeners.delete(deliver)
        subscriber?.removeEventListener('abort', leave)
        resolve(value)
      }
      const leave = () => {
        deliver(null)
        if (!listeners.size) cancel()
      }
      listeners.add(deliver)
      subscriber?.addEventListener('abort', leave, { once: true })
    })
  }
  const flight = { owner, sessionId, session, agent, presetId, mount, join, cancel }
  pool.add(flight)
  const timer = setTimeout(cancel, Math.ceil(deadline - performance.now()))
  const result = join(signal)
  async function run() {
    try {
      const value = await read(controller.signal)
      finish(performance.now() < deadline ? value : null)
    } catch { finish(null) }
    finally { pool.delete(flight) }
  }
  void run()
  return result
}

export function retireDetail(kind, owner) {
  for (const flight of pools.get(kind) ?? []) if (flight.owner === owner) flight.cancel()
}
