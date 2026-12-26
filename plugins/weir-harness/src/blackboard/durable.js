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
  const ordered = (ids, action) => lifecycleSerial(admissions, ids, action)
  function serial(id, fn) {
    const task = (tails.get(id) ?? Promise.resolve()).catch(() => {}).then(fn)
    tails.set(id, task)
    void task.finally(() => { if (tails.get(id) === task) tails.delete(id) }).catch(() => {})
    return task
  }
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
    return !admitted && admissions.has(id) ? ordered([id], () => serial(id, commit)) : serial(id, commit)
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
    withSource: (id, prepare) => serial(id, prepare),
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
    clearRuntime(id, { releaseWriter = false } = {}) {
      return serial(id, async () => {
        const previous = states.get(id)
        if (previous?.timer !== undefined) clearTimer(previous.timer)
        states.delete(id)
        if (releaseWriter) await storage.releaseWriter(id, cwds.get(id))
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
function lifecycleSerial(tails, ids, action) {
  const keys = new Set(ids.filter(Boolean))
  const previous = [...keys].map(id => tails.get(id)).filter(Boolean)
  const { promise, resolve } = Promise.withResolvers()
  for (const id of keys) tails.set(id, promise)
  return (async () => {
    try {
      if (previous.length) await Promise.all(previous)
      return await action()
    } finally {
      for (const id of keys) if (tails.get(id) === promise) tails.delete(id)
      resolve(undefined)
    }
  })()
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

export function createRuntimeMount(ctx, runtime) {
  const mount = { active: true, pending: new Map() }
  runtime.mountCount = (runtime.mountCount ?? 0) + 1
  let closing
  runtime.revoked ??= new WeakSet()
  function check(agent) {
    if (!mount.active || runtime.revoked.has(agent) || ctx.get?.('agents')?.get?.(agent.id) !== agent) {
      throw new Error('blackboard: Agent disposed or mount inactive')
    }
  }
  /** @param {any} agent @param {Function} action @param {AbortSignal} [signal] */
  const run = async (agent, action, signal = undefined) => {
    check(agent)
    const deadline = performance.now() + 5000
    const source = captureSource(runtime, agent)
    const session = agent.session
    const current = () => {
      check(agent)
      if (agent.session !== session || performance.now() >= deadline) throw new Error('blackboard: Session changed or deadline expired')
      signal?.throwIfAborted()
    }
    if ((runtime.admissions ?? 0) >= 64) throw new Error('blackboard: busy')
    const capture = source && !runtime.members.has(source) ? runtime.storage.capture() : undefined
    runtime.admissions = (runtime.admissions ?? 0) + 1
    try {
      return await runtime.kernel.ordered(related(ctx, runtime, agent, source), async () => {
        current()
        const previous = runtime.members.get(agent.id)
        if (previous && previous.agent !== agent) await detach(previous.agent)
        current()
        const root = await resolveRoot(ctx, agent, runtime, mount, source, deadline, current, capture)
        current()
        const result = await runtime.kernel.admitted({ deadline, current, signal }, () => action(root))
        check(agent)
        return result
      })
    } finally { runtime.admissions--; capture?.close() }
  }
  async function detach(agent, unmount = false) {
    const member = runtime.members.get(agent.id)
    if (!member || member.agent !== agent) return
    if (unmount) {
      member.mounts?.delete(mount)
      if (member.mounts?.size) return
    }
    runtime.members.delete(agent.id)
    await runtime.kernel.releaseHolder(agent.id, member.root)
    if (unmount || (agent.session?.header?.delegationDepth ?? 0) === 0) await runtime.kernel.unsubscribeHolder(agent.id, member.root)
    if (![...runtime.members.values()].some(other => other.root === member.root)) {
      await runtime.kernel.clearRuntime(member.root, { releaseWriter: true })
    }
  }
  return {
    run,
    disposed(agent) {
      runtime.revoked.add(agent)
      mount.pending.get(agent)?.abort()
      return runtime.kernel.ordered(related(ctx, runtime, agent), () => detach(agent))
    },
    close() {
      if (closing) return closing
      mount.active = false
      for (const pending of mount.pending.values()) pending.abort()
      const agents = new Set(mount.pending.keys())
      for (const member of runtime.members.values()) if (member.mounts?.has(mount)) agents.add(member.agent)
      const draining = [...agents].map(agent => runtime.kernel.ordered(related(ctx, runtime, agent), () => detach(agent, true)))
      closing = Promise.allSettled(draining).then(async results => {
        if (--runtime.mountCount === 0 && runtimes.get(runtime.home) === runtime) {
          runtimes.delete(runtime.home)
          await runtime.storage.close()
        }
        if (results.some(result => result.status === 'rejected')) throw new Error('blackboard: cleanup incomplete')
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
  return header?.parentSession || (header && header.isSeeded !== true ? undefined : captured)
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
  const pending = runtime.kernel.ordered([agent.id, source], () =>
    resolveRoot(ctx, agent, runtime, mount, source, deadline, undefined, capture))
  resolving.set(agent, pending)
  try { return await pending } finally { resolving.delete(agent); capture?.close() }
}

async function resolveRoot(ctx, agent, runtime, mount, source, deadline = performance.now() + 5000, check = () => {}, capture = undefined) {
  const controller = new AbortController()
  mount?.pending?.set(agent, controller)
  const timer = setTimeout(() => controller.abort(), Math.ceil(deadline - performance.now()))
  const budget = { deadline, signal: controller.signal, capture, current() {
    check()
    if (controller.signal.aborted || performance.now() >= deadline) throw new Error('blackboard: preparation timeout')
  } }
  const prepare = () => runtime.kernel.admitted(budget, () => prepareRoot(ctx, agent, runtime, mount, source, budget))
  try {
    return await (source && source !== agent.id ? runtime.kernel.withSource(source, prepare) : Promise.resolve().then(prepare))
  } finally {
    clearTimeout(timer)
    mount?.pending?.delete(agent)
  }
}

// Host persistence offers no cancellation. Detach only the wait, never
// authorize work from a late result or pretend an issued flush rolled back.
async function hostWait(signal, operation) {
  signal.throwIfAborted()
  let cancel
  const stopped = new Promise((_, reject) => {
    cancel = () => reject(new Error('blackboard: Agent disposed, mount inactive or persistence timeout'))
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
      if (typeof parentId === 'string' && parentId.length > 0) {
        runtime.forkSeeded ??= new Set()
        if (!runtime.forkSeeded.has(id)) {
          runtime.forkSeeded.add(id)
          try { await runtime.storage.seedFork(id, parentId, where.header.cwd, { ...budget, current }) } catch { ctx.logger?.warn?.('blackboard fork seeding failed') }
        }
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
