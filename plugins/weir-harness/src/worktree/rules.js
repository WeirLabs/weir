// Rule-derived lane facts: identifiers, layout validation, setup/verification
// suggestions, glob scope, and git output parsing. Everything the model does
// NOT decide lives here as a pure function. Pure module (no ctx, no node:
// imports) — paths are handled as '/'-separated strings.
import { WORKTREE_CODES, WorktreeError } from './errors.js'

export const DEFAULT_ROOT = '.weir/worktrees'
export const BRANCH_PREFIX = 'weir/'
export const MIN_GIT = Object.freeze([2, 38, 0])
export const EXCLUDE_MARKER = '# weir-harness: runtime scratch and worktree lanes (local only)'

/**
 * ASCII slug of a lane title: lowercase, diacritics folded, every other run
 * of non-alphanumerics collapsed to '-', at most 32 characters; 'lane' when
 * nothing survives (a pure CJK title, for example).
 * @param {string} title
 */
export function slugify(title) {
  const slug = String(title ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
  return slug.length > 0 ? slug : 'lane'
}

/**
 * @param {string} title
 * @param {number} seq - per-repository sequence (1-based)
 */
export function laneIdFor(title, seq) {
  return `${slugify(title)}-${String(seq).padStart(3, '0')}`
}

/** @param {string} laneId */
export function branchFor(laneId) {
  return `${BRANCH_PREFIX}${laneId}`
}

/**
 * Normalize a repository-relative lane root ('/'-separated, no leading './',
 * no trailing '/'). A root that is absolute or climbs out of the repository
 * is refused with ROOT_OUTSIDE_REPO.
 * @param {string} root
 */
export function normalizeRoot(root) {
  const raw = String(root ?? '').replace(/\\/g, '/').trim()
  if (raw.length === 0 || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new WorktreeError(WORKTREE_CODES.ROOT_OUTSIDE_REPO, `worktreeRoot must be a relative path inside the repository, got "${root}"`)
  }
  /** @type {string[]} */
  const parts = []
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) throw new WorktreeError(WORKTREE_CODES.ROOT_OUTSIDE_REPO, `worktreeRoot "${root}" resolves outside the repository`)
      parts.pop()
      continue
    }
    parts.push(part)
  }
  if (parts.length === 0) throw new WorktreeError(WORKTREE_CODES.ROOT_OUTSIDE_REPO, `worktreeRoot "${root}" resolves to the repository root itself`)
  if (parts[0] === '.git') throw new WorktreeError(WORKTREE_CODES.ROOT_OUTSIDE_REPO, 'worktreeRoot must not live inside .git')
  return parts.join('/')
}

/** Weir's per-repository runtime scratch (audit, Edit Lock, lanes, notes). */
export const WEIR_DIR_RULE = '/.weir/'

/** The local exclude rule for a normalized root. @param {string} root */
export function excludeRuleFor(root) {
  return `/${root}/`
}

/**
 * Every local exclude rule a repository needs: Weir's whole scratch
 * directory (never version-controlled), plus the lane root when it is
 * configured outside that directory.
 * @param {string} root - normalized lane root
 */
export function excludeRulesFor(root) {
  return root === '.weir' || root.startsWith('.weir/') ? [WEIR_DIR_RULE] : [WEIR_DIR_RULE, excludeRuleFor(root)]
}

import { bareSetupCommand } from './pkgmgr.js'

/**
 * Lockfile-derived package MANAGER, or null when the repository has none.
 * Only the manager is decided here: how it is invoked (system tool, DSH
 * bundled runtime, or nothing available) is resolved separately so a bare
 * `pnpm` is never assumed to exist on PATH (docs/contributing/development.md §1, S21).
 * @param {Iterable<string>} fileNames - names present at the lane root
 * @returns {'pnpm' | 'bun' | 'yarn' | 'npm' | null}
 */
export function setupManagerFor(fileNames) {
  const files = new Set(fileNames)
  if (files.has('pnpm-lock.yaml')) return 'pnpm'
  if (files.has('bun.lock') || files.has('bun.lockb')) return 'bun'
  if (files.has('yarn.lock')) return 'yarn'
  if (files.has('package-lock.json')) return 'npm'
  return null
}

/**
 * Lockfile-derived setup command as a plain string (bare manager name). Used
 * only where no resolver is available; the resolved form lives in pkgmgr.js.
 * @param {Iterable<string>} fileNames
 */
export function setupCommandFor(fileNames) {
  const manager = setupManagerFor(fileNames)
  return manager ? bareSetupCommand(manager) : null
}

/**
 * Verification command SUGGESTIONS for /worktree init. Never executed or
 * written without the user's confirmation.
 * @param {{ packageJson?: any, fileNames: Iterable<string> }} input
 * @returns {Array<{ name: string, run: string }>}
 */
export function suggestChecks({ packageJson, fileNames }) {
  const files = new Set(fileNames)
  /** @type {Array<{ name: string, run: string }>} */
  const checks = []
  const scripts = packageJson && typeof packageJson.scripts === 'object' ? packageJson.scripts : {}
  const runner = files.has('pnpm-lock.yaml') ? 'pnpm' : files.has('yarn.lock') ? 'yarn' : files.has('bun.lock') || files.has('bun.lockb') ? 'bun' : 'npm'
  for (const name of ['typecheck', 'check', 'lint', 'test']) {
    if (typeof scripts?.[name] === 'string') checks.push({ name, run: runner === 'npm' ? `npm run ${name}` : `${runner} run ${name}` })
  }
  if (files.has('Cargo.toml')) checks.push({ name: 'cargo-test', run: 'cargo test' })
  if (files.has('go.mod')) checks.push({ name: 'go-test', run: 'go test ./...' })
  return checks
}

/**
 * Validate the repository-local config (`<root>/.config.json`). Unknown
 * keys are ignored; a malformed known key is an error (never silently run).
 * @param {any} raw
 * @returns {{ setup: string | null, check: Array<{ name: string, run: string, timeoutSec: number }> }}
 */
export function parseRepoConfig(raw) {
  if (raw === undefined || raw === null) return { setup: null, check: [] }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('worktree config must be a JSON object')
  const setup = raw.setup === undefined || raw.setup === null ? null : raw.setup
  if (setup !== null && (typeof setup !== 'string' || setup.trim().length === 0)) throw new Error('worktree config "setup" must be a non-empty string')
  const check = raw.check === undefined ? [] : raw.check
  if (!Array.isArray(check)) throw new Error('worktree config "check" must be an array')
  return {
    setup,
    check: check.map((entry, index) => {
      if (!entry || typeof entry.name !== 'string' || !entry.name.trim() || typeof entry.run !== 'string' || !entry.run.trim()) {
        throw new Error(`worktree config check[${index}] needs non-empty "name" and "run" strings`)
      }
      const timeoutSec = entry.timeoutSec === undefined ? 600 : entry.timeoutSec
      if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error(`worktree config check[${index}].timeoutSec must be a positive number`)
      return { name: entry.name.trim(), run: entry.run, timeoutSec }
    }),
  }
}

/** @param {string} text - `git --version` output */
export function parseGitVersion(text) {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text))
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null
}

/** @param {number[] | null} version @param {readonly number[]} [minimum] */
export function gitAtLeast(version, minimum = MIN_GIT) {
  if (!version) return false
  for (let index = 0; index < 3; index++) {
    if ((version[index] ?? 0) !== minimum[index]) return (version[index] ?? 0) > minimum[index]
  }
  return true
}

/** Split a repository-relative path or glob into canonical non-empty segments. @param {string} value */
function pathSegments(value) {
  const slashed = value.replaceAll('\\', '/')
  if (slashed.startsWith('/') || slashed.includes('\0')) return null
  const parts = (process.platform === 'win32' ? slashed.toLowerCase() : slashed).split('/').filter((part) => part && part !== '.')
  return parts.length && !/^[a-z]:/i.test(parts[0]) && !parts.includes('..') ? parts : null
}

/** @param {string} glob */
function normalizeGlob(glob) {
  return pathSegments(glob.trim())
    ?.map((segment) => segment === '**' ? segment : segment.replace(/\*+/g, '*'))
    .filter((segment, i, all) => segment !== '**' || all[i - 1] !== '**')
    .join('/') ?? null
}

/** Validate and deduplicate the scope declared at either mutation entry. @param {any} input @param {'worktree_open' | 'worktree_scope'} tool */
export function normalizeScope(input, tool) {
  const expanding = tool === 'worktree_scope'
  const parameter = expanding ? 'add' : 'scope'
  const invalid = (fields = parameter) => new WorktreeError(WORKTREE_CODES.INVALID_SCOPE,
    `${tool}: ${fields}: use ${expanding ? 'a non-empty' : 'an'} array of non-empty repository-relative path globs. ${expanding ? 'Scope unchanged.' : 'No lane was created.'}`, {
      next: { hint: `Correct ${parameter}: supply repository-relative globs such as src/** or test/snapshot.test.js, without absolute paths or '..' segments${expanding ? '' : '; omit scope only if unrestricted writes are intended'}.` },
    })
  if (!Array.isArray(input) || (expanding && input.length === 0)) throw invalid()
  const paths = new Set()
  const errors = []
  for (const [index, glob] of input.entries()) {
    const normalized = typeof glob === 'string' ? normalizeGlob(glob) : null
    if (normalized) paths.add(normalized)
    else if (errors.length < 4) errors.push(`${parameter}[${index}]`)
    else throw invalid(`${errors.join(', ')} (more omitted)`)
  }
  if (errors.length) throw invalid(errors.join(', '))
  return [...paths]
}

/** @param {string} glob */
function scopePattern(glob) {
  const normalized = normalizeGlob(glob)
  if (!normalized) return null
  const segments = normalized.split('/')
  // A literal covers itself (zero extra segments) and every descendant.
  if (!/[*?]/.test(normalized)) segments.push('**')
  return segments
}

/** Each state is visited once. A worklist avoids using JS stack for user patterns. @param {number[][]} pending @param {(state: number[]) => boolean} visit */
function accepts(pending, visit) {
  const seen = new Set()
  while (pending.length > 0) {
    const state = /** @type {number[]} */ (pending.pop())
    const key = state.join(',')
    if (seen.has(key)) continue
    seen.add(key)
    if (visit(state)) return true
  }
  return false
}

/**
 * Product of two single-segment patterns. In membership mode the right
 * operand is literal data, even when the file name contains '*' or '?'.
 * `kind` tracks the only invalid path segment shapes a wildcard could
 * otherwise witness: empty, '.', '..', or a drive prefix in segment one.
 * @param {string} left @param {string} right @param {boolean} literalRight @param {boolean} first
 */
function segmentsOverlap(left, right, literalRight, first) {
  const a = [...left], b = [...right]
  const pending = [[0, 0, 0]]
  return accepts(pending, ([i, j, kind]) => {
    if (i === a.length && j === b.length) return kind === 3 || kind === 4
    const x = a[i], y = b[j]
    const starA = x === '*', starB = !literalRight && y === '*'
    if (starA) pending.push([i + 1, j, kind])
    if (starB) pending.push([i, j + 1, kind])
    if (x === undefined || y === undefined) return false
    const anyA = starA || x === '?', anyB = starB || (!literalRight && y === '?')
    if (!anyA && !anyB && x !== y) return false
    const next = [starA ? i : i + 1, starB ? j : j + 1]
    // When both sides are wild, one representative per relevant character
    // class suffices; when pinned, only the literal can be consumed.
    for (const char of anyA && anyB ? ['.', 'a', ':', '_'] : [anyA ? y : x]) {
      if (kind === 4 && char === ':') continue
      const after = kind < 3 && char === '.' ? kind + 1 : first && kind === 0 && /^[a-z]$/i.test(char) ? 4 : 3
      pending.push([...next, after])
    }
    return false
  })
}

/** Product over normalized path segments; '**' skips or consumes one segment. @param {string[]} a @param {string[]} b @param {boolean} literalRight */
function pathsOverlap(a, b, literalRight) {
  const pending = [[0, 0, 0]]
  return accepts(pending, ([i, j, consumed]) => {
    if (i === a.length && j === b.length) return consumed === 1
    const manyA = a[i] === '**', manyB = !literalRight && b[j] === '**'
    if (manyA) pending.push([i + 1, j, consumed])
    if (manyB) pending.push([i, j + 1, consumed])
    if (i < a.length && j < b.length && segmentsOverlap(manyA ? '*' : a[i], manyB ? '*' : b[j], literalRight, consumed === 0)) {
      pending.push([manyA ? i : i + 1, manyB ? j : j + 1, 1])
    }
    return false
  })
}

/** An empty or absent scope authorizes the whole lane. @param {string} relPath @param {string[] | null | undefined} scope */
export function inScope(relPath, scope) {
  if (!scope?.length) return true
  const path = pathSegments(relPath)
  return path !== null && scope.some((glob) => {
    const pattern = scopePattern(glob)
    return pattern !== null && pathsOverlap(pattern, path, true)
  })
}

/**
 * Exact static intersection of declared reservations. An unrestricted lane
 * has no declared reservation and is not compared (the existing open policy).
 * @param {string[]} left @param {string[]} right
 */
export function scopesOverlap(left, right) {
  if (!left?.length || !right?.length) return false
  const rightPatterns = right.map(scopePattern)
  return left.some((glob) => {
    const pattern = scopePattern(glob)
    return pattern !== null && rightPatterns.some((other) => other !== null && pathsOverlap(pattern, other, false))
  })
}

/**
 * Parse `git worktree list --porcelain`.
 * @param {string} text
 * @returns {Array<{ path: string, head: string | null, branch: string | null, detached: boolean }>}
 */
export function parseWorktreeList(text) {
  /** @type {Array<{ path: string, head: string | null, branch: string | null, detached: boolean }>} */
  const entries = []
  /** @type {{ path: string, head: string | null, branch: string | null, detached: boolean } | null} */
  let current = null
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), head: null, branch: null, detached: false }
      entries.push(current)
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice(5)
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice(7).replace(/^refs\/heads\//, '')
    } else if (current && line === 'detached') {
      current.detached = true
    }
  }
  return entries
}

/**
 * Parse `git merge-tree --write-tree --name-only` output.
 * @param {number} code - exit code (0 clean, 1 conflicts)
 * @param {string} stdout
 * @returns {{ clean: boolean, conflicts: string[] }}
 */
export function parseMergeTree(code, stdout) {
  const lines = String(stdout).split(/\r?\n/)
  if (code === 0) return { clean: true, conflicts: [] }
  /** @type {string[]} */
  const conflicts = []
  // Line 0 is the tree id; conflicted paths follow until the first blank line.
  for (const line of lines.slice(1)) {
    if (line.trim() === '') break
    conflicts.push(line)
  }
  return { clean: false, conflicts: [...new Set(conflicts)] }
}

/**
 * Paths named by `git status --porcelain` (v1), staged flag included.
 * @param {string} text
 * @returns {Array<{ path: string, staged: boolean, untracked: boolean }>}
 */
export function parseStatus(text) {
  return String(text)
    .split(/\r?\n/)
    .filter((line) => line.length > 3)
    .map((line) => {
      const x = line[0]
      const y = line[1]
      let path = line.slice(3)
      const arrow = path.indexOf(' -> ')
      if (arrow !== -1) path = path.slice(arrow + 4)
      if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1)
      return { path, staged: x !== ' ' && x !== '?', untracked: x === '?' && y === '?' }
    })
}
