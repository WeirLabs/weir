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
    if (unit.dead || !task || result?.id !== id || !exact(result, ['id', 'value'])) return stop()
    if (result.value !== null && (!validRecord(result.value, task.message.childId) ||
      Buffer.byteLength(JSON.stringify(result.value)) > MAX_BYTES)) return stop()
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
  if (task.unit?.task === task) task.unit.stop()
  task.resolve(result)
  pump()
}

function pump() {
  for (const task of queue) {
    if (task.unit) continue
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
  const owner = {}
  let closing
  return {
    async read(childId, cwd) {
      if (closing) return fail('CLOSED')
      const message = { home, name, childId, cwd }
      if (!validRequest(message)) return fail('INVALID')
      if (queue.length >= 24) return fail('BUSY')
      return new Promise(resolve => {
        const task = { owner, launch, message, resolve }
        task.timer = setTimeout(() => finish(task, fail('TIMEOUT')), 5000)
        queue.push(task)
        pump()
      })
    },
    close() {
      if (closing) return closing
      const done = Promise.withResolvers()
      closing = done.promise
      for (const task of [...queue]) if (task.owner === owner) finish(task, fail('CLOSED'))
      const mine = [...units].filter(unit => unit.owner === owner)
      for (const unit of mine) unit.stop()
      const timer = setTimeout(done.resolve, 500)
      void Promise.all(mine.map(unit => unit.stopped)).then(() => { clearTimeout(timer); done.resolve() })
      return closing
    },
  }
}
