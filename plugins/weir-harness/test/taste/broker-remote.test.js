import { openTasteDatabase } from '../../src/taste/store/db.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TasteBroker, TASTE_DEFAULTS } from '../../src/taste/broker.js'
import { apply as applyBroker } from '../../src/taste/broker-plugin.js'
import { createTasteAudit } from '../../src/taste/audit.js'
import { apply as applyRemote } from '../../src/taste/remote-plugin.js'
import { TASTE_REMOTE_METHODS, createTasteRemoteService, tasteRemoteContribution } from '../../src/taste/remote.js'
import { Config, FIELD_DEFAULTS, computeSections } from '../../src/settings/sections.js'
import { AUDIT_SUBTYPES, AUDIT_TYPES, flushAudit } from '../../src/shared/audit.js'

const tuple = { when: 'During planning', prefer: 'Private preference prose', over: 'An alternate route', because: 'Private reasoning' }
function fixture(t, options) {
  const home = mkdtempSync(join(tmpdir(), 'weir-taste-broker-'))
  const profileContext = { home, name: 'testing' }
  const broker = new TasteBroker({ profileContext, ...options })
  t.after(async () => {
    await broker.close()
    await Promise.all([flushAudit(home), flushAudit(dirname(broker.databasePath()))])
    rmSync(home, { recursive: true, force: true })
  })
  return { broker, home, profileContext }
}

test('broker mounts one lazy profile authority with live settings and a restart-only path', async t => {
  const { home, profileContext } = fixture(t)
  let config = { storePath: join(home, 'override'), learningEnabled: false }
  const services = new Map([['profileContext', profileContext], ['weirSettings', { get: key => key === 'taste' ? config : undefined }]])
  let dispose
  const ctx = { get: name => services.get(name), reflect: { provide: (name, value) => services.set(name, value) }, effect: factory => { dispose = factory() } }
  const broker = applyBroker(ctx)
  t.after(() => broker.close())
  assert.equal(services.get('weirTasteBroker'), broker)
  const originalPath = join(config.storePath, 'taste.db')
  assert.equal(broker.databasePath(), originalPath)
  assert.equal(existsSync(originalPath), false)
  assert.equal(broker.renderTier1({}), '')
  assert.equal(existsSync(originalPath), false)
  config = { storePath: join(home, 'changed'), learningEnabled: true, hotMaxEntries: 1 }
  assert.equal(broker.config().tasteHotMaxEntries, 1)
  assert.equal(broker.config().tasteAutoAnswerDefault, true)
  assert.equal(broker.databasePath(), originalPath)
  await broker.createEntry(tuple)
  assert.equal(existsSync(originalPath), true)
  await dispose()
  assert.throws(() => broker.entries, { code: 'STORE_CLOSED' })
})

test('BEGIN IMMEDIATE queues concurrent writes, rolls back, and rejects asynchronous callbacks', async t => {
  const { broker } = fixture(t)
  const store = broker.entries
  const db = openTasteDatabase(broker.databasePath())
  t.after(() => db.close())
  const first = await broker.createEntry(tuple)
  const updates = await Promise.all(Array.from({ length: 8 }, (_, n) => store.update(first.entryId, { because: `Reason ${n}` })))
  assert.deepEqual(updates.map(entry => entry.revision), [2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal((await store.get(first.entryId)).because, 'Reason 7')
  const revision = await store.storeVersion()
  const write = sql => sql.exec("UPDATE meta SET value=999 WHERE key='store_version'")
  await assert.rejects(db.write(sql => { write(sql); throw new Error('abort transaction') }), /abort transaction/)
  await assert.rejects(db.write(sql => { write(sql); return Promise.resolve() }), { code: 'ASYNC_TRANSACTION' })
  let invoked = false
  await assert.rejects(db.write(async () => { invoked = true }), { code: 'ASYNC_TRANSACTION' })
  assert.equal(invoked, false)
  assert.equal(await store.storeVersion(), revision)
  assert.equal((await store.update(first.entryId, { because: 'One more revision' })).revision, 10)
})

test('taste audit mirrors only ids, actions, enums and counts, not prose, paths or custom events', async t => {
  const events = []
  const audit = createTasteAudit({ emit: (type, record) => events.push({ type, record }) })
  const { broker, home } = fixture(t, { audit })
  const session = { id: 'session-1', header: { cwd: home }, append: () => assert.fail('unexpected session.append') }
  const entry = await broker.remember({ ...tuple, scope: 'workspace' }, session)
  await broker.recall({ query: 'preference' }, session)
  await broker.setStatus({ entryId: entry.entryId, status: 'rejected', summary: 'DO NOT LOG THIS' })
  await broker.setSessionAutoAnswer({ rootSessionId: session.id, enabled: false })
  assert.equal(AUDIT_TYPES.taste, 'taste')
  assert.deepEqual(AUDIT_SUBTYPES.taste, ['entry', 'migration', 'recall', 'remember', 'session-toggle', 'capture', 'auto-answer', 'sync', 'recover'])
  audit('entry', { entryId: home, prefer: tuple.prefer, workspaceKey: home, status: tuple.because, count: 2 }, { session })
  assert.deepEqual(events.map(x => x.type), ['weir/taste/remember', 'weir/taste/recall', 'weir/taste/entry', 'weir/taste/session-toggle', 'weir/taste/entry'])
  assert.deepEqual(events.at(-1).record.data, { count: 2 })
  const profile = dirname(broker.databasePath())
  await Promise.all([flushAudit(home), flushAudit(profile)])
  const mirror = readFileSync(join(home, '.weir', 'audit.jsonl'), 'utf8')
  const profileMirror = readFileSync(join(profile, '.weir', 'audit.jsonl'), 'utf8')
  assert.deepEqual(mirror.trim().split('\n').map(JSON.parse), [events[0].record, events[1].record, events[4].record])
  assert.deepEqual(profileMirror.trim().split('\n').map(JSON.parse), [events[2].record, events[3].record])
  const records = JSON.stringify(events) + mirror + profileMirror
  for (const secret of [tuple.prefer, tuple.because, home, 'DO NOT LOG THIS', 'preference']) assert.ok(!records.includes(secret), secret)
  assert.ok(mirror.includes(entry.entryId))
})

test('remote registers all 41 methods with bare JSON args and no agent lookup', async t => {
  const { broker } = fixture(t)
  const serviceKey = 'weirTasteRemote'
  const endpoints = new Map()
  const services = new Map([['weirTasteBroker', broker]])
  const registration = []
  const typert = { local: endpoints, register(contribution) {
    registration.push(contribution)
    for (const item of contribution.invocations) endpoints.set(`${item.namespace}/${item.method}`, item)
  } }
  services.set('typert', typert)
  const ctx = { get: name => { assert.notEqual(name, 'agents'); return services.get(name) }, reflect: { provide: (name, value) => services.set(name, value) } }
  const service = applyRemote(ctx)
  assert.equal(applyRemote(ctx), service)
  assert.equal(registration.length, 1)
  assert.deepEqual(registration[0], tasteRemoteContribution())
  assert.equal(endpoints.size, 41)
  for (const method of ['listWorkspaces', 'previewWorkspaceBinding', 'bindWorkspace', 'listNotifications', 'ackNotification', 'listDocSuggestions', 'dismissDocSuggestion', 'listEvidence',
    'exportMarkdown', 'exportJsonBackup', 'exportSyncOps', 'importSyncOps']) {
    assert.ok(endpoints.has(`weirTaste/${method}`), method)
  }
  for (const method of TASTE_REMOTE_METHODS) {
    const descriptor = endpoints.get(`weirTaste/${method}`)
    assert.equal(descriptor.service, serviceKey)
    assert.deepEqual(descriptor.invocation, { kind: 'direct' })
    assert.deepEqual(descriptor.parameters, [{ name: 'args', wire: 'args', source: 'json', codec: { mode: 'src-json' } }])
    assert.deepEqual(descriptor.cancellation, method === 'waitForCase' ? { parameter: 'signal' } : undefined)
    assert.equal(typeof service[method], 'function')
  }
  assert.equal(service.typertRemote.serviceKey, serviceKey)
  assert.equal(service.typertRemote.service, service)
  const { value: created } = await service.createEntry({ ...tuple, actor: 'auto_extract', status: 'disabled', userLocked: false })
  assert.equal(created.status, 'active')
  assert.equal(created.userLocked, true)
  const { entryId } = created
  assert.deepEqual((await service.getEntry({ entryId })).value, created)
  assert.equal((await service.listEntries({ query: 'reasoning' })).value[0].entryId, entryId)
  assert.equal((await service.updateEntry({ entryId, patch: { prefer: 'Edited' }, expectedRevision: 1 })).value.revision, 2)
  assert.equal((await service.updateEntry({ entryId, patch: { prefer: 'Stale' }, expectedRevision: 1 })).error.code, 'REVISION_CONFLICT')
  assert.equal((await service.setTier({ entryId, tier: 'hot' })).value.tier, 'hot')
  assert.equal((await service.setStatus({ entryId, status: 'disabled' })).value.status, 'disabled')
  assert.equal((await service.rollbackEntry({ entryId, targetRevision: 1 })).value.prefer, tuple.prefer)
  assert.equal((await service.revisions({ entryId })).value.length, 5)
  const evidence = await broker.entries.addEvidence({ entryId, sessionId: 'session-1', excerpt: 'A short source quote', triggerKind: 'explicit_preference' })
  assert.deepEqual((await service.listEvidence({ entryId })).value, [evidence])
  const note = broker.notifications.record({ entryId, kind: 'trial_created', summary: 'Edited' })
  assert.deepEqual((await service.listNotifications({ unacknowledgedOnly: true })).value, [note])
  assert.equal((await service.ackNotification({ notificationId: note.notificationId })).value.acknowledged, true)
  assert.deepEqual((await service.listNotifications({ unacknowledgedOnly: true })).value, [])
  const doc = await broker.entries.addDocSuggestion({ title: 'One fact', content: 'Keep the reference nearby.', targetDoc: 'AGENTS.md' })
  assert.deepEqual((await service.listDocSuggestions({})).value, [doc])
  assert.equal((await service.dismissDocSuggestion({ suggestionId: doc.suggestionId })).value.dismissed, true)
  assert.deepEqual((await service.listDocSuggestions({})).value, [])
  assert.equal((await service.deleteEntry({ entryId, hard: true })).value.deleted, true)
  assert.deepEqual(await service.getEntry({ entryId }), { ok: true, value: null })
  assert.deepEqual(await service.autoAnswerHistory({}), { ok: true, value: [] })
  assert.equal((await service.inspectLegacyDecision({ dbPath: 'not accepted' })).value.error.code, 'LEGACY_MISSING')
  assert.equal((await service.overview([])).error.code, 'INVALID_INPUT')
  endpoints.clear()
  assert.equal((await service.overview({})).ok, true)
  assert.equal(registration.length, 2)
  assert.equal((await createTasteRemoteService({ broker: () => undefined }).overview()).error.code, 'TASTE_UNAVAILABLE')
})

test('remote card endpoints wake on commits, forward cancellation and do not expose workspaceKey', async t => {
  const { broker, home } = fixture(t)
  const service = createTasteRemoteService({ broker: () => broker })
  const { entryId } = await broker.createEntry(tuple)
  const ids = { sessionId: 'root', callId: 'remote-call' }
  const cancelled = new AbortController()
  const disconnect = service.waitForCase({ ...ids, callId: 'missing' }, cancelled.signal)
  assert.equal(broker.graceCoordinator.caseWaiters.size, 1)
  cancelled.abort()
  assert.equal((await disconnect).error.code, 'WAIT_ABORTED')
  assert.equal(broker.graceCoordinator.caseWaiters.size, 0)
  assert.deepEqual(await service.caseForCall(ids), { ok: true, value: null })
  const waiting = service.waitForCase(ids)
  const questions = [{ id: 'q', question: 'Which approach?', options: [{ label: 'A' }] }]
  const pending = broker.graceCoordinator.startGrace({ rootSessionId: ids.sessionId, callId: ids.callId, workspaceKey: home,
    questions, proposedAnswers: [{ id: 'q', selected: ['A'] }], rationale: 'Matches your approach.', citedEntryIds: [entryId] })
  void pending.catch(() => {})
  const { value: card } = await waiting
  const { caseId } = card
  assert.deepEqual((await service.getAutoAnswerCase({ caseId })).value, card)
  assert.deepEqual((await service.caseForCall(ids)).value, card)
  assert.deepEqual((await service.autoAnswerHistory({ sessionId: ids.sessionId, limit: 1 })).value, [card])
  assert.deepEqual((await service.autoAnswerHistory({ sessionId: 'other' })).value, [])
  assert.equal(Object.hasOwn(card, 'workspaceKey'), false)
  assert.equal(card.ownerId, null)
  assert.equal(card.citedEntries[0].entryId, entryId)
  const waitingForHold = service.waitForCase({ ...ids, afterUpdatedAt: card.updatedAt })
  const { value: held } = await service.holdCase({ caseId, workspaceKey: '/not/a/caller/override' })
  assert.equal(held.state, 'held')
  assert.deepEqual((await waitingForHold).value, held)
  assert.equal((await service.applyCaseNow({ caseId })).error.code, 'CASE_CONFLICT')
  const answers = [{ id: 'q', selected: ['A'] }]
  // Expiry must detach the observer, not the held question. Submit in the
  // gap, before the next subscriber exists, then recover by watermark.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const resume = { ...ids, afterUpdatedAt: held.updatedAt }
  const idle = service.waitForCase(resume)
  t.mock.timers.tick(4000)
  assert.deepEqual(await idle, { ok: true, value: { idle: true } })
  assert.equal(broker.graceCoordinator.caseWaiters.size, 0)
  t.mock.timers.reset()
  const applied = await service.submitHeldCase({ caseId, answers })
  assert.equal(applied.value.state, 'applied')
  assert.deepEqual(await service.waitForCase(resume), applied)
  assert.equal(broker.graceCoordinator.caseWaiters.size, 0)
  assert.deepEqual(await pending, { answers })
  assert.equal((await service.acknowledgeCase({ caseId })).value.feedbackState, 'acknowledged')
  const corrected = (await service.correctCase({ caseId, note: 'Prefer the alternate here.' })).value
  assert.equal(corrected.case.feedbackState, 'corrected')
  assert.equal(corrected.delivered, false)
  assert.equal(Object.hasOwn(corrected.case, 'workspaceKey'), false)
})

test('session initialization never overwrites a saved choice and remote resolves child lineage cold', async t => {
  let enabled = true
  const { broker } = fixture(t, { config: () => ({ tasteAutoAnswerDefault: enabled, tasteLearningEnabled: false }),
    sessionQuery: { traceSession: async id => id === 'child' ? { complete: true, root: { header: { id: 'parent' } } } : { complete: false } },
  })
  assert.equal((await broker.initSessionAutoAnswerDefault({ id: 'parent' })).enabled, true)
  assert.equal((await broker.setSessionAutoAnswer({ sessionId: 'child', rootSessionId: 'wrong', enabled: false })).rootSessionId, 'parent')
  assert.equal((await broker.initSessionAutoAnswerDefault({ id: 'parent' })).enabled, false)
  assert.equal((await broker.entries.getSessionAutoAnswer('child')), null)
  assert.equal((await broker.sessionAutoAnswer({ rootSessionId: 'historical' })).source, 'fallback')
  await assert.rejects(broker.setSessionAutoAnswer({ sessionId: 'unresolved', enabled: true }), { code: 'SESSION_UNAVAILABLE' })
  enabled = false
  assert.deepEqual(await broker.sessionAutoAnswer({ sessionId: 'child' }), (await broker.entries.getSessionAutoAnswer('parent')))
  assert.equal((await broker.initSessionAutoAnswerDefault({ id: 'new' })).enabled, false)
  assert.equal((await broker.entries.getSessionAutoAnswer('historical')), null)
})

test('settings validate sidecar rungs and grace constraints on both faces', () => {
  for (const [key, value] of Object.entries(TASTE_DEFAULTS)) assert.equal(FIELD_DEFAULTS[key], value, key)
  assert.equal(FIELD_DEFAULTS.tasteSidecarChain, undefined)
  const chain = [{ provider: 'test', model: 'small', reasoningEffort: 'low' }]
  const input = { tasteSidecarChain: JSON.stringify(chain), tasteGraceMinMs: 5000, tasteGraceMaxMs: 5000, tasteLearningEnabled: false, tasteAutoAnswerDefault: true }
  assert.equal(Config['~standard'].validate(input).issues, undefined)
  assert.deepEqual(computeSections(input).taste, { sidecarChain: chain, graceMinMs: 5000, graceMaxMs: 5000, learningEnabled: false, autoAnswerDefault: true })
  for (const raw of ['', '  ', '[]']) assert.equal(computeSections({ tasteSidecarChain: raw }).taste, undefined)
  for (const [key, value] of [['tasteGraceMinMs', 10001], ['tasteGraceMaxMs', 2999], ['tasteTimeoutMs', -1],
    ['tasteSidecarChain', '[{}]'], ['tasteSidecarChain', 'true'], ['tasteSidecarChain', '[[1]]'], ['tasteSidecarChain', '['],
    ['tasteSidecarChain', '[{"provider":"p","model":"m","reasoningEffort":2}]']]) {
    const invalid = { [key]: value }
    assert.ok(Config['~standard'].validate(invalid).issues.length, key)
    assert.throws(() => computeSections(invalid), /taste/)
  }
})

test('sessionId derives workspace binding from live agents and cold sessionQuery without exposing paths', async t => {
  const { broker, home } = fixture(t, {
    agents: {
      get: id => id === 'live-root'
        ? { session: { header: { id: 'live-root', cwd: home, delegationDepth: 0 } } }
        : id === 'live-child'
          ? { session: { header: { id: 'live-child', cwd: join(home, 'lane'), delegationDepth: 1 } } }
          : undefined,
    },
    sessionQuery: {
      readSession: async id => id === 'cold-root'
        ? { session: { id: 'cold-root', cwd: home, delegationDepth: 0 }, inheritedEventCount: 0, events: [] }
        : id === 'cold-child'
          ? { session: { id: 'cold-child', cwd: join(home, 'lane'), delegationDepth: 1 }, inheritedEventCount: 0, events: [] }
          : null,
      traceSession: async id => (id === 'live-child' || id === 'cold-child')
        ? { complete: true, root: { header: { id: 'root', cwd: home } } }
        : { complete: false },
    },
  })

  const empty = await broker.overview({ sessionId: 'live-root' })
  assert.equal(empty.workspace.ownerId, null)
  const created = await broker.createEntry({ entry: tuple, sessionId: 'live-root' })
  assert.equal(created.scope, 'workspace')
  for (const sessionId of ['live-root', 'cold-root', 'live-child', 'cold-child']) {
    const overview = await broker.overview({ sessionId })
    assert.equal(overview.workspace.ownerId, created.ownerId)
    assert.deepEqual(Object.keys(overview.workspace).sort(), ['ownerId', 'title', 'workspaceId'])
    assert.ok(!JSON.stringify(overview).includes(home))
    assert.equal(overview.counts.active, 1)
  }
  const updated = await broker.updateEntry({ entryId: created.entryId, patch: { prefer: 'Updated prose' }, sessionId: 'cold-root' })
  assert.equal(updated.ownerId, created.ownerId)
  assert.equal((await broker.overview({ sessionId: 'missing-session' })).workspace, null)
  assert.deepEqual((await broker.listEntries()).map(item => item.entryId), [created.entryId])
})

test('overview().hotCard reports real pinned/auto counts, budget caps, and workspace isolation', async t => {
  const options = { tasteHotMaxEntries: 3, tasteHotMaxTokens: 800 }
  const sessions = new Map()
  const { broker, home } = fixture(t, { config: () => options, agents: { get: id => sessions.get(id) } })
  const repoA = join(home, 'repo-a')
  const repoB = join(home, 'repo-b')
  mkdirSync(repoA)
  mkdirSync(repoB)

  await broker.createEntry({ ...tuple, prefer: 'Global pinned', tier: 'hot', scope: 'global' })
  await broker.createEntry({ ...tuple, prefer: 'Global auto', tier: 'auto', scope: 'global' })
  await broker.createEntry({ ...tuple, prefer: 'Global warm', tier: 'warm', scope: 'global' })
  const disabled = await broker.createEntry({ ...tuple, prefer: 'Global disabled', tier: 'hot', scope: 'global' })
  await broker.setStatus({ entryId: disabled.entryId, status: 'disabled' })
  sessions.set('a', { session: { header: { cwd: repoA } } })
  sessions.set('b', { session: { header: { cwd: repoB } } })
  await broker.createEntry({ entry: { ...tuple, prefer: 'Repo A pinned', tier: 'hot' }, sessionId: 'a' })
  await broker.createEntry({ entry: { ...tuple, prefer: 'Repo B auto', tier: 'auto' }, sessionId: 'b' })

  const ovA = await broker.overview({ sessionId: 'a' })
  assert.equal(ovA.hotCard.includedCount, 3)
  assert.equal(ovA.hotCard.pinnedCount, 2)
  assert.equal(ovA.hotCard.maxEntries, 3)
  assert.equal(ovA.hotCard.maxTokens, 800)
  assert.ok(ovA.hotCard.estimatedTokens > 0)

  const ovB = await broker.overview({ sessionId: 'b' })
  assert.equal(ovB.hotCard.includedCount, 3)
  assert.equal(ovB.hotCard.pinnedCount, 1)

  const context = cwd => ({ agent: { session: { header: { cwd } } } })
  const unbound = await broker.overview()
  assert.equal(unbound.workspace, null)
  assert.equal(unbound.counts.active, 3, 'badge counts only global preferences without a binding')
  assert.deepEqual(unbound.hotCard, { includedCount: 2, pinnedCount: 1, maxEntries: 3,
    estimatedTokens: Math.ceil(broker.renderTier1(context()).length / 4), maxTokens: 800 })
  assert.doesNotMatch(broker.renderTier1(context()), /Repo [AB]/)
  assert.equal(ovA.hotCard.estimatedTokens, Math.ceil(broker.renderTier1(context(repoA)).length / 4))
  options.tasteLearningEnabled = false
  for (const workspaceKey of [undefined, repoA]) {
    const disabled = await broker.overview({ sessionId: workspaceKey ? 'a' : undefined })
    assert.equal(disabled.tasteLearningEnabled, false)
    assert.ok(disabled.counts.active > 0)
    assert.deepEqual(disabled.hotCard, { includedCount: 0, pinnedCount: 0, maxEntries: 3, estimatedTokens: 0, maxTokens: 800 })
    assert.equal(broker.renderTier1(context(workspaceKey)), '')
  }
  options.tasteLearningEnabled = true

  options.tasteHotMaxEntries = 1
  const ovCapped = await broker.overview({ sessionId: 'a' })
  assert.equal(ovCapped.hotCard.includedCount, 1)
  assert.equal(ovCapped.hotCard.pinnedCount, 1)
  assert.equal(ovCapped.hotCard.maxEntries, 1)

  options.tasteHotMaxEntries = 20
  options.tasteHotMaxTokens = 10
  const ovTokenZero = await broker.overview({ sessionId: 'a' })
  assert.deepEqual(ovTokenZero.hotCard, { includedCount: 0, pinnedCount: 0, maxEntries: 20, estimatedTokens: 0, maxTokens: 10 })
})

test('remote tier changes reject a stale entry revision atomically', async t => {
  const { broker } = fixture(t)
  const remote = createTasteRemoteService({ broker: () => broker })
  const entry = await broker.createEntry(tuple)
  const latest = await broker.updateEntry({ entryId: entry.entryId, patch: { because: 'Concurrent edit' } })
  const stale = await remote.setTier({ entryId: entry.entryId, expectedRevision: entry.revision, tier: 'hot' })
  assert.equal(stale.error?.code, 'REVISION_CONFLICT')
  assert.deepEqual((await broker.getEntry(entry)), latest)
  const saved = await remote.setTier({ entryId: entry.entryId, expectedRevision: latest.revision, tier: 'hot' })
  assert.equal(saved.value?.tier, 'hot')
  assert.equal(saved.value?.revision, latest.revision + 1)
})

test('readiness does not open a store; retry starts one generation and never recreates a failed database', async t => {
  const { broker } = fixture(t)
  const remote = createTasteRemoteService({ broker: () => broker })
  const status = async () => (await remote.readiness()).value
  const before = await status()
  assert.equal(before.storage.state, 'idle')
  assert.equal(before.matching.state, 'idle')
  assert.equal(existsSync(broker.databasePath()), false)
  const { generation } = before.storage
  const request = { part: 'storage', generation }
  const [first, again] = await Promise.all([remote.retry(request), remote.retry(request)])
  assert.equal(first.value.storage.generation, generation + 1)
  assert.equal(again.value.storage.generation, generation + 1)
  await broker.reconcileWorkspaces({ existingOnly: true })
  assert.equal(existsSync(broker.databasePath()), false)
  await broker.createEntry(tuple)
  assert.equal((await status()).storage.state, 'ready')
  assert.equal((await remote.retry({ part: 'import', generation })).error.code, 'INVALID_INPUT')
})

test('remote wait bounds the entire read and projection, even if the broker ignores cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signals = []
  const service = createTasteRemoteService({ broker: () => ({
    waitForCase: (_, signal) => { signals.push(signal); return new Promise(() => {}) },
  }) })
  const controller = new AbortController()
  const expired = service.waitForCase({})
  const cancelled = service.waitForCase({}, controller.signal)
  controller.abort()
  const observed = promise => Promise.race([promise, new Promise(resolve => setImmediate(resolve, 'still waiting'))])
  assert.equal((await observed(cancelled))?.error?.code, 'WAIT_ABORTED')
  t.mock.timers.tick(4000)
  assert.deepEqual(await observed(expired), { ok: true, value: { idle: true } })
  assert.ok(signals.every(signal => signal.aborted))
})
