// Process runners for the worktree service.
//
// - gitRunner: argv-only execution of git through ctx.subprocess (no shell,
//   no interpolation). The executable resolves through the process
//   subsystem's extended resolver because a LaunchServices-started desktop
//   host has a minimal PATH (S21). Output is collected per stream with a
//   deadline.
// - shellRunner: user-configured setup / verification commands (shell
//   strings) through ctx.shell with the calling session's per-call sandbox
//   policy — the same boundary the bash tool enforces (S23 / S26 S-G).
import { check, limited } from '../process/deadline.js'
import { pathProbe } from '../process/path-probe.js'
import { homedir } from 'node:os'
import { runBounded, resolveExecutable } from '../process/index.js'
import { MANAGER_INSTALL, resolveDerivedSetup } from './pkgmgr.js'
import { operation, checkCurrent, io } from './io.js'

/** Vendor git install locations, probed when PATH resolution fails. */
function wellKnownGit(platform = process.platform) {
  const candidates = platform === 'win32'
    ? ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files (x86)\\Git\\cmd\\git.exe']
    : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git']
  return candidates
}

/**
 * Resolve git: the service resolver, then vendored locations, then the LSP
 * module's directory scan. The desktop host runs with a minimal PATH (S21),
 * and headless CLI runs pass a scrubbed environment to children, so neither
 * alone is enough.
 */
export async function resolveGit(subprocess, env = process.env, options = {}) {
  const lookup = { ...options, env, until: Math.min(options.until ?? Infinity, performance.now() + 5000) }
  const found = await resolveExecutable(subprocess, 'git', undefined, lookup)
  if (found) return found
  for (const path of wellKnownGit()) {
    if (await resolveExecutable(subprocess, path, undefined, lookup)) return path
  }
  return undefined
}

const DEFAULT_GIT_TIMEOUT_MS = 120_000

export function createGitRunner(subprocess) {
  const subscribers = { active: 0, max: 32 }
  let current
  function lookup(until, signal) {
    return limited(subscribers, until, signal, async subscriber => {
      if (!current) {
        const controller = new AbortController()
        const deadline = Math.min(until, performance.now() + 5000)
        const promise = resolveGit(subprocess, process.env, { until: deadline, signal: controller.signal })
        current = { controller, promise, count: 0, deadline }
      }
      const attempt = current
      attempt.count++
      const abort = () => {
        if (--attempt.count === 0) {
          attempt.controller.abort(subscriber.reason)
          if (current === attempt) current = undefined
        }
      }
      subscriber.addEventListener('abort', abort, { once: true })
      try {
        const path = await attempt.promise
        check(attempt.deadline, attempt.controller.signal)
        return path
      }
      finally {
        subscriber.removeEventListener('abort', abort)
        if (current === attempt) current = undefined
      }
    })
  }
  return async (argv, { cwd, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, signal }) => {
    const until = Math.min(performance.now() + timeoutMs, operation.getStore()?.until ?? Infinity)
    let executable
    try { executable = await lookup(until, signal) }
    catch (error) {
      return { code: /** @type {any} */ (error)?.code === 'TIMEOUT' ? 124 : 127, stdout: '', stderr: 'Git lookup failed', exited: false, dispatched: false }
    }
    if (!executable) return { code: 127, stdout: '', stderr: 'git executable not found', dispatched: false }
    let dispatched = false
    const [, ...args] = argv
    const { fence, beforeSpawn } = operation.getStore() ?? {}
    const mutation = args[0] === 'merge' || args[0] === 'branch' || args[0] === 'worktree' && args[1] === 'remove'
    try {
      const { stdout, stderr, exitCode, timedOut } = await runBounded({
        spawn(spec) { checkCurrent(); dispatched = true; return subprocess.spawn(spec) },
      }, {
        kind: 'git', until, signal, unref: true, cwd,
        beforeSpawn: mutation && fence ? async deadline => {
          if (beforeSpawn && args[1] !== '--abort') await beforeSpawn(deadline)
          const snapshot = await io('read', fence.directory, { lock: fence.lock, verify: true }, { until: deadline })
          if (snapshot.version !== fence.version) throw new Error('Lane ledger changed before dispatch')
        } : beforeSpawn,
        argv: [executable, '-c', 'core.quotepath=off', ...args],
        // DSH scrubs KEY names. Ignore the incomplete overlay only for our Git children.
        env: { GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
      })
      return { code: timedOut ? 124 : exitCode, stdout, stderr, timedOut, exited: !timedOut, dispatched }
    } catch (error) {
      if (!dispatched && ['CONFLICT', 'STALE_LANDABLE', 'MAIN_STAGED', 'MAIN_DIRTY_OVERLAP'].includes(error?.code)) throw error
      return { code: 125, stdout: '', stderr: 'Git command interrupted', exited: false, dispatched }
    }
  }
}

const setupPool = { active: 0, max: 8 }

/** Resolve the system manager and Node independently, before any bundle probe. */
export function createSetupResolver({ subprocess, env = process.env, home = homedir(), findExecutable, platform = process.platform, timeoutMs = 5000 }) {
  return async (manager, options = {}) => {
    if (!Object.hasOwn(MANAGER_INSTALL, manager)) throw new Error('Invalid package manager')
    const until = performance.now() + Math.min(options.timeoutMs ?? timeoutMs, timeoutMs, 5000)
    const signal = options.signal
    const find = name => findExecutable
      ? limited(setupPool, until, signal, () => findExecutable(name))
      : resolveExecutable(subprocess, name, undefined, { until, signal, platform, env })
    const [foundManager, foundNode] = await Promise.all([find(manager), find('node')])
    check(until, signal)
    const dshHome = env.DSH_HOME ?? `${home}/.dsh`
    const runtime = !(foundManager && foundNode) && ['pnpm', 'npm'].includes(manager)
      ? await pathProbe({ op: 'bundle', manager, dshHome, platform }, { until, signal }) : null
    check(until, signal)
    return resolveDerivedSetup(manager, {
      foundOnPath: name => name === 'node' ? foundNode : name === manager ? foundManager : undefined,
      listDirs: () => runtime ? [runtime] : [],
      isFile: path => runtime && path.startsWith(`${dshHome}/dsh-runtimes/${runtime}/`),
      dshHome, platform,
    })
  }
}

function display(stream) {
  const text = stream?.text ?? ''
  if (!stream?.truncated && text.length <= 65536) return text
  // Slice before joining or encoding potentially very large Host strings.
  return '[truncated]\n' + text.slice(-65536).replace(/^[\udc00-\udfff]/, '')
}

const shellPool = { active: 0, max: 16 }
export function createShellRunner(shell, sandboxPolicy) {
  if (!shell?.resolve || !shell?.execute) return null
  return async ({ command, cwd, timeoutMs, session, signal }) => {
    const until = performance.now() + timeoutMs
    let result
    try {
      result = await limited(shellPool, until, signal, async current => {
        const policy = sandboxPolicy?.resolve?.(session ? { session } : {})
        const spec = shell.resolve({
          command, workdir: cwd, signal: current, onExpiry: 'kill',
          timeoutMs: Math.ceil(until - performance.now()), stdoutMaxBytes: 128 * 1024,
          ...(policy ? { sandboxPolicy: policy } : {}),
        })
        check(until, current)
        const handle = await shell.execute(spec)
        function stop() {
          try { Promise.resolve(handle.kill?.()).catch(() => {}) } catch { /* best effort */ }
        }
        if (current.aborted || performance.now() >= until) stop()
        else current.addEventListener('abort', stop, { once: true })
        try { return await handle.result() }
        finally { current.removeEventListener('abort', stop) }
      })
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'TIMEOUT') throw new Error('Shell command unavailable or interrupted; check current status')
      return { code: 124, output: 'Shell timed out; check current status', denied: false, timedOut: true }
    }
    const denied = result.sandbox?.denied === true
    const timedOut = result.timedOut === true
    const failed = denied || timedOut || result.aborted || result.signal || !Number.isInteger(result.exitCode)
    return {
      code: failed ? result.exitCode || 1 : result.exitCode,
      output: [display(result.stdout), display(result.stderr)].filter(Boolean).join('\n'),
      denied, timedOut,
    }
  }
}
