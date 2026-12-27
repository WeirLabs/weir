// Lane core: the ledger + check engine every lane mutation in the product
// funnels through. Owns the repo-resolution plumbing, this instance's
// watch-expiry timers, refresh/reconciliation, zombie-binding settlement
// (reconcileBinding / childSettled), and the single apply() that performs
// every state-machine transition — one-shot watch hits are collected in the
// same atomic ledger write (design D3), audit + delivery after the write.
// Workflows and views build on this module; it never imports them.
// ctx-free by construction: git, shell, questions, notifications, audit and
// the session-mode reader are injected (src/worktree/index.js wires them).
import { io, checkCurrent, operation, current } from './io.js'
import { dirname, isAbsolute, join, sep, basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { WORKTREE_CODES, WorktreeError } from './errors.js'
import { CHECKABLE, LANDABLE_FROM, nextFor, transition } from './state.js'
import { collectWatchHits, pruneExpiredWatches, removeWatchForExpiry } from './watches.js'
import { DEFAULT_ROOT, normalizeRoot, parseRepoConfig } from './rules.js'
import { reconcile } from './reconcile.js'
import { createLedger } from './ledger.js'
import { isTerminalStatus } from '../shared/terminal-evidence.js'
import { renderNotice, renderWatchExpired, renderWatchHit } from './prompts.js'

export const CONFIG_FILE = '.config.json'
const LOG_TAIL_LINES = 40

// Approval liveness must be shared by service instances over the same repo.
/** @type {Set<string>} */
const asking = new Set()
/** @param {{ rootPath: string }} repo @param {string} laneId */
export const approvalKey = (repo, laneId) => `${repo.rootPath}\0${laneId}`

/** Audit kind per state-machine event (AUDIT_SUBTYPES.worktree). */
const AUDIT_KIND = Object.freeze({
  'setup-ok': 'setup', 'setup-fail': 'setup', 'setup-retry': 'setup', bind: 'bind', checked: 'checked',
  'check-pass': 'check', 'check-fail': 'check', invalidate: 'invalidate', ask: 'ask', decline: 'decline',
  conflict: 'conflict', land: 'land', keep: 'cleanup', clean: 'cleanup', abandon: 'abandon', missing: 'abandon',
})

// Compare the same lane's conclusion, not the whole ledger or record. A
// failed bind restores these facts; scope, clocks for metadata, and watch
// updates do not replace them. A rebuild can produce equal history lengths.
/** @param {any} current @param {any} observed */
function sameLaneConclusion(current, observed) {
  return current.id === observed.id && current.createdAt === observed.createdAt &&
    current.path === observed.path && current.branch === observed.branch &&
    current.base?.branch === observed.base?.branch && current.base?.commit === observed.base?.commit &&
    current.ownerSession === observed.ownerSession && current.state === observed.state &&
    current.boundChild === observed.boundChild && current.boundHostPid === observed.boundHostPid &&
    current.landableTree === observed.landableTree && current.check?.tree === observed.check?.tree &&
    isDeepStrictEqual(current.asking, observed.asking) &&
    isDeepStrictEqual(current.history ?? [], observed.history ?? [])
}

/** @typedef {{ lane: any, stale?: (current: any) => WorktreeError }} LaneObservation */
/**
 * Comparable form of a path: realpath when it exists, '/'-separated, and
 * case-folded on win32.
 * @param {string} path
 * @param {string} [platform]
 */
export async function pathKey(path, platform = process.platform) {
  const { real } = await io('path', path)
  const slashed = real.split(sep).join('/')
  return platform === 'win32' ? slashed.toLowerCase() : slashed
}
export async function exists(path) {
  const info = await io('path', path)
  if (info.exists && (!info.directory || info.real !== path)) throw new Error('Unsafe worktree directory')
  return info.exists
}
export async function saveLog(repo, lane, log, text) {
  await io('log', repo.rootPath, { lane, name: basename(log), text })
}

/**
 * @typedef {object} LaneServiceDeps
 * @property {ReturnType<typeof import('./git.js').createGit>} git
 * @property {null | ((request: { command: string, cwd: string, timeoutMs: number, session?: any }) => Promise<{ code: number, output: string, denied: boolean, timedOut: boolean }>)} shellRun
 * @property {() => { enabled: boolean, root: string, maxActive: number, autoSetup: boolean }} settings
 * @property {null | ((agent: any, questions: any[], signal?: AbortSignal) => Promise<{ answers: Array<{ id: string, selected: string[], custom?: string }> }>)} ask
 * @property {(sessionId: string, text: string) => void} notify
 * @property {(type: string, data: any, root: string, sessionId?: string | null) => void} audit
  * @property {(session: any) => boolean} modeOf
  * @property {(session: any) => 'manual' | 'auto-keep' | 'auto-clean'} [approveModeOf] - the session's effective auto-approve mode (projection override ?? global setting ?? module default); absent = manual (no auto paths)
  * @property {(session: any) => 'session' | 'global'} [approveModeSourceOf] - where the effective mode comes from; absent = global
  * @property {() => 'manual' | 'auto-keep' | 'auto-clean'} [approveGlobal] - the resolved global default (module default when unset/invalid); absent = auto-clean
 * @property {(sessionId: string | undefined) => string | undefined} [localeOf] - the GUI language last reported for a session
 * @property {() => number} [now]
 * @property {(handler: () => void, delayMs: number) => any} [setTimer] - watch-expiry scheduler (tests); defaults to an unref'd setTimeout
 * @property {(handle: any) => void} [clearTimer]
 * @property {(pid: number) => boolean} [bindingHostStopped] - independent host liveness, true only on confirmed exit
 * @property {number} [pid] - this process id (tests)
 * @property {{ warn?: (message: string) => void }} [logger]
 * @property {(boundChild: string, ownerSession: string | null, context: { root: string }) => Promise<{ childAlive: boolean, ownerAlive: boolean, terminalEvidence: { source: string, detail: string } | null }>} [bindingLiveness] - read-only zombie-binding probe (design D2); absent = LANE_BUSY refusals stand unreconciled
 */

/** @param {LaneServiceDeps} deps */
export function createLaneCore(deps) {
  const { git, settings } = deps
  const now = deps.now ?? Date.now
  /** Effective auto-approve mode for a session, fail-safe to `manual` so a missing dep (tests, older wiring) never auto-approves. @param {any} session */
  const approveModeSafe = (session) => {
    try {
      return deps.approveModeOf?.(session) ?? 'manual'
    } catch {
      return 'manual'
    }
  }
  /** Where the effective mode comes from ('session' override vs 'global' setting). @param {any} session */
  const approveModeSourceSafe = (session) => {
    try {
      return deps.approveModeSourceOf?.(session) ?? 'global'
    } catch {
      return 'global'
    }
  }
  const resolved = new Map()
  const ledgers = new Map()
  const generation = new Map()
  let next = 0
  function remember(map, key, value) {
    map.delete(key)
    map.set(key, value)
    if (map.size > 128) map.delete(map.keys().next().value)
  }
  const pid = deps.pid ?? process.pid
  const hostStopped = deps.bindingHostStopped ?? ((/** @type {number} */ otherPid) => {
    try { process.kill(otherPid, 0); return false } catch (error) {
      return /** @type {any} */ (error)?.code === 'ESRCH'
    }
  })
  const coldHostStopped = (/** @type {any} */ lane) => Number.isSafeInteger(lane.boundHostPid) && lane.boundHostPid > 0 && lane.boundHostPid !== pid && hostStopped(lane.boundHostPid)
  /** Whether an approval card recorded in the ledger is still open somewhere. @param {any} repo @param {any} lane */
  const askAlive = (repo, lane) => {
    const owner = lane.asking?.pid
    if (owner === pid) return asking.has(approvalKey(repo, lane.id))
    if (typeof owner !== 'number') return false
    try {
      process.kill(owner, 0)
      return true
    } catch {
      return false
    }
  }

  // ─── watch-expiry timers (this instance only; the ledger owns the truth) ─

  /** Watch-expiry timers armed by THIS service instance, watch id → handle.
   * The lock arbitrates between instances: whichever instance removes the
   * record under the ledger lock delivers that watch's single expiry notice. */
  const watchTimers = new Map()
  const warmups = new Map()
  const backoff = new Map()
  let closed = false
  function reset() {
    for (const id of watchTimers.keys()) disarmWatch(id)
    for (const task of warmups.values()) task.controller.abort()
    warmups.clear()
    backoff.clear()
    generation.clear()
    resolved.clear()
    ledgers.clear()
  }
  function close() { closed = true; reset() }

  // Coalesce only passive reads. Commands, panel requests and recovery retain
  // their own cancellation authority; all publish to the same ledger cache.
  function warm(session, owner) {
    if (closed || !session?.header?.cwd || !deps.settings().enabled) return
    const cwd = session.header.cwd, root = deps.settings().root
    const key = JSON.stringify([cwd, root])
    if (performance.now() < backoff.get(key)) return
    let task = warmups.get(key)
    if (task?.controller.signal.aborted) task = null
    if (!task) {
      if (warmups.size >= 16) return
      task = { controller: new AbortController(), users: new Map() }
      warmups.set(key, task)
      const { controller, users } = task
      const valid = () => !closed && !controller.signal.aborted && settings().enabled && settings().root === root &&
        [...users.values()].some(user => user.current())
      setImmediate(async () => {
        const timer = setTimeout(() => controller.abort(), 5000)
        try {
          if (!valid()) return
          await operation.run({ signal: controller.signal, current: valid, passive: true }, async () => {
            const repo = await repoFor(cwd)
            const ledger = await repo.ledger.read({ verify: true })
            if (!valid() || repoCached(session) !== repo) return
            for (const user of users.values()) if (user.current()) user.ready?.(repo)
            for (const entry of ledger.watches) armWatch(repo, entry)
          })
        } catch {
          if (warmups.get(key) === task && controller.signal.aborted && users.size) remember(backoff, key, performance.now() + 60000)
        } finally {
          clearTimeout(timer)
          if (warmups.get(key) === task) warmups.delete(key)
          for (const user of users.values()) user.off?.()
        }
      })
    }
    if (task.users.has(session) || task.users.size >= 32) return
    const leave = () => {
      task.users.delete(session)
      if (!task.users.size) task.controller.abort()
    }
    const signal = owner?.signal
    signal?.addEventListener('abort', leave, { once: true })
    task.users.set(session, { current: () => session.header?.cwd === cwd && !signal?.aborted && (!owner || owner.current()),
      ready: owner?.ready, off: () => signal?.removeEventListener('abort', leave) })
  }
  const setTimer = deps.setTimer ?? ((/** @type {() => void} */ handler, /** @type {number} */ delayMs) => {
    const timer = setTimeout(handler, delayMs)
    timer.unref?.()
    return timer
  })
  const clearTimer = deps.clearTimer ?? clearTimeout

  /** @param {string} watchId */
  function disarmWatch(watchId) {
    const handle = watchTimers.get(watchId)
    if (handle !== undefined) {
      clearTimer(handle)
      watchTimers.delete(watchId)
    }
  }

  /** @param {any} repo @param {any} entry */
  function armWatch(repo, entry) {
    if (closed || !current() || watchTimers.has(entry.id)) return
    const delay = entry.expiresAt - now()
    if (delay <= 0) return
    const lifetime = deps.lifetime?.()
    const active = () => !closed && !lifetime?.aborted && settings().enabled && (!deps.lifetime || repoCached({ header: { cwd: repo.cwd } }) === repo)
    const handle = setTimer(() => {
      if (watchTimers.get(entry.id) !== handle || !active()) return
      watchTimers.delete(entry.id)
      return operation.run({ signal: lifetime, current: active }, () => expireWatch(repo, entry.id)).catch((error) => deps.logger?.warn?.(`worktree: watch expiry failed: ${/** @type {any} */ (error)?.message ?? error}`))
    }, Math.min(delay, 2147483647))
    watchTimers.set(entry.id, handle)
  }

  /**
   * An expiry timer fired: remove the watch under the ledger lock; only the
   * instance that actually removes the record delivers the expiry notice
   * (the watch's single delivery), so two instances can never double-deliver.
   * @param {any} repo @param {string} watchId
   */
  async function expireWatch(repo, watchId) {
    const removed = await repo.ledger.update((/** @type {any} */ ledger) => {
      const watch = removeWatchForExpiry(ledger, watchId, now())
      return watch ? { ledger, result: watch } : {}
    })
    if (!removed) return
    deps.audit('watch', { lane: removed.laneId, sessionId: removed.sessionId, states: removed.states, outcome: 'expired' }, repo.mainRoot, removed.sessionId)
    try {
      deps.notify(removed.sessionId, renderWatchExpired(removed))
    } catch (error) {
      deps.logger?.warn?.(`worktree: watch-expiry notification failed: ${/** @type {any} */ (error)?.message ?? error}`)
    }
  }

  /**
   * Ledger lazy-cleanup + per-instance timer arming (design D4). Runs on every
   * refresh — which is also the host-load path: watches whose deadline passed
   * while the host was down are pruned silently + audited (never delivered,
   * never hit-tested); every live watch gets this instance's expiry timer.
   * @param {any} repo
   */
  async function syncWatches(repo) {
    const pruned = await repo.ledger.update((/** @type {any} */ ledger) => {
      const expired = pruneExpiredWatches(ledger, now())
      return expired.length > 0 ? { ledger, result: expired } : {}
    })
    for (const watch of pruned ?? []) {
      deps.audit('watch', { lane: watch.laneId, sessionId: watch.sessionId, states: watch.states, outcome: 'pruned' }, repo.mainRoot, watch.sessionId)
    }
    for (const entry of (await repo.ledger.read()).watches) armWatch(repo, entry)
  }

  const cwdOf = (/** @type {any} */ session) => {
    const cwd = session?.header?.cwd
    if (typeof cwd !== 'string' || !cwd) throw new WorktreeError(WORKTREE_CODES.NOT_A_REPO, 'this session has no working directory')
    return cwd
  }

  function config() {
    const value = settings()
    if (closed || !value.enabled) throw new WorktreeError(WORKTREE_CODES.WORKTREE_DISABLED, 'worktree lanes are disabled (worktreeEnabled is off)')
    return value
  }

  /** @param {string} cwd */
  async function repoFor(cwd) {
    const root = normalizeRoot(config().root)
    const key = `${cwd}\0${root}`
    const ticket = ++next
    const valid = () => (generation.get(key) ?? 0) < ticket && normalizeRoot(config().root) === root
    try {
      checkCurrent()
      const version = await git.version(cwd)
      if (!git.supported(version)) throw new WorktreeError(WORKTREE_CODES.GIT_TOO_OLD, `git ${version.join('.')} is too old; worktree lanes need git 2.38 or newer`)
      const info = await git.repoOf(cwd)
      if (!info) throw new WorktreeError(WORKTREE_CODES.NOT_A_REPO, `${cwd} is not inside a git repository`)
      const main = await io('path', info.mainRoot)
      if (!main.directory) throw new WorktreeError('GIT_FAILED', 'Cannot verify Git main root')
      const mainRoot = main.real, commonDir = info.commonDir
      const rootPath = join(mainRoot, ...root.split('/'))
      const identity = JSON.stringify([rootPath, commonDir, main.identity])
      const ledger = ledgers.get(identity) ?? createLedger(rootPath, { now })
      remember(ledgers, identity, ledger)
      const prior = resolved.get(key)
      const repo = prior?.ledger === ledger ? prior : { cwd, mainRoot, commonDir, root, rootPath, ledger, version, unmanaged: [] }
      checkCurrent()
      if (valid()) {
        remember(generation, key, ticket)
        remember(resolved, key, repo)
      }
      else if (resolved.get(key)?.ledger !== ledger) throw new Error('Repository changed during discovery')
      return repo
    } catch (error) {
      // A withdrawn lookup is not evidence against another session's binding.
      if ((generation.get(key) ?? 0) < ticket && current()) {
        remember(generation, key, ticket)
        resolved.delete(key)
      }
      throw error
    }
  }

  /** Resolved repo for sync callers (prompt board), or null. @param {any} session */
  function repoCached(session) {
    try {
      const value = settings()
      if (closed || !value.enabled) return null
      const cwd = cwdOf(session)
      const key = `${cwd}\0${normalizeRoot(value.root)}`
      return resolved.get(key) ?? null
    } catch {
      return null
    }
  }

  // ─── ledger helpers ───────────────────────────────────────────────────

  /** @param {any} repo @param {string} laneId */
  async function laneOf(repo, laneId) {
    const lane = (await repo.ledger.read()).lanes.find((/** @type {any} */ entry) => entry.id === laneId)
    if (!lane) throw new WorktreeError(WORKTREE_CODES.UNKNOWN_LANE, `no lane "${laneId}" in ${repo.rootPath}`)
    return lane
  }

  /**
   * Transition one lane under the ledger lock. Operation-specific checks
   * retain priority; a stale observation is refused (or skipped if silent)
   * before an event factory can run. The lock covers the factory's Git effects
   * and the resulting atomic write; audit and delivery run after release. No
   * nested ledger calls or user waits in the factory.
   * @param {any} repo @param {string} laneId @param {any} decision @param {(lane: any, ledger: any) => void} [check]
   * @param {LaneObservation} [observation]
   */
  async function apply(repo, laneId, decision, check, observation) {
    /** Watches this transition consumed (removed in the same atomic write). @type {any[]} */
    let hits = []
    let event
    const lane = await repo.ledger.update(async (/** @type {any} */ ledger) => {
      const index = ledger.lanes.findIndex((/** @type {any} */ entry) => entry.id === laneId)
      if (index === -1) {
        if (observation && !observation.stale) return {}
        throw new WorktreeError(WORKTREE_CODES.UNKNOWN_LANE, `no lane "${laneId}"`)
      }
      const current = ledger.lanes[index]
      check?.(current, ledger)
      if (observation && !sameLaneConclusion(current, observation.lane)) {
        if (!observation.stale) return {}
        throw observation.stale(current)
      }
      event = typeof decision === 'function' ? await decision(current) : decision
      if (event.patchOnly) {
        Object.assign(current, event.patch)
        return { ledger, result: current, receipt: event.receipt === true, uncertain: event.uncertain }
      }
      const next = transition(current, { at: now(), ...event })
      ledger.lanes[index] = next
      // One-shot watches: a hit is removed in the SAME atomic write as the
      // state transition, so it can never be collected twice (design D3).
      hits = collectWatchHits(ledger, next)
      return { ledger, result: next, receipt: event.receipt === true, uncertain: event.uncertain }
    })
    if (!lane || event.patchOnly) return lane
    const kind = AUDIT_KIND[/** @type {keyof typeof AUDIT_KIND} */ (event.type)]
    // `event.audit` carries extra payload for the SAME kind (the auto-approve
    // marker on land/abandon) without a new audit type; transition() ignores
    // the key, so it never leaks into the lane record.
    if (kind) deps.audit(kind, { lane: lane.id, from: lane.history.at(-1)?.from, to: lane.state, event: event.type, reason: event.reason ?? null, by: event.by ?? 'host', ...(event.audit ?? {}) }, repo.mainRoot, lane.ownerSession)
    for (const hit of hits) {
      disarmWatch(hit.id)
      try {
        deps.notify(hit.sessionId, renderWatchHit(lane))
      } catch (error) {
        deps.logger?.warn?.(`worktree: watch-hit notification failed: ${/** @type {any} */ (error)?.message ?? error}`)
      }
    }
    return lane
  }

  /** Non-state field update (no transition). @param {any} repo @param {string} laneId @param {(lane: any) => any} patch */
  async function patchLane(repo, laneId, patch) {
    return repo.ledger.update((/** @type {any} */ ledger) => {
      const index = ledger.lanes.findIndex((/** @type {any} */ entry) => entry.id === laneId)
      if (index === -1) return {}
      ledger.lanes[index] = { ...ledger.lanes[index], ...patch(ledger.lanes[index]), updatedAt: now() }
      return { ledger, result: ledger.lanes[index] }
    })
  }

  /**
   * Binding-commit CAS (lane-binding-authoritative-commit D1): the nonce check
   * and the childId swap happen in ONE atomic ledger write — under the same
   * exclusive lock the reservation clearers (force-reclaim's childSettled and
   * reconcile --rebuild's ledger.replace) go through, so a reclaimed
   * reservation can never be committed onto. Refuses LANE_RESERVATION_LOST
   * when the lane no longer holds the nonce or is no longer `working`; the
   * refusal carries the structured facts (state, reservationHeld) and
   * lane-workflows owns the model-facing copy (D2). Deliberately separate
   * from patchLane: a refused commit is a structured refusal, not an empty
   * patch.
   * @param {any} repo @param {string} laneId @param {string} nonce @param {string} childId
   */
  async function commitBinding(repo, laneId, nonce, childId) {
    return replaceBinding(repo, laneId, nonce, childId)
  }

  /** Hand an existing writer's binding to its replacement under the same CAS.
   * @param {any} repo @param {string} laneId @param {string} fromChildId @param {string} toChildId
   */
  async function transferBinding(repo, laneId, fromChildId, toChildId) {
    const lane = await replaceBinding(repo, laneId, fromChildId, toChildId)
    deps.audit('bind', { lane: laneId, fromChildId, child: toChildId, outcome: 'transferred' }, repo.mainRoot, lane.ownerSession)
    return lane
  }

  /** @param {any} repo @param {string} laneId @param {string} expectedChild @param {string} childId */
  async function replaceBinding(repo, laneId, expectedChild, childId) {
    return repo.ledger.update((/** @type {any} */ ledger) => {
      const index = ledger.lanes.findIndex((/** @type {any} */ entry) => entry.id === laneId)
      if (index === -1) {
        throw new WorktreeError(WORKTREE_CODES.LANE_RESERVATION_LOST, `lane "${laneId}" no longer exists in ${repo.rootPath}`, {
          lane: laneId,
          data: { state: null, reservationHeld: false },
        })
      }
      const current = ledger.lanes[index]
      if (current.boundChild !== expectedChild || current.state !== 'working') {
        throw new WorktreeError(WORKTREE_CODES.LANE_RESERVATION_LOST, `lane ${laneId} is ${current.state} and ${current.boundChild === expectedChild ? 'still holds' : 'no longer holds'} the expected binding`, {
          lane: laneId,
          data: { state: current.state, reservationHeld: current.boundChild === expectedChild },
        })
      }
      ledger.lanes[index] = { ...current, boundChild: childId, boundHostPid: pid, updatedAt: now() }
      return { ledger, result: ledger.lanes[index] }
    })
  }

  /** @param {any} lane @param {string} [detail] */
  function notifyOwner(lane, detail) {
    if (!lane?.ownerSession) return
    try {
      deps.notify(lane.ownerSession, renderNotice(lane, detail))
    } catch (error) {
      deps.logger?.warn?.(`worktree: notification failed: ${/** @type {any} */ (error)?.message ?? error}`)
    }
  }

  /** @param {any} lane */
  function result(lane, summary, extra = {}) {
    return {
      lane: lane.id, state: lane.state, summary, path: lane.path, branch: lane.branch, next: nextFor(lane),
      ...(lane.check?.enabled && Array.isArray(lane.check.results) && lane.check.results.length ? { check: { results: lane.check.results.map((/** @type {any} */ entry) => ({ name: entry.name, exit: entry.exit, ms: entry.ms })) } } : {}),
      ...extra,
    }
  }

  /** @param {any} repo */
  async function readConfig(repo) {
    const raw = await io('config', repo.rootPath)
    return parseRepoConfig(raw ?? undefined)
  }

  /** @param {any} repo @param {string} laneId @param {string} name */
  function logFile(repo, laneId, name) {
    const dir = join(repo.rootPath, '.logs', laneId)
    return join(dir, `${name}.log`)
  }

  // ─── reconciliation ───────────────────────────────────────────────────

  /** @param {any} repo */
  async function refresh(repo) {
    // Watch maintenance first (design D4): prune watches that expired while
    // the host was down (silent + audited) and arm this instance's timers;
    // the reconcile transitions below then hit only live watches.
    await syncWatches(repo)
    const ledger = await repo.ledger.read()
    const worktrees = await git.worktreeList(repo.mainRoot)
    const mainBranch = await git.currentBranch(repo.mainRoot)
    /** @type {Map<string, string | null>} */
    const trees = new Map()
    for (const lane of ledger.lanes) {
      if (LANDABLE_FROM.includes(lane.state) && lane.landableTree && await exists(lane.path)) trees.set(lane.id, await git.tree(lane.path))
    }
    const keys = new Map()
    for (const path of new Set([repo.rootPath, ...worktrees.map(row => row.path), ...ledger.lanes.map(lane => lane.path)])) {
      keys.set(path, await pathKey(path))
    }
    const outcome = reconcile({ lanes: ledger.lanes, worktrees, rootPath: repo.rootPath, mainBranch, trees, normalize: path => keys.get(path) })
    for (const event of outcome.events) {
      const observed = ledger.lanes.find((/** @type {any} */ lane) => lane.id === event.id)
      await apply(repo, event.id, { type: event.type, reason: event.reason }, undefined, { lane: observed }).catch(() => {})
    }
    // An approval card dies with the tool call that raised it (restart,
    // crash): such a lane is declined, never left waiting forever.
    for (const lane of ledger.lanes) {
      if (lane.state === 'awaiting-approval' && !askAlive(repo, lane)) {
        await apply(repo, lane.id, { type: 'decline', reason: 'the approval card was closed before an answer (the tool call ended)' }, (current) => {
          if (askAlive(repo, current)) throw new Error('the approval changed during reconciliation')
        }, { lane }).catch(() => {})
      }
    }
    const flagsChanged = ledger.lanes.some((/** @type {any} */ lane) => outcome.baseMoved.has(lane.id) && Boolean(lane.baseMoved) !== outcome.baseMoved.get(lane.id))
    if (flagsChanged) {
      await repo.ledger.update((/** @type {any} */ current) => {
        for (const lane of current.lanes) if (outcome.baseMoved.has(lane.id)) lane.baseMoved = outcome.baseMoved.get(lane.id)
        return { ledger: current }
      })
    }
    if (outcome.unmanaged.length && outcome.unmanaged.join() !== repo.unmanaged.join()) {
      deps.audit('reconcile', { unmanaged: outcome.unmanaged }, repo.mainRoot, null)
    }
    repo.unmanaged = outcome.unmanaged
    return { mainBranch, unmanaged: outcome.unmanaged }
  }

  // ─── binding reconciliation (zombie-lane settlement) ────────────────────

  /** One-phrase reconciliation outcome for LANE_BUSY messages. @param {any} verdict */
  function reconcileNote(verdict) {
    if (verdict?.childAlive) return 'the bound worker is still live'
    if (verdict?.ownerAlive) return 'the lane owner session is still live'
    return 'no terminal evidence exists for the bound worker (offline is not dead)'
  }

  /**
   * Zombie-binding reconciliation (worktree-zombie-lane-reclamation D1/D2):
   * the read-only liveness probe runs before any LANE_BUSY refusal. Only
   * terminal evidence ∧ both sides dead settles the binding — through the
   * exact childSettled path, so a reconciled settlement is indistinguishable
   * from a live one downstream — and the settlement is audited
   * (worktree/reconcile-binding), exactly once (the call that actually
   * cleared the binding audits; a concurrent/repeat reconcile finds the
   * binding gone and audits nothing). A refusal leaves the ledger untouched.
   * `forced` skips the probe: the user's explicit card decision (D4).
   * @param {any} repo @param {any} lane @param {any} session @param {{ forced?: boolean }} [options]
   * @returns {Promise<{ settled: boolean, lane: any, verdict: any, childId: string, forced: boolean } | null>} null = no binding, or no probe available
   */
  async function reconcileBinding(repo, lane, session, options = {}) {
    if (!lane?.boundChild) return null
    const childId = lane.boundChild
    const forced = options.forced === true
    /** @type {any} */
    let verdict = null
    if (!forced) {
      if (typeof deps.bindingLiveness !== 'function') return null
      try {
        verdict = await deps.bindingLiveness(childId, lane.ownerSession ?? null, { root: repo.mainRoot })
      } catch (error) {
        deps.logger?.warn?.(`worktree: binding liveness probe failed for lane ${lane.id}: ${/** @type {any} */ (error)?.message ?? error}`)
        return null
      }
      if (!verdict || verdict.childAlive || verdict.ownerAlive || !verdict.terminalEvidence) {
        return { settled: false, lane, verdict, childId, forced }
      }
    }
    const cleared = await childSettled(childId, session, {
      // A new host may have claimed this binding during the asynchronous probe.
      canRelease: current => current.id === lane.id && current.ownerSession === lane.ownerSession &&
        (forced || (current.boundHostPid === lane.boundHostPid && (current.boundHostPid == null || coldHostStopped(current)))),
    })
    const after = await laneOf(repo, lane.id)
    if (cleared != null) {
      deps.audit('reconcile-binding', {
        lane: lane.id,
        child: childId,
        ownerSession: lane.ownerSession ?? null,
        forced,
        evidence: verdict?.terminalEvidence ?? null,
        childAlive: verdict?.childAlive ?? null,
        ownerAlive: verdict?.ownerAlive ?? null,
      }, repo.mainRoot, lane.ownerSession)
    }
    return { settled: after.boundChild == null, lane: after, verdict, childId, forced }
  }

  /**
   * A bound writer settled: free the lane and run the host check. `silent`
   * suppresses the immediate notice when the caller reports the outcome
   * itself (foreground result / job result); background verification still
   * notifies when it finishes.
   * @param {string} childId @param {any} parentSession @param {{ silent?: boolean, supervised?: () => boolean, canRelease?: (current: any) => boolean }} [options]
   */
  async function childSettled(childId, parentSession, options = {}) {
    let repo
    try {
      repo = await repoFor(cwdOf(parentSession))
    } catch {
      return null
    }
    const lane = await repo.ledger.update((/** @type {any} */ ledger) => {
      const bound = ledger.lanes.find((/** @type {any} */ entry) => entry.boundChild === childId && entry.state === 'working')
      if (!bound || (options.canRelease && !options.canRelease(bound))) return {}
      if (options.supervised && (bound.ownerSession !== parentSession.id || bound.boundHostPid !== pid ||
          repoCached(parentSession) !== repo || ledger.lanes.filter((/** @type {any} */ row) => row.boundChild === childId).length !== 1 ||
          options.supervised() !== true)) return {}
      bound.deliveryChild = childId
      bound.boundChild = null
      delete bound.boundHostPid
      bound.updatedAt = now()
      return { ledger, result: bound, authorize: () => !options.supervised || (repoCached(parentSession) === repo && options.supervised() === true) }
    })
    if (!lane) return null
    const checked = await runChecks(repo, lane.id, parentSession, { trigger: 'settle', silent: options.silent })
    return { ...checked, notice: renderNotice(checked, checked.reason ?? undefined) }
  }

  /** Independently verify a no-lane writer against the repository's binding ledger.
   * @param {any} session @param {string} childId
   * @returns {Promise<'bound' | 'unbound' | 'unknown'>}
   */
  async function writerBindingOf(session, childId) {
    const cwd = cwdOf(session)
    if (!isAbsolute(cwd) || !childId) return 'unknown'
    const info = await git.repoOf(cwd)
    if (!info) return 'unbound'
    const main = (await io('path', info.mainRoot)).real
    const roots = new Set([join(main, normalizeRoot(settings().root)), join(main, DEFAULT_ROOT)])
    // The configured root can change across boots. Registered Weir worktrees
    // still identify previous ledger locations; don't treat a missing ledger
    // alongside a registered Weir worktree as evidence of absence.
    const registered = info.worktrees.filter(row => row.branch?.startsWith('weir/'))
    for (const row of registered) {
      if (!isAbsolute(row.path)) return 'unknown'
      roots.add(dirname(row.path))
    }
    const recordedPaths = new Set()
    for (const root of roots) {
      const ledger = await createLedger(root).read({ verify: true })
      for (const lane of ledger.lanes) {
        if (lane.boundChild === childId) return 'bound'
        if (lane.boundChild != null && typeof lane.boundChild !== 'string') return 'unknown'
        recordedPaths.add(await pathKey(lane.path))
      }
    }
    for (const row of registered) if (!recordedPaths.has(await pathKey(row.path))) return 'unknown'
    return 'unbound'
  }
  /** @param {any} lane @param {any} guard @param {string} childId @param {string} ownerId */
  async function matchesWriter(lane, guard, childId, ownerId) {
    return guard?.readOnly === false && ownerId && lane.id === guard.laneId && lane.ownerSession === ownerId &&
      lane.state === 'working' && lane.boundChild === childId && await pathKey(lane.path) === guard.lanePath &&
      JSON.stringify(lane.scope?.length ? lane.scope : null) === JSON.stringify(guard.scope)
  }

  // Resume and cold recovery compete at this same ledger lock. Claim before
  // the creation hook admits input, so a different live host can never reclaim
  // this writer based on the old process's exit.
  /** @param {any} session @param {any} guard @param {string} childId @param {string} ownerId */
  async function claimChildBinding(session, guard, childId, ownerId) {
    const repo = await repoFor(cwdOf(session))
    return repo.ledger.update(async (/** @type {any} */ ledger) => {
      const lane = ledger.lanes.find((/** @type {any} */ row) => row.id === guard?.laneId)
      if (!lane || !await matchesWriter(lane, guard, childId, ownerId)) return {}
      // A legacy unowned binding is not a death proof. It can be inspected, but
      // cannot be automatically claimed or released across hosts.
      if (lane.boundHostPid !== pid && !coldHostStopped(lane)) return {}
      if (lane.boundHostPid === pid) return { result: true }
      lane.boundHostPid = pid
      return { ledger, result: true }
    })
  }

  /** @param {string} childId @param {any} session @param {any} guard @param {string} status @param {() => boolean} stillCold @param {() => Promise<boolean>} [onProven] */
  async function recoverChildBinding(childId, session, guard, status, stillCold, onProven) {
    if (!isTerminalStatus(status) || !deps.settings().enabled) return null
    const repo = await repoFor(cwdOf(session))
    const lane = await repo.ledger.update(async (/** @type {any} */ ledger) => {
      const matches = ledger.lanes.filter((/** @type {any} */ row) => row.boundChild === childId)
      const [bound] = matches
      if (matches.length !== 1 || !await matchesWriter(bound, guard, childId, session?.id)) return {}
      const previous = { ...bound }
      const authorized = () =>
        repoCached(session) === repo && coldHostStopped(previous) && stillCold() === true
      if (!await exists(bound.path) || !authorized()) return {}
      // The receipt is bounded by the audit pool. Retain the same ledger lock
      // across this proof; an activation cannot claim the writer in between.
      if (onProven && (await onProven() !== true || !authorized())) return {}
      bound.deliveryChild = childId
      bound.boundChild = null
      delete bound.boundHostPid
      bound.updatedAt = now()
      return { ledger, result: bound, authorize: authorized }
    })
    if (!lane) return null
    deps.audit('reconcile-binding', { lane: lane.id, child: childId, ownerSession: session.id,
      forced: false, trigger: 'cold-recovery', evidence: { source: 'committed-turn', status }, quiescence: 'binding-host-exited' }, repo.mainRoot, session.id)
    return runChecks(repo, lane.id, session, { trigger: 'settle' })
  }

  // ─── checks ───────────────────────────────────────────────────────────

  /** @param {any} current */
  function checkChanged(current) {
    return new WorktreeError(current.boundChild ? WORKTREE_CODES.LANE_BUSY : WORKTREE_CODES.ILLEGAL_TRANSITION,
      `lane ${current.id} changed while being checked`, { lane: current.id, next: nextFor(current) })
  }
  /**
   * Mandatory preconditions, then (when configured) verification in the
   * background. Returns the lane as of the precondition outcome.
   * @param {any} repo @param {string} laneId @param {any} session @param {{ trigger: string, awaitVerification?: boolean, silent?: boolean }} options
   */
  async function runChecks(repo, laneId, session, options) {
    const tell = (/** @type {any} */ lane, /** @type {string} */ detail) => {
      if (!options.silent) notifyOwner(lane, detail)
    }
    const lane = await laneOf(repo, laneId)
    if (!CHECKABLE.includes(lane.state)) return lane
    if (lane.boundChild) {
      // Zombie-binding reconciliation (D1) before the refusal: only terminal
      // evidence ∧ both sides dead clears the binding (audited); the settle
      // path then ran this very check, so return its outcome.
      const outcome = await reconcileBinding(repo, lane, session)
      if (outcome?.settled) return outcome.lane
      const detail = outcome?.verdict ? ` (binding reconciliation: ${reconcileNote(outcome.verdict)}; the abandon confirmation card offers a force-reclaim)` : ''
      throw new WorktreeError(WORKTREE_CODES.LANE_BUSY, `lane ${laneId} has a running worker; the host checks it when the worker settles${detail}`, { lane: laneId, next: nextFor(lane) })
    }
    // Git probes run outside the lock; a newer binding or decision wins.
    const observation = { lane, stale: checkChanged }
    const changes = await git.status(lane.path)
    /** @type {{ to: string, reason: string } | null} */
    let failed = null
    if (changes.length > 0) failed = { to: 'dirty', reason: `${changes.length} uncommitted path(s): ${changes.slice(0, 5).map((entry) => entry.path).join(', ')}` }
    else if ((await git.currentBranch(lane.path)) !== lane.branch) failed = { to: 'branch-moved', reason: `HEAD is not on ${lane.branch}` }
    else if ((await git.aheadBehind(repo.mainRoot, lane.base.branch, lane.branch)).ahead === 0) failed = { to: 'no-commits', reason: `no commits ahead of ${lane.base.branch}` }
    if (failed) {
      const next = await apply(repo, laneId, { type: 'checked', to: failed.to, reason: failed.reason }, undefined, observation)
      tell(next, failed.reason)
      return next
    }
    const tree = await git.tree(lane.path)
    /** @type {any} */
    let repoConfig
    try {
      repoConfig = await readConfig(repo)
    } catch (error) {
      const checking = await apply(repo, laneId, { type: 'checked', to: 'checking', patch: { check: { enabled: true, tree, results: [] } } }, undefined, observation)
      const failedLane = await apply(repo, checking.id, { type: 'check-fail', reason: /** @type {any} */ (error)?.message ?? String(error) }, undefined, { lane: checking, stale: checkChanged })
      tell(failedLane, failedLane.reason)
      return failedLane
    }
    if (repoConfig.check.length === 0) {
      const landable = await apply(repo, laneId, { type: 'checked', to: 'landable', patch: { landableTree: tree, check: { enabled: false, tree } } }, undefined, observation)
      tell(landable, 'mandatory checks passed; verification is not enabled for this repository')
      return landable
    }
    const checking = await apply(repo, laneId, { type: 'checked', to: 'checking', patch: { check: { enabled: true, tree, results: [], startedAt: now() } } }, undefined, observation)
    const run = runVerification(repo, checking, repoConfig.check, session, options.awaitVerification ? checkChanged : undefined)
    if (options.awaitVerification) return run
    void run.catch(() => deps.logger?.warn?.('worktree: verification interrupted; inspect current state'))
    return checking
  }

  /** @param {any} repo @param {any} checking @param {Array<{ name: string, run: string, timeoutSec: number }>} commands @param {any} session @param {LaneObservation['stale']} [stale] */
  async function runVerification(repo, checking, commands, session, stale) {
    const { id: laneId, path: lanePath, check: { tree } } = checking
    /** @type {any[]} */
    const results = []
    /** @type {string | null} */
    let failure = null
    let tail = ''
    if (!deps.shellRun) failure = `${WORKTREE_CODES.SHELL_UNAVAILABLE}: no shell executor is available for verification`
    for (const [index, command] of commands.entries()) {
      if (failure) break
      const log = logFile(repo, laneId, `${index + 1}-${command.name.replace(/[^A-Za-z0-9_.-]+/g, '-')}`)
      const started = now()
      try {
        const run = await /** @type {any} */ (deps.shellRun)({ command: command.run, cwd: lanePath, timeoutMs: command.timeoutSec * 1000, session })
        await saveLog(repo, laneId, log, run.output)
        results.push({ name: command.name, run: command.run, exit: run.code, ms: now() - started, log, denied: run.denied })
        if (run.code !== 0) {
          failure = `${command.name} ${run.timedOut ? 'timed out' : `exited ${run.code}`}${run.denied ? ' (sandbox denied)' : ''}`
          tail = run.output.split(/\r?\n/).slice(-LOG_TAIL_LINES).join('\n')
        }
      } catch (error) {
        results.push({ name: command.name, run: command.run, exit: -1, ms: now() - started, log })
        failure = `${command.name} could not run: ${/** @type {any} */ (error)?.message ?? error}`
      }
    }
    if (!failure) {
      const after = await git.status(lanePath)
      if (after.length > 0 || (await git.tree(lanePath)) !== tree) failure = 'verification modified lane content'
    }
    try {
      const decision = failure
        ? { type: 'check-fail', reason: failure, patch: { check: { enabled: true, tree, results, finishedAt: now() } } }
        : { type: 'check-pass', patch: { landableTree: tree, check: { enabled: true, tree, results, finishedAt: now() } } }
      const lane = await apply(repo, laneId, decision, undefined, { lane: checking, stale })
      if (!lane) return null
      const last = results.at(-1)
      notifyOwner(lane, failure ? `${failure}; log ${last?.log ?? 'n/a'}${tail ? `\n${tail}` : ''}` : `verification passed: ${results.map((entry) => entry.name).join(', ')}`)
      return lane
    } catch (error) {
      if (stale) throw error
      return null
    }
  }

  /**
   * worktree_check / /worktree check.
   * @param {any} session @param {string} laneId @param {{ verificationOnly?: boolean, awaitVerification?: boolean }} [options]
   */
  async function check(session, laneId, options = {}) {
    const repo = await repoFor(cwdOf(session))
    await refresh(repo)
    const current = await laneOf(repo, laneId)
    if (options.verificationOnly && (await readConfig(repo)).check.length === 0) {
      throw new WorktreeError(WORKTREE_CODES.VERIFICATION_DISABLED, 'verification is not enabled for this repository (no "check" in the worktree config)', { lane: laneId, next: nextFor(current) })
    }
    if (!CHECKABLE.includes(current.state)) {
      throw new WorktreeError(WORKTREE_CODES.ILLEGAL_TRANSITION, `lane ${laneId} is ${current.state} and cannot be checked`, { lane: laneId, next: nextFor(current) })
    }
    const lane = await runChecks(repo, laneId, session, { trigger: 'check', awaitVerification: options.awaitVerification })
    return result(lane, `lane ${lane.state}${lane.reason ? `: ${lane.reason}` : ''}`)
  }

  return {
    deps, git, now, pid, asking,
    approveModeSafe, approveModeSourceSafe,
    cwdOf, config, repoFor, repoCached, warm, reset, close,
    armWatch, disarmWatch,
    laneOf, apply, patchLane, commitBinding, transferBinding, notifyOwner, result, readConfig, logFile,
    refresh, reconcileNote, reconcileBinding, childSettled, writerBindingOf, claimChildBinding, recoverChildBinding, check,
  }
}
