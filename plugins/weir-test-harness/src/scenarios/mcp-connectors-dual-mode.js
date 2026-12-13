// One headless boot, one real Weir preset session, two Host-managed stdio servers.
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual as equal } from 'node:util'
import { createMcpRegistry } from '../../../weir-harness/src/capabilities/mcp-registry.js'
import { openCapabilityStore } from '../../../weir-harness/src/capabilities/store/store.js'
import { readJsonl } from '../jsonl.js'
import { blockText, textChunks, toolCallChunks } from '../mock-kit.js'

const id = 'mcp-connectors-dual-mode'
const prompt = `${id}-probe`
const canary = 'it-fake-connector-token'
const eager = 'mcp__official_eager__echo'
const loader = 'mcp__official_ondemand__load_tools'
const loaded = 'mcp__official_ondemand__echo'
const resources = ['list_mcp_resources', { server: 'official_eager' }]
// Only management uses the control tool. RC1 dispatches all MCP calls,
// including both denials, directly from the mock provider's tool responses.
const steps = [
  resources,
  ['mcp_connectors_probe', { op: 'enable' }],
  [eager, { text: 'FIRST' }],
  resources,
  [loader, { tools: ['echo'] }],
  [loaded, { text: 'SECOND' }],
  ['mcp_connectors_probe', { op: 'revoke' }],
  resources,
  ['mcp_connectors_probe', { op: 'install' }],
  ['mcp_connectors_probe', { op: 'migrate' }],
  ['mcp_connectors_probe', { op: 'disable' }],
]

function decide(_options, { messages }) {
  const step = steps[messages.filter(message => message.role === 'tool').length]
  return step ? toolCallChunks(...step) : textChunks('Connectors probe complete')
}

function observe({ sessionId, system, messages }) {
  // RC1 appends system deltas in history. Ignore tools and user-facing Apply notices.
  const history = messages.filter(m => m.role === 'system').map(blockText)
  return { sessionId, connectorsPrompt: [system, ...history].join('\n').split('\n').filter(line => /official_|OFFICIAL_|mcp-resource-servers/.test(line)) }
}

async function run(ctx) {
  const home = join(ctx.IT_ROOT, 'home')
  const capabilities = join(home, 'weir', 'profiles', 'weir-it', 'capabilities')
  for (const dir of ['mcp', 'workspaces']) rmSync(join(capabilities, dir), { recursive: true, force: true })
  for (const file of ['connectors-server.jsonl', 'connectors-report.jsonl']) writeFileSync(join(ctx.IT_ROOT, 'ws', file), '')
  const registry = createMcpRegistry({ store: openCapabilityStore({ profileContext: { home, name: 'weir-it' } }) })
  const server = fileURLToPath(new URL('../mock-mcp-server.mjs', import.meta.url))
  for (const [revision, identity] of ['legacy_srv', 'official_eager'].entries()) {
    const result = await registry.register({
      identity, label: identity, owner: { kind: 'workspace', key: 'ws' },
      transport: { kind: 'stdio', ref: `mock://${identity}` },
      client: { transport: 'stdio', serverName: identity, command: process.execPath, args: [server, identity] },
      secretRefs: { env: { WEIR_IT_MCP_LOG: { ref: 'WEIR_MCP_IT_LOG' }, IT_TOKEN: { ref: 'WEIR_MCP_IT_TOKEN' } } },
    }, revision)
    if (result.status !== 'committed') throw new Error(`Cannot seed ${identity}: ${result.status}`)
  }
  // A nonempty Classic default must not leak into the fresh selection.
  const defaults = await registry.setDefaults(['legacy_srv'], 2)
  if (defaults.status !== 'committed') throw new Error(`Cannot seed MCP defaults: ${defaults.status}`)
  const path = join(capabilities, 'mcp', 'registry.json')
  const before = readFileSync(path)
  const trace = join(ctx.IT_ROOT, `trace-${id}.jsonl`)
  const env = ctx.scenarioEnv(id, trace, { WEIR_IT_MCP_CONNECTORS: '1', WEIR_IT_MCP_CANARY: canary })
  const result = await ctx.spawnHeadless(['weir-it', prompt], env)
  if (!before.equals(readFileSync(path))) throw new Error('Classic registry bytes changed during the Connectors session')
  return { scenario: id, trace, ...result }
}

function assert(run) {
  const report = readJsonl(join(run.ws, 'connectors-report.jsonl'))
  const requests = run.requests.filter(r => r.purpose === 'main' && r.sessionId)
  const [initial, denied, enabled, echo, listed, afterLoad, second, revoked, refused, installed, migrated, classic] = requests
  const [start, selected, direct, migration, rollback] = report
  const has = (r, name) => r?.tools.includes(name)
  const hidden = r => r && [eager, loader, loaded].every(name => !has(r, name))
  const guard = r => r?.lastTool.includes('MCP server access denied for official_eager')
  const log = readJsonl(join(run.ws, 'connectors-server.jsonl'))
  const trace = JSON.stringify(requests.map(r => [r.emittedNames, r.lastTool]))
  const check = run.check
  check('one live Weir session completes all phases', run.code === 0 && run.stdout.includes('Connectors probe complete')
    && requests.length === steps.length + 1 && report.length === 5 && start.preset === 'weir'
    && [...requests, ...report].every(r => r.sessionId === initial.sessionId), run.stderr.slice(0, 1000) + trace)
  check('only the two connected official servers are listed', start?.mode === 'connectors'
    && equal(start.managed, { official_eager: 'connected', official_ondemand: 'connected' }), JSON.stringify(start))
  check('no Classic mount during Connectors mode', start?.mounted === 0 && selected?.mounted === 0 && migration?.mounted === 0, JSON.stringify(start))
  check('fresh baseline accepts no servers despite the enabled Classic default', start?.source === 'builtin-baseline'
    && start.revision === 0 && equal(start.accepted, []), JSON.stringify(start))
  check('mcp_install stays visible to the primary Orchestrator in both modes', requests.every(r => has(r, 'mcp_install')), trace)
  check('first step omits official tools, instructions, resource names and catalog', hidden(initial)
    && initial.connectorsPrompt.length === 0 && has(initial, 'list_mcp_resources'), JSON.stringify(initial))
  check('Weir guard refuses resources before Apply', guard(denied), denied?.lastTool)
  check('both Apply operations succeeded and published the exact selections', enabled?.lastTool.includes('enable:applied')
    && revoked?.lastTool.includes('revoke:applied') && equal(selected?.accepted, ['official_eager', 'official_ondemand'])
    && equal(migration?.accepted, []), trace)
  check('next step exposes eager and loader but not yet loaded echo', has(enabled, eager) && has(enabled, loader) && !has(enabled, loaded), trace)
  const sections = enabled?.connectorsPrompt ?? []
  check('Apply publishes instructions, catalog and both resource names', sections.includes('OFFICIAL_EAGER_OFFICIAL_INSTRUCTIONS')
    && sections.includes('### On-demand tools from MCP server official_ondemand')
    && sections.some(line => line.includes('server argument: ["official_eager","official_ondemand"]')), JSON.stringify(sections))
  check('real eager call succeeds', echo?.lastTool.includes('RESULT server=official_eager origin=official'), echo?.lastTool)
  check('resource call succeeds while selected', listed?.lastTool.includes('mock://official_eager/sample'), listed?.lastTool)
  check('real loader adds agent-local echo on the next step', !has(listed, loaded) && has(afterLoad, loaded)
    && afterLoad.lastTool.includes(`Loaded: ${loaded}`), trace)
  check('loaded echo succeeds', second?.lastTool.includes('RESULT server=official_ondemand origin=official'), second?.lastTool)
  check('revocation hides both inherited tools and the loaded tool immediately', has(second, loaded) && hidden(revoked) && hidden(refused), trace)
  const retirement = revoked?.connectorsPrompt.filter(line => line.endsWith('no longer apply.')) ?? []
  check('revocation retires instructions, catalog and resource section', ['"official_eager"', '"official_ondemand"', 'mcp:official_ondemand:tools', 'mcp-resource-servers']
    .every(name => retirement.some(line => line.includes(name))), JSON.stringify(retirement))
  check('Weir guard refuses resource call after revoke', guard(refused), refused?.lastTool)
  const rpc = log.filter(e => e.method === 'tools/call' || e.method?.startsWith('resources/'))
    .map(e => [e.server, e.method, e.params?.arguments?.text ?? null])
  check('only admitted calls reach stdio; both denials send zero RPC', equal(rpc, [
    ['official_eager', 'tools/call', 'FIRST'], ['official_eager', 'resources/list', null], ['official_ondemand', 'tools/call', 'SECOND'],
  ]), JSON.stringify(rpc))

  const template = '${credential:WEIR_MCP_IT_TOKEN}'
  const reviewed = direct?.preview
  const target = 'mcp-server-direct_srv'
  const official = '@deepseek-ai/dsh-mcp-manager/server'
  check('direct preview returns the refs-only row without confirmation or insertion', reviewed?.status === 'preview'
    && reviewed.mcpMode === 'connectors' && reviewed.targetRowId === target && reviewed.plan[0].name === official
    && reviewed.plan[0].config.env.IT_TOKEN === template && direct.previewInserts === 0 && direct.previewQuestions === 0, JSON.stringify(direct))
  check('exact Host approval inserts the reviewed official row and probes a real stdio server', installed?.lastTool.includes('install:mounted')
    && direct?.approvals.length === 2 && direct.approvals[0].includes(reviewed.digest) && direct.result.saved === true
    && direct.inserts[0]?.id === target && direct.inserts[0].name === official && equal(direct.inserts[0].config, reviewed.plan[0].config)
    && direct.result.discovery?.toolCount === 1 && equal(direct.result.discovery.toolNamesPreview, ['echo'])
    && new Set(log.filter(e => e.server === 'direct_srv' && e.method === 'tools/list').map(e => e.pid)).size >= 2, JSON.stringify(direct))
  check('bad stdio probe automatically removes the failed row and disposes its registration', direct?.failure.status === 'probe-failed'
    && direct.failure.rolledBack === true && direct.failure.saved === false && equal(direct.removals, ['mcp-server-bad_srv'])
    && equal(direct.registered, [target]) && direct.inserts.length === 1, JSON.stringify(direct?.failure))
  check('direct installs leave the Classic registry and session selection untouched', direct?.preserved === true
    && equal(direct.acceptedAfter, []) && equal(direct.accepted, []) && direct.mounted === 0)
  const preview = migration?.preview
  const legacy = preview?.items.find(item => item.serverName === 'legacy_srv')
  const conflict = preview?.items.find(item => item.serverName === 'official_eager')
  check('preview is read-only and distinguishes the existing official name', preview?.status === 'preview' && migration.previewInserts === 0
    && legacy?.disposition === 'migratable' && legacy.redactedConfig.env.IT_TOKEN === template
    && conflict?.disposition === 'already-exists', JSON.stringify(preview))
  check('missing and stale migration digests are refused with zero writes', migration?.missingDigest?.status === 'preview-changed'
    && migration?.staleDigest?.status === 'preview-changed' && migration?.missingDigest?.saved === false
    && migration?.staleDigest?.saved === false && migration?.refusedInserts === 0, JSON.stringify({ missing: migration?.missingDigest, stale: migration?.staleDigest, inserts: migration?.refusedInserts }))
  const result = migration?.result
  check('confirmed migration copies only legacy_srv and skips the conflict', migrated?.lastTool.includes('migrate:migrated')
    && result?.status === 'migrated' && result.legacyPreserved === true && migration.reflected === 'custom'
    && result.results.some(item => item.serverName === 'legacy_srv' && item.status === 'migrated')
    && result.results.some(item => item.serverName === 'official_eager' && item.status === 'skipped-existing'), JSON.stringify(result))
  const row = migration?.inserts?.[0]
  check('editor receives one official row with credential template and no plaintext leaks', migration?.inserts?.length === 1
    && row.id === 'mcp-server-legacy_srv' && row.name === '@deepseek-ai/dsh-mcp-manager/server' && row.config.serverName === 'legacy_srv'
    && row.config.env.IT_TOKEN === template && !JSON.stringify([report, run.records, log]).includes(canary), JSON.stringify(row?.id))
  check('registry remains byte-identical across preview, execute and rollback', migration?.preserved === true && rollback?.preserved === true)
  const cutoff = rollback?.logLength
  check('no local process before disable; real stdio discovery after disable', cutoff > 0
    && log.slice(0, cutoff).every(e => e.origin === 'official' && e.server !== 'legacy_srv')
    && log.slice(cutoff).some(e => e.server === 'legacy_srv' && e.method === 'tools/list'), JSON.stringify(rollback))
  check('service disposal restores Classic mount and retains mcp_install without reboot', rollback?.mode === 'classic'
    && rollback.mounted?.includes('legacy_srv') && rollback.errors?.length === 0
    && has(classic, 'mcp_install') && classic.lastTool.includes('disable:classic'), JSON.stringify(rollback) + trace)
}

export default { id, prompt, decide, observe, run, assert }
