// Lane and Worktree-mode guard decisions. Pure: callers inject path
// resolution (realpath + platform normalization) and the read-only shell
// checker, and attach the returned decision function with tools.guard (which
// can only refuse, never rewrite — the refusal text tells the model the exact
// correction). Pure module (no ctx, no node: imports).
import { inScope } from './rules.js'

/** File-write tools whose target is `file_path`. */
export const PATH_WRITE_TOOLS = Object.freeze(['write', 'edit', 'hash_edit', 'str_replace_editor'])
/** Write tools whose effects cannot be bounded before they run. */
export const UNBOUNDED_WRITE_TOOLS = Object.freeze(['lsp_rename'])
export const SHELL_TOOLS = Object.freeze(['bash', 'pwsh'])

/** git subcommands that move, rename, or escape the lane branch. */
const FORBIDDEN_GIT = new Set(['checkout', 'switch', 'worktree', 'push', 'update-ref', 'symbolic-ref', 'filter-branch', 'replace'])
const FORBIDDEN_BRANCH_FLAGS = new Set(['-m', '-M', '-d', '-D', '-c', '-C', '-f', '--move', '--delete', '--copy', '--force', '--set-upstream-to', '-u'])
const GIT_PATH_FLAGS = new Set(['-C', '--git-dir', '--work-tree'])
const GIT_VALUE_FLAGS = new Set(['-c', '--namespace', '--exec-path', '--config-env'])
const SEPARATORS = new Set([';', '&&', '||', '|', '&', '\n', '(', ')', '$(', '`', '{', '}'])
/** Shell words after which the next word is a command again. */
const CONTROL_WORDS = new Set(['then', 'else', 'do', '!', 'if', 'while', 'until', 'elif'])
/** Commands that run their arguments as a command (the git gate looks through them). */
const WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'time', 'nice', 'nohup', 'xargs', 'builtin'])

/**
 * Coarse shell tokenizer: whitespace-split words with separators as their own
 * tokens; quotes are stripped (a quoted separator stays inside its word).
 * @param {string} command
 */
export function tokenize(command) {
  /** @type {string[]} */
  const tokens = []
  let word = ''
  let quote = ''
  const flush = () => {
    if (word.length > 0) tokens.push(word)
    word = ''
  }
  for (let index = 0; index < command.length; index++) {
    const ch = command[index]
    if (quote) {
      if (ch === quote) quote = ''
      else word += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    const two = command.slice(index, index + 2)
    if (two === '&&' || two === '||' || two === '$(') {
      flush()
      tokens.push(two)
      index++
      continue
    }
    if (SEPARATORS.has(ch)) {
      flush()
      tokens.push(ch === '\n' ? ';' : ch)
      continue
    }
    if (/\s/.test(ch)) {
      flush()
      continue
    }
    word += ch
  }
  flush()
  return tokens
}

const isHeadish = (/** @type {string} */ ref) => /^(HEAD|@)([~^]\d*)*$/.test(ref)

/**
 * The first lane-escaping git invocation in a shell command, or null.
 * @param {string} command
 * @returns {string | null} refusal reason
 */
export function laneGitViolation(command) {
  const tokens = tokenize(String(command ?? ''))
  let atCommand = true
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (SEPARATORS.has(token) || CONTROL_WORDS.has(token)) {
      atCommand = true
      continue
    }
    if (!atCommand) continue
    // Env assignments and wrapper commands keep the command position open.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || WRAPPERS.has(token) || (token.startsWith('-') && index > 0 && WRAPPERS.has(tokens[index - 1]))) continue
    atCommand = false
    const base = token.split(/[\\/]/).pop()
    if (base !== 'git' && base !== 'git.exe') continue
    let cursor = index + 1
    while (cursor < tokens.length && tokens[cursor].startsWith('-') && !SEPARATORS.has(tokens[cursor])) {
      const flag = tokens[cursor].split('=')[0]
      if (GIT_PATH_FLAGS.has(flag)) return `git ${flag} points git at another repository or worktree`
      cursor += GIT_VALUE_FLAGS.has(flag) && !tokens[cursor].includes('=') ? 2 : 1
    }
    const sub = tokens[cursor]
    if (!sub || SEPARATORS.has(sub)) continue
    /** @type {string[]} */
    const rest = []
    for (let scan = cursor + 1; scan < tokens.length && !SEPARATORS.has(tokens[scan]); scan++) rest.push(tokens[scan])
    if (FORBIDDEN_GIT.has(sub)) return `git ${sub} would move or escape the lane branch`
    if (sub === 'branch' && rest.some((arg) => FORBIDDEN_BRANCH_FLAGS.has(arg.split('=')[0]))) return 'git branch may not rename, copy, or delete branches in a lane'
    if (sub === 'reset' && rest.some((arg) => !arg.startsWith('-') && !isHeadish(arg))) return 'git reset may only target HEAD-relative commits in a lane'
  }
  return null
}

/**
 * @typedef {object} LaneGuardSpec
 * @property {string} laneId
 * @property {string} lanePath - normalized absolute lane path
 * @property {string[] | null} scope
 * @property {boolean} readOnly
 * @property {Function} [prove]
 * @property {Function} [current]
 * @property {(path: string) => string} resolve - absolute, realpath'd, normalized path for a tool argument
 */

/**
 * Decide one tool call of a lane-bound child.
 * @param {{ name: string, arguments?: any }} execution
 * @param {LaneGuardSpec} spec
 * @returns {string | undefined} refusal text, undefined to allow
 */
export function decideLaneCall(execution, spec) {
  const args = execution.arguments ?? {}
  const within = (/** @type {string} */ path) => path === spec.lanePath || path.startsWith(`${spec.lanePath}/`)
  const tag = `lane ${spec.laneId}`
  if (SHELL_TOOLS.includes(execution.name)) {
    if (typeof args.workdir !== 'string' || args.workdir.trim().length === 0) {
      return `${tag}: every ${execution.name} call must pass workdir set to the lane (${spec.lanePath}) or a directory inside it`
    }
    const workdir = spec.resolve(args.workdir)
    if (!within(workdir)) return `${tag}: workdir ${args.workdir} is outside the lane; use ${spec.lanePath}`
    const violation = typeof args.command === 'string' ? laneGitViolation(args.command) : null
    if (violation) return `${tag}: ${violation}; stay on the lane branch and commit there`
    return undefined
  }
  if (UNBOUNDED_WRITE_TOOLS.includes(execution.name)) {
    return spec.readOnly ? undefined : `${tag}: ${execution.name} can rewrite files outside the lane and is disabled for lane workers; edit the files directly`
  }
  if (PATH_WRITE_TOOLS.includes(execution.name)) {
    if (typeof args.file_path !== 'string' || args.file_path.length === 0) return undefined
    const target = spec.resolve(args.file_path)
    if (!within(target)) return `${tag}: ${args.file_path} is outside the lane; write under ${spec.lanePath} (absolute paths)`
    const relative = target.slice(spec.lanePath.length + 1)
    if (!inScope(relative, spec.scope)) return `${tag}: ${relative} is outside the lane scope (${(spec.scope ?? []).join(', ')})`
  }
  return undefined
}

/**
 * Attach a lane guard to a live child agent (tools.guard: refuse-only).
 * @param {any} agent - the child agent handle
 * @param {LaneGuardSpec} spec
 */
export function attachLaneGuard(agent, spec) {
  if (!agent?.ctx?.tools?.guard) throw new Error(`lane ${spec.laneId}: the child agent exposes no tool guard`)
  const session = agent.session, cwd = session?.header?.cwd
  const proofs = new WeakMap()
  let active = true
  const guarded = exec => SHELL_TOOLS.includes(exec.name) || PATH_WRITE_TOOLS.includes(exec.name)
  const target = exec => SHELL_TOOLS.includes(exec.name) ? exec.arguments?.workdir : exec.arguments?.file_path
  const denied = `lane ${spec.laneId}: no current path proof; use the lane workdir and absolute file paths under ${spec.lanePath}`
  const valid = (exec, proof) => active && proof && exec.agent === agent && agent.session === session &&
    session?.header?.cwd === cwd && !proof.signal?.aborted && !exec.signal?.aborted &&
    exec.name === proof.name && exec.arguments === proof.args && target(exec) === proof.path &&
    exec.arguments?.command === proof.command && spec.current?.() === true
  // The synchronous denial hook runs AFTER policy and any approval. Never
  // hand a Promise to it, or use a path cache shared between executions.
  const offPrepare = agent.ctx.on?.('tools/pre-execute', async (exec, next) => {
    if (exec.agent === agent && guarded(exec)) {
      const proof = { signal: exec.signal, name: exec.name, path: target(exec), args: exec.arguments, command: exec.arguments?.command }
      proofs.delete(exec)
      try {
        if (valid(exec, proof)) {
          const result = await spec.prove?.(agent, proof.path, SHELL_TOOLS.includes(exec.name), exec.signal)
          if (result && valid(exec, proof)) proofs.set(exec, { ...proof, result })
        }
      } catch { /* missing proof denies synchronously */ }
    }
    return next()
  }, { prepend: true })
  const offExecute = agent.ctx.on?.('tools/execute', async (exec, next) => {
    const proof = proofs.get(exec)
    proofs.delete(exec)
    if (proof || guarded(exec)) {
      if (!proof?.accepted || !valid(exec, proof)) throw new Error(denied)
      const checked = await spec.prove?.(agent, proof.path, SHELL_TOOLS.includes(exec.name), exec.signal)
      if (!valid(exec, proof) || JSON.stringify(checked) !== JSON.stringify(proof.result)) throw new Error(denied)
    }
    return next()
  })
  const offGuard = agent.ctx.tools.guard(exec => {
    if (!guarded(exec) || (SHELL_TOOLS.includes(exec.name) && !exec.arguments?.workdir)) return decideLaneCall(exec, spec)
    const proof = proofs.get(exec)
    if (!valid(exec, proof) || proof.accepted) return denied
    const refusal = decideLaneCall(exec, { ...spec, resolve: () => proof.result.path })
    if (!refusal) proof.accepted = true
    return refusal
  })
  return () => { active = false; offGuard?.(); offExecute?.(); offPrepare?.() }
}

/**
 * Decide one tool call of a MAIN agent while its session is in Worktree mode.
 * @param {{ name: string, arguments?: any }} execution
 * @param {(command: string, shell: string, allowLiteralCommand: (words: string[]) => boolean) => string | undefined} checkReadOnlyShell - the read-only shell guard
 * @returns {string | undefined}
 */
/** `git branch` flags that only list (no rename / delete / create). */
const BRANCH_LIST_FLAGS = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--show-current', '--no-color', '--color=never', '-l', '--list', '--no-abbrev'])
const BRANCH_LIST_VALUE_FLAGS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format'])

/**
 * Whether one command segment is a pure lane-inspection query the read-only
 * whitelist does not know: `git branch` in a listing form, or
 * `git worktree list`. Anything else (including global git flags) is not.
 * @param {string[]} words
 */
export function isLaneQuery(words) {
  if (words.length < 2 || (words[0] !== 'git' && !/[\\/]git(?:\.exe)?$/.test(words[0]))) return false
  const [, sub, ...rest] = words
  if (sub === 'worktree') return rest[0] === 'list' && rest.slice(1).every((arg) => arg === '--porcelain' || arg === '-v' || arg === '--verbose' || arg === '-z')
  if (sub !== 'branch') return false
  const listing = rest.includes('--list') || rest.includes('-l')
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]
    const flag = arg.split('=')[0]
    if (BRANCH_LIST_FLAGS.has(arg)) continue
    if (BRANCH_LIST_VALUE_FLAGS.has(flag)) {
      if (!arg.includes('=')) index++
      continue
    }
    // A positional argument creates a branch unless it is a --list pattern.
    if (!arg.startsWith('-') && listing) continue
    return false
  }
  return true
}

export function decideModeCall(execution, checkReadOnlyShell) {
  if (PATH_WRITE_TOOLS.includes(execution.name) || UNBOUNDED_WRITE_TOOLS.includes(execution.name)) {
    return 'Worktree mode is on: the main agent does not edit files. Open a lane with worktree_open and delegate the change with delegate(worktree=<lane>)'
  }
  if (SHELL_TOOLS.includes(execution.name)) {
    const command = execution.arguments?.command
    if (typeof command !== 'string') return 'Worktree mode is on: shell calls need a command string'
    // Lane inspection (`git branch`, `git worktree list`) is a read the shared
    // read-only whitelist does not list; Worktree mode allows exactly those
    // listing forms without widening the whitelist for read-only children.
    const refusal = checkReadOnlyShell(command, execution.name, isLaneQuery)
    return refusal ? `Worktree mode is on: the main agent's shell is read-only (${refusal}). Delegate changes to a lane` : undefined
  }
  return undefined
}
