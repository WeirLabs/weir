// Only coalesce callers before sampling any authority or payload. A refresh
// after sampling can never borrow an earlier observation or its result.
const active = new Set()

export function observationRounds(dependencies, unavailable) {
  const pending = new Map()
  return async function run(id, method, signal, work) {
    if (typeof id !== 'string' || !id.length || id.length > 512 || !id.trim() || /[\0\r\n]/.test(id)
      || signal?.aborted || dependencies.signal?.aborted) throw unavailable()
    const key = `${method}:${id}`
    let task = method && pending.get(key)
    if (!task) {
      if (active.size >= 24 || [...active].filter(item => item.id === id).length >= 8) throw unavailable()
      const subscribers = new Set()
      const controller = new AbortController()
      let until = performance.now() + 5000
      const abort = () => controller.abort(unavailable())
      let timer = setTimeout(abort, 5000)
      timer.unref?.()
      const check = () => {
        if (performance.now() >= until) abort()
        controller.signal.throwIfAborted()
      }
      // Detach a lock holder from a cancelled Host observation, but keep its
      // capacity charged until the real observation (including disposal) ends.
      const draining = new Set()
      const wait = async promise => {
        draining.add(promise)
        const stopped = Promise.withResolvers()
        const stop = () => stopped.reject(unavailable())
        controller.signal.addEventListener('abort', stop, { once: true })
        if (controller.signal.aborted) stop()
        try { return await Promise.race([promise, stopped.promise]) }
        finally { controller.signal.removeEventListener('abort', stop) }
      }
      // Explicit MCP work owns its own limits. Only exclude time outside
      // ownership observations; a later check spends the same remainder.
      let remaining = 0
      const suspend = () => {
        check()
        remaining = until - performance.now()
        until = Infinity
        clearTimeout(timer)
      }
      const resume = () => {
        if (until === Infinity) {
          until = performance.now() + remaining
          timer = setTimeout(abort, Math.ceil(remaining))
          timer.unref?.()
        }
        check()
      }
      const round = { signal: controller.signal, until, check, wait, suspend, resume, interrupted: undefined }
      const cleanup = () => {
        clearTimeout(timer)
        dependencies.signal?.removeEventListener('abort', abort)
      }
      dependencies.signal?.addEventListener('abort', abort, { once: true })
      controller.signal.addEventListener('abort', () => {
        cleanup()
        for (const listener of subscribers) {
          if (round.interrupted) listener.resolve(round.interrupted)
          else listener.reject(unavailable())
        }
        subscribers.clear()
      }, { once: true })
      task = { id, subscribers, controller }
      active.add(task)
      if (method) pending.set(key, task)
      queueMicrotask(async () => {
        if (method) pending.delete(key)
        try {
          check()
          const result = await work(round)
          check()
          for (const listener of subscribers) listener.resolve(result)
        } catch (cause) {
          for (const listener of subscribers) listener.reject(cause)
        } finally {
          cleanup()
          if (draining.size) await Promise.allSettled(draining)
          active.delete(task)
        }
      })
    }
    const { subscribers, controller } = task
    if (subscribers.size >= 32 || controller.signal.aborted) throw unavailable()
    const listener = Promise.withResolvers()
    subscribers.add(listener)
    const cancel = () => {
      if (subscribers.size === 1) return controller.abort(unavailable())
      subscribers.delete(listener)
      listener.reject(unavailable())
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try { return await listener.promise }
    finally { signal?.removeEventListener('abort', cancel) }
  }
}
