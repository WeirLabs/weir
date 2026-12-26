import { pathKey } from './lane-core.js'

// Synchronous, read-only observation of the host's last published conclusion.
// Never refresh/reconcile, launch Git or create a corruption backup here.
export function deliveryEvidence(repo, session, laneId) {
  if (!repo || !session?.id) return null
  const lane = repo.ledger.snapshot()?.lanes.find(row => row.id === laneId && row.ownerSession === session.id)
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

export async function probeTree(git, repo, lane, tree, signal) {
  const worktree = await git.repoOf(lane.path)
  if (signal?.aborted || !worktree || await pathKey(worktree.toplevel) !== await pathKey(lane.path) || await pathKey(worktree.commonDir) !== await pathKey(repo.commonDir)) return null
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
  const read = async () => (await repo.ledger.read({ verify: true })).lanes.find(row => row.id === id && row.ownerSession === session.id)
  const lane = await read()
  const conclusion = deliveryEvidence(repo, session, id)
  if (!lane || !conclusion?.tree || lane.boundChild || conclusion.state === 'checking') return null
  const location = await git.repoOf(session.header.cwd)
  if (signal?.aborted || !location || await pathKey(location.commonDir) !== await pathKey(repo.commonDir)) return null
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
  if (signal?.aborted || JSON.stringify(lane) !== JSON.stringify(await read())) return null
  return valid ? conclusion : { ...conclusion, state: 'stale', verification: 'unknown' }
}
