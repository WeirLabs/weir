// Cancellation releases the waiter, not capacity for still-running adapters.
let outstanding = 0

// One clock for the whole optional operation, including queued work.
export function budget(timeoutMs, parent) {
  const ms = Number.isFinite(timeoutMs) ? Math.max(0, Math.min(timeoutMs, 5000)) : 1500
  const deadline = performance.now() + ms
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  const expire = () => controller.abort(new DOMException('Deadline exceeded', 'TimeoutError'))
  const timer = setTimeout(expire, Math.ceil(ms))
  function remaining() {
    const left = deadline - performance.now()
    if (left <= 0) expire()
    signal.throwIfAborted()
    return left
  }
  async function wait(start) {
    remaining()
    if (outstanding >= 32) throw new Error('busy')
    outstanding++
    const stopped = Promise.withResolvers()
    const abort = () => stopped.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      const value = await Promise.race([stopped.promise, Promise.resolve().then(() => {
        remaining()
        return start()
      }).finally(() => { outstanding-- })])
      remaining()
      return value
    } finally { signal.removeEventListener('abort', abort) }
  }
  return { signal, remaining, wait, close: () => clearTimeout(timer), cancel: () => controller.abort() }
}
