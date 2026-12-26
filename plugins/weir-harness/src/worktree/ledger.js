// Lane ledger: the single source of truth for lane state, one JSON file per
// repository under the lane root. Written only here, atomically (temp file +
// rename) under an O_EXCL lock file, so several sessions on one repository
// never lose each other's updates. A ledger that does not parse is never
// rebuilt silently: it is copied aside and every operation fails with
// LEDGER_CORRUPT until the user runs /worktree reconcile --rebuild.
import { closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { WORKTREE_CODES, WorktreeError } from './errors.js'
import { STATES } from './state.js'

export const LEDGER_FILE = 'lanes.json'
export const LOCK_FILE = '.lock'
export const SCHEMA_VERSION = 1
const STALE_LOCK_MS = 30_000
const LOCK_WAIT_MS = 10_000
const LOCK_STEP_MS = 25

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

  /** @param {string} stage */
  function lockFailure(stage) {
    return new WorktreeError(WORKTREE_CODES.LOCK_FAILED, `ledger lock ${stage} failed`, {
      next: { waitFor: 'user', hint: 'verify lock ownership, permissions and repository state before retrying' },
    })
  }

  /** @param {import('node:fs').Stats} expected */
  function verifyIdentity(expected) {
    const actual = lstatSync(lockFile)
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino ||
        actual.ctimeMs !== expected.ctimeMs || actual.mtimeMs !== expected.mtimeMs || actual.size !== expected.size) {
      throw lockFailure('identity check')
    }
  }

  /** @param {number} deadline */
  function inspectOwner(deadline) {
    const identity = statSync(lockFile)
    if (now() - identity.mtimeMs <= STALE_LOCK_MS) return
    verifyIdentity(identity)
    const record = readFileSync(lockFile, 'utf8')
    const owner = JSON.parse(record)?.pid
    if (!Number.isSafeInteger(owner) || owner <= 0) throw lockFailure('owner check')
    // Git publication may outlive the stale window. Only ESRCH proves death.
    try { process.kill(owner, 0); return } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'ESRCH') throw lockFailure('liveness check')
    }
    if (readFileSync(lockFile, 'utf8') !== record) throw lockFailure('owner check')
    verifyIdentity(identity)
    if (performance.now() < deadline) unlinkSync(lockFile)
  }

  /** @param {number} fd */
  function initialize(fd) {
    let identity
    let record
    try {
      try {
        record = JSON.stringify({ pid, at: now(), token: randomUUID() })
        writeFileSync(fd, record)
      } finally {
        try { identity = fstatSync(fd) } finally { closeSync(fd) }
      }
      return { identity, record }
    } catch {
      if (identity) {
        // A failed close may already have freed the descriptor. Never retry blindly.
        try {
          const pending = fstatSync(fd)
          if (pending.dev === identity.dev && pending.ino === identity.ino) closeSync(fd)
        } catch { /* already closed or no longer verifiable */ }
        try { verifyIdentity(identity); unlinkSync(lockFile) } catch { /* never remove an uncertain lock */ }
      }
      throw lockFailure('initialization')
    }
  }

  async function acquire() {
    const deadline = performance.now() + LOCK_WAIT_MS
    try { mkdirSync(directory, { recursive: true }) } catch { throw lockFailure('directory preparation') }
    for (let attempt = 0; attempt < LOCK_WAIT_MS / LOCK_STEP_MS; attempt++) {
      if (performance.now() >= deadline) break
      let fd
      try { fd = openSync(lockFile, 'wx') } catch (error) {
        if (/** @type {any} */ (error)?.code !== 'EEXIST') throw lockFailure('creation')
      }
      if (fd !== undefined) {
        const lock = initialize(fd)
        if (performance.now() < deadline) return lock
        release(lock)
        break
      }
      try {
        inspectOwner(deadline)
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== 'ENOENT') throw lockFailure('inspection or recovery')
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) break
      await sleep(Math.min(remaining, LOCK_STEP_MS))
    }
    throw new WorktreeError(WORKTREE_CODES.LOCK_TIMEOUT, 'ledger lock acquisition exceeded its budget')
  }

  /** @param {ReturnType<typeof initialize>} lock */
  function verifyOwned(lock) {
    try {
      verifyIdentity(lock.identity)
      if (readFileSync(lockFile, 'utf8') !== lock.record) throw lockFailure('record check')
      verifyIdentity(lock.identity)
    } catch { throw lockFailure('ownership check') }
  }

  /** @param {ReturnType<typeof initialize>} lock */
  function release(lock) {
    verifyOwned(lock)
    try { unlinkSync(lockFile) } catch { throw lockFailure('release') }
  }

  /**
   * @param {{ schemaVersion: number, seq: number, lanes: any[], watches?: any[] }} value
   * @param {ReturnType<typeof initialize>} lock
   */
  function write(value, lock) {
    const problem = validateLedger(value)
    if (problem) throw new Error(`refusing to write an invalid ledger: ${problem}`)
    const temp = `${file}.${pid}.${now()}.tmp`
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
    try {
      verifyOwned(lock)
      renameSync(temp, file)
    } catch (error) {
      try { unlinkSync(temp) } catch { /* preserve publication failure */ }
      throw error
    }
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
      const lock = await acquire()
      try {
        verifyOwned(lock)
        const current = structuredClone(read())
        const outcome = await mutate(current) ?? {}
        if (outcome.ledger) write(outcome.ledger, lock)
        return outcome.result
      } finally {
        release(lock)
      }
    },
    /**
     * Replace the ledger wholesale without reading the old (possibly corrupt)
     * file. The producer runs under the lock so rebuild snapshots cannot age
     * while waiting for a worktree publisher. It must not call the ledger.
     * @template {{ schemaVersion: number, seq: number, lanes: any[], watches?: any[] }} T
     * @param {() => T | Promise<T>} produce
     * @returns {Promise<T>}
     */
    async replace(produce) {
      const lock = await acquire()
      try {
        verifyOwned(lock)
        const value = await produce()
        write(value, lock)
        return value
      } finally {
        release(lock)
      }
    },
  }
}
