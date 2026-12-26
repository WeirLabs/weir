/// <reference path="./node-contracts.d.ts" />
import { start, fail } from './process.js'
import { validProfile, validRoot } from './validation.js'
import { operation } from './contract.js'
import { pools } from './scheduler.js'

function current(check) {
  if (check === undefined) return true
  try {
    const ok = check()
    if (ok?.then) void Promise.resolve(ok).catch(() => {})
    return ok === true
  } catch { return false }
}

/** @param {{profileContext?: { home: string, name: string }, tasteDirectory?: string, ownsWorkspace?: (root: string) => boolean}} [options] */
export function createBackground({ profileContext, ownsWorkspace, tasteDirectory } = {}) {
  const owner = {}
  const { home, name } = profileContext ?? {}
  const profile = validProfile(home, name) && (tasteDirectory === undefined || validRoot(tasteDirectory)) ? JSON.stringify([home, name, tasteDirectory]) : null
  let closing, checking = false
  return {
    async run(op, input = {}, options = {}) {
      if (closing) return fail('CLOSED')
      if (checking) return fail('BUSY')
      try {
        const started = performance.now()
        if (op === 'tasteBatch') return fail('INVALID') // continuation of an active job only
        const spec = operation(op, input)
        const { signal, timeoutMs = 5000, isCurrent, generation = 0, preheat = false } = options
        if (!Number.isSafeInteger(generation) || generation < 0 || typeof preheat !== 'boolean' || !spec || !profile ||
          !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 5000 || (signal && !(signal instanceof AbortSignal))) return fail('INVALID')
        if (spec.write && typeof isCurrent !== 'function') return fail('DENIED')
        const message = { op, input: structuredClone(input) }
        if (spec.taste || spec.board) message.profile = { home, name }
        if (spec.taste && tasteDirectory !== undefined) {
          if (!spec.domain) return fail('DENIED')
          message.tasteDirectory = tasteDirectory
        }
        const workspace = spec.lane === 'probe' ? message.input.root : undefined
        const check = () => {
          if (checking || closing) return false
          checking = true
          try {
            return current(isCurrent) && (workspace === undefined || current(() => ownsWorkspace?.(workspace))) && !closing
          } finally { checking = false }
        }
        if (!check()) return fail('STALE')
        if (signal?.aborted) return fail('CANCELLED')
        const target = JSON.stringify([profile, spec.taste ? 'taste' : op, spec.target ?? message.input])
        return pools[spec.lane].submit({ start, write: spec.write, owner, profile, message, target, check, generation, preheat }, { signal, deadline: started + timeoutMs })
      } catch { return fail('INVALID') }
    },
    close() {
      if (closing) return closing
      /** @type {PromiseWithResolvers<void>} */
      const done = Promise.withResolvers()
      closing = done.promise
      const pending = Object.values(pools).flatMap(pool => pool.release(owner))
      const timer = setTimeout(done.resolve, 500)
      void Promise.all(pending).then(() => { clearTimeout(timer); done.resolve() })
      return closing
    },
  }
}
