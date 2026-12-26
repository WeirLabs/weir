// Weir LSP service manager: profile-level admin endpoints backing the
// settings-panel management UI (per-family status + one-click install over
// the community catalog). Plain ESM, ctx-only; `connection`/`subprocess`
// resolve through ctx.get so the module mounts harmlessly in compositions
// without them (headless).
import { buildRegistry, displayInstallCommand, installSpecFor, languageIdsForFamily, serverForPlatform } from './registry.js'
import { npmGlobalPrefix, resolveExecutable as extendedResolveExecutable, runBounded, spawnArgv } from '../process/index.js'
import { adminRoutes, jsonResponse, wireAdmin } from '../shared/http-json.js'

const name = 'weir-lsp-admin'
const inject = []
const DEFAULT_INSTALL_TIMEOUT_MS = 600_000
const VERSION_PROBE_TIMEOUT_MS = 8_000

export function errorResponse(message, status = 400) {
  return jsonResponse({ ok: false, error: { code: `weir-lsp/${status === 400 ? 'invalid' : 'internal'}`, message } }, status)
}

/** Accept only lines that plausibly carry a version (stack traces and
 *  paths from servers without --version support are dropped). */
export function looksLikeVersion(line) {
  if (typeof line !== 'string') return false
  if (line.length === 0 || line.length > 80) return false
  if (!/\d/.test(line)) return false
  if (line.includes('node_modules')) return false
  if (/:[0-9]+$/.test(line)) return false
  if (line.startsWith('at ') || line.startsWith('Error') || line.includes('throw new Error')) return false
  return true
}

// The process helper owns the execution deadline. Keep admission until the
// child and both pipes settle, even if the caller has already left.
const active = { probe: 0, install: 0 }
function adminProcess(subprocess, kind, signal) {
  return { spawn(spec) {
    signal?.throwIfAborted()
    if (active[kind] >= 8) throw new Error('LSP management busy')
    const child = subprocess.spawn(spec)
    active[kind]++
    let stopped = false
    const streams = [child.stdout, child.stderr].filter(Boolean)
    const listeners = []
    let drainTimer
    // Allow a short tail after successful exit; on failure, only drain errors.
    function boundDrain() {
      clearTimeout(drainTimer)
      drainTimer = setTimeout(() => {
        if (!stopped) return stop()
        for (const stream of streams) {
          if (!stream.readableEnded) stream.destroy()
        }
      }, stopped ? 250 : 1000)
      drainTimer.unref()
    }
    function stopCollecting() {
      signal?.removeEventListener('abort', stop)
      for (const [stream, listener] of listeners.splice(0)) stream.off('data', listener)
    }
    let rejectStop
    const cancelled = new Promise((_, reject) => { rejectStop = reject })
    function interrupt(error) {
      if (stopped) return
      stopped = true
      stopCollecting()
      rejectStop(error)
      boundDrain()
    }
    function stop() {
      if (stopped) return
      interrupt(new Error('LSP command interrupted; check current status'))
      try { Promise.resolve(child.terminate?.()).catch(() => {}) } catch { /* best effort */ }
    }
    // DSH can settle done at its drain deadline while raw pipes still carry data.
    const pipes = streams.map(stream => new Promise(resolve => {
      function finish() {
        stream.off('end', finish)
        stream.off('close', finish)
        stream.off('error', stop)
        if (!stream.readableEnded) stop()
        resolve(undefined)
      }
      stream.on('error', stop)
      stream.once('end', finish)
      stream.once('close', finish)
      if (stream.readableEnded || stream.closed) setImmediate(finish).unref()
    }))
    const exit = Promise.resolve(child.done).then(result => {
      if (!stopped) boundDrain()
      return result
    }, interrupt)
    // Reject launch failures immediately; the admission slot still covers cleanup.
    const done = Promise.all([exit, ...pipes]).then(([result]) => {
      clearTimeout(drainTimer)
      active[kind]--
      stopCollecting()
      return result
    })
    if (!stopped) signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted || streams.length !== 2) stop()
    let bytes = 256 * 1024, chunks = 4096
    function output(stream) {
      return stream && { on(event, listener) {
        if (stopped) return
        function consume(chunk) {
          bytes -= typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
          if (bytes < 0 || --chunks < 0) return stop()
          listener(chunk)
        }
        listeners.push([stream, consume])
        stream.on(event, consume)
      } }
    }
    return { stdout: output(child.stdout), stderr: output(child.stderr), done: Promise.race([done, cancelled]), terminate: stop }
  } }
}
/** First plausible version line of `<executable> <versionArgs>` within the timeout. */
export async function probeVersion(subprocess, executable, args = ['--version'], timeoutMs = VERSION_PROBE_TIMEOUT_MS, signal = undefined) {
  if (!Array.isArray(args) || args.length === 0) return null
  // unref: false — this settle is pinned to restore the host Timeout count
  // synchronously (lsp-admin-probe.test.js); a fired unref'd timer lingers
  // in getActiveResourcesInfo past the settle microtask (Node 24).
  const { output, timedOut } = await runBounded(adminProcess(subprocess, 'probe', signal), { argv: spawnArgv(executable, args), timeoutMs, unref: false })
  if (timedOut) return null
  const first = output.split('\n').map((line) => line.trim()).find(looksLikeVersion)
  return first ?? null
}

/**
 * Per-family status rows over the community catalog. `options.platform`
 * (default: the host) resolves each family's platform row first, so every
 * displayed value — command, version probe, install command, hint — belongs to
 * the platform being reported (D2/D5).
 */
export async function lspStatusFor(registry, subprocess, options = {}) {
  const probeTimeoutMs = options.probeTimeoutMs ?? VERSION_PROBE_TIMEOUT_MS
  const dirs = options.dirs ?? undefined
  const platform = options.platform ?? process.platform
  const servers = []
  for (const [family, entry] of Object.entries(registry)) {
    options.signal?.throwIfAborted()
    const resolved = serverForPlatform(entry, platform)
    let installed = false
    let version = null
    try {
      const executable = await extendedResolveExecutable(subprocess, resolved.command, dirs)
      options.signal?.throwIfAborted()
      installed = Boolean(executable)
      if (executable) {
        try {
          version = await probeVersion(subprocess, executable, resolved.versionArgs ?? ['--version'], probeTimeoutMs, options.signal)
        } catch {
          version = null
        }
      }
    } catch {
      // unresolvable command = not installed
    }
    options.signal?.throwIfAborted()
    let installerAvailable = false
    const installerSpec = installSpecFor(resolved, platform)
    if (installerSpec) {
      try {
        installerAvailable = Boolean(await extendedResolveExecutable(subprocess, installerSpec.command, dirs))
      } catch {
        installerAvailable = false
      }
    }
    servers.push({
      family,
      languageIds: languageIdsForFamily(family),
      command: resolved.command,
      installed,
      version,
      installCommand: displayInstallCommand(resolved, platform),
      installHint: resolved.installHint ?? '',
      installerAvailable,
    })
  }
  return servers
}

/**
 * Run one family's install command: argv-only (no shell), output captured,
 * bounded by a timeout. Resolves `{ output, exitCode, timedOut }`; throws a
 * structured Error for unknown families, missing installers, or a missing
 * installer binary. `dirs` overrides the extra bin-directory scan (tests);
 * `platform` selects the family's platform row and its install spec (D2).
 */
export async function runInstall(registry, subprocess, family, timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS, dirs = undefined, platform = process.platform, signal = undefined) {
  const entry = registry[family]
  if (!entry) throw new Error(`lsp: unknown language family '${family}'`)
  const resolved = serverForPlatform(entry, platform)
  const spec = installSpecFor(resolved, platform)
  if (!spec) throw new Error(`lsp: no installer for '${family}' on this platform — ${resolved.installHint ?? 'see the install hint'}`)
  const executable = await extendedResolveExecutable(subprocess, spec.command, dirs).catch(() => undefined)
  signal?.throwIfAborted()
  if (!executable) throw new Error(`lsp: installer '${spec.command}' not found on PATH — install it first`)
  // npm installs pin a user-writable prefix: the resolved npm may belong to
  // a root-owned global prefix (/usr/local — EACCES on install).
  // The installer is resolved the same way servers are, so it can be a `.cmd`
  // shim too: it goes through the same launch shape (unwrapped, or cmd without
  // /s) instead of being handed to CreateProcess raw.
  const prefixArgs = spec.command === 'npm' && !(spec.args ?? []).includes('--prefix')
    ? ['--prefix', npmGlobalPrefix(), ...(spec.args ?? [])]
    : (spec.args ?? [])
  // unref: true — an install promise nothing awaits must not pin the host
  // event loop for the whole deadline window (the doc :64 contract).
  const { output, exitCode, timedOut } = await runBounded(adminProcess(subprocess, 'install', signal), { argv: spawnArgv(executable, prefixArgs), timeoutMs, unref: true })
  return { output: output.length > 8000 ? '[truncated]\n' + output.slice(-7988) : output, exitCode, timedOut }
}

/**
 * Register the LSP management endpoints on a context carrying
 * `connection`/`subprocess` (direct properties from an injected scope, or
 * resolved through ctx.get). Wired from the settings row via
 * ctx.inject(['connection', 'subprocess'], ...) — ctx.get alone does not
 * resolve these services from the settings row's scope (verified live).
 * @param options.registry - function returning the live server registry
 *   (built-in catalog merged with user `lspServers`); defaults to the
 *   community catalog.
 */
export function registerLspAdminEndpoints(ctx, options = {}) {
  const connection = ctx.connection ?? ctx.get?.('connection')
  const subprocess = ctx.subprocess ?? ctx.get?.('subprocess')
  if (!connection?.fetch?.register || !subprocess) {
    ctx.logger?.warn?.('weir-lsp-admin: connection/subprocess unavailable — LSP management endpoints not registered')
    return () => {}
  }
  // The catalog is platform-scoped: an absent provider builds the registry for
  // the running host (rows resolved), never the raw unresolved DEFAULT_SERVERS.
  const registryProvider = typeof options.registry === 'function' ? options.registry : () => buildRegistry()
  const installTimeoutMs = options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS
  const dirs = options.dirs ?? undefined
  const routes = adminRoutes(connection, 'weir-lsp')
  routes.post('/api/weir-lsp/status', async (_, signal) => {
    try {
      const servers = await lspStatusFor(registryProvider(), subprocess, { dirs, signal })
      return jsonResponse({ ok: true, value: { servers } })
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error), 500)
    }
  }, 120_000)
  routes.post('/api/weir-lsp/install', async (body, signal) => {
    if (typeof body?.family !== 'string') return errorResponse('body needs { family }')
    try {
      const result = await runInstall(registryProvider(), subprocess, body.family, installTimeoutMs, dirs, process.platform, signal)
      return jsonResponse({ ok: true, value: result })
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error), 400)
    }
  }, installTimeoutMs + 1000)
  return routes.close
}

/**
 * Wire the LSP management endpoints from a profile-level row that cannot add
 * package subpaths (S19: new exports need an app restart). The row calls this
 * once with a live servers getter; service resolution goes through ctx.inject
 * (S20: ctx.get does not see these services from a profile-row scope), so
 * nothing registers when the connection/subprocess pair is absent. The
 * registry stays live: user `lspServers` merge over the built-in catalog at
 * call time. Returns an idempotent disposer.
 */
export function wireLspAdmin(ctx, getServers) {
  return wireAdmin(ctx, ['connection', 'subprocess'], scope => registerLspAdminEndpoints(scope, {
    registry: () => buildRegistry(getServers()),
  }))
}

const apply = (ctx, config = {}) => {
  return registerLspAdminEndpoints(ctx, config)
}

export { name, inject, apply }
