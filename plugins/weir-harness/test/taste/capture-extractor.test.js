import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { TasteBroker } from '../../src/taste/broker.js'
import { createTasteAudit } from '../../src/taste/audit.js'
import { flushAudit } from '../../src/shared/audit.js'
import { EXTRACT_CONTRACT_VERSION, EXTRACT_SYSTEM } from '../../src/taste/capture/contract.js'
import { isDegenerateCounterfactual, matchesSuppression, runExtraction } from '../../src/taste/capture/extractor.js'
import { TasteNotificationFeed } from '../../src/taste/capture/notify.js'
import { extractJsonObject } from '../../src/taste/json.js'
import { resolveTasteModelRoute, streamTasteSidecar } from '../../src/taste/sidecar.js'
import { tasteFingerprint } from '../../src/taste/store/entries.js'

const tuple = { when: 'During architecture reviews', prefer: 'Use a single router', over: 'Keep parallel compatibility routers', because: 'There is one source of truth' }
const route = { provider: 'test', model: 'test-model' }
const finish = { type: 'finish', reason: { kind: 'stop' } }
const create = patch => ({ action: 'create', ...tuple, confidence: 'medium', scope: 'global', categories: ['architecture'], ...patch })

function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'weir-taste-extraction-'))
  const audits = [], notifications = [], calls = []
  const audit = createTasteAudit({ emit: (type, record) => audits.push({ type, record }) })
  const broker = new TasteBroker({ profileContext: { home, name: 'profile' }, audit, onNotify: item => notifications.push(item), ...options })
  t.after(async () => {
    await broker.close()
    await Promise.all([flushAudit(home), flushAudit(dirname(broker.databasePath()))])
    rmSync(home, { recursive: true, force: true })
  })
  function run(actions, overrides = {}) {
    const llm = { async *stream(request) {
      calls.push(request)
      assert.equal(broker.entries.database, undefined)
      yield { type: 'text-delta', text: `Here is the result:\n\`\`\`json\n${JSON.stringify({ actions })}\n\`\`\`` }
      yield finish
    } }
    return runExtraction({ broker, llm, route, timeoutMs: 1000, sessionId: 'session-1', workspaceKey: home, triggerKind: 'question_answer',
      strength: 'medium', windowText: `User: Private dialogue from ${home}/file.js`, keywords: 'router', seqStart: 3, seqEnd: 7, ...overrides })
  }
  return { broker, home, audits, notifications, calls, run }
}

test('Taste JSON accepts fenced objects with quoted braces, rejects arrays and distinguishes truncation', () => {
  const input = { actions: [{ action: 'noop', field: 'Quote: " and bracket } ]' }] }
  assert.deepEqual(extractJsonObject(`Before.\n\`\`\`json\n${JSON.stringify(input)}\n\`\`\`\nAfter {literal}`), { status: 'parsed', value: input })
  assert.deepEqual(extractJsonObject('{"actions":[{"action":"noop"}'), { status: 'truncated' })
  assert.deepEqual(extractJsonObject('{"actions":[{"action":"no'), { status: 'truncated' })
  for (const text of ['[{"actions":[]}]', '{"actions":oops}', 'nonsense', '{} {}']) assert.equal(extractJsonObject(text).status, 'invalid')
  assert.equal(extractJsonObject('  ').status, 'empty')
})

test('Taste route inherits an empty chain, checks configured rungs, filters unsupported effort and does not silently fall back', async () => {
  const llm = { stream() {}, listProviders: () => [{ id: 'test' }], listModels: async () => [{ id: 'test-model' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }] } }) }
  assert.deepEqual(await resolveTasteModelRoute({ llm, sessionRoute: { ...route, reasoningEffort: 'low', temperature: 0.3 } }), { kind: 'inherited', ...route, reasoningEffort: 'low' })
  assert.deepEqual(await resolveTasteModelRoute({ llm, chain: [ { provider: 'test', model: 'missing' }, { ...route, reasoningEffort: 'high' } ] }), { kind: 'resolved', ...route })
  assert.deepEqual(await resolveTasteModelRoute({ llm, chain: [{ ...route, reasoningEffort: 'low' }] }), { kind: 'resolved', ...route, reasoningEffort: 'low' })
  assert.equal((await resolveTasteModelRoute({ llm, chain: [{ provider: 'removed', model: 'old' }], sessionRoute: route })).kind, 'unavailable')
  assert.equal((await resolveTasteModelRoute({ llm })).kind, 'unavailable')
})

test('Taste sidecar is tool-free and temperature-free, collects usage, and enforces hard timeout and abort against a hanging adapter', async () => {
  const input = { route: { ...route, temperature: 1 }, pack: { system: 'Sample', messages: [{ role: 'user', content: 'Only this' }] }, maxOutputTokens: 300 }
  const result = await streamTasteSidecar({ ...input, timeoutMs: 200, llm: { async *stream(request) {
    assert.equal('temperature' in request || 'tools' in request || 'sessionId' in request, false)
    assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text: 'Only this' }] }])
    assert.equal(request.maxTokens, 300)
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
    yield { type: 'text-delta', text: 'result' }; yield finish
  } } })
  assert.deepEqual(result, { text: 'result', finishReason: 'stop', failureCode: undefined, inputTokens: 10, outputTokens: 2 })
  const requests = []
  const llm = { async *stream(request) { requests.push(request); await new Promise(() => {}) } }
  assert.equal((await streamTasteSidecar({ ...input, llm, timeoutMs: 10 })).finishReason, 'timeout')
  assert.ok(requests[0].signal.aborted)
  const controller = new AbortController()
  const waiting = streamTasteSidecar({ ...input, llm, timeoutMs: 10_000, signal: controller.signal })
  await setImmediate()
  controller.abort()
  assert.equal((await waiting).finishReason, 'aborted')
  assert.ok(requests[1].signal.aborted)
  assert.equal((await streamTasteSidecar({ ...input, llm, signal: controller.signal })).finishReason, 'aborted')
  assert.equal(requests.length, 2)
})

test('noop and malformed/degenerate actions do not write; high confidence and strong signals become trial', async t => {
  const { broker, notifications, calls, run } = fixture(t)
  assert.equal((await run([{ action: 'noop' }])).outcome, 'noop')
  assert.equal((await run([{ action: 'delete', targetEntryId: 'fake' }, create({ categories: ['bogus'] }), create({ over: 'Write bad code!' }), create({ when: '' })])).filtered, 4)
  for (const over of ['write bad code', 'do nothing', 'skip tests', 'not proceed', 'ignore errors', '写差代码', '不继续', '不跑测试', '什么都不做', '乱写', 'USE A SINGLE ROUTER!!!']) assert.equal(isDegenerateCounterfactual({ ...tuple, over }), true)
  assert.deepEqual((await broker.entries.list()), [])
  assert.deepEqual(broker.listNotifications(), [])
  const high = await run([create({ confidence: 'high' })])
  assert.equal(high.created, 1)
  const [entry] = (await broker.entries.list())
  assert.equal(entry.status, 'trial')
  assert.equal(entry.reinforcements, 1)
  assert.equal(entry.userLocked, false)
  assert.equal((await broker.entries.revisions(entry.entryId))[0].actor, 'auto_extract')
  assert.deepEqual((await broker.listEvidence({ entryId: entry.entryId })).map(({ sessionId, seqStart, seqEnd, excerpt, triggerKind }) => ({ sessionId, seqStart, seqEnd, excerpt, triggerKind })),
    [{ sessionId: 'session-1', seqStart: 3, seqEnd: 7, excerpt: 'User: Private dialogue from [local path]', triggerKind: 'question_answer' }])
  assert.equal((await run([create({ prefer: 'Use explicit fallback', over: 'Combine retries with routing' })], { strength: 'strong', triggerKind: 'explicit_preference' })).created, 1)
  assert.equal((await broker.entries.list({ status: 'trial' })).length, 2)
  assert.deepEqual(notifications.map(note => note.kind), ['trial_created', 'trial_created'])
  assert.equal(EXTRACT_SYSTEM.split('\n')[0], 'Taste extraction contract v1')
  assert.equal(JSON.parse(calls.at(-1).messages[0].content[0].text).contract, EXTRACT_CONTRACT_VERSION)
})

test('scope-aware fingerprint and near-duplicate Jaccard gates block even a suppression not sent to the model', async t => {
  const { broker, home, calls, run } = fixture(t)
  const other = join(home, 'other')
  mkdirSync(other)
  const local = await broker.remember({ ...tuple, scope: 'workspace', prefer: 'Local rule' }, { header: { cwd: home } })
  const source = await broker.remember({ ...tuple, scope: 'workspace' }, { header: { cwd: other } })
  await broker.entries.setStatus(source.entryId, 'rejected')
  const [foreignSuppression] = (await broker.entries.listSuppressions())
  assert.equal(matchesSuppression({ ...tuple, ownerId: local.ownerId }, [foreignSuppression]), false)
  assert.equal(matchesSuppression({ ...tuple, ownerId: source.ownerId }, [foreignSuppression]), true)
  const rejected = await broker.entries.create(tuple)
  await broker.entries.setStatus(rejected.entryId, 'rejected')
  const exact = create({ prefer: 'USE A SINGLE ROUTER!' })
  const near = create({ over: 'Keep duplicate compatibility routers' })
  assert.notEqual(tasteFingerprint(near), tasteFingerprint(tuple))
  assert.equal(matchesSuppression(near, (await broker.entries.listSuppressions())), true)
  for (let n = 0; n < 9; n++) await broker.entries.create({ ...tuple, prefer: `archive parser export directory ${n}`, status: 'rejected' })
  const result = await run([exact, near], { keywords: 'archive parser export directory' })
  assert.equal(result.filtered, 2)
  assert.equal(result.outcome, 'noop')
  const pack = JSON.parse(calls.at(-1).messages[0].content[0].text)
  assert.equal(pack.suppressions.length, 8)
  assert.ok(pack.suppressions.every(item => item.scope === 'global' && item.fingerprint !== tasteFingerprint(tuple)))
  assert.deepEqual(broker.listNotifications(), [])
})

test('candidate reinforcement requires a distinct evidence session and promotes exactly once', async t => {
  const { broker, run } = fixture(t)
  await run([create()])
  const [candidate] = (await broker.entries.list())
  assert.equal(candidate.status, 'candidate')
  const action = { action: 'reinforce', targetEntryId: candidate.entryId, excerpt: 'Untrusted model invention' }
  assert.equal((await run([action])).reinforced, 0)
  assert.equal((await broker.entries.get(candidate.entryId)).status, 'candidate')
  assert.equal((await broker.entries.hasEvidenceFromSession(candidate.entryId, 'session-1')), true)
  assert.equal((await broker.entries.listEvidence(candidate.entryId)).length, 2)
  assert.equal(broker.listNotifications().length, 0)
  assert.equal((await run([action], { sessionId: 'session-2' })).reinforced, 1)
  assert.equal((await run([action], { sessionId: 'session-2' })).reinforced, 0)
  assert.equal((await broker.entries.get(candidate.entryId)).reinforcements, 2)
  assert.equal((await broker.entries.get(candidate.entryId)).status, 'trial')
  assert.equal((await broker.entries.hasEvidenceFromSession(candidate.entryId, 'session-2')), true)
  assert.ok(!JSON.stringify((await broker.entries.listEvidence(candidate.entryId))).includes('Untrusted model invention'))
  assert.deepEqual(broker.listNotifications().map(note => note.kind), ['trial_promoted'])
})

test('parallel captures of the same candidate preserve both independent reinforcements', async t => {
  const { broker, run } = fixture(t)
  await run([create()])
  const [candidate] = (await broker.entries.list())
  const action = { action: 'reinforce', targetEntryId: candidate.entryId }
  const results = await Promise.all(['session-2', 'session-3'].map(sessionId => run([action], { sessionId })))
  assert.deepEqual(results.map(result => result.reinforced), [1, 1])
  assert.equal((await broker.entries.get(candidate.entryId)).reinforcements, 3)
  assert.deepEqual(broker.listNotifications().map(note => note.kind), ['trial_promoted'])
})

test('refine keeps user-locked prose byte-identical, deduplicates pending notices and edits unlocked entries', async t => {
  const { broker, run } = fixture(t)
  const locked = await broker.entries.create(tuple)
  const action = { action: 'refine', targetEntryId: locked.entryId, addExceptions: ['Keep both during an external migration.'], patch: { prefer: 'Route directly' } }
  assert.equal((await run([action])).refined, 1)
  assert.equal((await run([action])).refined, 0)
  const updated = (await broker.entries.get(locked.entryId))
  for (const key of Object.keys(tuple)) assert.equal(updated[key], locked[key])
  assert.deepEqual(updated.exceptions, [])
  assert.deepEqual(updated.pendingSuggestions[0].patch, { exceptions: action.addExceptions, prefer: action.patch.prefer })
  assert.equal((await broker.entries.listEvidence(locked.entryId)).length, 2)
  assert.deepEqual(broker.listNotifications().map(note => note.kind), ['locked_suggestion'])
  const unlocked = await broker.entries.create({ ...tuple, status: 'trial', actor: 'auto_extract' })
  assert.equal((await run([{ ...action, targetEntryId: unlocked.entryId, patch: { over: 'skip tests' } }])).filtered, 1)
  assert.equal((await run([{ ...action, targetEntryId: unlocked.entryId }])).refined, 1)
  assert.equal((await broker.entries.get(unlocked.entryId)).prefer, 'Route directly')
  assert.equal((await broker.entries.revisions(unlocked.entryId))[0].actor, 'auto_refine')
})

test('model context is FTS-ranked, bounded and scoped; foreign and inactive targets cannot be mutated', async t => {
  const { broker, home, run, calls } = fixture(t)
  const other = join(home, 'foreign')
  mkdirSync(other)
  const hidden = await broker.remember({ ...tuple, scope: 'workspace' }, { header: { cwd: other } })
  const disabled = await broker.entries.create({ ...tuple, status: 'disabled' })
  const visible = await broker.remember({ ...tuple, scope: 'workspace' }, { header: { cwd: home } })
  for (let n = 0; n < 12; n++) await broker.entries.create({ ...tuple, prefer: `A router for module ${n}` })
  const result = await run([ { action: 'reinforce', targetEntryId: hidden.entryId }, { action: 'refine', targetEntryId: disabled.entryId, addExceptions: ['Exception'] } ],
    { citedEntryIds: [hidden.entryId, disabled.entryId, visible.entryId] })
  assert.equal(result.filtered, 2)
  const pack = JSON.parse(calls.at(-1).messages[0].content[0].text)
  assert.ok(pack.existing.length <= 8)
  assert.ok(pack.existing.some(entry => entry.entryId === visible.entryId))
  assert.ok(!JSON.stringify(pack).includes(hidden.entryId))
  assert.ok(!JSON.stringify(pack).includes(disabled.entryId))
  assert.ok(!JSON.stringify(pack).includes(home))
})

test('repository facts become pending suggestions without file writes; dismissal and audits use the expected contract', async t => {
  const { broker, home, run, audits } = fixture(t)
  const title = 'Private discovery', content = 'Use the package fixture before mounting routes.'
  const action = { action: 'suggest_repo_doc', title, content, targetDoc: 'docs/spikes.md' }
  const result = await run([action, { ...action, targetDoc: '/absolute/path/file.md' }])
  assert.equal(result.docSuggested, 1)
  assert.equal(result.filtered, 1)
  assert.equal(existsSync(join(home, 'docs/spikes.md')), false)
  const [doc] = await broker.listDocSuggestions()
  assert.equal(doc.title, title)
  assert.equal(doc.content, content)
  assert.equal(doc.status, 'pending')
  assert.equal(doc.targetDoc, action.targetDoc)
  assert.equal((await broker.listDocSuggestions({ ownerId: doc.ownerId })).length, 1)
  assert.equal((await broker.overview()).counts.docSuggestions, 0)
  assert.equal((await broker.dismissDocSuggestion({ suggestionId: doc.suggestionId })).dismissed, true)
  assert.deepEqual(await broker.listDocSuggestions(), [])
  assert.equal((await broker.listDocSuggestions({ ownerId: doc.ownerId, status: 'dismissed' }))[0].suggestionId, doc.suggestionId)
  assert.equal(audits[0].type, 'weir/taste/capture')
  assert.deepEqual(audits[0].record.data, { action: 'extract', triggerKind: 'question_answer', outcome: 'success', created: 0, reinforced: 0, refined: 0, docSuggested: 1, filtered: 1 })
  await flushAudit(home)
  const disk = readFileSync(join(home, '.weir', 'audit.jsonl'), 'utf8')
  assert.deepEqual(disk.trim().split('\n').map(JSON.parse), audits.map(event => event.record))
  const auditText = JSON.stringify(audits) + disk
  for (const secret of [title, content, home, 'Private dialogue', action.targetDoc, 'absolute/path/file.md']) assert.ok(!auditText.includes(secret), secret)
})

test('the notification feed holds only 50 detached items and supports acknowledgment', () => {
  const feed = new TasteNotificationFeed({ onNotify: item => { item.acknowledged = true; throw new Error('unrelated listener') } })
  const items = Array.from({ length: 51 }, (_, i) => feed.record({ kind: 'trial_created', entryId: String(i), summary: 'Preference' }))
  assert.equal(feed.list().length, 50)
  assert.equal(feed.list()[0].entryId, '50')
  assert.equal(feed.ack(items[0].notificationId).acknowledged, false)
  assert.equal(feed.ack(items[50].notificationId).acknowledged, true)
  assert.equal(feed.list({ unacknowledgedOnly: true }).length, 49)
  feed.close()
  assert.deepEqual(feed.list(), [])
  assert.equal(feed.record({ kind: 'trial_created' }), null)
})
