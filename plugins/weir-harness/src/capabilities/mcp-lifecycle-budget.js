// A deadline ends the caller's wait, not the underlying work. Keep the slot
// until the outer operation AND any shorter-lived stage's raw promise settle.
export const WIDTH = 4
const shared = new Set()
const reads = new Set()
const cleanup = new Set()

export function createLifecycleBudget(serialize) {
  const live = new Map()
  const counts = new Map()
  function run(identity, deadline, work, unavailable, pool = shared) {
    const count = counts.get(pool) ?? 0
    if (live.has(identity) || count >= WIDTH || pool.size >= WIDTH * 2 || performance.now() >= deadline) {
      return Promise.resolve(unavailable())
    }
    const controller = new AbortController()
    live.set(identity, controller)
    counts.set(pool, count + 1)
    pool.add(controller)
    let remaining = 0
    function release() {
      if (--remaining === 0) {
        live.delete(identity)
        counts.set(pool, counts.get(pool) - 1)
        pool.delete(controller)
      }
    }
    function track(value) {
      remaining++
      Promise.resolve(value).then(release, release)
      return value
    }
    function current() {
      if (performance.now() >= deadline) controller.abort()
      return !controller.signal.aborted
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => controller.abort(), Math.ceil(deadline - performance.now()))
      const abort = () => {
        clearTimeout(timer)
        try { resolve(unavailable()) } catch (cause) { reject(cause) }
      }
      controller.signal.addEventListener('abort', abort, { once: true })
      const done = () => {
        clearTimeout(timer)
        controller.signal.removeEventListener('abort', abort)
      }
      track(Promise.resolve().then(() => work({ current, track, signal: controller.signal })))
        .then(value => { done(); resolve(value) }, cause => { done(); reject(cause) })
    })
  }
  // A FIFO predecessor can itself be blocked. Keep at most one pending
  // lifecycle intent per identity, even after its caller stops waiting.
  const waiting = new Map()
  function enqueue(identity, deadline, work) {
    const unavailable = { status: 'cleanup-unknown', identity }
    if (waiting.has(identity) || waiting.size >= WIDTH) {
      return Promise.resolve(unavailable)
    }
    return new Promise((resolve, reject) => {
      let expired = false
      const cancel = () => { expired = true; clearTimeout(timer); resolve(unavailable) }
      const timer = setTimeout(cancel, Math.ceil(deadline - performance.now()))
      waiting.set(identity, cancel)
      serialize(identity, () => {
        waiting.delete(identity)
        clearTimeout(timer)
        return expired ? unavailable : work()
      }).then(resolve, reject)
    })
  }
  function cancel() {
    for (const stop of waiting.values()) stop()
    for (const controller of live.values()) controller.abort()
  }
  // Capacity separate from mounts: even four stuck clients must not starve
  // list(). Never reuse this snapshot for registry CAS or strict readback.
  let reading = null
  function inventory(deadline, read) {
    if (!reading) {
      const unavailable = () => ({ kind: 'unavailable' })
      reading = run(null, deadline, read, unavailable, reads).catch(unavailable)
      reading.then(() => { reading = null })
    }
    return reading
  }
  const remove = (identity, deadline, work, unavailable) => run(identity, deadline, work, unavailable, cleanup)
  return { run, remove, cancel, enqueue, inventory, busy: identity => live.has(identity) }
}
