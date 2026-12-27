import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnectorsMcpGate } from '../src/capabilities/connectors-mcp-gate.js'
import { CONNECTOR_INCARNATION } from '../src/capabilities/connectors-mcp.js'

const agent = (id, agentPreset = 'weir') => ({ session: { id, header: { agentPreset } } })
const a = agent('a'), b = agent('b')
const echo = { name: 'mcp__foo__echo' }, loader = { name: 'mcp__foo__load_tools' }
const ambiguous = { name: 'mcp__foo__bar__run' }, raw = { name: 'mcp__foobar__raw' }
const ready = (...mcpServers) => ({ state: 'ready', mcpServers })

function fixture({ fallback = false } = {}) {
  const selections = new Map([['a', ready('foo')], ['b', ready()]])
  const services = { connectors: {}, mcpManager: { list: () => ['foo', 'foo__bar'].map(name => ({ name, status: { state: 'connected' } })) } }
  const events = [], own = new Map(), listeners = new Map()
  // Simulate the Host's registrations view, which resolves agent-owned tools
  // before inherited ones, independently of the preset root.
  const registrations = {
    getAll(scope) { return [...(own.get(scope) ?? []), echo, loader, ambiguous, raw] },
    get(name, scope) { return this.getAll(scope).find(tool => tool.name === name) },
  }
  let root, guard
  const install = registry => { root = registry; registry.include(registrations) }
  const tools = {
    setRoot(registry) {
      if (fallback) throw Error('Only one root tool registry may be installed in each scope')
      install(registry)
    },
    setHosts: install, guard: callback => { guard = callback },
    get() { assert.fail('recursive tool lookup') }, getAll() { assert.fail('recursive tool enumeration') },
  }
  const ctx = { tools, get: name => services[name], emit: event => events.push(event), on: (name, fn) => listeners.set(name, fn) }
  if (!fallback) ctx[Symbol('dsh.scope')] = {}
  const gate = createConnectorsMcpGate({ ctx, lifecycle: { snapshotFor: id => selections.get(id) } })
  const assemble = async (context, sections) => {
    const result = { sections }
    assert.equal(await listeners.get('system-prompt/assemble')({}, context, async () => result), result)
    return sections.map(section => section.text)
  }
  return { root, guard, gate, assemble, services, events, own, registrations, selections }
}

test('headless gate reserves the root for a later native registry; preset gates select their own root', () => {
  const calls = []
  const tools = { setHosts: () => calls.push('hosts'), setRoot: () => calls.push('root') }
  const scope = Symbol('dsh.scope')
  createConnectorsMcpGate({ ctx: { tools } })
  createConnectorsMcpGate({ ctx: { tools, [scope]: undefined } })
  assert.deepEqual(calls, ['hosts', 'hosts'])
  createConnectorsMcpGate({ ctx: { tools, [scope]: {} } })
  createConnectorsMcpGate({ ctx: Object.create({ tools, [scope]: {} }) })
  createConnectorsMcpGate({ ctx: { tools: { setRoot: tools.setRoot } } })
  assert.deepEqual(calls.slice(2), ['root', 'root', 'root'])
})

test('preset root preserves exact definitions and isolates live snapshots, including blocked and Classic incarnations', () => {
  const { root, guard, gate, events, selections } = fixture()
  assert.equal(root.get(echo.name, a), echo)
  assert.equal(root.getAll(a)[0], echo)
  assert.equal(root.get(echo.name, b), undefined)
  assert.deepEqual(root.getAll(b), [raw])
  assert.match(guard({ agent: b, name: echo.name }), /foo.*Select and Apply/)
  selections.set('b', { ...ready('foo'), mcpIncarnations: { foo: CONNECTOR_INCARNATION } })
  gate.notifyChange()
  assert.deepEqual(events, ['tools/change'])
  assert.equal(root.get(echo.name, b), echo)
  for (const snapshot of [null, { state: 'blocked', mcpServers: ['foo'] }, { ...ready('foo'), mcpIncarnations: { foo: 'classic-id' } }]) {
    selections.set('b', snapshot)
    assert.equal(root.get(echo.name, b), undefined)
  }
  const child = agent('child')
  child.session.header.parentSession = 'a'
  for (const delegationDepth of [0, 1]) {
    child.session.header.delegationDepth = delegationDepth
    assert.equal(root.get(echo.name, child), undefined)
    assert.deepEqual(root.getAll(child), [raw])
    for (const name of [echo.name, 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) {
      assert.match(guard({ agent: child, name, arguments: { server: 'foo' } }), /foo/)
    }
  }
  selections.set('child', ready())
  assert.equal(root.get(echo.name, child), undefined)
})

test('revocation hides the on-demand loader and even tools retained by the agent layer', () => {
  const { root, own, guard, selections, registrations } = fixture()
  assert.equal(root.get(loader.name, a), loader)
  const loaded = { name: 'mcp__foo__loaded' }
  own.set(a, [loaded])
  assert.equal(root.get(loaded.name, a), loaded)
  assert.equal(guard({ name: loaded.name, agent: a }), undefined)
  selections.set('a', ready())
  for (const tool of [loader, loaded]) {
    assert.equal(registrations.get(tool.name, a), tool)
    assert.equal(root.get(tool.name, a), undefined)
    assert.ok(!root.getAll(a).includes(tool))
    assert.match(guard({ name: tool.name, agent: a }), /foo/)
  }
})

test('ambiguous ownership requires both matching names; unrelated prefixes remain unmanaged', () => {
  const { root, guard, selections } = fixture()
  for (const selected of ['foo', 'foo__bar']) {
    selections.set('a', ready(selected))
    assert.equal(root.get(ambiguous.name, a), undefined)
    assert.ok(guard({ agent: a, name: ambiguous.name }))
    assert.equal(root.get(raw.name, a), raw)
  }
  selections.set('a', ready('foo', 'foo__bar'))
  assert.equal(root.get(ambiguous.name, a), ambiguous)
  assert.equal(guard({ agent: a, name: ambiguous.name }), undefined)
})

test('resource guards check only the requested official server, including a disconnected selection', () => {
  const { guard, services, root } = fixture()
  for (const name of ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) {
    const exec = (agent, server) => guard({ name, agent, arguments: { server } })
    assert.equal(exec(a, 'foo'), undefined)
    assert.equal(exec(b, 'raw'), undefined)
    assert.match(exec(b, 'foo'), /foo/)
    assert.match(exec(a, 'foo__bar'), /foo__bar/)
  }
  services.mcpManager.list = () => [{ name: 'foo', status: { state: 'reconnecting' } }]
  assert.equal(root.get(echo.name, a), undefined)
  assert.match(guard({ agent: a, name: 'read_mcp_resource', arguments: { server: 'foo' } }), /foo/)
})

test('waterfall filters the returned assembly and keeps empty sections for retirement', async () => {
  const { assemble } = fixture()
  const resource = text => ({ name: 'mcp-resource-servers', text })
  const sections = ['mcp:foo', 'mcp:foo__bar', 'mcp:foo__bar:tools', 'mcp:raw', 'other'].map(name => ({ name, text: name }))
  sections.push(resource('Use the server argument: ["foo","foo__bar","raw"].'))
  assert.deepEqual(await assemble({ scope: a }, sections), ['mcp:foo', '', '', 'mcp:raw', 'other', 'Use the server argument: ["foo","raw"].'])
  assert.deepEqual(await assemble({ session: b.session }, [resource('server argument: ["foo","foo__bar"].')]), [''])
})

test('Classic and unscoped calls pass through; headless fallback never filters other presets', async () => {
  const { root, services, registrations, guard, assemble } = fixture({ fallback: true })
  const other = agent('standard-session', 'standard')
  for (const scope of [other, undefined]) {
    assert.deepEqual(root.getAll(scope), registrations.getAll(scope))
    assert.equal(guard({ name: echo.name, agent: scope }), undefined)
    assert.deepEqual(await assemble({ scope }, [{ name: 'mcp:foo', text: 'instructions' }]), ['instructions'])
  }
  assert.equal(root.get(echo.name, b), undefined)
  delete services.connectors
  assert.equal(root.get(echo.name, b), echo)
  assert.equal(guard({ name: echo.name, agent: b }), undefined)
  assert.deepEqual(await assemble({ scope: b }, [{ name: 'mcp:foo', text: 'instructions' }]), ['instructions'])
})
