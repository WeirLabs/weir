import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import { createMcpManager } from '../src/capabilities/mcp-manager.js'
import { mcpFacadeBridgeFor } from '../src/capabilities/mcp-facade-plugin.js'

const agent = { session: { id: 'selected' } }
function fixture(ids, hooks = {}, config = {}) {
  const servers = Object.fromEntries(ids.map(identity => [identity, {
    identity, label: identity, generation: 1, incarnation: `registration-${identity}`,
    client: { transport: 'stdio', serverName: identity, command: 'fixture', args: [] },
  }]))
  const registry = { read: async () => ({ kind: 'ok', servers, revision: 1, enabled: [], warnings: [] }) }
  const lifecycle = { snapshotFor: () => ({ state: 'ready', mcpServers: ids,
    mcpIncarnations: Object.fromEntries(ids.map(id => [id, `registration-${id}`])) }) }
  const events = new Map(), services = {}, rows = new Map(), created = [], removed = []
  const root = {
    async create(options) {
      const { identity } = options.config[0].config
      created.push(identity)
      const fiber = {
        uid: 1, state: 2,
        async await() { await hooks.ready?.(identity) },
        async dispose() { await hooks.dispose?.(identity); fiber.uid = null; fiber.state = 5 },
      }
      rows.set(options.id, { options })
      rows.set(`${options.id}-client`, { options: options.config[1], fiber })
      mcpFacadeBridgeFor(options.id).onRegister(`mcp__${identity}__echo`)
      await hooks.create?.(identity)
    },
    async remove(id) { removed.push(id); rows.delete(id); rows.delete(`${id}-client`) },
  }
  const loader = { root, entries: () => rows.values(), store: {}, resolve: id => rows.get(id), await: async () => {} }
  root.tree = loader
  const dispose = createMcpManager({ registry, lifecycle, loader,
    processAdapter: { prepare: async client => { await hooks.prepare?.(client.serverName); return { client } } },
  })({ get: name => services[name], on: (event, fn) => events.set(event, fn),
    reflect: { provide: (name, value) => { services[name] = value } } }, config)
  const manager = services.weirMcpManager
  const states = async () => Object.fromEntries((await manager.list()).managed.map(row => [row.identity, row.state]))
  return { manager, states, created, removed, dispose, services, events, servers, loader, rows }
}

test('a selected healthy server admits calls and lists alongside starting and failed siblings', { timeout: 2000 }, async () => {
  const stuck = Promise.withResolvers()
  const f = fixture(['slow', 'bad', 'ok'], { ready(id) {
    if (id === 'slow') return stuck.promise
    if (id === 'bad') throw new Error('fixture discovery failed')
  } })
  const starting = f.manager.start()
  try {
    await turn()
    assert.equal(await f.manager.gate.admit(agent, 'ok', 1), true)
    assert.equal(await f.manager.gate.admit(agent, 'slow', 1), false)
    assert.deepEqual(await f.states(), { slow: 'starting', bad: 'degraded', ok: 'mounted' })
  } finally {
    stuck.resolve()
    await starting
    await f.manager.pauseForConnectors()
    await f.dispose()
  }
})
