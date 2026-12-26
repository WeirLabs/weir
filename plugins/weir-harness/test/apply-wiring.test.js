// apply-delta-durable-basis (design D5): the production Apply-engine wiring
// pin. The production engine must run with the shared cold-safe audit channel
// (createAudit(ctx) → cordis emit + .weir/audit.jsonl mirror) and logger-backed
// trace diagnostics — before this change the production createApplyEngine call
// wired neither, so the capability-apply audit fired only in tests.
//
// Two surfaces:
//   1. the mounted plugin end-to-end (committed Apply through the face);
//   2. the exported hook assembly engineFor() spreads into createApplyEngine,
//      driven over a lossy store so the recovery-'published' settle is
//      reachable (the face exposes no receipt query, and a mount cannot force
//      an indeterminate write without a rigged store).
import { test, expect, storePlatformSkip, pinHermeticHostRoots } from './helpers.js'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { openCapabilityStore } from '../src/capabilities/store/store.js'
import { createStubLiveness } from './helpers/stub-liveness.js'
import { createSkillIdentity } from '../src/capabilities/skill-identity.js'
import { APPLY_AUDIT_TYPE, createApplyEngine } from '../src/capabilities/apply-engine.js'
import { createSelectionNotifier } from '../src/capabilities/selection-notify.js'
import { applyEngineHooks, createSkillSelectionPlugin, skillSelectionFor } from '../src/capabilities/skill-selection-plugin.js'

const skip = storePlatformSkip
const SESSION = 'session-wiring-0000-4aaa-8bbb-cccccccccccc'
const auth = { id: SESSION, authenticated: true }

const identity = (scope, name) => createSkillIdentity({ scope, root: `/${scope}`, name, opaqueId: `${scope}-${name}` })
const alpha = identity('user', 'alpha')
const beta = identity('project', 'beta')
const candidateOf = value => ({ status: 'parsed', name: value.name, identity: value,
  path: `/${value.scope}/${value.name}/SKILL.md`, digest: createHash('sha256').update(`${value.scope}:${value.name}`).digest('hex') })

test('production wiring: a committed Apply through the mounted plugin emits capability-apply audit on the cold-safe channel', { skip }, async () => {
  const host = pinHermeticHostRoots()
  try {
    const root = mkdtempSync(join(tmpdir(), 'weir-wiring-'))
    mkdirSync(join(root, 'custom-skills', 'alpha'), { recursive: true })
    writeFileSync(join(root, 'custom-skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: wiring fixture\n---\nALPHA\n')
    let provider
    const emitted = []
    const ctx = {
      skills: {
        registerProvider(create) { provider = create({ invalidate() {} }) },
        async list(options) { return (await provider.list(options)).candidates },
        layers: { global: { providers: new Map() } },
      },
      on() {},
      effect(fn) { fn(); return () => {} },
      emit(...args) { emitted.push(args) },
      logger: { warn() {}, debug() {} },
      get(name) {
        if (name === 'profileContext') return { home: root, name: 'it' }
        return undefined
      },
    }
    createSkillSelectionPlugin()(ctx, {
      machineId: 'weir-it-machine',
      includeDefaultRoots: false,
      customSkillDirs: [join(root, 'custom-skills')],
      agentsHome: host.agentsHome,
      dshHome: root,
    })
    const face = skillSelectionFor(ctx)
    const lookup = { cwd: root, scope: { session: { id: 'sess-wire' } } }
    const fixtureIdentity = (await face.inventory(lookup)).candidates.find(candidate => candidate.name === 'alpha')?.identity
    expect(fixtureIdentity !== undefined).toBe(true)
    const response = await face.applySelection(
      { sessionId: 'sess-wire', cwd: root, presetId: 'weir' },
      { requestId: 'wire-1', expectedRevision: 0, selection: { skills: [fixtureIdentity], mcpServers: [] }, unresolved: [] },
      lookup,
    )
    expect(response.status).toBe('applied')
    await new Promise(resolveImmediate => setImmediate(resolveImmediate))
    const audits = emitted.filter(([type]) => type === `weir/${APPLY_AUDIT_TYPE}`)
    expect(audits).toHaveLength(1)
    expect(audits[0][1].session).toBe('sess-wire')
    expect(audits[0][1].data.revision).toBe(1)
    // The face diagnostic reports the queued notice for that session (12.4).
    expect(face.hasPendingNotification('sess-wire')).toBe(true)
    expect(face.hasPendingNotification('sess-other')).toBe(false)
  } finally {
    host.restore()
  }
})

test('production wiring: the hook assembly audits a committed Apply and a recovery-published settle, and leaves notify unwired', { skip }, async t => {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'weir-wiring-recovery-'))
  t.after(async () => {
    assert.equal(dirname(resolve(root)), base)
    await rm(root, { recursive: true, force: true })
  })
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness() })
  const emitted = []
  const ctx = {
    emit: (...args) => emitted.push(args),
    get: () => undefined,
    logger: { warn() {}, debug() {} },
  }
  const notifier = createSelectionNotifier({ store })
  const hooks = applyEngineHooks({ ctx, lifecycle: null, notifier })
  // Design D5: notify is the response-bus seam and no production consumer
  // exists — the production wiring deliberately leaves it unset.
  expect(hooks.notify).toBeUndefined()
  expect(typeof hooks.audit).toBe('function')
  expect(typeof hooks.trace).toBe('function')
  let lose = false
  const lossy = { ...store, commit: async (...args) => {
    const result = await store.commit(...args)
    if (lose) throw new Error('response lost after durable acceptance')
    return result
  } }
  const engine = createApplyEngine({
    store: lossy,
    locateSession: async session => session?.id === SESSION ? { sessionId: SESSION, cwd: '/server-workspace' } : null,
    inventory: async () => ({ complete: true, candidates: [alpha, beta].map(candidateOf) }),
    provider: { acceptSelection: () => ({ accepted: true, conflicts: [] }) },
    ...hooks,
  })
  const first = await engine.apply(auth, { requestId: 'req-1', expectedRevision: 0, selection: { skills: [alpha], mcpServers: [] }, unresolved: [] })
  expect(first.status).toBe('applied')
  await new Promise(resolveImmediate => setImmediate(resolveImmediate))
  let audits = emitted.filter(([type]) => type === `weir/${APPLY_AUDIT_TYPE}`)
  expect(audits).toHaveLength(1)
  expect(audits[0][1].data).toEqual({ requestId: 'req-1', revision: 1 })
  // Deliver the committed Apply's own notice so the recovery delta is observed
  // in isolation (the notifier net-merges across queued Applies by design).
  const committed = await notifier.pending(SESSION)
  expect(committed).toEqual({ added: ['alpha'], removed: [], revision: 1 })
  expect((await notifier.clearDelivered(SESSION, committed)).status).toBe('cleared')

  lose = true
  const second = await engine.apply(auth, { requestId: 'req-2', expectedRevision: 1, selection: { skills: [beta], mcpServers: [] }, unresolved: [] })
  expect(second.status).toBe('indeterminate')
  const query = await engine.queryReceipt(auth, 'req-2')
  expect(query.recovery).toBe('published')
  await new Promise(resolveImmediate => setImmediate(resolveImmediate))
  audits = emitted.filter(([type]) => type === `weir/${APPLY_AUDIT_TYPE}`)
  expect(audits).toHaveLength(2)
  expect(audits[1][1].data).toEqual({ requestId: 'req-2', revision: 2, recovery: 'published' })
  // The recovery publication also queued the model-facing notice through the
  // wired onAccepted hook — exactly one delta computed against the captured
  // pre-write sets ({alpha} → {beta}).
  expect(notifier.has(SESSION)).toBe(true)
  const recovered = await notifier.pending(SESSION)
  expect(recovered).toEqual({ added: ['beta'], removed: ['alpha'], revision: 3 })

  // Delivery is the only clear (durable-pending-notice D4): the diagnostic
  // follows the durable unit exactly (1.4) — true while queued, false once the
  // notice has been handed to a request boundary.
  const messages = []
  expect(await notifier.deliver(SESSION, messages)).toBe('delivered')
  expect(messages).toHaveLength(1)
  expect(messages[0].source.kind).toBe('weir-selection-notify')
  expect(notifier.has(SESSION)).toBe(false)
  expect(await notifier.pending(SESSION)).toBeNull()
})

test('live visibility: committed Apply enable/disable syncs only the current session after lifecycle publication', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'weir-wiring-live-visibility-'))
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness() })
  const snapshots = new Map()
  const order = []
  const synced = []
  const lifecycle = {
    publish(sessionId, snapshot) {
      snapshots.set(sessionId, snapshot)
      order.push(`publish:${snapshot.mcpServers.includes('docs') ? 'enable' : 'disable'}`)
    },
    snapshotFor: sessionId => snapshots.get(sessionId) ?? null,
  }
  const manager = {
    syncSession(sessionId) {
      if (!snapshots.has(sessionId)) throw new Error('visibility synced before lifecycle publication')
      synced.push(sessionId)
      order.push(`sync:${snapshots.get(sessionId).mcpServers.includes('docs') ? 'enable' : 'disable'}`)
    },
  }
  const ctx = {
    emit() {},
    get: name => name === 'weirMcpManager' ? manager : undefined,
    logger: { warn() {}, debug() {} },
  }
  const engine = createApplyEngine({
    store,
    locateSession: () => ({ sessionId: SESSION, cwd: '/server-workspace', presetId: 'weir' }),
    inventory: async () => ({ complete: true, candidates: [] }),
    provider: { acceptSelection: () => ({ accepted: true, conflicts: [] }) },
    ...applyEngineHooks({ ctx, lifecycle, notifier: createSelectionNotifier({ store }), audit() {} }),
  })

  const enabled = await engine.apply(auth, { requestId: 'live-enable', expectedRevision: 0, selection: { skills: [], mcpServers: ['docs'] }, unresolved: [] })
  const disabled = await engine.apply(auth, { requestId: 'live-disable', expectedRevision: 1, selection: { skills: [], mcpServers: [] }, unresolved: [] })
  expect(enabled.status).toBe('applied')
  expect(disabled.status).toBe('applied')
  expect(synced).toEqual([SESSION, SESSION])
  expect(order).toEqual(['publish:enable', 'sync:enable', 'publish:disable', 'sync:disable'])
})

test('live visibility: receipt recovery syncs after lifecycle publication and before provider publication and fence release', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'weir-wiring-live-recovery-'))
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness() })
  const lossy = { ...store, commit: async (...args) => {
    await store.commit(...args)
    throw new Error('response lost after durable acceptance')
  } }
  const snapshots = new Map()
  const synced = []
  const order = []
  const lifecycle = {
    publish(sessionId, snapshot) {
      snapshots.set(sessionId, snapshot)
      order.push('publish')
    },
  }
  const manager = {
    syncSession(sessionId) {
      if (!snapshots.has(sessionId)) throw new Error('recovery synced before lifecycle publication')
      synced.push(sessionId)
      order.push('sync')
    },
  }
  const ctx = {
    emit() {},
    get: name => name === 'weirMcpManager' ? manager : undefined,
    logger: { warn() {}, debug() {} },
  }
  let held = false
  const fence = {
    enter() {
      held = true
      order.push('fence-enter')
      return { release() { held = false; order.push('fence-release') } }
    },
    isHeld: () => held,
  }
  const engine = createApplyEngine({
    store: lossy, fence,
    locateSession: () => ({ sessionId: SESSION, cwd: '/server-workspace', presetId: 'weir' }),
    inventory: async () => ({ complete: true, candidates: [] }),
    provider: { acceptSelection: () => { order.push('provider'); return { accepted: true, conflicts: [] } } },
    ...applyEngineHooks({ ctx, lifecycle, notifier: createSelectionNotifier({ store }), audit() {} }),
  })

  const pending = await engine.apply(auth, { requestId: 'live-recovery', expectedRevision: 0, selection: { skills: [], mcpServers: ['docs'] }, unresolved: [] })
  expect(pending.status).toBe('indeterminate')
  expect(order).toEqual(['fence-enter'])
  const recovered = await engine.queryReceipt(auth, 'live-recovery')
  order.push('response')
  expect(recovered.recovery).toBe('published')
  expect(synced).toEqual([SESSION])
  expect(order).toEqual(['fence-enter', 'publish', 'sync', 'provider', 'fence-release', 'response'])
})

test('live visibility: a sync failure keeps durable Apply acceptance and uses snapshot-publication-degraded', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'weir-wiring-live-degraded-'))
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness() })
  const snapshots = new Map()
  let providerPublications = 0
  const lifecycle = { publish: (sessionId, snapshot) => { snapshots.set(sessionId, snapshot) } }
  const ctx = {
    emit() {},
    get: name => name === 'weirMcpManager' ? { syncSession() { throw new Error('injected live sync failure') } } : undefined,
    logger: { warn() {}, debug() {} },
  }
  const engine = createApplyEngine({
    store,
    locateSession: () => ({ sessionId: SESSION, cwd: '/server-workspace', presetId: 'weir' }),
    inventory: async () => ({ complete: true, candidates: [] }),
    provider: { acceptSelection: () => { providerPublications++; return { accepted: true, conflicts: [] } } },
    ...applyEngineHooks({ ctx, lifecycle, notifier: createSelectionNotifier({ store }), audit() {} }),
  })
  const result = await engine.apply(auth, { requestId: 'live-degraded', expectedRevision: 0, selection: { skills: [], mcpServers: ['docs'] }, unresolved: [] })
  expect(result.status).toBe('applied')
  expect(result.warnings).toContain('snapshot-publication-degraded')
  expect(snapshots.get(SESSION).mcpServers).toEqual(['docs'])
  expect(providerPublications).toBe(1)
  expect((await store.read({ kind: 'selection', sessionId: SESSION })).kind).toBe('ok')
})

// --- durable-pending-notice group 3.4: the delivery seam ----------------------
// The `agent/pre-step` listener becomes read → build → inject → clear: the
// obligation is cleared only AFTER the message landed in the request, so a
// failed injection now leaves it pending for the next safe boundary instead of
// dropping it (the old consume-before-push deleted it first).

test('3.4 delivery seam: a pre-seeded obligation is injected once and cleared after the push; a failed injection leaves it pending', { skip }, async () => {
  const host = pinHermeticHostRoots()
  try {
    const root = mkdtempSync(join(tmpdir(), 'weir-wiring-deliver-'))
    const listeners = []
    const emitted = []
    let provider
    const ctx = {
      skills: {
        registerProvider(create) { provider = create({ invalidate() {} }) },
        async list(options) { return (await provider.list(options)).candidates },
        layers: { global: { providers: new Map() } },
      },
      on(name, handler) { listeners.push({ name, handler }) },
      effect(fn) { fn(); return () => {} },
      emit(...args) { emitted.push(args) },
      logger: { warn() {}, debug() {} },
      get(name) {
        if (name === 'profileContext') return { home: root, name: 'it' }
        return undefined
      },
    }
    createSkillSelectionPlugin()(ctx, {
      machineId: 'weir-it-machine',
      includeDefaultRoots: false,
      customSkillDirs: [],
      agentsHome: host.agentsHome,
      dshHome: root,
    })
    const preSteps = listeners.filter(listener => listener.name === 'agent/pre-step')
    expect(preSteps).toHaveLength(1)
    const preStep = preSteps[0].handler
    const face = skillSelectionFor(ctx)

    // The obligation is pre-seeded exactly where the plugin's store resolves it.
    const store = openCapabilityStore({ root: join(root, 'weir', 'profiles', 'it', 'capabilities'), platform: 'darwin', liveness: createStubLiveness() })
    const notice = { kind: 'notice', sessionId: 'sess-deliver' }
    assert.equal((await store.commit(notice, 0, () => ({ added: ['alpha'], removed: ['beta'] }))).status, 'committed')
    const stillPending = () => store.read(notice).then(record => record.payload)

    // Cancellation after scheduling but before admission must leave the notice owed.
    const controller = new AbortController()
    const cancelled = []
    const step = preStep({ agent: { id: 'sess-deliver' }, messages: cancelled, signal: controller.signal }, () => 'next')
    controller.abort()
    await step
    assert.deepEqual(cancelled, [])
    expect(await stillPending()).toEqual({ added: ['alpha'], removed: ['beta'] })

    // A throwing push leaves the obligation pending (deliver-then-clear).
    await preStep({ agent: { id: 'sess-deliver' }, messages: Object.freeze([]) }, () => 'next')
    expect(await stillPending()).toEqual({ added: ['alpha'], removed: ['beta'] })
    // A non-array `messages` does the same: nothing injected, nothing cleared.
    await preStep({ agent: { id: 'sess-deliver' }, messages: {} }, () => 'next')
    expect(await stillPending()).toEqual({ added: ['alpha'], removed: ['beta'] })
    expect(face.hasPendingNotification('sess-deliver')).toBe(true)
    const failures = emitted
      .filter(([type]) => type === 'weir/capability-notice')
      .map(([, record]) => record.data)
      .filter(data => data.outcome === 'injection-failed')
    expect(failures).toHaveLength(2)

    // The next healthy boundary injects exactly one UserMessage and clears it.
    const messages = []
    await preStep({ agent: { id: 'sess-deliver' }, messages }, () => 'next')
    expect(messages).toHaveLength(1)
    const injected = messages[0]
    expect(injected.role).toBe('user')
    expect(injected.source.kind).toBe('weir-selection-notify')
    expect(injected.content[0].text).toContain('Removed: beta.')
    expect(injected.content[0].text).toContain('Added: alpha.')
    expect(injected.content[0].text).toContain('not a user message')
    expect(await stillPending()).toEqual({ added: [], removed: [] })
    expect(face.hasPendingNotification('sess-deliver')).toBe(false)

    // Cleared means cleared: a second boundary injects nothing.
    const again = []
    await preStep({ agent: { id: 'sess-deliver' }, messages: again }, () => 'next')
    expect(again).toHaveLength(0)
    const outcomes = emitted
      .filter(([type]) => type === 'weir/capability-notice')
      .map(([, record]) => record.data.outcome)
    expect(outcomes).toContain('delivered')
    expect(outcomes).toContain('cleared')
  } finally {
    host.restore()
  }
})

test('disposed agents and unmounted selection rows cannot inject into a late request', { skip }, async t => {
  const base = await realpath(tmpdir())
  const home = await mkdtemp(join(base, 'weir-notice-dispose-'))
  t.after(async () => {
    assert.equal(dirname(resolve(home)), base)
    assert.ok(home.startsWith(join(base, 'weir-notice-dispose-')))
    await rm(home, { recursive: true, force: true })
  })
  const profileContext = { home, name: 'it' }
  const store = openCapabilityStore({ profileContext, liveness: createStubLiveness() })
  const notice = { kind: 'notice', sessionId: SESSION }
  assert.equal((await store.commit(notice, 0, () => ({ added: ['alpha'], removed: [] }))).status, 'committed')
  const listeners = [], disposals = []
  const ctx = {
    skills: { registerProvider(create) { create({ invalidate() {} }) }, layers: { global: { providers: new Map() } } },
    on(name, handler) { listeners.push({ name, handler }) },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposals.push(dispose) },
    get(name) { if (name === 'profileContext') return profileContext },
    emit() {}, logger: { warn() {}, debug() {} },
  }
  createSkillSelectionPlugin()(ctx, { machineId: 'weir-it-machine', includeDefaultRoots: false, customSkillDirs: [], dshHome: home })
  const preStep = listeners.find(row => row.name === 'agent/pre-step').handler
  const agent = { id: SESSION }, messages = []
  const beforeDispose = preStep({ agent, messages }, () => 'next')
  for (const row of listeners.filter(row => row.name === 'agent/disposed')) row.handler({ agent })
  await beforeDispose
  assert.deepEqual(messages, [])
  const beforeUnmount = preStep({ agent: { id: SESSION }, messages }, () => 'next')
  for (const dispose of disposals) dispose()
  await beforeUnmount
  await preStep({ agent: { id: SESSION }, messages }, () => 'next')
  assert.deepEqual(messages, [])
  assert.equal((await store.read(notice)).revision, 1)
})

test('ordinary root step delivers removals before slow discovery finishes; next catalog recovers', { skip }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'weir-step-'))
  const profileContext = { home, name: 'it' }
  const store = openCapabilityStore({ profileContext, liveness: createStubLiveness() })
  const notice = { kind: 'notice', sessionId: SESSION }
  assert.equal((await store.commit(notice, 0, () => ({ added: [], removed: ['alpha'] }))).status, 'committed')
  const events = new Map(), disposers = [], messages = []
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  let provider
  const ctx = {
    skills: { registerProvider(create) { provider = create({ invalidate() {} }) } },
    on(key, fn) { events.set(key, [...events.get(key) ?? [], fn]) },
    effect(fn) { disposers.push(fn()) }, emit() {},
    get(key) { if (key === 'profileContext') return profileContext },
  }
  t.after(() => { resume.resolve(); for (const dispose of disposers.reverse()) dispose?.() })
  createSkillSelectionPlugin({
    inventory: async () => {
      entered.resolve()
      await resume.promise
      return { complete: true, candidates: [candidateOf(beta)] }
    },
    office: async () => ({ complete: true, candidates: [] }),
  })(ctx, { baselineScopes: ['project'] })
  const agent = { id: SESSION, session: { id: SESSION, header: { cwd: home } } }
  for (const fn of events.get('agent/created')) assert.equal(fn({ agent }), undefined)
  await entered.promise
  const request = () => events.get('agent/pre-step')[0]({ agent, messages }, () => provider.list({ scope: agent, cwd: home }))
  const start = performance.now()
  const guard = setTimeout(resume.resolve, 1500)
  t.after(() => clearTimeout(guard))
  const first = await request()
  assert.ok(performance.now() - start < 650, 'ordinary step waited for discovery')
  assert.equal(first.complete, false)
  assert.deepEqual(first.candidates.filter(row => row.selected), [])
  assert.match(messages[0].content[0].text, /Removed: alpha/)
  resume.resolve()
  assert.deepEqual((await request()).candidates.filter(row => row.selected).map(row => row.identity), [beta])
  assert.equal(messages.length, 1)
})
for (const reason of ['dispose', 'replace', 'cancel', 'unmount', 'session-swap', 'registry-swap', 'engine-cancel', 'controller-abort']) {
  test(`mounted Apply loses its authority during inventory: ${reason}`, { skip }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'weir-apply-owner-'))
    const events = new Map(), agents = new Map(), disposers = []
    const entered = Promise.withResolvers(), resume = Promise.withResolvers()
    let command, pause = 0
    const ctx = {
      skills: { registerProvider(create) { create({ invalidate() {} }) } },
      on(key, fn) { events.set(key, [...events.get(key) ?? [], fn]) },
      effect(fn) { disposers.push(fn()) }, emit() {},
      get(key) { return { agents, profileContext: { home, name: 'it' }, commands: { register(value) { command = value } } }[key] },
    }
    const emit = (key, agent) => { for (const fn of events.get(key)) assert.equal(fn({ agent }), undefined) }
    const create = () => {
      const agent = { id: SESSION, controller: new AbortController(), session: { id: SESSION, header: { cwd: home } } }
      agents.set(SESSION, agent)
      emit('agent/created', agent)
      return agent
    }
    createSkillSelectionPlugin({
      inventory: async () => {
        if (--pause === 0) { entered.resolve(); await resume.promise }
        return { complete: true, candidates: [candidateOf(beta)] }
      },
      office: async () => ({ complete: true, candidates: [] }),
    })(ctx)
    const face = skillSelectionFor(ctx), agent = create(), controller = new AbortController()
    assert.equal((await face.lifecycle.ready(SESSION)).revision, 0)
    const rawInput = 'apply ' + JSON.stringify({ requestId: 'owner', expectedRevision: 0, skills: ['beta'], mcpServers: [] })
    pause = reason === 'engine-cancel' ? 2 : 1
    const pending = command.handler({ agent, rawInput, signal: controller.signal })
    await entered.promise
    if (reason === 'dispose') { agents.delete(SESSION); emit('agent/disposed', agent) }
    if (reason === 'replace') create()
    if (reason === 'controller-abort') agent.controller.abort()
    if (reason.endsWith('cancel')) controller.abort()
    if (reason === 'unmount') for (const dispose of disposers.reverse()) dispose?.()
    if (reason === 'session-swap') agent.session = { ...agent.session }
    if (reason === 'registry-swap') agents.set(SESSION, { ...agent })
    resume.resolve()
    assert.equal(JSON.parse((await pending).text).status, 'rejected')
    const store = openCapabilityStore({ profileContext: ctx.get('profileContext') })
    assert.equal((await store.read({ kind: 'selection', sessionId: SESSION })).kind, 'absent')
    if (reason !== 'unmount') {
      const current = create()
      assert.equal((await face.lifecycle.ready(SESSION)).revision, 0)
      assert.equal(JSON.parse((await command.handler({ agent: current, rawInput })).text).status, 'applied')
    }
  })
}

for (const phase of ['before-handoff', 'after-commit', 'replace-after-commit']) {
  test(`Apply guard at durable publication: ${phase}`, { skip }, async () => {
    const store = openCapabilityStore({ root: mkdtempSync(join(tmpdir(), 'weir-guard-')), platform: 'darwin' })
    let current = true, owns = true, published = 0, accepted = 0, notices = 0
    const engine = createApplyEngine({
      store: { ...store, async commit(...args) {
        if (phase === 'before-handoff') current = false
        const result = await store.commit(...args)
        current = false
        if (phase === 'replace-after-commit') owns = false
        return result
      } },
      locateSession: () => ({ sessionId: SESSION }),
      inventory: async () => ({ complete: true, candidates: [candidateOf(beta)] }),
      provider: { acceptSelection() { accepted++; return { accepted: true } } },
      publishSnapshot() { published++ }, onAccepted() { notices++ },
    })
    const result = await engine.apply(auth, { requestId: 'guard', expectedRevision: 0, selection: { skills: [beta], mcpServers: [] } },
      { current: () => current, owns: () => owns })
    const committed = phase !== 'before-handoff'
    assert.equal(result.status, committed ? 'applied' : 'rejected')
    assert.equal((await store.read({ kind: 'selection', sessionId: SESSION })).kind, committed ? 'ok' : 'absent')
    assert.equal(notices, Number(committed))
    assert.equal(published, Number(committed && owns))
    assert.equal(accepted, Number(committed && owns))
  })
}

test('cancellation after handoff is not proof of rollback; a queued stale edit cannot commit', async () => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  let current = true, attempts = 0
  const engine = createApplyEngine({
    store: {
      read: async () => ({ kind: 'absent' }),
      async commit(_unit, _expected, _mutate, request) {
        attempts++
        request.check.handoff?.()
        entered.resolve()
        await resume.promise
        request.check()
        throw new Error('lost acknowledgement')
      },
    },
    locateSession: () => ({ sessionId: SESSION }),
    inventory: async () => ({ complete: true, candidates: [] }),
    provider: { acceptSelection() { assert.fail('unexpected publication') } },
  })
  const edit = requestId => engine.apply(auth, { requestId, expectedRevision: 0, selection: { skills: [], mcpServers: [] } }, { current: () => current })
  const first = edit('first')
  await entered.promise
  const next = edit('next')
  current = false
  resume.resolve()
  const results = await Promise.all([first, next])
  assert.deepEqual(results.map(r => r.status), ['indeterminate', 'rejected'])
  assert.equal(attempts, 1)
})
