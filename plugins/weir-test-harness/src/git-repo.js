// Git containment for integration workspaces that live INSIDE another
// repository (the default IT root is <repo>/.weir/it-root, lane-resolved).
// A `git` call whose cwd sits inside such a workspace resolves the ENCLOSING
// repository when the workspace has no .git of its own — `git add -A` then
// sweeps the enclosing repository's unstaged work into a commit (the 2026-10-05
// "fixture" pollution incident). Route every workspace repo setup through
// ensureWorkspaceRepo and re-assert containment before mutations.

import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, sep } from 'node:path'

const gitIn = (dir, args) =>
  execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })

/** Resolved toplevel of the repository governing dir, or null when none. */
export function repoToplevel(dir) {
  try {
    return realpathSync(gitIn(dir, ['rev-parse', '--show-toplevel']).trim())
  } catch {
    return null
  }
}

/** Throw unless dir itself is the toplevel of the repository governing it. */
export function assertContained(dir) {
  const top = repoToplevel(dir)
  if (top === null || top !== realpathSync(dir)) {
    throw new Error(
      `git containment violated: ${dir} is governed by enclosing repository ${top ?? '<none>'}; ` +
        'refusing to run repository mutations outside the workspace repo',
    )
  }
}

/**
 * Make dir its own repository root and return whether this call initialized it.
 * A dir already governed by an ENCLOSING repository (parent-directory traversal)
 * still gets its own .git, so later git calls stay contained; the enclosing
 * repository never sees the workspace (the IT root lives under the locally
 * excluded .weir/).
 */
export function ensureWorkspaceRepo(dir) {
  mkdirSync(dir, { recursive: true })
  if (existsSync(join(dir, '.git'))) {
    // An existing repository (or linked worktree) must be rooted exactly here.
    assertContained(dir)
    return { initialized: false }
  }
  gitIn(dir, ['init', '-q', '-b', 'main'])
  gitIn(dir, ['config', 'user.email', 'it@example.com'])
  gitIn(dir, ['config', 'user.name', 'IT'])
  assertContained(dir)
  return { initialized: true }
}

/** Open only the standalone repository owned by a disposable harness workspace. */
function fixtureRepo(dir) {
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`not a standalone fixture repository: ${dir}`)
  }
  ensureWorkspaceRepo(dir)
  const ws = realpathSync(dir)
  const gitDir = join(ws, '.git')
  if (!lstatSync(gitDir).isDirectory() ||
      realpathSync(gitIn(ws, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()) !== gitDir ||
      realpathSync(gitIn(ws, ['rev-parse', '--absolute-git-dir']).trim()) !== gitDir) {
    throw new Error(`not a standalone fixture repository: ${ws}`)
  }
  return ws
}

/** A repo may already be initialized and staged, yet have no commit to branch from. */
export function ensureWorkspaceHead(dir) {
  const ws = fixtureRepo(dir)
  try {
    gitIn(ws, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  } catch (error) {
    if (error.status !== 1) throw error
    gitIn(ws, ['commit', '-qm', 'fixture', '--allow-empty'])
  }
}

function verifyFixtureDirectory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (!stat.isDirectory() || realpathSync(path) !== path)) {
    throw new Error(`not a fixture directory: ${path}`)
  }
}

/** Reset the shared harness lane namespace and commit the next fixture baseline. */
export function resetWorkspaceRepo(dir) {
  const ws = fixtureRepo(dir)
  const weir = join(ws, '.weir')
  const lanes = join(weir, 'worktrees')
  verifyFixtureDirectory(weir)
  verifyFixtureDirectory(lanes)

  const removals = []
  const retainedBranches = new Set()
  const listing = gitIn(ws, ['worktree', 'list', '--porcelain', '-z']).split('\0\0').filter(Boolean)
  for (const entry of listing) {
    const [location, ...fields] = entry.split('\0')
    const registered = location.slice('worktree '.length)
    if (!location.startsWith('worktree ') || !isAbsolute(registered)) {
      throw new Error(`unexpected Git worktree location: ${location}`)
    }
    const path = normalize(registered)
    if (path === lanes) throw new Error(`fixture lane root is itself a worktree: ${path}`)
    if (!path.startsWith(lanes + sep)) {
      const branch = fields.find(field => field.startsWith('branch '))
      if (branch) retainedBranches.add(branch.slice('branch '.length))
      continue
    }
    if (dirname(path) !== lanes) throw new Error(`not a direct fixture lane: ${path}`)
    verifyFixtureDirectory(path)
    removals.push(path)
  }

  // Remove each verified registration directly, including missing worktrees.
  // A global prune could also drop stale registrations outside the lane root.
  for (const path of removals) gitIn(ws, ['worktree', 'remove', '--force', path])
  rmSync(lanes, { recursive: true, force: true })
  const branches = gitIn(ws, ['for-each-ref', '--format=%(refname)', 'refs/heads/weir/*']).split('\n').filter(Boolean)
  for (const ref of branches) {
    if (!retainedBranches.has(ref)) gitIn(ws, ['branch', '-D', '--', ref.slice('refs/heads/'.length)])
  }

  gitIn(ws, ['add', '-A'])
  gitIn(ws, ['commit', '-qm', 'fixture', '--allow-empty'])
}
