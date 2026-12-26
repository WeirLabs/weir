// Weir LSP integration: on-demand semantic tools via a self-built minimal
// LSP client. `lsp.enabled` is the capability MASTER SWITCH: off → no `lsp`
// tool, no `/lsp` command, no panel switch, nothing registered; on → the
// capability surface is available and every session starts with LSP OFF,
// toggleable per session at any time through the `/lsp` command (session
// panel) or the `lsp` tool (model). Per-session state folds durably through
// the `weirLsp` session projection and restores on agent creation. Plain
// ESM, ctx-only.
import { createLspManager, LSP_DEFAULTS } from './manager.js'
import { buildRegistry } from './registry.js'
import { resolveExecutable as extendedResolveExecutable } from '../process/index.js'
import { createLspTools } from './tools.js'
import { includeConditionalTools } from '../shared/conditional-tools.js'
import { liveProjection } from '../shared/session-state.js'

const name = 'weir-lsp'
const inject = ['tools', 'subprocess', 'fs']

/** Projection key of the per-session durable LSP state. */
export const LSP_PROJECTION_KEY = 'weirLsp'

/**
 * Hand-rolled stateSchema for the session projection. The registry's cold
 * read calls `stateSchema.parse(row.val)`; vendored schemastery schemas have
 * no `.parse` (only the ~standard interface), so provide a minimal shim.
 */
const lspStateSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object' || typeof value.enabled !== 'boolean') {
      throw new Error('weirLsp: bad projection state')
    }
    return value
  },
}

/**
 * Pure fold: the durable per-session LSP state is the last accepted toggle
 * recorded in the session log (tool calls by the model, command runs by the
 * user through the session panel). Unrelated events pass through; malformed
 * payloads are ignored.
 */
export function foldLspState(state, event) {
  if (event?.type === 'tool/call' && event.data?.name === 'lsp') {
    try {
      const args = JSON.parse(event.data.arguments ?? '{}')
      if (typeof args?.enabled === 'boolean') return { enabled: args.enabled }
    } catch {
      // malformed arguments JSON: ignore the event
    }
  }
  if (event?.type === 'command/run' && event.data?.name === 'lsp') {
    const arg = String(event.data.args ?? '').trim().toLowerCase()
    if (arg === 'on') return { enabled: true }
    if (arg === 'off') return { enabled: false }
  }
  return state
}

const apply = (ctx, config = {}) => {
  // Settings overlay wins over the row config; the settings service is
  // re-resolved and read at every evaluation so volatile commits propagate
  // live (the service recomputes sections from the mutated config).
  const settingsSection = () => ctx.get?.('weirSettings')?.get('lsp')
  const option = (key, fallback) => {
    const value = settingsSection()?.[key]
    return value === undefined ? fallback : value
  }
  const gate = () => {
    const enabled = settingsSection()?.enabled ?? config.enabled
    return enabled === true
  }

  let closed = false
  const capacity = new Set()
  const reads = new Set()
  let manager = null
  /** Per-session enable state: agentId → { disposers: Function[] } */
  const enabled = new Map()
  /** Every agent this module has seen: agentId → agent (restore sync). */
  const seen = new Map()
  const retired = new WeakSet()
  /** Capability surface disposers while the gate is on. */
  let surface = null

  function ensureManager() {
    if (manager) return manager
    manager = createLspManager({
      capacity,
      reads,
      subprocess: ctx.subprocess,
      fs: ctx.fs,
      // `config.platform` is the test seam: the registry resolves the running
      // host's rows unless a caller pins the platform (D2 — consumers below
      // only ever see flat, already-resolved entries).
      registry: buildRegistry(option('servers', config.servers), config.platform ?? process.platform),
      // config.extraBinDirs overrides the extended-resolution scan dirs
      // (hermetic tests; power users with exotic install locations)
      resolveExecutable: (command) => extendedResolveExecutable(ctx.subprocess, command, config.extraBinDirs),
      options: {
        idleMs: option('idleMs', config.idleMs ?? LSP_DEFAULTS.idleMs),
        requestTimeoutMs: option('requestTimeoutMs', config.requestTimeoutMs ?? LSP_DEFAULTS.requestTimeoutMs),
        diagnosticsWaitMs: option('diagnosticsWaitMs', config.diagnosticsWaitMs ?? LSP_DEFAULTS.diagnosticsWaitMs),
      },
    })
    return manager
  }

  // Invoke synchronously to revoke access, but never depend on a host disposer settling.
  function cleanup(dispose) {
    try {
      const result = typeof dispose === 'function' ? dispose() : dispose
      Promise.resolve(result).then(handle => handle?.dispose?.()).catch(() => {})
    } catch { /* keep revoking the other registrations */ }
  }

  function enableFor(agent) {
    if (enabled.has(agent.id)) return
    ensureManager()
    const lifetime = new AbortController()
    const included = includeConditionalTools(
      ctx,
      createLspTools({ manager, ctx, agent }).map(tool => ({
        ...tool,
        execute(args, exec) {
          const signal = exec.signal ? AbortSignal.any([exec.signal, lifetime.signal]) : lifetime.signal
          return tool.execute(args, { ...exec, signal })
        },
      })),
      (stepAgent) => stepAgent === agent && enabled.has(agent.id),
      { tools: agent.ctx.tools },
    )
    enabled.set(agent.id, { agent, disposers: [() => lifetime.abort(new Error('lsp: closed')), () => included.dispose()] })
  }

  async function disableFor(agent) {
    const entry = enabled.get(agent.id)
    if (entry?.agent !== agent) return
    enabled.delete(agent.id)
    const release = manager?.releaseSession(agent.id)
    entry.disposers.forEach(cleanup)
    await release
  }

  /** Restore the session's folded state into this agent (cold resume sync). */
  function syncAgent(agent) {
    const projections = ctx.get?.('sessionProjections')
    const state = liveProjection(projections, agent.session, LSP_PROJECTION_KEY)
    if (surface && state?.enabled === true) enableFor(agent)
  }

  /** Shared toggle for both control channels. Returns a result record. */
  async function toggleSession(agent, on) {
    if (retired.has(agent) || (seen.has(agent.id) && seen.get(agent.id) !== agent)) throw new Error('lsp: closed')
    if (on) {
      enableFor(agent)
    } else {
      await disableFor(agent)
    }
    return {
      kind: 'success',
      text: `LSP semantic tools ${on ? 'enabled' : 'disabled'} for this session${on ? ' (servers start lazily on first use)' : ''}.`,
    }
  }

  function setupSurface() {
    if (surface) return
    const disposers = []
    const live = () => !closed && surface?.disposers === disposers
    const projections = ctx.get?.('sessionProjections')
    if (projections) {
      const registration = projections.register({
        key: LSP_PROJECTION_KEY,
        stateVersion: 1,
        stateSchema: lspStateSchema,
        init: () => ({ enabled: false }),
        apply: foldLspState,
        // Client-visible wire: only wired units reach the browser-side
        // projection store (the panel switch reads the host-folded state).
        wire: {
          viewSchema: lspStateSchema,
          view: (state) => state,
        },
      })
      registration?.catch?.(() => {})
      disposers.push(registration)
    }
    disposers.push(
      ctx.tools.register({
        name: 'lsp',
        description: `Toggle LSP semantic tools for THIS session (lsp_diagnostics, lsp_definition, lsp_references, lsp_symbols, lsp_rename). Off by default — enable when you want language-server answers (definitions, references, symbols, diagnostics, renames) for the current workspace; disable to remove the tools and shut the servers down. Language servers must be installed separately; a missing server reports an install hint on first use.`,
        parameters: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: 'true to enable the LSP tool set, false to disable it.' },
          },
          required: ['enabled'],
        },
        output: {
          schema: { type: 'object' },
          render: (_args, value) => [{ type: 'text', text: `LSP semantic tools ${value.enabled ? 'enabled' : 'disabled'} for this session${value.enabled ? ' (servers start lazily on first use)' : ''}.` }],
        },
        async execute(args, exec) {
          if (!live()) throw new Error('lsp: closed')
          const agent = exec.agent
          if (!agent) throw new Error('lsp: requires an owning agent session')
          if (args.enabled !== true && args.enabled !== false) throw new Error('lsp: enabled must be a boolean')
          await toggleSession(agent, args.enabled)
          return { enabled: args.enabled }
        },
      }),
    )
    const commands = ctx.get?.('commands')
    if (commands) {
      disposers.push(
        commands.register({
          name: 'lsp',
          description: 'Toggle LSP semantic tools for this session (on/off).',
          handler: async (invocation) => {
            if (!live()) return { kind: 'error', text: 'lsp: closed' }
            const agent = invocation?.agent
            if (!agent) return { kind: 'error', text: 'lsp: requires an owning agent session' }
            const arg = String(invocation.rawInput ?? '').trim().toLowerCase()
            if (arg === 'on') return toggleSession(agent, true)
            if (arg === 'off') return toggleSession(agent, false)
            return { kind: 'error', text: 'Usage: /lsp on|off' }
          },
        }),
      )
    }
    surface = { disposers }
  }

  async function teardownSurface() {
    // Snapshot everything first: a gate flip back on mid-teardown must not
    // dispose the fresh surface or its manager.
    const current = surface
    surface = null
    const previousManager = manager
    manager = null
    const previous = [...enabled.values()]
    enabled.clear()
    const stopping = previousManager?.dispose()
    for (const entry of previous) entry.disposers.forEach(cleanup)
    current?.disposers.forEach(cleanup)
    await stopping
  }

  /** Re-evaluate the gate and (de)register the surface accordingly. */
  function applyGate() {
    if (closed) return
    if (gate()) {
      setupSurface()
      for (const agent of seen.values()) syncAgent(agent)
    } else {
      cleanup(teardownSurface())
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    if (closed || retired.has(agent)) return
    const previous = seen.get(agent.id) ?? enabled.get(agent.id)?.agent
    if (previous && previous !== agent) {
      retired.add(previous)
      cleanup(disableFor(previous))
    }
    seen.set(agent.id, agent)
    syncAgent(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    retired.add(agent)
    if (seen.get(agent.id) === agent) seen.delete(agent.id)
    cleanup(disableFor(agent))
  })

  // Live gate + tuning: volatile settings commits re-register the surface
  // and merge new tuning values into the running manager in place.
  const settings = ctx.get?.('weirSettings')
  const offSettings = settings?.onChange?.(() => {
    applyGate()
    if (surface && manager) {
      const next = {
        idleMs: option('idleMs', config.idleMs),
        requestTimeoutMs: option('requestTimeoutMs', config.requestTimeoutMs),
        diagnosticsWaitMs: option('diagnosticsWaitMs', config.diagnosticsWaitMs),
      }
      manager.setOptions(Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)))
      manager.setRegistry(buildRegistry(option('servers', config.servers), config.platform ?? process.platform))
    }
  })
  applyGate()

  return () => {
    closed = true
    cleanup(offSettings)
    seen.clear()
    return teardownSurface()
  }
}

export { name, inject, apply }
