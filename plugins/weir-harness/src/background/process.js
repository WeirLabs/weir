import { exact } from './validation.js'
import { auditResult } from './audit-contract.js'
import { validResult } from './contract.js'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { encode, frames } from './frame.js'

export const fail = code => ({ ok: false, code })

export function start(lane, exited) {
  const entry = lane === 'audit' ? new URL('./audit-entry.js', import.meta.url) : new URL('./entry.js', import.meta.url)
  const validate = lane === 'audit' ? auditResult : validResult
  const child = spawn(process.execPath, [fileURLToPath(entry), lane], {
    env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], windowsHide: true,
  })
  let pending, dead = false, sequence = 0
  const lifetime = child.stdio?.[3]
  /** @type {PromiseWithResolvers<void>} */
  const stopped = Promise.withResolvers()
  function finish(result) {
    const reply = pending
    pending = undefined
    reply?.resolve(result)
  }
  function stop(code = 'UNAVAILABLE') {
    if (dead) return
    dead = true
    lifetime?.destroy()
    child.stdin?.destroy()
    child.stdout?.destroy()
    try { child.kill('SIGKILL') } catch { /* Only exit confirms termination. */ }
    child.unref()
    finish(fail(code))
  }
  function ended() {
    dead = true
    exited(unit)
    stopped.resolve()
    finish(fail('UNAVAILABLE'))
  }
  const unit = {
    get dead() { return dead }, stop, stopped: stopped.promise,
    send(message, reply, approve) {
      pending = { approve, resolve: reply, message, id: ++sequence }
      try { child.stdin.write(encode({ ...message, id: sequence })) } catch { stop('START_FAILED') }
    },
  }
  const failed = () => stop(child.pid ? 'UNAVAILABLE' : 'START_FAILED')
  child.on('error', failed).once('exit', ended).once('close', () => { if (!child.pid) ended() })
  lifetime?.on('error', failed).on('close', failed).unref()
  child.stdin?.on('error', failed).on('close', failed)
  child.stdout?.on('error', failed).on('end', failed).on('close', failed)
  if (child.stdout) frames(child.stdout, result => {
    if (!pending || result.id !== pending.id) return failed()
    if (result.ready === true && exact(result, ['id', 'ready']) && pending.approve) {
      const { approve } = pending
      pending.approve = undefined
      if (!approve() || dead) return stop('DENIED')
      child.stdin.write(encode({ id: result.id, commit: true }))
      return
    }
    if (result.ok === false && ['UNAVAILABLE', 'CONFLICT'].includes(result.code)) return finish(fail(result.code))
    if (pending.approve || !exact(result, ['id', 'ok', 'value']) || result.ok !== true || !validate(pending.message, result.value)) return failed()
    finish({ ok: true, value: result.value })
  }, failed)
  // Request timers retain live calls, not idle processes or their pipes.
  child.unref()
  child.stdin?.unref?.()
  child.stdout?.unref?.()
  return unit
}
