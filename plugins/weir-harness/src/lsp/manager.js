// LSP server lifecycle manager: one server per (workspace, language family),
// lazy start, full-document sync, idle shutdown, per-session holder refcounts.
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createLspClient, handshake, shutdownClient } from './client.js'
import { familyForLanguageId } from './registry.js'
import { check } from '../process/deadline.js'
import { childEnvironment, spawnArgv, resolveExecutable } from '../process/index.js'
import { pathToUri } from './uri.js'

export const LSP_DEFAULTS = {
  idleMs: 600_000,
  requestTimeoutMs: 15_000,
  diagnosticsWaitMs: 2_000,
}

function validDiagnostic(item) {
  const { start, end } = item?.range ?? {}
  const coordinate = n => Number.isInteger(n) && n >= 0 && n <= 0x7fffffff
  return typeof item?.message === 'string' &&
    coordinate(start?.line) && coordinate(start?.character) &&
    coordinate(end?.line) && coordinate(end?.character) &&
    (start.line < end.line || (start.line === end.line && start.character <= end.character))
}

export function createLspManager({ subprocess, fs, registry, capacity = new Set(), reads = new Set(), options = {}, extraBinDirs }) {
  const opts = { ...LSP_DEFAULTS, ...options }
  let disposed = false
  let currentRegistry = registry
  /** @type {Map<string, object>} key `${cwd}:${family}` → server record */
  const servers = new Map()

  function reserve(family, cwd, sessionId) {
    if (disposed) throw new Error('lsp: closed')
    const key = `${cwd}:${family}`
    let record = servers.get(key)
    if (!record) {
      if (capacity.size >= 16) throw new Error('lsp: busy')
      record = { key, family, holders: new Set(), active: new Set(), diagnostics: new Map(), openDocs: new Map() }
      capacity.add(record)
      servers.set(key, record)
      record.startup = new AbortController()
      record.until = performance.now() + opts.requestTimeoutMs
      record.startTimer = setTimeout(() => retire(record, true, new Error('lsp: startup timed out')), opts.requestTimeoutMs)
      record.startTimer.unref?.()
      record.ready = start(record, cwd).catch(error => {
        if (!record.handle) capacity.delete(record)
        retire(record, true, error)
        throw error
      })
    }
    if (record.active.size >= 64 || (!record.holders.has(sessionId) && record.holders.size >= 128)) throw new Error('lsp: busy')
    record.holders.add(sessionId)
    return record
  }

  async function start(record, cwd) {
    const { family } = record
    const definition = currentRegistry[family]
    if (!definition) throw new Error(`lsp: no language server registered for '${family}'`)
    const budget = { until: record.until, signal: record.startup.signal }
    const command = await resolveExecutable(subprocess, definition.command, extraBinDirs, budget)
    if (record.closed) throw new Error('lsp: closed')
    if (!command) {
      throw new Error(`lsp: language server '${definition.command}' not found on PATH — install it first: ${definition.installHint}`)
    }
    const argv = await spawnArgv(command, definition.args, process.platform, budget)
    const env = await childEnvironment(process.env, process.platform, budget)
    check(record.until, budget.signal)
    if (record.closed) throw new Error('lsp: closed')
    const handle = subprocess.spawn({
      argv,
      cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 1_000,
      env,
    })
    record.handle = handle
    const exited = () => {
      capacity.delete(record)
      record.exited = true
      retire(record)
    }
    handle.done.then(exited, exited)
    const failed = () => retire(record, true)
    handle.stderr?.on('error', failed)
    handle.stderr?.resume()
    record.client = createLspClient({
      onClose: failed,
      stdin: handle.stdin,
      stdout: handle.stdout,
      timeoutMs: opts.requestTimeoutMs,
      onNotification(method, params, bytes) {
        if (method !== 'textDocument/publishDiagnostics' || record.closed) return
        const { uri, diagnostics } = params ?? {}
        const total = (record.bytes ?? 0) + bytes - (record.diagnostics.get(uri)?.bytes ?? 0)
        if (typeof uri !== 'string' || !Array.isArray(diagnostics) || diagnostics.length > 512 ||
            bytes > 262144 || total > 2097152 || (!record.diagnostics.has(uri) && record.diagnostics.size >= 128) ||
            !diagnostics.every(validDiagnostic)) {
          retire(record, true, new Error('lsp: invalid diagnostics or diagnostic limit'))
          return
        }
        record.bytes = total
        record.diagnostics.set(uri, { diagnostics, bytes })
      },
    })
    record.capabilities = await handshake(record.client, pathToUri(cwd))
    clearTimeout(record.startTimer)
  }

  function retire(record, broken = false, reason = new Error('lsp: closed')) {
    if (record.closed) return
    record.closed = true
    record.startup.abort(reason)
    clearTimeout(record.startTimer)
    clearTimeout(record.idleTimer)
    if (servers.get(record.key) === record) servers.delete(record.key)
    for (const op of record.active) op.controller.abort(reason)
    record.diagnostics.clear()
    record.openDocs.clear()
    record.holders.clear()
    const terminate = () => {
      const handle = record.handle
      if (!handle) return
      for (const pipe of [handle.stdin, handle.stdout, handle.stderr]) {
        try { pipe?.destroy?.() } catch { /* still attempt termination */ }
      }
      if (record.exited) return
      try { Promise.resolve(record.handle?.terminate()).catch(() => {}) } catch { /* already gone */ }
    }
    if (broken || record.exited || !record.capabilities) {
      record.client?.close()
      terminate()
      return
    }
    if (record.client) return shutdownClient(record.client, terminate)
  }

  async function syncDocument(record, target, languageId, signal) {
    const uri = pathToUri(target.processPath ?? target.displayPath)
    if (reads.size >= 64) throw new Error('lsp: busy')
    const slot = {}
    reads.add(slot)
    let text
    try {
      text = await fs.readText(target, signal)
    } finally {
      reads.delete(slot)
    }
    signal.throwIfAborted()
    if (Buffer.byteLength(uri) > 8192 || Buffer.byteLength(text) > 2 ** 21 ||
        (!record.openDocs.has(uri) && record.openDocs.size >= 256)) throw new Error('lsp: document limit')
    const version = (record.openDocs.get(uri)?.version ?? 0) + 1
    if (record.openDocs.has(uri)) {
      record.client.notify('textDocument/didChange', {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      })
    } else {
      record.client.notify('textDocument/didOpen', {
        textDocument: { uri, languageId, version, text },
      })
    }
    record.openDocs.set(uri, { version })
    return uri
  }

  async function operate(languageId, cwd, sessionId, signal, action) {
    signal?.throwIfAborted()
    const family = familyForLanguageId(languageId)
    if (!family) throw new Error(`lsp: no language server family for '${languageId}'`)
    const record = reserve(family, cwd, sessionId)
    clearTimeout(record.idleTimer)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('lsp: operation timed out')), opts.requestTimeoutMs)
    timer.unref?.()
    const op = { sessionId, controller }
    record.active.add(op)
    const abort = () => controller.abort(signal.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const cancelled = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    try {
      await Promise.race([record.ready, cancelled])
      controller.signal.throwIfAborted()
      return await Promise.race([action(record, controller.signal), cancelled])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      record.active.delete(op)
      if (!record.closed && !record.active.size) {
        if (!record.capabilities) retire(record)
        else {
          record.idleTimer = setTimeout(() => retire(record), opts.idleMs)
          record.idleTimer.unref?.()
        }
      }
    }
  }

  function requestOn(languageId, cwd, target, sessionId, method, paramsOf, signal) {
    return operate(languageId, cwd, sessionId, signal, async (record, current) => {
      const uri = await syncDocument(record, target, languageId, current)
      current.throwIfAborted()
      return record.client.request(method, paramsOf(uri), { signal: current, limit: opts.requestTimeoutMs })
    })
  }

  function diagnosticsFor(languageId, cwd, target, sessionId, signal) {
    return operate(languageId, cwd, sessionId, signal, async (record, current) => {
      const uri = await syncDocument(record, target, languageId, current)
      current.throwIfAborted()
      if (!record.diagnostics.has(uri)) await delay(opts.diagnosticsWaitMs, undefined, { signal: current })
      return { uri, diagnostics: record.diagnostics.get(uri)?.diagnostics ?? [] }
    })
  }

  function capabilitiesOf(languageId, cwd, sessionId, signal) {
    return operate(languageId, cwd, sessionId, signal, record => record.capabilities)
  }

  /** Release every server hold of one session; empty servers shut down. */
  async function releaseSession(sessionId) {
    const closing = []
    for (const record of [...servers.values()]) {
      if (!record.holders.delete(sessionId)) continue
      for (const op of record.active) {
        if (op.sessionId === sessionId) op.controller.abort(new Error('lsp: closed'))
      }
      if (record.holders.size === 0) closing.push(retire(record))
    }
    await Promise.all(closing)
  }

  /** Terminate all servers (plugin unload). */
  async function dispose() {
    disposed = true
    await Promise.all([...servers.values()].map(record => retire(record)))
  }

  /** Merge tuning values in place: new values apply to later operations and new servers. */
  function setOptions(partial = {}) {
    Object.assign(opts, partial)
  }

  /** Swap the server registry in place: later operations resolve from it. */
  function setRegistry(next) {
    const previous = currentRegistry
    currentRegistry = next
    for (const record of [...servers.values()]) {
      if (!isDeepStrictEqual(previous[record.family], next[record.family])) retire(record)
    }
  }

  return { requestOn, diagnosticsFor, capabilitiesOf, releaseSession, dispose, setOptions, setRegistry }
}
