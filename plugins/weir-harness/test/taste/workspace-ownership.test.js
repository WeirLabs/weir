import { tasteRegistry } from '../helpers/taste-workspace-registry.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TasteBroker } from '../../src/taste/broker.js'
import { createTasteRemoteService } from '../../src/taste/remote.js'
import { runExtraction } from '../../src/taste/capture/extractor.js'
import { applyTasteAutoAnswerHook } from '../../src/taste/auto-answer/hook.js'
import { createRuntimeTasteView } from '../../src/taste/runtime-visibility.js'

const tuple = { when: 'Drafting', prefer: 'Use plain language', over: 'Use jargon', because: 'Readers can follow', tier: 'hot' }
const target = workspaceId => ({ scope: 'workspace', workspaceId })
const global = { scope: 'global' }
const { tier: _tier, ...counterfactual } = tuple
const route = { provider: 'mock', model: 'taste' }
const questions = [{ id: 'draft', question: 'How should we draft this?', options: [{ label: 'Plain' }, { label: 'Formal' }] }]
const proposal = entry => ({ outcome: 'propose', answers: [{ id: 'draft', selected: ['Plain'] }], rationale: 'Matches the visible preference', citedEntryIds: [entry.entryId] })
const ids = rows => rows.map(row => row.entryId).sort()
const reinforce = entry => ({ action: 'reinforce', targetEntryId: entry.entryId })
const create = (scope, prefer) => ({ ...counterfactual, prefer, scope, action: 'create', confidence: 'high', categories: ['general'] })

function sidecar(respond) {
  return { listProviders: () => [{ id: route.provider }], listModels: () => [{ id: route.model }], resolveModelInfo: () => ({ id: route.model }),
    async *stream({ messages }) {
      const payload = await respond(JSON.parse(messages[0].content[0].text))
      yield { type: 'text-delta', text: JSON.stringify(payload) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
}

const extract = (broker, llm, session, citedEntryIds) => runExtraction({ llm, route, timeoutMs: 2000, broker, session,
  sessionId: session.id, workspaceKey: session.header.cwd, triggerKind: 'question_answer', strength: 'strong', windowText: 'Drafting', keywords: 'Drafting', citedEntryIds })

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'weir-taste-workspaces-')))
  const registry = new Map()
  const sessions = new Map()
  const brokers = []
  t.after(async () => {
    for (const broker of brokers) await broker.close()
    rmSync(home, { recursive: true, force: true })
  })
  const register = (id, path, title = 'Writing', sessionIds = []) => registry.set(id, { id, path: realpathSync(path), title, sessionIds })
  const workspaceRegistry = tasteRegistry(registry)
  const broker = (name = 'one', workspace = workspaceRegistry, options = {}) => {
    const result = new TasteBroker({ profileContext: { home, name }, workspaceRegistry: workspace,
      agents: { get: id => sessions.has(id) ? { session: sessions.get(id) } : undefined, roots: () => [...sessions.values()].map(session => ({ session })) },
      ...options })
    brokers.push(result)
    return result
  }
  const dir = (name, origin) => {
    const path = join(home, name)
    mkdirSync(path, { recursive: true })
    if (origin) {
      mkdirSync(join(path, '.git'))
      writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\n  url = ${origin}\n`)
    }
    return path
  }
  const session = (id, cwd) => { const value = { id, header: { id, cwd } }; sessions.set(id, value); return value }
  return { home, broker, dir, register, registry, session }
}

const render = (broker, session) => broker.renderTier1({ agent: { session } })

async function ownedFixture(t, options) {
  const f = fixture(t)
  const sessions = ['a', 'b', 'unbound'].map(id => {
    const path = f.dir(id)
    f.register(id, path)
    return Object.assign(f.session(`s-${id}`, path), { requestContext: () => route })
  })
  const broker = f.broker('ownership', undefined, options)
  const seed = (where, prefer) => broker.createEntry({ entry: { ...tuple, prefer }, target: where })
  const entries = await Promise.all([seed(global, 'Global rule'), seed(target('a'), 'A private rule'), seed(target('b'), 'B private rule')])
  const rejected = await Promise.all([seed(global, 'Reject global rule'), seed(target('a'), 'Reject A private rule'), seed(target('b'), 'Reject B private rule')])
  for (const entry of rejected) await broker.setStatus({ entryId: entry.entryId, status: 'rejected' })
  return { broker, sessions, entries, rejected }
}

test('cold child slice resolves the current owner in the read and rejects session replacement', async t => {
  const f = fixture(t)
  const a = f.dir('a'), b = f.dir('b')
  f.register('a', a)
  f.register('b', b)
  const seed = f.broker()
  await seed.createEntry({ entry: { ...tuple, prefer: 'Private A' }, target: target('a') })
  await seed.createEntry({ entry: { ...tuple, prefer: 'Private B' }, target: target('b') })
  await seed.close()
  const broker = f.broker(), session = f.session('root', a)
  const read = () => broker.renderChildSlice({ session, targetKind: 'category', targetName: 'deep' })
  const slice = await read()
  assert.match(slice, /Private A/)
  assert.doesNotMatch(slice, /Private B/)
  const pending = read()
  f.session('root', b)
  await assert.rejects(pending, { code: 'STALE' })
})
test('SQLite runtime selection is global plus one owner, never a management owner override', async t => {
  const { broker, sessions, entries, rejected } = await ownedFixture(t)
  const [universal, a, b] = entries
  const [sa, sb, unbound] = sessions
  const inventory = await broker.listWorkspaces()
  const live = { statuses: ['active'] }
  for (const [session, ownerId, selected, suppressed] of [
    [sa, a.ownerId, [universal, a], rejected.slice(0, 2)],
    [sb, b.ownerId, [universal, b], [rejected[0], rejected[2]]],
    [unbound, undefined, [universal], rejected.slice(0, 1)],
  ]) {
    const view = createRuntimeTasteView(broker.entries, ownerId)
    // Even extra raw-store flags cannot widen the view or expose tombstones.
    assert.deepEqual(ids(await view.list({ ...live, ownerId: undefined, includeGlobal: false })), ids(selected))
    const narrowed = await view.list({ ...live, scope: 'workspace', ownerId: session === sb ? a.ownerId : b.ownerId })
    assert.deepEqual(ids(narrowed), ids(selected.filter(entry => entry.scope === 'workspace')))
    assert.deepEqual(ids(await view.listSuppressions({ ownerId: undefined })), ids(suppressed))
    assert.deepEqual(ids((await Promise.all(entries.map(entry => view.get(entry.entryId)))).filter(Boolean)), ids(selected))
    assert.deepEqual(ids(await broker.recall({ query: 'Drafting', ownerId: b.ownerId }, session)), ids(selected))
    assert.deepEqual(ids(await broker.recall({ scope: 'workspace' }, session)), ids(narrowed))
    const card = render(broker, session)
    const slice = await broker.renderChildSlice({ workspaceKey: session.header.cwd, targetKind: 'category', targetName: 'deep' })
    for (const entry of entries) {
      assert.equal(card.includes(entry.prefer), selected.includes(entry))
      assert.equal(slice.includes(entry.prefer), selected.includes(entry))
    }
    assert.equal(render(broker, session), card)
  }
  assert.deepEqual(await broker.listWorkspaces(), inventory)
  assert.equal(inventory.workspaces.find(row => row.workspaceId === 'unbound').ownerId, null)
  for (const [filters, selected, suppressed] of [[{}, entries, rejected], [{ ownerId: null }, [universal], [rejected[0]]],
    [{ ownerId: b.ownerId }, [b], [rejected[2]]]]) {
    assert.deepEqual(ids((await broker.listEntries({ ...filters, ...live }))), ids(selected))
    assert.deepEqual(ids((await broker.listSuppressions(filters))), ids(suppressed))
  }
  const deleted = await broker.deleteEntry({ entryId: a.entryId })
  const view = createRuntimeTasteView(broker.entries, a.ownerId)
  assert.equal(await view.get(a.entryId), null)
  assert.deepEqual(ids(await view.list({ ...live, includeDeleted: true })), [universal.entryId])
  assert.equal((await broker.getEntry({ entryId: a.entryId })).deletedAt, deleted.deletedAt)
})

test('actual capture and answer packs keep identical owner boundaries with different status rules', async t => {
  const packs = []
  let reply
  const llm = sidecar(pack => { packs.push(pack); return reply })
  const { broker, sessions: [sa, sb, unbound], entries: [universal, a, b], rejected } = await ownedFixture(t, { llm })
  const candidate = await broker.remember({ ...tuple, when: 'Reviewing headings', prefer: 'A candidate rule', scope: 'workspace' }, sa)
  await broker.setStatus({ entryId: candidate.entryId, status: 'candidate' })
  const disabled = await broker.createEntry({ entry: { ...tuple, prefer: 'A disabled rule' }, target: target('a') })
  await broker.setStatus({ entryId: disabled.entryId, status: 'disabled' })
  const deleted = await broker.createEntry({ entry: { ...tuple, prefer: 'A deleted rule' }, target: target('a') })
  await broker.deleteEntry({ entryId: deleted.entryId })
  const cited = [b, a, candidate, disabled, deleted, universal].map(entry => entry.entryId)
  const fingerprints = new Map((await broker.listSuppressions()).map(row => [row.entryId, row.fingerprint]))
  for (const [session, eligible, answerEntries, suppressed] of [
    [unbound, [universal], [universal], rejected.slice(0, 1)],
    [sa, [universal, a, candidate], [universal, a], rejected.slice(0, 2)],
    [sb, [universal, b], [universal, b], [rejected[0], rejected[2]]],
  ]) {
    // The same direct IDs (including foreign, disabled and deleted rows) enter
    // each run. The candidate has no match for the capture query, so only
    // the direct lookup can admit it.
    reply = { actions: [reinforce(candidate), reinforce(b)] }
    const capture = await extract(broker, llm, session, cited)
    assert.equal(capture.reinforced, Number(session !== unbound))
    assert.equal(capture.filtered, session === unbound ? 2 : 1)
    assert.deepEqual(ids(packs.at(-1).existing), ids(eligible))
    assert.deepEqual(packs.at(-1).suppressions.map(row => row.fingerprint).sort(), suppressed.map(row => fingerprints.get(row.entryId)).sort())
    reply = proposal(universal)
    assert.equal((await broker.handleQuestionHook({ agent: { session }, request: { questions } })).outcome, 'propose')
    assert.deepEqual(ids(packs.at(-1).entries), ids(answerEntries))
  }
  assert.equal((await broker.getEntry({ entryId: candidate.entryId })).reinforcements, 1)
  assert.equal((await broker.listWorkspaces()).workspaces.find(row => row.workspaceId === 'unbound').ownerId, null)
})

test('rebinding inside the inference window rejects both stale writes and stale answers', { timeout: 5000 }, async t => {
  const captureStarted = Promise.withResolvers(), answerStarted = Promise.withResolvers(), resume = Promise.withResolvers()
  let paused = true
  const llm = sidecar(async pack => {
    if (!paused) return proposal(b)
    const capture = 'existing' in pack
    const started = capture ? captureStarted : answerStarted
    started.resolve(pack)
    await resume.promise
    return capture ? { actions: [create('global', 'Stale global rule'), create('workspace', 'Stale workspace rule'),
      reinforce(a), { action: 'refine', targetEntryId: universal.entryId, addExceptions: ['Stale exception'] },
      { action: 'suggest_repo_doc', title: 'Stale note', content: 'Do not save', targetDoc: 'AGENTS.md' }] } : proposal(a)
  })
  const { broker, sessions: [session], entries: [universal, a, b], rejected } = await ownedFixture(t, { llm, config: { tasteTimeoutMs: 2000 } })
  const input = { agent: { session }, questions, wait: { callId: 'stale-answer' } }
  let handler
  applyTasteAutoAnswerHook({ on: (_event, listener) => { handler = listener } }, () => broker)
  const capture = extract(broker, llm, session)
  const answer = handler(input, () => 'native fallback')
  const [capturePack, answerPack] = await Promise.all([captureStarted.promise, answerStarted.promise])
  try {
    assert.deepEqual(ids(capturePack.existing), ids([universal, a]))
    assert.deepEqual(ids(answerPack.entries), ids([universal, a]))
    const binding = { ownerId: b.ownerId, workspaceId: 'a' }
    await broker.bindWorkspace({ ...binding, confirmation: (await broker.previewWorkspaceBinding(binding)).confirmation })
  } finally { resume.resolve() }
  const captured = await capture
  assert.equal(captured.outcome, 'noop')
  assert.equal(captured.created + captured.reinforced + captured.refined + captured.docSuggested, 0)
  assert.equal(await answer, 'native fallback')
  assert.equal(await broker.caseForCall({ sessionId: session.id, callId: input.wait.callId }), null)
  assert.equal((await broker.getEntry({ entryId: a.entryId })).appliedCount, 0)
  assert.equal((await broker.getEntry({ entryId: a.entryId })).reinforcements, 0)
  assert.deepEqual((await broker.listEvidence({ entryId: a.entryId })), [])
  assert.deepEqual((await broker.listEvidence({ entryId: universal.entryId })), [])
  assert.deepEqual((await broker.listDocSuggestions()), [])
  assert.deepEqual(ids((await broker.listEntries())), ids([universal, a, b, ...rejected]))
  assert.deepEqual(ids(await broker.recall({ scope: 'workspace' }, session)), [b.entryId])
  paused = false
  const next = await broker.handleQuestionHook({ agent: { session }, request: { questions } })
  assert.deepEqual(next.citedEntryIds, [b.entryId])
})

test('management RPC creates for another ordinary directory without leaking across runtime owners', async t => {
  const f = fixture(t)
  const a = f.dir('a'), b = f.dir('b')
  f.register('a', a, 'Writing', ['sa']); f.register('b', b)
  const sa = f.session('sa', a), sb = f.session('sb', b)
  const broker = f.broker()
  const rpc = createTasteRemoteService({ broker: () => broker })
  const call = async (method, args) => { const result = await rpc[method](args); assert.equal(result.ok, true, JSON.stringify(result)); return result.value }
  assert.deepEqual(await call('listWorkspaces', {}), { workspaces: [{ workspaceId: 'a', title: 'Writing', path: a, ownerId: null },
    { workspaceId: 'b', title: 'Writing', path: b, ownerId: null }], owners: [], defaultTarget: global })
  assert.deepEqual((await call('listWorkspaces', { sessionId: 'sa' })).defaultTarget, target('a'))
  const cardA = await call('createEntry', { entry: { ...tuple, prefer: 'Use A phrasing' }, sessionId: 'sa' })
  const cardB = await call('createEntry', { entry: { ...tuple, prefer: 'Use B phrasing' }, target: target('b'), sessionId: 'sa' })
  const universal = await call('createEntry', { entry: { ...tuple, prefer: 'Universal rule' } })
  assert.notEqual(cardA.ownerId, cardB.ownerId)
  assert.match(cardA.ownerId, /^[\da-f-]{36}$/)
  assert.deepEqual((await call('listEntries', {})).map(e => e.entryId).sort(), [cardA, cardB, universal].map(e => e.entryId).sort())
  assert.deepEqual((await call('listEntries', { ownerId: cardB.ownerId, sessionId: 'sa' })).map(e => e.entryId), [cardB.entryId])
  assert.deepEqual((await call('listEntries', { ownerId: null })).map(e => e.entryId), [universal.entryId])
  const edited = await call('updateEntry', { entryId: cardB.entryId, patch: { prefer: 'Use B plain text' }, expectedRevision: 1, sessionId: 'sa' })
  assert.equal(edited.ownerId, cardB.ownerId)
  assert.match(render(broker, sb), /Use B plain text/)
  assert.doesNotMatch(render(broker, sa), /Use B/)
  assert.match(render(broker, sa), /Universal rule/)
  assert.equal((await call('overview', { sessionId: 'sa' })).counts.active, 2)
  assert.equal((await call('overview', {})).counts.active, 1)
  const moved = await call('updateEntry', { entryId: cardB.entryId, patch: {}, expectedRevision: edited.revision, target: target('a') })
  assert.equal(moved.ownerId, cardA.ownerId)
  assert.equal(moved.revision, 3)
  assert.match(broker.peekSessionTasteDelta(sa).text, /Added or updated preferences:\n- .*Use B plain text/)
  assert.match(broker.peekSessionTasteDelta(sb).text, /No longer active in this session:\n- Use B plain text/)
  assert.equal((await call('revisions', { entryId: cardB.entryId })).at(-1).snapshot.ownerId, cardB.ownerId)
})

test('registry removal and re-registration require association; preview cancellation and stale confirmation are read-only', async t => {
  const f = fixture(t)
  const a = f.dir('old-a'), b = f.dir('b'), c = f.dir('c')
  f.register('a', a); f.register('b', b); f.register('c', c)
  const sa = f.session('sa', a), sb = f.session('sb', b)
  let broker = f.broker()
  const old = await broker.createEntry({ entry: { ...tuple, prefer: 'A preference' }, target: target('a') })
  const existing = await broker.createEntry({ entry: { ...tuple, prefer: 'B preference' }, target: target('b') })
  assert.match(render(broker, sa), /A preference/)
  const frozen = await broker.renderChildSlice({ workspaceKey: a, targetKind: 'category', targetName: 'deep' })
  await broker.saveChildSlice('opaque-child-id', frozen)
  assert.match(frozen, /A preference/)
  f.registry.delete('a'); f.register('new-a', a)
  assert.match(broker.peekSessionTasteDelta(sa).text, /No longer active in this session:\n- A preference/)
  assert.equal((await broker.listWorkspaces()).owners.find(x => x.ownerId === old.ownerId).workspaceId, null)
  const binding = { ownerId: old.ownerId, workspaceId: 'b' }
  const preview = (await broker.previewWorkspaceBinding(binding))
  assert.equal(preview.requiresConfirmation, true)
  assert.equal(preview.displacedOwner.ownerId, existing.ownerId)
  assert.equal(preview.displacedOwner.entryCount, 1)
  assert.match(render(broker, sb), /B preference/)
  await assert.rejects(broker.bindWorkspace(binding), { code: 'BINDING_CONFIRMATION_REQUIRED' })
  await broker.bindWorkspace({ ownerId: existing.ownerId, workspaceId: 'c', confirmation: (await broker.previewWorkspaceBinding({ ownerId: existing.ownerId, workspaceId: 'c' })).confirmation })
  await assert.rejects(broker.bindWorkspace({ ...binding, confirmation: preview.confirmation }), { code: 'BINDING_CONFIRMATION_REQUIRED' })
  const current = await broker.createEntry({ entry: { ...tuple, prefer: 'New B preference' }, target: target('b') })
  await broker.bindWorkspace({ ...binding, confirmation: (await broker.previewWorkspaceBinding(binding)).confirmation })
  const rebound = broker.peekSessionTasteDelta(sb).text
  assert.match(rebound, /Added or updated preferences:\n- .*A preference/)
  assert.match(rebound, /No longer active in this session:\n- B preference/)
  assert.doesNotMatch(rebound, /New B preference/)
  assert.equal((await broker.getEntry({ entryId: old.entryId })).revision, old.revision)
  assert.equal((await broker.getEntry({ entryId: current.entryId })).revision, current.revision)
  assert.equal((await broker.listWorkspaces()).owners.find(x => x.ownerId === current.ownerId).workspaceId, null)
  await broker.close()
  broker = f.broker()
  await broker.reconcileWorkspaces()
  assert.match(render(broker, sb), /A preference/)
  assert.equal((await broker.loadChildSlice('opaque-child-id')), frozen)
  assert.equal((await broker.recall({ scope: 'workspace' }, sb))[0].entryId, old.entryId)
})

test('headless exact cwd creates only on write and continues when that directory is registered', async t => {
  const f = fixture(t)
  const cwd = f.dir('plain'), nested = f.dir('plain/nested')
  const alias = join(f.home, 'alias'); symlinkSync(cwd, alias, 'junction')
  const sa = f.session('sa', alias), sb = f.session('sb', nested)
  let broker = f.broker('headless', null)
  const universal = await broker.createEntry({ entry: { ...tuple, prefer: 'Global note' } })
  assert.deepEqual(ids(await broker.recall({}, sa)), [universal.entryId])
  assert.deepEqual(await broker.recall({ scope: 'workspace' }, sa), [])
  assert.deepEqual((await broker.listWorkspaces()).owners, [])
  const local = await broker.remember({ ...tuple, scope: 'workspace', prefer: 'Plain folder note' }, sa)
  assert.match(render(broker, sa), /Plain folder note/)
  assert.doesNotMatch(render(broker, sb), /Plain folder note/)
  assert.match(render(broker, sb), /Global note/)
  await broker.close()
  f.register('plain', cwd)
  broker = f.broker('headless')
  await broker.reconcileWorkspaces({ session: sa })
  assert.equal((await broker.listWorkspaces()).workspaces[0].ownerId, local.ownerId)
  assert.match(render(broker, sa), /Plain folder note/)
})

test('capture cannot save to an old exact-directory target when an unowned live session changes cwd during inference', { timeout: 5000 }, async t => {
  const f = fixture(t)
  const a = f.dir('a'), b = f.dir('b')
  const session = f.session('sa', a)
  const broker = f.broker('headless', null)
  const universal = await broker.createEntry({ entry: { ...tuple, prefer: 'Global note' } })
  const requested = Promise.withResolvers(), reply = Promise.withResolvers()
  const flight = extract(broker, sidecar(() => { requested.resolve(); return reply.promise }), session)
  await requested.promise
  session.header.cwd = b // Both directories still have the same global-only read range.
  assert.equal(broker.sameEffectiveWorkspace({ ownerId: null }, session, [universal.entryId]), true)
  reply.resolve({ actions: [create('workspace', tuple.prefer)] })
  const result = await flight
  assert.equal(result.outcome, 'noop')
  assert.equal(result.filtered, 1)
  assert.deepEqual(ids((await broker.listEntries())), [universal.entryId])
  assert.deepEqual((await broker.listWorkspaces()).owners, [])
})

test('first headless capture commits ownership with the entry and reuses it for later actions', async t => {
  const f = fixture(t)
  const session = f.session('sa', f.dir('a'))
  const broker = f.broker('headless', null)
  const universal = await broker.createEntry({ entry: { ...tuple, prefer: 'Global note' } })
  assert.deepEqual(ids(await broker.recall({}, session)), [universal.entryId])
  assert.deepEqual((await broker.listWorkspaces()).owners, [])
  const first = create('workspace', 'Use a compact outline')
  const second = create('workspace', 'Link to related guides')
  const llm = sidecar(pack => {
    assert.equal(pack.workspaceAvailable, true)
    assert.deepEqual(ids(pack.existing), [universal.entryId])
    return { actions: [first, first, second] }
  })
  const result = await extract(broker, llm, session)
  assert.equal(result.created, 2)
  assert.equal(result.filtered, 1)
  const owners = (await broker.listWorkspaces()).owners
  assert.equal(owners.length, 1)
  const [owner] = owners
  assert.equal(owner.entryCount, 2)
  assert.equal((await broker.listEntries({ ownerId: owner.ownerId })).length, 2)
  const visible = await broker.recall({ scope: 'workspace' }, session)
  assert.deepEqual(visible.map(entry => entry.prefer).sort(), [first.prefer, second.prefer].sort())
  assert.ok(visible.every(entry => entry.ownerId === owner.ownerId))
})

test('one remote hint matches only unique on both sides and never shares a bound owner', async t => {
  const origin = 'https://user:secret@example.test/org/shared.git'
  const f = fixture(t)
  const a = f.dir('clone-a', origin), b = f.dir('clone-b', 'git@example.test:org/shared'), c = f.dir('clone-c', origin)
  const sa = f.session('sa', a), sb = f.session('sb', b)
  f.register('a', a); f.register('b', b)
  const first = f.broker('source')
  const cardA = await first.createEntry({ entry: { ...tuple, prefer: 'First distinct rule' }, target: target('a') })
  assert.doesNotMatch(render(first, sb), /First distinct rule/)
  const second = f.broker('second')
  await second.importSyncOps((await first.exportSyncOps({ writeFile: false })))
  assert.deepEqual((await second.listWorkspaces()).workspaces.map(w => w.ownerId), [null, null])
  assert.doesNotMatch(render(second, sa), /First distinct rule/)
  f.registry.delete('b')
  await second.reconcileWorkspaces()
  assert.match(second.peekSessionTasteDelta(sa).text, /Added or updated preferences:\n- .*First distinct rule/)
  f.register('b', b)
  const cardB = await first.createEntry({ entry: { ...tuple, prefer: 'Second distinct rule' }, target: target('b') })
  assert.notEqual(cardB.ownerId, cardA.ownerId)
  assert.doesNotMatch(render(second, sb), /First distinct rule/)
  assert.match(first.peekSessionTasteDelta(sb).text, /Added or updated preferences:\n- .*Second distinct rule/)
  assert.doesNotMatch(render(first, sa), /Second distinct rule/)
  const packet = (await first.exportSyncOps({ writeFile: false }))
  assert.doesNotMatch(packet.jsonl, /clone-a|clone-b|secret|example\.test/)
  f.registry.clear(); f.register('c', c)
  const third = f.broker('third')
  await third.importSyncOps(packet)
  assert.equal((await third.listWorkspaces()).workspaces[0].ownerId, null)
  await third.bindWorkspace({ ownerId: cardB.ownerId, workspaceId: 'c' })
  assert.match(render(third, f.session('sc', c)), /Second distinct rule/)
})

test('same-remote capture, recall, live answers and history share one effective owner', async t => {
  const f = fixture(t)
  const origin = 'https://example.test/team/shared.git'
  const a = f.dir('a', origin), b = f.dir('b', origin)
  f.register('a', a); f.register('b', b)
  const sb = f.session('sb', b)
  sb.requestContext = () => route
  const packs = []
  let output
  const llm = sidecar(pack => { packs.push(pack); return output })
  const broker = f.broker('one', undefined, { llm })
  const seed = (id, prefer) => broker.createEntry({ entry: { ...tuple, prefer }, target: target(id) })
  const left = await seed('a', 'Draft A-only rule')
  const right = await seed('b', 'Draft B-only rule')
  const reject = await seed('a', 'Draft with named sections')
  await broker.setStatus({ entryId: reject.entryId, status: 'rejected' })
  await broker.entries.addDocSuggestion({ ownerId: left.ownerId, title: 'A-only note', content: 'A-only note', targetDoc: 'AGENTS.md' })
  assert.deepEqual((await broker.listSuppressions({ ownerId: right.ownerId })), [])
  assert.deepEqual((await broker.listDocSuggestions({ ownerId: right.ownerId })), [])
  assert.equal((await broker.overview({ sessionId: sb.id })).counts.docSuggestions, 0)
  assert.deepEqual((await broker.recall({ scope: 'workspace' }, sb)).map(item => item.entryId), [right.entryId])
  assert.doesNotMatch(await broker.renderChildSlice({ session: sb, targetKind: 'category', targetName: 'deep' }), /A-only/)
  output = { actions: [create('workspace', reject.prefer)] }
  const capture = await extract(broker, llm, sb)
  assert.equal(capture.created, 1)
  assert.deepEqual(packs.at(-1).suppressions, [])
  assert.ok(!packs.at(-1).existing.some(item => item.entryId === left.entryId))

  let handler
  applyTasteAutoAnswerHook({ on: (_event, listener) => { handler = listener } }, () => broker)
  output = proposal(right)
  const flight = handler({ agent: { id: sb.id, session: sb }, questions, wait: { callId: 'answer-b' } }, () => 'native fallback')
  const card = await broker.waitForCase({ sessionId: sb.id, callId: 'answer-b' }, AbortSignal.timeout(500))
  assert.deepEqual(card.citedEntries.map(item => item.entryId), [right.entryId])
  assert.ok(!JSON.stringify(packs.at(-1)).includes(left.entryId))
  const binding = { ownerId: left.ownerId, workspaceId: 'b' }
  await broker.bindWorkspace({ ...binding, confirmation: (await broker.previewWorkspaceBinding(binding)).confirmation })
  assert.deepEqual((await broker.autoAnswerHistory({ sessionId: sb.id }))[0].citedEntries, [])
  await assert.rejects(broker.applyCaseNow(card), { code: 'CASE_CONFLICT' })
  assert.equal(await flight, 'native fallback')
  assert.equal((await broker.getAutoAnswerCase(card)).state, 'interrupted')
  assert.equal((await broker.getEntry({ entryId: right.entryId })).appliedCount, 0)
})

test('historical citations keep visible disabled entries but never expose foreign or deleted entries', async t => {
  const { broker, sessions: [sa, sb, unbound], entries: [universal, a, b] } = await ownedFixture(t)
  const discarded = await broker.createEntry({ entry: { ...tuple, prefer: 'Discarded global rule' } })
  const citedEntryIds = [universal, a, b, discarded].map(entry => entry.entryId)
  // Persist a historical record, then change the current entry states. Its
  // immutable evidence IDs are not themselves presentable citations.
  for (const session of [sa, sb, unbound]) {
    const row = await broker.autoAnswerStore.createCase({ rootSessionId: session.id, workspaceKey: session.header.cwd,
      callId: 'historical', questions, proposedAnswers: proposal(universal).answers, rationale: 'Original judgement', citedEntryIds, graceMs: 5000 })
    await broker.autoAnswerStore.transitionCase(row.caseId, ['grace_countdown'], { state: 'applied', finalAnswers: row.proposedAnswers })
  }
  await broker.setStatus({ entryId: universal.entryId, status: 'disabled' })
  await broker.deleteEntry({ entryId: discarded.entryId })
  for (const [session, visible] of [[sa, [universal, a]], [sb, [universal, b]], [unbound, [universal]]]) {
    const [row] = await broker.autoAnswerHistory({ sessionId: session.id })
    assert.deepEqual(ids(row.citedEntries), ids(visible))
    assert.equal(row.citedEntries.find(entry => entry.entryId === universal.entryId).status, 'disabled')
    assert.equal(broker.sameEffectiveWorkspace({ ownerId: row.ownerId }, session, [universal.entryId]), false)
  }
})

test('a closed database copy or JSONL restores the whole ordinary-folder group with one association', async t => {
  const f = fixture(t)
  const old = f.dir('old-writing'), next = f.dir('new-writing')
  f.register('source-id', old)
  const source = f.broker('source')
  const entries = await Promise.all(['Outline first', 'Use short headings'].map(prefer => source.createEntry({ entry: { ...tuple, prefer }, target: target('source-id') })))
  const recorded = await Promise.all(entries.map(entry => source.revisions({ entryId: entry.entryId })))
  const sync = (await source.exportSyncOps({ writeFile: false }))
  await source.close()
  f.registry.clear()
  f.register('destination-id', next)
  const session = f.session('new-session', next)
  for (const profile of ['closed-copy', 'jsonl']) {
    let destination = f.broker(profile)
    if (profile === 'closed-copy') {
      const file = destination.databasePath()
      mkdirSync(dirname(file), { recursive: true })
      copyFileSync(source.databasePath(), file)
    } else assert.equal((await destination.importSyncOps(sync)).created, 2)
    assert.doesNotMatch(render(destination, session), /Outline first|Use short headings/)
    const [pending] = (await destination.listWorkspaces()).owners
    assert.deepEqual(pending, { ownerId: entries[0].ownerId, name: 'Writing', entryCount: 2, workspaceId: null })
    await destination.bindWorkspace({ ownerId: pending.ownerId, workspaceId: 'destination-id' })
    await destination.close()
    destination = f.broker(profile)
    await destination.reconcileWorkspaces()
    assert.match(render(destination, session), /Outline first/)
    assert.match(render(destination, session), /Use short headings/)
    assert.deepEqual((await destination.listEntries()).sort((a, b) => a.prefer.localeCompare(b.prefer)), entries)
    if (profile === 'closed-copy') assert.deepEqual(await Promise.all(entries.map(entry => destination.revisions({ entryId: entry.entryId }))), recorded)
  }
})

test('late registry drops provisional Git ownership and counts occupied clones before matching', async t => {
  const f = fixture(t)
  const origin = 'https://example.test/org/project.git'
  const a = f.dir('a', origin), b = f.dir('b', origin)
  f.register('a', a)
  const source = f.broker('source')
  const entry = await source.createEntry({ entry: tuple, target: target('a') })
  const session = f.session('root', a)
  const headless = f.broker('destination', null)
  await headless.importSyncOps((await source.exportSyncOps({ writeFile: false })))
  assert.deepEqual(ids(await headless.recall({}, session)), [entry.entryId])
  await headless.close()

  f.register('b', b)
  f.register('other', f.dir('other'))
  const broker = f.broker('destination')
  const other = await broker.createEntry({ entry: tuple, target: target('other') })
  const move = { ownerId: other.ownerId, workspaceId: 'b' }
  await broker.bindWorkspace({ ...move, confirmation: (await broker.previewWorkspaceBinding(move)).confirmation })
  await broker.reconcileWorkspaces()
  assert.deepEqual((await broker.listWorkspaces()).workspaces.map(w => w.ownerId), [null, other.ownerId, null])
  f.registry.delete('b')
  await broker.reconcileWorkspaces()
  assert.deepEqual(ids(await broker.recall({}, session)), [entry.entryId])
})

async function pendingMatch(t) {
  const f = fixture(t)
  const origin = 'https://example.test/org/project.git'
  f.register('hit', f.dir('hit', origin))
  const source = f.broker('source')
  await source.createEntry({ entry: tuple, target: target('hit') })
  const other = f.dir('other', origin)
  f.register('other', other)
  const broker = f.broker('destination')
  return { f, other, async match() {
    await broker.importSyncOps((await source.exportSyncOps({ writeFile: false })))
    await broker.reconcileWorkspaces()
    const { owners } = await broker.listWorkspaces()
    assert.equal(owners.length, 1)
    return owners[0].workspaceId
  } }
}

test('an unreadable second clone vetoes automatic binding until the registry is complete',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
    const { f, other, match } = await pendingMatch(t)
    const config = join(other, '.git', 'config')
    chmodSync(config, 0)
    try {
      assert.throws(() => readFileSync(config), { code: 'EACCES' })
      assert.equal(await match(), null)
    } finally { chmodSync(config, 0o600) }
    assert.equal(await match(), null)
    f.register('other', f.dir('plain'))
    assert.equal(await match(), 'hit')
  })

test('a different origin at the byte limit is conclusive, one extra byte vetoes the round', async t => {
  const { other, match } = await pendingMatch(t)
  const path = join(other, '.git', 'config')
  const config = '[remote "origin"]\nurl=https://example.test/different\n#'.padEnd(2 * 1024 * 1024, 'x')
  writeFileSync(path, config + 'x')
  assert.equal(await match(), null)
  writeFileSync(path, config)
  assert.equal(await match(), 'hit')
})

test('a cyclic commondir cannot provide evidence for another workspace', async t => {
  const { other, match } = await pendingMatch(t)
  writeFileSync(join(other, '.git', 'config'), '[core]\nbare=false\n')
  writeFileSync(join(other, '.git', 'commondir'), '.\n')
  assert.equal(await match(), null)
})

test('an unavailable registration is not an ordinary non-Git directory', async t => {
  const { f, match } = await pendingMatch(t)
  f.registry.get('other').path = join(f.home, 'offline')
  assert.equal(await match(), null)
})

test('a directory instead of commondir is not evidence of absence', async t => {
  const { other, match } = await pendingMatch(t)
  mkdirSync(join(other, '.git', 'commondir'))
  writeFileSync(join(other, '.git', 'config'), '[core]\nbare=false\n')
  assert.equal(await match(), null)
})

test('ambiguous Git ownership defers a first save while unrelated ordinary directories remain writable', async t => {
  const { f, match } = await pendingMatch(t)
  assert.equal(await match(), null)
  const broker = f.broker('destination')
  f.register('plain', f.dir('plain'))
  await broker.reconcileWorkspaces()
  await assert.rejects(broker.createEntry({ entry: tuple, target: target('hit') }), { code: 'WORKSPACE_NOT_FOUND' })
  const saved = await broker.createEntry({ entry: tuple, target: target('plain') })
  assert.equal(saved.scope, 'workspace')
  assert.equal((await broker.listWorkspaces()).owners.length, 2)
})

test('path-only headless ownership waits for a unique environment before handoff', async t => {
  const f = fixture(t), cwd = f.dir('shared'), session = f.session('member', cwd)
  const local = f.broker('shared', null)
  const saved = await local.remember({ ...tuple, scope: 'workspace' }, session)
  await local.close()
  f.register('a', cwd, 'A', [session.id]); f.register('b', cwd)
  const broker = f.broker('shared')
  await broker.reconcileWorkspaces()
  assert.deepEqual((await broker.listWorkspaces()).workspaces.map(w => w.ownerId), [null, null])
  assert.deepEqual(await broker.recall({}, session), [])
  await assert.rejects(broker.remember({ ...tuple, scope: 'workspace' }, session), { code: 'WORKSPACE_NOT_FOUND' })
  await assert.rejects(broker.createEntry({ entry: tuple, target: target('b') }), { code: 'WORKSPACE_NOT_FOUND' })
  f.registry.delete('b')
  await broker.reconcileWorkspaces()
  assert.deepEqual(ids(await broker.recall({}, session)), [saved.entryId])
})

test('changed environment cannot silently replace either unique binding key', async t => {
  const f = fixture(t), a = f.dir('a'), b = f.dir('b'), c = f.dir('c')
  f.register('a', a); f.register('b', b)
  const broker = f.broker()
  const x = await broker.createEntry({ entry: tuple, target: target('a') })
  const y = await broker.createEntry({ entry: tuple, target: target('b') })
  f.register('a', c)
  f.register('replacement', a)
  for (const id of ['a', 'replacement']) {
    await assert.rejects(broker.createEntry({ entry: tuple, target: target(id) }), { code: 'WORKSPACE_NOT_FOUND' })
    const args = { workspaceId: id, ownerId: y.ownerId }
    assert.equal((await broker.previewWorkspaceBinding(args)).displacedOwner.ownerId, x.ownerId)
    await assert.rejects(broker.bindWorkspace(args), { code: 'BINDING_CONFIRMATION_REQUIRED' })
  }
  f.registry.delete('replacement'); f.register('a', a)
  assert.deepEqual((await broker.listWorkspaces()).workspaces.map(w => w.ownerId), [x.ownerId, y.ownerId])
  assert.equal((await broker.listEntries()).length, 2)
})
