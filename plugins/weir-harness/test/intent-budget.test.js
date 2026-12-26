import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runFaultProbe } from './helpers/fault-probe.js'

for (const input of ['matchers', 'suppressedMatchers']) {
  test(`slow ${input} leaves the Host responsive and never triggers classification`, async () => {
    const probe = await runFaultProbe(new URL('./fixtures/intent-slow.js', import.meta.url), { input })
    assert.deepEqual(probe.result, { calls: 0, messages: 0, waited: true })
    assert.ok(probe.secondBeforeResult && probe.heartbeats > 0)
  })
}

import { apply } from '../src/intent-gate/index.js'
import { userTextMessage } from '../src/shared/user-message.js'

const entry = { id: 'test', matchers: ['keyword'], suppressedMatchers: ['never'], injection: { kind: 'message', text: 'full' } }
const enter = () => ({ kind: 'enter', messages: [] })
function gate(t, config = {}, { provider, llm } = {}) {
  let handler
  const agent = { id: 'session', session: {} }
  const events = []
  const dispose = apply({
    get: name => name === 'profileContext' ? { name: 'test', home: process.env.HOME } : undefined,
    on: (_, listener) => { handler = listener }, llm,
    emit: (type, event) => events.push([type, event.data]),
  }, { classifierModel: 'mock', classifierProvider: 'mock', ...config }, { selectionFor: () => ({ provider }) })
  t.after(dispose)
  const run = (text, signal, next = enter) => handler({ agent, signal, messages: [userTextMessage(text, 'user')] }, next)
  return { run, dispose, agent, events }
}

test('only a live enter consumes first delivery; quotes and negation stay suppressed', async t => {
  const { run, events } = gate(t, { intents: [entry] })
  const ac = new AbortController()
  await run('keyword', undefined, () => ({ kind: 'reject' }))
  assert.deepEqual(await run('keyword', ac.signal, () => { ac.abort(); return enter() }), enter())
  for (const text of ['never keyword', '`keyword`', '> keyword', '```\nkeyword']) assert.deepEqual(await run(text), enter())
  assert.equal(events.length, 0)
  assert.equal((await run('KEYWORD')).messages[0].content[0].text, 'full')
  assert.match((await run('keyword')).messages[0].content[0].text, /already armed/)
})

const available = { complete: true, candidates: [{ name: 'deep-work', provider: 'weir-selected', invocation: { modelInvocable: true } }] }
for (const mode of ['abort', 'dispose', 'replace', 'selection', 'timeout', 'incomplete']) {
  test(`skill eligibility: ${mode} cannot arm or inject`, async t => {
    const started = Promise.withResolvers(), release = Promise.withResolvers()
    let revision = {}, signal
    const provider = {
      acceptedSelection: () => revision,
      list(options) { signal = options.signal; started.resolve(); return release.promise },
    }
    const { agent, run, dispose } = gate(t, { classifierTimeoutMs: 100 }, { provider })
    const ac = new AbortController()
    const pending = run('deep work', ac.signal)
    await started.promise
    if (mode === 'abort') ac.abort()
    if (mode === 'dispose') await dispose()
    if (mode === 'replace') { agent.session = {}; await run('hello') }
    if (mode === 'selection') revision = {}
    if (mode === 'selection' || mode === 'incomplete') release.resolve({ ...available, complete: mode !== 'incomplete' })
    const timer = setTimeout(() => release.resolve(available), 500)
    try {
      assert.deepEqual(await pending, enter())
      if (!['selection', 'incomplete'].includes(mode)) assert.ok(signal.aborted)
    } finally { clearTimeout(timer); release.resolve(available) }
  })
}

test('over-budget prompts and tables neither inject a prefix nor ask the model', async t => {
  let calls = 0
  const llm = { async *stream() { calls++ } }
  const { run } = gate(t, { classifier: 'llm' }, { llm })
  assert.deepEqual(await run('write a guide ' + 'x'.repeat(131072)), enter())
  await run('x'.repeat(131073))
  for (const invalid of [{ matchers: ['(['] }, { suppressedMatchers: ['x'.repeat(1025)] }, { summary: 'x'.repeat(65536) }]) {
    const gate2 = gate(t, { intents: [entry, { ...entry, id: 'bad', ...invalid }], classifier: 'llm' }, { llm })
    assert.deepEqual(await gate2.run('keyword'), enter())
    assert.deepEqual(await gate2.run('hello'), enter())
  }
  assert.equal(calls, 0)
})

test('abandoned decisions never populate the next prompt cache', async t => {
  let calls = 0
  const llm = { async *stream() {
    calls++
    yield { type: 'text-delta', text: 'writing' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const { agent, run } = gate(t, { classifier: 'llm' }, { llm })
  await run('hello', AbortSignal.abort())
  assert.equal(calls, 0)
  await run('hello', undefined, () => ({ kind: 'reject' }))
  await run('hello')
  await run('hello')
  assert.equal(calls, 2)
  agent.session = {}
  await run('hello')
  assert.equal(calls, 3)
  for (let i = 0; i < 64; i++) await run('hello ' + i)
  await run('hello')
  assert.equal(calls, 68)
})

test('many unclosed fence openers do not stall quote removal', async () => {
  const probe = await runFaultProbe(new URL('./fixtures/intent-slow.js', import.meta.url), { input: 'fences', timeoutMs: 1200 })
  assert.equal(probe.result, 'before\n')
})

test('an endless model stream is cancelled even without text deltas', async () => {
  const probe = await runFaultProbe(new URL('./fixtures/intent-slow.js', import.meta.url), { input: 'stream' })
  assert.deepEqual(probe.result, { hit: null, bounded: true, aborted: true })
})

test('ignored aborts cannot accumulate unlimited external work', async t => {
  let calls = 0
  const release = Promise.withResolvers()
  const provider = { list() { calls++; return release.promise } }
  const { run } = gate(t, {}, { provider })
  for (let i = 0; i < 40; i++) {
    const ac = new AbortController()
    const step = run('deep work', ac.signal)
    await new Promise(resolve => setImmediate(resolve))
    ac.abort()
    assert.deepEqual(await step, enter())
  }
  release.resolve(available)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(calls > 0 && calls < 40)
  assert.equal((await run('deep work')).messages.length, 1)
})

test('current timeout records only an enum and aborts the model', async t => {
  let signal
  const llm = { async *stream(options) {
    signal = options.signal
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    yield { type: 'text-delta', text: 'writing' }
  } }
  const { run, events } = gate(t, { classifier: 'llm', classifierTimeoutMs: 50 }, { llm })
  assert.deepEqual(await run('hello'), enter())
  assert.ok(signal.aborted)
  assert.deepEqual(events, [['weir/intent-classify', { mode: 'llm', hit: null, fallback: 'timeout' }]])
})
