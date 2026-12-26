// Git access for worktree lanes: the ONLY module that runs git. Every call is
// an explicit argv (no shell, no interpolation) through an injected runner, so
// unit tests drive it with a fake and the host drives it with ctx.subprocess.
// Nothing here ever passes --force silently: `worktree remove --force` and
// `branch -D` exist only behind an explicit `force: true` that the lane flows
// set after the user's informed choice (a disclosed card or a typed --force).
import { isAbsolute } from 'node:path'
import { WORKTREE_CODES, WorktreeError } from './errors.js'
import { gitAtLeast, parseGitVersion, parseMergeTree, parseStatus, parseWorktreeList } from './rules.js'

/**
 * @typedef {(argv: string[], options: { cwd: string, timeoutMs?: number }) => Promise<{ code: number, stdout: string, stderr: string }>} GitRun
 */

// Parse only Git's C-locale discovery miss. "not a git repository: <path>"
// also occurs for a broken linked worktree and proves no such absence.
const NOT_IN_WORKTREE = /^fatal: not a git repository(?: \(or any of the parent directories\): \.git)?$/i

/** @param {string} operation @param {{ code: number, stderr: string }} result */
function probeFailure(operation, { code, stderr }) {
  // A probe can surface config values or private paths in stderr. Classify
  // the cause, but never copy the raw diagnostic to the panel or tool.
  const detail = code === 0 ? 'invalid or incomplete output'
    : code === 124 ? 'timed out'
    : code === 127 ? 'could not launch the Git executable'
    : /dubious ownership/i.test(stderr) ? 'repository ownership check failed'
    : /permission denied|operation not permitted/i.test(stderr) ? 'permission denied'
    : /missing config (?:key|value)|command-line config|bad config|GIT_CONFIG_/i.test(stderr) ? 'invalid Git configuration'
    : `exit ${code}`
  return new WorktreeError(WORKTREE_CODES.GIT_FAILED, `git ${operation}: ${detail}`, {
    next: { hint: 'Check Git configuration and repository access, then retry.' },
  })
}

/** @param {GitRun} run */
export function createGit(run) {
  /** @param {string} cwd @param {string[]} args @param {{ ok?: number[], timeoutMs?: number }} [options] */
  async function git(cwd, args, options = {}) {
    const result = await run(['git', ...args], { cwd, timeoutMs: options.timeoutMs })
    const ok = options.ok ?? [0]
    if (!ok.includes(result.code)) {
      throw new WorktreeError(WORKTREE_CODES.GIT_FAILED, `git ${args.join(' ')} exited ${result.code}: ${(result.stderr || result.stdout).trim().split('\n').slice(-3).join(' | ')}`)
    }
    return result
  }
  const out = (/** @type {{ stdout: string }} */ result) => result.stdout.trim()

  /** @param {string} cwd @param {string[]} args */
  async function probe(cwd, args) {
    try { return await run(['git', ...args], { cwd }) }
    catch { throw probeFailure(args[0], { code: 127, stderr: '' }) }
  }

  /** @param {string} cwd */
  async function worktreeList(cwd) {
    const result = await probe(cwd, ['worktree', 'list', '--porcelain'])
    const entries = result.code === 0 ? parseWorktreeList(result.stdout) : []
    if (!entries.length || entries.some(row => !isAbsolute(row.path))) throw probeFailure('worktree list', result)
    return entries
  }

  return {
    raw: git,
    /** @param {string} cwd - an absolute, existing directory (the subprocess service refuses relative cwds) */
    async version(cwd) {
      const result = await probe(cwd, ['--version'])
      const version = result.code === 0 ? parseGitVersion(result.stdout) : null
      if (!version) throw probeFailure('--version', result)
      return version
    },
    /** @param {number[] | null} version */
    supported: (version) => gitAtLeast(version),
    /** Main worktree root + common dir, or null only on confirmed absence. @param {string} cwd */
    async repoOf(cwd) {
      const top = await probe(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])
      if (top.code === 128 && !top.stdout && NOT_IN_WORKTREE.test(top.stderr.trim())) return null
      const paths = top.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
      if (top.code !== 0 || paths.length !== 2 || !paths.every(isAbsolute)) throw probeFailure('rev-parse', top)
      const [toplevel, commonDir] = paths
      const worktrees = await worktreeList(cwd)
      return { toplevel, commonDir, mainRoot: worktrees[0].path, worktrees }
    },
    /** @param {string} cwd @returns {Promise<string | null>} null when detached */
    async currentBranch(cwd) {
      const result = await probe(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      if (result.code === 1) return null
      if (result.code !== 0 || !out(result)) throw probeFailure('symbolic-ref', result)
      return out(result)
    },
    /** @param {string} cwd @param {string} [rev] */
    async revParse(cwd, rev = 'HEAD') {
      return out(await git(cwd, ['rev-parse', '--verify', '--quiet', rev]))
    },
    /** @param {string} cwd */
    async tree(cwd) {
      const result = await run(['git', 'rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], { cwd })
      return result.code === 0 ? result.stdout.trim() : null
    },
    /** @param {string} cwd @param {string} branch */
    async branchExists(cwd, branch) {
      const result = await probe(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      if (result.code !== 0 && result.code !== 1) throw probeFailure('show-ref', result)
      return result.code === 0
    },
    /** @param {string} cwd @param {string} path @param {string} branch @param {string} base */
    async worktreeAdd(cwd, path, branch, base) {
      await git(cwd, ['worktree', 'add', '-b', branch, path, base])
    },
    worktreeList,
    /**
     * Never forced silently: `--force` is appended only on an explicit
     * `force: true` (same contract as branchDelete). A blocked removal throws
     * REMOVE_BLOCKED; callers report it concisely, never override it quietly.
     * @param {string} cwd @param {string} path @param {{ force?: boolean }} [options]
     */
    async worktreeRemove(cwd, path, options = {}) {
      const result = await run(['git', 'worktree', 'remove', ...(options.force === true ? ['--force'] : []), path], { cwd })
      if (result.code !== 0) throw new WorktreeError(WORKTREE_CODES.REMOVE_BLOCKED, `git worktree remove ${path}: ${(result.stderr || result.stdout).trim()}`)
      await run(['git', 'worktree', 'prune'], { cwd })
    },
    /**
     * Read-only dirty probe of a lane worktree: bounded `git status --porcelain`
     * counts (untracked = `??` entries, modified = any other entry; ignored
     * files are not listed and never counted). NEVER throws — a missing or
     * non-git directory, a non-zero exit, or malformed output all read as clean.
     * @param {string} lanePath @returns {Promise<{ modified: number, untracked: number }>}
     */
    async dirtyCounts(lanePath) {
      const clean = { modified: 0, untracked: 0 }
      let result
      try {
        result = await run(['git', '-C', lanePath, 'status', '--porcelain'], { cwd: lanePath })
      } catch {
        return clean
      }
      if (result.code !== 0) return clean
      let modified = 0
      let untracked = 0
      for (const line of result.stdout.split(/\r?\n/)) {
        if (line === '') continue
        // Porcelain v1: two status columns, a space, then the path. Anything
        // else is malformed output — the whole probe reads as clean.
        if (!/^.{2} /u.test(line)) return clean
        if (line.startsWith('??')) untracked += 1
        else modified += 1
      }
      return { modified, untracked }
    },
    /** @param {string} cwd */
    async status(cwd) {
      return parseStatus((await git(cwd, ['status', '--porcelain', '--untracked-files=all'])).stdout)
    },
    /** @param {string} cwd */
    async indexEmpty(cwd) {
      const result = await run(['git', 'diff', '--cached', '--quiet'], { cwd })
      return result.code === 0
    },
    /** Commits on `branch` not on `base` (ahead) and the reverse (behind). @param {string} cwd @param {string} base @param {string} branch */
    async aheadBehind(cwd, base, branch) {
      const [behind, ahead] = out(await git(cwd, ['rev-list', '--left-right', '--count', `${base}...${branch}`])).split(/\s+/).map(Number)
      return { ahead: ahead || 0, behind: behind || 0 }
    },
    /** @param {string} cwd @param {string} base @param {string} branch */
    async changedFiles(cwd, base, branch) {
      return out(await git(cwd, ['diff', '--name-only', `${base}...${branch}`])).split(/\r?\n/).filter(Boolean)
    },
    /** @param {string} cwd @param {string} base @param {string} branch */
    async diffStat(cwd, base, branch) {
      const text = out(await git(cwd, ['diff', '--numstat', `${base}...${branch}`]))
      let added = 0
      let removed = 0
      let files = 0
      for (const line of text.split(/\r?\n/).filter(Boolean)) {
        const [a, r] = line.split('\t')
        files++
        added += Number(a) || 0
        removed += Number(r) || 0
      }
      return { files, added, removed }
    },
    /** @param {string} cwd @param {string} base @param {string} branch @param {number} [limit] */
    async commits(cwd, base, branch, limit = 20) {
      const text = out(await git(cwd, ['log', '--format=%h%x09%s', `-n${limit}`, `${base}..${branch}`]))
      return text.split(/\r?\n/).filter(Boolean).map((line) => {
        const tab = line.indexOf('\t')
        return { sha: line.slice(0, tab), subject: line.slice(tab + 1) }
      })
    },
    /** Unified diff for presentation (bounded). @param {string} cwd @param {string} base @param {string} branch */
    async diff(cwd, base, branch, maxBytes = 200_000) {
      const text = (await git(cwd, ['diff', '--no-color', `${base}...${branch}`])).stdout
      return text.length > maxBytes ? `${text.slice(0, maxBytes)}\n… (diff truncated)` : text
    },
    /** Side-effect-free conflict precheck. @param {string} cwd @param {string} base @param {string} branch */
    async mergeTreeCheck(cwd, base, branch) {
      const result = await git(cwd, ['merge-tree', '--write-tree', '--name-only', base, branch], { ok: [0, 1] })
      return parseMergeTree(result.code, result.stdout)
    },
    /**
     * `--no-ff` merge into the CURRENT branch of `cwd`; a failed merge is
     * aborted so the main worktree is left as it was.
     * @param {string} cwd @param {string} branch @param {string} message
     */
    async mergeNoFf(cwd, branch, message) {
      const result = await run(['git', 'merge', '--no-ff', '--no-edit', '-m', message, branch], { cwd })
      if (result.code !== 0) {
        await run(['git', 'merge', '--abort'], { cwd })
        return { ok: false, detail: (result.stderr || result.stdout).trim() }
      }
      return { ok: true, commit: await this.revParse(cwd, 'HEAD') }
    },
    /** @param {string} cwd @param {string} branch @param {{ force?: boolean }} [options] */
    async branchDelete(cwd, branch, options = {}) {
      await git(cwd, ['branch', options.force === true ? '-D' : '-d', branch])
    },
    /** @param {string} cwd @param {string} base @param {string} branch */
    async unmergedCount(cwd, base, branch) {
      return Number(out(await git(cwd, ['rev-list', '--count', `${base}..${branch}`]))) || 0
    },
  }
}
