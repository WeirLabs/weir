// Lane ledger: the single source of truth for lane state, one JSON file per
// repository under the lane root. Written only here, atomically (temp file +
// rename) under an O_EXCL lock file, so several sessions on one repository
// never lose each other's updates. A ledger that does not parse is never
// rebuilt silently: it is copied aside and every operation fails with
// LEDGER_CORRUPT until the user runs /worktree reconcile --rebuild.
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORKTREE_CODES, WorktreeError } from './errors.js'
import { STATES } from './state.js'

export const LEDGER_FILE = 'lanes.json'
export const LOCK_FILE = '.lock'
export const SCHEMA_VERSION = 1
const STALE_LOCK_MS = 30_000
const LOCK_WAIT_MS = 10_000

/** @returns {{ schemaVersion: number, seq: number, lanes: any[], watches: any[] }} */
export function emptyLedger() {
  return { schemaVersion: SCHEMA_VERSION, seq: 0, lanes: [], watches: [] }
}

/**
 * Schema check: shape errors are corruption, not something to repair.
 * @param {any} value
 */
export function validateLedger(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'ledger is not an object'
  if (value.schemaVersion !== SCHEMA_VERSION) return `unsupported schemaVersion ${JSON.stringify(value.schemaVersion)}`
  if (!Number.isSafeInteger(value.seq) || value.seq < 0) return 'seq must be a non-negative integer'
  if (!Array.isArray(value.lanes)) return 'lanes must be an array'
  const ids = new Set()
  for (const [index, lane] of value.lanes.entries()) {
    if (!lane || typeof lane.id !== 'string' || !lane.id) return `lanes[${index}] has no id`
    if (ids.has(lane.id)) return `duplicate lane id ${lane.id}`
    ids.add(lane.id)
    if (!STATES.includes(lane.state)) return `lane ${lane.id} has unknown state ${JSON.stringify(lane.state)}`
    if (typeof lane.path !== 'string' || typeof lane.branch !== 'string') return `lane ${lane.id} lacks path/branch`
  }
  if (value.watches !== undefined) {
    if (!Array.isArray(value.watches)) return 'watches must be an array'
    for (const [index, watch] of value.watches.entries()) {
      if (!watch || typeof watch !== 'object') return `watches[${index}] is not an object`
      if (typeof watch.id !== 'string' || !watch.id) return `watches[${index}] has no id`
      if (typeof watch.laneId !== 'string' || !watch.laneId) return `watches[${index}] has no laneId`
      if (typeof watch.sessionId !== 'string' || !watch.sessionId) return `watches[${index}] has no sessionId`
      if (!Array.isArray(watch.states) || watch.states.length === 0 || watch.states.some((state) => typeof state !== 'string')) return `watches[${index}] has an invalid states list`
      if (!Number.isFinite(watch.createdAt) || !Number.isFinite(watch.expiresAt)) return `watches[${index}] lacks createdAt/expiresAt`
    }
  }
  return null
}

/**
 * @param {string} directory - absolute lane root (`<repo>/<worktreeRoot>`)
 * @param {{ now?: () => number, sleep?: (ms: number) => Promise<void>, pid?: number }} [options]
 */
export function createLedger(directory, options = {}) {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const pid = options.pid ?? process.pid
  const file = join(directory, LEDGER_FILE)
  const lockFile = join(directory, LOCK_FILE)

  /** @param {{ verify?: boolean }} [opts] @returns {{ schemaVersion: number, seq: number, lanes: any[], watches: any[] }} */
  function read({ verify = false } = {}) {
    let text
    try { text = readFileSync(file, 'utf8') } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') return emptyLedger()
      throw error
    }
    let parsed
    let problem = null
    try {
      parsed = JSON.parse(text)
      problem = validateLedger(parsed)
    } catch (error) {
      problem = `invalid JSON (${/** @type {any} */ (error)?.message ?? error})`
    }
    if (problem) {
      if (verify) throw new WorktreeError(WORKTREE_CODES.LEDGER_CORRUPT, `${file}: ${problem}`)
      const backup = backupCorrupt()
      throw new WorktreeError(WORKTREE_CODES.LEDGER_CORRUPT, `${file}: ${problem}. A copy is kept at ${backup}; the ledger is not rebuilt automatically`, {
        next: { waitFor: 'user', hint: 'the user rebuilds the ledger from git with /worktree reconcile --rebuild' },
      })
    }
    // A ledger written before watches existed reads as holding none; the
    // field rides along on the next write (unknown top-level fields round-trip).
    parsed.watches ??= []
    return parsed
  }

  /** One backup per corrupt file version (keyed by mtime), never a stream of copies. */
  function backupCorrupt() {
    const stamp = Math.trunc(statSync(file).mtimeMs)
    const backup = `${file}.corrupt-${stamp}`
    if (!existsSync(backup)) copyFileSync(file, backup)
    return backup
  }

  async function acquire() {
    mkdirSync(directory, { recursive: true })
    const deadline = now() + LOCK_WAIT_MS
    for (;;) {
      try {
        const fd = openSync(lockFile, 'wx')
        writeFileSync(fd, JSON.stringify({ pid, at: now() }))
        closeSync(fd)
        return
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error
      }
      // Git publication may hold the ledger lock beyond the stale window.
      // Age alone is not evidence that a still-live process lost its lock.
      try {
        if (now() - statSync(lockFile).mtimeMs > STALE_LOCK_MS) {
          let owner
          try { owner = JSON.parse(readFileSync(lockFile, 'utf8')).pid } catch { /* incomplete lock record */ }
          let alive = false
          if (Number.isSafeInteger(owner) && owner > 0) {
            try { process.kill(owner, 0); alive = true } catch (error) { alive = /** @type {any} */ (error)?.code !== 'ESRCH' }
          }
          if (!alive) {
            unlinkSync(lockFile)
            continue
          }
        }
      } catch {
        continue
      }
      if (now() > deadline) throw new WorktreeError(WORKTREE_CODES.LOCK_TIMEOUT, `ledger lock ${lockFile} is held by another writer`)
      await sleep(25)
    }
  }

  function release() {
    try {
      unlinkSync(lockFile)
    } catch {
      // already gone (stolen as stale): nothing to release
    }
  }

  /** @param {{ schemaVersion: number, seq: number, lanes: any[], watches?: any[] }} value */
  function write(value) {
    const problem = validateLedger(value)
    if (problem) throw new Error(`refusing to write an invalid ledger: ${problem}`)
    const temp = `${file}.${pid}.${now()}.tmp`
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
    renameSync(temp, file)
  }

  return {
    file,
    directory,
    read,
    /**
     * Read–modify–write under the lock. `mutate` receives a deep copy and
     * returns the new ledger (or undefined to keep it); a throw aborts the
     * update and leaves the file byte-identical.
     * @template T
     * @param {(ledger: { schemaVersion: number, seq: number, lanes: any[], watches: any[] }) => ({ ledger?: any, result?: T } | void | Promise<{ ledger?: any, result?: T } | void>)} mutate
     * @returns {Promise<T | undefined>}
     */
    async update(mutate) {
      await acquire()
      try {
        const current = structuredClone(read())
        const outcome = await mutate(current) ?? {}
        if (outcome.ledger) write(outcome.ledger)
        return outcome.result
      } finally {
        release()
      }
    },
    /**
     * Replace the ledger wholesale without reading the old (possibly corrupt)
     * file. A producer runs under the lock so rebuild snapshots cannot age
     * while waiting for a worktree publisher. It must not call the ledger.
     * @template {{ schemaVersion: number, seq: number, lanes: any[], watches?: any[] }} T
     * @param {T | (() => T | Promise<T>)} replacement
     * @returns {Promise<T>}
     */
    async replace(replacement) {
      await acquire()
      try {
        const value = typeof replacement === 'function' ? await replacement() : replacement
        write(value)
        return value
      } finally {
        release()
      }
    },
  }
}
