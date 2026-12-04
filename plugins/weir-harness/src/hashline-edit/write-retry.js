// Retry policy adapted from dsh-tool-plus (atomic-write-retry.ts, MIT).

const CONTENTION = /ReplaceFileW EIO \(Win32 (?:1175|32)\)/
const TERMINAL_MESSAGE = /ReplaceFileW EIO \(Win32 (?:1176|1177)\)|\b(?:FS_STALE_VERSION|FS_SANDBOX_DENIED|EACCES|EPERM)\b|file access denied under|permission denied|lease (?:conflict|broker refused acquire: held)/i
const TERMINAL_CODES = new Set(['FS_STALE_VERSION', 'FS_SANDBOX_DENIED', 'held', 'EACCES', 'EPERM'])

/** @param {unknown} error */
export function isReplaceFileContention(error) {
  const seen = new Set()
  let matched = false
  while (error != null && !seen.has(error)) {
    seen.add(error)
    const entry = /** @type {{ message?: string, code?: string, cause?: unknown }} */ (error)
    const message = typeof error === 'string' ? error : entry.message ?? ''
    if ((entry.code && TERMINAL_CODES.has(entry.code)) || TERMINAL_MESSAGE.test(message)) return false
    matched ||= CONTENTION.test(message)
    error = entry.cause
  }
  return matched
}

/** @typedef {(ms: number, signal?: AbortSignal) => void | Promise<void>} Sleep */
/** @typedef {{ retries?: number, backoffMs?: readonly number[], sleep?: Sleep }} WriteRetryOptions */

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @param {Sleep} [sleep]
 * @returns {Promise<void>}
 */
function wait(ms, signal, sleep) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    const abort = () => { cleanup(); reject(signal?.reason) }
    const done = () => { cleanup(); resolve() }
    signal?.addEventListener('abort', abort, { once: true })
    if (sleep) {
      Promise.resolve().then(() => {
        signal?.throwIfAborted()
        return sleep(ms, signal)
      }).then(done, (error) => { cleanup(); reject(error) })
    } else {
      timer = setTimeout(done, ms)
    }
  })
}

/**
 * Retry a write with the same intent, never reacquiring its lease.
 * @template T
 * @param {() => T | Promise<T>} fn
 * @param {WriteRetryOptions & { signal?: AbortSignal, isRetryable: (error: unknown) => boolean }} options
 * @returns {Promise<T>}
 */
export async function writeWithRetry(fn, { retries = 3, signal, isRetryable, sleep, backoffMs = [50, 150, 400] }) {
  let delay = 50
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await fn()
    } catch (error) {
      if (attempt >= retries || !isRetryable(error)) throw error
      delay = Math.min(backoffMs[attempt] ?? (attempt === 0 ? delay : delay * 2), 1000)
      await wait(delay, signal, sleep)
    }
  }
}
