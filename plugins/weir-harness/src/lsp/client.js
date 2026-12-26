// Minimal self-built LSP client: JSON-RPC 2.0 with Content-Length framing
// over stdio pipes. Zero dependencies — the desktop host cannot resolve bare
// npm specifiers from a link bundle (S14), and the required surface is small
// (initialize handshake, four request methods, notifications).

/**
 * Create one LSP protocol endpoint over a spawned process's stdio.
 * @param {object} deps
 * @param {import('node:stream').Writable} deps.stdin - server process stdin
 * @param {import('node:stream').Readable} deps.stdout - server process stdout
 * @param {(method: string, params: any, bytes: number) => void} [deps.onNotification]
 * @param {() => void} [deps.onClose]
 * @param {number} [deps.timeoutMs] - per-request timeout (default 15000)
 */
export function createLspClient({ stdin, stdout, onNotification, onClose, timeoutMs = 15_000 }) {
  const maxFrame = 2 * 1024 * 1024
  const maxHeader = 8192
  let partial
  let failure
  let nextId = 1
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, clear: () => void }>} */
  const pending = new Map()
  const maxBuffer = 4 * 1024 * 1024
  // Grow geometrically; retaining a slice never retains a server-owned chunk.
  let storage = Buffer.alloc(maxHeader)
  let buffer = storage.subarray(0, 0)

  function rejectPending(error = new Error('lsp: stdin closed')) {
    if (failure) return
    failure = error
    clearImmediate(scheduled)
    clearTimeout(partial)
    storage = buffer = Buffer.alloc(0)
    for (const entry of pending.values()) {
      entry.clear()
      entry.reject(error)
    }
    pending.clear()
    onClose?.()
  }

  // The server can close its pipe after write() returns, even on the final exit notification.
  stdin.on?.('error', rejectPending)
  stdin.on?.('close', () => rejectPending())

  let ended = false
  let scheduled
  function eof() {
    ended = true
    if (!scheduled) rejectPending(new Error('lsp: stdout closed'))
  }
  stdout.on('error', rejectPending)
  stdout.on('end', eof)
  stdout.on('close', eof)
  stdout.on('data', (chunk) => {
    if (failure) return
    const size = buffer.length + chunk.length
    if (size > maxBuffer) return rejectPending(new Error('lsp: buffer limit'))
    let offset = buffer.byteOffset - storage.byteOffset
    if (offset + size > storage.length) {
      const next = Buffer.allocUnsafe(Math.min(maxBuffer, Math.max(size, storage.length * 2)))
      buffer.copy(next)
      storage = next
      offset = 0
    }
    storage.set(chunk, offset + buffer.length)
    buffer = storage.subarray(offset, offset + size)
    if (!scheduled) scheduled = setImmediate(drainFrames)
  })

  function drainFrames() {
    scheduled = undefined
    try {
      parseBatch()
    } catch {
      rejectPending(new Error('lsp: invalid server message'))
    }
    if (ended && !scheduled) eof()
    if (!scheduled && buffer.length && !partial) {
      partial = setTimeout(() => rejectPending(new Error('lsp: frame timed out')), timeoutMs)
      partial.unref?.()
    }
  }

  function parseBatch() {
    // Start at most 64 frames per turn; one whole frame may cross the byte threshold.
    const start = buffer.length
    for (let i = 0; i < 64 && start - buffer.length < 262144; i++) {
      const headerEnd = buffer.subarray(0, maxHeader).indexOf('\r\n\r\n')
      if (headerEnd < 0 && buffer.length >= maxHeader) return rejectPending(new Error('lsp: header limit'))
      if (headerEnd === -1) return
      const header = buffer.slice(0, headerEnd).toString('utf8')
      const lines = header.split('\r\n')
      const lengths = lines.filter(line => /^content-length:/i.test(line))
      const match = /^content-length:[ \t]*(\d+)[ \t]*$/i.exec(lengths[0])
      if (!match || lengths.length !== 1 || lines.some(line => !/^[\w-]+:[\t -~]*$/.test(line))) {
        return rejectPending(new Error('lsp: invalid header'))
      }
      const length = Number.parseInt(match[1], 10)
      if (!length || length > maxFrame) return rejectPending(new Error('lsp: frame limit'))
      if (buffer.length < headerEnd + 4 + length) return
      clearTimeout(partial)
      partial = undefined
      const body = buffer.slice(headerEnd + 4, headerEnd + 4 + length)
      buffer = buffer.slice(headerEnd + 4 + length)
      let message
      try {
        message = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(body))
      } catch {
        return rejectPending(new Error('lsp: invalid JSON'))
      }
      routeMessage(message, length)
    }
    if (buffer.length && !scheduled) scheduled = setImmediate(drainFrames)
  }

  function routeMessage(message, length) {
    const invalid = () => rejectPending(new Error('lsp: invalid RPC'))
    if (message?.jsonrpc !== '2.0') return invalid()
    if (message.id !== undefined && typeof message.id !== 'string' && !Number.isSafeInteger(message.id)) return invalid()
    if ('result' in message || 'error' in message) {
      if (message.id === undefined || 'method' in message || ('result' in message && 'error' in message)) return invalid()
      if ('error' in message && (!Number.isInteger(message.error?.code) || typeof message.error?.message !== 'string')) return invalid()
      const entry = pending.get(message.id)
      if (!entry) return
      entry.clear()
      if (message.error) {
        entry.reject(new Error(`LSP ${message.error.code ?? ''} ${message.error.message ?? 'request failed'}`.trim()))
      } else {
        entry.resolve(message.result)
      }
      return
    }
    if (typeof message.method !== 'string') return invalid()
    if (message.id !== undefined) {
      // Server→client request: we support none of them; answer null so the
      // server never stalls on us (e.g. workspace/configuration).
      send({ jsonrpc: '2.0', id: message.id, result: null })
    } else {
      const delivered = onNotification?.(message.method, message.params, length)
      Promise.resolve(delivered).catch(() => rejectPending(new Error('lsp: notification failed')))
    }
  }

  function send(message) {
    if (failure) return
    try {
      write(message)
    } catch {
      rejectPending(new Error('lsp: write failed'))
    }
  }

  function write(message) {
    if (stdin.destroyed || stdin.writableEnded) return rejectPending()
    const body = JSON.stringify(message)
    const length = Buffer.byteLength(body)
    const header = `Content-Length: ${length}\r\n\r\n`
    if (length > maxFrame || stdin.writableLength + length + header.length > maxBuffer) {
      return rejectPending(new Error('lsp: write limit'))
    }
    stdin.write(header + body, error => {
      if (error) rejectPending(error)
    })
  }

  /** One JSON-RPC request with timeout. */
  function request(method, params, { limit = timeoutMs, signal = undefined } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (failure) return Promise.reject(failure)
    if (pending.size >= 64) return Promise.reject(new Error('lsp: busy'))
    const id = nextId++
    return new Promise((resolvePromise, rejectPromise) => {
      const abort = () => {
        clear()
        rejectPromise(signal.reason)
      }
      const clear = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        pending.delete(id)
      }
      signal?.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => {
        clear()
        rejectPromise(new Error(`lsp: request '${method}' timed out after ${limit}ms`))
      }, limit)
      timer.unref?.()
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, clear })
      send({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** One JSON-RPC notification (fire-and-forget). */
  function notify(method, params) {
    send({ jsonrpc: '2.0', method, params })
  }

  return { request, notify, close: rejectPending }
}

/** The initialize handshake: initialize → initialized. */
export async function handshake(client, rootUri, clientInfo = { name: 'weir-lsp', version: '0.2.0' }) {
  const result = await client.request('initialize', {
    processId: null,
    rootUri,
    capabilities: {
      textDocument: {
        synchronization: { didSave: false, willSave: false, change: 1 /* Full */ },
        definition: {},
        references: {},
        documentSymbol: {},
        rename: {},
        publishDiagnostics: {},
      },
      workspace: {
        // v1 applies the plain `changes` form only; a server answering with
        // documentChanges is rejected explicitly at apply time.
        workspaceEdit: { documentChanges: false },
      },
    },
    clientInfo,
  })
  if (!result?.capabilities || typeof result.capabilities !== 'object' || Array.isArray(result.capabilities)) {
    throw new Error('lsp: invalid initialize response')
  }
  client.notify('initialized', {})
  return result.capabilities
}

/** Graceful shutdown: shutdown → exit, terminate on any failure. */
export async function shutdownClient(client, terminate) {
  try {
    await client.request('shutdown', undefined, { limit: 500 })
  } catch {
    // a dead or hung server gets terminated below anyway
  }
  try {
    client.notify('exit')
  } catch {
    // stdin already gone
  }
  client.close()
  terminate()
}
