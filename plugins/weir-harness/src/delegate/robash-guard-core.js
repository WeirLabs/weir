// Read-only shell guard core: the single canonical home of every cross-shell
// policy the bash and pwsh adapters share — the whitelist tables (one
// representation, consumed by the guard adapters, delegate/index.js, and
// whitelist-defaults.js), the git gate, the GIT_CONFIG_* environment
// smuggle refusal, the recursion budget, the redirect sink policy, and the
// per-executable verdict tail. Pure functions, no ctx access.
//
// Shell LEXING stays in the adapters (robash-guard.js / robash-guard-pwsh.js):
// bash and pwsh tokenization differ for real (expression groups, here-strings,
// the three & roles, alias expansion), so the scanners are not merged.

/** Canonical whitelist tables, organized by the five published keys so
 * whitelist-defaults.js derives FALLBACK_TABLES with zero translation.
 * Entries moved verbatim from the former DEFAULT_ROBASH (robash-guard.js) and
 * DEFAULT_ROBASH_PWSH (robash-guard-pwsh.js); pwsh entries keep their original
 * casing (the pwsh adapter lowercases at lookup) so the shipped
 * whitelist-defaults.json stays byte-comparable. */
export const DEFAULT_TABLES = {
  robashAllow: [
    'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'sort', 'uniq', 'tr', 'cut',
    'fold', 'fmt', 'nl', 'rev', 'tac', 'comm', 'join', 'paste', 'diff', 'cmp', 'jq',
    'pwd', 'echo', 'printf', 'date', 'uname', 'whoami', 'id', 'printenv', 'which', 'type',
    'basename', 'dirname', 'readlink', 'realpath', 'stat', 'file', 'du', 'df',
    'md5', 'md5sum', 'shasum', 'cksum', 'sleep',
    'cd', 'pushd', 'popd', 'true', 'false', ':', 'test', '[',
    'find', 'git',
  ],
  robashGitAllow: [
    'status', 'log', 'show', 'diff', 'blame', 'grep', 'ls-files', 'ls-tree',
    'rev-parse', 'describe', 'shortlog',
  ],
  robashDeny: [
    'rm', 'mv', 'cp', 'chmod', 'chown', 'chgrp', 'mkdir', 'rmdir', 'touch', 'ln', 'dd',
    'mkfifo', 'mktemp', 'tee', 'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'bzip2', 'xz',
    'install', 'rsync', 'scp', 'ssh', 'sftp', 'curl', 'wget',
    'sudo', 'su', 'doas', 'kill', 'pkill', 'killall', 'shutdown', 'reboot', 'halt', 'poweroff',
    'launchctl', 'systemctl', 'service', 'crontab', 'at', 'batch',
    'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh',
    'eval', 'exec', 'source', '.', 'xargs', 'parallel', 'env',
    'node', 'python', 'python3', 'ruby', 'perl', 'php', 'lua', 'julia',
    'npm', 'pnpm', 'yarn', 'bun', 'deno', 'pip', 'pip3', 'conda',
    'brew', 'apt', 'apt-get', 'yum', 'dnf', 'pacman',
    'cargo', 'go', 'rustc', 'make', 'cmake', 'gcc', 'cc', 'g++', 'clang',
    'java', 'javac', 'dotnet', 'mono', 'swift', 'gem', 'rake', 'gradle', 'mvn',
    'docker', 'podman', 'kubectl', 'helm', 'terraform', 'ansible',
    'vim', 'nano', 'emacs', 'code', 'open', 'pbcopy',
  ],
  robashPwshAllow: [
    'Get-Content', 'Get-ChildItem', 'Get-Item', 'Get-Location', 'Get-Date', 'Get-Process',
    'Test-Path', 'Select-String', 'Select-Object', 'Sort-Object', 'Where-Object', 'Measure-Object',
    'Group-Object', 'Compare-Object', 'Format-Table', 'Format-List', 'Format-Wide', 'Out-String',
    'Write-Output', 'ConvertTo-Json', 'git', 'Start-Sleep',
  ],
  robashPwshDeny: [
    'iex', 'Invoke-Expression', 'Invoke-Command', 'Start-Process', 'powershell', 'pwsh',
    'cmd', 'cscript', 'wscript', 'reg', 'icacls', 'Get-Credential',
    'Invoke-WebRequest', 'Invoke-RestMethod',
    'Set-Content', 'Out-File', 'Add-Content', 'Clear-Content',
    'New-Item', 'Remove-Item', 'Move-Item', 'Copy-Item', 'Rename-Item', 'Set-Item',
    'Set-ExecutionPolicy',
  ],
}

/** Verdict reason templates for the policies both shells share — one
 * production point, so the two adapters emit byte-identical strings. */
export const reasons = {
  gitConfigEnv: () => 'read-only agent: GIT_CONFIG_* environment assignments are not allowed',
  nestedTooDeeply: () => 'read-only agent: command substitution is nested too deeply',
  explicitlyDenied: (name) => `read-only agent: '${name}' is explicitly denied`,
  notOnAllowList: (name) => `read-only agent: '${name}' is not on the read-only allow list`,
  writeRedirect: (target) => `read-only agent: write redirection to '${target}' is not allowed`,
}

// Only exact options are admitted. A setting can select a supported Git
// subcommand, but cannot supply a proof for a new command or option grammar.
const globals = new Set([
  '-P', '--no-pager', '--no-optional-locks', '--bare', '--literal-pathspecs',
  '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-replace-objects',
])
const globalValues = new Set(['-C', '--git-dir', '--work-tree', '--namespace'])
const safeConfigKeys = new Set([
  'core.quotepath', 'core.abbrev', 'diff.algorithm', 'diff.renames', 'diff.renamelimit', 'diff.context', 'diff.noprefix',
  'log.date', 'log.decorate', 'log.mailmap', 'i18n.commitencoding', 'i18n.logoutputencoding',
  'grep.linenumber', 'grep.column', 'grep.patterntype', 'status.short', 'status.branch',
  'status.showuntrackedfiles', 'blame.showroot', 'blame.blankboundary', 'blame.showemail',
  'color.ui', 'color.diff', 'color.status', 'color.branch', 'color.grep', 'color.decorate', 'color.blame',
])
const colorSlots = /^color\.(?:diff|status|branch|grep|decorate|blame)\.[a-z][a-z0-9-]*$/i

const number = /^\d+$/
const word = /^(?!-).+$/s
const untracked = /^(?:no|normal|all)$/
const historyFlags = '--oneline --graph --all --branches --tags --remotes --decorate --no-decorate --no-merges --merges --first-parent --reverse --left-right --ancestry-path --full-history --follow --no-show-signature'
const diffFlags = '--patch --no-patch --stat --shortstat --numstat --name-only --name-status --summary --raw --cached --staged --no-index --check --exit-code --quiet --no-ext-diff --no-textconv --no-renames --find-renames --find-copies --color --no-color --no-prefix --minimal --word-diff --compact-summary --ignore-space-change --ignore-all-space --ignore-space-at-eol --ignore-blank-lines'
const formatValues = { '--format': word, '--pretty': word }
const historyValues = { ...formatValues, '--max-count': number, '--skip': number, '--since': word, '--until': word, '--author': word, '--committer': word, '--grep': word }
const diffValues = { '--unified': number, '--diff-filter': /^[ACDMRTUXBacdmrtuxb*]+$/ }
const diffOptional = { '--color': /^(?:always|never|auto)$/, '--word-diff': /^(?:color|plain|porcelain|none)$/ }

function grammar(long, short = '', { values = {}, optional = {}, shortValues = {}, shortOptional = {}, count = false } = {}) {
  return { long: new Set(long.split(' ').filter(Boolean)), short, values, optional, shortValues, shortOptional, count }
}
const gitGrammar = new Map(Object.entries({
  status: grammar('--short --branch --show-stash --long --porcelain --null --no-renames --untracked-files', 'sbz', { optional: { '--porcelain': /^(?:v1|v2)$/, '--untracked-files': untracked }, shortOptional: { u: untracked } }),
  log: grammar(`${historyFlags} ${diffFlags}`, 'pqw', { values: { ...historyValues, ...diffValues }, optional: diffOptional, shortValues: { n: number, U: number }, count: true }),
  show: grammar(`--oneline --no-show-signature ${diffFlags}`, 'pqw', { values: { ...formatValues, ...diffValues }, optional: diffOptional, shortValues: { U: number } }),
  diff: grammar(diffFlags, 'pqwR', { values: diffValues, optional: diffOptional, shortValues: { U: number } }),
  blame: grammar('--line-porcelain --porcelain --show-name --show-number --show-email --ignore-whitespace --root --no-progress', 'pwlsef', { shortValues: { L: /^(?:\d+)(?:,[+-]?\d+)?$/ } }),
  grep: grammar('--line-number --column --ignore-case --invert-match --count --files-with-matches --files-without-match --fixed-strings --extended-regexp --basic-regexp --cached --no-index --no-color --full-name --word-regexp --quiet', 'invlLcwFEGq', { shortValues: { e: /.+/s, A: number, B: number, C: number }, values: { '--max-count': number, '--threads': number } }),
  'ls-files': grammar('--cached --deleted --modified --others --ignored --stage --exclude-standard --full-name --error-unmatch --unmerged --deduplicate', 'cdmoiszutv', { values: formatValues }),
  'ls-tree': grammar('--name-only --name-status --object-only --long --full-name --full-tree --abbrev', 'drtzl', { values: formatValues, optional: { '--abbrev': number } }),
  'rev-parse': grammar('--show-toplevel --show-prefix --show-cdup --git-dir --absolute-git-dir --git-common-dir --is-inside-work-tree --is-bare-repository --verify --quiet --short --abbrev-ref --symbolic-full-name --show-object-format --end-of-options', 'q', { optional: { '--short': number, '--abbrev-ref': /^(?:strict|loose)$/ } }),
  describe: grammar('--tags --all --always --long --dirty --exact-match --contains --first-parent', '', { values: { '--abbrev': number, '--candidates': number, '--match': word, '--exclude': word } }),
  shortlog: grammar('--summary --numbered --email --all --no-merges', 'sne', { values: historyValues, shortValues: { n: number }, count: true }),
}))

/** Git argv policy shared by Bash and PowerShell. No Git process is spawned here. */
export function checkGitArgs(args, gitAllow) {
  if (args.length === 1 && ['--version', '--help'].includes(args[0])) return undefined
  let i = 0
  while (args[i]?.startsWith('-')) {
    const arg = args[i++]
    if (globals.has(arg)) continue
    if (arg === '-c') {
      const value = args[i++] ?? ''
      const [key] = value.split('=', 1)
      if (!value.includes('=') || !(safeConfigKeys.has(key.toLowerCase()) || colorSlots.test(key))) {
        return `read-only agent: git config key '${key}' is not allowed`
      }
      continue
    }
    if (globalValues.has(arg) && args[i] && word.test(args[i])) { i++; continue }
    if (arg.startsWith('-c=')) return `read-only agent: git config key '${arg.slice(3).split('=', 1)[0]}' is not allowed in this form`
    return `read-only agent: git flag '${arg}' is not recognized`
  }
  const subcommand = args[i++]
  if (!subcommand) return 'read-only agent: git without a subcommand is not allowed'
  if (!gitAllow.has(subcommand)) return `read-only agent: git subcommand '${subcommand}' is not on the read-only allow list`
  const spec = gitGrammar.get(subcommand)
  if (!spec) return `read-only agent: git subcommand '${subcommand}' has no supported read-only option policy`
  const deny = flag => `read-only agent: git flag '${flag}' is not allowed for ${subcommand}`
  for (; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (!arg.startsWith('-') || arg === '-') continue
    if (arg.startsWith('--')) {
      const split = arg.indexOf('=')
      const flag = split < 0 ? arg : arg.slice(0, split)
      const value = split < 0 ? undefined : arg.slice(split + 1)
      if (Object.hasOwn(spec.values, flag)) {
        if (!spec.values[flag].test(value ?? args[++i] ?? '')) return deny(flag)
      } else if (value === undefined ? !spec.long.has(flag) : !Object.hasOwn(spec.optional, flag) || !spec.optional[flag].test(value)) {
        return deny(flag)
      }
      continue
    }
    if (spec.count && /^-\d+$/.test(arg)) continue
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j]
      if (Object.hasOwn(spec.shortValues, flag)) {
        if (!spec.shortValues[flag].test(arg.slice(j + 1) || args[++i] || '')) return deny(arg)
        break
      }
      if (Object.hasOwn(spec.shortOptional, flag)) {
        if (arg.length > j + 1 && !spec.shortOptional[flag].test(arg.slice(j + 1))) return deny(arg)
        break
      }
      if (!spec.short.includes(flag)) return deny(arg)
    }
  }
  return undefined
}

/** GIT_CONFIG_* environment names smuggle `-c`-equivalent git config (pager
 * included) through the environment, so both shells refuse the assignment
 * outright. The case difference between the shells is explicit: the bash side
 * matched case-sensitively (formerly robash-guard.js:394), the pwsh side
 * case-insensitively (formerly robash-guard-pwsh.js:505). */
export function isGitConfigEnvName(name, { caseInsensitive = false } = {}) {
  return caseInsensitive ? /^GIT_CONFIG_/i.test(name) : /^GIT_CONFIG_/.test(name)
}

/** Recursion budget for nested command substitutions, shared by both
 * scanners (replaces the former `depth > 8` literals: robash-guard.js:128,265
 * and robash-guard-pwsh.js:93,107,311). */
export const MAX_SUBSTITUTION_DEPTH = 8

/** Deny when the recursion budget is exceeded; undefined otherwise. */
export function checkDepth(depth) {
  if (depth > MAX_SUBSTITUTION_DEPTH) return reasons.nestedTooDeeply()
  return undefined
}

/** Write-redirection targets that are sinks, not files, per shell. bash:
 * `/dev/null`, an fd number (>&1), or `-` (fd close >&-); pwsh: `$null`
 * (matched case-insensitively, formerly pwsh:479). pwsh fd duplication
 * (2>&1) stays classified by the adapter's tokenizer (kind 'dup') and never
 * reaches this check — see design.md Open Questions. */
export function isRedirectSink(shell, target) {
  if (shell === 'pwsh') return target.toLowerCase() === '$null'
  return target === '/dev/null' || /^\d+$/.test(target) || target === '-'
}

/** Per-command dangerous ARGUMENTS, keyed by shell: flags (exact or prefix
 * form) that turn an allow-listed read-only binary into a write or an
 * arbitrary-execution primitive, and commands whose second positional
 * argument names an output file. The bash rows moved verbatim from
 * robash-guard.js. The pwsh table is explicitly EMPTY: the pwsh argument
 * surface is not enumerated — that side relies on the deny list plus
 * fail-closed parsing (declared asymmetry, not an omission; design.md D2).
 * The corresponding verdicts are pinned in the guard tests. */
export const DANGEROUS_FLAGS = {
  bash: {
    find: {
      flags: ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprintf', '-fprint', '-fprint0', '-fls'],
    },
    sort: {
      flags: ['-o', '--output'],
      flagPrefixes: ['--output'],
      shortAttached: ['-o'],
    },
    rg: {
      // --pre/--pre-glob/--hostname-bin run an arbitrary command or an arbitrary
      // ripgrep build per file; --sort-files/--sort materialize a temp index.
      flags: ['--sort-files', '--sort'],
      flagPrefixes: ['--pre', '--hostname-bin', '--sort'],
    },
    // uniq FILE1 FILE2 writes its output to FILE2 (a guarded child gets no usable
    // stdin, so a lone argument is a read and a second argument is a write).
    uniq: {
      positionalWrite: true,
    },
    date: {
      flags: ['-s', '--set', '-f', '--file'],
      flagPrefixes: ['--set', '--file'],
    },
  },
  // Not enumerated for pwsh: the deny list and the fail-closed scanner carry
  // that side (see the table docstring above).
  pwsh: {},
}

/**
 * The shared per-executable verdict tail: deny takes precedence over allow,
 * the allow list decides WHICH binary runs, git dispatches to the git gate,
 * and DANGEROUS_FLAGS decides which ARGUMENTS turn a read-only command into
 * a write or an arbitrary-execution primitive (unifies robash-guard.js:405-434
 * with robash-guard-pwsh.js:549-554).
 * @param {object} input
 * @param {string} input.name the lookup name (pwsh: alias-expanded basename,
 *   lowercased; bash: the unquoted basename)
 * @param {string} input.rawName the pre-expansion name (the pwsh deny list
 *   matches it too; bash passes rawName === name)
 * @param {string[]} input.args resolved argument words
 * @param {{ allow: Set<string>, gitAllow: Set<string>, deny: Set<string> }} input.sets
 * @param {'bash' | 'pwsh'} input.shell
 * @returns {string | undefined} denial reason, or undefined when allowed
 */
export function gateExecutable({ name, rawName, args, sets, shell }) {
  if (sets.deny.has(rawName)) return reasons.explicitlyDenied(rawName)
  if (sets.deny.has(name)) return reasons.explicitlyDenied(name)
  if (!sets.allow.has(name)) return reasons.notOnAllowList(name)

  if (name === 'git') return checkGitArgs(args, sets.gitAllow)

  // Positional arguments are the non-flag words; only the FIRST is ever an
  // input for the commands below (a guarded child gets no usable stdin).
  const positionalArgs = args.filter((arg) => !arg.startsWith('-'))

  // Per-command dangerous flags. The allow list gate decided WHICH binary
  // runs; this table decides which of its ARGUMENTS turn a read-only command
  // into a write or an arbitrary-execution primitive. Keep it declarative: a
  // new binary joins by adding one row, not one more `if`.
  const spec = DANGEROUS_FLAGS[shell]?.[name]
  if (spec !== undefined) {
    for (const flag of args) {
      const hit =
        spec.flags?.find((entry) => entry === flag) ??
        spec.flagPrefixes?.find((prefix) => flag.startsWith(prefix)) ??
        spec.shortAttached?.find((prefix) => flag.startsWith(prefix) && flag.length > prefix.length)
      if (hit !== undefined) {
        return `read-only agent: ${name} flag '${hit}' writes a file or executes a command and is not allowed`
      }
    }
    // Commands whose trailing positional arguments name output files rather
    // than inputs: one is a read, two or more means the last one is written.
    if (spec.positionalWrite === true && positionalArgs.length > 1) {
      return `read-only agent: ${name} with more than one file argument writes a file and is not allowed`
    }
  }

  return undefined
}
