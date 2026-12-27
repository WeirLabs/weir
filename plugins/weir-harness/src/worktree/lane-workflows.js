// Lane decision workflows: the phases that carry a user or policy decision —
// open / setup, binding (reserve for a child; the disputed-binding card),
// landing, cleanup / abandon, watches, repository config. Decision cards,
// auto-approve and removal semantics live only in this module. Every
// state-machine transition goes through the core's apply(); the direct
// ledger writes here are non-transition writes only (open's append, the
// subscribe check-vs-insert, the reconcile command's rebuild). ctx-free:
// all effects reach the injected deps through the core context.
import { isAbsolute, join, resolve as resolvePath } from 'node:path'
import { randomUUID } from 'node:crypto'
import { WORKTREE_CODES, WorktreeError } from './errors.js'
import { DISPATCHABLE, LANDABLE_FROM, isActive, nextFor, transition } from './state.js'
import { createWatch, normalizeWatchStates, upsertWatch, watchTimeoutMinutesOf } from './watches.js'
import { branchFor, laneIdFor, normalizeScope, parseRepoConfig, scopesOverlap, setupManagerFor, suggestChecks } from './rules.js'
import { bareSetupCommand, setupMissingReason } from './pkgmgr.js'
import { ensureExclude } from './exclude.js'
import { renderChildContract, renderWatchHit } from './prompts.js'
import { cardCopy, cardLocale, hasDirtyContent } from './cards.js'
import { io, operation, current as isCurrent, checkCurrent } from './io.js'
import { compactLedger } from './ledger-schema.js'
import { CONFIG_FILE, approvalKey, pathKey, exists, saveLog } from './lane-core.js'

const SETUP_TIMEOUT_MS = 600_000

/** @param {ReturnType<typeof import('./lane-core.js').createLaneCore>} core */
export function createLaneWorkflows(core) {
  const { deps, git, now, pid, asking, approveModeSafe, cwdOf, config, repoFor, laneOf, apply, patchLane, commitBinding, transferBinding, notifyOwner, result, readConfig, logFile, refresh, reconcileNote, reconcileBinding, armWatch, disarmWatch } = core

  function selected(answer, id) {
    const [reply] = answer?.answers ?? []
    return answer?.answers?.length === 1 && reply?.id === id && !reply.custom && reply.selected?.length === 1 ? reply.selected[0] : null
  }
  // Capture once at entry, not after discovery or the question. Carry it
  // through nested calls and the helper's ready/commit handshake.
  async function decide(session, agent, signal, action) {
    const parent = operation.getStore(), lifetime = deps.lifetime?.()
    const id = session?.id, cwd = cwdOf(session), root = config().root
    const approval = () => deps.approveModeOf ? deps.approveModeOf(session) : 'manual'
    const mode = deps.modeOf(session), approve = approval(), source = core.approveModeSourceSafe(session)
    const current = () => {
      try {
        return isCurrent(parent ?? {}) && (!agent || agent.session === session) && session.id === id &&
          cwdOf(session) === cwd && config().root === root && mode === deps.modeOf(session) &&
          ['manual', 'auto-clean', 'auto-keep'].includes(approve) && approval() === approve &&
          core.approveModeSourceSafe(session) === source
      } catch { return false }
    }
    return operation.run({ current, signal: AbortSignal.any([parent?.signal, lifetime, signal].filter(Boolean)) }, () => {
      checkCurrent()
      return action()
    })
  }
  // ─── open / setup ─────────────────────────────────────────────────────

  /**
   * The invocation for a DERIVED setup: resolved through deps.resolveSetup
   * when available (system tool first, DSH bundled runtime second), else the
   * legacy bare command. A user-configured setup never reaches this helper.
   * @param {string} manager
   * @returns {Promise<{ command: string, display: string } | { error: string }>}
   */
  async function deriveSetup(manager) {
    if (deps.resolveSetup) {
      const resolution = await deps.resolveSetup(manager)
      if (!resolution.ok) return { error: setupMissingReason(manager) }
      return { command: resolution.command, display: resolution.display }
    }
    const display = bareSetupCommand(manager)
    return { command: display, display }
  }


  /**
   * @param {any} session - the owning (main) session
   * @param {{ title: string, scope?: string[] }} args
   */
  async function open(session, args) {
    const settingsNow = config()
    if (typeof args?.title !== 'string' || args.title.trim().length === 0) throw new Error('worktree_open: title must be a non-empty string')
    const scope = normalizeScope(args.scope === undefined ? [] : args.scope, 'worktree_open')
    const repo = await repoFor(cwdOf(session))
    const base = await git.currentBranch(repo.mainRoot)
    if (!base) throw new WorktreeError(WORKTREE_CODES.DETACHED_HEAD, 'the main worktree is on a detached HEAD; check out a branch first', { next: { waitFor: 'user', hint: 'the user checks out a base branch' } })
    const baseCommit = await git.revParse(repo.mainRoot, 'HEAD')
    await refresh(repo)
    await ensureExclude(repo.commonDir, repo.root)
    const at = now()
    const noCommand = { type: 'setup-ok', patch: { setup: { status: settingsNow.autoSetup ? 'none' : 'disabled' } } }
    const lane = await repo.ledger.update(async (/** @type {any} */ ledger) => {
      const active = ledger.lanes.filter(isActive)
      if (active.length >= settingsNow.maxActive) {
        const lanes = active.map((/** @type {any} */ lane) => ({
          id: lane.id, state: lane.state,
          hint: lane.state === 'landable'
            ? `call worktree_land({ lane: "${lane.id}" })`
            : `wait for lane ${lane.id} or call worktree_abandon({ lane: "${lane.id}" })`,
        }))
        const hint = (lanes.find((lane) => lane.state === 'landable') ?? lanes[0]).hint
        throw new WorktreeError(WORKTREE_CODES.MAX_ACTIVE, `${active.length} lanes are active (limit ${settingsNow.maxActive}):\n${lanes.map((lane) => `${lane.id} · ${lane.state} · ${lane.hint}`).join('\n')}`, {
          data: { lanes }, next: { waitFor: 'user', hint },
        })
      }
      assertScopeAvailable(scope, active, 'opening the lane')
      const seq = ledger.seq + 1
      const id = laneIdFor(args.title, seq)
      const record = {
        id,
        title: args.title.trim(),
        path: join(repo.rootPath, id),
        branch: branchFor(id),
        base: { branch: base, commit: baseCommit },
        scope,
        state: 'preparing',
        ownerSession: session.id ?? null,
        boundChild: null,
        baseMoved: false,
        landableTree: null,
        setup: { status: 'pending' },
        check: null,
        land: null,
        cleanup: null,
        reason: null,
        createdAt: at,
        updatedAt: at,
        history: [],
      }
      // Publish the worktree before the reservation can be observed. A
      // concurrent refresh must not mark a just-admitted scope as missing.
      if (await git.branchExists(repo.mainRoot, record.branch)) throw new WorktreeError(WORKTREE_CODES.BRANCH_EXISTS, `branch ${record.branch} already exists`)
      const next = { ...ledger, seq, lanes: [...ledger.lanes, record] }
      // The no-command transition adds a history entry. Check that larger
      // shape under the same lock, but publish only the pending reservation.
      const ready = transition(record, noCommand)
      compactLedger({ ...next, lanes: [...ledger.lanes, ready] })
      await git.worktreeAdd(repo.mainRoot, record.path, record.branch, baseCommit)
      return { ledger: next, result: record }
    })
    deps.audit('open', { lane: lane.id, title: lane.title, branch: lane.branch, base: lane.base, scope }, repo.mainRoot, lane.ownerSession)
    let command = null
    let display = null
    /** @type {{ kind: 'configured' } | { kind: 'derived', manager: string } | null} */
    let provenance = null
    let configError = null
    if (settingsNow.autoSetup) {
      try {
        const configured = (await readConfig(repo)).setup ?? null
        if (configured) {
          command = display = configured
          provenance = { kind: 'configured' }
        } else {
          const manager = setupManagerFor(await io('files', lane.path))
          if (manager) {
            provenance = { kind: 'derived', manager }
            const derived = await deriveSetup(manager)
            if ('error' in derived) configError = derived.error.replaceAll('<lane>', lane.id)
            else ({ command, display } = derived)
          }
        }
      } catch (error) {
        configError = /** @type {any} */ (error)?.message ?? String(error)
      }
    }
    if (configError) {
      const failed = await apply(repo, lane.id, { type: 'setup-fail', reason: configError, patch: { setup: { status: 'failed' } } })
      return result(failed, `lane opened at ${failed.path}, but setup could not start: ${configError}`)
    }
    if (!command) {
      const ready = await apply(repo, lane.id, noCommand)
      return result(ready, `lane opened at ${ready.path} on ${ready.branch} (base ${base})`)
    }
    const preparing = await patchLane(repo, lane.id, () => ({ setup: { status: 'running', display: display ?? command, provenance } }))
    void runSetup(repo, lane.id, command, session, display ?? command)
    return result(preparing, `lane opened at ${preparing.path}; running setup: ${display ?? command}`)
  }

  /** @param {any} repo @param {string} laneId @param {string} command @param {any} session @param {string} [display] */
  async function runSetup(repo, laneId, command, session, display = command) {
    const log = logFile(repo, laneId, '0-setup')
    /** @type {{ ok: boolean, reason?: string }} */
    let outcome
    if (!deps.shellRun) {
      outcome = { ok: false, reason: `${WORKTREE_CODES.SHELL_UNAVAILABLE}: no shell executor is available to run "${command}"` }
    } else {
      try {
        const run = await deps.shellRun({ command, cwd: (await laneOf(repo, laneId)).path, timeoutMs: SETUP_TIMEOUT_MS, session })
        await saveLog(repo, laneId, log, `$ ${display}\n\n${run.output}`)
        outcome = run.code === 0
          ? { ok: true }
          : { ok: false, reason: run.denied ? `sandbox denied the setup (exit ${run.code}); switch the session permission and retry with /worktree setup ${laneId}, or skip with /worktree setup ${laneId} --skip` : run.timedOut ? 'setup timed out' : `setup exited ${run.code}` }
      } catch (error) {
        outcome = { ok: false, reason: `setup could not run: ${/** @type {any} */ (error)?.message ?? error}` }
      }
    }
    try {
      const lane = await apply(repo, laneId, outcome.ok
        ? { type: 'setup-ok', patch: { setup: { ...(await laneOf(repo, laneId)).setup, status: 'ok', display, log } } }
        : { type: 'setup-fail', reason: outcome.reason, patch: { setup: { ...(await laneOf(repo, laneId)).setup, status: 'failed', display, log } } })
      notifyOwner(lane, outcome.ok ? `setup finished: ${display}` : `${outcome.reason}; log ${log}`)
    } catch {
      // the lane moved on (abandoned) while setup ran: nothing to report
    }
  }

  /** /worktree setup <id> [--skip] @param {any} session @param {string} laneId @param {{ skip?: boolean }} options */
  async function setup(session, laneId, options = {}) {
    const repo = await repoFor(cwdOf(session))
    if (options.skip) {
      const lane = await apply(repo, laneId, { type: 'setup-ok', by: 'user', patch: { setup: { ...(await laneOf(repo, laneId)).setup, status: 'skipped' } } })
      return result(lane, 'setup skipped by the user')
    }
    const current = await laneOf(repo, laneId)
    // Execution strings are NEVER taken from the ledger: a stored display
    // may be the bare or unquoted form, and tools change between attempts.
    // Provenance decides the source — config wins, otherwise the lane's
    // lockfile (or the manager recorded at open) — and derived commands are
    // resolved fresh on every attempt.
    let command = null
    let display = current.setup?.display ?? null
    /** @type {string | null} */
    let manager = null
    try {
      const configured = (await readConfig(repo)).setup ?? null
      if (configured) {
        command = display = configured
      } else {
        manager = setupManagerFor(await io('files', current.path)) ?? current.setup?.provenance?.manager ?? null
        if (manager) {
          const derived = await deriveSetup(manager)
          if ('error' in derived) {
            // Still setup-failed: keep the state legal and refresh the reason.
            const failed = await patchLane(repo, laneId, (record) => ({
              setup: { ...record.setup, status: 'failed' },
              reason: derived.error.replaceAll('<lane>', laneId),
            }))
            return result(failed, `setup could not start: ${failed.reason}`)
          }
          ({ command, display } = derived)
        }
      }
    } catch (error) {
      throw new Error(/** @type {any} */ (error)?.message ?? String(error))
    }
    if (!command) {
      const lane = await apply(repo, laneId, { type: 'setup-ok', by: 'user', patch: { setup: { status: 'none' } } })
      return result(lane, 'no setup command applies; lane is ready')
    }
    const provenance = manager ? { kind: 'derived', manager } : { kind: 'configured' }
    const lane = await apply(repo, laneId, { type: 'setup-retry', by: 'user', patch: { setup: { status: 'running', display: display ?? command, provenance } } })
    void runSetup(repo, laneId, command, session, display ?? command)
    return result(lane, `setup restarted: ${display ?? command}`)
  }

  /** @param {string[]} scope @param {any[]} active @param {string} operation */
  function assertScopeAvailable(scope, active, operation) {
    const clash = active.find((other) => scopesOverlap(scope, other.scope ?? []))
    if (!clash) return
    const overlapping = {
      scope: scope.filter((glob) => scopesOverlap([glob], clash.scope)),
      laneScope: clash.scope.filter((/** @type {string} */ glob) => scopesOverlap(scope, [glob])),
    }
    const hint = `narrow the requested globs to avoid ${overlapping.laneScope.join(', ')} or wait for lane ${clash.id} to finish before ${operation}`
    throw new WorktreeError(WORKTREE_CODES.SCOPE_OVERLAP, `scope ${overlapping.scope.join(', ')} overlaps lane ${clash.id} (${overlapping.laneScope.join(', ')}); ${hint}`, {
      lane: clash.id, data: { overlapping }, next: { waitFor: 'user', hint },
    })
  }

  /** Declare extra write paths for the next binding, never for a live worker. @param {any} session @param {string} laneId @param {unknown} add */
  async function expandScope(session, laneId, add) {
    if ((session?.header?.delegationDepth ?? 0) >= 1) {
      throw new WorktreeError(WORKTREE_CODES.MAIN_AGENT_ONLY, 'only the main agent may call worktree_scope', { lane: laneId, next: { waitFor: 'user', hint: 'report the omitted path to the lane owner' } })
    }
    const additions = normalizeScope(add, 'worktree_scope')
    const repo = await repoFor(cwdOf(session))
    const { lane, added } = await repo.ledger.update((/** @type {any} */ ledger) => {
      const lane = ledger.lanes.find((/** @type {any} */ entry) => entry.id === laneId)
      if (!lane) throw new WorktreeError(WORKTREE_CODES.UNKNOWN_LANE, `no lane "${laneId}" in ${repo.rootPath}`)
      if (!session?.id || session.id !== lane.ownerSession) {
        throw new WorktreeError(WORKTREE_CODES.NOT_LANE_OWNER, `only the owner session may expand lane ${laneId}`, { lane: laneId, next: { waitFor: 'user', hint: 'ask the lane owner to add the missing paths' } })
      }
      if (lane.state === 'working' && lane.boundChild) {
        throw new WorktreeError(WORKTREE_CODES.LANE_BUSY, `lane ${laneId} has a bound worker (${lane.boundChild})`, { lane: laneId, next: nextFor(lane) })
      }
      if (!DISPATCHABLE.includes(lane.state) || lane.boundChild) {
        throw new WorktreeError(WORKTREE_CODES.ILLEGAL_TRANSITION, `lane ${laneId} is ${lane.state}; only an idle dispatchable lane can expand its scope`, { lane: laneId, next: nextFor(lane) })
      }
      const scope = lane.scope ?? []
      if (scope.length === 0) return { result: { lane, added: [] } }
      const existing = new Set(normalizeScope(scope, 'worktree_open'))
      const added = additions.filter((glob) => !existing.has(glob))
      if (!added.length) return { result: { lane, added } }
      assertScopeAvailable(added, ledger.lanes.filter((/** @type {any} */ other) => other.id !== laneId && isActive(other)), 'expanding the scope')
      lane.scope = [...scope, ...added]
      lane.updatedAt = now()
      return { ledger, result: { lane, added } }
    })
    const scope = lane.scope ?? []
    if (added.length) deps.audit('scope', { lane: laneId, added, scope }, repo.mainRoot, session.id)
    const summary = added.length ? `added to the write scope for future bindings: ${added.join(', ')}` : scope.length ? 'scope unchanged: paths already declared' : 'scope unchanged: the lane is already unrestricted'
    return result(lane, summary, { scope, added })
  }

  // ─── binding (reserve a lane for a child; the disputed-binding card) ────

  /**
   * The disputed-binding card (design D4): the reconciliation outcome leads
   * and the only constructive choice is an explicit force-reclaim.
   * @param {any} agent @param {any} lane @param {any} reconciliation @param {any} copy @param {any} repo @param {AbortSignal} [signal]
   * @returns {Promise<boolean>} whether the user confirmed the force-reclaim
   */
  async function askForceReclaim(agent, lane, reconciliation, copy, repo, signal) {
    if (!deps.ask) return false
    /** @type {any} */
    let answer
    try {
      answer = await deps.ask(agent, [{
        id: 'abandon',
        header: copy.abandonHeader,
        question: copy.abandonQuestion(lane.title),
        detail: copy.abandonDisputedDetail(lane, lane.boundChild, reconciliation?.verdict ?? null, repo.mainRoot),
        options: [
          { label: copy.forceReclaim, description: copy.forceReclaimDescription },
          { label: copy.cancel, description: copy.abandonDescriptions.cancel },
        ],
      }], signal)
    } catch {
      return false
    }
    return selected(answer, 'abandon') === copy.forceReclaim
  }

  async function bindingSpec(repo, lane, readOnly) {
    const original = await io('path', lane.path)
    if (!original.directory || original.real !== lane.path || original.link) throw new Error('Unsafe lane root')
    const lanePath = await pathKey(lane.path)
    const scope = lane.scope?.length ? lane.scope : null
    const lifetime = deps.lifetime?.()
    const current = () => !lifetime?.aborted && deps.settings().enabled && core.repoCached({ header: { cwd: repo.cwd } }) === repo
    return {
      laneId: lane.id, lanePath, scope, readOnly, current,
      async prove(agent, path, shell, signal) {
        if (!current() || !agent.id || typeof path !== 'string' || !path || path.length > 4096 || path.split(/[\\/]/).includes('..')) return null
        const cwd = agent.session?.header?.cwd
        if (!cwd || !isAbsolute(cwd)) return null
        const target = resolvePath(cwd, path)
        return operation.run({ current, signal }, async () => {
          const record = await laneOf(repo, lane.id)
          if (record.path !== lane.path || record.branch !== lane.branch || record.createdAt !== lane.createdAt ||
              (!readOnly && (record.state !== 'working' || record.boundChild !== agent.id || record.boundHostPid !== pid ||
                JSON.stringify(record.scope?.length ? record.scope : null) !== JSON.stringify(scope)))) return null
          const root = await io('path', lane.path)
          if (root.identity !== original.identity || root.real !== original.real || root.link) return null
          const verified = await io('path', target)
          if (shell && !verified.directory || verified.link || verified.real !== target) return null
          return { path: await pathKey(target), identity: verified.identity, exists: verified.exists }
        })
      },
    }
  }

  /** Read the current guard spec without refreshing or mutating the lane ledger.
   * @param {any} session @param {string} laneId
   * @param {{ readOnly: boolean, childId: string, cwd?: string }} options
   * @returns {Promise<import('./guard.js').LaneGuardSpec | null>}
   */
  async function guardSpecOf(session, laneId, { readOnly, childId, cwd = cwdOf(session) }) {
    if (!deps.settings().enabled || !isAbsolute(cwd)) return null
    try {
      const repo = await repoFor(cwd)
      const lane = await laneOf(repo, laneId)
      if (!isActive(lane) || !await exists(lane.path)) return null
      if (!readOnly && (!childId || lane.state !== 'working' || lane.boundChild !== childId)) return null
      return { ...await bindingSpec(repo, lane, readOnly), resolve: (path) => resolveArgPath(cwd, path) }
    } catch (error) {
      const code = /** @type {any} */ (error)?.code
      if ([WORKTREE_CODES.UNKNOWN_LANE, WORKTREE_CODES.NOT_A_REPO, WORKTREE_CODES.WORKTREE_DISABLED].includes(code)) return null
      throw error
    }
  }
  /**
   * Reserve a lane for a child before it is spawned. Writers move the lane to
   * `working` under the lock (a second writer is refused LANE_BUSY);
   * read-only investigators leave the lane state alone.
   * @param {any} parentSession @param {string} laneId @param {{ readOnly: boolean }} options
   */
  async function prepareBind(parentSession, laneId, { readOnly }) {
    const repo = await repoFor(cwdOf(parentSession))
    if (readOnly) {
      const lane = await laneOf(repo, laneId)
      if (!isActive(lane) && lane.state !== 'kept') throw new WorktreeError(WORKTREE_CODES.LANE_NOT_DISPATCHABLE, `lane ${laneId} is ${lane.state}`, { lane: laneId })
      return { lane, repo, spec: await bindingSpec(repo, lane, true), contract: renderChildContract(lane, { readOnly: true }), commit: async () => {}, rollback: async () => {} }
    }
    const nonce = `pending:${randomUUID()}`
    /** @type {any} */
    let before
    // Zombie-binding reconciliation (D1): a lane stuck in `working` on a dead
    // binding settles first, so the bind proceeds from the lane's post-settle
    // state; a standing refusal is re-thrown atomically inside apply below.
    let stuck
    try {
      stuck = await laneOf(repo, laneId)
    } catch (error) {
      if (!(error instanceof WorktreeError) || error.code !== 'CONFLICT') throw error
      // The unlocked read may have straddled atomic publication. Diagnose
      // under the writer lock once; never reconcile or reserve on this path.
      const current = await repo.ledger.update(ledger => ({ result: ledger.lanes.find(entry => entry.id === laneId) }))
      if (!current) throw new WorktreeError(WORKTREE_CODES.UNKNOWN_LANE, `no lane "${laneId}" in ${repo.rootPath}`)
      if (!isActive(current)) throw new WorktreeError(WORKTREE_CODES.LANE_NOT_DISPATCHABLE, `lane ${laneId} is ${current.state}`, { lane: laneId, next: nextFor(current) })
      throw error
    }
    if (stuck.state === 'working' && stuck.boundChild) await reconcileBinding(repo, stuck, parentSession)
    let spec
    const lane = await apply(repo, laneId, async current => {
      if (!DISPATCHABLE.includes(current.state)) throw new WorktreeError(WORKTREE_CODES.LANE_NOT_DISPATCHABLE, `lane ${laneId} is ${current.state}`, { lane: laneId, next: nextFor(current) })
      spec = await bindingSpec(repo, current, false)
      return { type: 'bind', patch: { boundChild: nonce }, code: WORKTREE_CODES.LANE_NOT_DISPATCHABLE }
    }, (current) => {
      if (current.state === 'working' && current.boundChild) throw new WorktreeError(WORKTREE_CODES.LANE_BUSY, `lane ${laneId} already has a bound worker (${current.boundChild})`, { lane: laneId, next: nextFor(current) })
      before = current
    })
    return {
      lane,
      repo,
      spec,
      transfer: (/** @type {string} */ fromChildId, /** @type {string} */ toChildId) => transferBinding(repo, laneId, fromChildId, toChildId),
      contract: renderChildContract(lane, { readOnly: false }),
      /**
       * Commit the spawned child's id onto the reservation — authoritative
       * (lane-binding-authoritative-commit): the core's commitBinding CAS
       * checks nonce AND `working` inside the ledger lock, so a reservation
       * reclaimed mid-spawn (force-reclaim / reconcile --rebuild) or a lane
       * reconciled to `abandoned` refuses LANE_RESERVATION_LOST instead of
       * silently authorising the child. Success and refusal are both audited
       * (D4); the refusal's model-facing copy and `next` live here (D2).
       * @param {string} childId
       */
      commit: async (childId) => {
        try {
          const committed = await commitBinding(repo, laneId, nonce, childId)
          deps.audit('bind', { lane: laneId, nonce, child: childId, outcome: 'committed' }, repo.mainRoot, parentSession?.id ?? null)
          return committed
        } catch (error) {
          if (/** @type {any} */ (error)?.code !== WORKTREE_CODES.LANE_RESERVATION_LOST) throw error
          const facts = /** @type {any} */ (error).data ?? {}
          deps.audit('bind', { lane: laneId, nonce, child: null, outcome: 'refused', state: facts.state ?? null, reservationHeld: facts.reservationHeld ?? false }, repo.mainRoot, parentSession?.id ?? null)
          /** @type {any} */
          let current = null
          try {
            current = await laneOf(repo, laneId)
          } catch {
            // the lane record is gone (a rebuild dropped it): no nextFor
          }
          const state = facts.state ?? current?.state ?? 'gone'
          const detail = facts.reservationHeld
            ? `the lane left the working state (now ${state})`
            : `the reservation was reclaimed while the worker spawned (the lane is now ${state})`
          throw new WorktreeError(WORKTREE_CODES.LANE_RESERVATION_LOST, `lane ${laneId} refused the binding commit: ${detail}; the spawned child was never authorised and is torn down`, {
            lane: laneId,
            next: (current ? nextFor(current) : null) ?? { waitFor: 'user', hint: 'the lane is gone or abandoned; open a fresh lane with worktree_open and re-delegate' },
          })
        }
      },
      rollback: async () => {
        await repo.ledger.update((/** @type {any} */ ledger) => {
          const index = ledger.lanes.findIndex((/** @type {any} */ entry) => entry.id === laneId)
          if (index === -1 || ledger.lanes[index].state !== 'working' || ledger.lanes[index].boundChild !== nonce) return {}
          ledger.lanes[index] = before
          return { ledger }
        })
      },
    }
  }

  // ─── landing ──────────────────────────────────────────────────────────

  /**
   * worktree_land (agent asks the user) or /worktree land (the user's
   * command is the approval).
   * @param {any} agent - the calling main agent
   * @param {string} laneId
   * @param {{ userApproved?: boolean, signal?: AbortSignal }} [options]
   */
  async function land(agent, laneId, options = {}) {
    const session = agent?.session
    const repo = await repoFor(cwdOf(session))
    const { mainBranch } = await refresh(repo)
    const lane = await laneOf(repo, laneId)
    if (!LANDABLE_FROM.includes(lane.state) || !lane.landableTree) {
      throw new WorktreeError(WORKTREE_CODES.NOT_LANDABLE, `lane ${laneId} is ${lane.state}${lane.reason ? ` (${lane.reason})` : ''}; only a checked, landable lane can be merged`, { lane: laneId, next: nextFor(lane) })
    }
    const stale = (/** @type {string} */ message, /** @type {any} */ current = lane) => new WorktreeError(WORKTREE_CODES.STALE_LANDABLE, message, {
      lane: laneId, next: current === lane ? { tool: 'worktree_check', args: { lane: laneId } } : current.boundChild || !LANDABLE_FROM.includes(current.state) ? nextFor(current) : { tool: 'worktree_check', args: { lane: laneId } },
    })
    const changedDuringLand = (/** @type {any} */ current) => stale(`lane ${laneId} changed during landing; nothing was merged`, current)
    const requireUnbound = (/** @type {any} */ current) => {
      if (current.boundChild) throw changedDuringLand(current)
    }
    const observedLand = (/** @type {any} */ expected) => ({
      lane: expected,
      stale: changedDuringLand,
    })
    const heads = { main: await git.revParse(repo.mainRoot, 'HEAD'), lane: await git.revParse(lane.path, 'HEAD') }
    if (await git.tree(lane.path) !== lane.landableTree) throw stale(`lane ${laneId} changed after it was checked`)
    if (mainBranch !== lane.base.branch) {
      throw new WorktreeError(WORKTREE_CODES.BASE_MOVED, `the main worktree is on ${mainBranch ?? 'a detached HEAD'}, not ${lane.base.branch}`, { lane: laneId, next: { waitFor: 'user', hint: `the user checks out ${lane.base.branch} in the main worktree` } })
    }
    const precheck = await git.mergeTreeCheck(repo.mainRoot, heads.main, heads.lane)
    if (!precheck.clean) {
      const conflicted = await apply(repo, laneId, { type: 'conflict', reason: `conflicts with ${lane.base.branch}: ${precheck.conflicts.join(', ')}`, patch: { conflicts: precheck.conflicts } }, requireUnbound, observedLand(lane))
      return result(conflicted, `not merged: ${precheck.conflicts.length} conflicting path(s)`, { conflicts: precheck.conflicts })
    }
    const changed = await git.changedFiles(repo.mainRoot, heads.main, heads.lane)
    const checkMainEdits = async () => {
      if (!(await git.indexEmpty(repo.mainRoot))) {
        throw new WorktreeError(WORKTREE_CODES.MAIN_STAGED, 'the main worktree has staged changes; commit or unstage them before merging', { lane: laneId, next: { waitFor: 'user', hint: 'the user commits or unstages the staged changes' } })
      }
      const overlap = (await git.status(repo.mainRoot)).map((entry) => entry.path).filter((path) => changed.includes(path))
      if (overlap.length > 0) {
        throw new WorktreeError(WORKTREE_CODES.MAIN_DIRTY_OVERLAP, `uncommitted changes in the main worktree touch lane files: ${overlap.join(', ')}`, { lane: laneId, data: { paths: overlap }, next: { waitFor: 'user', hint: 'the user commits or stashes those files' } })
      }
    }
    await checkMainEdits()
    const stat = await git.diffStat(repo.mainRoot, heads.main, heads.lane)
    const by = options.userApproved ? 'user' : 'host'
    const approveMode = approveModeSafe(session)
    const auto = approveMode !== 'manual'
    // One publication path for direct, automatic and answered-card merges.
    // Check the exact conclusion and publish under the same cross-process lock
    // as bind; the check alone cannot authorize a later git side effect.
    const publish = (/** @type {any} */ expected) => apply(repo, laneId, async () => {
      const context = operation.getStore()
      const verify = until => operation.run({ ...context, until }, async () => {
        const sameMain = (await git.revParse(repo.mainRoot, 'HEAD')) === heads.main && (await git.currentBranch(repo.mainRoot)) === lane.base.branch
        const sameLane = await git.currentBranch(lane.path) === lane.branch && (await git.revParse(repo.mainRoot, `refs/heads/${lane.branch}`)) === heads.lane && (await git.revParse(lane.path, 'HEAD')) === heads.lane && (await git.tree(lane.path)) === lane.landableTree
        if (!sameMain || !sameLane) throw stale(expected.state === 'awaiting-approval'
          ? 'the main worktree or the lane changed while the approval card was open; nothing was merged'
          : 'the main worktree or the lane changed before the merge; nothing was merged')
        await checkMainEdits()
        checkCurrent()
      })
      await verify(undefined)
      checkCurrent()
      const merged = await operation.run({ ...context, beforeSpawn: verify }, () =>
        git.mergeNoFf(repo.mainRoot, heads.lane, `merge(lane): ${lane.title} (${lane.id})`))
      if (!merged.ok) return { type: 'conflict', reason: `merge failed and was aborted: ${merged.detail}` }
      return { type: 'land', receipt: true, by, audit: auto ? { auto: true, approveMode } : undefined, patch: { land: { commit: merged.commit, head: heads.lane, at: now(), by, stat } } }
    }, requireUnbound, observedLand(expected))
    let landed
    if (!options.userApproved && !auto) {
      const key = approvalKey(repo, laneId)
      let ownsAsk = false
      try {
        const waiting = await apply(repo, laneId, () => {
          asking.add(key)
          ownsAsk = true
          return { type: 'ask', patch: { asking: { pid, at: now() } } }
        }, (current) => {
          options.signal?.throwIfAborted()
          requireUnbound(current)
        }, observedLand(lane))
        const declined = (/** @type {string} */ reason, /** @type {string} */ feedback = '') => apply(repo, laneId, { type: 'decline', reason, patch: { decline: { reason, feedback: feedback || null, at: now() } } }, requireUnbound, observedLand(waiting))
        if (!deps.ask) return result(await declined('no user-question answerer is available'), 'not merged: nobody could be asked for approval')
        const copy = cardCopy(cardLocale(deps.localeOf?.(session?.id)))
        const mergeLabel = copy.mergeOption(lane.base.branch)
        let answer
        try {
          const commits = await git.commits(repo.mainRoot, heads.main, heads.lane)
          answer = await deps.ask(agent, [{
            id: 'merge',
            header: copy.mergeHeader,
            question: copy.mergeQuestion(lane.title, lane.base.branch),
            detail: copy.mergeDetail({ lane, commits, stat, verification: lane.check }),
            options: [{ label: mergeLabel, description: copy.mergeOptionDescription(lane.branch) }, { label: copy.notNow, description: copy.notNowDescription }],
          }], options.signal)
        } catch (error) {
          const lane2 = await declined(`approval not given (${/** @type {any} */ (error)?.code ?? /** @type {any} */ (error)?.message ?? 'cancelled'})`)
          return result(lane2, 'not merged: the approval card was dismissed or unavailable')
        }
        const reply = answer?.answers?.find((entry) => entry.id === 'merge')
        const approved = selected(answer, 'merge') === mergeLabel
        if (!approved) {
          const lane2 = await declined(reply?.custom ? 'the user replied instead of approving' : 'the user chose not to merge now', reply?.custom)
          return result(lane2, 'not merged: the user did not approve', reply?.custom ? { feedback: reply.custom } : {})
        }
        try {
          landed = await publish(waiting)
        } catch (error) {
          if (error.data?.unknown || error.code === 'PUBLICATION_UNKNOWN') throw error
          await declined(/** @type {Error} */ (error).message).catch(() => {})
          throw error
        }
      } finally {
        if (ownsAsk) asking.delete(key)
      }
    } else {
      landed = await publish(lane)
    }
    if (landed.state === 'conflicted') return result(landed, 'not merged: git refused the merge (aborted, main worktree unchanged)')
    const merged = landed.land
    const diff = await git.diff(repo.mainRoot, `${merged.commit}^1`, merged.commit, 60_000).catch(() => '')
    if (!isCurrent()) return result(landed, `merged ${lane.branch}; cleanup authorization expired`, { merge: { commit: merged.commit, stat }, diff, cleanup: { error: 'Cleanup authorization expired' } })
    if (!auto) {
      return result(landed, `merged ${lane.branch} into ${lane.base.branch} as ${merged.commit?.slice(0, 7)}`, { merge: { commit: merged.commit, stat }, diff })
    }
    // Auto cleanup after the merge (design D3): auto-keep → mode worktree,
    // auto-clean → mode all. The existing cleanup() body runs unchanged —
    // scratch sync first, never --force on an auto path. A blocked removal
    // stays `landed` and is reported concisely with the typed --force retry
    // instead of a false success (the user can clean up later).
    const cleanupMode = approveMode === 'auto-keep' ? 'worktree' : 'all'
    try {
      const cleaned = await cleanup(session, laneId, cleanupMode, { by: 'host', auto: true, approveMode, expected: landed })
      return result(landed, `merged ${lane.branch} into ${lane.base.branch} as ${merged.commit?.slice(0, 7)}; auto cleanup (mode ${cleanupMode}): ${cleaned.summary}`, { merge: { commit: merged.commit, stat }, diff, cleanup: { state: cleaned.state, summary: cleaned.summary }, next: cleaned.next })
    } catch (error) {
      const message = String(/** @type {any} */ (error)?.message ?? error)
      const next = /** @type {any} */ (error)?.next ?? null
      return result(landed, `merged ${lane.branch} into ${lane.base.branch} as ${merged.commit?.slice(0, 7)}; auto cleanup blocked: ${message}`, { merge: { commit: merged.commit, stat }, diff, cleanup: { error: message, ...(next ? { next } : {}) } })
    }
  }

  /**
   * The post-merge cleanup card (user chooses keep / worktree / all).
   * @param {any} agent @param {string} laneId @param {AbortSignal} [signal]
   */
  async function askCleanup(agent, laneId, signal) {
    if (!deps.ask) return null
    const repo = await repoFor(cwdOf(agent.session))
    const lane = await laneOf(repo, laneId)
    if (lane.state !== 'landed') return null
    const copy = cardCopy(cardLocale(deps.localeOf?.(agent.session?.id)))
    // Read-only dirty probe BEFORE the card: the card discloses the counts and
    // a destructive choice is then the user's informed explicit force removal.
    const dirty = await exists(lane.path) ? await git.dirtyCounts(lane.path) : null
    const dirtyCard = hasDirtyContent(dirty)
    /** @type {any} */
    let answer
    try {
      answer = await deps.ask(agent, [{
        id: 'cleanup',
        header: copy.cleanupHeader,
        question: copy.cleanupQuestion(lane.title),
        detail: copy.cleanupDetail(lane, lane.land?.stat ?? { files: 0, added: 0, removed: 0 }, repo.mainRoot, dirtyCard ? dirty : null),
        options: [
          { label: copy.choices.keep, description: copy.cleanupDescriptions.keep },
          { label: copy.choices.worktree, description: dirtyCard ? copy.cleanupDescriptionsDirty.worktree : copy.cleanupDescriptions.worktree },
          { label: copy.choices.all, description: dirtyCard ? copy.cleanupDescriptionsDirty.all : copy.cleanupDescriptions.all },
        ],
      }], signal)
    } catch {
      return null
    }
    const choice = selected(answer, 'cleanup')
    const mode = Object.entries(copy.choices).find(([, label]) => label === choice)?.[0]
    if (!mode) return null
    checkCurrent()
    return cleanup(agent.session, laneId, /** @type {'keep' | 'worktree' | 'all'} */ (mode), { by: 'user', expected: lane, dirty, ...(mode !== 'keep' && dirtyCard ? { force: true } : {}) })
  }

  // ─── cleanup / abandon ────────────────────────────────────────────────

  const changed = () => new WorktreeError('CONFLICT', 'Lane branch or disclosed changes no longer match; inspect before cleanup')
  async function verifyRemoval(repo, lane, head, disclosed) {
    checkCurrent()
    if (lane.branch !== branchFor(lane.id) || lane.path !== join(repo.rootPath, lane.id) ||
        await git.currentBranch(lane.path) !== lane.branch || await git.revParse(lane.path, 'HEAD') !== head) throw changed()
    const dirty = await git.dirtyCounts(lane.path)
    if (!dirty || (disclosed !== undefined && (disclosed?.modified !== dirty.modified || disclosed?.untracked !== dirty.untracked))) throw changed()
    checkCurrent()
  }

  function remove(repo, lane, head, dirty, archive, force) {
    const context = operation.getStore()
    const beforeSpawn = until => operation.run({ ...context, until }, async () => {
      await verifyRemoval(repo, lane, head, dirty)
      await archive.beforeSpawn(until)
    })
    checkCurrent()
    return operation.run({ ...context, beforeSpawn }, () => git.worktreeRemove(repo.mainRoot, lane.path, { force }))
  }

  async function deleteBranch(repo, lane, head, force) {
    const context = operation.getStore()
    const verify = until => operation.run({ ...context, until }, async () => {
      if (await git.revParse(repo.mainRoot, `refs/heads/${lane.branch}`) !== head) throw changed()
      checkCurrent()
    })
    await verify(undefined)
    checkCurrent()
    return operation.run({ ...context, beforeSpawn: verify }, () => git.branchDelete(repo.mainRoot, lane.branch, { force }))
  }
  /** Copy the lane's .weir scratch into the main repository. @param {any} repo @param {any} lane */
  async function syncScratch(repo, lane) {
    try {
      const info = await io('path', lane.path)
      if (!info.directory || info.real !== join(repo.rootPath, lane.id) || info.real !== lane.path || info.link) throw new Error()
      const input = { root: repo.root, id: lane.id, identity: info.identity, fence: operation.getStore()?.fence }
      const { copied, proof } = await io('scratch', repo.mainRoot, input)
      const beforeSpawn = async until => {
        try { await io('verifyScratch', repo.mainRoot, { ...input, proof }, { until }) }
        catch { throw new WorktreeError('CONFLICT', 'Scratch changed before removal; inspect both directories') }
        checkCurrent()
      }
      return { path: copied ? join(repo.mainRoot, '.weir', 'lanes', lane.id) : null, beforeSpawn }
    } catch (error) {
      throw new WorktreeError(error.code ?? 'IO_FAILED', 'Scratch archive unconfirmed; inspect both directories before retrying', { lane: lane.id })
    }
  }

  /**
   * Concise blocked-removal error: the reason names the dirty counts when the
   * probe sees them (never the raw git `fatal:` output), and `next` names the
   * exact typed `--force` retry — the in-product escape for a lane that cannot
   * be removed. Force stays the USER's privilege, so the hint directs whoever
   * reads it (the model included) to the user's typed command.
   * @param {any} lane @param {string} mode
   */
  async function blockedRemovalError(lane, mode) {
    const dirty = await exists(lane.path) ? await git.dirtyCounts(lane.path) : { modified: 0, untracked: 0 }
    const reason = dirty.modified + dirty.untracked > 0
      ? `removal blocked: the worktree contains modified or untracked files (${dirty.modified} modified, ${dirty.untracked} untracked)`
      : 'removal blocked: git refused to remove the worktree (it may be locked)'
    return new WorktreeError(WORKTREE_CODES.REMOVE_BLOCKED, reason, {
      lane: lane.id,
      next: { waitFor: 'user', hint: `the user retries with the explicit force override: /worktree clean ${lane.id} ${mode} --force` },
    })
  }

  /**
   * Auto paths (design D3) reuse this exact body with `{ by: 'host', auto: true,
   * approveMode }`: the scratch sync, the removal (forced ONLY behind the
   * user's informed explicit choice — a disclosed card choice or a typed
   * `--force`, never an auto/model path) and the blocked-removal semantics are
   * identical; only the audit payload gains the auto marker.
   * @param {any} session @param {string} laneId @param {'keep' | 'worktree' | 'all'} mode @param {{ by?: string, auto?: boolean, approveMode?: string, force?: boolean, expected?: any, dirty?: any, signal?: AbortSignal }} [options]
   */
  async function cleanup(session, laneId, mode, options = {}) {
    if (options.auto && (approveModeSafe(session) !== options.approveMode ||
        !['auto-keep', 'auto-clean'].includes(options.approveMode) || mode === 'all' && options.approveMode !== 'auto-clean')) {
      throw new WorktreeError('ILLEGAL_TRANSITION', 'Automatic cleanup is not authorized in this approval mode', { lane: laneId })
    }
    if (!['keep', 'worktree', 'all'].includes(mode)) throw new Error('cleanup mode must be keep, worktree, or all')
    const repo = await repoFor(cwdOf(session))
    const lane = options.expected ?? await laneOf(repo, laneId)
    const observed = { lane, stale: () => new WorktreeError('ILLEGAL_TRANSITION', 'Lane changed during cleanup', { lane: laneId }) }
    const by = options.by ?? 'user'
    if (!['landed', 'kept', 'abandoned'].includes(lane.state)) {
      throw new WorktreeError(WORKTREE_CODES.ILLEGAL_TRANSITION, `lane ${laneId} is ${lane.state}; cleanup applies to merged (or abandoned) lanes`, { lane: laneId, next: nextFor(lane) })
    }
    if (mode === 'keep') {
      if (lane.state !== 'landed') return result(lane, 'nothing to do: the worktree is already kept')
      const kept = await apply(repo, laneId, { type: 'keep', by, patch: { cleanup: { mode: 'keep', at: now(), by } } }, undefined, observed)
      return result(kept, `kept ${kept.path}`)
    }
    const force = options.force === true && options.auto !== true && by !== 'agent'
    const record = { mode: 'keep', at: now(), by, scratch: null, blocked: undefined }
    let failure, branchNote = ''
    const head = lane.land?.head ?? await git.revParse(repo.mainRoot, `refs/heads/${lane.branch}`)
    const next = await apply(repo, laneId, async current => {
      if (current.boundChild) throw new WorktreeError('LANE_BUSY', 'Cannot clean a bound lane')
      checkCurrent()
      await verifyRemoval(repo, current, head, options.dirty)
      const archive = await syncScratch(repo, current)
      record.scratch = archive.path
      checkCurrent()
      try {
        await remove(repo, current, head, options.dirty, archive, force)
      } catch (error) {
        if (error.code !== WORKTREE_CODES.REMOVE_BLOCKED) throw error
        failure = await blockedRemovalError(current, mode)
        record.blocked = failure.reason
        return { patchOnly: true, patch: { cleanup: record } }
      }
      record.mode = 'worktree'
      try {
        checkCurrent()
        if (mode === 'all' && await git.branchExists(repo.mainRoot, current.branch)) {
          checkCurrent()
          try {
            await deleteBranch(repo, current, head, false)
            branchNote = `; deleted ${current.branch}`
          } catch (error) {
            if (!(error instanceof WorktreeError) || error.data?.exitCode !== 1 || !await git.branchExists(repo.mainRoot, current.branch)) throw error
            branchNote = `; kept ${current.branch} (${error.message})`
          }
        }
        record.mode = mode
      } catch (error) { failure = error }
      return { type: 'clean', patchOnly: current.state === 'abandoned', by, receipt: true, uncertain: failure?.data?.unknown, patch: { cleanup: record } }
    }, undefined, observed)
    if (failure) throw failure
    const { scratch } = record
    deps.audit('cleanup', { lane: laneId, mode, by, scratch, ...(force ? { forced: true } : {}), ...(options.auto === true ? { auto: true, approveMode: options.approveMode ?? null } : {}) }, repo.mainRoot, lane.ownerSession)
    return result(next, `removed ${lane.path}${branchNote}${scratch ? `; scratch copied to ${scratch}` : ''}`)
  }

  /** @param {any} lane */
  function assertNoApproval(lane) {
    if (lane.state === 'awaiting-approval') throw new WorktreeError(WORKTREE_CODES.ILLEGAL_TRANSITION, `lane ${lane.id} has an open merge approval`, { lane: lane.id, next: nextFor(lane) })
  }

  /**
   * @param {any} agent @param {string} laneId
   * @param {{ mode?: 'keep' | 'worktree' | 'all', force?: boolean, signal?: AbortSignal }} [options] - a mode is the user's typed choice (command path); `force` is the typed `--force` override
   */
  async function abandon(agent, laneId, options = {}) {
    const repo = await repoFor(cwdOf(agent?.session))
    let lane = await laneOf(repo, laneId)
    if (!isActive(lane)) throw new WorktreeError(WORKTREE_CODES.ILLEGAL_TRANSITION, `lane ${laneId} is already ${lane.state}`, { lane: laneId })
    assertNoApproval(lane)
    // Zombie-binding reconciliation BEFORE the confirmation card (design
    // D1/D4): a binding with terminal evidence and no live side settles here
    // through the childSettled path; a standing one is disclosed on the card
    // with an explicit force-reclaim choice.
    /** @type {any} */
    let reconciliation = null
    if (lane.boundChild) {
      reconciliation = await reconcileBinding(repo, lane, agent?.session)
      if (reconciliation?.settled) lane = reconciliation.lane
      if (!isActive(lane)) throw new WorktreeError(WORKTREE_CODES.ILLEGAL_TRANSITION, `lane ${laneId} is already ${lane.state}`, { lane: laneId })
    }
    const head = await git.revParse(repo.mainRoot, `refs/heads/${lane.branch}`)
    const unmerged = await git.unmergedCount(repo.mainRoot, lane.base.branch, head)
    let mode = options.mode
    // Auto-approve path (design D3): no card, the mapped mode decides —
    // auto-keep removes the worktree and keeps the branch, auto-clean also
    // deletes it. Force-reclaim is NEVER auto: a binding the reconciliation
    // would not clear skips this branch entirely and falls back to the manual
    // card below (reconciliation outcome + force-reclaim choice) in EVERY mode.
    const approveMode = approveModeSafe(agent?.session)
    const auto = !mode && approveMode !== 'manual' && !lane.boundChild
    if (auto) mode = approveMode === 'auto-keep' ? 'worktree' : 'all'
    const copy = cardCopy(cardLocale(deps.localeOf?.(agent?.session?.id)))
    // Card-path facts: whether a destructive card choice is the user's informed
    // explicit force removal (the card disclosed the dirty counts).
    let cardChoice = false
    let dirtyCard = false
    let dirty
    if (!mode) {
      if (!deps.ask) throw new WorktreeError(WORKTREE_CODES.MAIN_AGENT_ONLY, 'abandoning needs the user\'s confirmation and no answerer is available')
      // A binding the reconciliation would not clear is the user's call
      // (design D4): the disputed card states the outcome, and the explicit
      // force-reclaim settles through the same path, audited as forced.
      if (lane.boundChild) {
        const reclaim = await askForceReclaim(agent, lane, reconciliation, copy, repo, options.signal)
        if (!reclaim) return result(lane, 'not abandoned: the user cancelled')
        checkCurrent()
        reconciliation = await reconcileBinding(repo, lane, agent?.session, { forced: true })
        lane = await laneOf(repo, laneId)
        if (lane.boundChild) throw new WorktreeError(WORKTREE_CODES.LANE_BUSY, `lane ${laneId} is still bound to ${lane.boundChild}; the force-reclaim could not settle it`, { lane: laneId })
      }
      // Read-only dirty probe BEFORE the card: the card discloses the counts
      // and the destructive options name the permanent destruction.
      dirty = await exists(lane.path) ? await git.dirtyCounts(lane.path) : null
      dirtyCard = hasDirtyContent(dirty)
      /** @type {any} */
      let answer
      try {
        answer = await deps.ask(agent, [{
          id: 'abandon',
          header: copy.abandonHeader,
          question: copy.abandonQuestion(lane.title),
          detail: copy.abandonDetail(lane, unmerged, repo.mainRoot, reconciliation?.settled ? { child: reconciliation.childId, forced: reconciliation.forced } : null, dirtyCard ? dirty : null),
          options: [
            { label: copy.choices.keep, description: copy.abandonDescriptions.keep },
            { label: copy.choices.worktree, description: dirtyCard ? copy.abandonDescriptionsDirty.worktree : copy.abandonDescriptions.worktree },
            { label: copy.choices.all, description: (dirtyCard ? copy.abandonDescriptionsDirty.all : copy.abandonDescriptions.all)(unmerged) },
            { label: copy.cancel, description: copy.abandonDescriptions.cancel },
          ],
        }], options.signal)
      } catch {
        return result(lane, 'not abandoned: the confirmation card was dismissed')
      }
      const choice = selected(answer, 'abandon')
      mode = /** @type {any} */ (Object.entries(copy.choices).find(([, label]) => label === choice)?.[0])
      if (!mode) return result(lane, 'not abandoned: the user cancelled')
      cardChoice = true
    }
    if (lane.boundChild) {
      const detail = reconciliation?.verdict ? ` (binding reconciliation: ${reconcileNote(reconciliation.verdict)}; call worktree_abandon without a mode and use the card's force-reclaim)` : ''
      throw new WorktreeError(WORKTREE_CODES.LANE_BUSY, `lane ${laneId} has a running worker; stop it first${detail}`, { lane: laneId })
    }
    // Force reaches Git only on an informed destructive card choice or a
    // typed override. Auto paths never force worktree removal.
    if (!['keep', 'worktree', 'all'].includes(mode)) throw new WorktreeError('ILLEGAL_TRANSITION', 'Invalid abandonment mode')
    const force = (options.force === true && !auto) || (cardChoice && dirtyCard)
    const by = auto ? 'host' : 'user'
    const reason = auto ? `abandoned automatically (${approveMode} mode)` : 'abandoned by the user'
    const audit = { ...(auto ? { auto: true, approveMode } : {}), ...(force ? { forced: true } : {}) }
    let branchNote = ''
    /** @type {{ error: unknown } | undefined} */
    let failure
    checkCurrent()
    const abandoned = await apply(repo, laneId, async (current) => {
      // The observation and binding checks have passed inside the ledger lock.
      // Keep it through Git effects AND bookkeeping: a rebuild must not
      // discover this worktree and admit a writer partway through deletion.
      /** @type {{ mode: 'keep' | 'worktree' | 'all', at: number, by: string, scratch?: string | null, blocked?: string }} */
      const cleanup = { mode: 'keep', at: now(), by }
      if (mode !== 'keep') {
        try {
          await verifyRemoval(repo, current, head, dirty)
          if (await git.unmergedCount(repo.mainRoot, current.base.branch, head) !== unmerged) throw changed()
          const archive = await syncScratch(repo, current)
          cleanup.scratch = archive.path
          checkCurrent()
          await remove(repo, current, head, dirty, archive, force)
          cleanup.mode = 'worktree'
          checkCurrent()
          if (mode === 'all' && (await git.branchExists(repo.mainRoot, current.branch))) {
            checkCurrent()
            await deleteBranch(repo, current, head, unmerged > 0)
            branchNote = `; deleted ${current.branch}${unmerged > 0 ? ` (${unmerged} unmerged commit(s) discarded)` : ''}`
          }
          cleanup.mode = mode
        } catch (error) {
          // Preserve the original refusal and only record the effects that
          // completed. A blocked worktree is kept; a failed branch delete
          // after successful removal is not a blocked worktree.
          if (cleanup.mode === 'keep' && error instanceof WorktreeError && error.code === WORKTREE_CODES.REMOVE_BLOCKED) {
            const blocked = await blockedRemovalError(current, mode)
            cleanup.blocked = blocked.reason
            failure = { error: blocked }
          } else if (cleanup.mode === 'keep') throw error
          else failure = { error }
        }
      }
      return { type: 'abandon', by, reason, audit, patch: { cleanup }, receipt: cleanup.mode !== 'keep', uncertain: failure?.error?.data?.unknown }
    }, (current) => {
      checkCurrent()
      assertNoApproval(current)
      if (current.boundChild) throw new WorktreeError(WORKTREE_CODES.LANE_BUSY, `lane ${laneId} now has a bound worker (${current.boundChild})`, { lane: laneId, next: nextFor(current) })
    }, { lane, stale: (current) => new WorktreeError(WORKTREE_CODES.ILLEGAL_TRANSITION,
      `lane ${laneId} changed while deciding to abandon it; nothing was removed`, { lane: laneId, next: nextFor(current) }) })
    if (failure) throw failure.error
    if (mode === 'keep') return result(abandoned, `abandoned; ${abandoned.path} and ${abandoned.branch} are kept`)
    return result(abandoned, `abandoned; removed ${abandoned.path}${branchNote}`)
  }

  // ─── watches (lane state subscriptions) ────────────────────────────────

  /**
   * worktree_watch: subscribe the calling session to conclusion states of one
   * lane in this repository (including lanes another session opened). One-shot:
   * the first target state hit — or the expiry — delivers exactly one notice
   * to the SUBSCRIBER and removes the watch. Re-subscribing the same lane
   * replaces the old watch. A lane already in a target state hits immediately
   * (delivered once, never stored). The lifetime comes from the
   * worktreeWatchTimeoutMinutes setting, frozen into `expiresAt` at subscribe
   * time; the model cannot override it (no timeout parameter).
   * @param {any} session - the subscribing (main) session
   * @param {{ lane: string, states: string[] }} args
   */
  async function watch(session, args) {
    const states = normalizeWatchStates(args?.states)
    const laneId = typeof args?.lane === 'string' ? args.lane : ''
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('worktree_watch: the subscribing session has no id')
    const repo = await repoFor(cwdOf(session))
    // Reconcile first so the immediate-hit test below reads the lane's true
    // state (and so expired watches are pruned before this one is stored).
    await refresh(repo)
    const timeoutMinutes = watchTimeoutMinutesOf(config())
    const entry = createWatch({ id: randomUUID(), laneId, sessionId, states, now: now(), timeoutMinutes })
    // Check-vs-insert is atomic inside the ledger lock: a lane that reaches a
    // target state concurrently either hits BEFORE (immediate path) or AFTER
    // (the transition's own hit scan) this subscribe — never both, never none.
    const outcome = await repo.ledger.update((/** @type {any} */ ledger) => {
      const current = ledger.lanes.find((/** @type {any} */ record) => record.id === laneId)
      if (!current) throw new WorktreeError(WORKTREE_CODES.UNKNOWN_LANE, `no lane "${laneId}" in ${repo.rootPath}`)
      if (states.includes(current.state)) return { result: { lane: current, immediate: true, replaced: null } }
      const replaced = upsertWatch(ledger, entry)
      return { ledger, result: { lane: current, immediate: false, replaced } }
    })
    const { lane, immediate, replaced } = /** @type {any} */ (outcome)
    if (replaced) disarmWatch(replaced.id)
    if (immediate) {
      deps.audit('watch', { lane: lane.id, sessionId, states, outcome: 'hit-immediate' }, repo.mainRoot, sessionId)
      try {
        deps.notify(sessionId, renderWatchHit(lane))
      } catch (error) {
        deps.logger?.warn?.(`worktree: watch-hit notification failed: ${/** @type {any} */ (error)?.message ?? error}`)
      }
      return result(lane, `already ${lane.state}; the watch fired immediately and was not stored`, { hit: lane.state })
    }
    armWatch(repo, entry)
    deps.audit('watch', { lane: lane.id, sessionId, states, expiresAt: entry.expiresAt, replaced: replaced?.id ?? null, outcome: 'subscribed' }, repo.mainRoot, sessionId)
    return result(lane, `watching for ${states.join(', ')} until ${new Date(entry.expiresAt).toISOString()}`, { watch: { lane: lane.id, states: entry.states, expiresAt: entry.expiresAt } })
  }

  // ─── repository config ────────────────────────────────────────────────

  /** /worktree init: current config + detected suggestions (never written here). @param {any} session */
  async function initSuggestions(session) {
    const repo = await repoFor(cwdOf(session))
    let current = null
    let error = null
    try {
      current = await readConfig(repo)
    } catch (caught) {
      error = String(/** @type {any} */ (caught)?.message ?? caught)
    }
    const files = await io('files', repo.mainRoot)
    let packageJson
    try {
      packageJson = await io('package', repo.mainRoot)
    } catch {
      packageJson = undefined
    }
    // The setup suggestion must be an invocation that works on THIS host
    // (bundled-runtime resolution), not a bare manager name — the user may
    // accept it verbatim into the config.
    let setup = null
    let setupWarning = null
    const manager = setupManagerFor(files)
    if (manager) {
      const derived = await deriveSetup(manager)
      if ('error' in derived) {
        setup = bareSetupCommand(manager)
        setupWarning = setupMissingReason(manager).replace('setup needs', 'suggestion note:')
      } else {
        setup = derived.command
      }
    }
    return { file: join(repo.rootPath, CONFIG_FILE), current, error, suggested: { setup, setupWarning, check: suggestChecks({ packageJson, fileNames: files }) } }
  }

  /** Write the repository config after the user confirmed it. @param {any} session @param {any} value */
  async function writeConfig(session, value) {
    const repo = await repoFor(cwdOf(session))
    const parsed = parseRepoConfig(value)
    await ensureExclude(repo.commonDir, repo.root)
    const file = join(repo.rootPath, CONFIG_FILE)
    await io('config', repo.rootPath, { value })
    return { file, config: parsed }
  }

  /** /worktree reconcile [--rebuild] @param {any} session @param {{ rebuild?: boolean }} [options] */
  async function reconcileCommand(session, options = {}) {
    const repo = await repoFor(cwdOf(session))
    if (options.rebuild) {
      const { lanes } = await repo.ledger.replace(async () => {
        // Capture topology after acquiring the lock, not while waiting for a
        // publisher that may still be adding or removing these worktrees.
        const worktrees = await git.worktreeList(repo.mainRoot)
        const mainBranch = await git.currentBranch(repo.mainRoot)
        const prefix = `${await pathKey(repo.rootPath)}/`
        const at = now()
        const eligible = []
        for (const entry of worktrees) {
          if (entry.branch?.startsWith('weir/') && (await pathKey(entry.path)).startsWith(prefix)) eligible.push(entry)
        }
        const lanes = eligible
          .map((entry) => {
            const id = /** @type {string} */ (entry.branch).slice('weir/'.length)
            return {
              id, title: id, path: entry.path, branch: /** @type {string} */ (entry.branch), base: { branch: mainBranch ?? 'main', commit: null }, scope: [], state: 'working',
              ownerSession: session?.id ?? null, boundChild: null, baseMoved: false, landableTree: null, setup: { status: 'unknown' }, check: null, land: null,
              cleanup: null, reason: 'rebuilt from git; base assumed from the main worktree branch', createdAt: at, updatedAt: at, history: [],
            }
          })
        const seq = lanes.reduce((max, lane) => Math.max(max, Number(/-(\d+)$/.exec(lane.id)?.[1] ?? 0)), 0)
        return { schemaVersion: 1, seq, lanes }
      })
      const rebuilt = lanes.map((/** @type {{ id: string }} */ lane) => lane.id)
      deps.audit('reconcile', { rebuilt }, repo.mainRoot, session?.id ?? null)
      return { rebuilt, unmanaged: [] }
    }
    const outcome = await refresh(repo)
    return { rebuilt: null, unmanaged: outcome.unmanaged }
  }

  /** Normalized absolute path of a tool argument relative to a session cwd. @param {string} cwd @param {string} path */
  function resolveArgPath(cwd, path) {
    return pathKey(isAbsolute(path) ? path : resolvePath(cwd, path))
  }

  /** The resolved global auto-approve default (command echo; never a raw invalid value). */
  const approveGlobalSafe = () => {
    try {
      return deps.approveGlobal?.() ?? 'auto-clean'
    } catch {
      return 'auto-clean'
    }
  }

  return {
    open, expandScope, setup, prepareBind, guardSpecOf, watch,
    land: (agent, id, options = {}) => decide(agent?.session, agent, options.signal, () => land(agent, id, options)),
    cleanup: (session, id, mode, options = {}) => decide(session, null, options.signal, () => cleanup(session, id, mode, options)),
    askCleanup: (agent, id, signal) => decide(agent?.session, agent, signal, () => askCleanup(agent, id, signal)),
    abandon: (agent, id, options = {}) => decide(agent?.session, agent, options.signal, () => abandon(agent, id, options)),
    initSuggestions, writeConfig, reconcile: reconcileCommand, resolveArgPath,
    approveGlobal: approveGlobalSafe,
  }
}
