// A refresh can still accept subscribers until its first lease is validated.
// Never admit another subscriber once payload sampling has begun.
const active = new Set()

// Invalidation is only a scheduling hint. It never authorizes reuse of a
// sampled payload. Keep it on live rounds, not in a growing Profile cache.
export function invalidatePathObservations(profile) {
  for (const task of active) {
    if (task.finalProfile?.home === profile.home && task.finalProfile?.name === profile.name) task.invalidated = true
  }
}

export function observationRounds(dependencies, unavailable, capture) {
  const pending = new Map()
  // A stalled first observation leaves room for one independent refresh.
  // Once sampling starts, keep later callers together behind that sample.
  function dispatch(key) {
    const next = pending.get(key)
    if (!next || next.started) return
    const running = [...active].filter(item => item.scope === pending && item.key === key && item.started)
    // One recovery attempt after both original waits expired. Early
    // cancellation alone cannot open it; all stragglers still count in active.
    if (running.length >= 3 || (running.length === 2 && running.some(item => item.deadline > next.admitted))) return
    if (running.some(item => item.sampled && !item.invalidated && item.deadline > performance.now())) return
    if (!running.length) pending.delete(key)
    next.start()
  }
  return async function run(id, method, signal, work) {
    if (typeof id !== 'string' || !id.length || id.length > 512 || !id.trim() || /[\0\r\n]/.test(id)
      || signal?.aborted || dependencies.signal?.aborted) throw unavailable()
    const admitted = performance.now()
    const deadline = admitted + 5000
    const admission = capture(id)
    const key = `${method}:${id}`
    let task = method && pending.get(key)
    if (task?.started && !admission.matches(task.admission)) task = null
    if (!task) {
      if (active.size >= 24 || [...active].filter(item => item.id === id).length >= 8) throw unavailable()
      const subscribers = new Set()
      const controller = new AbortController()
      let until = deadline
      const abort = () => controller.abort(unavailable())
      let timer = setTimeout(abort, Math.ceil(until - performance.now()))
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
      // The projected preset is only known after observation. Compare it to
      // each caller's admission snapshot before touching the payload.
      const authorize = first => {
        if (pending.get(key) === task) pending.delete(key)
        task.sampled = true
        for (const listener of subscribers) {
          try { listener.validate(first) } catch (error) {
            subscribers.delete(listener)
            listener.reject(error)
          }
        }
        if (!subscribers.size) abort()
        check()
      }
      // While the file itself is in flight there is no spare I/O lane.
      // A published change during the final lease can bypass that wait.
      const finalizing = profile => { task.finalProfile = profile }
      const round = { signal: controller.signal, until, check, authorize, finalizing, wait, suspend, resume, interrupted: undefined }
      const cleanup = () => {
        clearTimeout(timer)
        dependencies.signal?.removeEventListener('abort', abort)
      }
      dependencies.signal?.addEventListener('abort', abort, { once: true })
      controller.signal.addEventListener('abort', () => {
        cleanup()
        if (pending.get(key) === task) {
          pending.delete(key)
          if (!task.started) active.delete(task)
        }
        for (const listener of subscribers) {
          if (round.interrupted) listener.resolve(round.interrupted)
          else listener.reject(unavailable())
        }
        subscribers.clear()
        if (method && task.started) queueMicrotask(() => dispatch(key))
      }, { once: true })
      task = { id, subscribers, controller, scope: pending, key, admission, admitted, deadline, started: false }
      active.add(task)
      task.start = async () => {
        task.started = true
        try {
          check()
          const result = await work(round)
          check()
          for (const listener of subscribers) listener.resolve(result)
        } catch (cause) {
          for (const listener of subscribers) listener.reject(cause)
        } finally {
          cleanup()
          if (pending.get(key) === task) pending.delete(key)
          if (draining.size) await Promise.allSettled(draining)
          active.delete(task)
          if (method) dispatch(key)
        }
      }
      if (method) pending.set(key, task)
      else queueMicrotask(task.start)
    }
    const { subscribers, controller } = task
    if (controller.signal.aborted) throw unavailable()
    if (subscribers.size >= 32) {
      if (!method || ![...active].some(item => item.scope === pending && item.key === key && item.started)) throw unavailable()
      const oldest = subscribers.values().next().value
      subscribers.delete(oldest)
      oldest.reject(unavailable())
    }
    const listener = Promise.withResolvers()
    listener.validate = admission.validate
    subscribers.add(listener)
    if (method && !task.started && !task.scheduled) {
      task.scheduled = true
      queueMicrotask(() => { task.scheduled = false; dispatch(key) })
    }
    const cancel = () => {
      if (!subscribers.has(listener)) return
      if (subscribers.size === 1) return controller.abort(unavailable())
      subscribers.delete(listener)
      listener.reject(unavailable())
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try { return await listener.promise }
    finally { signal?.removeEventListener('abort', cancel) }
  }
}
