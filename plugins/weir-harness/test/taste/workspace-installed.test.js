import { createHash } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as brokerPlugin from '../../src/taste/broker-plugin.js'
import * as remotePlugin from '../../src/taste/remote-plugin.js'
import { createChildComposition } from '../../src/delegate/child-composition.js'
import { createChildReplayIO } from '../../src/delegate/child-replay-io.js'
import { continuableLane, spawnGuardedChild } from '../../src/delegate/spawn-adapter.js'
import { createFakeChildAgent, createSpawnSurface } from '../helpers/spawn-harness.js'
import { childHistory, parentSelection } from '../helpers/child-admission.js'

const install = process.env.WEIR_TASTE_HOST_INSTALL

// Opt-in: run under the installed Electron's Node mode. The registry, its JSON
// domain, Cordis and Typert are installed code; session data and child activation are fixtures.
async function installedHost(t) {
  const load = name => import(pathToFileURL(join(install, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href)
  const { Context } = await load('cordis')
  const { Storage } = await load('dsh-storage')
  const backend = await load('dsh-storage-json')
  const domain = await load('dsh-storage-domain')
  const { WorkspaceRegistry } = await load('dsh-workspace')
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'weir-taste-installed-')))
  const ctx = new Context()
  const agents = new Map()
  const sessions = new Map()
  const headers = new Map()
  const fibers = []
  t.after(async () => {
    await ctx.get('weirTasteBroker')?.close()
    for (const fiber of fibers.reverse()) await fiber.dispose()
    assert.ok(home.startsWith(join(realpathSync(tmpdir()), 'weir-taste-installed-')))
    rmSync(home, { recursive: true, force: true })
  })
  const profileContext = { home, name: 'isolated' }
  for (const [name, value] of Object.entries({ profileContext, agents,
    sessions: { get: id => sessions.get(id), list: () => [...sessions.values()] },
    sessionQuery: { readSession: async id => ({ session: headers.get(id), inheritedEventCount: 0, events: [] }) }, llm: {}, fs: {},
    sessionPersistence: { list: async () => [] }, remoteAccess: {} })) ctx.reflect.provide(name, value)
  const mount = async (plugin, config) => {
    const fiber = ctx.plugin(plugin, config)
    fibers.push(fiber)
    await fiber.inertia
    return fiber
  }
  await mount(Storage)
  await mount(backend, { root: join(home, 'registry') })
  await mount(domain, { backend: 'json' })
  const brokerFiber = await mount(brokerPlugin)
  return { load, ctx, home, profileContext, agents, sessions, headers, mount, WorkspaceRegistry, brokerFiber }
}

test('installed profile registry and Typert dispatch the workspace owner contract', { skip: !install }, async t => {
  const { load, ctx, home, agents, headers, mount, WorkspaceRegistry } = await installedHost(t)
  const { TypertRegistry } = await load('dsh-typert-registry')
  const { TypertGatewayService } = await load('dsh-api-gateway')
  const broker = ctx.get('weirTasteBroker')
  assert.ok(broker)
  assert.equal(ctx.get('workspaceRegistry'), undefined)
  const tuple = { when: 'Drafting', prefer: 'A-specific test', over: 'Jargon', because: 'Readers scan', tier: 'hot' }
  const global = await broker.createEntry({ entry: { ...tuple, prefer: 'Universal rule' } })
  await mount(WorkspaceRegistry)
  await mount(TypertRegistry)
  await mount(TypertGatewayService)
  await mount(remotePlugin)
  const registry = ctx.get('workspaceRegistry')
  const a = join(home, 'a'), b = join(home, 'b'), alias = join(home, 'alias')
  mkdirSync(a); mkdirSync(b); symlinkSync(a, alias, 'junction')
  const one = await registry.create(a, 'Same'), two = await registry.create(b, 'Same')
  const session = { id: 'session-a', header: { id: 'session-a', cwd: alias } }
  agents.set(session.id, { session })
  headers.set('cold-a', { id: 'cold-a', cwd: a })
  assert.equal((await registry.resolveByPath(alias)).id, one.id)
  assert.equal(registry.get(two.id).id, two.id)
  assert.equal(registry.list().length, 2)
  const signal = new AbortController().signal
  const rpc = async (method, args) => {
    const result = await ctx.get('typertGateway').dispatchRpc(`weirTaste/${method}`, { args: { args } }, signal, { principal: { kind: 'owner' }, signal })
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  const ok = async (method, args) => { const r = await rpc(method, args); assert.equal(r.ok, true, JSON.stringify(r)); return r.value }
  assert.equal((await ok('readiness', {})).storage.state, 'ready')
  assert.equal((await ok('listWorkspaces', {})).workspaces.length, 2)
  assert.deepEqual((await ok('listWorkspaces', { sessionId: session.id })).defaultTarget, { scope: 'workspace', workspaceId: one.id })
  assert.deepEqual((await ok('listWorkspaces', { sessionId: 'cold-a' })).defaultTarget, { scope: 'workspace', workspaceId: one.id })
  const x = await ok('createEntry', { entry: tuple, sessionId: session.id })
  const y = await ok('createEntry', { entry: { ...tuple, prefer: 'B-specific test' }, target: { scope: 'workspace', workspaceId: two.id } })
  assert.equal((await ok('overview', { sessionId: session.id })).counts.active, 2)
  assert.equal((await ok('listEntries', { ownerId: y.ownerId }))[0].entryId, y.entryId)
  assert.deepEqual((await ok('listEntries', { ownerId: null })).map(row => row.entryId), [global.entryId])
  const render = () => broker.renderTier1({ agent: { session } })
  const frozenCard = render()
  assert.match(frozenCard, /A-specific/)
  const args = { ownerId: y.ownerId, workspaceId: one.id }
  const preview = await ok('previewWorkspaceBinding', args)
  assert.equal(preview.displacedOwner.ownerId, x.ownerId)
  assert.equal((await rpc('bindWorkspace', args)).error.code, 'BINDING_CONFIRMATION_REQUIRED')
  await ok('bindWorkspace', { ...args, confirmation: preview.confirmation })
  assert.equal(render(), frozenCard)
  const rebound = broker.peekSessionTasteDelta(session)
  assert.match(rebound.text, /Added or updated preferences:\n- .*B-specific/)
  assert.match(rebound.text, /No longer active in this session:\n- A-specific/)
  broker.commitSessionTasteDelta(session, rebound.nextDelivered)
  assert.equal((await ok('getEntry', { entryId: y.entryId })).revision, 1)
  await registry.delete(one.id)
  assert.match(broker.peekSessionTasteDelta(session).text, /No longer active in this session:\n- B-specific/)
  assert.notEqual((await registry.create(a, 'Same')).id, one.id)
  assert.match(broker.peekSessionTasteDelta(session).text, /No longer active in this session:\n- B-specific/)

  // Real storage domain changes can make an imported owner match later, even
  // if there is no session to trigger a runtime lookup.
  const gitOwner = '5a140000-0000-4000-8000-000000000001'
  const origin = 'example.test/team/repo'
  const hint = `repo_${createHash('sha256').update(origin).digest('hex').slice(0, 16)}`
  await ok('importSyncOps', { jsonl: JSON.stringify({ kind: 'weir-taste-op', formatVersion: 2, entity: 'suppression', op: 'upsert',
    suppressionId: '5a140000-0000-4000-8000-000000000002', originDeviceId: '5a140000-0000-4000-8000-000000000003', revision: 1,
    createdAt: 1, updatedAt: 1, deletedAt: null, owners: [{ ownerId: gitOwner, name: 'Imported', gitHint: hint }],
    payload: { ownerId: gitOwner, scope: 'workspace', entryId: null, fingerprint: 'b'.repeat(64), summary: 'Old rejection' } }) + '\n' })
  assert.equal((await ok('listWorkspaces', {})).owners.find(owner => owner.ownerId === gitOwner).workspaceId, null)
  const checkout = join(home, 'checkout')
  mkdirSync(join(checkout, '.git'), { recursive: true })
  writeFileSync(join(checkout, '.git', 'config'), `[remote "origin"]\nurl=https://${origin}.git\n`)
  const added = await registry.create(join(home, 'a'))
  await broker.reconcileWorkspaces()
  const before = broker.readiness().matching.generation
  await registry.environments.setResources(added.defaultEnvironmentId, [{ kind: 'dir', path: checkout }])
  // Domain changes are emitted before the provider publishes its final cache.
  // Wait for the registry-triggered round, not merely the storage queue.
  await new Promise(resolve => setImmediate(resolve))
  for (let n = 0; n < 250 && broker.readiness().matching.state === 'loading'; n++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(broker.readiness().matching.generation > before)
  assert.equal((await ok('listWorkspaces', {})).owners.find(owner => owner.ownerId === gitOwner).workspaceId, added.id)
})

test('fresh delegated Taste follows recorded parent membership, not the cwd alias, and replays frozen text', { skip: !install }, async t => {
  const { ctx, home, profileContext, agents, sessions, mount, WorkspaceRegistry, brokerFiber } = await installedHost(t)
  await mount(WorkspaceRegistry)
  const registry = ctx.get('workspaceRegistry')
  const broker = ctx.get('weirTasteBroker')
  const a = join(home, 'a'), b = join(home, 'b'), unowned = join(home, 'unowned'), alias = join(home, 'alias')
  for (const path of [a, b, unowned]) mkdirSync(path)
  symlinkSync(a, alias, 'junction')
  const one = await registry.create(a), two = await registry.create(b)
  const session = { id: 'parent', header: { id: 'parent', cwd: alias } }
  const parent = { id: session.id, session }
  sessions.set(session.id, session)
  await one.attachSession(session.id)

  const tuple = { when: 'Drafting', over: 'Jargon', because: 'Readers scan', tier: 'hot' }
  const global = await broker.createEntry({ entry: { ...tuple, prefer: 'Universal rule' } })
  const localA = await broker.createEntry({ entry: { ...tuple, prefer: 'A-specific test' }, target: { scope: 'workspace', workspaceId: one.id } })
  const localB = await broker.createEntry({ entry: { ...tuple, prefer: 'B-specific test' }, target: { scope: 'workspace', workspaceId: two.id } })
  const retarget = path => {
    rmSync(alias)
    symlinkSync(path, alias, 'junction')
  }
  retarget(b)
  assert.ok(one.sessionIds.includes(session.id), 'the registry still records the parent in A')
  assert.equal((await registry.resolveByPath(alias)).id, two.id, 'the same cwd now resolves to B')
  const recall = async from => new Set((await from.recall({}, session)).map(row => row.prefer))
  const parentTaste = await recall(broker)
  assert.deepEqual(parentTaste, new Set([global.prefer, localA.prefer]))
  const card = broker.renderTier1({ agent: parent })
  assert.match(card, /Universal rule/)
  assert.match(card, /A-specific test/)
  assert.doesNotMatch(card, /B-specific test/)

  agents.set(parent.id, parent)
  const selection = parentSelection(profileContext)
  t.after(selection.close)
  selection.register(parent)
  const history = childHistory(parent, 'child-1', 'Test child')
  ctx.reflect.provide('agentPresets', selection.agentPresets)
  Object.assign(ctx.get('sessionQuery'), history.sessionQuery)
  const delegate = { on: ctx.on.bind(ctx), get: key => ctx.get(key), subagents: history.subagents }
  ctx.on('agent/created', event => selection.lifecycle.agentCreated(event))
  const replayIO = createChildReplayIO(profileContext)
  t.after(() => replayIO.close())
  const lanes = { writerBindingOf: async () => 'unbound' }
  const listen = () => {
    return createChildComposition({ ctx: delegate, audit() {}, replayIO, checkOwner: owner => assert.equal(owner, parent),
      lanes: () => lanes, readTasteSlice: id => ctx.get('weirTasteBroker').loadChildSlice(id) })
  }
  const composition = listen()
  t.after(() => composition.dispose())
  const announce = (agent, source) => ctx.serial('agent/created', { agent, source })
  const setChildHeader = ({ agent }) => {
    agent.session.id = agent.id
    agent.session.header = { ...history.header }
    agents.set(agent.id, agent)
  }
  const surface = createSpawnSurface({ handlers: { 'agent/created': ({ agent, source }) => announce(agent, source) }, onChild: setChildHeader })
  const { childId } = await spawnGuardedChild({
    target: { persona: 'Synthetic child persona', label: 'Test child' }, tasteTarget: { targetKind: 'category', targetName: 'quick' },
    parent, prompt: [{ type: 'text', text: 'Synthetic task' }], signal: new AbortController().signal,
  }, continuableLane(), { ...surface, composition, tasteBroker: () => broker })
  const frozen = (await broker.loadChildSlice(childId))
  const fresh = surface.children[0].applied.sections[0].text
  assert.ok(frozen && fresh.endsWith(`\n\n${frozen}`), 'the activated child receives the persisted slice')
  assert.deepEqual(new Set([global, localA, localB].filter(row => frozen.includes(row.prefer)).map(row => row.prefer)), parentTaste,
    'the persisted slice matches parent recall, without preferences from B')

  retarget(unowned)
  await one.detachSession(session.id)
  assert.equal(await registry.resolveByPath(alias), undefined)
  composition.dispose()
  selection.lifecycle.forget(surface.children[0].agent)
  agents.delete(childId)
  await brokerFiber.dispose()
  await mount(brokerPlugin)
  const reopened = ctx.get('weirTasteBroker')
  assert.deepEqual(await recall(reopened), new Set([global.prefer]), 'the live parent no longer sees A')
  assert.equal((await reopened.loadChildSlice(childId)), frozen)
  const replay = listen()
  t.after(() => replay.dispose())
  const receipt = await replayIO.read(childId, alias)
  assert.equal(receipt.ok, true)
  const ready = await replay.prepareResume(parent, receipt.value, undefined, () => true)
  const resumed = await ready.deliver(async () => {
    const child = createFakeChildAgent(childId, { onChild: setChildHeader })
    await announce(child.agent, 'resume')
    return child
  })
  assert.equal(resumed.applied.sections[0]?.text, fresh, 'cold composition replays the exact frozen text')
})

test('shared main directory keeps only confirmed member bindings across environment changes', { skip: !install }, async t => {
  const { ctx, home, sessions, mount, WorkspaceRegistry } = await installedHost(t)
  await mount(WorkspaceRegistry)
  const registry = ctx.get('workspaceRegistry'), broker = ctx.get('weirTasteBroker')
  const a = join(home, 'a'), b = join(home, 'b')
  mkdirSync(a); mkdirSync(b)
  const one = await registry.create(a), two = await registry.create(b)
  const member = async (item, cwd) => {
    const session = { id: `session-${item.id}`, header: { cwd } }
    sessions.set(session.id, session)
    await item.attachSession(session.id)
    return session
  }
  const sa = await member(one, b), sb = await member(two, a)
  const entry = { when: 'Drafting', prefer: 'A-specific', over: 'Jargon', because: 'Readers scan', tier: 'hot' }
  const x = await broker.createEntry({ sessionId: sa.id, entry })
  const y = await broker.createEntry({ sessionId: sb.id, entry: { ...entry, prefer: 'B-specific' } })
  const original = broker.workspaces.targetForSession(sb)
  const change = path => registry.environments.setResources(two.defaultEnvironmentId, [{ kind: 'dir', path }])
  await change(a)
  assert.equal(broker.workspaces.current(original), false)
  const loose = { id: 'loose', header: { cwd: a } }
  assert.equal(broker.workspaces.targetForSession(loose), null)
  const visible = async session => (await broker.recall({}, session)).map(row => row.ownerId)
  assert.deepEqual(await visible(loose), [])
  assert.deepEqual(await visible(sa), [x.ownerId])
  assert.deepEqual(await visible(sb), [])
  await assert.rejects(broker.createEntry({ sessionId: sb.id, entry }), { code: 'WORKSPACE_NOT_FOUND' })
  await assert.rejects(broker.bindWorkspace({ workspaceId: two.id, ownerId: x.ownerId }), { code: 'WORKSPACE_NOT_FOUND' })
  await change(b)
  assert.deepEqual(await visible(sb), [y.ownerId])
  assert.deepEqual(await visible(loose), [x.ownerId])
  assert.equal((await broker.listEntries()).length, 2)
})
