import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { getEventListeners } from 'node:events'
import { TasteBroker } from '../../src/taste/broker.js'
import { createTasteAudit } from '../../src/taste/audit.js'
import { flushAudit } from '../../src/shared/audit.js'
import { computeGraceDurationMs } from '../../src/taste/auto-answer/grace-card.js'
import { questionCallId } from '../../src/taste/auto-answer/hook.js'
import { apply as applyTaste } from '../../src/taste/index.js'
import { openTasteDatabase } from '../../src/taste/store/db.js'
import { TasteAutoAnswerStore } from '../../src/taste/store/auto-answer.js'

const questions = [{ id: 'structure', question: 'Merge these private modules?', options: [{ label: 'Merge' }, { label: 'Keep separate' }] }]
const proposedAnswers = [{ id: 'structure', selected: ['Keep separate'] }]
const rationale = 'Private rationale: retain distinct responsibilities.'
const tuple = { when: 'Choosing module boundaries', prefer: 'Keep private responsibilities separate', over: 'Merge into one module', because: 'Independent lifecycles' }
const route = { provider: 'mock', model: 'small' }
const rootSessionId = 'root-1'
const ids = { sessionId: rootSessionId, callId: 'call-1' }

function directory(t, close) {
  const home = mkdtempSync(join(tmpdir(), 'weir-taste-grace-'))
  t.after(async () => {
    await close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

async function fixture(t, options = {}) {
  const home = directory(t, async () => {
    await broker.close()
    await Promise.all([flushAudit(home), flushAudit(dirname(broker.databasePath()))])
  })
  const events = [], captures = [], live = new Map()
  const broker = new TasteBroker({ profileContext: { home, name: 'testing' }, agents: live,
    audit: createTasteAudit({ emit: (type, record) => events.push({ type, ...record }) }), ...options })
  const entry = await broker.entries.create({ ...tuple, status: 'trial', actor: 'auto_extract' })
  const agent = { status: 'running', session: { id: rootSessionId, header: { id: rootSessionId, cwd: home },
    requestHeader: () => ({ config: route }), snapshotEvents: () => [], append: () => assert.fail('Unexpected append') } }
  live.set(rootSessionId, agent)
  const capture = broker.recordGraceOverride.bind(broker)
  broker.recordGraceOverride = input => { captures.push(input); return capture(input) }
  const input = { agent, rootSessionId, callId: ids.callId, workspaceKey: home, questions, proposedAnswers, rationale,
    citedEntryIds: [entry.entryId], citedEntries: [entry] }
  return { home, broker, agent, live, entry, events, captures, input, coordinator: broker.graceCoordinator }
}

async function openCard(broker, input, overrides = {}) {
  const args = { sessionId: input.rootSessionId, callId: overrides.callId ?? input.callId }
  const created = broker.waitForCase(args)
  const answer = broker.graceCoordinator.startGrace({ ...input, ...overrides })
  void answer.catch(() => {})
  return { answer, card: await created }
}

function mount(broker) {
  const listeners = new Map()
  applyTaste({ get: key => key === 'weirTasteBroker' ? broker : undefined, on: (event, listener, options) => listeners.set(event, { listener, options }),
    tools: { register() {} }, systemPrompt: { section() {}, variable() {} } })
  const { listener, options } = listeners.get('user-questions/request')
  assert.deepEqual(options, { prepend: true })
  return listener
}

test('grace time counts visible CJK and Latin/numeric words with deterministic clamps', () => {
  assert.equal(computeGraceDurationMs(), 3000)
  assert.equal(computeGraceDurationMs({ questions, proposedAnswers, rationale }), 3500)
  assert.equal(computeGraceDurationMs({ questions: [{ question: '界'.repeat(150) }] }), 5500)
  assert.equal(computeGraceDurationMs({ questions: [{ question: '界'.repeat(500) }] }), 10000)
  assert.equal(computeGraceDurationMs({ rationale: 'x '.repeat(20) }), 3500)
  assert.equal(computeGraceDurationMs({ rationale: 'x '.repeat(20), citedEntries: [{ prefer: '界' }] }), 4000)
  assert.equal(computeGraceDurationMs({ proposedAnswers: [{ selected: ['漢'.repeat(30)], custom: '3' }] }), 4000)
  assert.equal(computeGraceDurationMs({ questions, minMs: 100, maxMs: 400 }), 400)
  assert.equal(computeGraceDurationMs({ questions, minMs: 200, maxMs: 100 }), 100)
  assert.equal(computeGraceDurationMs({ questions, minMs: -1, maxMs: -1 }), 0)
})

test('the unref-ed Host deadline applies once, wakes a waiter, and records usage', async t => {
  const { broker, input, coordinator, entry, events } = await fixture(t)
  const { answer, card } = await openCard(broker, input, { minMs: 30, maxMs: 30 })
  assert.equal(card.graceDeadlineAt, card.createdAt + 30)
  const timer = coordinator.pendingGraceFlights.get(card.caseId).timer
  assert.equal(timer.hasRef(), false)
  const changed = broker.waitForCase({ ...ids, afterUpdatedAt: card.updatedAt })
  // Keep the test process alive independently; a pending promise does not ref a timer.
  const watchdog = sleep(200, 'watchdog')
  assert.deepEqual(await Promise.race([answer, watchdog]), { answers: proposedAnswers })
  const applied = await changed
  assert.equal(applied.state, 'applied')
  assert.equal(applied.graceDeadlineAt, null)
  assert.deepEqual(applied.finalAnswers, proposedAnswers)
  assert.equal((await broker.entries.get(entry.entryId)).appliedCount, 1)
  assert.equal(coordinator.pendingGraceFlights.size, 0)
  assert.equal(coordinator.caseWaiters.size, 0)
  assert.equal(events.at(-1).data.action, 'expire')
})

test('Apply Now beats the deadline, and competing writes cannot double-apply', async t => {
  const { broker, input, entry } = await fixture(t)
  const { answer, card } = await openCard(broker, input)
  const [apply, hold] = await Promise.allSettled([broker.applyCaseNow(card), broker.holdCase(card)])
  assert.equal(apply.value.state, 'applied')
  assert.equal(hold.reason.code, 'CASE_CONFLICT')
  assert.ok(apply.value.updatedAt > card.updatedAt)
  assert.ok(Date.now() < card.graceDeadlineAt)
  assert.deepEqual(await answer, { answers: proposedAnswers })
  assert.equal((await broker.entries.get(entry.entryId)).appliedCount, 1)
  await assert.rejects(broker.applyCaseNow(card), { code: 'CASE_CONFLICT' })
})

test('Hold removes the timer and does not settle until an explicit valid manual submission', async t => {
  const { broker, input, coordinator, entry, captures } = await fixture(t)
  const { answer, card } = await openCard(broker, input, { minMs: 50, maxMs: 50 })
  const held = await broker.holdCase(card)
  assert.equal(held.state, 'held')
  assert.equal(held.graceDeadlineAt, null)
  assert.equal(coordinator.pendingGraceFlights.get(card.caseId).timer, undefined)
  assert.equal(await Promise.race([answer, sleep(80, 'still-held')]), 'still-held')
  await assert.rejects(broker.submitHeldCase({ ...card, answers: [{ id: 'wrong', selected: ['Merge'] }] }), { code: 'INVALID_INPUT' })
  assert.equal((await broker.getAutoAnswerCase(card)).state, 'held')
  const answers = [{ id: 'structure', selected: [], custom: 'Share an interface but not an implementation.' }]
  const applied = await broker.submitHeldCase({ caseId: card.caseId, answers })
  assert.equal(applied.feedbackState, 'overridden')
  assert.deepEqual(await answer, { answers })
  assert.equal((await broker.entries.get(entry.entryId)).overriddenCount, 1)
  assert.equal((await broker.entries.get(entry.entryId)).appliedCount, 0)
  assert.equal(captures[0].excerpt, answers[0].custom)
  assert.deepEqual(captures[0].citedEntryIds, [entry.entryId])
})

test('an explicit request to update taste triggers capture even when the selection is unchanged', async t => {
  const { broker, entry, input, captures } = await fixture(t)
  const { answer, card } = await openCard(broker, input)
  await broker.holdCase(card)
  const applied = await broker.submitHeldCase({ caseId: card.caseId, answers: proposedAnswers, updateTaste: true })
  assert.equal(applied.feedbackState, 'none')
  assert.deepEqual(await answer, { answers: proposedAnswers })
  assert.equal(captures.length, 1)
  assert.equal((await broker.entries.get(entry.entryId)).overriddenCount, 1)
})

for (const shouldHold of [false, true]) {
  test(`abort ${shouldHold ? 'held' : 'countdown'} card without submitting, leaking listener or incrementing usage`, async t => {
    const { broker, input, coordinator, entry } = await fixture(t)
    const controller = new AbortController()
    const { answer, card } = await openCard(broker, input, { signal: controller.signal })
    const current = shouldHold ? await broker.holdCase(card) : card
    const changed = broker.waitForCase({ ...ids, afterUpdatedAt: current.updatedAt })
    const applying = shouldHold ? broker.submitHeldCase({ ...card, answers: proposedAnswers }) : broker.applyCaseNow(card)
    controller.abort()
    await assert.rejects(applying, { code: 'CASE_CONFLICT' })
    await assert.rejects(answer, { name: 'AbortError' })
    assert.equal((await changed).state, 'cancelled')
    assert.equal((await broker.getAutoAnswerCase(card)).finalAnswers, null)
    assert.equal((await broker.entries.get(entry.entryId)).appliedCount, 0)
    assert.equal(coordinator.pendingGraceFlights.size, 0)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })
}

test('close drains live and starting flights and releases waiters without writing an answer', async t => {
  const { broker, input, coordinator } = await fixture(t)
  const { answer, card } = await openCard(broker, input)
  const held = await broker.holdCase(card)
  const watching = broker.waitForCase({ ...ids, afterUpdatedAt: held.updatedAt })
  const orphan = broker.waitForCase({ ...ids, callId: 'orphan' })
  const starting = coordinator.startGrace({ ...input, callId: 'not-yet-committed' })
  const observeStarting = assert.rejects(starting, { name: 'AbortError' })
  await broker.close()
  await observeStarting
  await assert.rejects(answer, { name: 'AbortError' })
  assert.equal((await watching).state, 'interrupted')
  assert.equal(await orphan, null)
  assert.equal(coordinator.pendingGraceFlights.size, 0)
  assert.equal(coordinator.caseWaiters.size, 0)
  const db = openTasteDatabase(broker.databasePath())
  t.after(() => db.close())
  assert.equal(new TasteAutoAnswerStore(db).getCase(card.caseId).finalAnswers, null)
})

test('database open recovers crashed countdown and held rows, but never forges a submission', async t => {
  const path = join(directory(t), 'taste.db')
  const before = openTasteDatabase(path)
  const store = new TasteAutoAnswerStore(before)
  const data = { rootSessionId, questions, proposedAnswers, rationale, citedEntryIds: [], graceMs: 3500 }
  const counting = await store.createCase({ ...data, callId: 'counting' })
  const held = await store.createCase({ ...data, callId: 'held' })
  await store.transitionCase(held.caseId, ['grace_countdown'], { state: 'held', graceDeadlineAt: null })
  const applied = await store.createCase({ ...data, callId: 'applied' })
  await store.transitionCase(applied.caseId, ['grace_countdown'], { state: 'applied', finalAnswers: proposedAnswers, graceDeadlineAt: null })
  await before.close() // No coordinator shutdown, as in a crash before settlement.
  const after = openTasteDatabase(path)
  t.after(() => after.close())
  const recovered = new TasteAutoAnswerStore(after)
  assert.equal(after.recoveredAutoAnswerCases, 2)
  for (const original of [counting, held]) {
    const row = recovered.getCase(original.caseId)
    assert.equal(row.state, 'interrupted')
    assert.equal(row.graceDeadlineAt, null)
    assert.equal(row.finalAnswers, null)
    assert.ok(row.updatedAt > original.updatedAt)
  }
  assert.deepEqual(recovered.getCase(applied.caseId).finalAnswers, proposedAnswers)
  assert.equal(await recovered.recoverInterruptedCases(), 0)
})

test('feedback is persisted once, promotes a cited trial on request, and safely steers its owner', async t => {
  const { broker, input, agent, entry, events, home, captures } = await fixture(t)
  const { answer, card } = await openCard(broker, input)
  const mirror = () => readFileSync(join(home, '.weir', 'audit.jsonl'), 'utf8')
  await flushAudit(home)
  assert.deepEqual(mirror().trim().split('\n').map(JSON.parse), events)
  await broker.applyCaseNow(card)
  await answer
  const ack = await broker.acknowledgeCase({ ...card, promoteTrial: true })
  assert.equal(ack.feedbackState, 'acknowledged')
  assert.equal((await broker.entries.get(entry.entryId)).status, 'active')
  assert.equal((await broker.entries.get(entry.entryId)).reinforcements, 1)
  await assert.rejects(broker.acknowledgeCase(card), { code: 'CASE_CONFLICT' })
  let sent
  agent.steer = message => { sent = message }
  const note = 'Private correction: combine them only during this migration.'
  for (const invalid of [' ', 'x'.repeat(1001)]) await assert.rejects(broker.correctCase({ ...card, note: invalid }), { code: 'INVALID_INPUT' })
  const result = await broker.correctCase({ ...card, note })
  assert.equal(result.case.feedbackState, 'corrected')
  assert.equal(result.case.correctionNote, note)
  assert.equal(result.delivered, true)
  assert.match(sent.id, /^[a-f0-9-]{36}$/)
  assert.deepEqual(sent.content, [{ type: 'text', text: note }])
  assert.equal(sent.role, 'user')
  assert.deepEqual(sent.source, { kind: 'weir-taste-correction' })
  assert.equal(captures[0].excerpt, note)
  assert.equal((await broker.entries.get(entry.entryId)).overriddenCount, 1)
  await assert.rejects(broker.correctCase({ ...card, note }), { code: 'CASE_CONFLICT' })
  await flushAudit(home)
  const disk = mirror()
  assert.deepEqual(disk.trim().split('\n').map(JSON.parse), events)
  const audit = JSON.stringify(events) + disk
  for (const privateValue of [home, questions[0].question, tuple.prefer, rationale, note]) assert.equal(audit.includes(privateValue), false)
  assert.deepEqual(events.map(event => event.data.action), ['start', 'apply-now', 'acknowledge', 'correct'])
})

test('idle corrections defer followup; delivery failure leaves saved feedback and still captures it', async t => {
  const { broker, input, agent, captures } = await fixture(t)
  const { answer, card } = await openCard(broker, input)
  await broker.applyCaseNow(card)
  await answer
  agent.status = 'idle'
  let invoked = false
  agent.followup = async message => {
    invoked = true
    assert.equal(message.role, 'user')
    throw new Error('delivery failure')
  }
  const correction = broker.correctCase({ ...card, note: 'Keep the interface shared instead.' })
  await Promise.resolve()
  assert.equal(invoked, false)
  assert.equal((await correction).delivered, false)
  assert.equal(invoked, true)
  assert.equal((await broker.getAutoAnswerCase(card)).feedbackState, 'corrected')
  assert.equal(captures.length, 1)
})

function model(fn) {
  return { async *stream(options) {
    const payload = JSON.parse(options.messages[0].content[0].text)
    yield { type: 'text-delta', text: JSON.stringify(await fn(options.system, payload)) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
}

test('mounted Hook hands off Off, delegated, excluded, unanchored and abstained requests', async t => {
  let calls = 0
  const llm = model(() => { calls++; return { outcome: 'ask_user', reason: 'Inconclusive', hint: 'A slight lean' } })
  const { broker, agent, events } = await fixture(t, { llm })
  const hook = mount(broker)
  const request = { questions, agent, wait: { callId: ids.callId } }
  const native = { answers: [{ id: 'structure', selected: ['Merge'] }] }
  let passed = 0
  const next = () => { passed++; return native }
  await broker.setSessionAutoAnswer({ rootSessionId, enabled: false })
  assert.equal(await hook(request, next), native)
  await broker.setSessionAutoAnswer({ rootSessionId, enabled: true })
  for (const header of [{ delegationDepth: 1 }, { origin: 'subagent' }]) {
    assert.equal(await hook({ ...request, agent: { session: { ...agent.session, header } } }, next), native)
  }
  assert.equal(await hook({ ...request, questions: [{ ...questions[0], intent: { kind: 'approval' } }] }, next), native)
  assert.equal(events.at(-1).data.reason, 'approval')
  assert.equal(await hook({ ...request, wait: undefined }, next), native)
  assert.equal(calls, 0)
  assert.equal(await hook(request, next), native)
  assert.equal(calls, 1)
  assert.equal(passed, 6)
  assert.deepEqual(await broker.autoAnswerHistory(), [])
  let failures = 0
  await assert.rejects(hook({ ...request, wait: undefined }, () => {
    failures++
    throw new Error('native failure')
  }), /native failure/)
  assert.equal(failures, 1)
})

test('turning Off while inference is in progress prevents a new card from committing', async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  const llm = model(async (_system, payload) => {
    entered.resolve()
    await resume.promise
    return { outcome: 'propose', answers: proposedAnswers, rationale, citedEntryIds: [payload.entries[0].entryId] }
  })
  const { broker, agent } = await fixture(t, { llm, config: { tasteLearningEnabled: false } })
  const hook = mount(broker)
  const native = { answers: [{ id: 'structure', selected: ['Merge'] }] }
  const pending = hook({ agent, questions, wait: { callId: ids.callId } }, () => native)
  await entered.promise
  await broker.setSessionAutoAnswer({ rootSessionId, enabled: false })
  resume.resolve()
  assert.deepEqual(await pending, native)
  assert.deepEqual(await broker.autoAnswerHistory(), [])
})

test('legacy correlation matches only an unambiguous pending native call in the live step', () => {
  const call = { type: 'tool/call', data: { name: 'ask_user_question', callId: ids.callId, arguments: JSON.stringify({ questions }) } }
  const start = { type: 'step/start' }
  const result = { type: 'tool/result', data: { message: { toolCallId: ids.callId } } }
  const request = events => ({ questions, agent: { session: { snapshotEvents: () => events } } })
  assert.equal(questionCallId(request([start, call])), ids.callId)
  assert.equal(questionCallId(request([start, call, result])), undefined)
  assert.equal(questionCallId(request([call, start])), undefined)
  assert.equal(questionCallId(request([start, call, { ...call, data: { ...call.data, callId: 'duplicate' } }])), undefined)
  assert.equal(questionCallId({ ...request([start, call]), questions: [{ ...questions[0], detail: 'unrelated' }] }), undefined)
})

test('Hook intercepts a legacy native question, does not self-learn, and correction refines cited taste', async t => {
  const calls = []
  const llm = model((system, payload) => {
    calls.push(payload.contract)
    if (system.startsWith('Taste auto-answer contract v1\n')) {
      return { outcome: 'propose', answers: proposedAnswers, rationale, citedEntryIds: [payload.entries[0].entryId] }
    }
    assert.equal(payload.triggerKind, 'grace_card_override')
    assert.equal(payload.strength, 'strong')
    return { actions: [{ action: 'refine', targetEntryId: payload.existing[0].entryId, addExceptions: ['Merge when both share a release lifecycle.'] }] }
  })
  const { broker, agent, entry } = await fixture(t, { llm })
  const hook = mount(broker)
  const nativeEvents = [{ seq: 0, type: 'step/start' }, { seq: 1, type: 'tool/call', data: { name: 'ask_user_question', callId: ids.callId, arguments: JSON.stringify({ questions }) } }]
  agent.session.snapshotEvents = (start = 0, end) => nativeEvents.slice(start, end)
  const waiting = broker.waitForCase(ids)
  const answer = hook({ agent, questions }, () => assert.fail('native fallback should not run'))
  void answer.catch(() => {})
  const card = await waiting
  assert.equal(card.state, 'grace_countdown')
  await broker.applyCaseNow(card)
  assert.deepEqual(await answer, { answers: proposedAnswers })
  nativeEvents.push({ seq: 2, type: 'tool/result', data: { message: { toolCallId: ids.callId,
    content: [{ type: 'text', text: JSON.stringify({ answers: proposedAnswers }) }] } } }, { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } })
  agent.session.seq = nativeEvents.length
  assert.equal(await broker.triggerCaptureNow(agent.session), null)
  assert.deepEqual(calls, ['taste-answer-contract/1'])
  agent.steer = () => {}
  const corrected = await broker.correctCase({ ...card, note: 'Merge when both share a release lifecycle.' })
  assert.equal(corrected.delivered, true)
  await broker.scheduler.flush()
  assert.deepEqual(calls, ['taste-answer-contract/1', 'taste-extract-contract/1'])
  assert.deepEqual((await broker.entries.get(entry.entryId)).exceptions, ['Merge when both share a release lifecycle.'])
})
