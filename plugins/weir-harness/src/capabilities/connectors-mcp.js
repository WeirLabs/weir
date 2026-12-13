import { createHash, randomUUID } from 'node:crypto'
import { normalizeMcpServer, MCP_REDACTED, parseMcpDocument, fingerprintMcpEntry, assertMcpPlanSize } from './mcp-config.js'
import { collectMcpCredentialRefs } from './mcp-credentials.js'
import { markMcpConfigProjection, sanitizeMcpConfigText, sanitizeMcpText, sanitizeMcpPayload, mcpDiagnostic } from './mcp-diagnostics.js'
import { AUDIT_TYPES } from '../shared/audit.js'
import { partitionMcpInventory } from './mcp-inventory.js'

export const CONNECTOR_INCARNATION = 'dsh-connectors'
export const OFFICIAL_SERVER_ROW_NAME = '@deepseek-ai/dsh-mcp-manager/server'

const credentialTemplate = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/

export function isConnectorsModeActive(ctx) {
  return Boolean(ctx?.get?.('connectors') && ctx?.get?.('mcpManager'))
}

// RC1's configured flag includes plugin registrations. Only the manager's
// servers dictionary identifies config entries; disabled rows never register.
function officialInventory({ mcpManager, configEditor }) {
  const live = new Map((mcpManager?.list?.() ?? []).map(view => [view.name, view]))
  const rows = new Map(), configured = new Map(), rowIds = new Set()
  for (const { entry } of configEditor?.configuration?.() ?? []) {
    const { id = entry.id, name, config } = entry.options ?? {}
    if (entry.id) rowIds.add(entry.id)
    rowIds.add(id)
    if (name === OFFICIAL_SERVER_ROW_NAME && typeof config?.serverName === 'string' && config.serverName) {
      rows.set(config.serverName, { id, config, disabled: entry.disabled === true })
    } else if (name === '@deepseek-ai/dsh-mcp-manager' || id === 'mcp-manager') {
      for (const [key, value] of Object.entries(config?.servers ?? {})) configured.set(key, value)
    }
  }
  const servers = new Map()
  for (const name of new Set([...live.keys(), ...rows.keys(), ...configured.keys()])) {
    const view = live.get(name), row = rows.get(name)
    const config = row?.config ?? configured.get(name)
    const disabled = row?.disabled ?? (config?.enabled === false)
    const status = disabled ? { state: 'disabled' } : view?.status ?? { state: 'failed' }
    const detail = status.lastError ?? status.reason
    const secrets = [...Object.values(config?.env ?? {}), ...Object.values(config?.headers ?? {})]
      .filter(value => typeof value === 'string' && !credentialTemplate.test(value))
    const statusDetail = typeof detail === 'string' ? sanitizeMcpText(detail, secrets).slice(0, 1024) : null
    // Never pass through raw configuration, OAuth URLs or cleanup diagnostics.
    const toolCount = Number.isSafeInteger(status.toolCount) ? status.toolCount : null
    servers.set(name, {
      name, source: row ? 'custom' : configured.has(name) ? 'config' : 'connector',
      transport: ['stdio', 'streamable-http'].includes(config?.transport) ? config.transport : 'unknown',
      rowId: row?.id ?? null, rowDisabled: disabled,
      status: { state: status.state, ...(toolCount !== null ? { toolCount } : {}),
        ...(statusDetail ? { [status.lastError ? 'lastError' : 'reason']: statusDetail } : {}) },
      toolCount, statusDetail, oauth: Boolean(config?.oauth || view?.authorization),
    })
  }
  return { servers, rowIds }
}

export function collectOfficialMcpServers(ctx) {
  return officialInventory({ mcpManager: ctx.get('mcpManager'), configEditor: ctx.get('configEditor') }).servers
}

const stateOf = { connected: 'mounted', disabled: 'disabled', connecting: 'connecting', reconnecting: 'connecting' }

export async function projectConnectorsMcpInventory({ ctx, registry, listRows = () => [], isResidue = () => false,
  groupPrefix = 'weir-mcp-', ownership, credentials = ctx.get('credentials') }) {
  const services = { registry, mcpManager: ctx.get('mcpManager'), configEditor: ctx.get('configEditor'), credentials }
  const inventory = officialInventory(services)
  const { servers } = inventory
  const managed = [...servers.values()].map(({ name, transport, source, status, statusDetail, toolCount }) => ({
    identity: name, label: name, serverName: name, transport, source,
    incarnation: CONNECTOR_INCARNATION, generation: null, defaultEnabled: false,
    state: stateOf[status.state] ?? 'degraded', connectorStatus: status.state, statusDetail,
    statusSource: CONNECTOR_INCARNATION, managedBy: CONNECTOR_INCARNATION, readOnly: true,
    discovery: { toolCount, toolNamesPreview: [], truncated: false },
  }))
  const { unmanaged } = partitionMcpInventory(listRows(), new Map(), {}, { isResidue, groupPrefix, ownership })
  // A broken backup must not take down the active official inventory.
  const warnings = []
  const plan = await migrationPlan(services, inventory).catch(() => null)
  if (!plan) warnings.push({ code: 'legacy-registry-unavailable' })
  const summary = plan?.summary
  return {
    mcpMode: 'connectors', managed, unmanaged: unmanaged.filter(row => !servers.has(row.serverName)),
    registryRevision: 0, warnings, capabilities: { migration: plan?.available ?? false },
    legacyMigration: summary?.total ? {
      count: summary.total, migratableCount: summary.migratable,
      alreadyExistsCount: summary.alreadyExists, manualRequiredCount: summary.manualRequired,
    } : null,
  }
}

const template = ({ ref, prefix = '' }) => `${prefix}\${credential:${ref}}`
const conflict = ({ servers, rowIds }, item) => servers.has(item.serverName) || rowIds.has(item.targetRowId)
// Only a complete credential placeholder may reach official config verbatim.
// Everything else that is recognizable as a secret — an unterminated or
// malformed `${`, a Bearer/JWT/authorization literal, a secret-named
// assignment, or the value of a standalone secret flag — stays manual setup.
const unsafePlaceholder = /\$\{(?!credential:[A-Za-z_][A-Za-z0-9_]*\})/
const secretLiteral = /\bBearer\s+\S|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|\b(?:proxy-)?authorization\s*:\s*\S/i
const secretNames = 'api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|token|password|passwd|secret|client[-_]?secret'
const secretFlag = new RegExp(`^--?(?:${secretNames})$`, 'i')
const secretAssignment = new RegExp(`(?:^|[^A-Za-z0-9])-*(?:${secretNames})\\s*=`, 'i')
const sensitiveArg = (arg, previous) => {
  if (sanitizeMcpConfigText(arg) !== arg || unsafePlaceholder.test(arg) || secretLiteral.test(arg)) return true
  const assignment = secretAssignment.exec(arg)
  if (assignment && !credentialTemplate.test(arg.slice(assignment.index + assignment[0].length))) return true
  return typeof previous === 'string' && secretFlag.test(previous) && !credentialTemplate.test(arg)
}

// Use the same validation and secret classification as the UI. The private
// staging list is never attached to a preview or serialized into a profile.
function translate(raw, serverName, transport) {
  if (!['stdio', 'streamable-http'].includes(transport)) throw new TypeError('transport')
  const input = { ...raw.client, serverName, transport }
  // Classic HTTP edits can leave an empty stdio env map in the registry.
  if (transport === 'streamable-http' && input.env && !Object.keys(input.env).length) delete input.env
  const normalized = normalizeMcpServer({ identity: raw.identity, client: input, secretRefs: raw.secretRefs })
  return compileRow(normalized, input.url, raw.deferLoading === true ? 'on-demand' : undefined)
}

function compileRow({ entry, secretValues }, url, toolLoading) {
  const { client, secretRefs = {} } = entry
  const { serverName, transport } = client
  const config = { serverName, transport }
  const staged = []
  const field = (kind, key, fallback) => {
    const reference = kind === 'url' ? secretRefs.url : secretRefs[kind]?.[key]
    if (reference) return template(reference)
    const literal = kind === 'url' ? secretValues?.url : secretValues?.[kind]?.[key]
    if (!literal) return fallback
    if (literal.action === 'keep') return ''
    if (literal.action !== 'replace') throw new TypeError('unsupported secret action')
    staged.push({ kind, key, value: literal.value, prefix: literal.prefix })
    return MCP_REDACTED
  }
  const dictionary = kind => Object.fromEntries(Object.keys({ ...secretValues?.[kind], ...secretRefs[kind] })
    .map(key => [key, field(kind, key, '')]))
  if (transport === 'stdio') {
    const badIndex = Object.keys(secretRefs.args ?? {}).some(key => !Object.hasOwn(client.args, key) || !/^\d+$/.test(key))
    if (secretRefs.url || secretRefs.headers || badIndex) throw new TypeError('unsupported references')
    config.command = client.command
    config.args = client.args.map((arg, index) => {
      if (secretRefs.args?.[index] || secretValues?.args?.[index]) return field('args', index, arg)
      if (sensitiveArg(arg, client.args[index - 1])) {
        throw Object.assign(new TypeError('sensitive or unsupported argument'), { migrationReason: 'sensitive-arg-requires-manual-setup' })
      }
      return arg
    })
    config.env = dictionary('env')
    if (client.cwd) config.cwd = client.cwd
  } else {
    if (secretRefs.args || secretRefs.env) throw new TypeError('unsupported references')
    config.url = field('url', null, url)
    if (!config.url) throw new TypeError('missing URL')
    if (!credentialTemplate.test(config.url) && (unsafePlaceholder.test(config.url) || sanitizeMcpConfigText(config.url) !== config.url)) {
      throw Object.assign(new TypeError('sensitive URL'), { migrationReason: 'sensitive-url-requires-manual-setup' })
    }
    config.headers = dictionary('headers')
  }
  if (client.toolCallTimeoutMs !== undefined) config.toolCallTimeoutMs = client.toolCallTimeoutMs
  if (client.reconnect !== undefined) config.reconnect = client.reconnect
  if (toolLoading !== undefined) config.toolLoading = toolLoading
  return { config, staged, credentialRefs: collectMcpCredentialRefs(entry) }
}

async function migrationPlan(services, inventory = officialInventory(services)) {
  const { registry, configEditor, credentials } = services
  const record = await registry.read()
  const available = typeof configEditor?.insert === 'function'
  const items = [], pending = new Map()
  const summary = { total: 0, migratable: 0, alreadyExists: 0, manualRequired: 0 }
  for (const entry of Object.values(record.kind === 'ok' ? record.servers : {})) {
    const { identity, label = identity, client } = entry ?? {}
    const serverName = client?.serverName ?? identity
    const transport = client?.transport ?? entry?.transport?.kind
    const item = { identity, label, serverName, targetRowId: `mcp-server-${serverName}`, transport,
      credentialRefs: [], hasLegacyPlaintext: false, disposition: 'manual-required' }
    items.push(item)
    summary.total++
    if (conflict(inventory, item)) {
      item.disposition = 'already-exists'
      summary.alreadyExists++
      continue
    }
    try {
      const { config, staged, credentialRefs } = translate(entry, serverName, transport)
      item.credentialRefs = credentialRefs
      item.hasLegacyPlaintext = staged.length > 0
      item.redactedConfig = markMcpConfigProjection(config)
      if (!available) item.reason = 'config-editor-unavailable'
      else if (staged.length && typeof credentials?.set !== 'function') item.reason = 'credentials-unavailable'
      else {
        item.disposition = 'migratable'
        pending.set(item, staged)
        summary.migratable++
        continue
      }
    } catch (error) { item.reason = error?.migrationReason ?? 'invalid-config' }
    summary.manualRequired++
  }
  // Bind the reviewed projection only, never the private staging values.
  const digest = createHash('sha256').update(JSON.stringify({
    available,
    items: items.map(({ identity, serverName, targetRowId, disposition, reason, credentialRefs, hasLegacyPlaintext, redactedConfig }) => ({
      identity, serverName, targetRowId, disposition, reason: reason ?? null, credentialRefs, hasLegacyPlaintext, redactedConfig: redactedConfig ?? null,
    })),
  })).digest('hex')
  return { items, summary, available, pending, digest }
}

export async function previewLegacyMcpMigration(services) {
  const { items, summary, available, digest } = await migrationPlan(services)
  return { status: 'preview', available, digest, items, summary }
}

export async function executeLegacyMcpMigration(services) {
  const { identities, expectedDigest, credentials, configEditor, assertOwner } = services
  if (identities !== undefined && !Array.isArray(identities)) throw new TypeError('identities must be an array')
  const { items, pending, digest } = await migrationPlan(services)
  // Confirmation must bind the exact preview the owner reviewed. A missing or
  // stale digest never reaches a credential or configEditor write.
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest) || digest !== expectedDigest) {
    return { status: 'preview-changed', saved: false, results: [], legacyPreserved: true,
      summary: { migrated: 0, failed: 0, skippedExisting: 0 },
      error: { code: 'preview-changed', message: 'Migration requires a current preview digest; review a fresh preview before confirming.' } }
  }
  const results = []
  const inserted = new Set()
  for (const item of items) {
    const { identity, serverName, targetRowId } = item
    if (identities && (item.disposition !== 'migratable' || !identities.includes(identity))) continue
    if (item.disposition === 'manual-required') continue
    const result = { identity, serverName, targetRowId, status: 'skipped-existing' }
    results.push(result)
    if (!pending.has(item) || inserted.has(serverName)) continue
    try {
      await assertOwner?.('migrate-stage')
      if (conflict(officialInventory(services), item)) continue
      const config = structuredClone(item.redactedConfig)
      for (const { kind, key, value, prefix } of pending.get(item)) {
        await assertOwner?.('migrate-credential')
        // Never overwrite a previous migration's credential, even on retry.
        const ref = `WEIR_MIGRATED_MCP_${serverName.replaceAll('-', '_')}_${kind}_${randomUUID().replaceAll('-', '')}`
        await credentials.set(ref, value)
        if (kind === 'url') config.url = template({ ref, prefix })
        else config[kind][key] = template({ ref, prefix })
      }
      await assertOwner?.('migrate-insert')
      if (conflict(officialInventory(services), item)) continue
      await configEditor.insert({ id: targetRowId, name: OFFICIAL_SERVER_ROW_NAME, config })
      inserted.add(serverName)
      result.status = 'migrated'
    } catch (error) {
      result.status = 'failed'
      result.reason = error?.code === 'owner-changed' ? 'owner-changed' : 'migration-failed'
      if (result.reason === 'owner-changed') break
    }
  }
  const migrated = inserted.size
  const failed = results.filter(item => item.status === 'failed').length
  // The client reads this status verbatim: partial means some writes landed,
  // failed means none did, nothing-to-migrate means there was nothing to write.
  let status = 'migrated'
  if (failed > 0) status = migrated > 0 ? 'partial' : 'failed'
  else if (migrated === 0) status = 'nothing-to-migrate'
  // Migration is non-destructive by design: legacy rows and credentials are kept.
  return { status, saved: migrated > 0, results, legacyPreserved: true,
    summary: { migrated, failed, skippedExisting: results.length - migrated - failed } }
}

export function connectorsInstallDigest({ targetRowId, plan }) {
  return fingerprintMcpEntry({ mcpMode: 'connectors', targetRowId, plan })
}

function installPlan(config) {
  if (!config || typeof config !== 'object' || Object.hasOwn(config, 'mcpServers')) throw new TypeError('Expected a server object')
  const { entries } = parseMcpDocument(config, { surface: 'refs' })
  if (entries.length !== 1 || Object.keys(entries[0].secretValues).length) throw new TypeError('Expected one refs-only server')
  const normalized = entries[0]
  const { entry, toolLoading } = normalized
  const { identity, label, client, secretRefs = {} } = entry
  // Check the original URL before URL normalization can percent-encode a malformed template.
  const raw = config.client ?? config
  const literals = [label, client.command, client.cwd, raw.url]
  for (const kind of ['args', 'env', 'headers']) {
    for (const [key, reference] of Object.entries(secretRefs[kind] ?? {})) {
      if (kind === 'args' && client.args?.[key] !== '') throw new TypeError('Expected an empty reference slot')
      // Validate a flag prefix like --token= together with its reference.
      literals.push(key, secretAssignment.test(reference.prefix) ? template(reference) : reference.prefix)
    }
  }
  literals.push(secretRefs.url?.prefix)
  if (literals.some(value => typeof value === 'string' && sensitiveArg(value, null))) throw new TypeError('Unsafe literal')
  const { config: row } = compileRow(normalized, client.url, toolLoading)
  const targetRowId = `mcp-server-${client.serverName}`
  const plan = [markMcpConfigProjection({ identity, label, id: targetRowId, name: OFFICIAL_SERVER_ROW_NAME, config: row })]
  assertMcpPlanSize(plan)
  return { identity, serverName: client.serverName, targetRowId, plan, digest: connectorsInstallDigest({ targetRowId, plan }) }
}

export function previewConnectorsMcpInstall({ config, mcpManager, configEditor }) {
  const base = { mcpMode: 'connectors', saved: false, registryRevision: 0 }
  let compiled
  try { compiled = installPlan(config) } catch {
    return { ...base, status: 'validation-failed', error: mcpDiagnostic(new Error('Expected one valid refs-only MCP server.'), { code: 'invalid-config' }) }
  }
  const { identity, serverName, targetRowId } = compiled
  const { servers, rowIds } = officialInventory({ mcpManager, configEditor })
  const targets = [{ identity, serverName, conflict: rowIds.has(targetRowId) ? 'row-exists' : null,
    namespaceConflict: servers.has(serverName) ? 'server-name-exists' : null }]
  const capabilities = { configEditor: typeof configEditor?.insert === 'function',
    configRemove: typeof configEditor?.remove === 'function', probe: typeof mcpManager?.probe === 'function' }
  return sanitizeMcpPayload({ ...base, ...compiled, status: 'preview', targets, capabilities, next: { action: 'review-plan-then-install' } })
}

export async function executeConnectorsMcpInstall({ config, mcpManager, configEditor, assertOwner, audit, session }) {
  const finish = result => {
    const bounded = sanitizeMcpPayload({ mcpMode: 'connectors', saved: false, ...result })
    try {
      audit?.(session, AUDIT_TYPES.capabilityMcp, {
        action: 'installFromAgent', identity: bounded.identity ?? null, mcpMode: bounded.mcpMode,
        status: bounded.status, saved: bounded.saved, incarnation: bounded.incarnation ?? null,
        errorCode: bounded.error?.code ?? null,
      })
    } catch { /* audit never changes policy */ }
    return bounded
  }
  try { await assertOwner?.('connectors-install-insert') } catch {
    return finish({ status: 'owner-changed', error: mcpDiagnostic('MCP ownership changed', { code: 'owner-changed' }) })
  }
  const preview = previewConnectorsMcpInstall({ config, mcpManager, configEditor })
  if (preview.status !== 'preview') return finish(preview)
  const { identity, serverName, targetRowId, targets, capabilities } = preview
  const target = { identity, serverName, targetRowId }
  if (targets[0].conflict || targets[0].namespaceConflict) {
    return finish({ ...target, status: 'conflict', error: mcpDiagnostic('Official server name or row exists', { code: 'name-conflict' }) })
  }
  if (!Object.values(capabilities).every(Boolean)) {
    return finish({ ...target, status: 'unsupported', error: mcpDiagnostic('Official install requires insert, remove and probe support.', { code: 'unsupported' }) })
  }
  const rowConfig = preview.plan[0].config
  const findRow = () => {
    try {
      return configEditor.configuration().find(({ entry }) => entry.id === targetRowId || entry.options?.id === targetRowId)
    } catch { return null } // Unavailable readback cannot authorize removal.
  }
  try {
    await configEditor.insert({ id: targetRowId, name: OFFICIAL_SERVER_ROW_NAME, config: rowConfig })
  } catch {
    return finish({ ...target, status: 'indeterminate', error: mcpDiagnostic('Could not confirm official row insertion.', { code: 'indeterminate' }),
      next: { action: 'inspect-actual-state' } })
  }
  // A row ID can be reused, and the same Loader entry can be edited in place.
  const insertedItem = findRow()
  const insertedEntry = insertedItem?.inserted === false ? null : insertedItem?.entry ?? null
  const insertedFingerprint = fingerprintMcpEntry(rowConfig)
  let probe
  try { probe = await mcpManager.probe(serverName, { timeoutMs: 30000 }) } catch { /* also requires rollback */ }
  if (probe?.ok === true) {
    const names = probe.toolNames ?? []
    const discovered = { ...target, saved: true, incarnation: CONNECTOR_INCARNATION,
      discovery: { toolCount: names.length, toolNamesPreview: names.slice(0, 20), truncated: Boolean(probe.truncated || names.length > 20) } }
    if (probe.closeConfirmed === false || typeof probe.cleanupError === 'string') {
      const cleanupStatus = probe.closeConfirmed === false ? 'cleanup-unknown' : 'cleanup-failed'
      return finish({ ...discovered, status: cleanupStatus,
        error: mcpDiagnostic('Discovery succeeded, but probe cleanup did not confirm closure; inspect the server in DSH Plugins -> Connectors before enabling it.',
          { code: cleanupStatus, action: 'inspect-in-dsh-connectors' }),
        next: { action: 'inspect-in-dsh-connectors' } })
    }
    return finish({ ...discovered, status: 'mounted', next: { action: 'select-and-apply' } })
  }
  // Probe errors can include resolved credentials. Report only the known stage.
  const stage = ['connect', 'list'].includes(probe?.stage) ? ` during ${probe.stage}` : ''
  const cleanupFailed = reason => finish({ ...target, status: 'cleanup-failed', saved: true, rolledBack: false,
    error: mcpDiagnostic(`Probe failed${stage}; ${reason}`, { code: 'cleanup-failed', action: 'remove-row-in-dsh-connectors' }),
    next: { action: 'remove-row-in-dsh-connectors' } })
  try {
    const currentItem = findRow()
    if (!insertedEntry || !currentItem || currentItem.inserted === false || currentItem.entry !== insertedEntry ||
        fingerprintMcpEntry(currentItem.entry?.options?.config ?? null) !== insertedFingerprint) {
      return cleanupFailed('the official row changed while probing, so automatic removal was skipped to avoid deleting a replacement.')
    }
    await configEditor.remove(insertedEntry)
  } catch {
    return cleanupFailed('could not remove the official row.')
  }
  return finish({ ...target, status: 'probe-failed', rolledBack: true,
    error: mcpDiagnostic(`Probe failed${stage}; removed the official row.`, { code: 'probe-failed', action: 'fix-config-and-preview-again' }),
    next: { action: 'fix-config-and-preview-again' } })
}
