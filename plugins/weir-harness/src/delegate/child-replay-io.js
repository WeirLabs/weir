import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { encode, frames } from '../background/frame.js'
import { exact } from '../background/validation.js'
import { MAX_BYTES, validRecord, validRequest } from './child-replay-io-contract.js'

const entry = fileURLToPath(new URL('./child-replay-io-entry.js', import.meta.url))
const fail = code => ({ ok: false, code })
const { units, queue } = globalThis[Symbol.for('weir.childReplay.io.v1')] ??= { units: new Set(), queue: [] }

function launch(owner) {
  const child = spawn(process.execPath, [entry], {
    env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], windowsHide: true,
  })
  let id = 0
  const stopped = Promise.withResolvers()
  const unit = { owner, stop, stopped: stopped.promise, send(task) {
    clearTimeout(unit.idle)
    unit.task = task
    task.unit = unit
    try { child.stdin.write(encode({ id: ++id, ...task.message })) } catch { stop() }
  } }
  function stop() {
    if (unit.dead) return
    unit.dead = true
    clearTimeout(unit.idle)
    for (const pipe of child.stdio) pipe?.destroy()
    try { child.kill('SIGKILL') } catch { /* Only exit releases capacity. */ }
    if (unit.task) finish(unit.task, fail('UNAVAILABLE'))
  }
  function ended() {
    stop()
    units.delete(unit)
    stopped.resolve()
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
    if (task.message.receipt && exact(result, ['id', 'conflict']) && result.conflict === true) return finish(task, fail('CONFLICT'))
    if (!exact(result, ['id', 'value'])) return stop()
    if (task.message.receipt && (!task.delivered || JSON.stringify(result.value) !== JSON.stringify(task.message.receipt))) return stop()
    if (result.value !== null && (!validRecord(result.value, task.message.childId) ||
      Buffer.byteLength(JSON.stringify(result.value)) > MAX_BYTES)) return stop()
    const refusal = task.check()
    if (refusal) return finish(task, fail(refusal))
    unit.task = undefined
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
  task.signal?.removeEventListener('abort', task.cancel)
  if (task.unit?.task === task) task.unit.stop()
  task.resolve(result)
  pump()
}

function pump() {
  for (const task of queue) {
    if (task.unit) continue
    if (task.owner.closed) continue
    if (performance.now() >= task.deadline) return finish(task, fail('TIMEOUT'))
    let unit = [...units].find(u => !u.dead && !u.task && u.owner === task.owner)
    if (!unit) {
      if (units.size >= 2) {
        const idle = [...units].find(u => !u.dead && !u.task)
        idle?.stop()
        return
      }
      try { unit = task.launch(task.owner) } catch { return finish(task, fail('START_FAILED')) }
    }
    unit.send(task)
  }
}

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
      if (queue.length >= 24) return fail('BUSY')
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
      return new Promise(resolve => {
        const task = { owner, launch, message: copy, resolve, check, signal, deadline }
        task.cancel = () => finish(task, fail('CANCELLED'))
        signal?.addEventListener('abort', task.cancel, { once: true })
        task.timer = setTimeout(() => finish(task, fail('TIMEOUT')), Math.ceil(deadline - performance.now()))
        queue.push(task)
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
      void Promise.all(mine.map(unit => unit.stopped)).then(() => { clearTimeout(timer); done.resolve() })
      return closing
    },
  }
}
