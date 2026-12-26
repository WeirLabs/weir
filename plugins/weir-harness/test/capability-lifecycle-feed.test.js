// Per-mount Lifecycle Feed contract (mcp-management-deepening tasks 1.2/1.3).
// The owner is the unique token whose lazy manager accessor returns the calling
// manager face. Mount order, feed count and process-wide selection faces are not
// ownership evidence.
import { test, expect } from './helpers.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLifecycleFeedRegistry, lifecycleFeedRegistry } from '../src/capabilities/lifecycle-feed.js'
import { createLifecycleSnapshots, INHERITED_ORIGIN } from '../src/capabilities/lifecycle-snapshot.js'
import { createMcpGate } from '../src/capabilities/mcp-gate.js'
import { createMcpFacade } from '../src/capabilities/mcp-facade.js'
import { createMcpManager } from '../src/capabilities/mcp-manager.js'
import { createMcpRuntime } from '../src/capabilities/mcp-runtime.js'
import { openCapabilityStore } from '../src/capabilities/store/store.js'

function mountedRevision(tag) {
  return {
    tag,
    manager: null,
    lifecycle: {
      snapshotFor: sessionId => ({ state: 'ready', revision: 0, sessionId, mcpServers: [tag] }),
    },
  }
}

test('two distinct mounted revisions resolve their own lifecycle in either mount order', () => {
  for (const order of [['weir', 'weir-creative'], ['weir-creative', 'weir']]) {
    const registry = createLifecycleFeedRegistry()
    const revisions = Object.fromEntries(order.map(tag => [tag, mountedRevision(tag)]))
    const releases = order.map(tag => registry.register({
      lifecycle: revisions[tag].lifecycle,
      manager: () => revisions[tag].manager,
    }))
    try {
      // Selection may mount before its manager. Resolution is deliberately lazy.
      expect(registry.lifecycleFor(revisions[order[0]].manager)).toBeNull()
      revisions.weir.manager = { face: 'weir-manager' }
      revisions['weir-creative'].manager = { face: 'creative-manager' }
      for (const tag of order) {
        const lifecycle = registry.lifecycleFor(revisions[tag].manager)
        expect(lifecycle).toBe(revisions[tag].lifecycle)
        expect(lifecycle.snapshotFor(`${tag}-session`).mcpServers).toEqual([tag])
      }
    } finally {
      for (const release of releases.reverse()) release()
    }
  }
})

test('missing or ambiguous ownership fails closed without a sole-feed or mount-order fallback', () => {
  const registry = createLifecycleFeedRegistry()
  const first = mountedRevision('first')
  const second = mountedRevision('second')
  first.manager = { face: 'first' }
  second.manager = { face: 'second' }
  const foreign = { face: 'foreign' }
  const releaseFirst = registry.register({ lifecycle: first.lifecycle, manager: () => first.manager })
  try {
    expect(registry.lifecycleFor(foreign)).toBeNull()
    expect(registry.lifecycleFor(null)).toBeNull()
    const releaseAmbiguous = registry.register({ lifecycle: second.lifecycle, manager: () => first.manager })
    try {
      expect(registry.lifecycleFor(first.manager)).toBeNull()
      expect(registry.lifecycleFor(second.manager)).toBeNull()
    } finally { releaseAmbiguous() }
    expect(registry.lifecycleFor(first.manager)).toBe(first.lifecycle)
  } finally { releaseFirst() }
  expect(registry.lifecycleFor(first.manager)).toBeNull()
})

test('token disposal is idempotent and out-of-order disposal preserves siblings and replacements', () => {
  const registry = createLifecycleFeedRegistry()
  const oldRevision = mountedRevision('old')
  const sibling = mountedRevision('sibling')
  const replacement = mountedRevision('replacement')
  oldRevision.manager = sibling.manager = replacement.manager = null
  oldRevision.manager = { face: 'old' }
  sibling.manager = { face: 'sibling' }
  replacement.manager = oldRevision.manager
  const releaseOld = registry.register({ lifecycle: oldRevision.lifecycle, manager: () => oldRevision.manager })
  const releaseSibling = registry.register({ lifecycle: sibling.lifecycle, manager: () => sibling.manager })
  const releaseReplacement = registry.register({ lifecycle: replacement.lifecycle, manager: () => replacement.manager })

  expect(registry.lifecycleFor(oldRevision.manager)).toBeNull()
  releaseOld()
  releaseOld()
  expect(registry.lifecycleFor(oldRevision.manager)).toBe(replacement.lifecycle)
  expect(registry.lifecycleFor(sibling.manager)).toBe(sibling.lifecycle)
  releaseSibling()
  expect(registry.lifecycleFor(oldRevision.manager)).toBe(replacement.lifecycle)
  releaseReplacement()
  releaseSibling()
  expect(registry.lifecycleFor(oldRevision.manager)).toBeNull()
})

test('manager arrival and accessor recovery are observed on every adjudication', () => {
  const registry = createLifecycleFeedRegistry()
  const revision = mountedRevision('late')
  let available = false
  let calls = 0
  const manager = { face: 'late-manager' }
  const release = registry.register({
    lifecycle: revision.lifecycle,
    manager: () => {
      calls += 1
      if (!available) throw new Error('manager is not mounted yet')
      return manager
    },
  })
  try {
    expect(registry.lifecycleFor(manager)).toBeNull()
    available = true
    expect(registry.lifecycleFor(manager)).toBe(revision.lifecycle)
    expect(registry.lifecycleFor(manager)).toBe(revision.lifecycle)
    expect(calls).toBe(3)
  } finally { release() }
})

function bareManager(registry = { read: async () => ({ kind: 'absent', revision: 0 }) }, agents = new Map()) {
  const runtime = createMcpRuntime()
  const token = runtime.begin('docs', { generation: 1, incarnation: 'inc-docs', operationId: 'op-docs' })
  runtime.finish(token, 'mounted', { generation: 1, incarnation: 'inc-docs' })
  const services = new Map()
  const ctx = {
    get: () => undefined,
    on: () => {},
    reflect: { provide: (name, value) => services.set(name, value) },
    logger: { warn() {} },
  }
  const dispose = createMcpManager({
    runtime,
    registry,
    store: { read: async () => ({ kind: 'absent', revision: 0 }) },
    mount: {
      mounted: new Map([['docs', { generation: 1, state: 'mounted' }]]),
      sweepResidue: async () => [],
    },
    agents: { list: () => [...agents.values()], get: id => agents.get(id) ?? null },
    listRows: () => [],
    listEntryIds: () => [],
  })(ctx, {})
  return { face: services.get('weirMcpManager'), dispose }
}

async function mountedSession(agents) {
  const root = mkdtempSync(join(tmpdir(), 'weir-feed-session-'))
  const id = 'same-session'
  const store = openCapabilityStore({ root, platform: 'darwin' })
  await store.commit({ kind: 'selection', sessionId: id }, 0, () => ({
    skills: [], mcpServers: ['docs'], mcpIncarnations: { docs: 'inc-docs' },
  }))
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const inventory = { kind: 'ok', revision: 1, enabled: ['docs'], servers: {
    docs: { identity: 'docs', generation: 1, incarnation: 'inc-docs' },
  } }
  const registry = { read: async () => inventory }
  const { face, dispose } = bareManager(registry, agents)
  const release = lifecycleFeedRegistry.register({ lifecycle, manager: () => face })
  return { root, id, face, registry, inventory, lifecycle, release, dispose }
}

test('Classic manager refuses a retired agent even across a registry read and same-ID replacement', async () => {
  const { id, face, registry, inventory, lifecycle, release, dispose } = await mountedSession()
  const old = { session: { id } }
  const current = { session: { id } }
  const access = async agent => ({
    visible: face.gate.enabledFor(agent, 'docs'),
    admitted: await face.gate.admit(agent, 'docs', 1),
    permitted: (await face.gate.permit(agent, 'docs', 1)) !== null,
  })
  const denied = { visible: false, admitted: false, permitted: false }
  const allowed = { visible: true, admitted: true, permitted: true }
  try {
    lifecycle.agentCreated({ agent: old })
    expect(await access(old)).toEqual(denied)
    await lifecycle.ready(id)
    expect(await access(old)).toEqual(allowed)
    const read = Promise.withResolvers()
    registry.read = () => read.promise
    const pending = face.gate.permit(old, 'docs', 1)
    lifecycle.forget(old)
    lifecycle.agentCreated({ agent: current })
    await lifecycle.ready(id)
    read.resolve(inventory)
    expect({ old: await access(old), pending: await pending }).toEqual({ old: denied, pending: null })
    expect(await access(current)).toEqual(allowed)
    dispose()
    expect(await access(current)).toEqual(denied)
  } finally {
    release()
    dispose()
    lifecycle.close()
  }
})

async function checkFeedReplacement(sameAgent) {
  const agents = new Map()
  const { root, id, face, registry, inventory, lifecycle, release, dispose } = await mountedSession(agents)
  const { gate } = face
  const old = { session: { id } }
  const current = sameAgent ? old : { session: { id } }
  const replacement = createLifecycleSnapshots({ root, platform: 'darwin' })
  let detach
  try {
    agents.set(id, old)
    lifecycle.agentCreated({ agent: old })
    await lifecycle.ready(id)
    const held = await gate.permit(old, 'docs', 1)
    expect(gate.assertPermit(held)).toBe(true)
    const read = Promise.withResolvers()
    registry.read = () => read.promise
    const admitted = gate.admit(old, 'docs', 1)
    const pending = gate.permit(old, 'docs', 1)
    release()
    agents.set(id, current)
    replacement.agentCreated({ agent: current })
    await replacement.ready(id)
    detach = lifecycleFeedRegistry.register({ lifecycle: replacement, manager: () => face })
    read.resolve(inventory)
    expect(replacement.snapshotFor(id).mcpServers).toEqual(['docs'])
    expect(gate.enabledFor(current, 'docs')).toBe(true)
    expect(await gate.admit(current, 'docs', 1)).toBe(true)
    expect(gate.assertPermit(await gate.permit(current, 'docs', 1))).toBe(true)
    expect({ held: gate.assertPermit(held), admitted: await admitted, pending: await pending })
      .toEqual({ held: false, admitted: false, pending: null })
    if (!sameAgent) {
      const fresh = await gate.permit(old, 'docs', 1)
      expect({ visible: gate.enabledFor(old, 'docs'), admitted: await gate.admit(old, 'docs', 1), fresh, valid: gate.assertPermit(fresh) })
        .toEqual({ visible: false, admitted: false, fresh: null, valid: false })
    }
  } finally {
    detach?.()
    release()
    dispose()
    lifecycle.close()
    replacement.close()
  }
}

test('Classic feed replacement cannot lend the new same-ID owner selection to the old caller', () => checkFeedReplacement(false))

test('Classic admission cannot cross a feed replacement even for the same agent', () => checkFeedReplacement(true))

test('Classic permits require the issuing lifecycle and live caller at tool and resource handoff', async () => {
  const { root, id, face, lifecycle, release, dispose } = await mountedSession()
  const { gate } = face
  const replacement = createLifecycleSnapshots({ root, platform: 'darwin' })
  let detach
  const calls = { execute: 0, request: 0 }
  let tool, resource, retire = false
  const facade = createMcpFacade({
    identity: 'docs', generation: 1, drain: gate.drain, assertPermit: gate.assertPermit,
    host: {
      tools: { register(value) { tool = value } },
      mcpResources: { register(_, value) { resource = value } },
    },
    async admit(agent) {
      const permit = await gate.permit(agent, 'docs', 1)
      expect(gate.assertPermit(permit)).toBe(true)
      if (retire) queueMicrotask(() => lifecycle.forget(agent))
      return permit
    },
  })
  facade.tools.register({ name: 'lookup', execute() { calls.execute++; return 'ok' } })
  facade.mcpResources.register('docs', { request() { calls.request++; return 'ok' } })
  const handoff = async invoke => {
    const agent = { session: { id } }
    lifecycle.agentCreated({ agent })
    await lifecycle.ready(id)
    return invoke({}, { agent }).catch(error => error.code)
  }
  try {
    expect(await handoff(tool.execute)).toBe('ok')
    expect(await handoff(resource.request)).toBe('ok')
    expect(calls).toEqual({ execute: 1, request: 1 })
    retire = true
    const execute = await handoff(tool.execute)
    const request = await handoff(resource.request)
    const agent = { session: { id } }
    lifecycle.agentCreated({ agent })
    await lifecycle.ready(id)
    const permit = await gate.permit(agent, 'docs', 1)
    expect(gate.assertPermit(permit)).toBe(true)
    const copied = gate.assertPermit({ ...permit })
    release()
    const released = gate.assertPermit(permit)
    await replacement.prepare(id)
    detach = lifecycleFeedRegistry.register({ lifecycle: replacement, manager: () => face })
    expect(gate.enabledFor(agent, 'docs')).toBe(true)
    expect({ execute, request, calls, copied, released, remounted: gate.assertPermit(permit) }).toEqual({
      execute: 'mcp-admission-refused', request: 'mcp-admission-refused', calls: { execute: 1, request: 1 },
      copied: false, released: false, remounted: false,
    })
  } finally {
    detach?.()
    release()
    dispose()
    lifecycle.close()
    replacement.close()
  }
})

test('bare manager denies by default and a late selection feed admits only while owned', async () => {
  const { face, dispose } = bareManager()
  const agent = { session: { id: 'bare-session' } }
  let release = null
  try {
    // Runtime and incarnation are otherwise admissible: only lifecycle ownership
    // is absent. A bare manager must not borrow a process-wide/sole selection.
    expect(face.gate.enabledFor(agent, 'docs')).toBe(false)
    release = lifecycleFeedRegistry.register({
      lifecycle: {
        snapshotFor: sessionId => ({
          state: 'ready', sessionId, revision: 0,
          mcpServers: ['docs'], mcpIncarnations: { docs: 'inc-docs' },
        }),
      },
      manager: () => face,
    })
    expect(face.gate.enabledFor(agent, 'docs')).toBe(true)
    release()
    release = null
    expect(face.gate.enabledFor(agent, 'docs')).toBe(false)
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    release?.()
    dispose()
  }
})

test('owning lifecycle keeps accepted-before-inherited preload and inherited-only cold reads distinct', async () => {
  const rootA = mkdtempSync(join(tmpdir(), 'weir-feed-owner-a-'))
  const rootB = mkdtempSync(join(tmpdir(), 'weir-feed-owner-b-'))
  const storeA = openCapabilityStore({ root: rootA, platform: 'darwin' })
  const storeB = openCapabilityStore({ root: rootB, platform: 'darwin' })
  const sessionId = 'shared-cold-session'
  const incarnation = identity => `inc-${identity}`
  const payload = identities => ({
    skills: [], mcpServers: identities,
    mcpIncarnations: Object.fromEntries(identities.map(identity => [identity, incarnation(identity)])),
  })
  await storeA.commit({ kind: 'selection', sessionId }, 0, () => payload(['accepted-a']))
  await storeA.commit({ kind: 'inherited', sessionId }, 0, () => ({
    ...payload(['inherited-a']), origin: INHERITED_ORIGIN, capturedAt: 10,
    parent: { sessionId: 'parent-a', revision: 4 },
  }))
  await storeB.commit({ kind: 'inherited', sessionId }, 0, () => ({
    ...payload(['inherited-b']), origin: INHERITED_ORIGIN, capturedAt: 20,
    parent: { sessionId: 'parent-b', revision: 5 },
  }))

  const identities = ['accepted-a', 'inherited-a', 'inherited-b']
  const servers = Object.fromEntries(identities.map(identity => [identity, {
    identity, generation: 1, incarnation: incarnation(identity),
  }]))
  const registry = { read: async () => ({ kind: 'ok', revision: 1, enabled: identities, servers }) }
  const lifecycleA = createLifecycleSnapshots({ root: rootA, platform: 'darwin' })
  const lifecycleB = createLifecycleSnapshots({ root: rootB, platform: 'darwin' })
  const feed = createLifecycleFeedRegistry()
  const managerA = { face: 'a' }
  const managerB = { face: 'b' }
  const releaseA = feed.register({ lifecycle: lifecycleA, manager: () => managerA })
  const releaseB = feed.register({ lifecycle: lifecycleB, manager: () => managerB })
  const gateFor = manager => createMcpGate({
    registry,
    lifecycle: { snapshotFor: id => feed.lifecycleFor(manager)?.snapshotFor(id) ?? null },
    registrationFor: identity => servers[identity] ?? null,
  })
  const gateA = gateFor(managerA)
  const gateB = gateFor(managerB)
  const agent = { session: { id: sessionId } }
  try {
    await lifecycleA.prepare(sessionId)
    expect(await gateB.admit(agent, 'inherited-b', 1)).toBe(false)
    await lifecycleB.prepare(sessionId)
    expect(await gateA.admit(agent, 'accepted-a', 1)).toBe(true)
    expect(await gateA.admit(agent, 'inherited-a', 1)).toBe(false)
    expect(await gateB.admit(agent, 'inherited-b', 1)).toBe(true)
    expect(await gateB.admit(agent, 'accepted-a', 1)).toBe(false)

    const accepted = lifecycleA.snapshotFor(sessionId)
    const inherited = lifecycleB.snapshotFor(sessionId)
    expect(accepted?.mcpServers).toEqual(['accepted-a'])
    expect(accepted?.captured).toBeNull()
    expect(inherited?.mcpServers).toEqual(['inherited-b'])
    expect(inherited?.captured?.parentSessionId).toBe('parent-b')
  } finally {
    releaseA()
    releaseB()
  }
})
