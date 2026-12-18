// Lane read views: actionsFor / view / safeMode / diffOf / board / summaryOf.
// Read-only over the ledger (repo.ledger.read()); refresh is reused from the
// core, so the read path keeps its existing reconciliation side effects
// (expired-watch pruning and orphan-card declines still audit there). This
// module itself adds no writes.
import { existsSync } from 'node:fs'
import { WorktreeError } from './errors.js'
import { CHECKABLE, LANDABLE_FROM, TRANSIENT, isActive, nextFor } from './state.js'
import { watchFacts } from './watches.js'
import { hasExclude } from './exclude.js'
import { renderBoard } from './prompts.js'
import { pathKey } from './lane-core.js'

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
   * @param {{ mode?: boolean, approve?: string | null, approveSource?: 'session' | 'global' }} [options] - cold-read override: a boolean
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
      const ledger = repo.ledger.read()
      /** @type {any} */
      let verification
      try {
        const repoConfig = readConfig(repo)
        verification = { enabled: repoConfig.check.length > 0, commands: repoConfig.check.map((entry) => entry.name), setup: repoConfig.setup }
      } catch (error) {
        verification = { enabled: true, commands: [], error: String(/** @type {any} */ (error)?.message ?? error) }
      }
      const lanes = []
      for (const lane of [...ledger.lanes].reverse()) {
        const exists = existsSync(lane.path)
        let counts = null
        let stat = null
        if ((await git.branchExists(repo.mainRoot, lane.branch).catch(() => false))) {
          counts = await git.aheadBehind(repo.mainRoot, lane.base.branch, lane.branch).catch(() => null)
          stat = await git.diffStat(repo.mainRoot, lane.base.branch, lane.branch).catch(() => null)
        }
        lanes.push({
          ...lane,
          history: (lane.history ?? []).slice(-12),
          exists,
          ahead: counts?.ahead ?? null,
          behind: counts?.behind ?? null,
          stat,
          next: nextFor(lane),
          transient: TRANSIENT.includes(lane.state),
          ...watchFacts(ledger.watches, lane.id),
          actions: actionsFor(lane),
        })
      }
      return {
        available: true,
        mode: viewMode(),
        approveMode: viewApproveMode(),
        approveModeSource: viewApproveModeSource(),
        ownedBySession: lanes.filter((lane) => lane.ownerSession === session?.id).map((lane) => lane.id),
        repo: { mainRoot: repo.mainRoot, root: repo.root, rootPath: repo.rootPath, branch: mainBranch, gitVersion: repo.version?.join('.') ?? null, exclude: hasExclude(repo.commonDir, repo.root), verification },
        lanes,
        unmanaged,
      }
    } catch (error) {
      const known = error instanceof WorktreeError
      return { available: false, mode: viewMode(), approveMode: viewApproveMode(), approveModeSource: viewApproveModeSource(), error: known ? error.toJSON() : { code: 'ERROR', message: String(/** @type {any} */ (error)?.message ?? error) } }
    }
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
    const lane = laneOf(repo, laneId)
    if (lane.land?.commit) return git.diff(repo.mainRoot, `${lane.land.commit}^1`, lane.land.commit)
    return git.diff(repo.mainRoot, lane.base.branch, lane.branch)
  }

  /** Runtime-context board (sync; empty until the repo resolved once). @param {any} session */
  function board(session) {
    const repo = repoCached(session)
    const mode = safeMode(session)
    const approveMode = approveModeSafe(session)
    if (!repo) return mode ? renderBoard({ lanes: [], mode, approveMode }) : ''
    try {
      const ledger = repo.ledger.read()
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
      const lanes = repo.ledger.read().lanes.filter((/** @type {any} */ lane) => lane.ownerSession === session?.id)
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
      const owned = () => repo.ledger.read().lanes.filter(lane => lane.ownerSession === session.id && isActive(lane))
      const lanes = owned()
      if (!lanes.length) return []
      // repoFor caches discovery; a moved cwd must not select a stale ledger.
      const location = await git.repoOf(cwd, { strict: true })
      if (signal?.aborted || !location || pathKey(location.commonDir) !== pathKey(repo.commonDir)) return []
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
      const current = new Map(owned().map(lane => [lane.id, JSON.stringify(lane)]))
      return snapshots.filter((row, i) => current.get(row.id) === JSON.stringify(lanes[i]))
    } catch { return [] }
  }
  return { actionsFor, view, diffOf, board, summaryOf, handoffEvidence }
}

// Synchronous, read-only observation of the host's last published conclusion.
// Never refresh/reconcile, launch Git or create a corruption backup here.
export function deliveryEvidence(repo, session, laneId) {
  if (!repo || !session?.id) return null
  const lane = repo.ledger.read({ verify: true }).lanes.find(row => row.id === laneId && row.ownerSession === session.id)
  if (!lane) return null
  const child = lane.boundChild ?? lane.deliveryChild
  const { state, check } = lane
  const merged = ['landed', 'kept', 'cleaned'].includes(state)
  const settled = merged || ['landable', 'conflicted', 'declined', 'awaiting-approval'].includes(state)
  const tree = settled ? lane.landableTree : ['checking', 'check-failed'].includes(state) ? check?.tree : null
  const merge = merged ? lane.land?.commit : null
  let verification = 'unknown'
  if (state === 'check-failed') verification = 'failed'
  else if (settled && tree && tree === check?.tree) {
    if (check.enabled === false) verification = 'disabled'
    else if (check.enabled && Number.isFinite(check.finishedAt) && check.results?.length &&
      check.results.every(result => result.exit === 0)) verification = 'passed'
  }
  return { child, state, tree: tree ?? null, verification, merge: merge ?? null }
}

async function probeTree(git, repo, lane, tree, signal) {
  const worktree = await git.repoOf(lane.path, { strict: true })
  if (signal?.aborted || !worktree || pathKey(worktree.toplevel) !== pathKey(lane.path) || pathKey(worktree.commonDir) !== pathKey(repo.commonDir)) return null
  const currentBranch = await git.currentBranch(lane.path)
  const currentTree = await git.tree(lane.path)
  if (signal?.aborted || currentBranch !== lane.branch || currentTree !== tree) return null
  // Disallow index refresh writes, user fsmonitor hooks and config that
  // would hide untracked or submodule changes. Never use dirtyCounts(),
  // whose unknown/error path deliberately reports clean for the panel.
  const status = await git.raw(lane.path, ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none', '-z'], { timeoutMs: 2000 })
  if (signal?.aborted || status.code !== 0 || (status.stdout !== '' && !/^.{2} [^\0]+\0/su.test(status.stdout))) return null
  if (await git.currentBranch(lane.path) !== currentBranch || await git.tree(lane.path) !== currentTree) return null
  return { currentTree, currentBranch, dirty: status.stdout !== '' }
}

// Async physical verification at a safe boundary, never from a status reader.
export async function probeDelivery(git, repo, session, id, signal) {
  if (signal?.aborted || !repo) return null
  const read = () => repo.ledger.read({ verify: true }).lanes.find(row => row.id === id && row.ownerSession === session.id)
  const lane = read()
  const conclusion = deliveryEvidence(repo, session, id)
  if (!lane || !conclusion?.tree || lane.boundChild || conclusion.state === 'checking') return null
  const location = await git.repoOf(session.header.cwd, { strict: true })
  if (signal?.aborted || !location || pathKey(location.commonDir) !== pathKey(repo.commonDir)) return null
  let valid
  if (conclusion.merge) {
    if (!/^[0-9a-f]{40,64}$/.test(conclusion.merge)) return null
    const tree = await git.revParse(repo.mainRoot, `${conclusion.merge}^2^{tree}`)
    const ancestor = await git.raw(repo.mainRoot, ['merge-base', '--is-ancestor', conclusion.merge, `refs/heads/${lane.base.branch}`], { ok: [0, 1], timeoutMs: 2000 })
    valid = ancestor.code === 0 && tree === conclusion.tree
  } else {
    const snapshot = await probeTree(git, repo, lane, conclusion.tree, signal)
    valid = snapshot && !snapshot.dirty
  }
  if (signal?.aborted || JSON.stringify(lane) !== JSON.stringify(read())) return null
  return valid ? conclusion : { ...conclusion, state: 'stale', verification: 'unknown' }
}
