// The settings row owns one versioned read for both presets. A patch replaces
// a whole row, so defaults come from the package file, not row configuration.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pools } from '../background/scheduler.js'
import { encode, frames } from '../background/frame.js'
import { exact } from '../background/validation.js'
import { DEFAULT_TABLES } from './robash-guard-core.js'
import { WHITELIST_KEYS, validPath, validTables } from './whitelist-contract.js'

export { WHITELIST_KEYS }
export const FALLBACK_TABLES = Object.freeze(Object.fromEntries(
  WHITELIST_KEYS.map(key => [key, Object.freeze([...DEFAULT_TABLES[key]])]),
))
export const DEFAULT_WHITELIST_PATH = fileURLToPath(new URL('../../whitelist-defaults.json', import.meta.url))
const entry = fileURLToPath(new URL('./whitelist-entry.js', import.meta.url))

// Reuse the bounded probe scheduler, but not a general file-read operation.
// Each settings mount has its own process affinity, invalidated on disposal.
function start(_lane, exited) {
  const child = spawn(process.execPath, [entry], {
    env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], windowsHide: true,
  })
  const stopped = Promise.withResolvers()
  let reply, id = 0, dead = false, idle
  function retire() {
    dead = true
    clearTimeout(idle)
    for (const pipe of child.stdio) pipe?.destroy()
    const receive = reply
    reply = undefined
    receive?.({ ok: false })
  }
  function stop() {
    if (dead) return
    retire()
    try { child.kill('SIGKILL') } catch { /* Only exit confirms retirement. */ }
  }
  function ended() {
    retire()
    exited(unit)
    stopped.resolve(undefined)
  }
  const unit = {
    get dead() { return dead }, stop, stopped: stopped.promise,
    send({ path }, receive) {
      clearTimeout(idle)
      reply = receive
      try { child.stdin.write(encode({ path, id: ++id })) } catch { stop() }
    },
  }
  child.on('error', stop).once('exit', ended).once('close', () => { if (!child.pid) ended() })
  for (const pipe of child.stdio) pipe?.on('error', stop).on('close', stop).unref()
  child.unref()
  frames(child.stdout, result => {
    if (!reply || !exact(result, ['id', 'tables']) || result.id !== id ||
      (result.tables !== null && !validTables(result.tables))) return stop()
    const receive = reply
    reply = undefined
    idle = setTimeout(stop, 500)
    idle.unref?.()
    receive({ ok: true, value: result.tables })
  }, stop)
  return unit
}

function snapshot(parsed, logger) {
  const tables = {}, source = {}, defective = []
  for (const key of WHITELIST_KEYS) {
    const table = parsed?.[key]
    if (!table) defective.push(key)
    tables[key] = table ? Object.freeze(table) : FALLBACK_TABLES[key]
    source[key] = table ? 'file' : 'fallback'
  }
  if (defective.length) {
    try {
      const logged = logger?.warn?.(`weir: unavailable or invalid whitelist defaults (${defective.join(', ')}); affected tables fall back to the built-in lists. Fix the file and reload.`)
      if (logged?.then) void Promise.resolve(logged).catch(() => {})
    } catch { /* Logging cannot affect authorization. */ }
  }
  return Object.freeze({ tables: Object.freeze(tables), source: Object.freeze(source) })
}

export function createWhitelistDefaults(logger) {
  const owner = {}
  let generation = 0, closed = false, current
  return {
    refresh(path, isCurrent, publish) {
      if (closed) return
      // A cancelled read cannot authorize another generation, even A → B → A.
      current?.abort()
      const controller = current = new AbortController()
      const check = () => !closed && controller === current && isCurrent()
      const deadline = performance.now() + 5000
      const request = { start, profile: owner, owner, check, target: owner, generation: ++generation, message: { path } }
      const result = validPath(path) ? pools.probe.submit(request, { signal: controller.signal, deadline }) : null
      void Promise.resolve(result).then(reply => {
        if (!check()) return
        const value = snapshot(reply?.ok && performance.now() < deadline ? reply.value : null, logger)
        if (check()) publish(value)
      }).catch(() => { /* An unreadable live configuration stays closed. */ })
    },
    close() {
      closed = true
      const pending = pools.probe.release(owner)
      return new Promise(resolve => {
        const timer = setTimeout(resolve, 500)
        void Promise.all(pending).then(() => { clearTimeout(timer); resolve(undefined) })
      })
    },
  }
}
