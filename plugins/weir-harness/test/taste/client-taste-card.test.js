import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TasteBroker } from '../../src/taste/broker.js'
import { createTasteRemoteService } from '../../src/taste/remote.js'
import { loadClientChunk } from '../helpers/load-client-chunk.js'
import { makeReactRuntime, textOf } from '../helpers/react-test-helpers.js'

const node = (elementType, props, key) => ({ elementType, props: props ?? {}, key })
const load = async (url, scope) => (await loadClientChunk(`lib/client.${url}.js`, scope)).exports

const SAMPLE_QUESTIONS = [
  {
    id: 'q1',
    question: 'Should we replace the old field directly or keep a compatibility shim?',
    options: [
      { label: 'Replace directly', description: 'Drop legacy field cleanly' },
      { label: 'Keep shim', description: 'Maintain dual path' },
    ],
  },
  {
    id: 'q2',
    question: 'Which checks should run?',
    multiSelect: true,
    options: [
      { label: 'Unit tests' },
      { label: 'Type check' },
    ],
  },
  {
    id: 'q3',
    question: 'Any extra note?',
  },
]

const SAMPLE_PROPOSED = [
  { id: 'q1', selected: ['Replace directly'] },
  { id: 'q2', selected: ['Unit tests', 'Type check'] },
  { id: 'q3', selected: [], custom: 'Keep commits atomic' },
]

async function mountCard(t, { language = 'zh', sessionId = 'root-1', callId = 'call-1', settledSeq, intercept } = {}) {
  const previousWindow = globalThis.window
  const runtimes = new Map()
  let runtime
  const model = await load('taste-model')
  const requireStub = name => {
    if (name === 'react') return new Proxy({}, { get: (_, key) => (...args) => runtime.react[key](...args) })
    if (name === 'react/jsx-runtime') return { jsx: node, jsxs: node }
    throw new Error(`Unexpected require: ${name}`)
  }
  const ui = await load('weir-ui', requireStub)
  const chunk = await load('taste-card', requireStub)
  assert.equal(chunk.CARD_KIND, 'weir-taste-card')

  const home = mkdtempSync(join(tmpdir(), 'weir-taste-card-'))
  const steered = []
  const liveAgent = {
    status: 'running',
    session: { header: { id: sessionId, cwd: home } },
    steer: async msg => { steered.push(msg) },
    followup: async msg => { steered.push(msg) },
  }
  const broker = new TasteBroker({
    profileContext: { home, name: 'test' },
    agents: { get: id => id === sessionId ? liveAgent : null },
  })
  const pendingRpc = new Set()
  const service = createTasteRemoteService({ broker: () => broker })
  const calls = []
  const openedEntries = []
  const refreshes = []
  const connection = {
    rpc: {
      async call(path, method, envelope, signal) {
        assert.equal(path, '/api')
        const name = method.replace(/^weirTaste\//, '')
        const args = envelope.args.args
        calls.push({ name, args, signal })
        const response = intercept?.(name, args)
        if (response) return response
        const request = service[name](args, signal)
        if (name !== 'waitForCase') pendingRpc.add(request)
        try { return { ok: true, value: await request } } finally { pendingRpc.delete(request) }
      },
    },
  }
  const props = {
    sessionId,
    callId,
    settledSeq,
    refreshKey: settledSeq,
    model,
    ui,
    connection,
    refreshPending: () => refreshes.push(true),
    openTastePanel: entryId => openedEntries.push(entryId),
    t: (key, values = {}) => {
      const text = model.dictionaries[language][key]
      assert.ok(text, `Missing ${language} string: ${key}`)
      return text.replace(/\{(\w+)\}/g, (_, k) => String(values[k]))
    },
  }

  let tree
  const render = (nextProps = {}) => {
    Object.assign(props, nextProps)
    const mounted = new Set()
    const expand = (element, path) => {
      if (Array.isArray(element)) return element.map((child, i) => expand(child, `${path}.${child?.key ?? i}`))
      if (!element || typeof element !== 'object') return element
      const { elementType, props: elProps } = element
      if (typeof elementType === 'function') {
        const key = `${path}/${elementType.name}`
        let record = runtimes.get(key)
        if (!record) {
          const instance = makeReactRuntime()
          const { react } = instance
          react.useCallback = (fn, deps) => {
            const memo = react.useRef(null)
            if (!memo.current || deps.some((dep, i) => !Object.is(dep, memo.current.deps[i]))) memo.current = { fn, deps }
            return memo.current.fn
          }
          react.useMemo = (fn, deps) => {
            const memo = react.useRef(null)
            if (!memo.current || deps.some((dep, i) => !Object.is(dep, memo.current.deps[i]))) memo.current = { value: fn(), deps }
            return memo.current.value
          }
          const originalId = react.useId
          const prefix = runtimes.size
          react.useId = () => `${prefix}-${originalId()}`
          record = instance
          runtimes.set(key, record)
        }
        mounted.add(key)
        runtime = record
        runtime.begin()
        return expand(elementType(elProps), key)
      }
      return { ...elProps, type: elementType, children: expand(elProps.children, path) }
    }
    tree = expand(node(chunk.TasteGraceCard, props), 'root')
    for (const [key, state] of runtimes) {
      if (mounted.has(key)) state.effects()
      else { state.unmount(); runtimes.delete(key) }
    }
    return tree
  }

  const settle = async (nextProps) => {
    render(nextProps)
    await new Promise(resolve => setImmediate(resolve))
    await Promise.all([...pendingRpc])
    await new Promise(resolve => setImmediate(resolve))
    render()
    await new Promise(resolve => setImmediate(resolve))
    await Promise.all([...pendingRpc])
    await new Promise(resolve => setImmediate(resolve))
    return render()
  }

  const descendants = (match, el) => Array.isArray(el)
    ? el.flatMap(item => descendants(match, item))
    : el && typeof el === 'object'
      ? [...(match(el) ? [el] : []), ...descendants(match, el.children)]
      : []
  const findAll = (match, root = tree) => descendants(match, root)

  const findAction = action => findAll(n => n['data-action'] === action)[0]

  const cleanup = () => { for (const state of runtimes.values()) state.unmount(); runtimes.clear() }
  t.after(async () => {
    cleanup()
    globalThis.window = previousWindow
    await broker.close()
    rmSync(home, { recursive: true, force: true })
  })

  return { broker, calls, openedEntries, refreshes, steered, render, settle, findAll, findAction, cleanup }
}

test('grace_countdown renders progressbar, two prominent buttons, no raw IDs, and Apply now settles Host immediately', async t => {
  const h = await mountCard(t, { language: 'zh' })
  const pref = await h.broker.entries.create({
    when: 'When refactoring pre-1.0 internals',
    prefer: 'Replace old fields directly',
    over: 'Keep compatibility shims',
    because: 'Single code path stays clean',
    status: 'active',
  })

  const flight = h.broker.graceCoordinator.startGrace({
    rootSessionId: 'root-1',
    callId: 'call-1',
    questions: SAMPLE_QUESTIONS,
    proposedAnswers: SAMPLE_PROPOSED,
    rationale: '按你的偏好，迭代期直接硬替换旧字段。',
    citedEntryIds: [pref.entryId],
    citedEntries: [pref],
    minMs: 5000,
    maxMs: 9000,
  })

  let tree = await h.settle()
  assert.equal(tree['data-taste-card-state'], 'grace_countdown')
  assert.equal(tree['data-call-id'], 'call-1')
  const visible = textOf(tree)
  assert.match(visible, /已按你的偏好拟定回答/)
  assert.match(visible, /Replace directly/)
  assert.match(visible, /按你的偏好，迭代期直接硬替换旧字段/)
  assert.match(visible, /Replace old fields directly/)
  assert.equal(visible.includes(pref.entryId), false, 'must not leak raw entry UUID in visible text')

  // Progressbar + two prominent md buttons
  const bar = h.findAll(n => n.role === 'progressbar')[0]
  assert.ok(bar, 'countdown progressbar must be present')
  const applyBtn = h.findAction('apply-now')
  const holdBtn = h.findAction('hold')
  assert.ok(applyBtn && holdBtn, 'both Apply now and Stop buttons must be visible')
  assert.equal(applyBtn['data-size'], 'md')
  assert.equal(holdBtn['data-size'], 'md')
  assert.equal(applyBtn['data-variant'], 'primary')
  assert.match(textOf(applyBtn), /立即应用 \(\d+s\)/)
  assert.equal(textOf(holdBtn), '停下，由我决定')

  // Clicking cited preference chip opens Taste panel with entryId
  const chip = h.findAll(n => n['data-cited-entry'] === 'true')[0]
  chip.onClick()
  assert.deepEqual(h.openedEntries, [pref.entryId])

  // Clicking Apply now settles the Host flight immediately
  await applyBtn.onClick()
  const settled = await flight
  assert.deepEqual(settled.answers, SAMPLE_PROPOSED)
  tree = await h.settle()
  assert.equal(tree['data-taste-card-state'], 'applied')
  assert.match(textOf(tree), /已按你的偏好自动回答/)
})

test('Stop — let me decide holds card indefinitely, prefills editable form, and Submit decision settles edited answers', async t => {
  const h = await mountCard(t, { language: 'en' })
  const pref = await h.broker.entries.create({
    when: 'When refactoring pre-1.0 internals',
    prefer: 'Replace old fields directly',
    over: 'Keep compatibility shims',
    because: 'Single code path stays clean',
    status: 'active',
  })

  const flight = h.broker.graceCoordinator.startGrace({
    rootSessionId: 'root-1',
    callId: 'call-1',
    questions: SAMPLE_QUESTIONS,
    proposedAnswers: SAMPLE_PROPOSED,
    rationale: 'Matches your direct-replacement preference.',
    citedEntryIds: [pref.entryId],
    citedEntries: [pref],
    minMs: 6000,
    maxMs: 8000,
  })

  t.mock.timers.enable({ apis: ['setTimeout'] })
  await h.settle()
  await h.findAction('hold').onClick()
  let tree = await h.settle()
  assert.equal(tree['data-taste-card-state'], 'held')
  assert.equal(h.findAll(n => n.role === 'progressbar').length, 0, 'held card has no countdown bar')
  assert.match(textOf(tree), /Countdown permanently stopped/)

  // Prefilled inputs reflect proposedAnswers
  const q1Radio = h.findAll(n => n.type === 'input' && n['data-question-id'] === 'q1' && n.value === 'Replace directly')[0]
  assert.equal(q1Radio.checked, true)
  const q1Alt = h.findAll(n => n.type === 'input' && n['data-question-id'] === 'q1' && n.value === 'Keep shim')[0]
  q1Alt.onChange({ target: { checked: true } })
  h.render()

  // Uncheck one multi-select item on q2
  const q2TypeCheck = h.findAll(n => n.type === 'input' && n['data-question-id'] === 'q2' && n.value === 'Type check')[0]
  assert.equal(q2TypeCheck.checked, true)
  q2TypeCheck.onChange({ target: { checked: false } })
  h.render()

  // Edit free-text q3
  const q3Text = h.findAll(n => n.type === 'textarea' && n['data-question-id'] === 'q3')[0]
  assert.equal(q3Text.value, 'Keep commits atomic')
  q3Text.onChange({ target: { value: 'Ship shim for one release' } })
  h.render()

  // Toggle updateTaste checkbox
  const updateBox = h.findAll(n => n.type === 'input' && n['data-field'] === 'update-taste')[0]
  updateBox.onChange({ target: { checked: true } })
  h.render()

  // A fresh observation may span many RPCs without resetting form state.
  const watermark = h.calls.at(-1).args.afterUpdatedAt
  assert.ok(watermark > 0)
  for (let i = 0; i < 3; i++) {
    const count = h.calls.length
    t.mock.timers.tick(4000)
    await h.settle()
    t.mock.timers.tick(50)
    tree = await h.settle()
    assert.equal(tree?.['data-taste-card-state'], 'held')
    assert.equal(h.calls.length, count + 1)
    assert.equal(h.calls.at(-1).args.afterUpdatedAt, watermark)
    assert.equal(h.broker.graceCoordinator.caseWaiters.size, 1)
    assert.equal(h.findAll(n => n.type === 'textarea' && n['data-question-id'] === 'q3')[0].value, 'Ship shim for one release')
  }
  t.mock.timers.reset()

  // Submit edited decision
  const form = h.findAll(n => n['data-taste-held-form'] === 'true')[0]
  await form.onSubmit({ preventDefault() {} })
  const settled = await flight
  assert.deepEqual(settled.answers, [
    { id: 'q1', selected: ['Keep shim'] },
    { id: 'q2', selected: ['Unit tests'] },
    { id: 'q3', selected: [], custom: 'Ship shim for one release' },
  ])
  tree = await h.settle()
  assert.equal(tree['data-taste-card-state'], 'applied')
  assert.match(textOf(tree), /Edited by you/)
})

test('Host expiry transitions card via waitForCase, and applied card supports promoteTrial and post-apply correction', async t => {
  const h = await mountCard(t, { language: 'zh' })
  const trialPref = await h.broker.entries.create({
    when: 'When naming branches',
    prefer: 'Use short kebab-case names',
    over: 'Include ticket prefixes',
    because: 'Easier to type',
    status: 'trial',
  })

  // Mount card BEFORE Host creates the case (unsettled tool call attaches waitForCase)
  let tree = await h.settle()
  assert.equal(tree, null)
  assert.ok(h.calls.some(c => c.name === 'waitForCase'))

  // Start a very short countdown so Host timer expires naturally
  const flight = h.broker.graceCoordinator.startGrace({
    rootSessionId: 'root-1',
    callId: 'call-1',
    questions: [SAMPLE_QUESTIONS[0]],
    proposedAnswers: [SAMPLE_PROPOSED[0]],
    rationale: '按你的试运行偏好选择直接替换。',
    citedEntryIds: [trialPref.entryId],
    citedEntries: [trialPref],
    minMs: 30,
    maxMs: 40,
  })

  await flight
  await new Promise(resolve => setTimeout(resolve, 40))
  tree = await h.settle()
  assert.equal(tree['data-taste-card-state'], 'applied')

  // Trial preference cited => shows both Looks right and Approve & promote trial
  const promoteBtn = h.findAction('acknowledge-promote')
  assert.ok(promoteBtn, 'promote-trial button should appear when a trial preference was cited')
  await promoteBtn.onClick()
  tree = await h.settle()
  assert.equal((await h.broker.entries.get(trialPref.entryId)).status, 'active')
  assert.match(textOf(tree), /已认可/)

  // Post-apply correction delivers steer to live agent and updates card state
  h.findAction('open-correct').onClick()
  h.render()
  const noteInput = h.findAll(n => n['data-draft'] === 'correction-note')[0]
  noteInput.onChange({ target: { value: '这次请保留兼容层一天' } })
  h.render()
  await h.findAction('submit-correct').onClick()
  tree = await h.settle()
  assert.match(textOf(tree), /已纠正/)
  assert.match(textOf(tree), /纠偏已发送到当前会话/)
  assert.equal(h.steered.length, 1)
})

test('un-intercepted settled ask_user_question renders null without attaching waitForCase; unmount aborts waiter cleanly', async t => {
  const hSettled = await mountCard(t, { language: 'en', callId: 'call-native', settledSeq: 12 })
  const settledTree = await hSettled.settle()
  assert.equal(settledTree, null)
  assert.equal(hSettled.calls.some(c => c.name === 'waitForCase'), false)

  // Unsettled call attaches a waiter; unmount aborts it cleanly
  const hWait = await mountCard(t, { language: 'en', callId: 'call-pending' })
  await hWait.settle()
  assert.equal(hWait.broker.graceCoordinator.caseWaiters.size, 1)
  hWait.cleanup()
  assert.equal(hWait.broker.graceCoordinator.caseWaiters.size, 0)
})

test('cancelled receipt renders read-only without action buttons', async t => {
  const h = await mountCard(t, { language: 'en', callId: 'call-cancel' })
  const ac = new AbortController()
  const flight = h.broker.graceCoordinator.startGrace({
    rootSessionId: 'root-1',
    callId: 'call-cancel',
    questions: [SAMPLE_QUESTIONS[0]],
    proposedAnswers: [SAMPLE_PROPOSED[0]],
    rationale: 'Direct replacement.',
    citedEntryIds: [],
    citedEntries: [],
    signal: ac.signal,
    minMs: 5000,
    maxMs: 8000,
  })
  await h.broker.waitForCase({ sessionId: 'root-1', callId: 'call-cancel' }, AbortSignal.timeout(2000))
  await h.settle()
  ac.abort()
  await assert.rejects(flight, { name: 'AbortError' })
  const tree = await h.settle()
  assert.equal(tree['data-taste-card-state'], 'cancelled')
  assert.equal(h.findAction('apply-now'), undefined)
  assert.equal(h.findAction('hold'), undefined)
  assert.equal(h.findAction('acknowledge'), undefined)
})

test('pre-case observer backs off across locked API responses, renews and stops on close', async t => {
  let locked = true
  const h = await mountCard(t, { intercept: () => locked && { ok: false, error: { code: 503 } } })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await h.settle()
  for (const delay of [250, 500, 1000, 2000, 4000, 4000]) {
    const count = h.calls.length
    t.mock.timers.tick(delay - 1)
    await h.settle()
    assert.equal(h.calls.length, count)
    t.mock.timers.tick(1)
    await h.settle()
    assert.equal(h.calls.length, count + 1)
  }
  locked = false
  t.mock.timers.tick(4000)
  await h.settle()
  const coordinator = h.broker.graceCoordinator
  assert.equal(coordinator.caseWaiters.size, 1)
  t.mock.timers.tick(4000)
  await h.settle()
  assert.equal(coordinator.caseWaiters.size, 0)
  locked = true
  t.mock.timers.tick(50)
  await h.settle()
  locked = false
  t.mock.timers.tick(250)
  await h.settle()
  assert.equal(h.calls.at(-1).args.afterUpdatedAt, -1)
  assert.equal(coordinator.caseWaiters.size, 1)
  await coordinator.close()
  const count = h.calls.length
  await h.settle()
  t.mock.timers.tick(10000)
  await h.settle()
  assert.equal(h.calls.length, count)
  assert.equal(coordinator.caseWaiters.size, 0)
})

test('late action cannot overwrite a newer terminal observation or restart its wait', async t => {
  const hold = Promise.withResolvers()
  const wait = Promise.withResolvers()
  const receipt = value => ({ ok: true, value: { ok: true, value } })
  const card = { caseId: 'card', state: 'grace_countdown', updatedAt: 1 }
  const h = await mountCard(t, { intercept: name => ({
    caseForCall: receipt(card), holdCase: hold.promise, waitForCase: wait.promise,
  })[name] })
  await h.settle()
  const action = h.findAction('hold').onClick()
  wait.resolve(receipt({ ...card, state: 'cancelled', updatedAt: 3 }))
  await h.settle()
  hold.resolve(receipt({ ...card, state: 'held', updatedAt: 2 }))
  await action
  assert.equal((await h.settle())['data-taste-card-state'], 'cancelled')
  assert.deepEqual(h.calls.map(c => c.name), ['caseForCall', 'waitForCase', 'holdCase'])
})

test('changing calls cancels backoff and unmount stops retries', async t => {
  const h = await mountCard(t, { intercept: () => Promise.reject(new Error('locked')) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await h.settle()
  await h.settle({ callId: 'replacement' })
  t.mock.timers.tick(250)
  await h.settle()
  h.cleanup()
  t.mock.timers.tick(10000)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(h.calls.map(c => c.args.callId), ['call-1', 'replacement', 'replacement'])
})
