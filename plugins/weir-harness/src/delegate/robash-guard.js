// Read-only bash guard: fail-closed validation of bash commands for curated
// read-only children and readOnly categories. Pure functions, no ctx access —
// the mount layer (index.js) reads config and attaches the guard to the
// child's scope. pwsh executions dispatch to the independent PowerShell
// parsing path in robash-guard-pwsh.js.

import { checkPwshCommand } from './robash-guard-pwsh.js'
import { checkDepth, DANGEROUS_FLAGS, DEFAULT_TABLES, gateExecutable, isGitConfigEnvName, reasons } from './robash-guard-core.js'

/** Tool names the guard inspects: bash and pwsh are each validated through
 * their own parser (dispatched by execution name). */
export const BASH_TOOL_NAMES = ['bash', 'pwsh']

/** Initial whitelist (conservative; iterate via readOnlyBash config). The
 * canonical entries live once in robash-guard-core.js (DEFAULT_TABLES); this
 * re-export keeps the pre-refactor shape for existing consumers. */
export const DEFAULT_ROBASH = {
  enabled: true,
  allow: DEFAULT_TABLES.robashAllow,
  gitAllow: DEFAULT_TABLES.robashGitAllow,
  deny: DEFAULT_TABLES.robashDeny,
}


/**
 * Validate one bash command line against the read-only lists.
 * @param {string} command
 * @param {{ allow: Iterable<string>, gitAllow: Iterable<string>, deny: Iterable<string> }} lists
 * @param {{ allowLiteralCommand?: (words: string[]) => boolean }} [options]
 * @returns {string | undefined} denial reason (English template), or undefined when allowed
 */
export function checkBashCommand(command, lists, options = {}) {
  const sets = {
    allow: new Set(lists.allow),
    gitAllow: new Set(lists.gitAllow),
    deny: new Set(lists.deny),
    allowLiteralCommand: options.allowLiteralCommand,
  }
  return analyze(command, sets, 0).error
}

// Evaluate both policies with the same parser. Intersecting raw names would
// get PowerShell aliases, case folding and deny precedence wrong.
export function attachReadOnlyBashGuard(agent, lists, isLive = () => true) {
  let active = true
  const unavailable = 'read-only agent: shell authorization is unavailable'
  const release = agent.ctx.tools.guard(execution => {
    const shell = execution.name
    if (shell !== 'bash' && shell !== 'pwsh') return undefined
    const command = execution.arguments?.command
    if (typeof command !== 'string') return `read-only agent: ${shell} call without a command string is not allowed`
    try {
      if (!active || !isLive() || !lists?.[shell]) return unavailable
      const now = lists.current()
      if (now?.enabled !== true || !now.lists?.[shell]) return unavailable
      const check = shell === 'pwsh' ? checkPwshCommand : checkBashCommand
      return check(command, lists[shell]) ?? check(command, now.lists[shell])
    } catch { return unavailable }
  })
  return () => { active = false; release?.() }
}

// A single lexer owns syntax and quote removal. A word stores the actual
// literal bytes (and whether expansion can change them); syntax never enters
// the argv array, even when shell punctuation is present in a literal word.
const unproven = detail => `read-only agent: command could not be proven read-only (${detail})`
const redirectAt = /^(?:&>>|&>|<<<|<<-|<<|<>|<&|>>|>\||>&|<|>)/
const assignmentPrefix = /^[A-Za-z_][A-Za-z0-9_]*$/

function analyze(text, sets, depth, start = 0, substitution = false) {
  const error = checkDepth(depth)
  if (error) return { error }
  let tokens = []
  let word = null
  let quote = null
  let needCommand = false
  const touch = () => word ??= { kind: 'word', value: '', literal: true, plain: true, assignment: null }
  const flush = () => {
    if (word) tokens.push(word)
    word = null
  }
  const segment = () => {
    flush()
    const reason = checkSegment(tokens, sets)
    tokens = []
    return reason
  }

  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '\x00') return { error: unproven('NUL byte') }
    if (quote === "'") {
      if (ch === "'") quote = null
      else word.value += ch
      continue
    }
    if (ch === '\\') {
      if (next === undefined) return { error: unproven('trailing backslash') }
      // Refuse continuations rather than splitting a joined syntactic token.
      if (next === '\n') return { error: unproven('line continuation') }
      const current = touch()
      current.plain = false
      if (!quote || '"\\$`'.includes(next)) {
        current.value += next
        i++
      } else current.value += ch
      continue
    }
    if (ch === '"' || (ch === "'" && !quote)) {
      touch().plain = false
      quote = quote ? null : ch
      continue
    }
    if (!quote) {
      if (ch === ' ' || ch === '\t') { flush(); continue }
      if (ch === '#' && !word) {
        const end = text.indexOf('\n', i)
        i = (end < 0 ? text.length : end) - 1
        continue
      }
      if (ch === ')' && substitution) {
        if (needCommand && !word && !tokens.length) return { error: unproven('missing command') }
        return { error: segment(), end: i + 1 }
      }
      if (ch === '(' || ch === ')') return { error: unproven('subshell grouping') }
      if ('<>'.includes(ch) && next === '(') return { error: 'read-only agent: process substitution is not allowed' }
      if ('<>&'.includes(ch)) {
        const op = redirectAt.exec(text.slice(i))?.[0]
        if (op) {
          // Only adjacent, unquoted digits form an IO_NUMBER; "2" is argv.
          if (word?.plain && /^\d+$/.test(word.value) && !op.startsWith('&')) word = null
          flush()
          tokens.push({ kind: 'redirect', value: op })
          i += op.length - 1
          continue
        }
      }
      if (';\n|&'.includes(ch)) {
        const empty = !word && tokens.length === 0
        if (empty && ch === '\n') continue
        if (empty) return { error: unproven('missing command') }
        const reason = segment()
        if (reason) return { error: reason }
        const doubled = (ch === '|' || ch === '&') && next === ch
        needCommand = ch === '|' || doubled
        if (doubled) i++
        continue
      }
      if (ch === '$' && (next === "'" || next === '"')) return { error: unproven('extended shell quoting') }
      if (ch === '=' && word?.plain && word.literal && assignmentPrefix.test(word.value)) word.assignment = word.value
    }
    if (ch === '$' && next === '(') {
      let nested
      if (text[i + 2] === '(') {
        const end = text.indexOf('))', i + 3)
        // Only plain numeric arithmetic is supported. Never interpret a shell
        // expression as an argument, even after inspecting nested commands.
        if (end < 0 || !/^[0-9+*/%() \t-]+$/.test(text.slice(i + 3, end))) {
          return { error: unproven('nonliteral arithmetic expression') }
        }
        nested = { end: end + 2 }
      } else nested = analyze(text, sets, depth + 1, i + 2, true)
      if (nested.error) return nested
      touch().literal = false
      word.plain = false
      i = nested.end - 1
      continue
    }
    if (ch === '`') {
      const close = text.indexOf('`', i + 1)
      if (close < 0) return { error: unproven('unbalanced backtick substitution') }
      const body = text.slice(i + 1, close)
      if (body.includes('\\')) return { error: unproven('backtick escape') }
      const nested = analyze(body, sets, depth + 1)
      if (nested.error) return nested
      touch().literal = false
      word.plain = false
      i = close
      continue
    }
    if (ch === '$' && next === '{') return { error: unproven('parameter expression') }
    const current = touch()
    // A bare '[' starting and ending a word cannot open a glob pattern.
    const bareBracket = ch === '[' && !current.value && current.plain
      && (next === undefined || ' \t\n;|&<>'.includes(next) || (substitution && next === ')'))
    const globOrBrace = '*?[]{}'.includes(ch) && !bareBracket
    if (ch === '$' || (!quote && (globOrBrace || (ch === '~' && (!current.value || /[=:]$/.test(current.value)))))) current.literal = false
    current.value += ch
  }
  if (quote) return { error: unproven('unbalanced quotes') }
  if (substitution) return { error: unproven('unbalanced command substitution') }
  if (needCommand && !word && !tokens.length) return { error: unproven('missing command') }
  return { error: segment() }
}

/** Decide one segment from lexer tokens without executing anything. */
export function checkSegment(tokens, sets) {
  const words = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.kind === 'word') { words.push(token); continue }
    const op = token.value
    if (op === '<<' || op === '<<-') return 'read-only agent: here-documents are not allowed'
    const target = tokens[++i]
    if (target?.kind !== 'word' || !target.literal) return unproven('redirection target')
    if (op === '<' || op === '<<<') continue
    if ((op === '>&' || op === '<&') && /^(?:\d+|-)$/.test(target.value)) continue
    if (op !== '<>' && op !== '<&' && target.value === '/dev/null') continue
    return reasons.writeRedirect(target.value)
  }

  let first = 0
  for (; words[first]?.assignment; first++) {
    if (isGitConfigEnvName(words[first].assignment)) return reasons.gitConfigEnv()
  }
  const executable = words[first]
  if (!executable) return undefined
  if (executable.literal !== true) return unproven('nonliteral executable')
  const name = executable.value.split('/').at(-1)
  const argv = words.slice(first + 1)
  if (argv.some(arg => !arg.literal)) {
    if (name === 'git') return 'read-only agent: Git requires literal argument words'
    if (Object.hasOwn(DANGEROUS_FLAGS.bash, name)) {
      return gateExecutable({ name, rawName: name, args: argv.filter(arg => arg.literal).map(arg => arg.value), sets, shell: 'bash' })
        ?? unproven('nonliteral argument words')
    }
  }
  const args = argv.map(arg => arg.value)
  if (first === 0 && !sets.deny.has(name) && argv.every(arg => arg.literal) && sets.allowLiteralCommand?.([executable.value, ...args])) return undefined
  return gateExecutable({ name, rawName: name, args, sets, shell: 'bash' })
}
