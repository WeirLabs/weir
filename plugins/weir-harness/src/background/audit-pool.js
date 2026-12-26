/// <reference path="./node-contracts.d.ts" />
import { start, fail } from './process.js'
import { validAudit } from './audit-contract.js'

// Global capacity survives module reloads. A dying process still occupies its
// slot and its target until exit. Never reuse a different installation's code.
const key = Symbol.for('weir.audit.pool.1')
const pool = globalThis[key] ??= { units: new Set(), queue: [] }
const { units, queue } = pool
const entry = import.meta.url

/** @param {AbortSignal} [signal] */
export function submitAudit(message, signal = undefined, critical = false) {
  if (!validAudit(message)) return Promise.resolve(fail('INVALID'))
  if (signal?.aborted) return Promise.resolve(fail('CANCELLED'))
  const same = queue.filter(task => task.message.root === message.root)
  const last = same.at(-1)
  let task = message.op === 'tail' && last?.entry === entry && last.message.maxBytes === message.maxBytes ? last : undefined
  if (!task) {
    const priority = critical || message.op === 'tail'
    const bytes = message.line ? Buffer.byteLength(message.line) : 0
    const occupied = queue.reduce((sum, task) => sum + task.bytes, 0)
    if (queue.length >= (priority ? 256 : 128) || same.length >= (priority ? 128 : 64) ||
        occupied + bytes > (priority ? 4 : 2) * 1024 * 1024) return Promise.resolve(fail('BUSY'))
    task = { message, entry, bytes, subscribers: new Set(), expires: performance.now() + 900, launch }
    task.timer = setTimeout(() => finish(task, fail('TIMEOUT'), true), 900)
    queue.push(task)
  }
  if (task.subscribers.size >= 32) return Promise.resolve(fail('BUSY'))
  const receipt = new Promise(resolve => {
    const done = result => {
      signal?.removeEventListener('abort', cancel)
      task.subscribers.delete(done)
      resolve(result)
    }
    const cancel = () => {
      done(fail('CANCELLED'))
      if (!task.subscribers.size) finish(task, fail('CANCELLED'), true)
    }
    task.subscribers.add(done)
    signal?.addEventListener('abort', cancel, { once: true })
    pump()
  })
  task.receipt = receipt
  return receipt
}

export async function flushAudit(root) {
  const pending = queue.filter(task => task.message.root === root && task.message.op === 'append')
  const results = await Promise.all(pending.map(task => task.receipt))
  return { ok: results.every(result => result.ok) }
}

function finish(task, result, stop = false) {
  const index = queue.indexOf(task)
  if (index < 0) return
  queue.splice(index, 1)
  clearTimeout(task.timer)
  const unit = task.unit
  if (unit && !unit.dead) {
    if (stop) unit.stop(result.code)
    else {
      unit.root = undefined
      unit.idle = setTimeout(() => unit.stop(), 500)
      unit.idle.unref?.()
    }
  }
  for (const done of task.subscribers) done(result)
  pump()
}

function launch() {
  const unit = start('audit', stopped => {
    units.delete(stopped)
    pump()
  })
  return Object.assign(unit, { entry })
}

function pump() {
  for (const task of queue) {
    if (task.unit || [...units].some(unit => unit.root === task.message.root)) continue
    if (performance.now() >= task.expires) return finish(task, fail('TIMEOUT'))
    let unit = [...units].find(unit => !unit.dead && !unit.root && unit.entry === task.entry)
    if (!unit) {
      if (units.size >= 2) {
        const stale = [...units].find(unit => !unit.dead && !unit.root)
        stale?.stop()
        return
      }
      try { unit = task.launch() } catch { return finish(task, fail('START_FAILED')) }
      units.add(unit)
    }
    clearTimeout(unit.idle)
    unit.root = task.message.root
    task.unit = unit
    unit.send(task.message, result => finish(task, performance.now() >= task.expires ? fail('TIMEOUT') : result))
  }
}
