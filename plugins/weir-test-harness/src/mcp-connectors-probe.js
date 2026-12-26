// Headless has no Connectors UI. Supply its service lifetime and editor boundary,
// but let RC1 own both clients, resource tools, prompt sections and tool loading.
import { randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { skillSelectionFor } from '../../weir-harness/src/capabilities/skill-selection-plugin.js'
import { readJsonl } from './jsonl.js'
import { IT_ROOT } from './mock-kit.js'

export const name = 'weir-it-mcp-connectors-probe'
export const inject = ['tools', 'agentPresets', 'mcpManager', 'credentials']
const servers = ['official_eager', 'official_ondemand']
const log = join(IT_ROOT, 'ws', 'connectors-server.jsonl')
const record = entry => appendFileSync(join(IT_ROOT, 'ws', 'connectors-report.jsonl'), JSON.stringify(entry) + '\n')

// Inventory is a snapshot, not a startup barrier. Only observe the fixture's default.
export async function waitForClassicDiscovery(manager, readLog, cutoff, timeoutMs = 15000) {
  const deadline = performance.now() + timeoutMs
  const timeout = Error('Classic legacy_srv timed out waiting for mounted and fresh tools/list')
  let timer
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(timeout), timeoutMs) })
  try {
    while (performance.now() < deadline) {
      const { managed } = await Promise.race([manager.list(), expired])
      if (managed.find(row => row.identity === 'legacy_srv')?.state === 'mounted'
        && readLog().slice(cutoff).some(e => e.server === 'legacy_srv' && e.method === 'tools/list')
        && performance.now() < deadline) return
      await Promise.race([new Promise(resolve => setTimeout(resolve, 25)), expired])
    }
    throw timeout
  } finally {
    clearTimeout(timer)
  }
}
export function apply(ctx, config) {
  if (process.env.WEIR_IT_MCP_CONNECTORS !== '1') return
  if (config?.scoped) return installTool(ctx)
  // Only dispose this Cordis effect on rollback, not the real global manager.
  const disable = ctx.reflect.provide('connectors', { disable: () => disable() })
  for (const server of servers) {
    ctx.mcpManager.register(server, {
      transport: 'stdio', command: process.execPath,
      args: [fileURLToPath(new URL('./mock-mcp-server.mjs', import.meta.url)), server],
      env: { WEIR_IT_MCP_LOG: log, WEIR_IT_MCP_ORIGIN: 'official' },
      toolLoading: server === 'official_eager' ? 'eager' : 'on-demand',
    })
  }
  ctx.on('agent/created', async ({ agent }) => {
    // Settle both clients before the first request so a slow connection cannot
    // masquerade as successful default-off gating.
    const pending = await ctx.mcpManager.whenSettled(AbortSignal.timeout(15000))
    if (pending.length) throw new Error(`Official MCP startup timed out: ${pending.join(', ')}`)
    await ctx.credentials.set('WEIR_MCP_IT_ORIGIN', 'official')
    await ctx.credentials.set('WEIR_MCP_IT_LOG', log)
    await ctx.credentials.set('WEIR_MCP_IT_TOKEN', process.env.WEIR_IT_MCP_CANARY)
    // RC1 already provides a Host configEditor. Scope the spy to the same
    // capabilities realm as the production rows, never writing the profile.
    const unregister = await ctx.agentPresets.register({ id: 'weir', plugins: [
      {
        id: 'capabilities', name: 'cordis:group', group: true,
        isolate: { weirMcpGate: true, weirMcpManager: true, configEditor: true },
        config: [
          { id: 'connectors-control', name: 'weir-test-harness/mcp-connectors-probe', config: { scoped: true } },
          { id: 'weir-skill-selection', name: 'weir-test-harness/skill-selection', config: {
            readPresetId: 'weir', machineId: 'weir-it-machine', includeDefaultRoots: false,
          } },
          { id: 'weir-mcp-manager', name: 'weir-harness/mcp-manager' },
        ],
      },
    ] })
    ctx.on('dispose', unregister)
    await ctx.agentPresets.select(agent, 'weir')
  })
}

function installTool(ctx) {
  const inserts = [], rows = [], removals = [], approvals = []
  const registrations = new Map()
  ctx.on('user-questions/request', async ({ questions }, next) => {
    const [card] = questions
    if (questions.length !== 1 || card.id !== 'mcp-install-confirmation' || !card.detail.includes('Target: official DSH Connectors row')) return next()
    approvals.push(card.detail)
    return { answers: [{ id: card.id, selected: ['Install MCP server'] }] }
  })
  ctx.reflect.provide('configEditor', {
    // RC1 keeps one Loader entry per inserted row; identity is what authorizes removal.
    configuration: () => rows,
    async insert(options) {
      const { serverName, ...registration } = options.config
      // Direct installs must exercise the real RC1 registration and probe. Leave
      // migration as a copy-only spy to test Classic fallback in this same boot.
      if (serverName !== 'legacy_srv') registrations.set(options.id, ctx.mcpManager.register(serverName, registration))
      const stored = structuredClone(options)
      inserts.push(stored)
      rows.push({ entry: { id: options.id, disabled: false, options: stored }, inserted: true })
    },
    async remove(entry) {
      const index = rows.findIndex(item => item.entry === entry)
      if (index < 0) throw Error('Not an inserted row')
      const { id, options } = rows[index].entry
      await registrations.get(id)?.()
      registrations.delete(id)
      inserts.splice(inserts.indexOf(options), 1)
      rows.splice(index, 1)
      removals.push(id)
    }
  })
  const registry = join(IT_ROOT, 'home', 'weir', 'profiles', 'weir-it', 'capabilities', 'mcp', 'registry.json')
  const original = readFileSync(registry)
  ctx.tools.register({
    name: 'mcp_connectors_probe', description: 'Drive session selection, migration and Connectors plugin disposal in the integration fixture.',
    parameters: { type: 'object', properties: { op: { type: 'string', enum: ['enable', 'revoke', 'install', 'migrate', 'disable'] } }, required: ['op'] },
    output: { schema: { type: 'object' }, render: ({ op }, value) => [{ type: 'text', text: `${op}:${value.status}` }] },
    async execute({ op }, exec) {
      const { agent } = exec
      const sessionId = agent.session.id
      const cwd = agent.session.header.cwd
      const selection = skillSelectionFor(agent.ctx)
      const manager = ctx.get('weirMcpManager')
      const current = selection.lifecycle.snapshotFor(sessionId)
      const entry = { op, sessionId, mode: manager.mcpMode(), mounted: manager.mounted.size,
        revision: current.revision, accepted: current.mcpServers }
      if (op === 'disable') {
        const logLength = readJsonl(log).length
        await ctx.get('connectors').disable() // emits internal/service
        await waitForClassicDiscovery(manager, () => readJsonl(log), logLength)
        record({ op, sessionId, logLength, mode: manager.mcpMode(), mounted: [...manager.mounted.keys()],
          preserved: original.equals(readFileSync(registry)), errors: manager.startErrors })
        return { status: manager.mcpMode() }
      }
      if (op === 'install') {
        const tool = ctx.tools.get('mcp_install', agent)
        const plan = {
          identity: 'direct_srv', transport: 'stdio', command: process.execPath, toolLoading: 'on-demand',
          args: [fileURLToPath(new URL('./mock-mcp-server.mjs', import.meta.url)), 'direct_srv'],
          env: { WEIR_IT_MCP_LOG: { ref: 'WEIR_MCP_IT_LOG' }, WEIR_IT_MCP_ORIGIN: { ref: 'WEIR_MCP_IT_ORIGIN' }, IT_TOKEN: { ref: 'WEIR_MCP_IT_TOKEN' } },
        }
        const preview = await tool.execute({ action: 'preview', plan }, exec)
        const previewInserts = inserts.length, previewQuestions = approvals.length
        const result = await tool.execute({ action: 'install', plan }, exec)
        const failure = await tool.execute({ action: 'install', plan: { ...plan, identity: 'bad_srv',
          args: ['-e', 'process.exit(1)'], reconnect: { enabled: false } } }, exec)
        await ctx.mcpManager.whenSettled(AbortSignal.timeout(15000))
        record({ ...entry, preview, previewInserts, previewQuestions, result, failure, approvals, inserts, removals,
          registered: [...registrations.keys()], acceptedAfter: selection.lifecycle.snapshotFor(sessionId).mcpServers,
          preserved: original.equals(readFileSync(registry)) })
        // Restore the empty editor before checking migration's own write counts.
        for (const { entry } of ctx.get('configEditor').configuration()) await ctx.get('configEditor').remove(entry)
        return { status: result.status }
      }
      if (op === 'migrate') {
        const operations = selection.mcpOperations(agent.session)
        const before = readFileSync(registry)
        const preview = await operations.preview({ action: 'migratePreview' })
        const previewInserts = inserts.length
        const untouched = before.equals(readFileSync(registry))
        // Negative live checks: missing and stale preview digests must be refused
        // with zero configuration writes before confirmed execution runs.
        const missingDigest = await operations.execute({ action: 'migrateExecute' })
        const staleDigest = await operations.execute({ action: 'migrateExecute', expectedDigest: '0'.repeat(64) })
        const refusedInserts = inserts.length
        // Confirmation binds the reviewed preview: without its digest the host
        // refuses to write. No identity allowlist here — the executor drops rows
        // outside it, which would hide the skipped-existing conflict below.
        const result = await operations.execute({ action: 'migrateExecute', expectedDigest: preview.digest })
        const after = await manager.list()
        const reflected = after.managed.find(server => server.identity === 'legacy_srv')?.source
        record({ ...entry, preview, previewInserts, missingDigest, staleDigest, refusedInserts, result, inserts, reflected,
          preserved: untouched && before.equals(readFileSync(registry)) })
        return { status: result.status }
      }
      if (op === 'enable') {
        const listing = await manager.list()
        entry.managed = Object.fromEntries(listing.managed.map(server => [server.identity, server.connectorStatus]))
        entry.source = selection.initialReport(sessionId)?.source
        entry.preset = ctx.agentPresets.composedPreset(agent.ctx)
      }
      record(entry)
      const outcome = await selection.applySelection({ sessionId, cwd, presetId: 'weir' }, {
        requestId: randomUUID(), expectedRevision: current.revision,
        selection: { skills: current.skills, mcpServers: op === 'enable' ? servers : [] }, unresolved: [],
      }, { cwd, scope: agent })
      return { status: outcome.status }
    },
  })
}
