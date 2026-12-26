import { fail } from './process.js'

// One capacity ledger for all mounts, including processes sent SIGKILL but
// not confirmed gone. An idle helper is never shared across profiles.
function pool(lane, limit) {
  const jobs = new Set()
  const units = new Set()
  const cooldown = new Map()
  const uncertain = new Set()
  let scheduled = false, foreground = 0, previous
  function wake() {
    if (!scheduled) {
      scheduled = true
      setImmediate(dispatch)
    }
  }
  function retire(job, result) {
    if (!jobs.delete(job)) return
    clearTimeout(job.timer)
    if (result.ok && performance.now() >= job.deadline) result = fail('TIMEOUT')
    if (job.delivered && !result.ok) {
      uncertain.add(job.target)
      // A later successful read cannot re-arm pre-existing write intents.
      for (const waiting of jobs) {
        if (waiting.write && waiting.target === job.target) retire(waiting, fail('PENDING'))
      }
      result = fail('UNKNOWN')
    }
    if (job.unit) {
      job.unit.job = undefined
      if (lane === 'probe' && result.code === 'TIMEOUT') {
        if (cooldown.size === 128) cooldown.delete(cooldown.keys().next().value)
        cooldown.set(job.target, performance.now() + 60_000)
      }
      if (!result.ok) job.unit.stop()
    }
    for (const sub of job.subs) sub.finish(job.stale ? fail('STALE') : result)
    wake()
  }
  function dispatch() {
    scheduled = false
    const waiting = [...jobs].filter(job => !job.unit)
    for (let remaining = waiting.length; remaining > 0; remaining--) {
      const preferPreheat = foreground >= 3
      const preferred = waiting.filter(job => job.preheat === preferPreheat)
      const candidates = preferred.length ? preferred : waiting
      const job = candidates.find(j => j.owner !== previous) ?? candidates[0]
      waiting.splice(waiting.indexOf(job), 1)
      if (!jobs.has(job)) continue
      if ([...jobs].some(j => j.unit && j.target === job.target)) continue
      if (performance.now() >= job.deadline) { retire(job, fail('TIMEOUT')); continue }
      for (const sub of [...job.subs]) {
        if (!sub.check()) sub.finish(fail('STALE'))
        else if (performance.now() >= sub.deadline) sub.finish(fail('TIMEOUT'))
      }
      if (!jobs.has(job)) continue
      if (job.write && uncertain.has(job.target)) { retire(job, fail('PENDING')); continue }
      if (job.write && uncertain.size >= 128) { retire(job, fail('BUSY')); continue }
      if (cooldown.get(job.target) > performance.now()) { retire(job, fail('BACKOFF')); continue }
      let unit = [...units].find(u => !u.dead && !u.job && u.profile === job.profile && u.start === job.start)
      if (!unit) {
        if (units.size >= limit) {
          const idle = [...units].find(u => !u.dead && !u.job)
          idle?.stop()
          return
        }
        try {
          unit = job.start(lane, child => { units.delete(child); wake() })
        } catch { retire(job, fail('START_FAILED')); continue }
        units.add(unit)
        unit.profile = job.profile
        unit.start = job.start
      }
      if (!jobs.has(job)) { unit.stop(); continue }
      previous = job.owner
      foreground = job.preheat ? 0 : foreground + 1
      unit.job = job
      job.unit = unit
      unit.owner = job.owner
      const approve = () => {
        const [sub] = job.subs
        if (!job.write || !sub?.check() || !jobs.has(job) || performance.now() >= sub.deadline) return false
        job.delivered = true
        return true
      }
      // Keep a paged read on the same profile-affine unit and deadline. Its
      // subscribers share every frame, but each retains its own authority.
      let first, page = 0
      function receive(result) {
        if (!jobs.has(job)) return
        if (!result.ok || result.value?.error || (!first && !result.value?.batch)) return retire(job, result)
        if (!first) first = result.value.batch
        else {
          if (result.value.data.pages !== first.pages) return retire(job, fail('UNAVAILABLE'))
          const rows = first.source === 'tasteSnapshot' ? first.data.entries : first.data
          for (const row of result.value.data.data) rows.push(row)
        }
        if (++page === first.pages) return retire(job, { ok: true, value: { data: first.data } })
        for (const sub of [...job.subs]) {
          if (!sub.check()) sub.finish(fail('STALE'))
          else if (performance.now() >= sub.deadline) sub.finish(fail('TIMEOUT'))
        }
        if (!jobs.has(job)) return
        if (job.stale || performance.now() >= job.deadline) return retire(job, fail('TIMEOUT'))
        unit.send({ ...job.message, op: 'tasteBatch', input: { source: first.source, transfer: first.transfer, page } }, receive)
      }
      unit.send(job.message, receive, job.write ? approve : undefined)
    }
  }
  return {
    submit(request, options) {
      const { signal, deadline } = options
      const { start, owner, profile, message, target, check, generation, preheat, write } = request
      if (write && uncertain.has(target)) return fail('PENDING')
      if (cooldown.get(target) > performance.now()) return fail('BACKOFF')
      const key = JSON.stringify(message)
      const bytes = Buffer.byteLength(key)
      // Never join a snapshot started before a queued mutation of this store.
      const queued = [...jobs]
      const barrier = lane === 'store' ? queued.findLastIndex(j => j.write && j.profile === profile) : -1
      const related = write ? [] : queued.slice(barrier + 1).filter(j => !j.write && j.owner === owner && j.target === target)
      if (related.some(j => j.generation > generation || (j.generation === generation && j.stale))) return fail('STALE')
      let job = related.find(j => j.generation === generation && j.key === key)
      if (!job) {
        const total = [...jobs].reduce((size, j) => size + j.bytes, bytes)
        if (total > 4 * 1024 * 1024) return fail('BUSY')
        if (jobs.size >= (preheat ? 16 : 24) && !related.some(j => !j.unit)) return fail('BUSY')
        for (const prior of related) {
          if (prior.unit) prior.stale = true
          else retire(prior, fail('STALE'))
        }
        job = { start, write, owner, profile, key, bytes, target, message, generation, preheat, subs: new Set(), deadline }
        job.timer = setTimeout(() => retire(job, fail('TIMEOUT')), Math.ceil(deadline - performance.now()))
        jobs.add(job)
      } else if (!preheat) job.preheat = false
      if (job.subs.size >= 32) return fail('BUSY')
      return new Promise(resolve => {
        const sub = {
          check, deadline,
          finish(result) {
            if (!job.subs.has(sub)) return
            if (jobs.has(job) && job.subs.size === 1) return retire(job, result)
            job.subs.delete(sub)
            clearTimeout(timer)
            signal?.removeEventListener('abort', abort)
            if (!write && result.ok && !check()) result = fail('STALE')
            if (!write && result.ok && performance.now() >= deadline) result = fail('TIMEOUT')
            if (lane === 'store' && !write && result.ok && !result.value?.error) uncertain.delete(job.target)
            resolve(result)
          },
        }
        const abort = () => sub.finish(fail('CANCELLED'))
        const timer = setTimeout(() => sub.finish(fail('TIMEOUT')), Math.ceil(deadline - performance.now()))
        job.subs.add(sub)
        signal?.addEventListener('abort', abort, { once: true })
        wake()
      })
    },
    release(owner) {
      for (const job of jobs) if (job.owner === owner) retire(job, fail('CLOSED'))
      const pending = []
      for (const unit of units) if (unit.owner === owner) {
        unit.stop()
        pending.push(unit.stopped)
      }
      return pending
    },
  }
}

// Keep the ledger across link reloads; each job still uses its own module's
// fixed launcher, so an old entry cannot serve a different bundle revision.
const key = Symbol.for('weir.background.pools.v1')
export const pools = globalThis[key] ??= Object.freeze({
  probe: pool('probe', 2), cpu: pool('cpu', 1), store: pool('store', 1),
})
