import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const source = new URL('../src/', import.meta.url)

// Distinct ESM URL trees, including relative imports; the legacy tree is the
// released Git source, not a reconstruction of its receiver or bridge.
async function revision(host, module) {
  const scheme = 'weir-revision:'
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith(scheme)) return { url: specifier, shortCircuit: true }
      if (context.parentURL?.startsWith(scheme) && specifier.startsWith('.')) {
        return { url: new URL(specifier, context.parentURL).href, shortCircuit: true }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (!url.startsWith(scheme)) return next(url, context)
      const { hostname, pathname } = new URL(url)
      const text = hostname === 'next' ? readFileSync(new URL(`.${pathname}`, source), 'utf8')
        : execFileSync('git', ['show', `${hostname}:plugins/weir-harness/src${pathname}`], { encoding: 'utf8', cwd: fileURLToPath(source) })
      return { format: 'module', source: text, shortCircuit: true }
    },
  })
  try { return await import(host ? `${scheme}//${host}/capabilities/${module}.js` : new URL(`capabilities/${module}.js`, source)) }
  finally { hooks.deregister() }
}

const readEndpoint = 'weirCapabilities/receipt'
const mutationEndpoint = 'weirCapabilityMutations/mutate'

async function host(t) {
  const load = name => import(`${process.env.DSH_INSTALL_DIR}/../${name}/lib/index.js`)
  const { Context } = await load('cordis')
  const { Loader } = await load('cordis-plugin-loader')
  const { default: Group } = await load('cordis-plugin-group')
  const { SessionStore } = await load('dsh-session')
  const { SessionProjectionRegistry } = await load('dsh-session-projection')
  const { AgentPresetRegistry } = await load('dsh-agent-preset-registry')
  const { createScope } = await load('dsh-scope')
  const { TypertRegistry } = await load('dsh-typert-registry')
  const { TypertGatewayService } = await load('dsh-api-gateway')
  const ctx = new Context()
  ctx.baseUrl = source.href
  await ctx.plugin(Loader)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TypertRegistry)
  ctx.reflect.provide('remoteAccess', { decide: () => ({ kind: 'deny', reason: 'test-denial' }) })
  await ctx.plugin(TypertGatewayService)
  const agents = new Map()
  const sessions = new Set()
  ctx.reflect.provide('agents', agents)
  await ctx.plugin(AgentPresetRegistry, { default: 'weir' })
  const loader = ctx.get('loader')
  loader.builtins.group = Group
  const presets = ctx.get('agentPresets')
  const registerOwner = async (id, manager) => {
    loader.builtins[id] = ctx => {
      ctx.reflect.provide('weirMcpManager', manager)
    }
    const unregister = await presets.register({ id: 'weir', plugins: [
      { name: 'cordis:group', group: true, isolate: { weirMcpManager: true }, config: [{ name: `cordis:${id}` }] },
    ] })
    t.after(unregister)
    const agent = { id }
    const scope = createScope(ctx, agent)
    agent.ctx = scope.ctx
    await presets.mount(scope.ctx, 'weir')
    assert.strictEqual(presets.serviceFor(agent, 'weirMcpManager'), manager)
    sessions.add(id)
    agents.set(id, agent)
    const dropAgent = async () => { agents.delete(id); await scope.dispose() }
    t.after(dropAgent)
    return { unregister, dropAgent }
  }
  ctx.reflect.provide('sessionQuery', {
    async observeSession(id) {
      if (!sessions.has(id)) throw new Error('not found')
      return { header: { id }, projections: { values: { agentPreset: 'weir' } }, events: [], [Symbol.dispose]() {} }
    },
  })
  const peer = { principal: { kind: 'owner' }, interactions: 'none', signal: new AbortController().signal }
  const dispatch = (endpoint, sessionId, request) => ctx.get('typertGateway').dispatchRpc(endpoint, {
    args: { sessionId, ...(request === undefined ? {} : { request }) },
  }, peer.signal, peer)
  const mount = async plugin => {
    const fiber = ctx.plugin(plugin)
    t.after(() => fiber.dispose())
    await fiber
    return fiber
  }
  return { ctx, sessions, dispatch, mount, registerOwner }
}

const skip = !process.versions.electron || !process.env.DSH_INSTALL_DIR
const marker = name => ({ scope: 'weir-builtin', root: '/fixture', name, provenance: { kind: 'fixture' } })
const provider = name => ({ status: () => ({}), list: async () => ({ candidates: [{ identity: marker(name), name, selected: true }], complete: true }) })

function addFeed(remote, manager, marker, registryRevision, calls) {
  return remote.feedCapabilityReadBridge({
    readPresetId: 'weir', provider: provider(marker), mcpManager: () => manager,
    profileContext: () => ({ home: '/fixture', name: 'mixed-capability-test' }),
    mcpOperations: (session, { assertOwner }) => ({ execute: async () => {
      await assertOwner()
      calls.push(session.id)
      return { status: 'saved', saved: true, registryRevision }
    } }),
  })
}

const legacy = 'v2.7.3'
for (const retained of [false, true]) {
  test(`published ${legacy} ${retained ? 'retained' : 'idle'} receiver must not serve a new revision`, { skip }, async t => {
    const { ctx, dispatch, mount, registerOwner } = await host(t)
    const published = await revision(legacy, 'capability-remote')
    const current = await revision(null, 'capability-remote')
    const first = await mount(published)
    const legacyRead = ctx.get(published.CAPABILITY_READ_SERVICE_KEY)
    const legacyMutation = ctx.get(published.CAPABILITY_MUTATION_SERVICE_KEY)
    const legacyCalls = []
    const oldManager = {}
    const release = addFeed(published, oldManager, 'published', 11, legacyCalls)
    t.after(release)
    const old = await registerOwner('old', oldManager)
    const before = await dispatch(readEndpoint, 'old')
    assert.deepEqual(before.value?.effective.skills, ['published'], JSON.stringify(before))
    assert.equal((await dispatch(mutationEndpoint, 'old', { action: 'setDefault' })).value?.registryRevision, 11)
    await old.unregister()
    if (!retained) { await old.dropAgent(); release() }

    await mount(current)
    const currentCalls = []
    const manager = {}
    const releaseCurrent = addFeed(current, manager, 'current', 22, currentCalls)
    t.after(releaseCurrent)
    await registerOwner('new', manager)
    // Until withdrawal, the installed gateway still serves the legacy batch.
    const staleRead = await dispatch(readEndpoint, 'new')
    const staleMutation = await dispatch(mutationEndpoint, 'new', { action: 'setDefault' })
    if (retained) {
      assert.deepEqual(staleRead.value?.effective.skills, ['published'])
      assert.equal(staleMutation.value?.registryRevision, 11)
    } else {
      assert.match(staleRead.error?.message, /no feed/)
      assert.match(staleMutation.error?.message, /no feed/)
    }
    await first.dispose()
    assert.strictEqual(ctx.get(published.CAPABILITY_READ_SERVICE_KEY), legacyRead)
    assert.strictEqual(ctx.get(published.CAPABILITY_MUTATION_SERVICE_KEY), legacyMutation)

    const local = ctx.get('typert').local
    for (const { namespace, method, service } of current.capabilityContribution().invocations) {
      assert.equal(local.get(`${namespace}/${method}`).service, service)
    }
    const after = await dispatch(readEndpoint, 'new')
    assert.deepEqual(after.value?.effective.skills, ['current'], JSON.stringify(after))
    const write = await dispatch(mutationEndpoint, 'new', { action: 'setDefault' })
    assert.equal(write.value?.registryRevision, 22, JSON.stringify(write))
    if (retained) {
      const read = await dispatch(readEndpoint, 'old')
      assert.equal(read.ok, false)
      assert.match(read.error?.message, /unverified feed/)
      const mutate = await dispatch(mutationEndpoint, 'old', { action: 'setDefault' })
      assert.equal(mutate.ok, false)
      assert.match(mutate.error?.message, /unverified feed/)
    }
    assert.deepEqual(currentCalls, ['new'])
    assert.deepEqual(legacyCalls, retained ? ['old', 'new'] : ['old'])
  })
}

test('cold start and a second path-isolated revision use the same wire contract', { skip }, async t => {
  const { ctx, sessions, dispatch, mount, registerOwner } = await host(t)
  const current = await revision(null, 'capability-remote')
  const next = await revision('next', 'capability-remote')
  const calls = []
  const manager = {}
  const old = await registerOwner('current', manager)
  const release = addFeed(current, manager, 'current', 22, calls)
  t.after(release)
  const first = await mount(current)
  sessions.add('cold')
  assert.deepEqual((await dispatch(readEndpoint, 'cold')).value?.effective.skills, ['current'])
  assert.deepEqual((await dispatch(readEndpoint, 'current')).value?.effective.skills, ['current'])
  assert.equal((await dispatch(mutationEndpoint, 'current', { action: 'setDefault' })).value?.registryRevision, 22)
  await old.unregister()

  const nextManager = {}
  await registerOwner('next', nextManager)
  const releaseNext = addFeed(next, nextManager, 'next', 33, calls)
  t.after(releaseNext)
  const second = await mount(next)
  await first.dispose()
  assert.deepEqual((await dispatch(readEndpoint, 'cold')).value?.effective.skills, ['next'])
  assert.deepEqual((await dispatch(readEndpoint, 'next')).value?.effective.skills, ['next'])
  assert.equal((await dispatch(mutationEndpoint, 'next', { action: 'setDefault' })).value?.registryRevision, 33)
  assert.equal((await dispatch(readEndpoint, 'current')).ok, false)
  assert.equal((await dispatch(mutationEndpoint, 'current', { action: 'setDefault' })).ok, false)
  assert.deepEqual(calls, ['current', 'next'])
  await old.dropAgent()
  release()
  assert.deepEqual((await dispatch(readEndpoint, 'next')).value?.effective.skills, ['next'])
  releaseNext()
  assert.match((await dispatch(readEndpoint, 'next')).error?.message, /no feed/)
  await second.dispose()
  assert.equal(ctx.get(next.CAPABILITY_READ_SERVICE_KEY), undefined)
  assert.equal(ctx.get(next.CAPABILITY_MUTATION_SERVICE_KEY), undefined)
  assert.equal((await dispatch(readEndpoint, 'next')).error?.code, 'gateway/definition-unavailable')
  assert.equal((await dispatch(mutationEndpoint, 'next', { action: 'setDefault' })).error?.code, 'gateway/definition-unavailable')
})
