// One fixed entry and one outstanding frame per process. A Git callback
// holding a lock never occupies a process slot. Reap idle helpers; after a
// timeout only confirmed exit frees capacity, including across bundle reloads.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { encode, frames } from '../background/frame.js'
import { validateLedger } from './ledger-schema.js'
import { exact, validRoot } from '../background/validation.js'
import { WorktreeError } from './errors.js'

const entry = fileURLToPath(new URL('./io-entry.js', import.meta.url))
const capacity = globalThis[Symbol.for('weir.worktree.io.v1')] ??= { active: 0 }
const units = new Set(), queue = new Set()
let bytes = 0
export const operation = new AsyncLocalStorage()
export function current(context = operation.getStore()) {
  return !context?.signal?.aborted && (!context?.current || context.current() === true)
}
export function checkCurrent() {
  if (!current()) throw failure('CANCELLED')
}
function failure(code) {
  if (code === 'LEDGER_TOO_LARGE') return new WorktreeError(code, 'Ledger exceeds the size limit; preserve the original, do not rebuild')
  return new WorktreeError(code, code === 'LEDGER_CORRUPT'
    ? 'Invalid ledger; preserve the original and use /worktree reconcile --rebuild only after inspection'
    : `Worktree IO ${code}; verify repository and lock state before retrying`)
}
const errors = new Set(['LOCK_FAILED', 'LOCK_TIMEOUT', 'LEDGER_CORRUPT', 'LEDGER_TOO_LARGE', 'CONFLICT', 'PUBLICATION_UNKNOWN', 'IO_FAILED'])
const version = key => typeof key === 'string' && /^-?\d+(?::-?\d+){5}$/.test(key)
const identity = key => typeof key === 'string' && /^-?\d+(?::-?\d+){2}$/.test(key)
function validReply({ op, input, committed, write }, value) {
  if (op === 'scratch') return committed && exact(value, ['copied', 'proof']) && typeof value.copied === 'boolean' && /^[a-f0-9]{64}$/.test(value.proof)
  if (op === 'verifyScratch') return value === true
  if (write) return committed ? value === true : op === 'exclude' && value === false
  switch (op) {
    case 'read': return exact(value, ['value', 'version']) && (value.version === null || version(value.version)) &&
      (value.value === null ? input.rebuild === true && value.version !== null : !validateLedger(value.value) && Array.isArray(value.value.watches))
    case 'acquire': return value === null || (exact(value, ['record', 'directory', 'version']) &&
      identity(value.directory) && version(value.version) && value.record === JSON.stringify({ pid: input.pid, at: input.at, token: input.token }))
    case 'release': return value === true
    case 'exclude': return typeof value === 'boolean'
    case 'path': return exact(value, ['real', 'identity', 'exists', 'directory', 'link']) && validRoot(value.real) && identity(value.identity) &&
      ['exists', 'directory', 'link'].every(key => typeof value[key] === 'boolean')
    case 'files': return Array.isArray(value) && value.length <= 4096 && value.every(name => typeof name === 'string')
    case 'config': case 'package': return value === null || (typeof value === 'object' && !Array.isArray(value))
    default: return false
  }
}
function start() {
  const child = spawn(process.execPath, [entry], {
    env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], windowsHide: true,
  })
  let idle
  const unit = { child, task: null, dead: false, stop, send }
  capacity.active++
  units.add(unit)
  function send(task) {
    clearTimeout(idle)
    task.unit = unit
    unit.task = task
    try { child.stdin.write(task.frame) } catch { stop() }
  }
  function retire() {
    if (unit.dead) return
    unit.dead = true
    clearTimeout(idle)
    for (const stream of child.stdio) stream?.destroy()
    unit.task?.finish('UNAVAILABLE')
    unit.task = null
  }
  function stop() {
    if (unit.dead) return
    retire()
    try { child.kill('SIGKILL') } catch { /* charge until confirmed exit */ }
  }
  function exited() {
    retire()
    if (units.delete(unit)) capacity.active--
    schedule()
  }
  child.on('error', stop).once('exit', exited).once('close', () => { if (!child.pid) exited() })
  for (const stream of child.stdio) stream?.on('error', stop).on('close', stop).unref()
  child.unref()
  frames(child.stdout, reply => {
    const task = unit.task
    if (!task || reply?.id !== task.id) return stop()
    if (reply.ready === true) {
      if (!exact(reply, ['id', 'ready']) || !task.write || task.committed || !task.authorized()) return stop()
      task.committed = true
      child.stdin.write(encode({ id: task.id, commit: true }))
      return
    }
    if (reply.ok === true) {
      if (!exact(reply, ['id', 'ok', 'value']) || !validReply(task, reply.value)) return stop()
    } else if (reply.ok !== false || !exact(reply, ['id', 'ok', 'code']) || !errors.has(reply.code)) return stop()
    unit.task = null
    idle = setTimeout(stop, 500).unref()
    task.finish(reply.ok === true ? null : reply.code || 'UNAVAILABLE', reply.value)
    schedule()
  }, stop)
  return unit
}
function schedule() {
  for (const task of queue) {
    try {
      const unit = [...units].find(u => !u.dead && !u.task) ?? (capacity.active < 3 ? start() : null)
      if (!unit) return
      queue.delete(task)
      if (task.authorized()) unit.send(task)
      else task.finish('CANCELLED')
    } catch { task.finish('UNAVAILABLE') }
  }
}
let sequence = 0
export async function io(op, directory, input = {}, options = {}) {
  if (!validRoot(directory)) throw failure('INVALID')
  const id = ++sequence, frame = encode({ id, op, directory, input })
  if (queue.size >= 32 || bytes + frame.length > 8 * 1024 * 1024) throw failure('BUSY')
  // A reused helper's reply callback runs in its creator's async context.
  // Capture absence explicitly too: current(undefined) would inherit a retired view.
  const context = options.cleanup ? undefined : operation.getStore() ?? {}
  const signal = context?.signal
  const until = Math.min(performance.now() + 5000, options.until ?? Infinity)
  bytes += frame.length
  return new Promise((resolve, reject) => {
    let settled = false
    const cancel = () => {
      if (task.committed || (task.unit && op === 'acquire')) return // wait for receipt, release acquired lock
      task.finish('CANCELLED')
      task.unit?.stop()
    }
    const timer = setTimeout(() => {
      task.finish('TIMEOUT')
      task.unit?.stop()
    }, Math.ceil(until - performance.now()))
    const write = op === 'scratch' || op === 'publish' || op === 'log' || (op === 'exclude' && input.write === true) || (op === 'config' && !!input.value)
    const task = { id, frame, op, input, write, committed: false, unit: null,
      authorized: () => performance.now() < until && (options.cleanup || (current(context) && (!options.authorize || options.authorize() === true))),
      finish(code, value) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        bytes -= frame.length
        queue.delete(task)
        // A reply may run before the expired timer's callback. Never turn
        // a late archive or verification receipt into permission to remove.
        if (!code && (op === 'scratch' || op === 'verifyScratch') && performance.now() >= until) code = 'TIMEOUT'
        if (code) reject(failure(task.committed && ['UNAVAILABLE', 'TIMEOUT'].includes(code) ? 'PUBLICATION_UNKNOWN' : code))
        else resolve(value)
      },
    }
    signal?.addEventListener('abort', cancel, { once: true })
    queue.add(task)
    schedule()
  })
}
