// One fixed entry and one outstanding frame per process. A Git callback
// holding a lock never occupies a process slot. Reap idle helpers; after a
// timeout only confirmed exit frees capacity, including across bundle reloads.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { encode, frames } from '../background/frame.js'
import { validRoot } from '../background/validation.js'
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
  return new WorktreeError(code, code === 'LEDGER_CORRUPT'
    ? 'Invalid ledger; preserve the original and use /worktree reconcile --rebuild only after inspection'
    : `Worktree IO ${code}; verify repository and lock state before retrying`)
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
  function stop() {
    if (unit.dead) return
    unit.dead = true
    clearTimeout(idle)
    for (const stream of child.stdio) stream?.destroy()
    try { child.kill('SIGKILL') } catch { /* charge until confirmed exit */ }
    unit.task?.finish('UNAVAILABLE')
  }
  function exited() {
    stop()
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
      if (task.committed || !task.authorized()) return stop()
      task.committed = true
      child.stdin.write(encode({ id: task.id, commit: true }))
      return
    }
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
  const context = options.cleanup ? undefined : operation.getStore()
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
    const task = { id, frame, committed: false, unit: null,
      authorized: () => performance.now() < until && (options.cleanup || (current(context) && (!options.authorize || options.authorize() === true))),
      finish(code, value) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        bytes -= frame.length
        queue.delete(task)
        if (code) reject(failure(task.committed && ['UNAVAILABLE', 'TIMEOUT'].includes(code) ? 'PUBLICATION_UNKNOWN' : code))
        else resolve(value)
      },
    }
    signal?.addEventListener('abort', cancel, { once: true })
    queue.add(task)
    schedule()
  })
}
