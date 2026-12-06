import { createHash } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as brokerPlugin from '../../src/taste/broker-plugin.js'
import * as remotePlugin from '../../src/taste/remote-plugin.js'

const install = process.env.WEIR_TASTE_HOST_INSTALL

// Opt-in: run under the installed Electron's Node mode. The registry, its JSON
// domain, Cordis and Typert are installed code; agent/header data are fixtures.
test('installed profile registry and Typert dispatch the workspace owner contract', { skip: !install }, async t => {
  const load = name => import(pathToFileURL(join(install, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href)
  const { Context } = await load('cordis')
  const { Storage } = await load('dsh-storage')
  const backend = await load('dsh-storage-json')
  const domain = await load('dsh-storage-domain')
  const { WorkspaceRegistry } = await load('dsh-workspace')
  const { TypertRegistry } = await load('dsh-typert-registry')
  const { TypertGatewayService } = await load('dsh-api-gateway')
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'weir-taste-installed-')))
  const ctx = new Context()
  const agents = new Map()
  const headers = new Map()
  const fibers = []
  t.after(async () => {
    await ctx.get('weirTasteBroker')?.close()
    for (const fiber of fibers.reverse()) await fiber.dispose()
    assert.ok(home.startsWith(join(realpathSync(tmpdir()), 'weir-taste-installed-')))
    rmSync(home, { recursive: true, force: true })
  })
  for (const [name, value] of Object.entries({ profileContext: { home, name: 'isolated' }, agents,
    sessionQuery: { readSession: async id => ({ session: headers.get(id), inheritedEventCount: 0, events: [] }) }, llm: {}, fs: {},
    sessionPersistence: { list: async () => [] }, remoteAccess: {} })) ctx.reflect.provide(name, value)
  const mount = async (plugin, config) => {
    const fiber = ctx.plugin(plugin, config)
    fibers.push(fiber)
    await fiber.inertia
  }
  await mount(Storage)
  await mount(backend, { root: join(home, 'registry') })
  await mount(domain, { backend: 'json' })
  await mount(brokerPlugin)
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
  assert.equal((await ok('listWorkspaces', {})).workspaces.length, 2)
  assert.deepEqual((await ok('listWorkspaces', { sessionId: session.id })).defaultTarget, { scope: 'workspace', workspaceId: one.id })
  assert.deepEqual((await ok('listWorkspaces', { sessionId: 'cold-a' })).defaultTarget, { scope: 'workspace', workspaceId: one.id })
  const x = await ok('createEntry', { entry: tuple, sessionId: session.id })
  const y = await ok('createEntry', { entry: { ...tuple, prefer: 'B-specific test' }, target: { scope: 'workspace', workspaceId: two.id } })
  assert.equal((await ok('overview', { sessionId: session.id })).counts.active, 2)
  assert.equal((await ok('listEntries', { ownerId: y.ownerId }))[0].entryId, y.entryId)
  assert.deepEqual((await ok('listEntries', { ownerId: null })).map(row => row.entryId), [global.entryId])
  const render = () => broker.renderTier1({ agent: { session } })
  assert.match(render(), /A-specific/)
  const args = { ownerId: y.ownerId, workspaceId: one.id }
  const preview = await ok('previewWorkspaceBinding', args)
  assert.equal(preview.displacedOwner.ownerId, x.ownerId)
  assert.equal((await rpc('bindWorkspace', args)).error.code, 'BINDING_CONFIRMATION_REQUIRED')
  await ok('bindWorkspace', { ...args, confirmation: preview.confirmation })
  assert.match(render(), /B-specific/)
  assert.doesNotMatch(render(), /A-specific/)
  assert.equal((await ok('getEntry', { entryId: y.entryId })).revision, 1)
  await registry.delete(one.id)
  assert.doesNotMatch(render(), /B-specific/)
  assert.notEqual((await registry.create(a, 'Same')).id, one.id)
  assert.doesNotMatch(render(), /B-specific/)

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
  const added = await registry.create(checkout)
  // Domain changes are emitted before the provider publishes its final cache.
  // Await the broker's queued reconciliation by placing a write after it.
  await new Promise(resolve => setImmediate(resolve))
  await broker.entries.database.write(() => {})
  assert.equal((await ok('listWorkspaces', {})).owners.find(owner => owner.ownerId === gitOwner).workspaceId, added.id)
})
