// A task stays charged through physical settlement, not just until its
// subscriber leaves. Reloads and retained presets share this ceiling.
const pool = globalThis[Symbol.for('weir.selection.notices.1')] ??= new Set()

// The tokens invalidate mirrors across retained mounts without sharing any
// payload. Evicting a token costs one cold read; never evict physical work.
const versions = globalThis[Symbol.for('weir.selection.noticeVersions.1')] ??= new Map()
export function noticeVersion(target, invalidate = false) {
  if (invalidate || !versions.has(target)) {
    versions.delete(target)
    if (versions.size >= 128) versions.delete(versions.keys().next().value)
    versions.set(target, {})
  }
  return versions.get(target)
}

export class NoticeStopped extends Error {}

// Diagnostic reads wait for earlier publications but never delay new ones.
// Only the real operation advances the tail. In particular neither a timeout
// nor an abort allows a second writer past an unconfirmed rename.
export async function scheduleNotice(target, work, { signal, timeoutMs, diagnostic = false, current }) {
  const budget = timeoutMs > 0 && timeoutMs <= 5000 ? timeoutMs : 5000
  const end = performance.now() + budget
  if (signal?.aborted) throw new NoticeStopped('cancelled')
  const same = [...pool].filter(task => task.target === target)
  if (pool.size >= 16 || same.length >= 8) throw new NoticeStopped('busy')
  const previous = same.findLast(task => !task.diagnostic)?.tail ?? Promise.resolve()
  const stopped = Promise.withResolvers()
  let failure, dispatched = false
  function stop(status) {
    failure ??= new NoticeStopped(dispatched ? 'unknown' : status)
    stopped.reject(failure)
  }
  function check() {
    if (signal?.aborted || current && !current()) stop('cancelled')
    if (performance.now() >= end) stop('timeout')
    if (failure) throw failure
  }
  check.handoff = () => {
    check()
    dispatched = true
  }
  const cancel = () => stop('cancelled')
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => stop('timeout'), budget)
  const run = previous.then(async () => {
    check()
    const value = await work(check)
    check()
    return value
  })
  const task = { target, diagnostic, tail: run.then(done, done) }
  pool.add(task)
  function done() { pool.delete(task) }
  try { return await Promise.race([run, stopped.promise]) }
  finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}
