// Generic process machinery: executable resolution, launch-shape
// adjudication, and deadline-bounded runs — one concept, three stages
// (resolve → launch shape → bounded run). The desktop app is
// a GUI process launched by LaunchServices, so its PATH is the minimal
// `/usr/bin:/bin:/usr/sbin:/sbin` — Homebrew (/opt/homebrew, /usr/local),
// nvm, cargo, go, pipx and npm-global bins are all missing, and
// ctx.subprocess.resolveExecutable() fails for them (S21). This helper
// falls back to scanning well-known installation directories so spawned
// tools resolve the same way they do in the user's shell.
//
// Windows resolves through the same helper with a different dialect: npm puts
// its global shims in `%APPDATA%\npm` (not `~/.npm-global/bin`), bare names
// carry a PATHEXT extension, and the PATH separator is `;`.
//
// No LSP-specific semantics live here: the LSP subsystem (server lifecycle,
// version probe, panel installer) and the worktree git runner are peer
// consumers. Moved verbatim out of src/lsp/child-process.js
// (subsystem-seam-hygiene, D1); npm install POLICY stays in src/lsp/.
import { CMD_UNSAFE, unwrap } from './shim.js'
import { pathProbe } from './path-probe.js'
import { check, limited } from './deadline.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Well-known bin directories scanned when the service resolver fails. */
export async function extraBinDirectories(env = process.env, platform = process.platform, options = {}) {
  const home = env.HOME ?? homedir()
  if (platform === 'win32') {
    // join() is the HOST dialect on purpose: platform selects which layout to
    // describe, not which separator to spell, so a test on any host can point
    // the seam at a real fixture directory.
    const roaming = env.APPDATA ?? join(home, 'AppData', 'Roaming')
    const localAppData = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
    return [
      // npm's own global prefix: the .cmd/.ps1 shims live directly here.
      join(roaming, 'npm'),
      // the plugin's pinned prefix (`npm --prefix <here> install -g …`):
      // POSIX puts the shims in `bin`, Windows puts them in the prefix root.
      join(home, '.npm-global'),
      join(home, '.npm-global', 'bin'),
      join(home, '.local', 'bin'),
      join(home, '.cargo', 'bin'),
      join(home, 'go', 'bin'),
      join(home, 'scoop', 'shims'),
      join(roaming, 'npm', 'node_modules', '.bin'),
      // LLVM's NSIS installer skips the "add to PATH" step in silent mode, so
      // these two are the ONLY way a winget-installed clangd resolves (D4).
      join(programFiles, 'LLVM', 'bin'),
      join(localAppData, 'Programs', 'LLVM', 'bin'),
      // WinGet portable packages expose their command aliases here (LuaLS).
      join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      // winget.exe itself lives here; a long-running GUI's PATH can predate the
      // App Installer update, so the directory scan must cover it too.
      join(localAppData, 'Microsoft', 'WindowsApps'),
    ]
  }
  const versions = await pathProbe({ op: 'nvm', home }, options)
  const nvmBins = versions.map(version => join(home, '.nvm', 'versions', 'node', version, 'bin'))
  return [
    // nvm first: its installs are user-writable (the /usr/local prefix is
    // root-owned on Homebrew-admin installs and fails with EACCES)
    ...nvmBins,
    '/opt/homebrew/bin',
    '/opt/homebrew/opt/llvm/bin',
    '/usr/local/bin',
    '/usr/local/opt/llvm/bin',
    '/opt/local/bin',
    join(home, '.npm-global', 'bin'),
    join(home, '.local', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, 'go', 'bin'),
    join(home, 'Library', 'pnpm'),
  ]
}

/**
 * User-writable npm global prefix for panel installs: `npm --prefix <dir>
 * install -g …` lands servers here instead of a possibly root-owned global
 * prefix, and this directory is already part of the extended scan.
 *
 * npm itself owns prefix creation; preparation has no write authority.
 */
export function npmGlobalPrefix(env = process.env, platform = process.platform) {
  const home = env.HOME ?? homedir()
  const prefix = platform === 'win32'
    ? join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm')
    : join(home, '.npm-global')
  return prefix
}

/**
 * Whether a command string is a filesystem path rather than a bare name.
 * A backslash is a separator on Windows only, but it is never part of a bare
 * command name on POSIX either, so one check serves both dialects.
 */
function isPathLike(command) {
  return command.includes('/') || command.includes('\\')
}

const resolutions = globalThis[Symbol.for('weir.process.lookups.v1')] ??= { active: 0, max: 16 }

/**
 * Resolve a command to an absolute executable path: the subprocess service
 * first, then the well-known directories. Returns undefined when the command
 * is nowhere to be found (callers turn that into their install hints).
 *
 * `options.platform` selects the resolution dialect and is injectable for
 * tests, mirroring `installSpecFor(entry, platform)`:
 * - PATH-LIKE ARGUMENTS are checked against the filesystem and never handed to
 *   the service resolver as a command name (`C:\bin\ls.cmd`, `C:/bin/ls`,
 *   `./ls`): on win32 that resolver searches PATH for a bare name and cannot
 *   launch a batch shim.
 * - BARE NAMES keep the service-then-scan order in both dialects, with the
 *   win32 scan probing PATHEXT.
 *
 * @param subprocess - ctx.subprocess-like service (may be absent)
 * @param command - command name or absolute path
 * @param dirs - directories to scan after the service resolver fails
 * @param options - `{ platform }`; defaults to the host platform
 */
export async function resolveExecutable(subprocess, command, dirs = undefined, options = {}) {
  const platform = options.platform ?? process.platform
  const until = Math.min(options.until ?? Infinity, performance.now() + Math.min(options.timeoutMs ?? 5000, 5000))
  const signal = options.signal
  check(until, signal)
  if (typeof command !== 'string' || !command || command.length > 8192 || command.includes('\0')) throw new Error('Command path limit')
  const direct = isPathLike(command)
  if (!direct && subprocess?.resolveExecutable) {
    const resolved = await limited(resolutions, until, signal, async current => {
      try { return await subprocess?.resolveExecutable(command, undefined, current) }
      catch (error) {
        const code = /** @type {any} */ (error)?.code
        if (code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND' || code === 'ENOENT') return undefined
        throw new Error('Command resolver unavailable')
      }
    })
    check(until, signal)
    if (resolved) return resolved
  }
  const search = direct ? [] : dirs ?? await extraBinDirectories(options.env, platform, { until, signal })
  if (!Array.isArray(search) || search.length > 160 || search.some(dir => typeof dir !== 'string' || dir.length > 8192)) throw new Error('Command directory limit')
  if (!direct && !search.length) return undefined
  const extensions = platform === 'win32' ? (options.env ?? process.env).PATHEXT : undefined
  return (await pathProbe({ op: 'executable', command, platform, dirs: search, extensions }, { until, signal })) ?? undefined
}

/**
 * Augmented PATH string for spawned children. npm/pipx-installed servers and
 * the npm installer itself are `#!/usr/bin/env node` scripts; the scrubbed
 * child environment inherits the minimal GUI PATH, so `env node` fails with
 * exit 127. Spawn specs get `env: childEnvironment()` (S21 follow-up).
 */
export async function augmentedPath(env = process.env, platform = process.platform, options = {}) {
  const separator = platform === 'win32' ? ';' : ':'
  if ((env.PATH?.length ?? 0) > 65536) throw new Error('Command PATH limit')
  const existing = (env.PATH ?? '').split(separator).filter(Boolean)
  return [...new Set([...await extraBinDirectories(env, platform, options), ...existing])].join(separator)
}

/**
 * The environment every spawned server / installer / probe gets. PATH is the
 * point of it; on Windows `SystemRoot` and `ComSpec` ride along because the
 * launch shape may hand the command to `cmd.exe`, which needs both (and the
 * scrubbed child environment otherwise has neither).
 */
export async function childEnvironment(env = process.env, platform = process.platform, options = {}) {
  const child = { PATH: await augmentedPath(env, platform, options) }
  if (platform === 'win32') {
    if (env.SystemRoot) child.SystemRoot = env.SystemRoot
    if (env.ComSpec) child.ComSpec = env.ComSpec
  }
  return child
}

/** True when a value carries nothing cmd would re-parse. */
function shellSafe(value) {
  return value.length > 0 && !CMD_UNSAFE.test(value)
}

/**
 * Arguments `subprocess.spawn` needs to actually START a resolved executable.
 *
 * POSIX needs nothing: the resolved path is directly executable. Windows has no
 * execute bit and no shebang handling in CreateProcess, so the shapes npm and
 * friends install need an interpreter in front:
 *
 * - `.cmd` / `.bat` shims are batch files — Node's spawn rejects them outright
 *   (EINVAL). `cmd.exe /c` can run one, but it RE-PARSES its command line, and
 *   cmd's quote preservation only survives the simple case: a spaced path plus
 *   a spaced argument (four quotes) or a metacharacter inside the quoted text
 *   makes it strip the quotes, reproducing `'C:\Program' is not recognized` for
 *   `C:\Program Files\nodejs\npm.cmd --prefix "C:\Users\John Smith\…"`, and
 *   letting an `&` in an argument be read as a command separator. So the shim is
 *   READ instead: its last interpreter invocation is unwrapped to
 *   `[interpreter, target, ...args]`, which spawns directly and is inert to
 *   spaces and metacharacters.
 * - A shim that cannot be unwrapped falls back to `cmd.exe /d /c` — never `/s`
 *   — and only when the resolved paths and arguments are provably free of
 *   spaces, quotes and cmd metacharacters. Otherwise it refuses loudly: failing
 *   closed beats silently mangling a path or executing an injected command.
 * - `.ps1` shims run through powershell.exe with the execution policy bypassed
 *   (the preset ships PowerShell for exactly this host).
 * Everything else (`.exe`, `.com`) launches directly.
 *
 * `platform` is injectable, mirroring `installSpecFor(entry, platform)`;
 * `binaryPath` overrides the interpreter used to unwrap a shim.
 * @param command - resolved absolute executable path
 * @param args - server arguments from the registry definition
 * @param platform - target platform (defaults to the host)
 * @param options - `{ binaryPath, readTextFile, existsFile, join, dirname }` seams for tests
 */
export async function spawnArgv(command, args = [], platform = process.platform, options = {}) {
  if (platform !== 'win32') return [command, ...args]
  if (/\.ps1$/i.test(command)) {
    return ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', command, ...args]
  }
  if (/\.(?:cmd|bat)$/i.test(command)) {
    const pair = options.readTextFile
      ? unwrap(command, options.readTextFile(command), options.existsFile, options)
      : await pathProbe({ op: 'shim', command, binaryPath: options.binaryPath ?? process.execPath }, options)
    if (pair) return [...pair, ...args]
    if (shellSafe(command) && args.every(shellSafe)) {
      // Unknown shim, but nothing here can be re-parsed: let cmd run it.
      return ['cmd.exe', '/d', '/c', command, ...args]
    }
    const subject = options.subject ?? 'lsp'
    const setting = options.setting ?? 'lspServers'
    throw new Error(
      `${subject}: cannot start '${command}' on Windows — its .cmd shim could not be unwrapped and the path or an argument contains characters cmd.exe would re-parse. ` +
        `Install the server as a plain .exe, or point ${setting} at its node entry point.`,
    )
  }
  return [command, ...args]
}

// The service runs the command; no arguments or command environment leave for a helper.
import { collect } from './run.js'
export async function runBounded(subprocess, options) {
  const { argv: [command, ...args], timeoutMs = 8000, platform = process.platform, unref = false, kind = 'probe', cwd = process.cwd(), signal } = options
  const until = options.until ?? performance.now() + timeoutMs
  let env, argv
  try {
    check(until, signal)
    argv = await spawnArgv(command, args, platform, { until, signal })
    env = { ...await childEnvironment(process.env, platform, { until, signal }), ...options.env }
    if (options.beforeSpawn) await options.beforeSpawn(until)
  } catch (error) {
    if (/** @type {any} */ (error)?.code !== 'TIMEOUT') throw error
    return { timedOut: true, exitCode: null, stdout: '', stderr: '', output: '' }
  }
  return collect(subprocess, {
    argv, cwd, env, graceMs: kind === 'git' ? 2000 : 3000,
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  }, { kind, until, unref, signal })
}
