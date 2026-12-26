import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClientChunk } from './helpers/load-client-chunk.js'

const { exports: model } = await loadClientChunk('lib/client.status-model.js')
const translate = (key, params = {}) => model.en[key].replace(/\{(\w+)\}/g, (_, k) => params[k])
const flush = () => new Promise(resolve => setImmediate(resolve))
const jsx = (type, props, key) => ({ type, props, key })
let hooks
const requireStub = name => {
  if (name === 'react') return {
    useState: init => [hooks.shift?.() ?? init, () => {}], useMemo: build => build(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx }
  if (name === 'react-dom') return { createPortal: (content, target) => ({ content, target }) }
  throw new Error(`unexpected require ${name}`)
}
const { exports: view } = await loadClientChunk('lib/client.status-view.js', requireStub)
const { exports: ui } = await loadClientChunk('lib/client.weir-ui.js', requireStub)

function browser() {
  const document = new EventTarget()
  const window = new EventTarget()
  document.defaultView = window
  return { document,
    setHidden(hidden) { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')) },
  }
}

test('panel and warning share one request, pause and recover without idle polling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const env = browser(), requests = []
  const reader = view.createStatusReader({ model, document: env.document, fetchView: (id, signal) => new Promise(resolve => requests.push({resolve, signal})) })
  const store = reader.acquire('root', 'weir')
  const off = store.subscribe(() => {}, false), close = store.subscribe(() => {})
  await flush()
  store.refresh(); store.refresh(); await flush()
  assert.equal(requests.length, 1)
  const root = { sessionId: 'root', presetId: 'weir', isWeir: true, phase: 'idle', children: [], blockedChildrenCount: 0 }
  requests[0].resolve(root); await flush()
  requests[1].resolve({ ...root, sessionId: 'other' }); await flush()
  assert.equal(store.getSnapshot().snapshot, null)
  t.mock.timers.tick(60000); await flush()
  assert.equal(requests.length, 2)
  env.setHidden(true); env.setHidden(false); await flush()
  requests[2].resolve({ ...root, phase: 'running', episode: { elapsedMs: 1000 } }); await flush()
  assert.equal(store.getSnapshot().stale, false)
  t.mock.timers.tick(1000); await flush()
  assert.equal(store.getSnapshot().now, 61000)
  assert.equal(requests.length, 3)
  t.mock.timers.tick(1000); await flush()
  requests[3].resolve({ ...root, phase: 'running', episode: { elapsedMs: 1500 } }); await flush()
  assert.equal(store.getSnapshot().snapshot.episode.elapsedMs, 3000)
  close(); t.mock.timers.tick(2000); await flush()
  assert.equal(store.getSnapshot().now, 62000)
  env.setHidden(true); assert.equal(requests[4].signal.aborted, true)
  t.mock.timers.tick(5000); await flush(); assert.equal(requests.length, 5)
  off(); requests[4].resolve(root); await flush()
  assert.equal(reader.get('root'), undefined)
})

test('sidebar batches mounted rows, dedupes hover seats and throttles native projection refresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const env = browser()
  const batches = [], refreshed = []
  const sidebar = view.createSidebarReader({ document: env.document,
    async fetchSidebar(ids) {
      batches.push(ids)
      return Object.fromEntries(ids.map(id => [id, { isWeir: id !== 'other', phase: id === 'review' ? 'needs_adjudication' : 'waiting_children', activeChildrenCount: 1, elapsedMs: 15000, retrying: id === 'wait' }]))
    },
    refreshProjections: id => refreshed.push(id),
  })
  for (const id of ['wait', 'review', 'other', 'wait']) t.after(sidebar.subscribe(id, () => {}))
  assert.deepEqual(batches, [])
  t.mock.timers.tick(40)
  await flush()
  assert.deepEqual(batches, [['wait', 'review', 'other']])
  assert.deepEqual(refreshed, ['wait'])
  hooks = {}
  const props = { sidebar, sessionId: 'wait', model, t: translate }
  assert.equal(view.WeirSidebarRowTrailing(props).props.title, 'Auto-retrying')
  assert.deepEqual(view.WeirSidebarRowHover(props).props.children.slice(1), ['Auto-retrying', '1 active', '15s'])
  assert.equal(view.WeirSidebarRowTrailing({ ...props, sessionId: 'review' }).props.title, 'Needs review')
  assert.equal(view.WeirSidebarRowTrailing({ ...props, sessionId: 'other' }), null)
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(batches.length, 2)
  assert.deepEqual(refreshed, ['wait'])
  env.setHidden(true)
  t.mock.timers.tick(10000)
  await flush()
  assert.equal(batches.length, 2)
  env.setHidden(false)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(batches.length, 3)
  assert.deepEqual(refreshed, ['wait', 'wait'])
})

test('sidebar splits above the endpoint cap and backs off a failed initial batch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const env = browser()
  const calls = []
  const sidebar = view.createSidebarReader({ document: env.document,
    async fetchSidebar(ids) { calls.push(ids); if (calls.length === 1) throw Error('offline'); return {} },
  })
  for (let n = 0; n < 101; n++) t.after(sidebar.subscribe(`id-${n}`, () => {}))
  t.mock.timers.tick(40)
  await flush()
  t.mock.timers.tick(50)
  await flush()
  assert.deepEqual(calls.map(ids => ids.length), [100])
  t.mock.timers.tick(2000)
  await flush()
  assert.deepEqual(calls.map(ids => ids.length), [100, 100, 1])
  assert.deepEqual(calls[2], ['id-100'])
})

test('run details explain holds and masking; supervision excludes native roster', () => {
  const render = snapshot => { hooks = [true, true]; return view.Orchestration({ snapshot, ui, model, t: translate, childAction: id => id && (() => {}) }).filter(Boolean) }
  assert.deepEqual(render({ phase: 'idle' }), [])
  const telemetry = { context: { masking: { maskedCount: 5, totalReclaimedTokens: 18400 } }, todos: { completed: 3, total: 5 } }
  assert.match(JSON.stringify(render({ phase: 'idle', telemetry })), /5 masked · ~18.4k/)
  telemetry.todoDriver = { enabled: true, source: 'todo', state: 'paused', reason: 'internal_code' }
  assert.doesNotMatch(JSON.stringify(render({ phase: 'needs_adjudication', telemetry })), /internal_code/)
  const rows = render({ phase: 'waiting_children', notifyGate: { awaitingChildren: true }, telemetry, children: [
    { childId: 'native', status: 'running' }, { childId: 'retry', group: 'lane:x', status: 'retrying', retries: 2 }, { jobId: 'job', status: 'blocked', summary: 'long'.repeat(100) }] })
  assert.match(JSON.stringify(rows), /Completion notice waits/)
  assert.equal(rows.at(-1).props.label, 'Tasks · 3/5')
  const members = rows.filter(r => r.props.kind === 'member')
  assert.equal(members.length, 2); assert.equal(members[0].props.action, undefined)
  assert.equal(members[1].props.warning, false); assert.match(members[1].props.detail, /lane:x.*Retry 2/)
  assert.match(render({ phase: 'needs_adjudication', telemetry: { context: { compactionState: 'pending' } } })[0].props.label, /compaction/)
})

test('malformed facts for the same identity cannot clear a known blocker', async t => {
  const valid = { sessionId: 's', presetId: 'weir', isWeir: true, phase: 'waiting_user', blockedChildrenCount: 1,
    children: [{ childId: 'worker', status: 'blocked' }] }
  let raw = valid
  const reader = view.createStatusReader({ document: browser().document, model, fetchView: async () => raw })
  const store = reader.acquire('s', 'weir')
  t.after(store.subscribe(() => {}, false))
  await flush()
  for (const patch of [{ phase: 'invalid' }, { children: [] }, { children: [null] }]) {
    raw = { ...valid, ...patch }
    store.refresh(); await flush()
    assert.equal(store.getSnapshot().stale, true)
    assert.equal(store.getSnapshot().snapshot, valid)
  }
  raw = { ...valid, presetId: 'weir-creative' }
  const switched = reader.acquire('s', 'weir-creative')
  assert.equal(switched.getSnapshot().snapshot, null)
  t.after(switched.subscribe(() => {}, false))
  await flush()
  assert.equal(switched.getSnapshot().snapshot, raw)
})

test('Timeline details never borrow Todo counts or stale retry times', () => {
  for (const locale of ['en', 'zh']) {
    const t = (key, params = {}) => model[locale][key].replace(/\{(\w+)\}/g, (_, k) => params[k])
    const render = (state, reason, stale = false) => {
      hooks = [true]
      const todoDriver = { enabled: true, source: 'timeline', state, reason, retryAt: 2100000000000, retryCount: 1 }
      const snapshot = { phase: 'needs_adjudication', telemetry: { mode: { label: 'obsolete' }, todoDriver, todos: { completed: 1, total: 5 } } }
      return JSON.stringify(view.Orchestration({ snapshot, ui, model, t, stale }))
    }
    assert.doesNotMatch(render('waiting', 'mode'), /obsolete|Mode restriction|模式限制/)
    assert.match(render('waiting', 'plan'), /Plan mode|计划模式/)
    const retry = render('retrying', 'provider')
    assert.match(retry, /Timeline.*(Retries sent: 1|已投递重试 1 次).*(Next retry|下次重试)/)
    assert.doesNotMatch(retry, /1\/5|progressbar/)
    assert.match(render('waiting', 'children'), /Waiting.*Subagents|等待中.*子代理/)
    assert.match(render('stalled', 'progress'), /stalled.*No new progress|停滞.*无新进展/)
    assert.match(render('paused', 'pause'), /paused|已暂停/)
    assert.doesNotMatch(render('paused', 'pause'), /Next retry|下次重试|Provider error|供应商错误/)
    assert.doesNotMatch(render('retrying', 'provider', true), /Timeline|Next retry|下次重试/)
    assert.equal(model.taskSummary({ state: 'idle', enabled: true }, t), null)
  }
})

for (const [locale, quiet, user] of [
  ['en', 'Notification quiet period', 'Waiting for your response'],
  ['zh', '通知静默期', '等待你的确认或回复'],
]) {
  test(`notification quiet period does not imply task completion (${locale})`, () => {
    const t = key => model[locale][key]
    const render = (phase, state, gate = {}, stale = false) => {
      hooks = [true]
      const telemetry = state && { todoDriver: { source: 'timeline', state, enabled: true } }
      const snapshot = { phase, telemetry, notifyGate: { settling: true, ...gate } }
      return JSON.stringify(view.Orchestration({ snapshot, ui, model, t, stale }))
    }
    for (const state of ['retrying', 'paused', 'failed', 'blocked', 'stalled', 'review', 'waiting', 'unknown']) {
      const rows = render(state === 'failed' ? 'error_stopped' : 'needs_adjudication', state)
      assert.doesNotMatch(rows, /Confirming completion|正在确认已完成/)
      assert.ok(rows.includes(quiet))
    }
    assert.doesNotMatch(render('idle', undefined, {}, true), /Confirming completion|正在确认已完成/)
    assert.ok(render('idle', 'done').includes(quiet))
    const interaction = render('waiting_user', 'waiting', { waitingUser: true })
    assert.ok(interaction.includes(user) && !interaction.includes(quiet))
  })
}

test('confirmed cold sessions show an inactive root without inventing supervision or live leases', async t => {
  for (const preset of ['weir', 'weir-creative']) {
    let raw = { sessionId: 's', presetId: preset, isWeir: true, phase: 'idle', live: false, rootStatus: 'cold',
      children: null, activeChildrenCount: null, blockedChildrenCount: null, telemetry: { blackboard: null, worktree: null } }
    const reader = view.createStatusReader({ model, document: browser().document, fetchView: async () => raw })
    const store = reader.acquire('s', preset)
    t.after(store.subscribe(() => {})); await flush()
    const render = () => view.SessionSurface({ sessionId: 's', preset, reader, model, ui, t: translate, tabAction: name => () => name })
    const panel = render()
    assert.ok(panel)
    const [run, lane, board, lease] = panel.props.children
    hooks = []
    assert.match(run.type(run.props)[0].props.label, /Not running/)
    assert.equal(lease.props.live, false)
    assert.equal(board.props.label, 'Blackboard · Unknown')
    assert.equal(lane.props.render(null).props.action(), 'weir-worktrees')
    raw = { ...raw, live: true }; store.refresh(); await flush()
    assert.equal(store.getSnapshot().stale, true)
    raw = { ...raw, presetId: null }; store.refresh(); await flush()
    assert.equal(render(), null)
  }
})

test('a failed lane detail keeps verified counts, root and board independently refreshable', async t => {
  let raw = { sessionId: 's', presetId: 'weir', isWeir: true, live: true, phase: 'running', children: [], blockedChildrenCount: 0,
    telemetry: { blackboard: null, worktree: { enabled: true, activeCount: 0, dirtyCount: 0, landableCount: 0 } } }
  const reader = view.createStatusReader({ model, document: browser().document, fetchView: async () => raw })
  t.after(reader.acquire('s', 'weir').subscribe(() => {})); await flush()
  const render = () => view.SessionSurface({ sessionId: 's', preset: 'weir', reader, model, ui, t: translate, tabAction: name => () => name }).props.children
  const [run, lanes, board,, refresh] = render()
  hooks = []
  assert.match(run.type(run.props)[0].props.label, /Running/)
  assert.match(lanes.props.render(null).props.detail, /0 active lanes.*Loading/)
  assert.match(lanes.props.render({ error: true }).props.detail, /0 active lanes.*Unavailable/)
  assert.equal(board.props.action(), 'weir-blackboard')
  assert.match(board.props.label, /Unknown/)
  raw = { ...raw, telemetry: { blackboard: { entryCount: 7 }, worktree: null } }
  const button = refresh.type(refresh.props).props.children[0]
  assert.equal(button.type, 'button'); button.props.onClick(); await flush()
  assert.match(render()[2].props.label, /7 entries/)
  assert.equal(render()[1].props.render({ error: true }).props.detail, 'Unavailable')
})

test('the panel shell can retry an offline first read without showing unverified session data', async t => {
  let online = false
  const reader = view.createStatusReader({ document: browser().document, model, fetchView: async () => {
    if (!online) throw Error('offline')
    return { sessionId: 's', presetId: 'weir', isWeir: true, phase: 'idle', children: [], blockedChildrenCount: 0 }
  } })
  t.after(reader.acquire('s', 'weir').subscribe(() => {}))
  const render = warning => view.SessionSurface({ sessionId: 's', preset: 'weir', reader, model, ui, t: translate,
    warning, showReadState: true, tabAction: () => undefined })
  assert.match(JSON.stringify(render()), /Loading/)
  await flush()
  assert.equal(render(true), null)
  const offline = render()
  assert.equal(offline.props.role, 'status')
  assert.doesNotMatch(JSON.stringify(offline), /Blackboard|Worktree|data-weir-session/)
  online = true
  offline.props.children.props.action(); await flush()
  assert.equal(render().props['data-weir-session'], 's')
})

test('switching presets retires the prior observer before its late running response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = []
  const reader = view.createStatusReader({ model, document: browser().document,
    fetchView: (_, signal) => new Promise(resolve => calls.push({ signal, resolve })) })
  const old = reader.acquire('s', 'weir')
  t.after(old.subscribe(() => {})); await flush()
  const current = reader.acquire('s', 'weir-creative')
  t.after(current.subscribe(() => {})); await flush()
  const value = { sessionId: 's', isWeir: true, children: [], blockedChildrenCount: 0 }
  calls[1].resolve({ ...value, phase: 'idle', presetId: 'weir-creative' })
  calls[0].resolve({ ...value, phase: 'running', presetId: 'weir' }); await flush()
  t.mock.timers.tick(2500); await flush()
  assert.equal(calls.length, 2)
  assert.equal(old.getSnapshot().snapshot, null)
  assert.equal(current.getSnapshot().snapshot.phase, 'idle')
})
