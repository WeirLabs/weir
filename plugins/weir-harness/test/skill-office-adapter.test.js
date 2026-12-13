import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOfficeAdapter, isOfficialOfficeSkillIdentity, officeDenials } from '../src/capabilities/skill-office-adapter.js'
import { discoverSkillInventory, resolveSkillRoots } from '../src/capabilities/skill-inventory.js'
import { createSkillSelectionPlugin } from '../src/capabilities/skill-selection-plugin.js'
import { createSkillSelectionProvider } from '../src/capabilities/skill-selection-provider.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'weir-office-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'office'))
  const locator = join(root, 'office/SKILL.md')
  await writeFile(locator, '---\nname: office\ndescription: Office fixture\n---\nraw body')
  const raw = { name: 'office', description: 'Office', provider: 'dsh-office', source: 'bundled', rank: 600,
    invocation: { modelInvocable: true, userInvocable: true }, locator }
  const upstream = { list: async () => [raw], get: async () => ({ ...raw, content: 'body + validated runtime' }) }
  const providers = new Map([['dsh-office', { provider: upstream }]])
  const adapter = createOfficeAdapter({ layers: { global: { providers } }, list() { throw new Error('merged catalog forbidden') } }, 'machine')
  return { adapter, providers, upstream, root }
}

test('raw Office identity preserves the actual provider loader and runtime', async t => {
  const { adapter, providers } = await fixture(t)
  const inventory = await adapter({})
  const identity = inventory.candidates[0].identity
  assert.equal(identity.name, 'office')
  assert.equal(identity.portable, false)
  assert.deepEqual((await adapter({})).candidates[0].identity, identity)
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, readSelection: async () => [identity], inventory: adapter, denials: officeDenials })
  const selected = (await provider.list()).candidates.find(c => c.identity)
  assert.equal((await provider.get(selected)).content, 'body + validated runtime')
  providers.clear()
  assert.equal(await provider.get(selected), undefined)
})

test('a restored bundled identity is recognized before the adapter has observed it', async t => {
  const { adapter } = await fixture(t)
  const { identity } = (await adapter({})).candidates[0]
  // Fresh module instance, like a host restart with a persisted selection.
  const cold = await import('../src/capabilities/skill-office-adapter.js?cold')
  assert.equal(cold.isOfficialOfficeSkillIdentity(structuredClone(identity), 'machine'), true)
  assert.equal(cold.isOfficialOfficeSkillIdentity({ ...identity, opaqueId: 'other' }, 'machine'), false)
})

test('only bundled Office lifts the document mask and execution guard, even for identical file paths', async t => {
  const { adapter, root } = await fixture(t)
  const roots = await resolveSkillRoots({ customSkillDirs: [root], includeDefaultRoots: false })
  const custom = (await discoverSkillInventory({ roots, machineId: 'machine' })).candidates[0].identity
  const official = (await adapter({})).candidates[0].identity
  assert.equal(custom.scope, 'custom')
  assert.equal(custom.root, official.root)
  assert.equal(custom.name, 'office')
  assert.notEqual(custom.opaqueId, official.opaqueId)
  assert.equal(isOfficialOfficeSkillIdentity(custom, 'machine'), false)
  assert.equal(isOfficialOfficeSkillIdentity(official, 'machine'), true)
  assert.equal(isOfficialOfficeSkillIdentity(official, 'another-machine'), false)
  assert.equal(isOfficialOfficeSkillIdentity({ ...official, provenance: { source: 'foreign' } }, 'machine'), false)

  const handlers = new Map()
  const emit = (event, payload) => { for (const handler of handlers.get(event) ?? []) handler(payload) }
  const masks = new Set()
  const tools = { restrict(mask) { masks.add(mask); return () => masks.delete(mask) } }
  const agent = { session: { id: 'test', header: { cwd: root } }, ctx: { tools } }
  let guard, provider
  const sibling = { ...agent, session: { id: 'other-preset' } }
  const services = { agents: { list: () => [agent, sibling] }, tools: { guard(fn) { guard = fn } } }
  const ctx = {
    get: key => services[key],
    skills: { registerProvider(create) { provider = create({ invalidate: () => emit('skills/change') }) } },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
    },
  }
  let skills = [custom]
  const lifecycle = { agentCreated() {}, snapshotFor: id => id === 'test' ? { state: 'ready', skills } : null }
  createSkillSelectionPlugin({ lifecycle })(ctx, { machineId: 'machine' })
  const names = ['document_render', 'document_convert', 'document_recalculate']
  function checkAccess(allowed) {
    assert.deepEqual([...masks], allowed ? [] : [{ deny: names }])
    for (const name of names) {
      const denial = guard({ agent, name })
      if (allowed) assert.equal(denial, undefined)
      else assert.match(denial, /official bundled/)
    }
    assert.equal(guard({ agent, name: 'skill' }), undefined)
  }
  emit('agent/created', { agent })
  checkAccess(false)
  skills = [structuredClone(official)]
  emit('skills/change')
  checkAccess(true)
  const lookup = { scope: agent, cwd: root }
  provider.acceptSelection([], lookup)
  checkAccess(false)
  provider.acceptSelection([official], lookup)
  checkAccess(true)
  provider.acceptSelection([custom], lookup)
  checkAccess(false)
  emit('agent/disposed', { agent })
  assert.equal(masks.size, 0)
})

test('unselected, failed policy and failed discovery all retain the non-invocable office shadow', async t => {
  const { adapter } = await fixture(t)
  const identity = (await adapter({})).candidates[0].identity
  for (const readSelection of [async () => [], async () => { throw new Error('policy unreadable') }, async () => [identity]]) {
    const provider = createSkillSelectionProvider({ control: { invalidate() {} }, readSelection,
      inventory: async () => { throw new Error('discovery unavailable') }, denials: officeDenials })
    const result = await provider.list()
    assert.equal(result.candidates.length, 1)
    for (const candidate of result.candidates) {
      assert.deepEqual(candidate.invocation, { modelInvocable: false, userInvocable: false })
      assert.equal(await provider.get(candidate), undefined)
    }
  }
})

test('unsupported registry and malformed raw candidates fail explicitly', async t => {
  await assert.rejects(createOfficeAdapter({}, 'machine')({}), /registry is unavailable/)
  const { adapter, upstream } = await fixture(t)
  // A candidate claiming the unified office name with a foreign shape still fails closed.
  upstream.list = async () => [{ name: 'office', provider: 'somebody-else', source: 'bundled', locator: '/tmp/x' }]
  await assert.rejects(adapter({}), /Unsupported Office provider candidate/)
})

test('retired or foreign sibling Office skills are skipped, never an error', async t => {
  const { adapter, upstream } = await fixture(t)
  upstream.list = async () => [
    { name: 'office-docx', provider: 'dsh-office', source: 'bundled' },
    { name: 'office-render', provider: 'dsh-office', source: 'bundled' },
  ]
  const inventory = await adapter({})
  assert.deepEqual(inventory.candidates, [])
})

test('revocation during upstream load cannot publish a stale Office definition', async t => {
  const { adapter, upstream } = await fixture(t)
  const identity = (await adapter({})).candidates[0].identity
  let release
  const gate = new Promise(resolve => { release = resolve })
  upstream.get = async () => { await gate; return { name: 'office', content: 'stale' } }
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, readSelection: async () => [identity], inventory: adapter, denials: officeDenials })
  const selected = (await provider.list()).candidates.find(c => c.identity)
  const pending = provider.get(selected)
  provider.acceptSelection([])
  release()
  assert.equal(await pending, undefined)
  assert.equal((await provider.list()).candidates.every(c => !c.invocation.modelInvocable), true)
})
