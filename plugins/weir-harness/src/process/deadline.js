export const timeout = () => Object.assign(new Error('Command timed out; check current status'), { code: 'TIMEOUT' })

export function check(until, signal) {
  signal?.throwIfAborted()
  if (!Number.isFinite(until) || performance.now() >= until) throw timeout()
}

// Abort a cooperative service. An uncooperative call retains its slot until
// settlement, even after the caller has gone. Never await cleanup on timeout.
export function limited(pool, until, signal, work) {
  check(until, signal)
  if (pool.active >= pool.max) throw new Error('Command service busy')
  pool.active++
  const controller = new AbortController()
  const stop = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', stop, { once: true })
  const result = Promise.withResolvers()
  const timer = setTimeout(() => controller.abort(timeout()), Math.ceil(until - performance.now()))
  if (until - performance.now() > 5000) timer.unref?.()
  function cleanup() {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
  controller.signal.addEventListener('abort', () => {
    cleanup()
    result.reject(controller.signal.reason)
  }, { once: true })
  async function execute() {
    try {
      const value = await work(controller.signal)
      check(until, controller.signal)
      result.resolve(value)
    } catch (error) {
      result.reject(error)
    } finally {
      pool.active--
      cleanup()
    }
  }
  void execute()
  return result.promise
}
