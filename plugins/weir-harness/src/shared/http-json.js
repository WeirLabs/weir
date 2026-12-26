// DSH may already have buffered the body. Limit what the plugin copies and parses.

export function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const MAX_BYTES = 64 * 1024

async function readBody(request, signal) {
  if (!request.body) return {}
  const reader = request.body.getReader?.()
  const iterator = reader ? null : request.body[Symbol.asyncIterator]()
  function cancel() {
    try { Promise.resolve(reader ? reader.cancel() : iterator.return?.()).catch(() => {}) } catch { /* best effort */ }
  }
  signal.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let remaining = MAX_BYTES, text = ''
  try {
    for (let i = 0; i <= 256; i++) {
      const { done, value } = await (reader ? reader.read() : iterator.next())
      signal.throwIfAborted()
      if (done) return JSON.parse(text + decoder.decode())
      if (!(value instanceof Uint8Array)) throw new TypeError()
      remaining -= value.byteLength
      if (remaining < 0 || i === 256) throw new RangeError()
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    if (!signal.aborted) cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader?.releaseLock()
  }
}

// Keep charging non-cooperative readers/handlers until settlement, across remounts.
/** @type {Map<string, number>} */
const pending = new Map()
/** A single entry for buffered POST routes. @param {any} connection @param {string} namespace */
export function adminRoutes(connection, namespace) {
  const disposers = []
  const active = new Set()
  let closed = false
  const failure = (status, message) => jsonResponse({ ok: false, error: { code: `${namespace}/invalid`, message } }, status)
  return {
    /** @param {string} path @param {(body:any, signal:AbortSignal) => Promise<Response>} handler */
    post(path, handler, timeoutMs = 5000) {
      disposers.push(connection.fetch.register({ path, methods: ['POST'], requestBody: 'buffered',
        async fetch(request) {
          if (closed || request.signal?.aborted) return failure(409, 'Request cancelled')
          const count = pending.get(path) ?? 0
          if (count >= 16) return failure(503, 'Endpoint busy')
          pending.set(path, count + 1)
          const controller = new AbortController()
          const { signal } = controller
          const cancel = () => controller.abort()
          active.add(cancel)
          request.signal?.addEventListener('abort', cancel, { once: true })
          const started = performance.now()
          let budget = 1000
          let expired = false
          const expire = () => { expired = true; cancel() }
          let timer = setTimeout(expire, budget)
          ;/** @type {any} */ (timer).unref?.()
          let resolveStop
          const stopped = new Promise(resolve => { resolveStop = () => resolve(null) })
          signal.addEventListener('abort', resolveStop, { once: true })
          async function run() {
            let body
            try { body = await readBody(request, signal) } catch (error) {
              return error instanceof RangeError ? failure(413, 'Request too large') : failure(400, 'Invalid JSON')
            }
            if (performance.now() - started >= budget) expire()
            if (signal.aborted) return null
            clearTimeout(timer)
            budget = timeoutMs
            timer = setTimeout(expire, Math.max(0, budget - (performance.now() - started)))
            ;/** @type {any} */ (timer).unref?.()
            return handler(body, signal)
          }
          const work = run().catch(() => failure(500, 'Request failed')).finally(() => {
            pending.set(path, (pending.get(path) ?? 1) - 1)
          })
          try {
            const result = await Promise.race([work, stopped])
            if (performance.now() - started >= budget) expire()
            if (expired) return failure(408, 'Request timed out')
            if (signal.aborted) return failure(409, 'Request cancelled')
            return result
          } finally {
            clearTimeout(timer)
            signal.removeEventListener('abort', resolveStop)
            active.delete(cancel)
            request.signal?.removeEventListener('abort', cancel)
          }
        },
      }))
    },
    close() {
      closed = true
      for (const cancel of active) cancel()
      for (const dispose of disposers.splice(0)) if (typeof dispose === 'function') dispose()
    },
  }
}

// An injection may resolve after its owner has already stopped.
export function wireAdmin(ctx, services, register) {
  let closed = false, off
  ctx.inject?.(services, scope => {
    if (closed) return
    off?.()
    off = register(scope)
    return off
  })
  return () => {
    closed = true
    off?.()
  }
}
