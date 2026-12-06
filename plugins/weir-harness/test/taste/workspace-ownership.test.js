import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TasteBroker } from '../../src/taste/broker.js'
import { createTasteRemoteService } from '../../src/taste/remote.js'
import { runExtraction } from '../../src/taste/capture/extractor.js'
import { applyTasteAutoAnswerHook } from '../../src/taste/auto-answer/hook.js'

const tuple = { when: 'Drafting', prefer: 'Use plain language', over: 'Use jargon', because: 'Readers can follow', tier: 'hot' }
const target = workspaceId => ({ scope: 'workspace', workspaceId })
const global = { scope: 'global' }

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
  const workspaceRegistry = { list: () => [...registry.values()], get: id => registry.get(id),
    async resolveByPath(path) { const canonical = realpathSync(path); return this.list().find(row => row.path === canonical) } }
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
  assert.match(render(broker, sa), /Use B plain text/)
  assert.doesNotMatch(render(broker, sb), /Use B/)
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
  assert.doesNotMatch(render(broker, sa), /A preference/)
  assert.equal((await broker.listWorkspaces()).owners.find(x => x.ownerId === old.ownerId).workspaceId, null)
  const binding = { ownerId: old.ownerId, workspaceId: 'b' }
  const preview = broker.previewWorkspaceBinding(binding)
  assert.equal(preview.requiresConfirmation, true)
  assert.equal(preview.displacedOwner.ownerId, existing.ownerId)
  assert.equal(preview.displacedOwner.entryCount, 1)
  assert.match(render(broker, sb), /B preference/)
  await assert.rejects(broker.bindWorkspace(binding), { code: 'BINDING_CONFIRMATION_REQUIRED' })
  await broker.bindWorkspace({ ownerId: existing.ownerId, workspaceId: 'c', confirmation: broker.previewWorkspaceBinding({ ownerId: existing.ownerId, workspaceId: 'c' }).confirmation })
  await assert.rejects(broker.bindWorkspace({ ...binding, confirmation: preview.confirmation }), { code: 'BINDING_CONFIRMATION_REQUIRED' })
  const current = await broker.createEntry({ entry: { ...tuple, prefer: 'New B preference' }, target: target('b') })
  await broker.bindWorkspace({ ...binding, confirmation: broker.previewWorkspaceBinding(binding).confirmation })
  assert.match(render(broker, sb), /A preference/)
  assert.doesNotMatch(render(broker, sb), /New B preference/)
  assert.equal(broker.getEntry({ entryId: old.entryId }).revision, old.revision)
  assert.equal(broker.getEntry({ entryId: current.entryId }).revision, current.revision)
  assert.equal((await broker.listWorkspaces()).owners.find(x => x.ownerId === current.ownerId).workspaceId, null)
  await broker.close()
  broker = f.broker()
  assert.match(render(broker, sb), /A preference/)
  assert.equal(broker.loadChildSlice('opaque-child-id'), frozen)
  assert.equal((await broker.recall({ scope: 'workspace' }, sb))[0].entryId, old.entryId)
})

test('headless exact cwd creates only on write and continues when that directory is registered', async t => {
  const f = fixture(t)
  const cwd = f.dir('plain'), nested = f.dir('plain/nested')
  const alias = join(f.home, 'alias'); symlinkSync(cwd, alias, 'junction')
  const sa = f.session('sa', alias), sb = f.session('sb', nested)
  let broker = f.broker('headless', null)
  await broker.createEntry({ entry: { ...tuple, prefer: 'Global note' } })
  assert.deepEqual((await broker.listWorkspaces()).owners, [])
  assert.equal(await broker.recall({ scope: 'workspace' }, sa).then(x => x.length), 0)
  const local = await broker.remember({ ...tuple, scope: 'workspace', prefer: 'Plain folder note' }, sa)
  assert.match(render(broker, sa), /Plain folder note/)
  assert.doesNotMatch(render(broker, sb), /Plain folder note/)
  assert.match(render(broker, sb), /Global note/)
  await broker.close()
  f.register('plain', cwd)
  broker = f.broker('headless')
  await broker.reconcileWorkspaces()
  assert.equal((await broker.listWorkspaces()).workspaces[0].ownerId, local.ownerId)
  assert.match(render(broker, sa), /Plain folder note/)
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
  await second.importSyncOps(first.exportSyncOps({ writeFile: false }))
  assert.deepEqual((await second.listWorkspaces()).workspaces.map(w => w.ownerId), [null, null])
  assert.doesNotMatch(render(second, sa), /First distinct rule/)
  f.registry.delete('b')
  await second.reconcileWorkspaces()
  assert.match(render(second, sa), /First distinct rule/)
  f.register('b', b)
  const cardB = await first.createEntry({ entry: { ...tuple, prefer: 'Second distinct rule' }, target: target('b') })
  assert.notEqual(cardB.ownerId, cardA.ownerId)
  assert.doesNotMatch(render(second, sb), /First distinct rule/)
  assert.match(render(first, sb), /Second distinct rule/)
  assert.doesNotMatch(render(first, sa), /Second distinct rule/)
  const packet = first.exportSyncOps({ writeFile: false })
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
  const sa = f.session('sa', a), sb = f.session('sb', b)
  for (const session of [sa, sb]) session.requestContext = () => ({ provider: 'mock', model: 'taste' })
  const packs = []
  let output
  const llm = { listProviders: () => [{ id: 'mock' }], listModels: () => [{ id: 'taste' }], resolveModelInfo: () => ({ id: 'taste' }),
    async *stream({ messages }) {
      packs.push(JSON.parse(messages[0].content[0].text))
      yield { type: 'text-delta', text: JSON.stringify(output) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  const broker = f.broker('one', undefined, { llm })
  const create = (id, prefer) => broker.createEntry({ entry: { ...tuple, prefer }, target: target(id) })
  const left = await create('a', 'Draft A-only rule')
  const right = await create('b', 'Draft B-only rule')
  const reject = await create('a', 'Draft with named sections')
  await broker.setStatus({ entryId: reject.entryId, status: 'rejected' })
  await broker.entries.addDocSuggestion({ ownerId: left.ownerId, title: 'A-only note', content: 'A-only note', targetDoc: 'AGENTS.md' })
  assert.deepEqual(broker.listSuppressions({ ownerId: right.ownerId }), [])
  assert.deepEqual(broker.listDocSuggestions({ ownerId: right.ownerId }), [])
  assert.equal((await broker.overview({ sessionId: sb.id })).counts.docSuggestions, 0)
  assert.deepEqual((await broker.recall({ scope: 'workspace' }, sb)).map(item => item.entryId), [right.entryId])
  assert.doesNotMatch(await broker.renderChildSlice({ session: sb, targetKind: 'category', targetName: 'deep' }), /A-only/)
  output = { actions: [{ action: 'create', scope: 'workspace', confidence: 'high', when: reject.when, prefer: reject.prefer, over: reject.over, because: reject.because, categories: ['general'] }] }
  const capture = await runExtraction({ llm, route: { provider: 'mock', model: 'taste' }, timeoutMs: 500, broker, session: sb, sessionId: sb.id,
    workspaceKey: b, triggerKind: 'question_answer', strength: 'strong', windowText: 'Draft with named sections', keywords: 'Drafting' })
  assert.equal(capture.created, 1)
  assert.deepEqual(packs.at(-1).suppressions, [])
  assert.ok(!packs.at(-1).existing.some(item => item.entryId === left.entryId))

  let handler
  applyTasteAutoAnswerHook({ on: (_event, listener) => { handler = listener } }, () => broker)
  const questions = [{ id: 'draft', question: 'How should we draft this?', options: [{ label: 'Plain' }, { label: 'Formal' }] }]
  output = { outcome: 'propose', answers: [{ id: 'draft', selected: ['Plain'] }], rationale: 'Matches the visible preference', citedEntryIds: [right.entryId] }
  const flight = handler({ agent: { id: sb.id, session: sb }, questions, wait: { callId: 'answer-b' } }, () => 'native fallback')
  const card = await broker.waitForCase({ sessionId: sb.id, callId: 'answer-b' }, AbortSignal.timeout(500))
  assert.deepEqual(card.citedEntries.map(item => item.entryId), [right.entryId])
  assert.ok(!JSON.stringify(packs.at(-1)).includes(left.entryId))
  const binding = { ownerId: left.ownerId, workspaceId: 'b' }
  await broker.bindWorkspace({ ...binding, confirmation: broker.previewWorkspaceBinding(binding).confirmation })
  assert.deepEqual((await broker.autoAnswerHistory({ sessionId: sb.id }))[0].citedEntries, [])
  await assert.rejects(broker.applyCaseNow(card), { code: 'CASE_CONFLICT' })
  assert.equal(await flight, 'native fallback')
  assert.equal((await broker.getAutoAnswerCase(card)).state, 'interrupted')
  assert.equal(broker.getEntry({ entryId: right.entryId }).appliedCount, 0)
})


test('a closed database copy or JSONL restores the whole ordinary-folder group with one association', async t => {
  const f = fixture(t)
  const old = f.dir('old-writing'), next = f.dir('new-writing')
  f.register('source-id', old)
  const source = f.broker('source')
  const entries = await Promise.all(['Outline first', 'Use short headings'].map(prefer => source.createEntry({ entry: { ...tuple, prefer }, target: target('source-id') })))
  const recorded = entries.map(entry => source.revisions({ entryId: entry.entryId }))
  const sync = source.exportSyncOps({ writeFile: false })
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
    assert.match(render(destination, session), /Outline first/)
    assert.match(render(destination, session), /Use short headings/)
    assert.deepEqual(destination.listEntries().sort((a, b) => a.prefer.localeCompare(b.prefer)), entries)
    if (profile === 'closed-copy') assert.deepEqual(entries.map(entry => destination.revisions({ entryId: entry.entryId })), recorded)
  }
})
