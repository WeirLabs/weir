import { TasteContractError } from './store/contracts.js'

const unavailable = code => new TasteContractError(code, 'Session information is unavailable.')
const capacity = Symbol.for('weir.taste.pendingSessionQueries')
const active = globalThis[capacity] ??= new Set()

// Limit the underlying Host calls, not just their subscribers. No backlog:
// saturated mounts reject new work. Late completion releases capacity only.
export class SessionQueries {
  #jobs = new Map()
  #closed = false
  constructor(query) { this.query = query }

  close() {
    this.#closed = true
    for (const job of this.#jobs.values()) job.stop('STORE_CLOSED')
  }

  async run(method, id, deadline, current = () => true) {
    if (this.#closed) throw unavailable('STORE_CLOSED')
    if (performance.now() >= deadline) throw unavailable('TIMEOUT')
    if (!this.query?.[method]) return null
    const key = `${method}:${id}`
    let job = this.#jobs.get(key)
    if (!job) {
      if (this.#jobs.size >= 4 || active.size >= 8) throw unavailable('BUSY')
      const controller = new AbortController(), waiters = new Set()
      const token = {}
      job = { deadline, current, waiters, stop(code, value) {
        for (const finish of waiters) finish(code, value)
        if (code) controller.abort()
      } }
      this.#jobs.set(key, job)
      active.add(token)
      const finish = (code, value) => {
        active.delete(token)
        this.#jobs.delete(key)
        job.stop(code, value)
      }
      Promise.resolve().then(() => {
        if (this.#closed || !current() || performance.now() >= deadline) throw unavailable('STALE')
        // Only traceSession accepts cancellation, as a positional AbortSignal.
        return method === 'traceSession'
          ? this.query.traceSession(id, controller.signal)
          : this.query.readSession(id)
      }).then(value => finish(null, value), () => finish('SESSION_UNAVAILABLE'))
    }
    if (!job.current() || !current()) throw unavailable('STALE')
    if (job.waiters.size >= 32 || performance.now() >= job.deadline) throw unavailable('BUSY')
    const until = Math.min(deadline, job.deadline)
    return new Promise((resolve, reject) => {
      const finish = (code, value) => {
        clearTimeout(timer)
        job.waiters.delete(finish)
        if (!code && performance.now() >= until) code = 'TIMEOUT'
        if (code) reject(unavailable(code))
        else resolve(value)
      }
      const timer = setTimeout(() => {
        if (until === job.deadline) job.stop('TIMEOUT')
        else finish('TIMEOUT')
      }, Math.ceil(until - performance.now()))
      job.waiters.add(finish)
    })
  }
}
