import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOfficeAdapter, officeDenials } from '../src/capabilities/skill-office-adapter.js'
import { discoverSkillInventory, resolveSkillRoots } from '../src/capabilities/skill-inventory.js'
import { createSkillSelectionPlugin } from '../src/capabilities/skill-selection-plugin.js'
import { createSkillSelectionProvider } from '../src/capabilities/skill-selection-provider.js'
import { flushAudit } from '../src/shared/audit.js'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'weir-office-'))
  t.after(async () => {
    await flushAudit(root)
    await rm(dir, { recursive: true, force: true })
  })
  const packages = join(dir, 'node_modules/@deepseek-ai')
  const anchor = join(packages, 'dsh/package.json')
  const root = join(packages, 'dsh-skill-office/assets')
  for (const name of ['dsh', 'dsh-skill-office']) {
    await mkdir(join(packages, name), { recursive: true })
    await writeFile(join(packages, name, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}` }))
  }
  await mkdir(join(root, 'office'), { recursive: true })
  const locator = join(root, 'office/SKILL.md')
  await writeFile(locator, '---\nname: office\ndescription: Office fixture\n---\nraw body')
  const raw = { name: 'office', description: 'Office fixture', provider: 'dsh-office', source: 'bundled', rank: 600,
    resourceBase: { kind: 'directory', path: join(root, 'office').replaceAll('\\', '/') },
    invocation: { modelInvocable: true, userInvocable: true }, locator }
  const upstream = { name: 'dsh-office', list: async () => [raw], get: async () => ({ ...raw, content: 'raw body\n\n## Python environment\n\nvalidated runtime' }) }
  const providers = new Map([['dsh-office', { provider: upstream }]])
  const adapter = createOfficeAdapter({ layers: { global: { providers } }, list() { throw new Error('merged catalog forbidden') } }, 'machine', anchor)
  return { adapter, providers, upstream, root, anchor, raw }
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
  assert.equal((await provider.get(selected)).content, 'raw body\n\n## Python environment\n\nvalidated runtime')
  providers.clear()
  assert.equal(await provider.get(selected), undefined)
  const missing = await provider.list()
  assert.equal(missing.complete, false)
  assert.ok(!missing.candidates.some(c => c.selected))
})

test('registration removal during get rejects a previously verified result and a replacement file', async t => {
  const { adapter, providers, upstream, raw } = await fixture(t)
  const load = upstream.get
  const [office] = (await adapter({})).candidates
  upstream.get = async () => { providers.clear(); return load() }
  assert.equal(await office.load({}), undefined)
  providers.set('dsh-office', { provider: upstream })
  const [fresh] = (await adapter({})).candidates
  upstream.get = async () => {
    await writeFile(raw.locator, '---\ndescription: new\n---\nchanged body')
    return load()
  }
  assert.equal(await fresh.load({}), undefined)
})

test('Office discovery rechecks the asset after an upstream list completes', async t => {
  const { adapter, upstream, raw } = await fixture(t)
  upstream.list = async () => {
    await writeFile(raw.locator, '---\ndescription: new\n---\nchanged body')
    return [raw]
  }
  assert.deepEqual(await adapter({}), { complete: false, candidates: [] })
})

test('Office rejects replacement content behind identical installation metadata', async t => {
  const { adapter, upstream, raw } = await fixture(t)
  const [office] = (await adapter({})).candidates
  upstream.get = async () => ({ ...raw, content: 'other body\n\n## Python environment\n\nvalidated runtime' })
  assert.equal(await office.load({}), undefined)
})

test('Office requires a continuous complete registration even during get', async t => {
  const { adapter, upstream, providers, raw } = await fixture(t)
  const get = upstream.get
  upstream.get = async () => {
    providers.set('dsh-office', { provider: upstream })
    return get()
  }
  const [office] = (await adapter({})).candidates
  assert.equal(await office.load({}), undefined)
  upstream.list = async () => ({ complete: false, candidates: [raw] })
  assert.deepEqual(await adapter({}), { complete: false, candidates: [] })
  upstream.list = async () => [raw, raw]
  assert.deepEqual(await adapter({}), { complete: false, candidates: [] })
})

test('a cached Office candidate cannot load after discovery silently becomes incomplete', async t => {
  const { adapter, upstream, raw } = await fixture(t)
  const [office] = (await adapter({})).candidates
  upstream.list = async () => ({ complete: false, candidates: [raw] })
  assert.equal(await office.load({}), undefined)
})

test('Office requires the same complete listing after the upstream read', async t => {
  for (const complete of [false, true]) {
    const { adapter, upstream, raw } = await fixture(t)
    const [office] = (await adapter({})).candidates
    const get = upstream.get
    upstream.get = async () => {
      upstream.list = async () => ({ complete, candidates: [complete ? { ...raw, description: 'changed' } : raw] })
      return get()
    }
    assert.equal(Boolean(await office.load({})), false)
  }
})
test('an aborted upstream get stops waiting and cannot return a late body', async t => {
  const { adapter, upstream } = await fixture(t)
  const [office] = (await adapter({})).candidates
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  const load = upstream.get
  upstream.get = async (_, options) => { entered.resolve(options.signal); await resume.promise; return load() }
  const controller = new AbortController()
  const result = office.load({ signal: controller.signal })
  const signal = await entered.promise
  controller.abort()
  try {
    await assert.rejects(result, { name: 'AbortError' })
    assert.equal(signal.aborted, true)
  } finally { resume.resolve() }
})

test('Office cannot borrow a valid asset from another installation', async t => {
  const { adapter, upstream } = await fixture(t)
  const other = await fixture(t)
  upstream.list = other.upstream.list
  await assert.rejects(adapter({}), /Unsupported Office provider candidate/)
})
test('hung Office queries keep their slots after cancellation and reject excess calls', async t => {
  const { adapter, upstream } = await fixture(t)
  const pending = Promise.withResolvers()
  const signals = []
  upstream.list = ({ signal }) => { signals.push(signal); return pending.promise }
  const timer = setTimeout(() => pending.resolve([]), 800)
  t.after(() => { clearTimeout(timer); pending.resolve([]) })
  const results = await Promise.allSettled(Array.from({ length: 16 }, () => adapter({}, null, { until: performance.now() + 250 })))
  assert.ok(signals.length > 0 && signals.length < 16)
  assert.ok(signals.every(signal => signal.aborted))
  assert.ok(results.every(result => result.status === 'rejected'))
  await assert.rejects(adapter({}), /busy/)
})

async function mounted(t) {
  const { adapter, root, anchor, providers } = await fixture(t)
  const roots = await resolveSkillRoots({ customSkillDirs: [root], includeDefaultRoots: false })
  const custom = (await discoverSkillInventory({ roots, machineId: 'machine' })).candidates[0].identity
  const official = (await adapter({})).candidates[0].identity
  assert.equal(custom.scope, 'custom')
  assert.equal(custom.root, official.root)
  assert.equal(custom.name, 'office')
  assert.notEqual(custom.opaqueId, official.opaqueId)
  const profile = { home: root, name: 'office', installAnchor: anchor }

  const handlers = new Map()
  const emit = (event, ...args) => { for (const handler of handlers.get(event) ?? []) handler(...args) }
  const masks = new Set()
  const tools = { restrict(mask) { masks.add(mask); return () => masks.delete(mask) } }
  const agent = { id: 'test', session: { id: 'test', header: { cwd: root } }, ctx: { tools } }
  let guard, provider
  const sibling = { ...agent, session: { id: 'other-preset' } }
  let command
  const services = { profileContext: profile, commands: { register(def) { command = def.handler } },
    agents: { get: () => agent, list: () => [agent, sibling] }, tools: { guard(fn) { guard = fn } } }
  const mount = new AbortController()
  const ctx = {
    get: key => services[key],
    effect: run => run(),
    skills: { layers: { global: { providers } }, registerProvider(create) { provider = create({ signal: mount.signal, invalidate: () => emit('skills/change') }) } },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
    },
  }
  // Apply opens its own stores. Exercise the supported POSIX path on Linux CI.
  if (process.platform === 'linux') t.mock.property(process, 'platform', 'darwin')
  createSkillSelectionPlugin({ inventory: () => discoverSkillInventory({ roots, machineId: 'machine' }) })(ctx, { machineId: 'machine' })
  let revision = 0
  const apply = async skills => {
    const result = await command({ agent, rawInput: `apply ${JSON.stringify({ requestId: `select-${revision}`, expectedRevision: revision, skills, mcpServers: [] })}` })
    assert.equal(JSON.parse(result.text).status, 'applied', result.text)
    revision++
  }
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
  await apply([structuredClone(official)])
  checkAccess(false)
  const signal = new AbortController().signal
  const lookup = { scope: agent, cwd: root, signal }
  const load = async () => provider.get((await provider.list(lookup)).candidates.find(c => c.identity), lookup)
  assert.ok((await load()).content)
  checkAccess(false)
  const execute = async () => {
    const exec = { agent, signal, name: 'skill', arguments: { name: 'office' } }
    const result = await handlers.get('tools/execute')[0](exec, async () => ({ value: await load(), isError: false }))
    assert.ok(result.value.content)
    return (override = {}) => emit('tools/result', exec, { ...result, ...override })
  }
  return { mount, agent, services, providers, load, checkAccess, handlers, emit, signal, root, command, provider, lookup, apply, official, custom, masks, execute }
}

test('a reader losing its live Agent during Office get receives no body', async t => {
  const { providers, services, agent, load, checkAccess } = await mounted(t)
  const upstream = providers.get('dsh-office').provider
  const get = upstream.get
  for (const owner of [undefined, { ...agent }]) {
    upstream.get = async () => { services.agents.get = () => owner; return get() }
    assert.equal(Boolean(await load()), false)
    assert.equal(services.agents.get(), owner)
    checkAccess(false)
    services.agents.get = () => agent
  }
})

for (const phase of ['before', 'after']) {
  test(`provider cancellation ${phase} successful delivery closes both Office gates`, async t => {
    const { mount, execute, checkAccess } = await mounted(t)
    const deliver = await execute()
    if (phase === 'before') mount.abort()
    deliver()
    if (phase === 'after') {
      checkAccess(true)
      mount.abort()
    }
    checkAccess(false)
  })
}
test('only delivered Office from the current selection lifts both gates', async t => {
  const { agent, services, providers, load, checkAccess, handlers, emit, signal, root, command, provider, lookup, apply, official, custom, masks, execute } = await mounted(t)
  const blocked = await execute()
  blocked({ isError: true })
  blocked()
  checkAccess(false)
  const altered = await execute()
  altered({ value: await load() })
  checkAccess(false)
  const mutation = { agent, signal, name: 'skill', arguments: { name: 'office' } }
  const changed = await handlers.get('tools/execute')[0](mutation, async () => ({ value: await load(), isError: false }))
  changed.value.resourceBase = { kind: 'directory', path: root }
  emit('tools/result', mutation, changed)
  checkAccess(false)
  const beforeRemoval = (await provider.list(lookup)).candidates.find(c => c.identity)
  const late = await execute()
  await apply([])
  await apply([official])
  late()
  checkAccess(false)
  assert.equal(await provider.get(beforeRemoval, lookup), undefined)
  const deliver = await execute()
  checkAccess(false)
  deliver()
  checkAccess(true)
  for (const rawInput of ['list', 'receipt']) {
    assert.equal((await command({ agent, rawInput })).kind, 'success')
    checkAccess(true)
  }
  const list = providers.get('dsh-office').provider.list
  providers.get('dsh-office').provider.list = async () => ({ complete: false, candidates: [] })
  const listed = await command({ agent, rawInput: 'list' })
  assert.equal(listed.kind, 'success')
  assert.ok(JSON.parse(listed.text).skills.some(row => row.identity?.opaqueId === custom.opaqueId))
  checkAccess(false)
  providers.get('dsh-office').provider.list = list
  await command({ agent, rawInput: 'receipt' })
  checkAccess(false)
  const recovered = await execute()
  recovered()
  checkAccess(true)
  await writeFile(join(root, 'office/SKILL.md'), '---\nname: office\ndescription: Office fixture\n---\nreplaced')
  await command({ agent, rawInput: 'receipt' })
  checkAccess(false)
  await writeFile(join(root, 'office/SKILL.md'), '---\nname: office\ndescription: Office fixture\n---\nraw body')
  await command({ agent, rawInput: 'receipt' })
  checkAccess(false)
  const reload = await execute()
  reload()
  checkAccess(true)
  const old = (await provider.list(lookup)).candidates.find(c => c.identity)
  providers.set('dsh-office', { ...providers.get('dsh-office') })
  emit('skills/change')
  assert.equal(await provider.get(old, lookup), undefined)
  checkAccess(false)
  await apply([custom])
  checkAccess(false)
  await apply([official])
  const active = await execute()
  active()
  checkAccess(true)
  const pending = await execute()
  const replacement = { ...agent, session: { ...agent.session }, ctx: { tools: { restrict: () => () => {} } } }
  services.agents.get = () => replacement
  emit('agent/created', { agent: replacement })
  pending()
  checkAccess(false)
  emit('agent/disposed', { agent: replacement })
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
