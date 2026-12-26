import { validRequest, validReply } from './skill-source-contract.js'
// Private read-only path probe. Never pass argv, launch env or shell text.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { encode, frames } from '../background/frame.js'
import { exact } from '../background/validation.js'
import { check, limited } from '../process/deadline.js'

const entry = fileURLToPath(new URL('./skill-source-entry.js', import.meta.url))

const units = new Set()
// Share only occupancy across bundle reloads; never reuse another entry's process.
const capacity = globalThis[Symbol.for('weir.skills.sources.v1')] ??= { active: 0 }
const pool = globalThis[Symbol.for('weir.skills.queue.v1')] ??= { active: 0, max: 32 }
const requests = new Map()
const owners = new WeakMap()
let nextOwner = 0
function ownerId(owner) {
  if (!owner) return 0
  if (!owners.has(owner)) owners.set(owner, ++nextOwner)
  return owners.get(owner)
}
const unavailable = () => new Error('Skill source unavailable')

function start() {
  const child = spawn(process.execPath, ['--max-old-space-size=64', entry], {
    env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], windowsHide: true,
  })
  let idle, sequence = 0
  const unit = { child, dead: false, task: /** @type {(PromiseWithResolvers<any> & { request: any }) | null} */ (null), stop }
  units.add(unit)
  capacity.active++
  function retire() {
    if (unit.dead) return
    unit.dead = true
    clearTimeout(idle)
    for (const pipe of child.stdio) pipe?.destroy()
    unit.task?.reject(unavailable())
    unit.task = null
  }
  function stop() {
    if (unit.dead) return
    retire()
    try { child.kill('SIGKILL') } catch { /* retain capacity until confirmed exit */ }
  }
  function exited() {
    retire()
    if (units.delete(unit)) capacity.active--
    schedule()
  }
  child.on('error', stop).once('exit', exited).once('close', () => { if (!child.pid) exited() })
  for (const pipe of child.stdio) pipe?.on('error', stop).on('close', stop).unref()
  child.unref()
  frames(child.stdout, reply => {
    const task = unit.task
    if (!task || reply?.id !== sequence) return stop()
    if (reply.ok === true) {
      if (!exact(reply, ['id', 'ok', 'value']) || !validReply(task.request, reply.value)) return stop()
    } else if (reply.ok !== false || !exact(reply, ['id', 'ok'])) return stop()
    unit.task = null
    if (reply.ok === true) task.resolve(reply.value)
    else task.reject(unavailable())
    idle = setTimeout(stop, 1000)
    idle.unref?.()
    schedule()
  }, stop)
  return Object.assign(unit, { send(task) {
    clearTimeout(idle)
    unit.task = task
    task.unit = unit
    try { child.stdin.write(encode({ id: ++sequence, ...task.request })) } catch { stop() }
  } })
}

function schedule() {
  for (const task of requests.values()) {
    if (task.unit || !task.users || performance.now() >= task.until) continue
    try {
      const unit = [...units].find(unit => !unit.dead && !unit.task) ?? (capacity.active < 2 ? start() : null)
      if (!unit) {
        if (!units.size) task.reject(unavailable())
        else return
        continue
      }
      unit.send(task)
    } catch { task.reject(unavailable()) }
  }
}

export function skillSource(request, options = {}) {
  if (!validRequest(request)) throw unavailable()
  const key = JSON.stringify([ownerId(options.owner), request])
  if (Buffer.byteLength(key) > 65536) throw unavailable()
  const until = Math.min(options.until ?? Infinity, performance.now() + (options.timeoutMs ?? 5000), 5000 + performance.now(), requests.get(key)?.until ?? Infinity)
  return limited(pool, until, options.signal, async signal => {
    let task = requests.get(key)
    if (!task) {
      task = { ...Promise.withResolvers(), users: 0, until, request }
      requests.set(key, task)
    }
    task.users++
    const abort = Promise.withResolvers()
    signal.addEventListener('abort', () => abort.reject(signal.reason), { once: true })
    try {
      schedule()
      const value = await Promise.race([task.promise, abort.promise])
      check(until, signal)
      return value
    } finally {
      if (!--task.users) {
        requests.delete(key)
        if (task.unit?.task === task) task.unit.stop()
      }
    }
  })
}
