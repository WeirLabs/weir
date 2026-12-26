// The capability Storage Module (design D2): a deep module whose Interface is
// read(unit), commit(unit, expectedRevision, mutate) and publishPointer(scope,
// next). Locking, stale-lock reclamation, temp cleanup, schema checks and the
// platform gate stay inside; the filesystem Adapter is the only seam.
// A committed result also reports the payload its CAS replaced (`committedOver`,
// read under the same per-unit lock that performed the write): the store is the
// only component that can prove a write's "before" state without a race, so no
// caller may re-derive it from an unlocked read.
import { join } from 'node:path'
import { createNodeFs, createNodeSyncFs } from './fs-adapter.js'
import { createLiveness } from './liveness.js'
import { createLockProtocol, createSyncLock } from './lock.js'
import { validPresetPayload } from './enumerate.js'
import { isFileSegment, isSegment, resolveStoreRoot, unitLayout } from './paths.js'
import { decodeRecord, digestOf, encodeRecord } from './record.js'

/**
 * Platforms whose rename/fsync/link matrix row is EXECUTED (C-1.10 §6 darwin
 * row; win32 row: openspec windows-platform-adaptation — hard-link EEXIST,
 * rename-replace, file fsync and kill(pid,0) verified on NTFS with Node v24.
 * Directory fsync is skipped on win32, see fs-adapter.js).
 */
export const SUPPORTED_PLATFORMS = Object.freeze(['darwin', 'win32'])

const NOTICE_BYTES = 256 * 1024
const AUTHORITY_BYTES = 2 * 1024 * 1024
// Mounts and remote reads can open distinct store handles. A logical timeout
// must not free physical capacity or turn a late rename into proven absence.
const publishing = new Set()
let active = 0
function bounded(record, deadlineMs, task, requestCheck, writing = false) {
  if (active >= 64) {
    if (writing) return Promise.resolve({ status: 'locked', reason: 'busy' })
    throw new Error('authority store busy')
  }
  const deadline = performance.now() + deadlineMs
  let expired = false, handed = false, reason = 'locked'
  const check = () => {
    if (expired || performance.now() >= deadline) throw new Error('authority deadline')
    requestCheck?.()
  }
  check.contended = value => { reason = value }
  check.handoff = () => {
    check()
    requestCheck?.handoff?.()
    handed = true
    publishing.add(record)
  }
  active++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      expired = true
      if (handed) reject(new Error('publication unknown'))
      else if (writing) resolve({ status: 'locked', reason })
      else reject(new Error('authority deadline'))
    }, deadlineMs)
    const finish = () => {
      clearTimeout(timer)
      if (handed) publishing.delete(record)
      active--
    }
    task(check).then(value => { finish(); resolve(value) }, error => {
      finish()
      if (writing && !handed && performance.now() >= deadline) resolve({ status: 'locked', reason })
      else reject(error)
    })
  })
}
const authority = unit => ['selection', 'inherited', 'defaults', 'mcp-registry', 'skill-scan-paths'].includes(unit.kind)
const limitFor = unit => unit.kind === 'notice' ? NOTICE_BYTES : authority(unit) ? AUTHORITY_BYTES : undefined

/**
 * @typedef {import('./paths.js').Unit} Unit
 * @typedef {import('./record.js').Receipt} Receipt
 * @typedef {import('./record.js').RecordRead} RecordRead
 * @typedef {{ requestId?: string, requestDigest?: string, check?: (() => void) & { handoff?: () => void } }} RequestRef
 * @typedef {{ status: 'committed', revision: number, payload: unknown, receipt: Receipt|null, committedOver: unknown }
 *   | { status: 'duplicate', revision: number, receipt: Receipt }
 *   | { status: 'revision-conflict', revision: number }
 *   | { status: 'request-conflict', receipt: Receipt }
 *   | { status: 'locked', reason: string }
 *   | { status: 'unreadable', kind: 'corrupt'|'unknown-schema'|'torn' }
 *   | { status: 'generation-exists' }
 *   | { status: 'unsupported', reason: string }
 *   | { status: 'write-failed', error: unknown }} CommitResult
 */

/** @param {unknown} error @param {...string} codes */
const hasCode = (error, ...codes) => codes.includes(/** @type {{ code?: string }} */ (error)?.code ?? '')

/**
 * @param {{
 *   profileContext?: unknown,
 *   root?: string,
 *   platform?: string,
 *   fs?: import('./fs-adapter.js').StoreFs,
 *   liveness?: import('./liveness.js').Liveness,
 *   leaseMs?: number,
 *   deadlineMs?: number,
 *   now?: () => number,
 *   token?: () => string,
 * }} options
 */
export function openCapabilityStore(options) {
  const fs = options.fs ?? createNodeFs()
  const liveness = options.liveness ?? createLiveness()
  const now = options.now ?? Date.now
  const platform = options.platform ?? process.platform
  const located = typeof options.root === 'string' ? { supported: true, root: options.root } : resolveStoreRoot(options.profileContext)
  /** @type {{ supported: true, root: string } | { supported: false, reason: string }} */
  const support = !SUPPORTED_PLATFORMS.includes(platform)
    ? { supported: false, reason: `platform-unsupported:${platform}` }
    : /** @type {any} */ (located)
  const lock = createLockProtocol({ fs, liveness, leaseMs: options.leaseMs, deadlineMs: options.deadlineMs, now, token: options.token })
  // The synchronous path (capabilities-deepening D4): same root/layout/record
  // schema, the sync fs counterpart and the nominal-lease sync lock — acquired,
  // used and released in one blocking segment, contention fails closed.
  const syncFs = options.syncFs ?? createNodeSyncFs()
  const syncLock = createSyncLock({ fs: syncFs, now, token: options.token })
  /** @type {Map<string, Promise<unknown>>} */
  const queues = new Map()

  /** @param {Unit} unit */
  function locate(unit) {
    const layout = unitLayout(unit)
    if (!support.supported) return { layout, dir: '', record: '' }
    const dir = join(support.root, ...layout.segments)
    return { layout, dir, record: join(dir, `${layout.name}.json`) }
  }

  /** Per-unit in-process FIFO in front of the file lock. @template T @param {string} key @param {() => Promise<T>} task @returns {Promise<T>} */
  function serialize(key, task) {
    const previous = queues.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.catch(() => {})
    queues.set(key, tail)
    tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
    return run
  }

  /** @param {string} path @param {number} [maxBytes] @returns {Promise<RecordRead>} */
  async function readRecord(path, maxBytes) {
    let text
    try {
      text = await fs.readText(path, maxBytes)
      if (maxBytes !== undefined && Buffer.byteLength(text) > maxBytes) throw new Error('capability file exceeds limit')
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return { kind: 'absent', revision: 0 }
      throw error
    }
    return decodeRecord(text)
  }

  /**
   * @param {Unit} unit
   * @returns {Promise<RecordRead | { kind: 'unsupported', reason: string }>}
   */
  async function read(unit) {
    const { record } = locate(unit)
    if (!support.supported) return { kind: 'unsupported', reason: support.reason }
    if (!authority(unit)) return readRecord(record, limitFor(unit))
    return bounded(record, options.deadlineMs ?? 5000, async check => {
      if (publishing.has(record)) throw new Error('publication unknown')
      const result = await readRecord(record, AUTHORITY_BYTES)
      check()
      if (publishing.has(record)) throw new Error('publication unknown')
      return result
    })
  }

  /** Hold the accepted-selection unit lock during the preset CAS. Apply takes
   * this same lock, so its revision cannot change between confirmation and
   * publication. Called only under namespace guard (namespace → selection → preset).
   * @param {string} sessionId @param {(record: RecordRead) => Promise<any>} task
   */
  async function withSelectionSnapshot(sessionId, task) {
    const { layout, dir, record } = locate({ kind: 'selection', sessionId })
    if (!support.supported) return { status: 'unsupported', reason: support.reason }
    return serialize(layout.key, async () => {
      await fs.mkdirp(dir)
      const acquired = await lock.acquire(dir, layout.name)
      if (!acquired.ok) return { status: acquired.reason.includes('unreadable') || acquired.reason.includes('unknown-schema') ? 'unreadable' : 'locked', reason: acquired.reason }
      try {
        await lock.cleanup(dir, layout.name, acquired.token)
        let current
        try { current = await readRecord(record, AUTHORITY_BYTES) }
        catch (error) { return { status: 'unreadable', reason: String(error) } }
        if (current.kind !== 'ok' && current.kind !== 'absent') return { status: 'unreadable', kind: current.kind }
        return await task(current)
      } finally {
        await lock.release(dir, layout.name, acquired.token).catch(() => {})
      }
    })
  }
  /** Serialize a preset namespace before touching any per-ID lock. The reserved
   * .namespace directory cannot be a legal preset ID or a JSON record stem.
   * @param {'global'|'workspace'} scope @param {string|undefined} workspaceKey
   * @param {(view: { scan: () => Promise<any> }) => Promise<any>} task
   */
  async function withPresetNamespace(scope, workspaceKey, task) {
    const layout = unitLayout(scope === 'global'
      ? { kind: 'preset', scope, presetId: 'probe' }
      : { kind: 'preset', scope, workspaceKey, presetId: 'probe' })
    if (!support.supported) return { status: 'unsupported', reason: support.reason }
    const dir = join(support.root, ...layout.segments)
    const guardDir = join(dir, '.namespace')
    return serialize(`${layout.segments.join('/')}/.namespace`, async () => {
      let taskStarted = false
      try {
        await fs.mkdirp(guardDir)
        const acquired = await lock.acquire(guardDir, 'writer')
        if (!acquired.ok) return { status: acquired.reason.includes('unreadable') || acquired.reason.includes('unknown-schema') ? 'unreadable' : 'locked', reason: acquired.reason }
        try {
          await lock.cleanup(guardDir, 'writer', acquired.token)
          const scan = async () => {
            const activeById = new Map()
            const names = new Map()
            const occupiedIds = new Set()
            let entries
            try { entries = await fs.readdir(dir) }
            catch (error) { return { status: 'unreadable', reason: String(error) } }
            for (const entry of entries) {
              const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.json$/.exec(entry)
              if (!match) continue
              const presetId = match[1]
              occupiedIds.add(presetId)
              // ENOENT is not an empty record: only a completed deletion is a
              // tombstone. An external mutation during the scan fails closed.
              let text
              try { text = await fs.readText(join(dir, entry)) }
              catch (error) { return { status: 'unreadable', presetId, reason: String(error) } }
              const record = decodeRecord(text)
              if (record.kind !== 'ok') return { status: 'unreadable', presetId, kind: record.kind }
              const doc = record.payload
              if (doc && typeof doc === 'object' && !Array.isArray(doc) && doc.deleted === true) continue
              if (!validPresetPayload(doc)) return { status: 'unreadable', presetId, kind: 'invalid-preset' }
              activeById.set(presetId, { revision: record.revision, document: doc })
              const ids = names.get(doc.name) ?? []
              ids.push(presetId)
              names.set(doc.name, ids)
            }
            return { status: 'ok', activeById, names, occupiedIds }
          }
          taskStarted = true
          return await task({ scan })
        } finally {
          await lock.release(guardDir, 'writer', acquired.token).catch(() => {})
        }
      } catch (error) {
        if (taskStarted) throw error
        return { status: 'unreadable', reason: String(error) }
      }
    })
  }
  /**
   * @param {Unit} unit
   * @param {number} expectedRevision
   * @param {(payload: unknown, info: { revision: number }) => unknown | Promise<unknown>} mutate
   * @param {RequestRef} request
   * @param {((ctx: { dir: string, ownerToken: string }) => Promise<'ok'|'generation-exists'>) | null} prepare
   * @returns {Promise<CommitResult>}
   */
  async function transact(unit, expectedRevision, mutate, request, prepare) {
    const { layout, dir, record } = locate(unit)
    if (!support.supported) return { status: 'unsupported', reason: support.reason }
    const { requestId, requestDigest, check: requestCheck } = request
    if (requestId !== undefined && (typeof requestId !== 'string' || requestId.length === 0 || typeof requestDigest !== 'string')) {
      throw new TypeError('requestId requires a non-empty id and a requestDigest')
    }
    const run = check => serialize(layout.key, async () => {
      check?.()
      await fs.mkdirp(dir)
      check?.()
      const acquired = await lock.acquire(dir, layout.name, check)
      if (!acquired.ok) return { status: 'locked', reason: acquired.reason }
      try {
        check?.()
        await lock.cleanup(dir, layout.name, acquired.token, check)
        check?.()
        const maxBytes = limitFor(unit)
        const current = await readRecord(record, maxBytes)
        if (current.kind !== 'ok' && current.kind !== 'absent') return { status: 'unreadable', kind: current.kind }
        const receipts = current.kind === 'ok' ? current.receipts : []
        if (requestId !== undefined) {
          const prior = receipts.find(r => r.requestId === requestId)
          if (prior) return prior.requestDigest === requestDigest ? { status: 'duplicate', revision: prior.revision, receipt: prior } : { status: 'request-conflict', receipt: prior }
        }
        if (current.revision !== expectedRevision) return { status: 'revision-conflict', revision: current.revision }
        const revision = current.revision + 1
        // Notice mutation may inject a message, so checking only before
        // rename would catch a lost lock after the first irreversible step.
        if (check && !await lock.owns(dir, layout.name, acquired.token)) return { status: 'locked', reason: 'lock-changed' }
        check?.()
        const payload = await mutate(current.kind === 'ok' ? current.payload : undefined, { revision: current.revision })
        check?.()
        if (prepare) {
          const prepared = await prepare({ dir, ownerToken: acquired.token })
          if (prepared !== 'ok') return { status: prepared }
        }
        /** @type {Receipt|null} */
        const receipt = requestId === undefined ? null : { requestId, requestDigest: /** @type {string} */ (requestDigest), revision, acceptedAt: now() }
        const next = encodeRecord(revision, payload, receipt ? [...receipts, receipt] : receipts)
        const temp = join(dir, `${layout.name}.${acquired.token}.tmp`)
        try {
          const text = JSON.stringify(next)
          if (maxBytes !== undefined && Buffer.byteLength(text) > maxBytes) throw new Error('capability file exceeds limit')
          check?.()
          await fs.createExclusive(temp, text)
          check?.()
          await fs.fsyncFile(temp)
          if (authority(unit)) {
            const latest = await readRecord(record, maxBytes)
            if (latest.kind !== current.kind || (current.kind === 'ok' && latest.digest !== current.digest)) throw new Error('authority changed')
          }
          if (check && !await lock.owns(dir, layout.name, acquired.token)) throw new Error('lock changed')
          check?.()
        } catch (error) {
          await fs.unlink(temp).catch(() => {})
          return { status: 'write-failed', error }
        }
        try {
          check?.handoff?.()
          await fs.rename(temp, record, check)
          await fs.fsyncDir(dir)
        } catch (error) {
          await fs.unlink(temp).catch(() => {})
          if (hasCode(error, 'EXDEV')) return { status: 'unsupported', reason: 'cross-device' }
          const settled = await readRecord(record, maxBytes).catch(() => null)
          if (check && (!settled || !['ok', 'absent'].includes(settled.kind))) throw new Error('publication unknown')
          if (settled?.kind !== 'ok' || settled.digest !== next.digest) return { status: 'write-failed', error }
        }
        // The payload the CAS replaced, read under this same lock — the only
        // provable "before" authority of this write (undefined: no record).
        return { status: 'committed', revision, payload, receipt, committedOver: current.kind === 'ok' ? current.payload : undefined }
      } finally {
        await lock.release(dir, layout.name, acquired.token).catch(() => {})
      }
    })
    return authority(unit) ? bounded(record, options.deadlineMs ?? 5000, run, requestCheck, true) : run(requestCheck)
  }

  /**
   * @param {Unit} unit @param {number} expectedRevision
   * @param {(payload: unknown, info: { revision: number }) => unknown | Promise<unknown>} mutate
   * @param {RequestRef} [request]
   */
  const commit = (unit, expectedRevision, mutate, request = {}) => transact(unit, expectedRevision, mutate, request, null)

  /**
   * Publish an immutable content generation and switch `active.json` to it.
   * The generation is written and fsynced under the unit lock after the CAS
   * check, so a conflicting publisher never leaves a generation behind; the
   * pointer, provenance and receipt live in the one renamed file.
   * @param {string} scope
   * @param {{ expectedRevision: number, generationId: string, files: Record<string, string>, provenance?: unknown } & RequestRef} next
   */
  function publishPointer(scope, next) {
    const { expectedRevision, generationId, files, provenance, requestId, requestDigest } = next
    if (!isSegment(generationId)) throw new TypeError(`invalid generation id: ${String(generationId)}`)
    const names = Object.keys(files ?? {})
    if (!names.every(isFileSegment) || !names.every(name => typeof files[name] === 'string')) throw new TypeError('invalid generation files')
    const manifest = Object.fromEntries(names.sort().map(name => [name, digestOf(files[name])]))
    return transact({ kind: 'distribution', scope }, expectedRevision, () => ({ generationId, manifest, provenance: provenance ?? null }), { requestId, requestDigest }, async ({ dir }) => {
      const generations = join(dir, 'generations')
      const target = join(generations, generationId)
      await fs.mkdirp(generations)
      if ((await fs.readdir(generations)).includes(generationId)) return 'generation-exists'
      await fs.mkdirp(target)
      for (const name of names) {
        const path = join(target, name)
        await fs.createExclusive(path, files[name])
        await fs.fsyncFile(path)
      }
      await fs.fsyncDir(target)
      await fs.fsyncDir(generations)
      return 'ok'
    })
  }

  /** @param {Unit} unit */
  async function inspect(unit) {
    const { layout, dir } = locate(unit)
    if (!support.supported) return { kind: 'unsupported', reason: support.reason }
    return lock.inspect(dir, layout.name)
  }

  /** @param {Unit} unit @param {'lock'|'recover'} which @param {string|null} ownerToken */
  async function clear(unit, which, ownerToken) {
    const { layout, dir } = locate(unit)
    if (!support.supported) return 'unsupported'
    return serialize(layout.key, () => lock.clear(dir, layout.name, which, ownerToken))
  }

  /** Synchronous record read — the same decode/fail-closed semantics as
   * readRecord, blocking. @param {string} path @returns {RecordRead} */
  function readRecordSync(path) {
    let text
    try {
      text = syncFs.readTextSync(path)
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return { kind: 'absent', revision: 0 }
      throw error
    }
    return decodeRecord(text)
  }

  /**
   * Synchronous read (capabilities-deepening D4): the listener path may not
   * yield the event loop. Same unit layout, same record schema, same
   * fail-closed kinds as the async read.
   * @param {Unit} unit
   * @returns {RecordRead | { kind: 'unsupported', reason: string }}
   */
  function readSync(unit) {
    const { record } = locate(unit)
    if (!support.supported) return { kind: 'unsupported', reason: support.reason }
    return readRecordSync(record)
  }

  /**
   * Synchronous CAS commit (capabilities-deepening D4), mirroring transact's
   * step order: lock → dedup the request receipt → CAS the revision → mutate
   * → temp+fsync → rename → directory fsync. The sync lock is the nominal-
   * lease convention (acquired, used, released in one blocking segment):
   * contention fails closed as 'locked' — never a backoff, never a second
   * reclamation protocol. `mutate` must be synchronous.
   * @param {Unit} unit
   * @param {number} expectedRevision
   * @param {(payload: unknown, info: { revision: number }) => unknown} mutate
   * @param {RequestRef} [request]
   * @returns {CommitResult}
   */
  function commitSync(unit, expectedRevision, mutate, request = {}) {
    const { layout, dir, record } = locate(unit)
    if (!support.supported) return { status: 'unsupported', reason: support.reason }
    const { requestId, requestDigest } = request
    if (requestId !== undefined && (typeof requestId !== 'string' || requestId.length === 0 || typeof requestDigest !== 'string')) {
      throw new TypeError('requestId requires a non-empty id and a requestDigest')
    }
    syncFs.mkdirpSync(dir)
    const acquired = syncLock.acquire(dir, layout.name)
    if (!acquired.ok) return { status: 'locked', reason: acquired.reason }
    try {
      const current = readRecordSync(record)
      if (current.kind !== 'ok' && current.kind !== 'absent') return { status: 'unreadable', kind: current.kind }
      const receipts = current.kind === 'ok' ? current.receipts : []
      if (requestId !== undefined) {
        const prior = receipts.find(r => r.requestId === requestId)
        if (prior) return prior.requestDigest === requestDigest ? { status: 'duplicate', revision: prior.revision, receipt: prior } : { status: 'request-conflict', receipt: prior }
      }
      if (current.revision !== expectedRevision) return { status: 'revision-conflict', revision: current.revision }
      const revision = current.revision + 1
      const payload = mutate(current.kind === 'ok' ? current.payload : undefined, { revision: current.revision })
      /** @type {Receipt|null} */
      const receipt = requestId === undefined ? null : { requestId, requestDigest: /** @type {string} */ (requestDigest), revision, acceptedAt: now() }
      const next = encodeRecord(revision, payload, receipt ? [...receipts, receipt] : receipts)
      const temp = join(dir, `${layout.name}.${acquired.token}.tmp`)
      try {
        syncFs.writeFullSync(temp, JSON.stringify(next))
        syncFs.fsyncFileSync(temp)
      } catch (error) {
        try { syncFs.unlinkSync(temp) } catch { /* the temp may never have landed */ }
        return { status: 'write-failed', error }
      }
      try {
        syncFs.renameSync(temp, record)
        syncFs.fsyncDirSync(dir)
      } catch (error) {
        try { syncFs.unlinkSync(temp) } catch { /* the temp may never have landed */ }
        if (hasCode(error, 'EXDEV')) return { status: 'unsupported', reason: 'cross-device' }
        // Same indeterminate settle-check as the async path: the rename may or
        // may not have landed — only a digest match proves it did.
        let settled
        try { settled = readRecordSync(record) } catch { settled = null }
        if (settled?.kind !== 'ok' || settled.digest !== next.digest) return { status: 'write-failed', error }
      }
      // Same committed-over authority as the async path (one typedef, both writes).
      return { status: 'committed', revision, payload, receipt, committedOver: current.kind === 'ok' ? current.payload : undefined }
    } finally {
      try { syncLock.release(dir, layout.name, acquired.token) } catch { /* release is best-effort */ }
    }
  }
  const isPublishing = unit => publishing.has(locate(unit).record)
  return { support, read, commit, commitSync, readSync, publishPointer, inspect, clear, withPresetNamespace, withSelectionSnapshot, isPublishing }
}
