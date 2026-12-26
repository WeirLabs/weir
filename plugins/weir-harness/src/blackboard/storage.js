// Session-adjacent storage. Never creates Session directories or touches the
// host's session.lock. Missing logs preserve all sidecars (no automatic GC).
import * as fs from 'node:fs/promises'
import { join, dirname, basename } from 'node:path'
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createBackground } from '../background/index.js'
import { boardResult } from '../background/board-contract.js'
import { trusted, identity, owned } from './sidecar-files.js'
export { trusted } from './sidecar-files.js'
import { decodeRecord, SIDE, safeRead, sidecars, maxSize } from './sidecar-record.js'
export { decodeRecord } from './sidecar-record.js'

export { LOG } from '../background/board-contract.js'
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/
const LOCK = 'weir-blackboard.lock'
const code = error => error?.code
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

function remaining(budget) {
  budget.current?.()
  budget.signal?.throwIfAborted()
  const timeoutMs = budget.deadline - performance.now()
  if (timeoutMs <= 0) throw new Error('blackboard: operation timeout')
  return { timeoutMs: Math.min(5000, timeoutMs), signal: budget.signal }
}
export function sessionId(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('blackboard: invalid Session identity')
  return id
}

export async function locateSession(home, id, expectedCwd) {
  const storage = createBlackboardStorage({ home })
  try { return await storage.locate(id, expectedCwd) } finally { await storage.close() }
}

// Only ESRCH proves death. A module reload/new nonce in the SAME live PID
// never grants reclamation. Unknown host/permissions fail closed.
function dead(owner) {
  if (owner?.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false
  try { process.kill(owner.pid, 0); return false } catch (error) { return code(error) === 'ESRCH' }
}

const ownerKey = Symbol.for('weir.blackboard.storage.owner.v1')
const writerToken = globalThis[ownerKey] ??= randomUUID()

/**
 * @param {object} [dependencies] test seams
 * @param {string} [dependencies.home] profile home; locateSession fail-closes on an unusable value
 * @param {(op: string, path: string) => unknown} [dependencies.hook] maintenance fault-injection seam
 * @param {string} [dependencies.name] host profile name (standalone callers supply only a home)
 * @param {number} [dependencies.timeoutMs] writer-lock acquisition budget
 */
export function createBlackboardStorage({ home, name = 'standalone', hook = async (_op, _path) => {}, timeoutMs = 5000 } = {}) {
  const queue = new Map()
  // A cold delegated source can resolve to any board. Don't fence all writers
  // while discovering its ancestry: retain the first pre-change image per
  // affected root for the short fork window. Share immutable images and fail
  // closed rather than substituting newer content if the budget fills.
  const captures = new Set()
  let retained = 0
  function capture() {
    const images = new Map()
    captures.add(images)
    return {
      images,
      close() {
        if (!captures.delete(images)) return
        for (const image of images.values()) if (image && --image.refs === 0) retained -= image.size
        images.clear()
      },
    }
  }
  function preserve(id, previous) {
    if (!captures.size) return
    let image
    for (const images of captures) {
      if (images.has(id) || images.has(null)) continue
      if (images.size >= 64) { images.set(null, null); continue }
      if (!image) {
        const size = Buffer.byteLength(JSON.stringify(previous))
        if (retained + size > 8 * 1024 * 1024) { images.set(id, null); continue }
        retained += size
        image = { previous, size, refs: 0 }
      }
      image.refs++
      images.set(id, image)
    }
  }
  const tasks = createBackground({ profileContext: { home: home ?? '', name } })
  async function inspect(op, id, cwd, options) {
    if (!home) throw new Error('blackboard: profileContext.home unavailable')
    const input = { sessionId: sessionId(id) }
    const reply = await tasks.run(op, input, options)
    if (!reply.ok) throw new Error(`blackboard: Session probe failed (${reply.code})`)
    if (!boardResult(op, reply.value, input)) throw new Error('blackboard: untrusted Session result')
    const value = reply.value.location ?? reply.value
    if (value.issue) throw new Error(`blackboard: ${value.issue}`)
    const { workspace, logName, header, bytesRead, outputBytes } = value
    if (cwd !== undefined && header.cwd !== cwd) throw new Error('blackboard: Session header identity/cwd mismatch')
    const dir = join(home, 'sessions', workspace, id), log = join(dir, logName)
    const directory = owned(await trusted(dir, 'directory'))
    const file = await trusted(log)
    if (`${identity(directory)}:${identity(file)}` !== value.identity) throw new Error('blackboard: Session changed')
    return { id, dir, identity: value.identity, log, file: log + '_bb', header, bytesRead, outputBytes, entryCount: reply.value.entryCount }
  }
  function locate(id, cwd = undefined, options = {}) { return inspect('boardInspect', id, cwd, options) }
  async function syncDir(dir) {
    await hook('dir-fsync', dir)
    const fd = await fs.open(dir, 'r')
    try { await fd.sync() } finally { await fd.close() }
  }
  async function recheck(where, budget) {
    const current = await locate(where.id, where.header.cwd, remaining(budget))
    if (current.file !== where.file || current.identity !== where.identity || JSON.stringify(current.header) !== JSON.stringify(where.header)) throw new Error('blackboard: canonical log changed during commit')
  }
  async function publish(file, text, budget, verify, exclusive = false) {
    if (Buffer.byteLength(text) > maxSize(file)) throw new Error('blackboard: publication size limit')
    await trusted(dirname(file), 'directory')
    await trusted(file, 'file', true)
    const temp = join(dirname(file), `weir-blackboard.${randomUUID()}.tmp`)
    let renamed = false, created
    try {
      await hook('create', temp)
      remaining(budget)
      const fd = await fs.open(temp, 'wx', 0o600)
      try {
        created = identity(await fd.stat())
        await fd.writeFile(text)
        await hook('file-fsync', temp)
        await fd.sync()
      } finally { await fd.close() }
      await hook('rename', file)
      await trusted(file, 'file', true)
      if (identity(await trusted(temp)) !== created || await safeRead(temp, maxSize(file)) !== text) throw new Error('blackboard: publication temp changed')
      await verify()
      remaining(budget)
      if (exclusive) {
        await fs.link(temp, file) // atomic no-replace
        await fs.unlink(temp)
      } else {
        if (SIDE.test(basename(file))) budget.deliver?.()
        await fs.rename(temp, file)
      }
      renamed = true
      try { await syncDir(dirname(file)) } catch (error) {
        // Rename may have committed. Confirm the authoritative full bytes;
        // this is not a rollback and the token must not become usable twice.
        if (await safeRead(file) !== text) throw error
      }
    } finally {
      if (!renamed && created) {
        const stat = await trusted(temp, 'file', true)
        if (stat && identity(stat) === created) await fs.unlink(temp)
      }
    }
  }
  async function lock(dir, budget) {
    const deadline = Math.min(performance.now() + timeoutMs, budget.deadline)
    remaining(budget)
    const path = join(dir, LOCK)
    const recover = path + '.recover'
    const owner = JSON.stringify({ schemaVersion: 1, token: randomUUID(), host: hostname(), pid: process.pid })
    const candidate = path + '.' + randomUUID() + '.candidate'
    const fd = await fs.open(candidate, 'wx', 0o600)
    let identity
    async function check(target = path) {
      const stat = await trusted(target, 'file', false, target === recover)
      if (identity.dev !== stat.dev || identity.ino !== stat.ino || await safeRead(target) !== owner) throw new Error('blackboard: writer lock changed')
    }
    let acquired = false
    try {
      try {
        identity = await fd.stat()
        remaining(budget)
        await fd.writeFile(owner)
        await fd.sync()
      } finally { await fd.close() }
      for (let attempt = 0; attempt < 500; attempt++) {
        if (budget.signal?.aborted || performance.now() >= deadline) break
        if (attempt) await pause(Math.min(10, Math.max(0, deadline - performance.now())))
        if (performance.now() >= deadline) break
        remaining(budget)
        await trusted(path, 'file', true, true)
        remaining(budget)
        try { await fs.link(candidate, path); acquired = true; break } catch (error) { if (code(error) !== 'EEXIST') throw error }
        const prior = await trusted(path, 'file', true, true)
        if (!prior) continue
        const previous = await safeRead(path).catch(error => { if (code(error) === 'ENOENT') return null; throw error })
        if (previous === null) continue
        let doc
        try { doc = JSON.parse(previous) } catch { throw new Error('blackboard: unreadable writer lock; manual recovery required') }
        if (doc.schemaVersion !== 1) throw new Error('blackboard: unknown writer lock schema')
        if (!dead(doc)) continue
        if (prior.nlink !== 1) throw new Error('blackboard: untrusted writer lock links')
        // Recovery is never stolen: interruption requires offline inspection.
        await trusted(recover, 'file', true)
        remaining(budget)
        try { await fs.link(candidate, recover) } catch (error) {
          if (code(error) !== 'EEXIST') throw error
          throw new Error('blackboard: recovery already in progress; manual recovery may be required')
        }
        try {
          await check(recover)
          const same = await safeRead(path) === previous
          const current = await trusted(path)
          if (current.dev !== prior.dev || current.ino !== prior.ino || !same || !dead(doc)) throw new Error('blackboard: writer lock changed')
          remaining(budget)
          if (performance.now() < deadline) await fs.unlink(path)
        } finally { await check(recover); await fs.unlink(recover) }
      }
      if (!acquired) throw new Error('blackboard: writer lock held by a live/unknown process')
    } finally {
      const stat = await trusted(candidate, 'file', false, true)
      if (identity?.ino === stat.ino && identity.dev === stat.dev) await fs.unlink(candidate)
    }
    const release = async () => { await check(); await fs.unlink(path) }
    return Object.assign(release, { verify: () => check() })
  }
  async function transact(id, cwd, action, budget) {
    const where = await locate(id, cwd, remaining(budget))
    if (where.header.delegationDepth !== 0) throw new Error('blackboard: not a Session root')
    const release = await lock(where.dir, budget)
    let volatile
    try {
      // Re-resolve under the version-independent lock, before reading candidates.
      const verifyLock = async () => { await recheck(where, budget); await release.verify(); remaining(budget) }
      await verifyLock()
      const ownerPath = join(where.dir, 'weir-blackboard.writer')
      const records = await sidecars(where)
      const priorOwner = await trusted(ownerPath, 'file', true) ? await safeRead(ownerPath) : null
      let owner
      if (priorOwner !== null) {
        try { owner = JSON.parse(priorOwner) } catch { throw new Error('blackboard: corrupt writer authority') }
        if (owner?.schemaVersion !== 1 || owner.token !== writerToken && !dead(owner)) throw new Error('blackboard: authority belongs to another live/unknown writer')
      }
      const writer = JSON.stringify({ schemaVersion: 1, token: writerToken, host: hostname(), pid: process.pid })
      if (owner?.token !== writerToken) await publish(ownerPath, writer, budget, async () => {
        await verifyLock()
        if (priorOwner !== null && await safeRead(ownerPath) !== priorOwner) throw new Error('blackboard: writer changed')
        remaining(budget)
      }, priorOwner === null)
      const verifyOwner = async () => {
        await verifyLock()
        if (await safeRead(ownerPath) !== writer) throw new Error('blackboard: writer changed')
      }
      const previous = records[0]?.record ?? { schemaVersion: 1, rootSessionId: id, revision: 0, entries: [] }
      // Migrate the unchanged snapshot first, so a cleanup failure never
      // leaves a newer canonical record beside an older conflicting source.
      if (!records.some(row => row.path === where.file)) await publish(where.file, JSON.stringify(previous) + '\n', budget, async () => {
        await verifyOwner()
        if (JSON.stringify(await sidecars(where)) !== JSON.stringify(records)) throw new Error('blackboard: migration source changed')
        remaining(budget)
      }, true)
      for (const row of records) if (row.path !== where.file) {
        if (!SIDE.test(basename(row.path)) || dirname(row.path) !== where.dir) throw new Error('blackboard: unsafe migration path')
        await verifyOwner()
        if (JSON.stringify(decodeRecord(await safeRead(where.file), id)) !== JSON.stringify(previous)) throw new Error('blackboard: revision conflict')
        if (JSON.stringify(decodeRecord(await safeRead(row.path), id)) !== JSON.stringify(previous)) throw new Error('blackboard: migration source changed')
        remaining(budget)
        await fs.unlink(row.path)
      }
      const result = await action(structuredClone(previous.entries))
      const entries = result.entries
      const changed = JSON.stringify(entries) !== JSON.stringify(previous.entries)
      const next = { ...previous, revision: previous.revision + (changed ? 1 : 0), entries }
      const encoded = JSON.stringify(decodeRecord(JSON.stringify(next), id)) + '\n'
      const verify = async () => {
        await verifyOwner()
        const live = await sidecars(where)
        if (live.length !== 1 || live[0].path !== where.file || JSON.stringify(live[0].record) !== JSON.stringify(previous)) throw new Error('blackboard: revision conflict')
        if (changed) preserve(id, previous)
        remaining(budget)
      }
      if (changed) {
        let delivered = false
        try {
          await publish(where.file, encoded, { ...budget, deliver() {
            delivered = true
            budget.deliver?.(id)
          } }, verify)
        } catch (error) {
          if (!delivered) throw error
          result.unconfirmed()
          throw new Error('blackboard: publication unconfirmed')
        }
        return result.publish()
      }
      await verify()
      volatile = result
    } finally { await release() }
    // No durable mutation to settle. Grant only if still live after the
    // final asynchronous cleanup, while still in the authority queue.
    remaining(budget)
    return volatile.publish()
  }
  // One-time fork seeding: a forked Session is its own board root, but its
  // board starts as a snapshot of the fork source's durable root board. Both
  // directories stay under the writer lock in deterministic path order, and
  // the fork is only ever seeded while it has no sidecar of its own — a
  // re-seed can never overwrite or merge an initialized board.
  /** @param {{deadline: number, current?: () => void, capture?: ReturnType<typeof capture>}} [budget] */
  async function seedFork(id, parentId, cwd, budget = { deadline: performance.now() + 5000 }) {
    sessionId(id)
    let hopId = sessionId(parentId)
    // The source's durable root is resolved on disk: a delegated source has
    // no sidecar of its own, so ascend its parent chain to the root board it
    // actually used.
    const seen = new Set()
    let source
    for (let hop = 0; hop < 64; hop++) {
      if (seen.has(hopId)) throw new Error('blackboard: cyclic Session parent chain')
      seen.add(hopId)
      const located = await locate(hopId, undefined, remaining(budget))
      const depth = located.header.delegationDepth ?? 0
      if (!Number.isSafeInteger(depth) || depth < 0) throw new Error('blackboard: invalid Session delegation depth')
      if (depth === 0) { source = located; break }
      hopId = sessionId(located.header.parentSession)
    }
    if (!source) throw new Error('blackboard: Session ancestry exceeds safety limit')
    const child = await locate(id, cwd, remaining(budget))
    if (source.id === id || child.header.delegationDepth !== 0) throw new Error('blackboard: invalid fork root')
    if (child.header.parentSession ? child.header.parentSession !== parentId : !child.header.isSeeded) throw new Error('blackboard: fork identity mismatch')
    // Two directories need two writer locks; taking them in deterministic
    // path-string order means single-lock users (transact) can never
    // deadlock with this pair. Distinct Session ids never share a directory.
    const [first, second] = source.dir < child.dir ? [source.dir, child.dir] : [child.dir, source.dir]
    const locks = { ...budget, deadline: Math.min(performance.now() + timeoutMs, budget.deadline) }
    const releaseFirst = await lock(first, locks)
    let releaseSecond
    try { releaseSecond = await lock(second, locks) } catch (error) { await releaseFirst(); throw error }
    try {
      const records = await sidecars(source)
      if (!records.length) return false
      // Idempotence: any existing fork sidecar means the board is already
      // initialized — never overwrite or merge.
      if ((await sidecars(child)).length) return false
      // Volatile state (tokens/subscriptions/timers) is never persisted, so
      // the snapshot carries durable entry fields only; the fork starts at
      // revision 0 under its own root identity.
      const images = budget.capture?.images
      const record = images?.has(source.id) ? images.get(source.id)?.previous : images?.has(null) ? null : records[0].record
      if (!record) throw new Error('blackboard: fork snapshot limit')
      const seeded = { schemaVersion: 1, rootSessionId: id, revision: 0, entries: structuredClone(record.entries) }
      const encoded = JSON.stringify(decodeRecord(JSON.stringify(seeded), id)) + '\n'
      await publish(child.file, encoded, budget, async () => {
        await recheck(source, budget)
        await recheck(child, budget)
        await releaseFirst.verify()
        await releaseSecond.verify()
        if (JSON.stringify(await sidecars(source)) !== JSON.stringify(records)) throw new Error('blackboard: fork source changed')
        if ((await sidecars(child)).length) throw new Error('blackboard: fork already initialized')
        remaining(budget)
      }, true)
      return true
    } finally {
      let failure
      try { await releaseSecond() } catch (error) { failure ??= error }
      try { await releaseFirst() } catch (error) { failure ??= error }
      if (failure) throw failure
    }
  }
  return {
    locate, close: tasks.close,
    async count(id, cwd, options = { timeoutMs: 1000 }) { return (await inspect('boardCount', id, cwd, options)).entryCount },
    seedFork, capture,
    async releaseWriter(id, cwd, budget = { deadline: performance.now() + 2000 }) {
      const where = await locate(id, cwd, remaining(budget))
      if (where.header.delegationDepth !== 0) throw new Error('blackboard: not a Session root')
      const release = await lock(where.dir, budget)
      try {
        const path = join(where.dir, 'weir-blackboard.writer')
        const prior = await trusted(path, 'file', true)
        if (prior) {
          await recheck(where, budget)
          await release.verify()
          const owner = JSON.parse(await safeRead(path))
          if (owner.schemaVersion !== 1 || owner.token !== writerToken || owner.host !== hostname() || owner.pid !== process.pid) return
          if (identity(prior) !== identity(await trusted(path))) throw new Error('blackboard: writer changed')
          remaining(budget)
          await fs.unlink(path)
        }
      } finally { await release() }
    },
    transact(id, cwd, action, budget = { deadline: performance.now() + 5000 }) {
      const previous = queue.get(id) ?? Promise.resolve()
      const next = previous.catch(() => {}).then(() => transact(id, cwd, action, budget))
      queue.set(id, next)
      void next.finally(() => { if (queue.get(id) === next) queue.delete(id) }).catch(() => {})
      return next
    },
  }
}
