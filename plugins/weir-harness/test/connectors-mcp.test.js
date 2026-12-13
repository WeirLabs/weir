import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storePlatformSkip } from './helpers.js'
import {
  previewConnectorsMcpInstall, executeConnectorsMcpInstall,
  CONNECTOR_INCARNATION, OFFICIAL_SERVER_ROW_NAME, collectOfficialMcpServers,
  isConnectorsModeActive, projectConnectorsMcpInventory, previewLegacyMcpMigration, executeLegacyMcpMigration,
} from '../src/capabilities/connectors-mcp.js'
import { openCapabilityStore } from '../src/capabilities/store/store.js'
import { buildListPayload } from '../src/capabilities/read-payloads.js'
import { createMcpRegistry } from '../src/capabilities/mcp-registry.js'
import { createMcpManager } from '../src/capabilities/mcp-manager.js'
import { mcpFacadeBridgeFor } from '../src/capabilities/mcp-facade-plugin.js'
import { createSkillSelectionPlugin, skillSelectionFor, inject } from '../src/capabilities/skill-selection-plugin.js'

const context = services => ({ get: name => services[name] })
const row = (id, name, config, disabled = false) => ({ entry: { disabled, options: { id, name, config } } })
const connected = name => ({ name, configured: true, status: { state: 'connected', toolCount: 3 } })
const stdio = identity => ({ identity, label: identity, owner: { kind: 'global', key: 'installation' },
  transport: { kind: 'stdio', ref: 'cmd:node' }, client: { command: 'node', transport: 'stdio', serverName: identity } })
const memoryRegistry = (...entries) => ({ read: async () => ({ kind: 'ok', servers: Object.fromEntries(entries.map(entry => [entry.identity, entry])) }) })

test('the selection row requires tools before installing its MCP registry gate', () => {
  assert.ok(inject.includes('tools'))
})

test('only the conjunction of both live services selects Connectors', () => {
  for (const connectors of [undefined, {}]) for (const mcpManager of [undefined, {}]) {
    assert.equal(isConnectorsModeActive(context({ connectors, mcpManager })), Boolean(connectors && mcpManager))
  }
  assert.equal(isConnectorsModeActive(null), false)
})

test('inventory joins live registrations, dictionary keys and disabled rows without exposing connection data', async () => {
  const statuses = ['waiting-authorization', 'waiting-credentials', 'reconnecting', 'failed', 'closed', 'connecting']
  const ctx = context({
    mcpManager: { list: () => [connected('custom'), connected('plugin'), connected('dict'),
      ...statuses.map(state => ({ name: state, status: { state, lastError: 'Authorization: Bearer private-token' } }))] },
    configEditor: { insert() { assert.fail() }, configuration: () => [
      row('mcp-server-custom', OFFICIAL_SERVER_ROW_NAME, { serverName: 'custom', transport: 'stdio', env: { TOKEN: 'private-env' } }),
      row('off', OFFICIAL_SERVER_ROW_NAME, { serverName: 'off', transport: 'streamable-http', oauth: { secret: 'private-oauth' } }, true),
      row('mcp-manager', '@deepseek-ai/dsh-mcp-manager', { servers: { dict: { transport: 'stdio' }, dormant: { enabled: false } } }),
    ] },
  })
  const servers = collectOfficialMcpServers(ctx)
  assert.equal(servers.get('off').rowDisabled, true)
  assert.equal(servers.get('off').oauth, true)
  assert.equal(servers.get('custom').rowId, 'mcp-server-custom')
  const listRows = () => ['unmanaged', 'plugin', 'weir-mcp-leftover'].map(id => ({ id, name: '@deepseek-ai/dsh-mcp-client', config: { serverName: id } }))
  const registry = memoryRegistry(stdio('dict'), stdio('local'), stdio('invalid.name'))
  const listing = await projectConnectorsMcpInventory({ ctx, registry, listRows })
  assert.equal(listing.mcpMode, 'connectors')
  const byName = Object.fromEntries(listing.managed.map(server => [server.identity, server]))
  assert.deepEqual([byName.custom.source, byName.plugin.source, byName.dict.source], ['custom', 'connector', 'config'])
  assert.equal(byName.plugin.state, 'mounted')
  assert.equal(byName.plugin.discovery.toolCount, 3)
  assert.equal(byName.off.state, 'disabled')
  assert.equal(byName.dormant.connectorStatus, 'disabled')
  assert.deepEqual(statuses.map(name => byName[name].state), ['degraded', 'degraded', 'connecting', 'degraded', 'degraded', 'connecting'])
  assert.ok(listing.managed.every(item => item.readOnly && !item.defaultEnabled && item.incarnation === CONNECTOR_INCARNATION))
  assert.deepEqual(listing.unmanaged, [{ serverName: 'unmanaged', readOnly: true, state: 'unmanaged' }])
  assert.deepEqual(listing.legacyMigration, { count: 3, migratableCount: 1, alreadyExistsCount: 1, manualRequiredCount: 1 })
  const payload = await buildListPayload({ inventory: async () => ({}), provider: { list: async () => ({}) }, mcpManager: { list: () => listing } }, {})
  assert.equal(payload.mcpMode, 'connectors')
  assert.deepEqual(payload.mcpLegacyMigration, listing.legacyMigration)
  assert.doesNotMatch(JSON.stringify([listing, [...servers]]), /private-/)
  assert.equal((await projectConnectorsMcpInventory({ ctx, registry: memoryRegistry() })).legacyMigration, null)
})

test('migration refuses sensitive literal arguments, unsupported interpolation and sensitive URL prefixes', async () => {
  const args = ['--url=https://private-user@example.com', 'https://example.com/?k=private-query',
    'wss://example.com/#private-hash', '${credential:OK}:${credential:invalid-name}', '${env:private-env}']
  const unsafe = args.map((arg, i) => {
    const entry = stdio(`unsafe${i}`)
    entry.client.args = ['--port=8080', arg]
    return entry
  })
  const web = { identity: 'web', client: { transport: 'streamable-http' },
    secretRefs: { url: { ref: 'ENDPOINT', prefix: 'https://private-user@example.com/' } } }
  const safe = stdio('safe')
  safe.client.args = ['--port=8080', '--tokens=${credential:ONE}:${credential:_TWO2}']
  const writes = []
  const services = { registry: memoryRegistry(...unsafe, web, safe), configEditor: { insert: row => writes.push(row) } }
  const preview = await previewLegacyMcpMigration(services)
  assert.deepEqual(preview.items.slice(0, -1).map(item => [item.disposition, item.reason]), [
    ...args.map(() => ['manual-required', 'sensitive-arg-requires-manual-setup']),
    ['manual-required', 'sensitive-url-requires-manual-setup'],
  ])
  await executeLegacyMcpMigration({ ...services, expectedDigest: preview.digest })
  assert.deepEqual(writes.map(row => row.config.args), [safe.client.args])
  assert.doesNotMatch(JSON.stringify([preview, writes]), /private-/)
})

// A legacy row can only cross into official config when every plain argument is
// safe on its own: no secret literal, no secret-named assignment and no value
// behind a standalone secret flag.
test('migration refuses plaintext secret arguments and unterminated placeholders', async () => {
  const secrets = [['--password=private-pass'], ['--token', 'private-token'], ['--api-key', 'private-key'],
    ['--header=Bearer private-bearer'], ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwcml2YXRlIn0.c2lnbmF0dXJl'],
    ['--endpoint=${credential:PRIVATE'], ['client_secret=private-client']]
  const legacy = secrets.map((args, index) => {
    const entry = stdio(`plain${index}`)
    entry.client.args = ['--host=localhost', ...args]
    return entry
  })
  const safe = stdio('safe-args')
  safe.client.args = ['--port=8080', 'FOO=bar', '-y', '--stdio', '@example/mcp']
  const writes = []
  const services = { registry: memoryRegistry(...legacy, safe), configEditor: { insert: row => writes.push(row) } }
  const preview = await previewLegacyMcpMigration(services)
  assert.deepEqual(preview.items.map(item => [item.disposition, item.reason ?? null]), [
    ...secrets.map(() => ['manual-required', 'sensitive-arg-requires-manual-setup']), ['migratable', null],
  ])
  assert.equal(preview.summary.manualRequired, secrets.length)
  const executed = await executeLegacyMcpMigration({ ...services, expectedDigest: preview.digest })
  assert.equal(executed.status, 'migrated')
  assert.deepEqual(writes.map(row => row.config.args), [safe.client.args])
  assert.doesNotMatch(JSON.stringify([preview, writes]), /private-/)
})

test('inventory masks literal configuration secrets without treating credential templates as secrets', () => {
  const ctx = context({
    mcpManager: { list: () => [{ name: 'web', status: { state: 'failed', lastError: 'private-value ${credential:TOKEN}' } }] },
    configEditor: { configuration: () => [row('web', OFFICIAL_SERVER_ROW_NAME, { serverName: 'web',
      env: { KEY: 'private-value' }, headers: { Token: '${credential:TOKEN}' } })] },
  })
  assert.equal(collectOfficialMcpServers(ctx).get('web').statusDetail, '[redacted] ${credential:TOKEN}')
})

test('legacy sensitive URLs are staged and invalid argument references never write', async () => {
  const invalid = { ...stdio('bad'), secretRefs: { args: { 3: { ref: 'MISSING' } } } }
  const url = 'https://example.org/mcp?token=private-query'
  const remote = { identity: 'web', client: { transport: 'streamable-http', url, env: {} } }
  const registry = memoryRegistry(invalid, remote, { identity: 'missing', client: { transport: 'streamable-http' } })
  const writes = [], staged = []
  const services = { registry, configEditor: { insert: item => writes.push(item) }, credentials: { set: (key, value) => staged.push([key, value]) } }
  const preview = await previewLegacyMcpMigration(services)
  assert.equal(preview.summary.manualRequired, 2)
  assert.equal(preview.items[1].redactedConfig.url, '[redacted]')
  const executed = await executeLegacyMcpMigration({ ...services, expectedDigest: preview.digest })
  assert.equal(executed.status, 'migrated')
  assert.equal(executed.legacyPreserved, true)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].config.url, '${credential:' + staged[0][0] + '}')
  assert.equal(staged[0][1], url)
  assert.doesNotMatch(JSON.stringify([preview, writes]), /private-query/)
})

test('migration translates refs without resolving them, stages legacy values only at execution and leaves registry bytes unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weir-migration-'))
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const registry = createMcpRegistry({ store })
  const local = stdio('local')
  Object.assign(local.client, { command: 'node', args: ['server.js', ''], cwd: '/srv', env: { OLD: 'private-env' },
    serverName: 'custom', toolCallTimeoutMs: 2500, maxInstructionBytes: 1024, failOnStartupError: true, reconnect: { enabled: false } })
  local.deferLoading = true
  local.secretRefs = { args: { 1: { ref: 'ARG', prefix: '--token=' } }, env: { KEY: { ref: 'WEIR_MCP_KEY' } } }
  const remote = { ...stdio('remote'), client: { transport: 'streamable-http', headers: { Legacy: 'private-header' } },
    secretRefs: { url: { ref: 'ENDPOINT' }, headers: { Authorization: { prefix: 'Bearer ', ref: 'TOKEN' } } } }
  const entries = [local, remote, stdio('occupied'), stdio('existing'), stdio('malformed')]
  delete entries.at(-1).client.command
  for (const [index, entry] of entries.entries()) assert.equal((await registry.register(entry, index)).status, 'committed')
  const bytes = () => readFileSync(join(root, 'mcp', 'registry.json'))
  const before = bytes(), original = await registry.read()
  const writes = [], staged = new Map()
  const services = { registry, mcpManager: { list: () => [connected('existing')] },
    configEditor: { configuration: () => [row('mcp-server-occupied', 'another-plugin', {})], insert: async row => { writes.push(row) } },
    credentials: { set: async (key, value) => staged.set(key, value) } }
  const preview = await previewLegacyMcpMigration(services)
  assert.deepEqual(preview.summary, { total: 5, migratable: 2, alreadyExists: 2, manualRequired: 1 })
  assert.equal(preview.items[0].redactedConfig.env.OLD, '[redacted]')
  assert.equal(preview.items[0].redactedConfig.args[1], '--token=${credential:ARG}')
  assert.deepEqual(new Set(preview.items[0].credentialRefs), new Set(['ARG', 'WEIR_MCP_KEY']))
  assert.equal(preview.items[1].hasLegacyPlaintext, true)
  assert.equal(writes.length + staged.size, 0)
  assert.equal((await previewLegacyMcpMigration({ ...services, credentials: null })).summary.manualRequired, 3)
  const outcome = await executeLegacyMcpMigration({ ...services, expectedDigest: preview.digest })
  assert.deepEqual(outcome.results.map(item => item.status), ['migrated', 'migrated', 'skipped-existing', 'skipped-existing'])
  assert.equal(outcome.status, 'migrated')
  assert.equal(outcome.saved, true)
  assert.equal(outcome.legacyPreserved, true)
  assert.doesNotMatch(JSON.stringify([preview, writes, outcome]), /private-/)
  assert.equal(staged.size, 2)
  assert.equal(writes.length, 2)
  const [first, second] = writes
  assert.equal(first.name, OFFICIAL_SERVER_ROW_NAME)
  assert.equal(first.id, 'mcp-server-custom')
  const stagedValue = template => staged.get(/^\$\{credential:(WEIR_MIGRATED_MCP_\w+)\}$/.exec(template)[1])
  assert.equal(stagedValue(first.config.env.OLD), 'private-env')
  assert.equal(stagedValue(second.config.headers.Legacy), 'private-header')
  assert.deepEqual(first.config, { command: 'node', transport: 'stdio', serverName: 'custom', args: ['server.js', '--token=${credential:ARG}'],
    env: { OLD: first.config.env.OLD, KEY: '${credential:WEIR_MCP_KEY}' }, cwd: '/srv', reconnect: { enabled: false }, toolCallTimeoutMs: 2500, toolLoading: 'on-demand' })
  assert.deepEqual(second.config, { transport: 'streamable-http', serverName: 'remote', url: '${credential:ENDPOINT}',
    headers: { Legacy: second.config.headers.Legacy, Authorization: 'Bearer ${credential:TOKEN}' } })
  assert.deepEqual(bytes(), before)
  assert.deepEqual(await registry.read(), original)
})

test('confirmation binds all reviewed rows and writes only selected migratable identities', async () => {
  const first = stdio('first'), second = stdio('second')
  first.client.env = { TOKEN: 'private-env' }
  const writes = [], staged = []
  const services = { registry: memoryRegistry(first, second, stdio('existing'), stdio('bad.name')),
    mcpManager: { list: () => [connected('existing')] }, credentials: { set: key => staged.push(key) },
    configEditor: { insert: row => writes.push(row.config.serverName) } }
  const { digest } = await previewLegacyMcpMigration(services)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal((await previewLegacyMcpMigration(services)).digest, digest)
  const confirm = () => executeLegacyMcpMigration({ ...services, expectedDigest: digest, identities: ['first', 'existing', 'bad.name'] })
  second.client.command = 'different'
  assert.deepEqual(await confirm(), { status: 'preview-changed', saved: false, results: [], legacyPreserved: true,
    summary: { migrated: 0, failed: 0, skippedExisting: 0 },
    error: { code: 'preview-changed', message: 'Migration requires a current preview digest; review a fresh preview before confirming.' } })
  assert.equal(writes.length + staged.length, 0)
  second.client.command = 'node'
  assert.deepEqual((await confirm()).results.map(item => item.identity), ['first'])
  assert.deepEqual(writes, ['first'])
  assert.equal(staged.length, 1)
})

// A confirmation without a reviewed digest is not a confirmation: it never
// reaches a credential or configEditor write.
test('execution refuses a missing or stale preview digest without writing', async () => {
  const writes = [], staged = []
  const services = { registry: memoryRegistry(stdio('one'), stdio('two')),
    credentials: { set: (key, value) => staged.push([key, value]) }, configEditor: { insert: row => writes.push(row) } }
  const { digest } = await previewLegacyMcpMigration(services)
  const refused = { status: 'preview-changed', saved: false, results: [], legacyPreserved: true,
    summary: { migrated: 0, failed: 0, skippedExisting: 0 },
    error: { code: 'preview-changed', message: 'Migration requires a current preview digest; review a fresh preview before confirming.' } }
  assert.deepEqual(await executeLegacyMcpMigration(services), refused)
  assert.deepEqual(await executeLegacyMcpMigration({ ...services, expectedDigest: 'a'.repeat(64) }), refused)
  assert.deepEqual(await executeLegacyMcpMigration({ ...services, expectedDigest: 'stale' }), refused)
  assert.equal(writes.length + staged.length, 0)
  assert.equal((await executeLegacyMcpMigration({ ...services, expectedDigest: digest })).status, 'migrated')
  assert.equal(writes.length, 2)
})

test('execution rechecks conflicts between items, respects allowlist and does not echo editor errors', async () => {
  const registry = memoryRegistry(...['one', 'two', 'three', 'four'].map(stdio))
  const inserts = []
  const services = { registry, mcpManager: { list: () => inserts.length ? [connected('two')] : [] },
    configEditor: { configuration: () => [], insert: async row => {
      inserts.push(row.config.serverName)
      if (inserts.length > 1) throw Error('private-error')
    } } }
  assert.equal((await previewLegacyMcpMigration({ registry })).summary.manualRequired, 4)
  const { digest } = await previewLegacyMcpMigration(services)
  const result = await executeLegacyMcpMigration({ ...services, expectedDigest: digest, identities: ['one', 'two', 'four'] })
  assert.deepEqual(inserts, ['one', 'four'])
  assert.deepEqual(result.results.map(item => item.status), ['migrated', 'skipped-existing', 'failed'])
  assert.doesNotMatch(JSON.stringify(result), /private-error/)
  assert.equal(result.status, 'partial')
  assert.equal(result.saved, true)
  assert.equal(result.legacyPreserved, true)
  assert.deepEqual(result.summary, { migrated: 1, failed: 1, skippedExisting: 1 })
})

test('execution reports nothing-to-migrate and failed statuses instead of guesses', async () => {
  const empty = { registry: memoryRegistry() }
  const nothing = await executeLegacyMcpMigration({ ...empty, expectedDigest: (await previewLegacyMcpMigration(empty)).digest })
  assert.deepEqual(nothing, { status: 'nothing-to-migrate', saved: false, results: [], legacyPreserved: true,
    summary: { migrated: 0, failed: 0, skippedExisting: 0 } })
  const registry = memoryRegistry(stdio('one'), stdio('two'))
  const configEditor = { configuration: () => [], insert: async () => { throw Error('private-error') } }
  const failing = { registry, configEditor }
  const allFailed = await executeLegacyMcpMigration({ ...failing, expectedDigest: (await previewLegacyMcpMigration(failing)).digest })
  assert.equal(allFailed.status, 'failed')
  assert.equal(allFailed.saved, false)
  assert.equal(allFailed.legacyPreserved, true)
  assert.deepEqual(allFailed.summary, { migrated: 0, failed: 2, skippedExisting: 0 })
  assert.doesNotMatch(JSON.stringify(allFailed), /private-error/)
})

test('mode changes unmount exact Classic bridges and resume original registrations only once', async t => {
  const registry = memoryRegistry(stdio('local'), stdio('other'))
  const services = { mcpManager: { list: () => [connected('official')] } }
  const listeners = new Map(), events = [], calls = []
  const ctx = { ...context(services), on: (event, listener) => listeners.set(event, listener), emit: event => events.push(event),
    reflect: { provide: (name, face) => { services[name] = face } } }
  const mounted = new Map()
  const mount = {
    mounted, sweepResidue: async () => [],
    async mount({ identity, generation, beforeCreate, readback }) {
      calls.push(`+${identity}`)
      const groupId = `weir-mcp-${identity}`
      beforeCreate({ groupId })
      mcpFacadeBridgeFor(groupId).onRegister(`mcp__${identity}__echo`)
      await readback()
      mounted.set(identity, { generation, groupId })
      return { status: 'mounted' }
    },
    async unmount(identity) {
      calls.push(`-${identity}`)
      mounted.delete(identity)
      return { status: 'cleaned' }
    },
  }
  const dispose = createMcpManager({ registry, mount, processAdapter: { prepare: client => ({ client }) } })(ctx)
  const face = services.weirMcpManager
  t.after(async () => { await face.pauseForConnectors(); dispose() })
  await face.start()
  assert.equal(face.publicNames.size, 2)
  assert.deepEqual(await face.executeMigration(), { status: 'unsupported', saved: false, results: [],
    summary: { migrated: 0, skippedExisting: 0, failed: 0 }, legacyPreserved: true })
  assert.equal((await face.list()).mcpMode, 'classic')
  services.connectors = {}
  await listeners.get('plugin-manager/changed')()
  assert.equal(face.mcpMode(), 'connectors')
  assert.equal((await face.executeMigration({ expectedDigest: 'stale' })).status, 'preview-changed')
  assert.equal(face.publicNames.size + mounted.size, 0)
  assert.ok(!mcpFacadeBridgeFor('weir-mcp-local'))
  assert.deepEqual(await face.start(), { mounted: 0, skipped: 'connectors-mode' })
  assert.deepEqual((await face.list()).managed.map(item => item.identity), ['official'])
  delete services.connectors
  await listeners.get('internal/service')('connectors')
  assert.equal(mounted.size, 2)
  await listeners.get('plugin-manager/changed')()
  await listeners.get('plugin-manager/changed')()
  assert.equal(face.publicNames.size, 2)
  assert.deepEqual(calls, ['+local', '+other', '-local', '-other', '+local', '+other'])
  assert.deepEqual(events, ['tools/change', 'tools/change'])
})

test('Connectors lists warn while Classic shutdown fails and retry until it succeeds', async t => {
  const services = { mcpManager: { list: () => [] } }
  const ctx = { ...context(services), reflect: { provide: (name, face) => { services[name] = face } } }
  const mounted = new Map()
  let attempts = 0
  const mount = { mounted, sweepResidue: async () => [], async unmount(id) {
    if (++attempts < 3) return { status: 'cleanup-unknown' }
    mounted.delete(id)
    return { status: 'cleaned' }
  } }
  t.after(createMcpManager({ registry: memoryRegistry(), mount })(ctx))
  const face = services.weirMcpManager
  await face.start()
  mounted.set('legacy', { generation: 1 })
  services.connectors = {}
  for (let i = 1; i <= 2; i++) {
    const listing = await face.list()
    assert.equal(listing.warnings[0]?.code, 'classic-shutdown-incomplete')
    assert.equal(attempts, i)
    assert.equal(mounted.size, 1)
  }
  assert.deepEqual((await face.list()).warnings, [])
  assert.equal(mounted.size, 0)
  assert.equal(attempts, 3)
})

async function selectionFixture() {
  const home = mkdtempSync(join(tmpdir(), 'weir-connectors-'))
  const profileContext = { home, name: 'it' }
  const store = openCapabilityStore({ profileContext })
  const registry = createMcpRegistry({ store })
  await registry.register(stdio('local'), 0)
  await registry.setDefault('local', true, 1)
  const inserts = [], events = []
  let command
  const services = { profileContext, connectors: {}, mcpManager: { list: () => [connected('official')] },
    configEditor: { configuration: () => [row('off', OFFICIAL_SERVER_ROW_NAME, { serverName: 'off' }, true)], insert: async item => inserts.push(item) },
    commands: { register: entry => { command = entry } } }
  const ctx = { ...context(services), skills: { registerProvider: create => create({ invalidate() {} }) },
    effect: fn => fn(), on() {}, emit: event => events.push(event) }
  const empty = async () => ({ complete: true, candidates: [] })
  createSkillSelectionPlugin({ inventory: empty, office: empty })(ctx, { machineId: 'test', dshHome: home })
  const face = skillSelectionFor(ctx)
  const call = async (verb, spec) => {
    const agent = { id: 'session', session: { id: 'session', header: { cwd: home } } }
    const result = await command.handler({ agent, rawInput: `${verb} ${JSON.stringify(spec)}` })
    return JSON.parse(result.text)
  }
  const initial = async (id, workspaceKey) => {
    await face.provider.list({ cwd: home, scope: { session: { id, workspaceKey } } })
    return face.lifecycle.snapshotFor(id)
  }
  return { call, initial, registry, services, inserts, events, face, store, home }
}

test('new sessions default to none; workspace and Apply use live official bindings even for disabled rows', { skip: storePlatformSkip }, async () => {
  const { initial, services, face, store, home, events } = await selectionFixture()
  assert.deepEqual((await initial('fresh')).mcpServers, [])
  await store.commit({ kind: 'defaults', workspaceKey: 'workspace' }, 0, () => ({ skills: [], mcpServers: ['official', 'off', 'local'], unresolvedRefs: [] }))
  const saved = await initial('saved', 'workspace')
  assert.deepEqual(saved.mcpServers, ['official', 'off'])
  assert.deepEqual(saved.mcpIncarnations, { official: CONNECTOR_INCARNATION, off: CONNECTOR_INCARNATION })
  assert.equal(face.initialReport('saved').missing[0].ref, 'local')
  const apply = id => face.applySelection({ sessionId: 'fresh', cwd: home, presetId: 'weir' },
    { requestId: `apply-${id}`, expectedRevision: 0, selection: { skills: [], mcpServers: [id] }, unresolved: [] })
  assert.equal((await apply('local')).reason, 'unregistered-mcp')
  events.length = 0
  assert.equal((await apply('official')).status, 'applied')
  assert.deepEqual(face.lifecycle.snapshotFor('fresh').mcpIncarnations, { official: CONNECTOR_INCARNATION })
  assert.ok(events.includes('tools/change'))
  delete services.connectors
  assert.deepEqual((await initial('classic')).mcpServers, ['local'])
})

test('portable presets bind only official names, export logical labels and never create connections', { skip: storePlatformSkip }, async () => {
  const { call, inserts, services } = await selectionFixture()
  const target = { scope: 'global', presetId: 'shared' }
  const document = { version: 1, ...target, name: 'Shared', selection: { skills: [], unresolvedRefs: [],
    mcpServers: [{ identity: 'official', label: 'Foreign' }, { identity: 'local', label: 'Classic' }] } }
  const original = await call('preset-import', { scope: 'global', document })
  assert.deepEqual(original.bound, { mcpServers: 1, unresolvedRefs: 1 })
  assert.equal(original.unresolved[0].configureAction, 'dsh-connectors')
  assert.deepEqual((await call('preset-load', target)).document.selection.mcpServers, ['official'])
  const packed = await call('preset-export', target)
  assert.deepEqual(packed.document.selection.mcpServers, [{ identity: 'official', label: 'official' }])
  const imported = await call('preset-import', { scope: 'global', presetId: 'copy', name: 'Copy', document: packed.document })
  assert.deepEqual(imported.bound, { mcpServers: 1, unresolvedRefs: 1 })
  services.mcpManager.list = () => []
  assert.equal(imported.unresolved[0].configureAction, 'dsh-connectors')
  assert.equal(Object.hasOwn(packed.document.selection.unresolvedRefs[0], 'configureAction'), false)
  const preview = await call('preset-import', { scope: 'global', document: packed.document, dryRun: true })
  assert.deepEqual(preview.unresolved.map(entry => entry.configureAction), ['dsh-connectors', 'dsh-connectors'])
  const { selection } = (await call('preset-load', target)).document
  assert.deepEqual(selection.mcpServers, [])
  assert.deepEqual(selection.unresolvedRefs.map(entry => entry.configureAction), ['dsh-connectors', 'dsh-connectors'])
  await call('preset-save', { scope: 'global', name: 'Resaved', from: 'draft', ...selection })
  const resaved = await call('preset-export', { scope: 'global', presetId: 'resaved' })
  assert.equal(resaved.document.selection.unresolvedRefs.length, 2)
  assert.ok(resaved.document.selection.unresolvedRefs.every(ref => !Object.hasOwn(ref, 'configureAction')))
  delete services.connectors
  const classic = await call('preset-load', target)
  assert.equal(classic.document.selection.unresolvedRefs.find(item => item.ref.identity === 'official')?.configureAction, 'weir-mcp')
  assert.equal(inserts.length, 0)
})

test('Connectors mutation face refuses Classic actions and rechecks owner before migration writes', { skip: storePlatformSkip }, async () => {
  const { face, inserts, registry } = await selectionFixture()
  const before = await registry.read()
  let stale = false
  const operations = face.mcpOperations({ id: 'a' }, { assertOwner(phase) {
    if (stale && phase === 'migrate-insert') throw Object.assign(Error('changed'), { code: 'owner-changed' })
  } })
  for (const action of ['preview', 'add', 'edit', 'remove', 'restart', 'setDefault', 'test', 'recover']) {
    assert.equal((await operations.execute({ action })).error.code, 'connectors-mode-active')
  }
  assert.equal((await operations.executeBatch({})).status, 'unsupported')
  const preview = await operations.preview({ action: 'migratePreview' })
  assert.equal(preview.summary.migratable, 1)
  assert.equal((await operations.execute({ action: 'migrateExecute', expectedDigest: 'stale' })).status, 'preview-changed')
  assert.equal(inserts.length, 0)
  stale = true
  const changed = await operations.execute({ action: 'migrateExecute', expectedDigest: preview.digest })
  assert.equal(changed.results[0].reason, 'owner-changed')
  assert.equal(changed.status, 'failed')
  assert.equal(changed.legacyPreserved, true)
  assert.equal(inserts.length, 0)
  stale = false
  const done = await operations.execute({ action: 'migrateExecute', expectedDigest: preview.digest })
  assert.equal(done.results[0].status, 'migrated')
  assert.equal(done.status, 'migrated')
  assert.equal(inserts.length, 1)
  assert.deepEqual(await registry.read(), before)
})

test('direct HTTP preview binds the exact official row and only accepts credential templates', async () => {
  const config = { identity: 'docs', serverName: 'web', transport: 'streamable-http', toolLoading: 'eager',
    url: { ref: 'ENDPOINT' }, headers: { Authorization: { ref: 'TOKEN', prefix: 'Bearer ' } },
    toolCallTimeoutMs: 4000, reconnect: { enabled: false } }
  const preview = overrides => previewConnectorsMcpInstall({ config: { ...config, ...overrides },
    mcpManager: { list: () => [], probe: assert.fail }, configEditor: { configuration: () => [], insert: assert.fail, remove: assert.fail } })
  const result = await preview()
  assert.equal(result.status, 'preview')
  assert.equal(result.targetRowId, 'mcp-server-web')
  assert.deepEqual(result.capabilities, { configEditor: true, configRemove: true, probe: true })
  assert.deepEqual(result.plan[0].config, { serverName: 'web', transport: 'streamable-http', toolLoading: 'eager',
    url: '${credential:ENDPOINT}', headers: { Authorization: 'Bearer ${credential:TOKEN}' },
    toolCallTimeoutMs: 4000, reconnect: { enabled: false } })
  assert.equal(result.digest, (await preview()).digest)
  assert.notEqual(result.digest, (await preview({ toolLoading: 'on-demand' })).digest)
  for (const override of [{ toolLoading: 'bad' }, { url: 'https://example.org/${bad' }, { url: 'https://example.org/?token=secret' },
    { headers: { key: { ref: 'KEY', prefix: '${broken' } } }]) {
    const invalid = await preview(override)
    assert.equal(invalid.status, 'validation-failed')
    assert.equal(invalid.error.code, 'invalid-config')
  }
})

test('Connectors execution rechecks ownership, live conflict and rollback support before insertion', async () => {
  const events = []
  const config = { identity: 'docs', command: 'node', transport: 'stdio' }
  const configEditor = { insert: () => events.push('insert'), remove: () => events.push('remove'), configuration: () => [] }
  const mcpManager = { list: () => [], probe: () => events.push('probe') }
  const services = { config, configEditor, mcpManager }
  const result = await executeConnectorsMcpInstall({ ...services, assertOwner(phase) {
    events.push(phase)
    mcpManager.list = () => [connected('docs')]
  } })
  assert.equal(result.status, 'conflict')
  mcpManager.list = () => []
  assert.equal((await executeConnectorsMcpInstall({ ...services, assertOwner() { throw Error('changed') } })).status, 'owner-changed')
  delete configEditor.remove
  assert.equal((await executeConnectorsMcpInstall(services)).status, 'unsupported')
  assert.deepEqual(events, ['connectors-install-insert'])
})

test('Connectors probe discovery is bounded and a thrown probe removes only the inserted Loader entry', async () => {
  const audits = [], rows = [row('other', 'other', {})]
  const services = {
    config: { identity: 'docs', command: 'node', transport: 'stdio' },
    audit: (_, type, data) => audits.push({ type, data }),
    configEditor: { configuration: () => rows, insert(options) { rows.push({ entry: { options } }) },
      remove(entry) { assert.equal(entry, rows[1].entry); rows.pop() } },
    mcpManager: { list: () => [], probe() { throw new Error('Bearer private-value') } },
  }
  const failure = await executeConnectorsMcpInstall(services)
  assert.equal(failure.status, 'probe-failed')
  assert.equal(failure.rolledBack, true)
  assert.equal(rows.length, 1)
  const toolNames = Array.from({ length: 21 }, (_, i) => `tool${i}`)
  services.mcpManager.probe = () => ({ ok: true, toolNames })
  const success = await executeConnectorsMcpInstall(services)
  assert.equal(success.incarnation, CONNECTOR_INCARNATION)
  assert.deepEqual(success.discovery, { toolCount: 21, toolNamesPreview: toolNames.slice(0, 20), truncated: true })
  assert.deepEqual(audits.map(a => a.data.status), ['probe-failed', 'mounted'])
  assert.doesNotMatch(JSON.stringify([failure, audits]), /private-value/)
})
