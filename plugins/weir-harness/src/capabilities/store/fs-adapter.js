// Filesystem Adapter of the capability store: the seam between the lock and
// commit protocol and the real filesystem. Every protocol step is one call
// here, so a test Adapter can wrap these calls to inject faults, block at an
// exact step, or force an interleaving between two contenders.
import { constants, link, lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises'

/**
 * @typedef {{
 *   readText(path: string, maxBytes?: number): Promise<string>,
 *   createExclusive(path: string, text: string): Promise<void>,
 *   fsyncFile(path: string): Promise<void>,
 *   link(from: string, to: string, check?: () => void): Promise<void>,
 *   rename(from: string, to: string, check?: () => void): Promise<void>,
 *   unlink(path: string): Promise<void>,
 *   readdir(path: string): Promise<string[]>,
 *   mkdirp(path: string): Promise<void>,
 *   fsyncDir(path: string): Promise<void>,
 * }} StoreFs
 */

// Directory fsync is a POSIX crash-durability idiom: on Windows the directory
// handle opens but sync fails EPERM (verified on Node v24, NTFS). The win32
// store row (SUPPORTED_PLATFORMS in store.js) therefore commits with
// file-level fsync + atomic rename only. The durability tradeoff is documented
// in docs/features/session-capability-manager.md.
const DIR_SYNC_SUPPORTED = process.platform === 'darwin' || process.platform === 'linux'

// Windows file-locking etiquette: antivirus and the search indexer briefly
// hold brand-new files, so unlink/rename/link can fail transiently with
// EPERM/EACCES/EBUSY (observed in the cross-process suite). POSIX rows never
// see those codes from these operations; the win32 row retries a few times
// before surfacing the error.
const WINDOWS = process.platform === 'win32'
const TRANSIENT_LOCK = new Set(['EPERM', 'EACCES', 'EBUSY'])

/** @param {() => Promise<unknown>} op @returns {Promise<void>} */
async function retryTransientLock(op, check) {
  for (let attempt = 0; attempt < 5; attempt++) {
    check?.()
    try {
      await op()
      return
    } catch (error) {
      if (!WINDOWS || !TRANSIENT_LOCK.has(/** @type {{ code?: string }} */ (error)?.code ?? '') || attempt >= 4) throw error
      await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1)))
    }
  }
}

/** @returns {StoreFs} */
export function createNodeFs() {
  return {
    async readText(path, maxBytes) {
      if (maxBytes === undefined) return readFile(path, 'utf8')
      // A FIFO with no writer can pin both a libuv thread and process exit.
      // Reject links/devices, including substitution between lstat and open.
      if (!(await lstat(path)).isFile()) throw new Error('not a capability file')
      const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
      try {
        const stat = await handle.stat()
        if (!stat.isFile()) throw new Error('not a capability file')
        if (stat.size > maxBytes) throw new Error('capability file exceeds limit')
        // An extra byte detects growth. Never parse a truncated prefix or
        // retry unbounded short reads, even on an apparently regular file.
        const bytes = Buffer.alloc(stat.size + 1)
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
        if (bytesRead !== stat.size) throw new Error('incomplete capability file')
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead))
      } finally {
        await handle.close()
      }
    },
    async createExclusive(path, text) {
      const handle = await open(path, 'wx', 0o600)
      try {
        await handle.writeFile(text, 'utf8')
      } finally {
        await handle.close()
      }
    },
    async fsyncFile(path) {
      const handle = await open(path, 'r+')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
    },
    link: (from, to, check) => retryTransientLock(() => link(from, to), check),
    rename: (from, to, check) => retryTransientLock(() => rename(from, to), check),
    unlink: path => retryTransientLock(() => unlink(path)),
    readdir: path => readdir(path),
    async mkdirp(path) {
      await mkdir(path, { recursive: true, mode: 0o700 })
    },
    async fsyncDir(path) {
      if (!DIR_SYNC_SUPPORTED) return
      const handle = await open(path, 'r')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
    },
  }
}

/**
 * Wrap an Adapter so `hook(op, args, phase)` runs before and after every call.
 * A hook may await (to block or interleave) or throw (to inject a fault).
 * @param {StoreFs} inner
 * @param {(op: string, args: string[], phase: 'before'|'after') => void|Promise<void>} hook
 * @returns {StoreFs}
 */
export function instrumentFs(inner, hook) {
  /** @type {Record<string, unknown>} */
  const wrapped = {}
  for (const [op, fn] of Object.entries(inner)) {
    wrapped[op] = async (/** @type {string[]} */ ...args) => {
      await hook(op, args, 'before')
      const result = await /** @type {Function} */ (fn)(...args)
      await hook(op, args, 'after')
      return result
    }
  }
  return /** @type {StoreFs} */ (wrapped)
}

// ---- Synchronous counterpart (capabilities-deepening D4) ---------------------
// The lifecycle listener may not yield the event loop (G4b), so the store's
// sync commit/read path needs blocking I/O with the SAME durability
// discipline as the async Adapter above: full-content write, file fsync,
// link/rename publication, directory fsync (POSIX-only — the same platform
// stance as fsyncDir). One seam, so a test can wrap these calls exactly like
// instrumentFs wraps the async ones.

import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

/**
 * @typedef {{
 *   readTextSync(path: string): string,
 *   writeFullSync(path: string, text: string): void,
 *   fsyncFileSync(path: string): void,
 *   linkSync(from: string, to: string): void,
 *   renameSync(from: string, to: string): void,
 *   unlinkSync(path: string): void,
 *   mkdirpSync(path: string): void,
 *   fsyncDirSync(path: string): void,
 * }} StoreSyncFs
 */

/** @returns {StoreSyncFs} */
export function createNodeSyncFs() {
  return {
    readTextSync: path => readFileSync(path, 'utf8'),
    writeFullSync(path, text) { writeFileSync(path, text, { mode: 0o600 }) },
    fsyncFileSync(path) {
      const fd = openSync(path, 'r+')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    },
    linkSync: (from, to) => linkSync(from, to),
    renameSync: (from, to) => renameSync(from, to),
    unlinkSync: path => unlinkSync(path),
    mkdirpSync(path) { mkdirSync(path, { recursive: true, mode: 0o700 }) },
    fsyncDirSync(path) {
      if (!DIR_SYNC_SUPPORTED) return
      const fd = openSync(path, 'r')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    },
  }
}
