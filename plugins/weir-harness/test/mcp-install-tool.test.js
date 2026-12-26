import { test, expect } from './helpers.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MCP_INSTALL_APPROVE_LABEL,
  MCP_INSTALL_CONFIRMATION_TIMEOUT_MS,
  MCP_INSTALL_PARAMETERS,
  createMcpInstallTool,
  mcpInstallApproved,
} from '../src/capabilities/mcp-install-tool.js'
import { createMcpOperations } from '../src/capabilities/mcp-operations.js'
import { createMcpRegistry } from '../src/capabilities/mcp-registry.js'
import { createMcpRuntime } from '../src/capabilities/mcp-runtime.js'
import { createMcpDrain } from '../src/capabilities/mcp-drain.js'
import { createMcpOperationCoordinator } from '../src/capabilities/mcp-operation-coordinator.js'
import { openCapabilityStore } from '../src/capabilities/store/store.js'
import { normalizeMcpServer } from '../src/capabilities/mcp-config.js'
import { sameMutationOwner } from '../src/capabilities/capability-remote.js'
import { CHILD_DENY_TOOLS } from '../src/shared/child-scope.js'
import { createSkillSelectionPlugin, skillSelectionFor } from '../src/capabilities/skill-selection-plugin.js'

const plan = (identity = 'docs') => ({
  identity, label: `Docs ${identity}`, transport: 'stdio', command: process.execPath,
  args: ['--stdio', { ref: 'MCP_CLI_TOKEN' }], env: { TOKEN: { ref: 'USER_TOKEN' } },
})

function harness(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weir-mcp-install-tool-'))
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const registry = createMcpRegistry({ store })
  const runtime = createMcpRuntime()
  const drain = createMcpDrain()
  const coordinator = createMcpOperationCoordinator({ runtime, drain })
  const calls = { preview: 0, ask: 0, mutate: 0, probe: 0, mount: 0, credentialSet: 0 }
  const questions = []
  const timers = []
  const cleared = []
  const audit = []
  let currentOwner = {
    owner: { presetId: 'weir', cwd: root }, feed: {}, profile: { home: root, name: 'it' },
  }
  let retained
  let namespaceConflict = null
  const manager = {
    support: () => ({ credentials: true, ephemeral: true }),
    serverNameConflict: () => namespaceConflict,
    beginOperation: coordinator.beginOperation,
    abortOperation: coordinator.abortOperation,
    serialize: coordinator.serialize,
    async probe() {
      calls.probe += 1
      const status = options.probeStatus ?? 'mounted'
      return status === 'mounted'
        ? { status, discovery: { toolCount: 0, toolNamesPreview: [], truncated: false }, cleanup: { status: 'cleaned' } }
        : { status, saved: false, error: { code: 'timeout', message: 'injected probe failure' } }
    },
    async reconcileOne(identity, entry, token) {
      calls.mount += 1
      const status = options.mountStatus ?? 'mounted'
      if (status === 'mounted') {
        coordinator.finishOperation(token, 'mounted', { generation: entry.generation, incarnation: entry.incarnation })
        return { status, mount: { state: 'mounted', observedGeneration: entry.generation }, discovery: { toolCount: 1, toolNamesPreview: ['mcp__docs__echo'], truncated: false } }
      }
      coordinator.finishOperation(token, status, { generation: entry.generation, incarnation: entry.incarnation })
      return { status, saved: true, error: { code: 'connection-refused', message: 'injected mount failure' } }
    },
  }
  const credentials = {
    async set() { calls.credentialSet += 1 },
    async unset() {},
    async resolve(ref) { return { value: `resolved-${ref}` } },
  }
  const baseOperations = options.operations ?? createMcpOperations({
    registry, manager, credentials,
    audit: (_session, type, data) => audit.push({ type, data }),
  })
  const operations = {
    ...baseOperations,
    async preview(request) { calls.preview += 1; return baseOperations.preview(request) },
  }
  const agent = {
    id: 's1',
    session: { id: 's1', header: { cwd: root, delegationDepth: options.depth ?? 0 } },
  }
  const controller = new AbortController()
  const exec = { agent, signal: controller.signal }
  let liveRoot = true
  let liveChecks = 0
  const questionService = {
    async ask(request) {
      calls.ask += 1
      questions.push(request)
      if (options.ask) return options.ask(request)
      return { answers: [{ id: request.questions[0].id, selected: [MCP_INSTALL_APPROVE_LABEL] }] }
    },
  }
  const tool = createMcpInstallTool({
    isConnectorsMode: options.isConnectorsMode,
    operationsFor: () => operations,
    mutate: async (_sessionId, request) => {
      calls.mutate += 1
      return options.mutate ? options.mutate(request) : baseOperations.installFromAgent(request)
    },
    captureOwnership: async () => { options.onCapture?.(); return currentOwner },
    sameOwnership: sameMutationOwner,
    describeExecution: async entry => ({ requestedCommand: entry.client.command, resolvedCommand: '/resolved/node', argumentCount: entry.client.args.length }),
    userQuestions: () => options.noProvider ? undefined : questionService,
    isLiveRoot: () => {
      liveChecks += 1
      if (options.loseLivenessAfterAnswer) return liveChecks === 1
      return options.liveRoot ?? liveRoot
    },
    storePlan: stored => { retained = stored; return retained },
    setTimeout: (fn, ms) => { const handle = { fn, ms }; timers.push(handle); return handle },
    clearTimeout: handle => { cleared.push(handle); handle.cleared = true },
  })
  return {
    root, store, registry, runtime, manager, operations, tool, exec, agent, calls, questions, timers, cleared, audit,
    setOwner: value => { currentOwner = value },
    owner: () => currentOwner,
    retained: () => retained,
    setNamespaceConflict: value => { namespaceConflict = value },
    setLiveRoot: value => { liveRoot = value },
  }
}

async function externalRegister(h, identity) {
  const current = await h.registry.read()
  const entry = normalizeMcpServer({ identity, label: identity, transport: 'stdio', command: process.execPath }, { surface: 'refs' }).entry
  return h.registry.register(entry, current.revision ?? 0)
}

function expectNoExecution(h) {
  expect(h.calls.mutate).toBe(0)
  expect(h.calls.probe).toBe(0)
  expect(h.calls.mount).toBe(0)
  expect(h.calls.credentialSet).toBe(0)
}

test('schema is object-rooted, refs-only, bounded and denied to every delegated child', async () => {
  expect(MCP_INSTALL_PARAMETERS.type).toBe('object')
  expect(MCP_INSTALL_PARAMETERS.additionalProperties).toBe(false)
  expect(MCP_INSTALL_PARAMETERS.properties.plan.additionalProperties).toBe(false)
  expect(MCP_INSTALL_PARAMETERS.properties.plan.properties.args.maxItems).toBe(128)
  expect(Object.hasOwn(MCP_INSTALL_PARAMETERS.properties, 'confirmed')).toBe(false)
  expect(Object.hasOwn(MCP_INSTALL_PARAMETERS.properties.plan.properties, 'secretValues')).toBe(false)
  expect(CHILD_DENY_TOOLS).toContain('mcp_install')

  for (const action of ['preview', 'install']) {
    const h = harness({ depth: 1 })
    const result = await h.tool.execute({ action, plan: plan() }, h.exec)
    expect(result.status).toBe('unsupported')
    expect(result.error.code).toBe('DELEGATED_CALLER')
    expect(result.next.action).toBe('delegate-to-parent-orchestrator')
    expect(h.calls.ask).toBe(0)
    expectNoExecution(h)
  }
})

test('preview is redacted and inert; literal secrets and existing identities never reach confirmation', async () => {
  const h = harness()
  const preview = await h.tool.execute({ action: 'preview', plan: plan() }, h.exec)
  expect(preview.status).toBe('preview')
  expect(preview.plan).toHaveLength(1)
  expect(preview.digest).toMatch(/^[a-f0-9]{64}$/)
  expect(preview.targets[0].conflict).toBeNull()
  expect(h.calls.ask).toBe(0)
  expectNoExecution(h)
  expect((await h.registry.read()).kind).toBe('absent')

  const literal = await h.tool.execute({ action: 'preview', plan: { ...plan(), env: { TOKEN: 'raw-secret' } } }, h.exec)
  expect(literal.status).toBe('validation-failed')
  expect(JSON.stringify(literal)).not.toContain('raw-secret')
  expectNoExecution(h)

  await externalRegister(h, 'docs')
  const conflict = await h.tool.execute({ action: 'install', plan: plan() }, h.exec)
  expect(conflict.status).toBe('conflict')
  expect(h.calls.ask).toBe(0)
  expect(h.calls.mutate).toBe(0)
})

test('exact Host approval probes then mounts the stored plan and leaves selection/default untouched', async () => {
  const h = harness()
  await h.store.commit({ kind: 'selection', sessionId: 's1' }, 0, () => ({ skills: [], mcpServers: ['other'], origin: 'apply' }))
  const result = await h.tool.execute({ action: 'install', plan: plan() }, h.exec)
  expect(result.status).toBe('mounted')
  expect(result.generation).toBe(1)
  expect(result.incarnation).toBeTruthy()
  expect(result.discovery.toolCount).toBe(1)
  expect(result.next).toEqual({ action: 'select-and-apply' })
  expect(h.calls.ask).toBe(1)
  expect(h.calls.mutate).toBe(1)
  expect(h.calls.probe).toBe(1)
  expect(h.calls.mount).toBe(1)
  expect(h.questions[0].agent).toBe(h.agent)
  expect(h.questions[0].questions).toHaveLength(1)
  const detail = h.questions[0].questions[0].detail
  expect(detail).toContain(h.retained().digest)
  expect(detail).toContain('Resolved executable: /resolved/node')
  expect(detail).toContain('Default for new sessions: off')
  expect(detail).toContain('Exact redacted plan:')
  expect(h.timers[0].ms).toBe(MCP_INSTALL_CONFIRMATION_TIMEOUT_MS)
  expect(h.cleared).toContain(h.timers[0])
  const current = await h.registry.read()
  expect(current.enabled).toEqual([])
  expect((await h.store.read({ kind: 'selection', sessionId: 's1' })).payload.mcpServers).toEqual(['other'])
})

test('failed probe does not register; saved-degraded and post-write owner changes stay honest', async () => {
  const failed = harness({ probeStatus: 'probe-failed' })
  const probe = await failed.tool.execute({ action: 'install', plan: plan() }, failed.exec)
  expect(probe.status).toBe('probe-failed')
  expect(probe.saved).toBe(false)
  expect((await failed.registry.read()).kind).toBe('absent')
  expect(failed.calls.mount).toBe(0)

  const degraded = harness({ mountStatus: 'saved-degraded' })
  const saved = await degraded.tool.execute({ action: 'install', plan: plan() }, degraded.exec)
  expect(saved.status).toBe('saved-degraded')
  expect(saved.saved).toBe(true)
  expect(saved.succeeded).toBe(false)

  const changed = harness({ mutate: async () => ({ status: 'owner-changed', saved: true, generation: 1, registryRevision: 1 }) })
  const owner = await changed.tool.execute({ action: 'install', plan: plan() }, changed.exec)
  expect(owner).toEqual({ status: 'owner-changed', saved: true, generation: 1, registryRevision: 1 })
})

test('custom text, extra selections, extra answers and rejection never probe or write', async () => {
  const answers = [
    { answers: [{ id: 'mcp-install-confirmation', selected: [MCP_INSTALL_APPROVE_LABEL], custom: 'yes but change it' }] },
    { answers: [{ id: 'mcp-install-confirmation', selected: [MCP_INSTALL_APPROVE_LABEL, 'Cancel'] }] },
    { answers: [
      { id: 'mcp-install-confirmation', selected: [MCP_INSTALL_APPROVE_LABEL] },
      { id: 'extra', selected: ['Cancel'] },
    ] },
    { answers: [{ id: 'mcp-install-confirmation', selected: ['Cancel'] }] },
  ]
  for (const answer of answers) {
    const h = harness({ ask: async () => answer })
    const result = await h.tool.execute({ action: 'install', plan: plan() }, h.exec)
    expect(result.status).toBe('cancelled')
    expectNoExecution(h)
  }
  expect(mcpInstallApproved(answers[0], 'mcp-install-confirmation')).toBe(false)
})

test('close, no provider, and caller liveness failures stop before execution', async () => {
  const closed = harness({ ask: async () => { throw Object.assign(new Error('closed'), { code: 'ASK_CANCELLED' }) } })
  expect((await closed.tool.execute({ action: 'install', plan: plan() }, closed.exec)).status).toBe('cancelled')
  expectNoExecution(closed)

  const noProvider = harness({ noProvider: true })
  const unsupported = await noProvider.tool.execute({ action: 'install', plan: plan() }, noProvider.exec)
  expect(unsupported.status).toBe('unsupported')
  expect(unsupported.error.code).toBe('NO_PROVIDER')
  expectNoExecution(noProvider)

  const notLive = harness({ liveRoot: false })
  const stale = await notLive.tool.execute({ action: 'install', plan: plan() }, notLive.exec)
  expect(stale.status).toBe('owner-changed')
  expect(stale.error.code).toBe('CALLER_NOT_LIVE')
  expect(notLive.calls.ask).toBe(0)
  expectNoExecution(notLive)

  const lost = harness({ loseLivenessAfterAnswer: true })
  const lostResult = await lost.tool.execute({ action: 'install', plan: plan() }, lost.exec)
  expect(lostResult.status).toBe('owner-changed')
  expect(lost.calls.ask).toBe(1)
  expectNoExecution(lost)
})

test('five-minute combined timeout is the first settlement and cannot be overridden by a later answer', async () => {
  let answer
  const h = harness({ ask: () => new Promise(resolve => { answer = resolve }) })
  const pending = h.tool.execute({ action: 'install', plan: plan() }, h.exec)
  while (h.calls.ask === 0) await new Promise(resolve => setImmediate(resolve))
  expect(h.timers[0].ms).toBe(300000)
  h.timers[0].fn()
  const result = await pending
  expect(result.status).toBe('cancelled')
  expect(result.error.code).toBe('confirmation-timeout')
  expectNoExecution(h)
  answer({ answers: [{ id: 'mcp-install-confirmation', selected: [MCP_INSTALL_APPROVE_LABEL] }] })
  await new Promise(resolve => setImmediate(resolve))
  expect(h.calls.mutate).toBe(0)
})

test('abort during either ownership capture stops installation even after approval', async () => {
  for (const phase of [1, 2]) {
    const controller = new AbortController()
    let captures = 0
    const h = harness({ onCapture() { if (++captures === phase) controller.abort() } })
    const result = await h.tool.execute({ action: 'install', plan: plan() }, { ...h.exec, signal: controller.signal })
    expect(result.status).toBe('cancelled')
    expect(h.calls.ask).toBe(phase - 1)
    expectNoExecution(h)
  }
})
test('tool-signal cancellation and confirmation close produce no execution', async () => {
  const controller = new AbortController()
  const h = harness({ ask: () => new Promise(() => {}) })
  h.exec.signal = controller.signal
  const pending = h.tool.execute({ action: 'install', plan: plan() }, h.exec)
  while (h.calls.ask === 0) await new Promise(resolve => setImmediate(resolve))
  controller.abort(Object.assign(new Error('tool cancelled'), { code: 'ASK_ABORTED' }))
  const result = await pending
  expect(result.status).toBe('cancelled')
  expectNoExecution(h)
})

test('stored plan mutation, ownership changes, registry/identity changes and namespace reservations block execution', async () => {
  for (const kind of ['entry-plan', 'display-plan', 'ownership', 'revision', 'identity', 'namespace']) {
    let answer
    const h = harness({ ask: () => new Promise(resolve => { answer = resolve }) })
    const pending = h.tool.execute({ action: 'install', plan: plan() }, h.exec)
    while (!h.retained()) await new Promise(resolve => setImmediate(resolve))
    if (kind === 'entry-plan') h.retained().entry.label = 'mutated'
    if (kind === 'display-plan') h.retained().plan[0].entry.label = 'mutated'
    if (kind === 'ownership') h.setOwner({ ...h.owner(), feed: {} })
    if (kind === 'revision') await externalRegister(h, 'other')
    if (kind === 'identity') await externalRegister(h, 'docs')
    if (kind === 'namespace') h.setNamespaceConflict('host row now reserves docs')
    answer({ answers: [{ id: 'mcp-install-confirmation', selected: [MCP_INSTALL_APPROVE_LABEL] }] })
    const result = await pending
    if (kind === 'entry-plan' || kind === 'display-plan') expect(result.error.code).toBe('plan-changed')
    else if (kind === 'ownership') expect(result.status).toBe('owner-changed')
    else if (kind === 'namespace') expect(result.status).toBe('conflict')
    else expect(result.status).toBe('revision-conflict')
    expect(h.calls.mutate).toBe(0)
    if (kind !== 'revision' && kind !== 'identity') expectNoExecution(h)
  }
})

test('the existing selection row registers mcp_install without a new package export', () => {
  const registered = []
  const ctx = {
    skills: { registerProvider() {} },
    on() {},
    get(name) {
      if (name === 'tools') return { register: tool => { registered.push(tool); return () => {} } }
      return undefined
    },
    effect(fn) { return fn() },
    logger: { warn() {} },
    emit() {},
  }
  createSkillSelectionPlugin({ office: async () => ({ complete: true, candidates: [] }) })(ctx, { machineId: 'install-tool-test' })
  expect(registered.some(tool => tool.name === 'mcp_install')).toBe(true)
})

function connectorsHarness(options = {}) {
  let inclusion
  const rows = [], events = [], live = []
  const services = {
    tools: { include(view) { inclusion = view; return () => {} } }, connectors: {},
    mcpManager: { list: () => live, probe(name, budget) {
      events.push(['probe', name, budget])
      return options.probe ?? { ok: true, toolNames: ['echo'] }
    } },
    configEditor: {
      configuration: () => rows,
      insert(row) { events.push(['insert', row.id]); rows.push({ entry: { id: row.id, options: row } }) },
      remove(entry) {
        events.push(['remove', entry.id])
        if (options.cleanupFails) throw Error('private-editor-message')
        rows.splice(rows.findIndex(item => item.entry === entry), 1)
      },
    },
  }
  const ctx = { skills: { registerProvider() {} }, get: key => services[key], on() {}, effect: run => run(), emit() {} }
  createSkillSelectionPlugin()(ctx)
  const h = harness({ ...options, isConnectorsMode: () => Boolean(services.connectors),
    operations: skillSelectionFor(ctx).mcpOperations({ id: 's1' }) })
  return { ...h, inclusion, services, rows, events, live }
}

test('mcp_install is visible only to roots in either mode; a retained child call is denied', async () => {
  const { inclusion, services, agent } = connectorsHarness()
  const child = { session: { header: { delegationDepth: 1 } } }
  for (const mode of [{}, undefined]) {
    services.connectors = mode
    const registered = inclusion.get('mcp_install', agent)
    expect(registered.name).toBe('mcp_install')
    expect(inclusion.getAll(agent)).toEqual([registered])
    expect(inclusion.getAll()).toEqual([])
    expect(inclusion.get('mcp_install', child)).toBeUndefined()
    expect(inclusion.getAll(child)).toEqual([])
    for (const action of ['preview', 'install']) {
      const result = await registered.execute({ action, plan: plan() }, { agent: child })
      expect(result.error.code).toBe('DELEGATED_CALLER')
    }
  }
})

test('Connectors preview is inert and rejects live server and profile row conflicts before approval', async () => {
  const h = connectorsHarness()
  const input = { ...plan(), toolLoading: 'on-demand' }
  expect(MCP_INSTALL_PARAMETERS.properties.plan.properties.toolLoading.enum).toEqual(['eager', 'on-demand'])
  const preview = await h.tool.execute({ action: 'preview', plan: input }, h.exec)
  expect(preview.status).toBe('preview')
  expect(preview.mcpMode).toBe('connectors')
  expect(preview.targetRowId).toBe('mcp-server-docs')
  expect(preview.plan[0].name).toBe('@deepseek-ai/dsh-mcp-manager/server')
  expect(preview.plan[0].config).toEqual({ serverName: 'docs', transport: 'stdio', command: process.execPath,
    args: ['--stdio', '${credential:MCP_CLI_TOKEN}'], env: { TOKEN: '${credential:USER_TOKEN}' }, toolLoading: 'on-demand' })
  h.live.push({ name: 'docs' })
  expect((await h.tool.execute({ action: 'install', plan: input }, h.exec)).status).toBe('conflict')
  h.live.pop()
  h.rows.push({ entry: { id: 'mcp-server-docs' } })
  expect((await h.tool.execute({ action: 'install', plan: input }, h.exec)).status).toBe('conflict')
  h.rows.pop()
  delete h.services.configEditor.remove
  expect((await h.tool.execute({ action: 'install', plan: input }, h.exec)).status).toBe('unsupported')
  expect(h.calls.ask).toBe(0)
  expect(h.events).toEqual([])
})

test('Connectors rejects secret literals and malformed templates before any question or effect', async () => {
  const h = connectorsHarness()
  for (const input of [
    ...[['--token', 'private-value'], ['--secret=private-value'], ['Bearer private-value'], ['${credential:BAD'], ['${env:BAD}']]
      .map(args => ({ ...plan(), args })),
    { mcpServers: { docs: { transport: 'streamable-http', url: 'https://example.org/${broken' } } },
    { ...plan(), env: { KEY: 'private-value' } }, { ...plan(), toolLoading: 'later' },
    { identity: 'web', transport: 'streamable-http', url: 'https://host/', headers: { key: 'private-value' } },
    { identity: 'web', transport: 'streamable-http', url: 'https://host/?key=private-value' },
  ]) {
    for (const action of ['preview', 'install']) {
      const result = await h.tool.execute({ action, plan: input }, h.exec)
      expect(result.status).toBe('validation-failed')
      expect(result.error.code).toBe('invalid-config')
      expect(JSON.stringify(result)).not.toContain('private-value')
    }
  }
  expect(h.calls.ask).toBe(0)
  expect(h.events).toEqual([])
})

test('Connectors confirmation rejects custom text, cancellation, timeout, mode, plan and namespace changes', async () => {
  for (const [kind, status] of [['custom', 'cancelled'], ['cancel', 'cancelled'], ['timeout', 'cancelled'],
    ['mode', 'owner-changed'], ['conflict', 'conflict'], ['plan', 'conflict']]) {
    const h = connectorsHarness({ ask({ questions }) {
      if (kind === 'timeout') h.timers[0].fn()
      if (kind === 'mode') delete h.services.connectors
      if (kind === 'conflict') h.live.push({ name: 'docs' })
      if (kind === 'plan') h.retained().plan[0].config.command = 'changed'
      return { answers: [{ id: questions[0].id, selected: [kind === 'cancel' ? 'Cancel' : MCP_INSTALL_APPROVE_LABEL],
        custom: kind === 'custom' ? 'also edit' : undefined }] }
    } })
    expect((await h.tool.execute({ action: 'install', plan: plan() }, h.exec)).status).toBe(status)
    expect(h.calls.ask).toBe(1)
    expectNoExecution(h)
    expect(h.events).toEqual([])
  }
})

test('approved Connectors install inserts exactly the reviewed row, probes and leaves selection alone', async () => {
  const h = connectorsHarness()
  const input = { ...plan(), label: 'Example=1', args: ['--port=8080', { ref: 'TOKEN', prefix: '--token=' }], toolLoading: 'on-demand' }
  const preview = await h.tool.execute({ action: 'preview', plan: input }, h.exec)
  const result = await h.tool.execute({ action: 'install', plan: input }, h.exec)
  expect(result.status).toBe('mounted')
  expect(result.saved).toBe(true)
  expect(result.mcpMode).toBe('connectors')
  expect(result.discovery).toEqual({ toolCount: 1, toolNamesPreview: ['echo'], truncated: false })
  expect(result.next.action).toBe('select-and-apply')
  const detail = h.questions[0].questions[0].detail
  expect(detail).toContain('Target: official DSH Connectors row "mcp-server-docs" (@deepseek-ai/dsh-mcp-manager/server). Local Weir MCP registry is untouched.')
  expect(detail).toContain('Process effect:')
  expect(detail).toContain('Default for new sessions: off. No session selection or Apply is changed.')
  expect(detail).toContain(preview.digest)
  expect(detail).toContain(JSON.stringify(preview.plan, null, 2))
  expect(h.events).toEqual([['insert', 'mcp-server-docs'], ['probe', 'docs', { timeoutMs: 30000 }]])
  expect(h.rows[0].entry.options.config).toEqual(preview.plan[0].config)
  expect((await h.registry.read()).kind).toBe('absent')
  expect((await h.store.read({ kind: 'selection', sessionId: 's1' })).kind).toBe('absent')
})

for (const [close, status] of [
  [{ closeConfirmed: false }, 'cleanup-unknown'],
  [{ closeConfirmed: true, cleanupError: 'close failed' }, 'cleanup-failed'],
]) {
  test(`Connectors discovery with ${status} keeps the saved row for inspection, not Apply`, async () => {
    const h = connectorsHarness({ probe: { ok: true, toolNames: ['echo'], truncated: true, ...close } })
    const result = await h.tool.execute({ action: 'install', plan: plan() }, h.exec)
    expect(result.status).toBe(status)
    expect(result.saved).toBe(true)
    expect(result.discovery).toEqual({ toolCount: 1, toolNamesPreview: ['echo'], truncated: true })
    expect(result.error.code).toBe(status)
    expect(result.next.action).toBe('inspect-in-dsh-connectors')
    expect(JSON.stringify(result)).not.toContain('close failed')
    expect(h.events.map(([event]) => event)).toEqual(['insert', 'probe'])
    expect(h.rows).toHaveLength(1)
  })
}

for (const change of ['replacement', 'in-place edit']) {
  test(`failed Connectors probe skips rollback after a same-ID ${change}`, async () => {
    const h = connectorsHarness()
    h.services.mcpManager.probe = () => {
      const item = h.rows[0]
      if (change === 'replacement') item.entry = structuredClone(item.entry)
      else item.entry.options.config.command = 'other-command'
      return { ok: false, stage: 'list', closeConfirmed: true, message: 'private-value' }
    }
    const result = await h.tool.execute({ action: 'install', plan: plan() }, h.exec)
    expect(h.events.map(([event]) => event)).toEqual(['insert'])
    expect(h.rows).toHaveLength(1)
    expect(result.status).toBe('cleanup-failed')
    expect(result.saved).toBe(true)
    expect(result.rolledBack).toBe(false)
    expect(result.error.message).toContain('changed while probing')
    expect(result.next.action).toBe('remove-row-in-dsh-connectors')
    expect(JSON.stringify(result)).not.toContain('private-value')
  })
}

test('failed Connectors probe rolls back or directs manual cleanup, never writing Classic state', async () => {
  for (const cleanupFails of [false, true]) {
    const h = connectorsHarness({ probe: { ok: false, closeConfirmed: false, message: 'private-value' }, cleanupFails })
    const result = await h.tool.execute({ action: 'install', plan: plan() }, h.exec)
    expect(result.status).toBe(cleanupFails ? 'cleanup-failed' : 'probe-failed')
    expect(result.saved).toBe(cleanupFails)
    expect(result.rolledBack).toBe(!cleanupFails)
    expect(result.next.action).toBe(cleanupFails ? 'remove-row-in-dsh-connectors' : 'fix-config-and-preview-again')
    expect(JSON.stringify(result)).not.toContain('private-')
    expect(h.events.map(([event]) => event)).toEqual(['insert', 'probe', 'remove'])
    expect(h.rows).toHaveLength(cleanupFails ? 1 : 0)
    expect((await h.registry.read()).kind).toBe('absent')
  }
})

test('the confirmation card shows the exact non-secret argv and the plan digest stays stable', async () => {
  const h = harness()
  const argvPlan = { ...plan(), args: ['--port=8080', 'FOO=bar', { ref: 'MCP_CLI_TOKEN' }] }
  const preview = await h.tool.execute({ action: 'preview', plan: argvPlan }, h.exec)
  expect(preview.plan[0].entry.client.args).toEqual(['--port=8080', 'FOO=bar', '[redacted]'])
  const result = await h.tool.execute({ action: 'install', plan: argvPlan }, h.exec)
  expect(result.status, JSON.stringify(result)).toBe('mounted')
  const detail = h.questions[0].questions[0].detail
  expect(detail).toContain('Arguments (exact argv; credential-referenced positions show [redacted]): ["--port=8080","FOO=bar","[redacted]"]')
  expect(detail).not.toContain('--port=[redacted]')
  const stored = (await h.registry.read()).servers.docs
  expect(stored.client.args).toEqual(['--port=8080', 'FOO=bar', ''])
  expect(stored.secretRefs.args[2].ref).toBe('MCP_CLI_TOKEN')
})

test('preview and install return only safe plan paths and corrections on parser rejection', async () => {
  const h = harness()
  const http = { identity: 'docs', transport: 'streamable-http', url: 'https://example.invalid/SENTINEL' }
  const key = 'SENTINEL.args.0\ncommand'
  for (const [bad, correction] of [
    [{ identity: 'docs', transport: 'stdio' }, /plan\.command.*provide.*stdio/i],
    [{ ...http, args: [] }, /plan\.args.*remove.*HTTP/i],
    [{ ...plan(), label: ' ' }, /plan\.label.*non-blank/i],
    [{ ...http, headers: { [key]: 'SENTINEL' } }, /plan\.headers:.*credential reference/i],
    [{ ...plan(), env: { [key]: { ref: 'bad ref' } } }, /plan\.env:.*credential reference/i],
    [{ ...plan(), args: ['ok', { ref: 'bad ref' }] }, /plan\.args\[1\].*credential reference/i],
    [{ ...plan(), secretArgs: { [key]: 'SENTINEL' } }, /plan\.secretArgs:.*index/i],
    [{ ...plan(), reconnect: { [key]: true } }, /plan\.reconnect:/],
    [{ ...plan(), [key.repeat(200)]: true }, /plan:.*supported/i],
  ]) {
    for (const action of ['preview', 'install']) {
      const args = Object.freeze({ action, plan: Object.freeze(bad) })
      const result = await h.tool.execute(args, h.exec)
      expect(result.status).toBe('validation-failed')
      expect(result.saved).toBe(false)
      expect(result.error.code).toBe('invalid-config')
      const text = h.tool.output.render(args, result)[0].text
      expect(text).toMatch(correction)
      expect(text).toMatch(/mcp_install.*preview/i)
      expect(text.length <= 1024).toBe(true)
      expect(text).not.toContain('SENTINEL')
      expect(text).not.toContain('example.invalid')
    }
  }
  expect(h.calls.preview).toBe(0)
  expect(h.calls.ask).toBe(0)
  expect(h.audit).toEqual([])
  expectNoExecution(h)
})
