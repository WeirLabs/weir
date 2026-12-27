import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import {
  createCapabilityMutationService,
  createCapabilityReadService,
  feedCapabilityReadBridge,
} from '../src/capabilities/capability-remote.js'
import { createSkillScanPathRegistry } from '../src/capabilities/skill-scan-path-registry.js'
import { createNodeFs, instrumentFs } from '../src/capabilities/store/fs-adapter.js'
import { openCapabilityStore } from '../src/capabilities/store/store.js'
import { createStubLiveness } from './helpers/stub-liveness.js'
import { storePlatformSkip } from './helpers.js'

const platform = process.platform === 'win32' ? 'win32' : 'darwin'

function pathRemoteFixture(t) {
  const base = realpathSync(tmpdir())
  const root = mkdtempSync(join(base, 'weir-path-remote-'))
  const profiles = {
    one: { home: root, name: 'one' },
    two: { home: root, name: 'two' },
  }
  const presets = new Map()
  const agents = new Map()
  const mounts = new Map()
  const releases = []
  const invalidations = []
  const appends = []
  const resumes = []

  function mount(label, readPresetId, profile, onSourceChanged = undefined) {
    const manager = { label }
    const faces = {
      readPresetId,
      provider: {
        sourceChanged() { invalidations.push(label); onSourceChanged?.() },
        status: () => ({}),
        list: async () => ({ candidates: [], complete: true }),
      },
      inventory: async () => ({ candidates: [], roots: [], complete: true }),
      profileContext: () => typeof profile === 'function' ? profile() : profile,
      mcpManager: () => manager,
    }
    releases.push(feedCapabilityReadBridge(faces))
    return { label, manager, faces }
  }

  function bind(sessionId, feed) {
    presets.set(sessionId, feed.faces.readPresetId)
    const ctx = { sessionId }
    agents.set(sessionId, { id: sessionId, ctx })
    mounts.set(ctx, { weirMcpManager: feed.manager })
  }

  const observeSession = async sessionId => {
    const presetId = presets.get(sessionId)
    if (!presetId) throw new Error('unknown session')
    return {
      header: { id: sessionId, cwd: root, agentPreset: presetId },
      projections: { values: { agentPreset: presetId } },
      events: [],
      session: { append: (...args) => { appends.push(args) } },
      agent: { resume: (...args) => { resumes.push(args) } },
      [Symbol.dispose]() {},
    }
  }
  const deps = {
    observeSession,
    agents: () => ({ get: id => agents.get(id) }),
    agentPresets: () => ({ serviceFor: (agent, name) => mounts.get(agent.ctx)?.[name] }),
  }
  const openStore = profile => openCapabilityStore({ profileContext: profile, platform, liveness: createStubLiveness() })
  const read = createCapabilityReadService(deps)
  const mutations = createCapabilityMutationService(deps)
  t.after(() => {
    for (const release of releases.reverse()) release()
    assert.equal(dirname(resolve(root)), base)
    rmSync(root, { recursive: true, force: true })
  })
  return { root, profiles, presets, invalidations, appends, resumes, deps, openStore, read, mutations, mount, bind }
}

for (const change of ['Agent', 'Profile', 'Profile during observation', 'equivalent Profile']) {
  test(`path admission binds the original owner before first sampling: ${change}`, { skip: storePlatformSkip }, async t => {
    const f = pathRemoteFixture(t)
    let profile = { ...f.profiles.one }
    const feed = f.mount('owner', 'weir', () => profile)
    f.bind('s', feed)
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const writer = createCapabilityMutationService({ ...f.deps, async observeSession(id) {
      entered.resolve()
      await gate.promise
      return f.deps.observeSession(id)
    } })
    const attempt = writer.skillPathAdd('s', { path: f.root, expectedRevision: 0 })
    if (change === 'Profile during observation') await entered.promise
    if (change === 'Agent') f.bind('s', feed)
    else if (change === 'equivalent Profile') profile = { ...profile }
    else profile.name = f.profiles.two.name
    gate.resolve()
    const result = await attempt.catch(error => error)
    const equivalent = change === 'equivalent Profile'
    for (profile of [f.profiles.two, f.profiles.one]) {
      assert.equal((await f.read.skillPaths('s')).revision, equivalent && profile === f.profiles.one ? 1 : 0)
    }
    if (equivalent) assert.equal(result.saved, true)
    else assert.equal(result.code, 'owner-changed')
    assert.deepEqual(f.resumes, [])
    assert.deepEqual(f.appends, [])
  })
}
for (const phase of ['file', 'final', 'cancel', 'peer write']) {
  test(`48 staggered path calls sample at most one latest refresh: ${phase}`, { skip: storePlatformSkip }, async t => {
    const f = pathRemoteFixture(t)
    const feed = f.mount('normal', 'weir', f.profiles.one)
    f.bind('a', feed)
    f.bind('peer', feed)
    assert.equal((await f.mutations.skillPathAdd('peer', { path: f.root, expectedRevision: 0 })).saved, true)
    const entered = Promise.withResolvers()
    const gate = Promise.withResolvers()
    const controller = new AbortController()
    let samples = 0, observations = 0
    const fs = instrumentFs(createNodeFs(), async (op, args, step) => {
      if (op !== 'readText' || step !== 'after' || !args[0].endsWith('scan-paths.json')) return
      samples++
      if (phase !== 'final') { entered.resolve(); await gate.promise }
    })
    const service = createCapabilityReadService({ ...f.deps,
      store: profileContext => openCapabilityStore({ profileContext, platform, fs, liveness: createStubLiveness() }),
      async observeSession(id) {
        if (++observations % 2 === 0 && phase === 'final') { entered.resolve(); await gate.promise }
        return f.deps.observeSession(id)
      },
    })
    const reads = [service.skillPaths('a', controller.signal).catch(error => error)]
    await entered.promise
    try {
      if (phase === 'peer write') assert.equal((await f.mutations.skillPathRemove('peer', { path: f.root, expectedRevision: 1 })).revision, 2)
      for (let i = 1; i < 48; i++) {
        reads.push(service.skillPaths('a').catch(error => error))
        await turn()
      }
      if (phase === 'cancel') controller.abort()
    } finally { gate.resolve() }
    const results = await Promise.all(reads)
    assert.equal(results.at(-1).revision, phase === 'peer write' ? 2 : 1)
    assert.ok(results.filter(r => r.status === 'ok').length >= 32)
    if (phase === 'cancel') assert.equal(results[0].code, 'channel-unavailable')
    assert.equal(samples, 2)
    assert.equal(observations, phase === 'cancel' ? 3 : 4)
  })
}
test('a published peer change can be read before a stalled final ownership check returns', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  const feed = f.mount('normal', 'weir', f.profiles.one)
  f.bind('a', feed)
  f.bind('peer', feed)
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let calls = 0
  const reader = createCapabilityReadService({ ...f.deps, async observeSession(id) {
    if (++calls === 2) { entered.resolve(); await gate.promise }
    return f.deps.observeSession(id)
  } })
  const earlier = reader.skillPaths('a').catch(error => error)
  await entered.promise
  const guard = setTimeout(gate.resolve, 2000)
  try {
    assert.equal((await f.mutations.skillPathAdd('peer', { path: f.root, expectedRevision: 0 })).saved, true)
    const winner = await Promise.race([reader.skillPaths('a'), gate.promise])
    assert.equal(winner?.revision, 1)
    assert.equal(calls, 4)
  } finally { clearTimeout(guard); gate.resolve(); await earlier }
  assert.equal((await earlier).revision, 0)
})
test('cross-turn path refreshes leave room for conditions and sample queued reads after a peer write', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  const feed = f.mount('normal', 'weir', f.profiles.one)
  f.bind('a', feed)
  f.bind('peer', feed)
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const firstLease = Promise.withResolvers()
  const second = Promise.withResolvers()
  const seen = new Set()
  let finals = 0
  const service = createCapabilityReadService({ ...f.deps, async observeSession(id, options) {
    // Admit the independent refresh before the first payload is sampled.
    if (!seen.size) { entered.resolve(); await firstLease.promise }
    if (seen.has(options.signal)) {
      finals++
      if (finals === 2) second.resolve()
      if (finals <= 2) await gate.promise
    }
    seen.add(options.signal)
    return f.deps.observeSession(id)
  } })
  const reads = [service.skillPaths('a').catch(error => error)]
  await entered.promise
  try {
    for (let i = 0; i < 47; i++) {
      if (i === 46) assert.equal((await f.mutations.skillPathAdd('peer', { path: f.root, expectedRevision: 0 })).saved, true)
      reads.push(service.skillPaths('a').catch(error => error))
      await turn()
      if (!i) { firstLease.resolve(); await second.promise }
    }
    assert.ok(seen.size <= 2, `started ${seen.size} reads`)
    assert.equal(finals, 2)
    await service.conditions('a')
  } finally {
    firstLease.resolve()
    gate.resolve()
    await Promise.all(reads)
  }
  assert.equal((await reads.at(-1)).revision, 1)
  assert.equal(finals, 4)
})

test('path remotes preserve exact owners, CAS, same-Profile multi-revision invalidation and transcript silence', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  const old = f.mount('normal-old', 'weir', f.profiles.one)
  const current = f.mount('normal-new', 'weir', f.profiles.one)
  const creative = f.mount('creative-current', 'weir-creative', f.profiles.one)
  const foreign = f.mount('creative-foreign', 'weir-creative', f.profiles.two)
  f.bind('old-session', old)
  f.bind('new-session', current)
  f.bind('creative-session', creative)
  f.bind('foreign-session', foreign)
  mkdirSync(join(f.root, 'library'))
  mkdirSync(join(f.root, 'other'))
  const canonical = realpathSync(join(f.root, 'library'))

  assert.deepEqual(await f.read.skillPaths('old-session'), { status: 'ok', revision: 0, paths: [] })
  const saved = await f.mutations.skillPathAdd('old-session', { path: join(f.root, 'library'), expectedRevision: 0 })
  assert.deepEqual(saved, { status: 'saved', saved: true, revision: 1, paths: [canonical], error: null })
  assert.deepEqual(f.invalidations, ['normal-old', 'normal-new', 'creative-current'])
  assert.deepEqual(await f.read.skillPaths('new-session'), { status: 'ok', revision: 1, paths: [canonical] })
  assert.deepEqual(await f.read.skillPaths('creative-session'), { status: 'ok', revision: 1, paths: [canonical] })
  assert.deepEqual(await f.read.skillPaths('foreign-session'), { status: 'ok', revision: 0, paths: [] })

  const stale = await f.mutations.skillPathAdd('new-session', { path: join(f.root, 'other'), expectedRevision: 0 })
  assert.equal(stale.status, 'revision-conflict')
  assert.equal(stale.saved, false)
  assert.equal(stale.revision, 1)
  assert.deepEqual(stale.paths, [canonical])
  const duplicate = await f.mutations.skillPathAdd('new-session', { path: canonical, expectedRevision: 1 })
  assert.equal(duplicate.status, 'duplicate')
  assert.equal(duplicate.saved, false)
  assert.equal(f.invalidations.length, 3, 'failed writes and no-ops do not broaden or invalidate discovery')

  const removed = await f.mutations.skillPathRemove('old-session', { path: canonical, expectedRevision: 1 })
  assert.deepEqual(removed, { status: 'removed', saved: true, revision: 2, paths: [], error: null })
  assert.deepEqual(f.invalidations, [
    'normal-old', 'normal-new', 'creative-current',
    'normal-old', 'normal-new', 'creative-current',
  ])
  assert.deepEqual(await f.read.skillPaths('new-session'), { status: 'ok', revision: 2, paths: [] })
  assert.deepEqual(await f.read.skillPaths('foreign-session'), { status: 'ok', revision: 0, paths: [] })
  assert.deepEqual(f.appends, [])
  assert.deepEqual(f.resumes, [])
})

test('a corrupt registry is a read value and a failed remote write, never an empty fallback', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  const owner = f.mount('owner', 'weir', f.profiles.one)
  f.bind('s', owner)
  const dir = join(f.root, 'weir', 'profiles', 'one', 'capabilities', 'skills')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'scan-paths.json'), 'not json')
  mkdirSync(join(f.root, 'library'))

  const read = await f.read.skillPaths('s')
  assert.equal(read.status, 'unavailable')
  assert.equal(read.error.code, 'corrupt')
  const result = await f.mutations.skillPathAdd('s', { path: join(f.root, 'library'), expectedRevision: 0 })
  assert.equal(result.status, 'unreadable')
  assert.equal(result.saved, false)
  assert.deepEqual(f.invalidations, [])
  assert.equal(readFileSync(join(dir, 'scan-paths.json'), 'utf8'), 'not json')
  assert.deepEqual(f.appends, [])
})


test('landed invalidation failure reports saved facts, attempts every same-Profile provider, and never rolls back', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  const owner = f.mount('broken-owner', 'weir', f.profiles.one, () => { throw new Error('invalidate broke') })
  const siblingRevision = f.mount('healthy-revision', 'weir', f.profiles.one)
  const creative = f.mount('healthy-creative', 'weir-creative', f.profiles.one)
  const foreign = f.mount('foreign', 'weir', f.profiles.two)
  f.bind('s', owner)
  f.bind('sibling', siblingRevision)
  mkdirSync(join(f.root, 'library'))

  const result = await f.mutations.skillPathAdd('s', { path: join(f.root, 'library'), expectedRevision: 0 })
  assert.equal(result.status, 'invalidation-failed')
  assert.equal(result.saved, true)
  assert.equal(result.revision, 1)
  assert.deepEqual(result.paths, [realpathSync(join(f.root, 'library'))])
  assert.equal(result.error.code, 'invalidation-failed')
  assert.match(result.error.message, /invalidate broke/)
  assert.deepEqual(f.invalidations, ['broken-owner', 'healthy-revision', 'healthy-creative'])
  const durable = await createSkillScanPathRegistry({ store: f.openStore(f.profiles.one), platform }).read()
  assert.equal(durable.revision, 1)
  assert.deepEqual(durable.paths, result.paths)
  const foreignState = await createSkillScanPathRegistry({ store: f.openStore(f.profiles.two), platform }).read()
  assert.deepEqual(foreignState, { status: 'ok', revision: 0, paths: [] })
  assert.deepEqual(f.appends, [])
})

test('ambiguous post-rename add and remove invalidate their Profile and stay indeterminate after degraded checks', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  let ownerInvalidations = 0
  const owner = f.mount('owner', 'weir', f.profiles.one, () => {
    ownerInvalidations += 1
    if (ownerInvalidations === 1) throw new Error('invalidate broke')
    f.presets.set('s', 'weir-creative')
  })
  f.mount('creative', 'weir-creative', f.profiles.one)
  f.mount('foreign', 'weir', f.profiles.two)
  f.bind('s', owner)
  mkdirSync(join(f.root, 'library'))
  const canonical = realpathSync(join(f.root, 'library'))
  const target = join(f.root, 'weir', 'profiles', 'one', 'capabilities', 'skills', 'scan-paths.json')
  let renames = 0
  let failFsync = false
  let failSettleRead = false
  const fs = instrumentFs(createNodeFs(), (op, args, phase) => {
    if (phase === 'after' && op === 'rename' && args[1] === target) {
      renames += 1
      failFsync = true
      failSettleRead = true
    }
    if (phase === 'before' && op === 'fsyncDir' && failFsync && args[0] === dirname(target)) {
      failFsync = false
      throw Object.assign(new Error('directory sync failed'), { code: 'EIO' })
    }
    if (phase === 'before' && op === 'readText' && failSettleRead && args[0] === target) {
      failSettleRead = false
      throw Object.assign(new Error('settle read failed'), { code: 'EIO' })
    }
  })
  const mutations = createCapabilityMutationService({
    ...f.deps,
    skillPathRegistry: profile => createSkillScanPathRegistry({
      store: openCapabilityStore({ profileContext: profile, platform, fs, liveness: createStubLiveness() }),
      platform,
    }),
  })
  const freshRead = profile => createSkillScanPathRegistry({ store: f.openStore(profile), platform }).read()

  const added = await mutations.skillPathAdd('s', { path: canonical, expectedRevision: 0 })
  assert.equal(added.status, 'indeterminate')
  assert.equal(added.saved, false)
  assert.equal(added.revision, null)
  assert.equal(added.paths, null)
  assert.deepEqual(await freshRead(f.profiles.one), { status: 'ok', revision: 1, paths: [canonical] })
  assert.deepEqual(f.invalidations, ['owner', 'creative'])
  assert.equal(added.error.code, 'invalidation-failed')

  const removed = await mutations.skillPathRemove('s', { path: canonical, expectedRevision: 1 })
  assert.equal(removed.status, 'indeterminate')
  assert.equal(removed.saved, false)
  assert.equal(removed.revision, null)
  assert.equal(removed.paths, null)
  assert.equal(removed.ownerChanged, true)
  assert.equal(removed.error.code, 'owner-changed')
  assert.deepEqual(await freshRead(f.profiles.one), { status: 'ok', revision: 2, paths: [] })
  assert.deepEqual(f.invalidations, ['owner', 'creative', 'owner', 'creative'])
  assert.deepEqual(await freshRead(f.profiles.two), { status: 'ok', revision: 0, paths: [] })
  assert.equal(renames, 2)
  assert.deepEqual(f.appends, [])
  assert.deepEqual(f.resumes, [])
})

test('a rename awaiting acknowledgement fences conflicting intentions until settlement', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  const feed = f.mount('owner', 'weir', f.profiles.one)
  f.bind('s', feed)
  f.bind('peer', feed)
  const final = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let observations = 0
  const reader = createCapabilityReadService({ ...f.deps, async observeSession(id) {
    if (++observations === 2) { final.resolve(); await resume.promise }
    return f.deps.observeSession(id)
  } })
  const earlier = reader.skillPaths('peer')
  await final.promise
  const controller = new AbortController()
  const gate = Promise.withResolvers()
  const fs = instrumentFs(createNodeFs(), async (op, args, phase) => {
    if (op === 'rename' && phase === 'after' && args[1].endsWith('scan-paths.json')) {
      controller.abort()
      await gate.promise
    }
  })
  const service = createCapabilityMutationService({ ...f.deps,
    store: profileContext => openCapabilityStore({ profileContext, platform, fs, liveness: createStubLiveness() }),
  })
  const remove = () => f.mutations.skillPathRemove('s', { path: f.root, expectedRevision: 1 })
  const timer = setTimeout(gate.resolve, 2000)
  try {
    const result = await service.skillPathAdd('s', { path: f.root, expectedRevision: 0 }, controller.signal)
    assert.equal(result.status, 'indeterminate')
    assert.equal((await remove()).status, 'indeterminate')
    const pending = await f.read.skillPaths('peer')
    assert.equal(pending.status, 'unavailable')
    assert.equal(pending.paths, null)
    resume.resolve()
    assert.equal((await earlier).status, 'unavailable')
  } finally { clearTimeout(timer); gate.resolve(); resume.resolve() }
  for (let i = 0; i < 100 && f.invalidations.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal((await f.read.skillPaths('s')).revision, 1)
  assert.equal((await remove()).saved, true)
})
test('cancellation during final observation preserves the durable path result', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  f.bind('s', f.mount('owner', 'weir', f.profiles.one))
  const controller = new AbortController()
  let count = 0
  const service = createCapabilityMutationService({ ...f.deps, async observeSession(id) {
    if (++count === 3) controller.abort()
    return f.deps.observeSession(id)
  } })
  const result = await service.skillPathAdd('s', { path: f.root, expectedRevision: 0 }, controller.signal)
  assert.equal(result.saved, true)
  assert.equal(result.ownerChanged, true)
  assert.equal(result.revision, 1)
  assert.deepEqual(result.paths, [realpathSync(f.root)])
})
test('cancelling an uncooperative locked observation releases the writer before the lease arrives', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  f.bind('s', f.mount('owner', 'weir', f.profiles.one))
  const controller = new AbortController()
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let count = 0
  const service = createCapabilityMutationService({ ...f.deps, async observeSession(id, options) {
    if (++count === 2) { entered.resolve(options?.signal); await gate.promise }
    return f.deps.observeSession(id)
  } })
  const request = { path: f.root, expectedRevision: 0 }
  const attempt = service.skillPathAdd('s', request, controller.signal).catch(error => error)
  const signal = await entered.promise
  controller.abort()
  try {
    assert.equal(signal?.aborted, true)
    assert.notEqual((await attempt).saved, true)
    assert.equal((await f.mutations.skillPathAdd('s', request)).saved, true)
  } finally { gate.resolve(); await attempt }
  assert.equal((await f.read.skillPaths('s')).revision, 1)
})
test('Profile replacement after temporary file sync prevents delivery to the old registry', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  let profile = f.profiles.one
  f.bind('s', f.mount('owner', 'weir', () => profile))
  const fs = instrumentFs(createNodeFs(), (op, args, phase) => {
    if (op === 'fsyncFile' && phase === 'after' && args[0].includes('scan-paths.') && args[0].endsWith('.tmp')) profile = f.profiles.two
  })
  const service = createCapabilityMutationService({ ...f.deps,
    store: profileContext => openCapabilityStore({ profileContext, platform, fs, liveness: createStubLiveness() }),
  })
  const result = await service.skillPathAdd('s', { path: f.root, expectedRevision: 0 })
  assert.equal(result.status, 'owner-changed')
  assert.equal(result.saved, false)
  profile = f.profiles.one
  assert.deepEqual(await f.read.skillPaths('s'), { status: 'ok', revision: 0, paths: [] })
})
test('an owner change before the CAS prevents the write and causes no invalidation', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  const owner = f.mount('old-owner', 'weir', f.profiles.one)
  f.mount('new-owner', 'weir-creative', f.profiles.one)
  f.bind('s', owner)
  mkdirSync(join(f.root, 'library'))
  const mutations = createCapabilityMutationService({
    ...f.deps,
    skillPathRegistry: profile => createSkillScanPathRegistry({
      store: f.openStore(profile), platform,
      validateDirectory: async root => {
        const { skillSource } = await import('../src/capabilities/skill-source-probe.js')
        const result = await skillSource({ op: 'directory', root })
        assert.equal(result.path, await realpath(root))
        f.presets.set('s', 'weir-creative')
        return result
      },
    }),
  })
  const result = await mutations.skillPathAdd('s', { path: join(f.root, 'library'), expectedRevision: 0 })
  assert.equal(result.status, 'owner-changed')
  assert.equal(result.saved, false)
  assert.equal(result.error.code, 'owner-changed')
  assert.deepEqual(f.invalidations, [])
  assert.deepEqual(await createSkillScanPathRegistry({ store: f.openStore(f.profiles.one), platform }).read(), { status: 'ok', revision: 0, paths: [] })
})

test('an owner change after a durable commit preserves actual revision and paths', { skip: storePlatformSkip }, async t => {
  const f = pathRemoteFixture(t)
  const owner = f.mount('old-owner', 'weir', f.profiles.one, () => { f.presets.set('s', 'weir-creative') })
  f.mount('new-owner', 'weir-creative', f.profiles.one)
  f.bind('s', owner)
  mkdirSync(join(f.root, 'library'))

  const result = await f.mutations.skillPathAdd('s', { path: join(f.root, 'library'), expectedRevision: 0 })
  assert.equal(result.status, 'owner-changed')
  assert.equal(result.ownerChanged, true)
  assert.equal(result.saved, true)
  assert.equal(result.revision, 1)
  assert.deepEqual(result.paths, [realpathSync(join(f.root, 'library'))])
  assert.equal(result.error.code, 'owner-changed')
  assert.deepEqual(f.invalidations, ['old-owner', 'new-owner'])
  const durable = await createSkillScanPathRegistry({ store: f.openStore(f.profiles.one), platform }).read()
  assert.equal(durable.revision, 1)
  assert.deepEqual(durable.paths, result.paths)
  assert.deepEqual(f.appends, [])
})
