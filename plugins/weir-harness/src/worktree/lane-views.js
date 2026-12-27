// Lane read views: actionsFor / view / safeMode / diffOf / board / summaryOf.
// Read-only over the ledger (repo.ledger.read()); refresh is reused from the
// core, so the read path keeps its existing reconciliation side effects
// (expired-watch pruning and orphan-card declines still audit there). This
// module itself adds no writes.
import { WorktreeError } from './errors.js'
import { checkCurrent, current, operation } from './io.js'
import { CHECKABLE, LANDABLE_FROM, TRANSIENT, isActive, nextFor } from './state.js'
import { watchFacts } from './watches.js'
import { hasExclude } from './exclude.js'
import { renderBoard } from './prompts.js'
import { exists, pathKey } from './lane-core.js'
import { probeTree } from './lane-delivery.js'

/** @param {ReturnType<typeof import('./lane-core.js').createLaneCore>} core */
export function createLaneViews(core) {
  const { deps, git, approveModeSafe, approveModeSourceSafe, cwdOf, repoFor, repoCached, laneOf, refresh, readConfig } = core

  // ─── views ────────────────────────────────────────────────────────────

  /** Legal actions per lane for the panel (disabled ones carry the reason). @param {any} lane */
  function actionsFor(lane) {
    const deny = (/** @type {string} */ reason) => ({ enabled: false, reason })
    const allow = { enabled: true }
    const exists = !['cleaned'].includes(lane.state) && !(lane.state === 'abandoned' && lane.cleanup?.mode !== 'keep')
    return {
      diff: lane.state === 'preparing' ? deny('setup is still running') : allow,
      check: !CHECKABLE.includes(lane.state) ? deny(`not available while ${lane.state}`) : lane.boundChild ? deny('a worker is bound to this lane') : allow,
      land: !LANDABLE_FROM.includes(lane.state) ? deny(`only a landable lane can be merged (now ${lane.state})`) : lane.baseMoved ? deny(`the main worktree is not on ${lane.base.branch}`) : allow,
      clean: ['landed', 'kept'].includes(lane.state) || (lane.state === 'abandoned' && lane.cleanup?.mode === 'keep') ? allow : deny('cleanup applies after merging'),
      abandon: !isActive(lane) ? deny(`already ${lane.state}`) : lane.boundChild ? deny('a worker is bound to this lane') : lane.state === 'awaiting-approval' ? deny('a merge approval is open') : allow,
      setup: lane.state === 'setup-failed' ? allow : deny('setup only reruns after a failure'),
      copyPath: exists ? allow : deny('the worktree was removed'),
    }
  }

  /**
   * Full read-only view for the GUI panel.
   * @param {any} session
   * @param {{ statsUntil?: number, mode?: boolean, approve?: string | null, approveSource?: 'session' | 'global' }} [options] - cold-read override: a boolean
   *   `mode` replaces the live projection read (a pseudo session folded from
   *   the persisted log by sessionQuery has no live projection cells); `approve`
   *   and `approveSource` carry the cold-folded auto-approve override the same
   *   way (null = no override → the global default answers).
   */
  async function view(session, options) {
    const viewMode = () => (typeof options?.mode === 'boolean' ? options.mode : safeMode(session))
    const viewApproveMode = () => (options && typeof options.approve === 'string' ? options.approve : approveModeSafe(session))
    const viewApproveModeSource = () => (options && (options.approveSource === 'session' || options.approveSource === 'global') ? options.approveSource : approveModeSourceSafe(session))
    let repo
    try {
      repo = await repoFor(cwdOf(session))
    } catch (error) {
      const known = error instanceof WorktreeError
      return { available: false, mode: viewMode(), approveMode: viewApproveMode(), approveModeSource: viewApproveModeSource(), error: known ? error.toJSON() : { code: 'ERROR', message: String(/** @type {any} */ (error)?.message ?? error) } }
    }
    try {
      const { mainBranch, unmanaged } = await refresh(repo)
      const ledger = await repo.ledger.read()
      /** @type {any} */
      let verification
      try {
        const repoConfig = await readConfig(repo)
        verification = { enabled: repoConfig.check.length > 0, commands: repoConfig.check.map((entry) => entry.name), setup: repoConfig.setup }
      } catch (error) {
        verification = { enabled: true, commands: [], error: String(/** @type {any} */ (error)?.message ?? error) }
      }
      const lanes = []
      const branches = ledger.lanes.length > 2 ? await git.localBranches(repo.mainRoot) : null
      for (const lane of [...ledger.lanes].reverse()) {
        const present = await exists(lane.path)
        lanes.push({
          ...lane,
          history: (lane.history ?? []).slice(-12),
          exists: present,
          ahead: null, behind: null, stat: null,
          next: nextFor(lane),
          transient: TRANSIENT.includes(lane.state),
          ...watchFacts(ledger.watches, lane.id),
          actions: actionsFor(lane),
        })
      }
      const exclude = await hasExclude(repo.commonDir, repo.root)
      const parent = operation.getStore()
      const until = Math.min(options?.statsUntil ?? Infinity, parent?.until ?? Infinity)
      // Only optional comparisons inherit the shorter runner deadline.
      await operation.run({ ...parent, until }, () => fillStats(repo.mainRoot, lanes, branches, until))
      checkCurrent()
      return {
        available: true,
        mode: viewMode(),
        approveMode: viewApproveMode(),
        approveModeSource: viewApproveModeSource(),
        ownedBySession: lanes.filter((lane) => lane.ownerSession === session?.id).map((lane) => lane.id),
        repo: { mainRoot: repo.mainRoot, root: repo.root, rootPath: repo.rootPath, branch: mainBranch, gitVersion: repo.version?.join('.') ?? null, exclude, verification },
        lanes,
        unmanaged,
      }
    } catch (error) {
      const known = error instanceof WorktreeError
      return { available: false, mode: viewMode(), approveMode: viewApproveMode(), approveModeSource: viewApproveModeSource(), error: known ? error.toJSON() : { code: 'ERROR', message: String(/** @type {any} */ (error)?.message ?? error) } }
    }
  }

  // Preserve display order. Budget only expensive comparisons, not rows,
  // equal tips or reuse of evidence from this request.
  /** @param {string} cwd @param {any[]} lanes @param {Map<string,string>|null} branches @param {number} until */
  async function fillStats(cwd, lanes, branches, until) {
    const priority = lane => isActive(lane) ? 0 : lane.state === 'kept' || lane.exists ? 1 : 2
    const cache = new Map()
    for (const row of [...lanes].sort((a, b) => priority(a) - priority(b))) {
      checkCurrent()
      const head = branches?.get(row.branch)
      if (branches ? !head : performance.now() >= until || !await git.branchExists(cwd, row.branch).catch(() => false)) continue
      const base = branches?.get(row.base.branch)
      if (base && base === head) {
        Object.assign(row, { ahead: 0, behind: 0, stat: { files: 0, added: 0, removed: 0 } })
        continue
      }
      const key = base && head ? `${base}:${head}` : row
      if (!cache.has(key)) cache.set(key, { from: base ?? row.base.branch, to: head ?? row.branch, rows: [] })
      cache.get(key).rows.push(row)
    }
    // Share a priority-ordered iterator rather than queuing all Git commands.
    const groups = cache.values()
    const allowed = () => current() && performance.now() < until
    async function compare() {
      for (const { from, to, rows } of groups) {
        if (!allowed()) return
        const counts = await git.aheadBehind(cwd, from, to).catch(() => null)
        if (counts) for (const row of rows) Object.assign(row, counts)
        if (!allowed()) return
        const stat = await git.diffStat(cwd, from, to).catch(() => null)
        for (const row of rows) row.stat = stat
      }
    }
    const workers = Math.min(cache.size, Number.isFinite(until) ? 3 : 1)
    const results = await Promise.allSettled(Array.from({ length: workers }, compare))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
  /** @param {any} session */
  function safeMode(session) {
    try {
      return deps.modeOf(session) === true
    } catch {
      return false
    }
  }

  /** @param {any} session @param {string} laneId */
  async function diffOf(session, laneId) {
    const repo = await repoFor(cwdOf(session))
    const lane = await laneOf(repo, laneId)
    if (lane.land?.commit) return git.diff(repo.mainRoot, `${lane.land.commit}^1`, lane.land.commit)
    return git.diff(repo.mainRoot, lane.base.branch, lane.branch)
  }

  /** Runtime-context board (sync; unverified is not empty). @param {any} session */
  function board(session, owner = undefined) {
    // Standalone service consumers have no pre-step lifecycle. Enqueue a
    // passive observation; the preset itself refreshes only on events.
    if (owner === undefined) core.warm(session)
    const repo = repoCached(session)
    const confirmed = owner === undefined || (owner && owner.repo === repo)
    const mode = safeMode(session)
    const approveMode = approveModeSafe(session)
    if (!confirmed || !repo) return renderBoard({ lanes: [], mode, pending: true })
    try {
      const ledger = repo.ledger.snapshot()
      if (!ledger) return renderBoard({ lanes: [], mode, pending: true })
      return renderBoard({ lanes: ledger.lanes, watches: ledger.watches, mode, approveMode })
    } catch {
      return ''
    }
  }

  /** Lane ids this session owns / active counts for quick status. @param {any} session */
  function summaryOf(session) {
    const repo = repoCached(session)
    if (!repo) return null
    try {
      const lanes = repo.ledger.snapshot().lanes.filter((/** @type {any} */ lane) => lane.ownerSession === session?.id)
      return { active: lanes.filter(isActive).length, awaiting: lanes.filter((/** @type {any} */ lane) => lane.state === 'awaiting-approval').length }
    } catch {
      return null
    }
  }

  /**
   * Card evidence, unlike the panel view, never refreshes the ledger. Only
   * probe owned lanes with a settled managed result; do not expose check logs
   * or commands. A failed probe leaves the ledger state but no verification.
   * @param {any} session @param {AbortSignal} [signal]
   */
  async function handoffEvidence(session, signal) {
    if (!session?.id || signal?.aborted) return []
    try {
      const cwd = cwdOf(session)
      const repo = await repoFor(cwd)
      if (signal?.aborted) return []
      const owned = async () => (await repo.ledger.read({ verify: true })).lanes.filter(lane => lane.ownerSession === session.id && isActive(lane))
      const lanes = await owned()
      if (!lanes.length) return []
      // repoFor caches discovery; a moved cwd must not select a stale ledger.
      const location = await git.repoOf(cwd)
      if (signal?.aborted || !location || await pathKey(location.commonDir) !== await pathKey(repo.commonDir)) return []
      const snapshots = await Promise.all(lanes.map(async (lane) => {
        const { id, ownerSession, state, scope, branch, landableTree, check } = lane
        const row = { id, ownerSession, state, scope, branch, landableTree }
        if (signal?.aborted || lane.boundChild || check?.enabled !== true || !Number.isFinite(check.finishedAt) || !check.tree ||
          !(state === 'check-failed' || ((LANDABLE_FROM.includes(state) || state === 'awaiting-approval') && landableTree === check.tree))) return row
        try {
          const status = await probeTree(git, repo, lane, check.tree, signal)
          if (!status) return row
          const { currentBranch, currentTree, dirty } = status
          return { ...row, currentBranch, currentTree, dirty, check: { enabled: true, tree: check.tree, finishedAt: check.finishedAt } }
        } catch { return row }
      }))
      if (signal?.aborted || repoCached(session) !== repo) return []
      // Compare against the authoritative record after all subprocess awaits.
      // Do not reuse observations for a changed binding, check or incarnation.
      const current = new Map((await owned()).map(lane => [lane.id, JSON.stringify(lane)]))
      return snapshots.filter((row, i) => current.get(row.id) === JSON.stringify(lanes[i]))
    } catch { return [] }
  }
  return { actionsFor, view, diffOf, board, summaryOf, handoffEvidence }
}
