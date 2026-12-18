import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { createBroker } from '../../src/lease-broker/state.js'
import { createBlackboardKernel } from '../../src/blackboard/kernel.js'
import { blackboardRemoteBridge } from '../../src/blackboard/remote.js'
import { formatObservationPointer } from '../../src/context-guard/observation-masking.js'

const noop = () => {}
const disposable = () => noop

// Read the production patch's block rows, not the integration mirror. Fail closed
// on new Weir rows so they must be classified even if not in the expected list.
function rows(preset) {
  const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const blocks = patch.split(/^    - id: /m).filter(block => block.startsWith(`preset-${preset}\n`))
  assert.equal(blocks.length, 1, preset)
  const [header, ...plugins] = blocks[0].split(/^ + - id: /m)
  assert.ok(header.includes("name: '@deepseek-ai/dsh-agent-preset'"))
  assert.ok(header.includes(`        id: ${preset}\n`))
  assert.ok(plugins.some(row => row.includes("name: '@deepseek-ai/dsh-tool-fs'") && !row.includes('disabled:')))
  const names = []
  for (const row of plugins) {
    const name = row.match(/^ +name: 'weir-harness\/([^']+)'/m)?.[1]
    if (!name) continue
    assert.doesNotMatch(row, /^ +disabled:/m)
    if (name === 'hashline-edit') assert.match(row, /^ +hideStockEdit: true$/m)
    if (name === 'skill-selection') assert.ok(row.includes(`readPresetId: ${preset}\n`))
    if (!['core', 'creative-guide', 'modes', 'intent-gate', 'mcp-manager'].includes(name)) names.push(name)
  }
  assert.equal(names.length, new Set(names).size, 'duplicate plugin row')
  return names
}

// Preserve multiplicity and origin; evaluating getAll is essential (definitions
// is unfiltered). An inherited host writer cannot satisfy an owned registration.
function scope(parent) {
  const providers = new Set(), denied = new Set()
  function visible(agent) {
    const inherited = parent?.visible(agent).filter(({ tool }) => !denied.has(tool.name)) ?? []
    return inherited.concat([...providers].flatMap(({ source, registry }) => registry.getAll(agent).map(tool => {
      assert.equal(registry.get(tool.name, agent), tool)
      return { source, tool }
    })))
  }
  function lookup(name, agent) {
    for (const { registry } of providers) {
      const tool = registry.get(name, agent)
      if (tool) return tool
    }
    if (!denied.has(name)) return parent?.lookup(name, agent)
  }
  function forSource(source) {
    const include = registry => {
      const provider = { source, registry }
      providers.add(provider)
      return () => providers.delete(provider)
    }
    return {
      include, guard: disposable,
      register: tool => include({ getAll: () => [tool], get: name => name === tool.name ? tool : undefined }),
      restrict: ({ deny }) => { deny.forEach(name => denied.add(name)); return noop },
      get: (name, agent) => (agent?.scope ?? api).lookup(name, agent),
    }
  }
  const api = { visible, forSource, lookup }
  return api
}

function leases(agent) {
  const owner = { id: 'holder', session: agent.id, label: 'owner' }
  const other = { id: 'other', session: 'other', label: 'requester' }
  const scope = '/inventory'
  const path = `${scope}/a.js`
  let notify
  const broker = createBroker({ onEvent: (id, event) => { if (id === 'a') notify(event) } })
  broker.connect('a'); broker.connect('b')
  const client = {
    onEvent: handler => { notify = handler; return noop },
    status: filter => broker.status(filter),
    supportsEvent: () => true,
    acquire: (owner, paths, scope) => broker.acquire({ connectionId: 'a', owner, paths, scope }),
    hold: (paths, minutes, owner) => broker.hold({ connectionId: 'a', owner, paths, minutes }),
    release: (owner, paths) => broker.release({ connectionId: 'a', owner, paths }),
    requestTransfer: (path, from) => checked(broker.request({ connectionId: 'a', path, from })),
    reply: args => checked(broker.reply({ connectionId: 'a', ...args })),
  }
  function checked(result) {
    if (!result.ok) throw Object.assign(new Error(result.code), result)
    return result
  }
  async function request() {
    assert.ok(broker.acquire({ connectionId: 'a', owner, scope, paths: [path] }).ok)
    const pending = broker.request({ connectionId: 'b', from: other, path })
    assert.equal(pending.state, 'pending')
    await setImmediate()
    return pending.requestId
  }
  return { client, request, ownerOf: () => owner, deliver: () => true }
}

function observation(session) {
  const entry = { seq: 1, masked: true, originalSeq: 0, originalCharCount: 5, toolName: 'read', callId: 'c', absoluteStep: 1, turn: 1, step: 1 }
  const events = ['saved', formatObservationPointer(entry, 2)].map((text, seq) => ({
    seq, type: 'tool/result', surfaceOp: seq ? { op: 'replace' } : 'append',
    data: { turn: 1, step: 1, message: { role: 'tool', id: 'result', toolCallId: 'c', source: { kind: 'tool', callId: 'c' }, content: [{ type: 'text', text }] } },
  }))
  session.seq = 2
  session.deriveEventMessage = event => event.data.message
  return {
    stateOf: target => ({ surfaceResults: target === session ? { 1: entry } : {} }),
    observeSession: id => id === session.id && ({ source: 'live', header: session.header, cursor: events.length - 1, events, [Symbol.dispose]: noop }),
    commit(type, data) {
      const event = { seq: events.length, type, data }
      events.push(event)
      session.seq = events.length
      return event
    },
  }
}

export async function mountPreset(t, preset) {
  const base = scope(), hooks = [], disposers = []
  t.after(async () => { for (const dispose of disposers.reverse()) await dispose() })
  const stock = { name: 'write', execute: () => assert.fail('stock writer') }
  base.forSource('host').register(stock)
  function agent(id, depth) {
    return { id, status: 'idle', ctx: {}, scope: scope(base), followup: async () => {}, steer: noop,
      session: { id, header: { id, delegationDepth: depth }, surface: { nodes: [] } } }
  }
  const root = agent(preset, 0), child = agent('child', 1)
  const agents = new Map([[root.id, root], [child.id, child]])
  const tracker = observation(root.session)
  const flags = { tasteLearningEnabled: false, lsp: { enabled: true } }
  const writes = []
  const services = {
    agents, weirSettings: { get: key => flags[key] },
    weirTasteBroker: { config: () => flags, recall: () => [{ entryId: 'known' }], remember: () => ({ entryId: 'saved' }) },
    sessionQuery: tracker,
    sessionProjections: {
      register: () => Object.assign(() => {}, { stateOf: tracker.stateOf }),
      getProjections(session, keys) {
        assert.equal(session, root.session)
        const seq = session.seq - 1
        const versions = { plan: 5, userQuestions: 2 }
        const values = { plan: { active: false, pending: false }, userQuestions: { active: [] } }
        return { asOfSeq: seq, values, meta: Object.fromEntries(keys.map(key =>
          [key, { seq, stateVersion: versions[key], registered: key in versions, error: false }])) }
      },
    },
  }
  const lease = leases(root)
  const editors = { withLeases: (_owner, paths, _scope, write) => { writes.push(paths); return write() } }
  const policy = { resolve: () => ({ workspaceRoot: '/inventory', mode: 'workspace-write' }) }
  for (const source of rows(preset)) {
    const plugin = await import(`weir-harness/${source}`)
    const tools = base.forSource(source)
    const ctx = {
      ...services, tools, get: key => key === 'tools' ? tools : services[key],
      reflect: { provide: (key, value) => { services[key] = value } },
      on: (event, handler) => { hooks.push({ event, source, handler }); return noop },
      effect: fn => { const off = fn(); if (typeof off === 'function') disposers.push(off) },
      emit: noop, systemPrompt: { section: disposable, variable: disposable },
      skills: { registerProvider: disposable }, llm: {}, subagents: {},
      fs: {
        sandboxMode: 'workspace-write', resolve: displayPath => ({ displayPath }),
        stat: () => ({ type: 'file', version: 1 }), readText: () => 'old', writeText: () => ({ version: 2 }),
      },
      waterfall: () => ({ kind: 'createIfAbsent' }),
      inject: (keys, fn) => { if (keys.includes('sandboxPolicy')) fn({ sandboxPolicy: policy }) },
    }
    // Production registration functions, with process-wide IPC and durable storage replaced.
    let apply = plugin.apply
    if (source === 'file-lease') apply = plugin.createFileLeasePlugin(lease).apply
    if (source === 'blackboard') apply = plugin.createBlackboardPlugin({ kernel: createBlackboardKernel })
    const config = { 'hashline-edit': { hideStockEdit: true, leaseClient: editors }, 'skill-selection': { readPresetId: preset } }
    const dispose = await apply(ctx, config[source] ?? {})
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  // Attribute agent-local registrations to the actual installing callback.
  async function within(agent, source, run) {
    const previous = agent.ctx.tools
    agent.ctx.tools = agent.scope.forSource(source)
    try { return await run() } finally { agent.ctx.tools = previous }
  }
  async function dispatch(source, event, agent) {
    for (const hook of hooks.filter(h => h.source === source && h.event === event)) {
      await within(agent, source, () => hook.handler({ agent }))
    }
  }
  for (const agent of [root, child]) {
    await dispatch('hashline-edit', 'agent/created', agent)
    await dispatch('todo-driver', 'agent/created', agent)
  }
  // The real task driver only admits a handoff after a committed input.
  // Keep the readback lease and projection cursor on the same session cut.
  function publish(type, data) {
    const event = tracker.commit(type, data)
    for (const hook of hooks.filter(h => h.source === 'todo-driver' && h.event === 'session/event')) {
      hook.handler(root.session, event)
    }
  }
  publish('turn/start', { turn: 2 })
  publish('user/message', { id: 'inventory-input', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'Exercise the tools.' }] })
  const visible = (agent = root) => agent.scope.visible(agent)
  const get = (name, agent = root) => visible(agent).find(row => row.tool.name === name)?.tool
  const lookup = (name, agent = root) => agent.scope.lookup(name, agent)
  const call = (name, args, agent = root) => get(name, agent).execute(args, { agent })
  const toggle = enabled => within(root, 'lsp', () => call('lsp', { enabled }))
  const request = () => within(root, 'file-lease', lease.request)
  const revokePromotion = () => dispatch('blackboard', 'agent/disposed', root)
  const promote = () => blackboardRemoteBridge().requestPromotion(root)
  return { visible, get, lookup, call, toggle, promote, revokePromotion, request, flags, root, child, stock, writes }
}
