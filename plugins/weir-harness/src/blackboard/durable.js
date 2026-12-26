/// <reference path="./node-contracts.d.ts" />
// A single process owner serializes durable mutations AND volatile arbitration.
// Candidate kernels have no timers/listeners with external effects; publication
// happens only after the storage transaction commits. No async snapshot saving.
import { AsyncLocalStorage } from 'node:async_hooks'
import { installForkProvenance as installSharedForkProvenance, takeForkSource } from '../shared/fork-provenance.js'
import { createBlackboardKernel } from './kernel.js'
import { createBlackboardStorage, sessionId } from './storage.js'

/**
 * @param {object} dependencies
 * @param {any} [dependencies.storage] durable store (createBlackboardStorage)
 * @param {() => number} [dependencies.now]
 * @param {(fn: () => void, ms: number) => any} [dependencies.setTimer]
 * @param {(handle: any) => void} [dependencies.clearTimer]
 * @param {(error: unknown) => void} [dependencies.warn] diagnostics sink
 */
export function createDurableBlackboard({ storage, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, warn = () => {} }) {
  const states = new Map()
  const listeners = new Set()
  const cwds = new Map()
  const tails = new Map()
  const operations = new AsyncLocalStorage()
  const admissions = new Map()
  const ordered = (ids, action, signal = undefined) => lifecycleSerial(admissions, ids, action, signal)
  const serial = (id, fn, signal = undefined) => lifecycleSerial(tails, [id], fn, signal)
  function schedule(id, state) {
    if (state.timer !== undefined) clearTimer(state.timer)
    if (!state.tokens.length) { state.timer = undefined; return }
    const delay = Math.max(1, Math.min(...state.tokens.map(t => t.expiresAt)) - now())
    state.timer = setTimer(() => {
      void ephemeral(id, 'expire').catch(warn)
    }, Math.min(delay, 2 ** 31 - 1))
    state.timer?.unref?.()
  }
  function candidate(id, entries, method, args) {
    const previous = states.get(id) ?? { tokens: [], subscriptions: [] }
    const kernel = createBlackboardKernel({ now, setTimer: () => undefined, clearTimer: () => {} })
    kernel.restore(id, entries, previous)
    const events = []
    kernel.onRelease(event => events.push(event))
    const result = ['releaseHolder', 'unsubscribeHolder'].includes(method) ? kernel[method](args[0]) : kernel[method](id, ...args)
    const next = { tokens: kernel.tokensOf(id), subscriptions: kernel.subscriptionsOf(id), timer: previous.timer }
    return {
      entries: kernel.snapshotEntries(id),
      unconfirmed() {
        // No release notification without confirmation. Retire only the
        // one-shot grant that the attempted mutation could have consumed.
        if (!['created', 'updated', 'deleted'].includes(result.status)) return
        previous.tokens = previous.tokens.filter(token => token.key !== result.key)
        schedule(id, previous)
      },
      publish() {
        states.set(id, next)
        schedule(id, next)
        for (const event of events) for (const listener of listeners) { try { listener(event) } catch (error) { warn(error) } }
        return result
      },
    }
  }
  function invoke(id, method, ...args) {
    const admitted = operations.getStore()
    const budget = admitted ?? { deadline: performance.now() + 5000 }
    const commit = () => storage.transact(id, cwds.get(id), entries => candidate(id, entries, method, args), budget)
    // A direct call must also respect pending fork reservations. Only a call
    // waiting behind an admission needs a slot; otherwise enter serial now so
    // immediate volatile cleanup cannot overtake the commit.
    return !admitted && admissions.has(id) ? ordered([id], () => serial(id, commit)) : serial(id, commit, admitted?.signal)
  }
  function ephemeral(id, method, ...args) {
    // These operations cannot change entry fields. They still wait behind all
    // pending commits, but revocation must work even if the disk is unavailable.
    return serial(id, () => candidate(id, [], method, args).publish())
  }
  const api = {
    ordered,
    admitted: (budget, operation) => operations.run(budget, operation),
    bind(id, cwd) { sessionId(id); cwds.set(id, cwd) },
    // Reserve source order before child persistence yields. No source kernel
    // operation is called inside the barrier: seedFork reads under disk locks.
    withSource: (id, prepare, signal) => serial(id, prepare, signal),
    ensure: id => invoke(id, 'list'),
    onRelease(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    releaseHolder(holder, root = undefined) {
      if (root) return ephemeral(root, 'releaseHolder', holder)
      return Promise.all([...new Set([...states.keys(), ...tails.keys()])].map(id => ephemeral(id, 'releaseHolder', holder)))
    },
    unsubscribeHolder(holder, root = undefined) {
      if (root) return ephemeral(root, 'unsubscribeHolder', holder)
      return Promise.all([...new Set([...states.keys(), ...tails.keys()])].map(id => ephemeral(id, 'unsubscribeHolder', holder)))
    },
    // Unmount/disposal clears authority via the same serialized path. Durable
    // entries are never dropped. The caller awaits this before reusing a root.
    clearRuntime(id, { releaseWriter = false, budget = undefined } = {}) {
      return serial(id, async () => {
        const previous = states.get(id)
        if (previous?.timer !== undefined) clearTimer(previous.timer)
        states.delete(id)
        if (releaseWriter) await storage.releaseWriter(id, cwds.get(id), budget)
      })
    },
    tokensOf: id => serial(id, () => structuredClone(states.get(id)?.tokens ?? [])),
    subscriptionsOf: id => serial(id, () => structuredClone(states.get(id)?.subscriptions ?? [])),
  }
  for (const method of ['list', 'read', 'apply', 'write', 'deleteKey', 'markPromoted', 'entriesOf']) api[method] = (id, ...args) => invoke(id, method, ...args)
  return api
}

// Symbol registry survives ESM reloads in the same live PID. A new module nonce
// must never reclaim a live owner or revive a second set of token authorities.
const runtimeKey = Symbol.for('weir.blackboard.runtime.v1')
const runtimes = globalThis[runtimeKey] ??= new Map()
export function runtimeBlackboard(ctx) {
  const { home, name } = ctx.get?.('profileContext') ?? {}
  if (typeof home !== 'string' || !home || typeof name !== 'string' || !name) throw new Error('blackboard: profileContext.home unavailable')
  let runtime = runtimes.get(home)
  if (!runtime) {
    const storage = createBlackboardStorage({ home, name })
    runtime = { home, name, storage, kernel: createDurableBlackboard({ storage, warn: () => ctx.logger?.warn?.('blackboard runtime failure') }), flushed: new WeakSet(), members: new Map(), promotionArmed: new Set(), forkSources: new Map(), forkProvenance: { holders: 0, release: undefined, warned: false } }
    runtimes.set(home, runtime)
  }
  if (runtime.name !== name) throw new Error('blackboard: incompatible profileContext')
  // The profile runtime may predate this field after a module reload.
  runtime.promotionArmed ??= new Set()
  return runtime
}

// Lifecycle admission covers ancestry/ensure AND the ensuing operation. Closing
// an incarnation fences it synchronously; cleanup waits behind admitted work.
// Claim all known related keys in one turn. No nested acquisition, so a
// fork-of-fork follows its source without serializing independent roots.
async function lifecycleSerial(queues, ids, action, signal) {
  // Unlink cancelled reservations, including middle waiters. Resolving a
  // promise tail early would let the next request bypass its predecessor.
  signal?.throwIfAborted()
  const keys = new Set(ids.filter(Boolean))
  const ready = Promise.withResolvers()
  const wake = () => {
    for (const id of keys) if (queues.get(id).values().next().value !== wake) return
    ready.resolve(undefined)
  }
  for (const id of keys) {
    if (!queues.has(id)) queues.set(id, new Set())
    queues.get(id).add(wake)
  }
  try {
    if ([...keys].some(id => queues.get(id).size > 1)) {
      if (signal) await hostWait(signal, () => ready.promise)
      else await ready.promise
    }
    return await action()
  } finally {
    for (const id of keys) {
      const queue = queues.get(id)
      queue.delete(wake)
      if (!queue.size) queues.delete(id)
      else queue.values().next().value()
    }
  }
}

function related(ctx, runtime, agent, source = undefined) {
  const ids = [agent.id, runtime.members.get(agent.id)?.root]
  for (const start of [agent.id, source]) {
    let id = start
    for (let hop = 0; id && hop < 64; hop++) {
      ids.push(id)
      const root = runtime.members.get(id)?.root
      if (root) { ids.push(root); break }
      const header = (id === agent.id ? agent : ctx.get?.('agents')?.get?.(id))?.session?.header ?? ctx.get?.('sessions')?.get?.(id)?.header
      if (!header?.delegationDepth) break
      id = header.parentSession
    }
  }
  return ids
}

// I/O already in flight cannot be withdrawn. Keep its authority queue intact,
// but cancel further I/O, including queued writer releases, at the cutoff.
async function cleanup(deadline, start) {
  const controller = new AbortController()
  const { signal } = controller
  const timer = setTimeout(() => controller.abort(), Math.max(1, Math.ceil(deadline - performance.now())))
  try {
    // Leave room for a last lock candidate to be closed and removed.
    const results = await hostWait(signal, () => Promise.allSettled(start({ deadline: deadline - 100, signal })))
    if (results.some(result => result.status === 'rejected')) throw new Error('blackboard: cleanup incomplete')
  } finally { clearTimeout(timer) }
}

const PENDING = Symbol.for('weir.blackboard.publication.pending')
const CLEANUP_MS = 2000 - 500 // reserve the shared probe handle's stop budget
export function createRuntimeMount(ctx, runtime) {
  const mount = { active: true }
  runtime.mountCount = (runtime.mountCount ?? 0) + 1
  let closing
  const retiring = new Set()
  runtime.revoked ??= new WeakSet()
  runtime.unconfirmed ??= new Set()
  const requests = runtime.requests ??= new Map()
  function check(agent) {
    if (!mount.active || runtime.revoked.has(agent) || ctx.get?.('agents')?.get?.(agent.id) !== agent) {
      throw new Error('blackboard: Agent disposed or mount inactive')
    }
  }
  // Agent verbs and the service's board-id snapshot share one admission
  // contract; the latter has no live Agent and must not resolve a new root.
  async function admit(agent, boardId, action, external) {
    if (!mount.active) throw new Error('blackboard: mount inactive')
    if (agent) check(agent)
    external?.throwIfAborted()
    const deadline = performance.now() + 5000
    const source = agent && captureSource(runtime, agent)
    const controller = new AbortController()
    const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal
    const session = agent?.session
    const current = () => {
      if (agent) check(agent)
      if (agent?.session !== session || performance.now() >= deadline) throw new Error('blackboard: Session changed or deadline expired')
      signal.throwIfAborted()
    }
    const ids = agent ? related(ctx, runtime, agent, source) : [sessionId(boardId)]
    const refusal = requests.size >= 64 ? 'busy'
      : agent && ids.some(id => runtime.unconfirmed.has(id)) ? 'publication pending' : null
    if (refusal) {
      if (source) ctx.logger?.warn?.('blackboard fork seeding failed: admission refused')
      throw new Error(`blackboard: ${refusal}`)
    }
    const capture = source && !runtime.members.has(source) ? runtime.storage.capture() : undefined
    const done = Promise.withResolvers()
    requests.set(controller, { agent, mount, ids, done: done.promise })
    const timer = setTimeout(() => controller.abort(), Math.ceil(deadline - performance.now()))
    let delivered
    const uncertain = () => {
      runtime.unconfirmed.add(delivered)
      for (const [other, request] of requests) {
        if (other !== controller && request.agent && request.ids.includes(delivered)) other.abort(PENDING)
      }
    }
    const budget = { deadline, current, capture, signal, deliver(id) {
      delivered = id
      signal.addEventListener('abort', uncertain, { once: true })
    } }
    const work = runtime.kernel.ordered(ids, async () => {
      current()
      if (!agent) return runtime.kernel.admitted(budget, () => action(boardId))
      const previous = runtime.members.get(agent.id)
      if (previous && previous.agent !== agent) await detach(previous.agent, false, budget)
      current()
      const root = await resolveRoot(ctx, agent, runtime, mount, source, budget)
      current()
      const result = await runtime.kernel.admitted(budget, () => action(root))
      check(agent)
      return result
    }, signal).finally(() => {
      requests.delete(controller)
      done.resolve(undefined)
      capture?.close()
      signal.removeEventListener('abort', uncertain)
      if (delivered) runtime.unconfirmed.delete(delivered)
    })
    // Only the caller detaches. The reservation, capacity and write authority
    // remain serialized through confirmation, even across a late fsync.
    try {
      return await hostWait(signal, () => work)
    } catch (error) {
      if (delivered && signal.aborted) throw new Error('blackboard: publication unconfirmed')
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
  async function detach(agent, unmount, budget) {
    const member = runtime.members.get(agent.id)
    if (!member || member.agent !== agent) return
    if (unmount) {
      member.mounts?.delete(mount)
      if (member.mounts?.size) return
    }
    runtime.members.delete(agent.id)
    // Reserve every revocation synchronously in the authority queue. Waiting
    // between them could remove a new incarnation's subscription or writer.
    const work = [runtime.kernel.releaseHolder(agent.id, member.root)]
    if (unmount || (agent.session?.header?.delegationDepth ?? 0) === 0) work.push(runtime.kernel.unsubscribeHolder(agent.id, member.root))
    if (![...runtime.members.values()].some(other => other.root === member.root)) {
      work.push(runtime.kernel.clearRuntime(member.root, { releaseWriter: true, budget }))
    }
    await Promise.all(work)
  }
  return {
    /** @param {any} agent @param {Function} action @param {AbortSignal} [external] */
    run: (agent, action, external = undefined) => admit(agent, undefined, action, external),
    entriesOf: id => admit(undefined, id, runtime.kernel.entriesOf, undefined),
    active: () => mount.active,
    disposed(agent) {
      if (!mount.active) return Promise.resolve()
      runtime.revoked.add(agent)
      for (const [controller, request] of requests) if (request.agent === agent) controller.abort()
      const task = cleanup(performance.now() + CLEANUP_MS, budget => [detach(agent, false, budget)])
      retiring.add(task)
      return task.finally(() => retiring.delete(task))
    },
    close() {
      if (closing) return closing
      const deadline = performance.now() + CLEANUP_MS
      mount.active = false
      for (const [controller, request] of requests) if (request.mount === mount) controller.abort()
      closing = cleanup(deadline, budget => {
        const draining = [...retiring]
        for (const request of requests.values()) if (request.mount === mount) draining.push(request.done)
        for (const member of runtime.members.values()) if (member.mounts?.has(mount)) draining.push(detach(member.agent, true, budget))
        return draining
      }).finally(async () => {
        if (--runtime.mountCount === 0 && runtimes.get(runtime.home) === runtime) {
          runtimes.delete(runtime.home)
          await runtime.storage.close()
        }
      })
      return closing
    },
  }
}

/**
 * Capture the source Session of every ordinary fork the host performs.
 *
 * DSH records no provenance on an ordinary fork: the Session Controller builds
 * the seed and calls agents.create() with meta { cwd, isSeeded } only — no
 * parentSession, no replacement field (upgrade guide v0.2.1-rc.3, independent
 * session forks). The source identity therefore exists only for the duration of
 * the fork call, which makes intercepting that call the one reliable place to
 * learn it.
 *
 * The wrapper parks the source id in an AsyncLocalStorage store for the call
 * (concurrent forks never cross) and temporarily wraps agents.create to read
 * the child identity from its options — synchronously, before the host creates
 * the Session, hence before its agent/created hook can observe any board. The
 * pair lands in runtime.forkSources, which the depth-zero branch of
 * resolveDurableRoot consumes exactly once, ahead of the first ensure that
 * would materialize an empty sidecar.
 *
 * Optional by construction: both services arrive through ctx.inject, so a
 * composition without the Session Controller (headless, SDK) never runs the
 * callback and fork boards keep their current behavior. A failure inside the
 * wrapper is reported once and never changes the host's fork semantics. The
 * returned disposer is idempotent and only the last holder restores the
 * original methods (a preset remount keeps the capture installed).
 *
 * Host service methods are reached through cordis traceable proxies: every read
 * of a function property returns a NEW Proxy (createShadowMethod), so identity
 * comparison across two reads of agents.create is never true and must never
 * guard a restore. The patch tracks its own installation state instead, and it
 * restores by own-ness: a host Service's method lives on the prototype, so a
 * window that installed an own property deletes it again instead of writing the
 * displaced shadow back into the slot (the next read would wrap that shadow and
 * every fork would add one more apply layer).
 * @param {any} ctx @param {any} runtime
 * @returns {() => void}
 */
export function installForkProvenance(ctx, runtime) {
  return installSharedForkProvenance(ctx, runtime)
}

function captureSource(runtime, agent) {
  const header = agent?.session?.header
  if (!agent?.id || (header?.delegationDepth ?? 0) !== 0) return
  const id = agent.id
  const captured = takeForkSource(id) ?? runtime.forkSources?.get(id)
  runtime.forkSources?.delete(id)
  const source = header?.parentSession || (header && header.isSeeded !== true ? undefined : captured)
  // Consume a fork window even on refusal. Retaining only the source id for
  // retry (including legacy parentSession) would copy a post-fork revision.
  if (!source || !reserveFork(runtime, id)) return
  return source
}

function reserveFork(runtime, id) {
  runtime.forkSeeded ??= new Set()
  if (runtime.forkSeeded.has(id)) return false
  runtime.forkSeeded.add(id)
  return true
}

/**
 * @param {any} ctx @param {any} agent @param {any} runtime @param {{ active: boolean }} [mount]
 * @returns {Promise<string>}
 */
export async function resolveDurableRoot(ctx, agent, runtime, mount = undefined) {
  const resolving = runtime.resolving ??= new WeakMap()
  if (resolving.has(agent)) return resolving.get(agent)
  const deadline = performance.now() + 5000
  const source = captureSource(runtime, agent)
  const capture = source ? runtime.storage.capture() : undefined
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.ceil(deadline - performance.now()))
  const budget = { deadline, capture, signal: controller.signal, current() {
    if (controller.signal.aborted || performance.now() >= deadline) throw new Error('blackboard: preparation timeout')
  } }
  const pending = runtime.kernel.ordered([agent.id, source], () =>
    resolveRoot(ctx, agent, runtime, mount, source, budget), budget.signal)
  resolving.set(agent, pending)
  try { return await pending } finally { clearTimeout(timer); resolving.delete(agent); capture?.close() }
}

function resolveRoot(ctx, agent, runtime, mount, source, budget) {
  const prepare = () => runtime.kernel.admitted(budget, () => prepareRoot(ctx, agent, runtime, mount, source, budget))
  return source && source !== agent.id ? runtime.kernel.withSource(source, prepare, budget.signal) : Promise.resolve().then(prepare)
}

// Host persistence offers no cancellation. Detach only the wait, never
// authorize work from a late result or pretend an issued flush rolled back.
async function hostWait(signal, operation) {
  signal.throwIfAborted()
  let cancel
  const stopped = new Promise((_, reject) => {
    cancel = () => reject(new Error(signal.reason === PENDING ? 'blackboard: publication pending' : 'blackboard: Agent disposed, mount inactive, cancelled or timeout'))
    signal.addEventListener('abort', cancel, { once: true })
  })
  try { return await Promise.race([operation(), stopped]) }
  finally { signal.removeEventListener('abort', cancel) }
}

async function prepareRoot(ctx, agent, runtime, mount, source, budget) {
  const { signal, deadline } = budget
  const probe = () => ({ signal, timeoutMs: deadline - performance.now() })
  let id = sessionId(agent?.id)
  const wasLive = ctx.get?.('agents')?.get?.(id) === agent
  function current() {
    budget.current()
    if (signal.aborted || mount?.active === false || runtime.revoked?.has(agent) || wasLive && ctx.get?.('agents')?.get?.(agent.id) !== agent) throw new Error('blackboard: Agent disposed or mount inactive while resolving its root')
  }
  let session = agent?.session
  let header = session?.header
  const seen = new Set()
  for (let hop = 0; hop < 64; hop++) {
    current()
    if (seen.has(id)) throw new Error('blackboard: cyclic Session parent chain')
    seen.add(id)
    if (!header) header = (await runtime.storage.locate(id, undefined, probe())).header
    if (header.id !== id) throw new Error('blackboard: live Session identity mismatch')
    const depth = header.delegationDepth ?? 0
    if (!Number.isSafeInteger(depth) || depth < 0) throw new Error('blackboard: invalid Session delegation depth')
    // A fork can carry parentSession while remaining a distinct depth-zero
    // root. Only delegated children inherit a board.
    if (depth === 0) {
      if (session && !runtime.flushed.has(session)) {
        const persistence = ctx.get?.('sessionPersistence')
        // A pending logical Session is visible to stat before materialization.
        // A vanished formerly materialized log is absent: never recreate it.
        if (!persistence || !await hostWait(signal, () => persistence.stat(id))) throw new Error('blackboard: durable Session unavailable; sidecars preserved')
        current()
        const participated = await hostWait(signal, () => ctx.get?.('sessions')?.flush?.(session))
        if (participated !== true) throw new Error('blackboard: Session flush has no persistence participant')
        current()
        runtime.flushed.add(session)
      }
      const where = await runtime.storage.locate(id, header.cwd, probe())
      if (where.header.delegationDepth !== 0 || where.header.parentSession !== (header.parentSession ?? null) ||
          where.header.isSeeded !== (header.isSeeded ?? false)) throw new Error('blackboard: durable root identity mismatch')
      current()
      if (ctx.get?.('agents')?.get?.(agent.id) === agent) {
        runtime.members ??= new Map()
        const previous = runtime.members.get(agent.id)
        const mounts = previous?.agent === agent ? previous.mounts ?? new Set() : new Set()
        if (mount) mounts.add(mount)
        runtime.members.set(agent.id, { agent, root: id, mounts, ready: previous?.agent === agent && previous.ready })
      }
      // A fork is its own board root, but its board starts as a one-time
      // snapshot of the fork source's durable root board: seed before the first
      // ensure can materialize an empty sidecar. The source arrives from either
      // the legacy header parentSession (old logs and old hosts still write it)
      // or the fork-call capture (current hosts record no provenance at all —
      // see installForkProvenance). Once per runtime; the no-sidecar disk check
      // keeps it idempotent across restarts. Best-effort: a failed seed never
      // blocks board availability.
      const legacyParent = header.parentSession
      // non-seeded header cannot be a fork, so a stale mapping seeds nothing.
      const parentId = typeof legacyParent === 'string' && legacyParent.length > 0
        ? legacyParent
        : header.isSeeded === true && id === agent.id ? source : undefined
      if (typeof parentId === 'string' && parentId.length > 0 &&
          (id === agent.id && source || reserveFork(runtime, id))) {
        try { await runtime.storage.seedFork(id, parentId, where.header.cwd, { ...budget, current }) } catch { ctx.logger?.warn?.('blackboard fork seeding failed') }
      }
      current()
      runtime.kernel.bind(id, where.header.cwd)
      await runtime.kernel.ensure(id)
      current()
      const member = runtime.members?.get(agent.id)
      if (member?.agent === agent) member.ready = true
      return id
    }
    id = sessionId(header.parentSession)
    session = ctx.get?.('sessions')?.get?.(id)
    header = session?.header
  }
  throw new Error('blackboard: Session ancestry exceeds safety limit')
}
