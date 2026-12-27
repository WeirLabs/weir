import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { encode, frames } from '../background/frame.js'
import { exact } from '../background/validation.js'
import { MAX_BYTES, validRecord, validRequest } from './child-replay-io-contract.js'

const entry = fileURLToPath(new URL('./child-replay-io-entry.js', import.meta.url))
const fail = code => ({ ok: false, code })
// Capacity, per-child exclusion and lost acknowledgements survive remounts.
// No registry or authorization data is shared between owners.
const { units, queue, pending } = globalThis[Symbol.for('weir.childReplay.io.v1')] ??=
  { units: new Set(), queue: [], pending: new Set() }

function launch(owner) {
  const child = spawn(process.execPath, [entry], {
    env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], windowsHide: true,
  })
  let id = 0
  const stopped = Promise.withResolvers()
  const unit = { owner, stop, stopped: stopped.promise, send(task) {
    clearTimeout(unit.idle)
    unit.task = task
    unit.target = task.target
    task.unit = unit
    try {
      const frame = encode({ id: ++id, ...task.message })
      const refusal = task.check?.()
      if (refusal || unit.dead) return finish(task, fail(refusal ?? 'CLOSED'))
      child.stdin.write(frame)
    } catch { stop() }
  } }
  function stop() {
    if (unit.dead) return
    unit.dead = true
    clearTimeout(unit.idle)
    for (const pipe of child.stdio) pipe?.destroy()
    try { child.kill('SIGKILL') } catch { /* Only exit releases capacity. */ }
    const task = unit.task
    unit.task = undefined
    if (task) finish(task, fail('UNAVAILABLE'))
  }
  function ended() {
    stop()
    units.delete(unit)
    stopped.resolve(undefined)
    pump()
  }
  child.on('error', stop).once('exit', ended).once('close', () => { if (!child.pid) ended() })
  for (const pipe of child.stdio) pipe?.on('error', stop).on('close', stop).unref()
  child.unref()
  frames(child.stdout, result => {
    const task = unit.task
    if (unit.dead || !task || result?.id !== id) return stop()
    if (task.message.receipt && !task.delivered && exact(result, ['id', 'ready']) && result.ready === true) {
      const refusal = task.check()
      if (refusal || unit.dead) return finish(task, fail(refusal ?? 'CLOSED'))
      task.delivered = true
      child.stdin.write(encode({ id, commit: true }))
      return
    }
    if (!task.delivered && task.message.receipt && exact(result, ['id', 'conflict']) && result.conflict === true) {
      return finish(task, fail('CONFLICT'))
    }
    if (!exact(result, ['id', 'value'])) return stop()
    if (task.message.receipt && (!task.delivered || JSON.stringify(result.value) !== JSON.stringify(task.message.receipt))) return stop()
    if (result.value !== null && (!validRecord(result.value, task.message.childId) ||
      Buffer.byteLength(JSON.stringify(result.value)) > MAX_BYTES)) return stop()
    const refusal = task.delivered ? task.check() : null
    if (refusal) return finish(task, fail(refusal))
    unit.task = undefined
    unit.target = undefined
    unit.idle = setTimeout(stop, 500)
    unit.idle.unref()
    finish(task, { ok: true, value: result.value })
  }, stop)
  units.add(unit)
  return unit
}

function finish(task, result) {
  const index = queue.indexOf(task)
  if (index < 0) return
  queue.splice(index, 1)
  clearTimeout(task.timer)
  if (task.delivered && !result.ok) {
    pending.add(task.target)
    result = fail('UNKNOWN')
  }
  if (task.unit?.task === task) task.unit.stop()
  for (const done of task.subscribers) done(result)
  pump()
}

function pump() {
  for (const task of queue) {
    if (task.unit) continue
    if (task.owner.closed) continue
    if (performance.now() >= task.deadline) return finish(task, fail('TIMEOUT'))
    // A termination request does not prove that the system call stopped.
    if ([...units].some(u => u.target === task.target)) continue
    let unit = [...units].find(u => !u.dead && !u.task && u.owner === task.owner)
    if (!unit) {
      if (units.size >= 2) {
        const idle = [...units].find(u => !u.dead && !u.task)
        idle?.stop()
        return
      }
      try { unit = task.launch(task.owner) } catch { return finish(task, fail('START_FAILED')) }
    }
    if (!queue.includes(task) || task.owner.closed) return unit.stop()
    unit.send(task)
  }
}

/**
 * One handle per delegate mount, using the Host profile (not request data).
 * read(childId, cwd, options?) -> confirmed v1 record or null for absence.
 * save(childId, cwd, receipt, options) -> exclusive, exact v1 readback.
 * Both resolve {ok:true,value} or {ok:false,code}; no failure is absence.
 * Options: timeoutMs (0,5000], signal, synchronous isCurrent() === true
 * (required on save). Revalidate after await before admitting any child.
 * UNKNOWN freezes writes until fresh readback; never retry the old intent.
 * close() seals immediately; bounded cleanup is not proof of rollback.
 */
export function createChildReplayIO(profile) {
  const { home, name } = profile ?? {}
  const owner = { closed: false, checking: false }
  let closing
  async function submit(message, options) {
    if (closing) return fail('CLOSED')
    if (owner.checking) return fail('BUSY')
    try {
      const started = performance.now()
      const { signal, timeoutMs = 5000, isCurrent } = options ?? {}
      if ((signal !== undefined && !(signal instanceof AbortSignal)) || !Number.isFinite(timeoutMs) ||
        timeoutMs <= 0 || timeoutMs > 5000) return fail('INVALID')
      const deadline = started + timeoutMs
      if (!validRequest(message)) return fail('INVALID')
      const copy = structuredClone(message)
      const invalid = () => closing ? 'CLOSED' : signal?.aborted ? 'CANCELLED' : performance.now() >= deadline ? 'TIMEOUT' : null
      const check = () => {
        if (invalid() || (!copy.receipt && isCurrent === undefined)) return invalid()
        owner.checking = true
        try {
          const ok = isCurrent()
          if (ok?.then) void Promise.resolve(ok).catch(() => {})
          return invalid() ?? (ok === true ? null : 'DENIED')
        } catch { return 'DENIED' } finally { owner.checking = false }
      }
      const refusal = check()
      if (refusal) return fail(refusal)
      const target = JSON.stringify([home, name, message.childId]).normalize('NFC').toLowerCase()
      if (copy.receipt) {
        if (pending.has(target)) return fail('PENDING')
        if (pending.size + queue.filter(t => t.message.receipt).length >= 128) return fail('BUSY')
      }
      if (queue.some(t => t.target === target && (t.message.receipt || copy.receipt))) return fail('BUSY')
      let task = queue.find(t => t.owner === owner && t.message.childId === copy.childId && t.message.cwd === copy.cwd)
      if (!task) {
        const bytes = Buffer.byteLength(JSON.stringify(copy))
        if (queue.length >= 24 || queue.reduce((sum, job) => sum + job.bytes, bytes) > 4 * 1024 * 1024) return fail('BUSY')
        task = { owner, launch, target, message: copy, bytes, check: copy.receipt ? check : null, deadline, subscribers: new Set() }
        task.timer = setTimeout(() => finish(task, fail('TIMEOUT')), Math.ceil(deadline - performance.now()))
        queue.push(task)
      }
      if (task.subscribers.size >= 32) return fail('BUSY')
      return new Promise(resolve => {
        // Never extend the original physical deadline or share a subscriber's
        // authorization. One cancelled read cannot abort another caller's read.
        const done = result => {
          if (!task.subscribers.delete(done)) return
          signal?.removeEventListener('abort', cancel)
          clearTimeout(timer)
          if (result.ok && !copy.receipt) {
            const refusal = check()
            if (refusal || performance.now() >= task.deadline) return resolve(fail(refusal ?? 'TIMEOUT'))
            pending.delete(target)
            return resolve(structuredClone(result))
          }
          resolve(result)
        }
        const leave = code => {
          if (task.subscribers.size === 1) finish(task, fail(code))
          else done(fail(code))
        }
        const cancel = () => leave('CANCELLED')
        const timer = setTimeout(() => leave('TIMEOUT'), Math.ceil(deadline - performance.now()))
        task.subscribers.add(done)
        signal?.addEventListener('abort', cancel, { once: true })
        pump()
      })
    } catch { return fail('INVALID') }
  }
  return {
    read: (childId, cwd, options) => submit({ home, name, childId, cwd }, options),
    save: (childId, cwd, receipt, options) => submit({ home, name, childId, cwd, receipt }, options),
    close() {
      if (closing) return closing
      const done = Promise.withResolvers()
      closing = done.promise
      owner.closed = true
      for (const task of [...queue]) if (task.owner === owner) finish(task, fail('CLOSED'))
      const mine = [...units].filter(unit => unit.owner === owner)
      for (const unit of mine) unit.stop()
      const timer = setTimeout(done.resolve, 500)
      void Promise.all(mine.map(unit => unit.stopped)).then(() => { clearTimeout(timer); done.resolve(undefined) })
      return closing
    },
  }
}
