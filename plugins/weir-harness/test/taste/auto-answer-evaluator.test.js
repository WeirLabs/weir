import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRuntimeTasteView } from '../../src/taste/runtime-visibility.js'
import { openTasteDatabase } from '../../src/taste/store/db.js'
import { TasteEntriesStore } from '../../src/taste/store/entries.js'
import { putOwner } from '../../src/taste/store/owners.js'
import {
  ANSWER_CONTRACT_VERSION, ANSWER_SYSTEM, buildRecentSummary, retrieveRelevantTaste,
  validateProposedAnswers, validateCitedEntryIds, evaluateAutoAnswer,
} from '../../src/taste/auto-answer/evaluator.js'

const questions = [{ id: 'architecture', question: 'Remove the old field or keep dual channels?',
  options: [{ label: 'Direct replacement' }, { label: 'Compatibility shim', description: 'An adapter for existing consumers' }] }]
const entry = { entryId: 'global-rule', scope: 'global', status: 'active', when: 'Migrating pre-1.0 APIs in another project',
  prefer: 'Replace old fields directly', over: 'Maintain two compatibility paths', because: 'There are no external consumers yet.', exceptions: [] }
const proposal = { outcome: 'propose', answers: [{ id: 'architecture', selected: ['Direct replacement'] }],
  rationale: 'Your pre-1.0 preference for direct replacement applies here too.', citedEntryIds: [entry.entryId] }
const route = { provider: 'mock', model: 'small' }
const mock = (payload, inspect = () => {}, finish = 'stop') => ({ async *stream(options) {
  inspect(options)
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  yield { type: 'text-delta', text: text.slice(0, 20) }
  yield { type: 'text-delta', text: text.slice(20) }
  yield { type: 'finish', reason: { kind: finish } }
} })
const evaluate = (llm, options) => evaluateAutoAnswer({ llm, route, questions, entries: [entry], recentSummary: 'User: This is pre-1.0.', ...options })

test('evaluates a cross-project analogy with isolated no-tool, default-sampling sidecar options', async () => {
  let called = false
  const result = await evaluate(mock(proposal, options => {
    called = true
    assert.equal(options.system, ANSWER_SYSTEM)
    assert.equal(options.system.split('\n')[0], 'Taste auto-answer contract v1')
    assert.equal(Object.hasOwn(options, 'temperature'), false)
    assert.equal(Object.hasOwn(options, 'tools'), false)
    const payload = JSON.parse(options.messages[0].content[0].text)
    assert.deepEqual(payload, { contract: ANSWER_CONTRACT_VERSION, questions, entries: [entry], recentSummary: 'User: This is pre-1.0.' })
  }))
  assert.equal(called, true)
  assert.deepEqual(result, proposal)
})

test('combines budgeted hot and Top-12 FTS matches, includes trials and isolates repositories', async t => {
  const db = openTasteDatabase(':memory:')
  t.after(() => db.close())
  const store = new TasteEntriesStore(db)
  const ownerId = 'repo_1111111111111111'
  await store.database.write(db => {
    putOwner(db, { ownerId, name: 'Current' })
    putOwner(db, { ownerId: 'repo_2222222222222222', name: 'Other' })
  })
  const base = { when: 'Refactoring', prefer: 'Direct replacement', over: 'Alternatives', because: 'Less duplication' }
  const hot = await store.create({ ...base, tier: 'hot' })
  const analogy = await store.create({ ...base, prefer: 'Small cohesive units', tier: 'auto' })
  const trial = await store.create({ ...base, when: 'Adapter choice', scope: 'workspace', ownerId, tier: 'warm', status: 'trial' })
  const other = await store.create({ ...base, scope: 'workspace', ownerId: 'repo_2222222222222222' })
  const disabled = await store.create({ ...base, status: 'disabled', tier: 'hot' })
  const view = createRuntimeTasteView(store, ownerId)
  const result = retrieveRelevantTaste(view, { questions })
  assert.deepEqual(result.map(x => x.entryId), [hot.entryId, analogy.entryId, trial.entryId])
  const narrow = retrieveRelevantTaste(view, { questions, hotMaxEntries: 0 })
  assert.ok(!narrow.some(x => [analogy.entryId, other.entryId, disabled.entryId].includes(x.entryId)))
  assert.ok(narrow.some(x => x.entryId === trial.entryId), 'option text alone can supply FTS terms')
  assert.ok(!retrieveRelevantTaste(createRuntimeTasteView(store), { questions }).some(x => x.scope === 'workspace'))
  for (let i = 0; i < 15; i++) await store.create({ ...base, tier: 'warm' })
  assert.equal(retrieveRelevantTaste(view, { questions, hotMaxTokens: 0 }).length, 12)
})

test('recent summary is bounded to two live turns of prose and discards tool and code dumps', () => {
  const text = text => ({ type: 'text', text })
  const events = [
    { type: 'turn/start' }, { type: 'user/message', data: { content: [text('old turn')] } },
    { type: 'turn/start' }, { type: 'user/message', data: { content: [text('keep this instruction')] } },
    { type: 'assistant/message', data: { message: { content: [text('first response\n```\ncode dump\n```\nend'), { type: 'reasoning', text: 'private reasoning' }] } } },
    { type: 'tool/result', data: { content: [text('SECRET TOOL LOG')] } },
    { type: 'turn/start' }, { type: 'user/message', data: { text: 'use /Users/person/project for latest request' } },
    { type: 'assistant/message', data: { message: { content: [text('latest reply'), { type: 'tool-call', arguments: 'private args' }] } } },
  ]
  const session = { snapshotEvents: () => events }
  assert.equal(buildRecentSummary(session), 'User: keep this instruction\nAssistant: first response end\nUser: use [local path] for latest request\nAssistant: latest reply')
  assert.equal(buildRecentSummary(session, 0), '')
  assert.ok(buildRecentSummary(session, 48).length <= 48)
  assert.match(buildRecentSummary(session, 48), /latest reply/)
})

test('validates whole batches, exact labels, multi-select, and open text', () => {
  const batch = [questions[0], { id: 'multi', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }, { id: 'open' }]
  const answers = [proposal.answers[0], { id: 'multi', selected: ['A', 'B'] }, { id: 'open', selected: [], custom: 'An answer' }]
  assert.ok(validateProposedAnswers(batch, answers))
  for (const bad of [answers.slice(0, 2), [...answers].reverse(),
    [answers[0], { id: 'multi', selected: ['A', 'A'] }, answers[2]],
    [answers[0], answers[1], { id: 'open', selected: ['not free text'] }],
    [{ id: 'architecture', selected: ['Direct replacement', 'Compatibility shim'] }, answers[1], answers[2]],
    [{ id: 'architecture', selected: [], custom: 'Do both' }, answers[1], answers[2]],
    [answers[0], answers[1], { id: 'open', selected: [], custom: ' ' }],
  ]) assert.equal(validateProposedAnswers(batch, bad), false)
  assert.deepEqual(validateCitedEntryIds(['x', 'not-in-pack', 'x', 'y', 2], new Set(['x', 'y'])), ['x', 'y'])
})

test('returns abstention with optional hint, skips empty packs, and sanitizes citations', async () => {
  const abstain = { outcome: 'ask_user', reason: 'Conflicting preferences', hint: 'Slight lean toward the first option.' }
  assert.deepEqual(await evaluate(mock(abstain)), abstain)
  assert.deepEqual(await evaluate(mock({ ...proposal, citedEntryIds: ['unknown', entry.entryId, entry.entryId] })), proposal)
  assert.deepEqual(await evaluate({ stream: () => assert.fail('empty pack should not call LLM') }, { entries: [] }),
    { outcome: 'ask_user', reason: 'no_evidence' })
})

test('invalid options, empty or fabricated evidence, malformed JSON and truncated streams fail closed', async () => {
  for (const llm of [mock({ ...proposal, answers: [{ id: 'architecture', selected: ['unknown'] }] }),
    mock({ ...proposal, citedEntryIds: ['fabricated'] }), mock({ ...proposal, citedEntryIds: [] }), mock('{wrong JSON'), mock(proposal, undefined, 'max-tokens')]) {
    assert.deepEqual(await evaluate(llm), { outcome: 'ask_user', reason: 'invalid_output' })
  }
})

test('hard timeout and caller abort win even when the adapter ignores cancellation', async () => {
  const stuck = { async *stream() { await new Promise(() => {}) } }
  assert.deepEqual(await evaluate(stuck, { timeoutMs: 5 }), { outcome: 'ask_user', reason: 'timeout' })
  const controller = new AbortController()
  const pending = evaluate(stuck, { signal: controller.signal })
  controller.abort()
  assert.deepEqual(await pending, { outcome: 'ask_user', reason: 'aborted' })
  assert.deepEqual(await evaluate({ stream() { throw new Error('sensitive provider error') } }), { outcome: 'ask_user', reason: 'model_error' })
  assert.deepEqual(await evaluate(undefined), { outcome: 'ask_user', reason: 'unavailable' })
})
