import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { TasteBroker } from '../../src/taste/broker.js'
import { apply } from '../../src/taste/index.js'
import { detectCaptureSignal } from '../../src/taste/capture/triggers.js'
import { buildCaptureWindow } from '../../src/taste/capture/window.js'

const content = text => [{ type: 'text', text }]
const user = (seq, text, source = { kind: 'user' }) => ({ seq, type: 'user/message', data: { content: content(text), source } })
const assistant = (seq, text) => ({ seq, type: 'assistant/message', data: { message: { content: content(text) } } })
const end = (seq, reason = { kind: 'completed' }) => ({ seq, type: 'turn/end', data: { reason } })
const abort = seq => end(seq, { kind: 'aborted', reason: { kind: 'user' } })
const call = (seq, question, callId = 'question') => ({ seq, type: 'tool/call', data: { name: 'ask_user_question', callId,
  arguments: JSON.stringify({ questions: [{ id: 'choice', question }] }) } })
const answer = (seq, text, callId = 'question') => ({ seq, type: 'tool/result', data: { message: { toolCallId: callId,
  content: content(JSON.stringify({ answers: [{ id: 'choice', selected: [text] }] })) } } })
const pending = seq => ({ seq, type: 'tool/result', data: { message: { toolCallId: 'question', content: content('{"pending":true}') } } })
const ordinary = [user(0, 'Where is the config loaded?'), assistant(1, 'Read loadConfig.'), end(2), user(3, 'Run the formatter.'), end(4)]
const signal = (triggerKind, strength, seqStart, seqEnd, highlightText) => ({ triggerKind, strength, seqStart, seqEnd, highlightText })
const stop = { type: 'finish', reason: { kind: 'stop' } }

function root(id, cwd, inheritedEventCount = 0) {
  const events = [], reads = []
  return { id, header: { cwd, delegationDepth: 0 }, inheritedEventCount, events, reads,
    get seq() { return events.length }, requestHeader: () => ({ config: { provider: 'test', model: 'session' } }),
    snapshotEvents(from, to) { reads.push([from, to]); return events.slice(from, to) },
    append: () => assert.fail('capture must not append'),
  }
}
function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'weir-taste-capture-'))
  const brokers = [], calls = []
  const open = (overrides = {}) => {
    const broker = new TasteBroker({ profileContext: { home, name: 'test' }, debounceMs: 60_000,
      llm: { async *stream(request) { calls.push(request); yield { type: 'text-delta', text: '{"actions":[{"action":"noop"}]}' }; yield stop } }, ...options, ...overrides })
    brokers.push(broker)
    return broker
  }
  t.after(async () => { await Promise.all(brokers.map(broker => broker.close())); rmSync(home, { recursive: true, force: true }) })
  return { home, calls, open }
}
function publish(broker, session, ...events) {
  for (const event of events) {
    assert.equal(event.seq, session.seq)
    session.events.push(event)
    broker.observeSessionEvent(session, event)
  }
}

test('ordinary Q&A, routine commands, assistant cues and delegated events do not trigger', () => {
  assert.equal(detectCaptureSignal([...ordinary, assistant(5, 'From now on, run tests.'),
    { ...user(6, 'Always prefer a shared adapter.'), delegationDepth: 1 }, user(7, 'Remember that we are still working.', { kind: 'weir-todo-driver' })]), null)
})

test('durable user abort followed by substantive text takes precedence over explicit cues', () => {
  const text = '这里别搞兼容层，直接改单通道'
  assert.deepEqual(detectCaptureSignal([abort(3), user(4, text)]), signal('user_interrupt_correction', 'strong', 3, 4, text))
  for (const answer of ['', 'ok', '继续。', 'OK!']) assert.equal(detectCaptureSignal([abort(0), user(1, answer)]), null)
  assert.equal(detectCaptureSignal([end(0, { kind: 'aborted', reason: { kind: 'parent' } }), user(1, 'Use one implementation.')]), null)
  assert.equal(detectCaptureSignal([abort(3), user(4, 'Use a direct transition.')], { afterSeq: 3 }), null)
})

test('explicit preferences are strong in both languages', () => {
  for (const value of ['以后不要保留兼容层', '下次遇到旧字段都直接替换', 'From now on use a single channel.', 'We prefer SQLite over loose files.']) {
    const result = detectCaptureSignal([user(1, value)])
    assert.deepEqual(result, signal('explicit_preference', 'strong', 1, 1, value))
    assert.equal(detectCaptureSignal([user(1, value)], { afterSeq: 1 }), null)
  }
})

test('debate needs two user pushbacks and a settling direction', () => {
  for (const texts of [['太复杂了', '去掉中间层', '就用单通道'], ['Too complex', 'Drop the intermediate layer', "Let's go with direct calls"]]) {
    const events = [user(0, texts[0]), end(1), user(2, texts[1]), end(3), user(4, texts[2])]
    assert.equal(detectCaptureSignal(events.slice(0, -1)), null)
    assert.deepEqual(detectCaptureSignal(events), signal('debate_settlement', 'medium', 0, 4, texts[2]))
  }
})

test('only substantive ask_user_question answers trigger, including native blocking and timed replies', () => {
  for (const question of ['proceed?', 'continue?', 'run tests now?', 'ready?', '要继续吗', '先跑测试吗', '开始吗', '继续吧', '好的']) {
    assert.equal(detectCaptureSignal([call(0, question), user(1, 'Go ahead with the current plan.')]), null, question)
    assert.equal(detectCaptureSignal([call(0, question), answer(1, 'Current plan')]), null, question)
  }
  const question = 'Which layout should we standardize?'
  const text = 'SQLite with WAL'
  assert.equal(detectCaptureSignal([call(0, question), user(1, '好的')]), null)
  assert.deepEqual(detectCaptureSignal([call(0, question), user(1, text)]), signal('question_answer', 'medium', 0, 1, text))
  assert.deepEqual(detectCaptureSignal([call(0, question), answer(1, 'foreign', 'other'), answer(2, text)]), signal('question_answer', 'medium', 0, 2, text))
  const late = user(3, JSON.stringify({ answers: [{ id: 'choice', selected: [], custom: text }] }), { kind: 'user-question-reply', callId: 'question' })
  assert.deepEqual(detectCaptureSignal([call(0, question), pending(1), end(2), late]), signal('question_answer', 'medium', 0, 3, text))
  assert.equal(detectCaptureSignal([call(0, question), { ...answer(1, text), data: { ...answer(1, text).data, error: { code: 'ASK_ABORTED' } } }, user(2, text)]), null)
})

test('window keeps recent dialogue and native answer text, not code dumps, paths, or tool logs', () => {
  const events = [user(0, 'old part'), assistant(1, 'Summary\n```js\nCODE_DUMP\n```\nAfter the code.' + 'x'.repeat(700)),
    { seq: 2, type: 'tool/result', data: { message: { content: content('UNRELATED_TOOL_LOG') } } },
    call(3, 'Which storage engine?'), answer(4, 'SQLite transactions'), user(5, 'Docker in /private/local/checkout\n~~~js\nTAIL_CODE')]
  const full = buildCaptureWindow(events, { afterSeq: 0 })
  assert.match(full.windowText, /Summary After the code/)
  assert.match(full.windowText, /Question: Which storage engine\?\nUser answer: SQLite transactions/)
  assert.match(full.windowText, /Docker in \[local path\]$/)
  assert.doesNotMatch(full.windowText, /CODE_DUMP|UNRELATED_TOOL_LOG|TAIL_CODE|old part|private\/local/)
  assert.equal(full.windowText.split('\n')[0].length, 'Assistant: '.length + 600)
  assert.match(full.keywords, /sqlite/)
  const tail = buildCaptureWindow(events, { maxChars: 70 })
  assert.ok(tail.windowText.length <= 70)
  assert.match(tail.windowText, /Docker/)
  assert.doesNotMatch(tail.windowText, /Summary/)
  assert.ok(buildCaptureWindow([user(0, '中'.repeat(12_000))]).windowText.length <= 3000)
  assert.equal(buildCaptureWindow(events, { maxChars: 0 }).windowText, '')
})

test('cursor only advances at a safe watermark and survives a real SQLite reopen', async t => {
  const { home, calls, open } = fixture(t)
  let broker = open()
  const session = root('root', home)
  publish(broker, session, ...ordinary)
  await broker.scheduler.flush()
  assert.equal(calls.length, 0)
  assert.deepEqual((await broker.entries.getCaptureCursor('root')), { sessionId: 'root', lastSeq: 4, lastExtractedAt: null })
  publish(broker, session, abort(5))
  await broker.scheduler.flush()
  assert.equal((await broker.entries.getCaptureCursor('root')).lastSeq, 4, 'an unmatched abort is still evidence for the next turn')
  await broker.close()
  broker = open()
  publish(broker, session, user(6, 'Use a direct replacement.'), end(7))
  await broker.scheduler.flush()
  assert.deepEqual(session.reads.at(-1), [5, 8])
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(calls[0].messages[0].content[0].text).triggerKind, 'user_interrupt_correction')
  assert.equal((await broker.entries.getCaptureCursor('root')).lastSeq, 7)
  assert.ok((await broker.entries.getCaptureCursor('root')).lastExtractedAt)
  await broker.close()
  broker = open()
  publish(broker, session, user(8, 'Which file has the parser?'), end(9))
  await broker.scheduler.flush()
  assert.equal(calls.length, 1)
  assert.deepEqual(session.reads.at(-1), [8, 10])
  assert.equal((await broker.entries.getCaptureCursor('root')).lastSeq, 9)
})

test('disabled learning and inherited/delegated events neither scan nor call the model', async t => {
  const { home, calls, open } = fixture(t)
  let enabled = false
  const broker = open({ config: () => ({ tasteLearningEnabled: enabled }) })
  const session = root('root', home, 1)
  const child = root('child', home)
  child.header.delegationDepth = 1
  publish(broker, session, user(0, 'Always prefer focused patches.'))
  publish(broker, child, user(0, 'Always prefer large changes.'))
  const override = { sessionId: 'root', workspaceKey: home, excerpt: 'Use direct calls.', sessionRoute: { provider: 'test', model: 'sidecar' } }
  assert.equal(await broker.recordGraceOverride(override), null)
  await broker.scheduler.flush()
  assert.equal(calls.length + session.reads.length + child.reads.length, 0)
  assert.equal(existsSync(broker.databasePath()), false)
  enabled = true
  publish(broker, session, user(1, 'What does this symbol mean?'), end(2))
  publish(broker, child, user(1, 'Never do work in this instance.'))
  await broker.scheduler.flush()
  assert.equal(calls.length, 0)
  assert.deepEqual(session.reads, [[1, 3]])
  assert.deepEqual(child.reads, [])
  enabled = false
  publish(broker, session, user(3, 'From now on use a single path.'), end(4))
  await broker.scheduler.flush()
  assert.equal(calls.length, 0)
  enabled = true
  publish(broker, session, user(5, 'Where are the defaults?'), end(6))
  await broker.scheduler.flush()
  assert.equal(calls.length, 0, 're-enabling does not learn from the opt-out interval')
  assert.deepEqual(session.reads.at(-1), [5, 7])
})

test('session/event remains a post-commit root-only observer; grace override takes the strong route', async t => {
  const { home, calls, open } = fixture(t)
  const broker = open()
  const listeners = new Map()
  apply({ get: key => key === 'weirTasteBroker' ? broker : undefined, on: (key, fn) => listeners.set(key, fn),
    tools: { register() {} }, systemPrompt: { section() {}, variable() {} } })
  const session = root('root', home)
  session.events.push(user(0, 'From now on, keep diffs atomic.'), end(1))
  assert.equal(listeners.get('session/event')(session, session.events[0]), undefined)
  listeners.get('session/event')(session, session.events[1])
  const child = root('child', home)
  child.header.origin = 'subagent'
  child.events.push(user(0, 'From now on, keep all logs.'))
  listeners.get('session/event')(child, child.events[0])
  await broker.scheduler.flush()
  assert.equal(calls.length, 1)
  assert.deepEqual(child.reads, [])
  await broker.recordGraceOverride({ sessionId: 'root', workspaceKey: home, excerpt: 'Use plain text.', summary: 'Output format changed.', sessionRoute: { provider: 'test', model: 'override' } })
  assert.equal(calls.length, 2)
  const pack = JSON.parse(calls.at(-1).messages[0].content[0].text)
  assert.equal(pack.triggerKind, 'grace_card_override')
  assert.equal(pack.strength, 'strong')
  assert.equal(calls.at(-1).model, 'override')
  assert.equal((await broker.entries.getCaptureCursor('root')).lastSeq, 1)
})

test('idle debounce combines events and caps snapshots to the local tail', async t => {
  let entered
  const started = new Promise(resolve => { entered = resolve })
  let calls = 0
  const { home, open } = fixture(t)
  const broker = open({ debounceMs: 15, llm: { async *stream() { calls++; entered(); yield { type: 'text-delta', text: '{"actions":[]}' }; yield stop } } })
  const session = root('root', home)
  session.events.push(...Array.from({ length: 600 }, (_, i) => user(i, 'Ordinary question')))
  publish(broker, session, user(600, 'From now on favor atomic writes.'), assistant(601, 'Acknowledged'), end(602))
  assert.equal(calls, 0)
  await Promise.race([started, setTimeout(500).then(() => assert.fail('debounce never started'))])
  await broker.scheduler.flush()
  assert.deepEqual(session.reads, [[91, 603]])
  assert.equal(calls, 1)
  assert.equal((await broker.entries.getCaptureCursor('root')).lastSeq, 602)
})

test('no cursor moves during inference; close aborts two flights and clears queued/timed work', async t => {
  const requests = [], releases = [], starts = Array.from({ length: 3 }, () => Promise.withResolvers())
  const { home, open } = fixture(t)
  const broker = open({ llm: { async *stream(request) {
    requests.push(request)
    starts[requests.length - 1].resolve()
    await new Promise(resolve => { releases.push(resolve) })
    yield { type: 'text-delta', text: '{"actions":[]}' }; yield stop
  } } })
  const sessions = ['a', 'b', 'c', 'd'].map(id => root(id, home))
  for (const session of sessions) publish(broker, session, user(0, 'Always prefer a single entry point.'), end(1))
  const first = [broker.triggerCaptureNow(sessions[0])]
  await starts[0].promise
  first.push(...sessions.slice(1, 3).map(session => broker.triggerCaptureNow(session)))
  await starts[1].promise
  assert.equal(requests.length, 2)
  assert.equal((await broker.entries.getCaptureCursor('a')), null)
  releases.shift()()
  await first[0]
  await starts[2].promise
  assert.equal((await broker.entries.getCaptureCursor('a')).lastSeq, 1)
  assert.equal(requests.length, 3)
  await broker.close()
  assert.deepEqual(await Promise.all(first.slice(1)), [null, null])
  assert.deepEqual(requests.map(request => request.signal.aborted), [false, true, true])
  for (const resolve of releases) resolve()
  const reopened = open()
  assert.equal((await reopened.entries.getCaptureCursor('b')), null)
  assert.equal((await reopened.entries.getCaptureCursor('c')), null)
  assert.equal((await reopened.entries.getCaptureCursor('d')), null)
})
