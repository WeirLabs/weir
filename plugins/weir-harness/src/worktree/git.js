// Git access for worktree lanes: the ONLY module that runs git. Every call is
// an explicit argv (no shell, no interpolation) through an injected runner, so
// unit tests drive it with a fake and the host drives it with ctx.subprocess.
// Nothing here ever passes --force silently: `worktree remove --force` and
// `branch -D` exist only behind an explicit `force: true` that the lane flows
// set after the user's informed choice (a disclosed card or a typed --force).
import { isAbsolute } from 'node:path'
import { checkCurrent, current, operation } from './io.js'
import { WORKTREE_CODES, WorktreeError } from './errors.js'
import { gitAtLeast, parseGitVersion, parseMergeTree, parseStatus, parseWorktreeList } from './rules.js'

/**
 * @typedef {(argv: string[], options: { cwd: string, timeoutMs?: number }) => Promise<{ code: number, stdout: string, stderr: string, timedOut?: boolean, truncated?: boolean, exited?: boolean, aborted?: boolean, signal?: string|null, complete?: boolean }>} GitRun
 */

// Parse only Git's C-locale discovery miss. "not a git repository: <path>"
// also occurs for a broken linked worktree and proves no such absence.
const NOT_IN_WORKTREE = /^fatal: not a git repository(?: \(or any of the parent directories\): \.git)?$/i

/** @param {string} operation @param {{ code: number, stderr: string }} result */
function probeFailure(operation, { code, stderr }) {
  // A probe can surface config values or private paths in stderr. Classify
  // the cause, but never copy the raw diagnostic to the panel or tool.
  const detail = code === 125 ? 'interrupted; outcome unknown'
    : code === 0 ? 'invalid or incomplete output'
    : code === 124 ? 'timed out'
    : code === 127 ? 'could not launch the Git executable'
    : /dubious ownership/i.test(stderr) ? 'repository ownership check failed'
    : /permission denied|operation not permitted/i.test(stderr) ? 'permission denied'
    : /missing config (?:key|value)|command-line config|bad config|GIT_CONFIG_/i.test(stderr) ? 'invalid Git configuration'
    : `exit ${code}`
  return new WorktreeError(WORKTREE_CODES.GIT_FAILED, `git ${operation}: ${detail}`, {
    ...(operation === 'branch' && code === 1 ? { data: { exitCode: 1 } } : {}),
    next: { hint: [124, 125].includes(code) ? 'Check actual repository state before any further action.' : 'Check Git configuration and repository access, then retry.' },
  })
}

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
function requireRecord(operation, valid) {
  if (!valid) throw probeFailure(operation, { code: 0, stderr: '' })
}

function counts(text, length) {
  const fields = text.split(/\s+/)
  requireRecord('rev-list', fields.length === length && fields.every(field => /^\d+$/.test(field) && Number.isSafeInteger(Number(field))))
  return fields.map(Number)
}

/** @param {GitRun} run */
export function createGit(run) {
  /** @param {string} cwd @param {string[]} args @param {{ ok?: number[], timeoutMs?: number }} [options] */
  async function git(cwd, args, options = {}) {
    const result = await probe(cwd, args, options.timeoutMs)
    const ok = options.ok ?? [0]
    if (!ok.includes(result.code)) {
      throw probeFailure(args[0], result)
    }
    return result
  }
  const out = (/** @type {{ stdout: string }} */ result) => result.stdout.trim()

  function unknown(stage) {
    return new WorktreeError('GIT_FAILED', `git ${stage}: outcome unknown; inspect repository and ledger before any further action`, { data: { unknown: true } })
  }
  /** @param {string} cwd @param {string[]} args @param {number} [timeoutMs] */
  async function probe(cwd, args, timeoutMs = undefined) {
    let result
    checkCurrent()
    try { result = await run(['git', ...args], { cwd, timeoutMs }) }
    catch (error) {
      if (error instanceof WorktreeError) throw error
      result = { code: 127, stdout: '', stderr: '', exited: false }
    }
    const mutation = args[0] === 'merge' || args[0] === 'branch' || args[0] === 'worktree' && args[1] === 'remove'
    const stage = args[0] === 'worktree' ? 'worktree remove' : args[0]
    if (mutation && result?.dispatched === false && !current()) {
      throw new WorktreeError('CANCELLED', `git ${stage}: cancelled before dispatch`)
    }
    if (mutation && result?.dispatched !== false && (!Number.isInteger(result?.code) || result.code < 0 ||
        [124, 125, 127].includes(result.code) || result.timedOut || result.exited === false || result.truncated ||
        result.signal || result.aborted || result.complete === false || typeof result.stdout !== 'string' || typeof result.stderr !== 'string')) {
      throw unknown(stage)
    }
    if (result?.timedOut || result?.code === 124) throw probeFailure(args[0], { code: 124, stderr: '' })
    if (result?.code === 125 || result?.exited === false && result.code !== 127) throw probeFailure(args[0], { code: 125, stderr: '' })
    if (result?.code === 127) throw probeFailure(args[0], result)
    if (!Number.isInteger(result?.code) || result.code < 0 || result.truncated ||
        result.signal || result.aborted || result.complete === false ||
        typeof result.stdout !== 'string' || typeof result.stderr !== 'string') {
      throw probeFailure(args[0], { code: 0, stderr: '' })
    }
    // Git can skip unreadable directories with exit 0. A warning is not a
    // clean status, including the raw -z delivery check.
    const operation = args[0] === '-C' ? args[2] : args[0] === '--no-optional-locks' ? args[3] : args[0]
    if (operation === 'status' && result.stderr) throw probeFailure('status', result)
    return result
  }

  /** @param {string} cwd */
  async function worktreeList(cwd) {
    const result = await probe(cwd, ['worktree', 'list', '--porcelain'])
    const entries = result.code === 0 ? parseWorktreeList(result.stdout) : []
    if (!entries.length || entries.some(row => !isAbsolute(row.path))) throw probeFailure('worktree list', result)
    const blocks = result.stdout.replace(/\r\n/g, '\n').split('\n\n')
    requireRecord('worktree list', blocks.pop() === '' && blocks.length === entries.length && blocks.every(block => {
      const [path, head, branch, ...notes] = block.split('\n')
      return path.startsWith('worktree ') && (head === 'bare' && !branch ||
        head?.startsWith('HEAD ') && objectId.test(head.slice(5)) && (branch === 'detached' || /^branch refs\/heads\/.+$/.test(branch)) &&
        notes.every(note => /^(locked|prunable)( |$)/.test(note)))
    }))
    return entries
  }

  async function statusRows(cwd, args) {
    const result = await probe(cwd, args)
    const { stdout } = result
    if (result.code !== 0 || (stdout && (!stdout.endsWith('\n') ||
      stdout.replace(/\r?\n$/, '').split(/\r?\n/).some(line => !/^(?:\?\?|[ MADRCUT]{2}) .+$/u.test(line) || line.startsWith('  '))))) {
      throw probeFailure('status', result)
    }
    return parseStatus(stdout)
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
      const id = out(await git(cwd, ['rev-parse', '--verify', '--quiet', rev]))
      requireRecord('rev-parse', objectId.test(id))
      return id
    },
    /** @param {string} cwd */
    async tree(cwd) {
      return this.revParse(cwd, 'HEAD^{tree}')
    },
    /** One display-only snapshot, never authority for a mutation. @param {string} cwd */
    async localBranches(cwd) {
      const result = await probe(cwd, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(objecttype)', 'refs/heads/'])
      checkCurrent()
      if (result.code !== 0 || result.stderr) throw probeFailure('for-each-ref', result)
      const lines = result.stdout.split(/\r?\n/)
      requireRecord('for-each-ref', lines.pop() === '')
      const branches = new Map()
      for (const line of lines) {
        const fields = line.split('\t')
        const [ref, oid, type] = fields
        const name = ref.slice('refs/heads/'.length)
        // Git forbids ASCII spaces and control bytes, not Unicode whitespace.
        requireRecord('for-each-ref', /^refs\/heads\/[^\x00-\x20\x7f]+$/.test(ref) &&
          fields.length === 3 && objectId.test(oid) && type === 'commit' && !branches.has(name))
        branches.set(name, oid)
      }
      return branches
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
      const result = await probe(cwd, ['worktree', 'remove', ...(options.force === true ? ['--force'] : []), path])
      if (result.code !== 0) throw new WorktreeError(WORKTREE_CODES.REMOVE_BLOCKED, `git worktree remove exited ${result.code}`)
      // A successful remove already unregisters this worktree. A global
      // prune is an unrelated destructive operation, not part of its receipt.
    },
    /**
     * Read-only dirty probe of a lane worktree: bounded `git status --porcelain`
     * counts (untracked = `??` entries, modified = any other entry; ignored
     * files are not listed). Failure never proves cleanliness.
     * @param {string} lanePath
     */
    async dirtyCounts(lanePath) {
      const rows = await statusRows(lanePath, ['-C', lanePath, 'status', '--porcelain'])
      const untracked = rows.filter(row => row.untracked).length
      return { modified: rows.length - untracked, untracked }
    },
    /** @param {string} cwd */
    async status(cwd) {
      return statusRows(cwd, ['status', '--porcelain', '--untracked-files=all'])
    },
    /** @param {string} cwd */
    async indexEmpty(cwd) {
      const result = await git(cwd, ['diff', '--cached', '--quiet'], { ok: [0, 1] })
      return result.code === 0
    },
    /** Commits on `branch` not on `base` (ahead) and the reverse (behind). @param {string} cwd @param {string} base @param {string} branch */
    async aheadBehind(cwd, base, branch) {
      const [behind, ahead] = counts(out(await git(cwd, ['rev-list', '--left-right', '--count', `${base}...${branch}`])), 2)
      return { ahead, behind }
    },
    /** @param {string} cwd @param {string} base @param {string} branch */
    async changedFiles(cwd, base, branch) {
      const text = (await git(cwd, ['diff', '--name-only', `${base}...${branch}`])).stdout
      requireRecord('diff', !text || text.endsWith('\n'))
      return text.split(/\r?\n/).filter(Boolean)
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
      if (Buffer.byteLength(text) <= maxBytes) return text
      const bytes = Buffer.from(text.slice(0, maxBytes))
      const prefix = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, maxBytes), { stream: true })
      return `${prefix}\n… (diff truncated)`
    },
    /** Side-effect-free conflict precheck. @param {string} cwd @param {string} base @param {string} branch */
    async mergeTreeCheck(cwd, base, branch) {
      const result = await git(cwd, ['merge-tree', '--write-tree', '--name-only', base, branch], { ok: [0, 1] })
      requireRecord('merge-tree', objectId.test(result.stdout.split(/\r?\n/, 1)[0]))
      return parseMergeTree(result.code, result.stdout)
    },
    /**
     * `--no-ff` merge into the CURRENT branch of `cwd`; only a confirmed conflict
     * exit may initiate abort. Never infer rollback after interruption.
     * @param {string} cwd @param {string} branch @param {string} message
     */
    async mergeNoFf(cwd, branch, message) {
      const result = await git(cwd, ['merge', '--no-ff', '--no-edit', '-m', message, branch], { ok: [0, 1] })
      if (result.code !== 0) {
        await git(cwd, ['merge', '--abort'])
        return { ok: false, detail: `git merge exited ${result.code}` }
      }
      // Read back the already accepted merge even if authority to start
      // another action has since been lost. This scope cannot run cleanup.
      const commit = await operation.run({}, () => this.revParse(cwd, 'HEAD')).catch(() => { throw unknown('merge') })
      return { ok: true, commit }
    },
    /** @param {string} cwd @param {string} branch @param {{ force?: boolean }} [options] */
    async branchDelete(cwd, branch, options = {}) {
      await git(cwd, ['branch', options.force === true ? '-D' : '-d', branch])
    },
    /** @param {string} cwd @param {string} base @param {string} branch */
    async unmergedCount(cwd, base, branch) {
      return counts(out(await git(cwd, ['rev-list', '--count', `${base}..${branch}`])), 1)[0]
    },
  }
}
