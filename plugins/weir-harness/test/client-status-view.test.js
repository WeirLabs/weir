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
    useId: () => hooks.id,
    useRef: () => ({ current: hooks.ref }),
    useMemo: build => build(),
    useEffect: effect => hooks.effects?.push(effect),
    useLayoutEffect: effect => hooks.layout.push(effect),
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
  const observed = new Set()
  const visualViewport = Object.assign(new EventTarget(), { width: 290, height: 400, offsetLeft: 4, offsetTop: 20 })
  Object.assign(window, { visualViewport, ResizeObserver: class {
    observe(node) { observed.add(node) }
    disconnect() { observed.clear() }
  } })
  Object.assign(document, { hidden: false, body: {}, defaultView: window })
  return {
    document, observed,
    trigger: (surface) => ({
      ownerDocument: document, isConnected: true, focusCalls: 0,
      getBoundingClientRect: () => ({ top: surface === 'dock' ? 342 : 65, bottom: surface === 'dock' ? 370 : 89, left: 12, right: 285 }),
      focus() { this.focusCalls++ },
    }),
    panel: { focusCalls: 0, scrollHeight: 180, style: {}, focus() { this.focusCalls++ }, contains: () => false },
    setHidden(hidden) { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')) },
  }
}

function mountReader(t, state, read = async response => response) {
  const env = browser()
  const calls = []
  let response = state, refreshSession
  const settings = new Set()
  const reader = view.createStatusReader({
    model, document: env.document,
    settingsBus: { subscribe(callback) { settings.add(callback); return () => settings.delete(callback) } },
    subscribeSession(_id, refresh) { refreshSession = refresh; return () => { refreshSession = undefined } },
    async fetchView(sessionId, signal) { calls.push({ sessionId, signal }); return { ...await read(response), sessionId } },
  })
  const unsubscribe = reader.acquire('root').subscribe(() => {})
  t.after(unsubscribe)
  const render = (surface, navigation = {}) => {
    hooks = { id: surface }
    const wrapper = view[surface === 'pill' ? 'WeirStatusPill' : 'WeirStatusDockBar']({ sessionId: 'root', model, reader, t: translate, ui, ...navigation })
    return wrapper.type(wrapper.props)
  }
  return { ...env, reader, calls, render, settings, unsubscribe,
    setResponse(next) { response = next },
    notifySave() { for (const refresh of settings) refresh() },
    notifySession() { refreshSession() },
  }
}
const waiting = { isWeir: true, phase: 'waiting_children', episode: { elapsedMs: 125000 }, activeChildrenCount: 1, notifyGate: { awaitingChildren: true } }
const button = tree => tree?.props.children[0]
const popover = tree => tree?.props.children[1]

function mountPopover(node, panel) {
  hooks = { ref: panel, layout: [] }
  const portal = node.type(node.props)
  const teardown = hooks.layout.map(effect => effect())
  return { portal, cleanup: () => teardown.forEach(dispose => dispose?.()) }
}

function collect(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => collect(child, predicate))
  if (!node || typeof node !== 'object') return []
  return [...(predicate(node) ? [node] : []), ...collect(node.props?.children, predicate)]
}

test('non-Weir suppresses pill, dock, popover and both sidebar views', async t => {
  const env = mountReader(t, { isWeir: false, phase: 'running' })
  await flush()
  assert.equal(env.render('pill'), null)
  assert.equal(env.render('dock'), null)
  hooks = { layout: [] }
  assert.equal(view.WeirStatusPopover({ anchor: env.trigger('pill'), snapshot: { isWeir: false } }), null)
  const props = { sessionId: 'root', model, t: translate, sidebar: { getSnapshot: () => ({ isWeir: false, phase: 'waiting_children', retrying: true }) } }
  assert.equal(view.WeirSidebarRowTrailing(props), null)
  assert.equal(view.WeirSidebarRowHover(props), null)
})

test('pill opens a clamped body portal; Escape, outside click and re-click restore focus', async t => {
  const env = mountReader(t, waiting)
  await flush()
  const trigger = env.trigger('pill')
  const triggerClick = () => button(env.render('pill')).props.onClick({ currentTarget: trigger })
  for (const dismiss of [
    () => env.document.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' })),
    () => env.document.dispatchEvent(new Event('click')),
    triggerClick,
  ]) {
    triggerClick()
    const open = env.render('pill')
    assert.equal(button(open).props['aria-expanded'], true)
    assert.equal(button(env.render('dock')).props['aria-expanded'], false)
    const { portal, cleanup } = mountPopover(popover(open), env.panel)
    assert.equal(portal.target, env.document.body)
    assert.equal(portal.content.props.role, 'dialog')
    assert.deepEqual(env.panel.style, { width: '274px', left: '12px', top: '95px', maxHeight: '317px' })
    assert.deepEqual([...env.observed], [trigger, env.panel])
    dismiss()
    assert.equal(button(env.render('pill')).props['aria-expanded'], false)
    cleanup()
    assert.equal(env.observed.size, 0)
  }
  assert.equal(trigger.focusCalls, 3)
  assert.equal(env.panel.focusCalls, 3)
})

test('dock opens the shared popover above itself and can be closed from the pill', async t => {
  const env = mountReader(t, waiting)
  await flush()
  const trigger = env.trigger('dock')
  button(env.render('dock')).props.onClick({ currentTarget: trigger })
  const open = env.render('dock')
  assert.equal(button(open).props['aria-expanded'], true)
  assert.equal(popover(env.render('pill')), false)
  const { cleanup } = mountPopover(popover(open), env.panel)
  assert.equal(env.panel.style.top, '156px')
  button(env.render('pill')).props.onClick({ currentTarget: env.trigger('pill') })
  assert.equal(popover(env.render('dock')), false)
  assert.equal(trigger.focusCalls, 1)
  cleanup()
})

test('popover renders focused hierarchy, telemetry metrics, and navigable shortcuts without idle noise', async t => {
  const child = { childId: 'worker', jobId: 'job', label: 'Worker', status: 'retrying', lane: 'continuable', retries: 2, summary: 'Working through checks' }
  const env = mountReader(t, { ...waiting, children: [child, child, { jobId: 'job', lane: 'one-shot' }, { jobId: 'starting', status: 'running', lane: 'one-shot' }],
    telemetry: { mode: { label: 'Plan' }, todos: { completed: 2, total: 3 }, todoDriver: { enabled: true, retrying: true }, context: { ratio: 0.81, level: 'soft' }, worktree: { activeCount: 2 }, blackboard: { entryCount: 3 } },
  })
  await flush()
  const opened = []
  const navigation = { openSession: id => opened.push(id), openWorktrees: () => opened.push('worktrees'), openBlackboard: () => opened.push('blackboard') }
  for (const [index, expected] of ['worker', 'worktrees', 'blackboard'].entries()) {
    const trigger = env.trigger('pill')
    button(env.render('pill')).props.onClick({ currentTarget: trigger })
    const { portal, cleanup } = mountPopover(popover(env.render('pill', navigation)), env.panel)
    const details = portal.content.props.children
    const rendered = details.type(details.props)
    const actions = collect(rendered, node => typeof node.props?.onClick === 'function')
    assert.equal(actions.length, 3)
    const copy = JSON.stringify(rendered)
    for (const text of ['Waiting for subagents', '2m 5s', 'Completion notice waits for subagents', 'Plan', '2/3', 'Auto-continue retrying', '81%', 'Elevated', 'Retry 2', child.summary, 'Worktrees', 'Blackboard', 'starting']) {
      assert.ok(copy.includes(text), text)
    }
    actions[index].props.onClick()
    assert.equal(opened.at(-1), expected)
    assert.equal(popover(env.render('pill')), false)
    assert.equal(trigger.focusCalls, 1)
    cleanup()
  }
})

test('idle dock and popover omit zero-count and clear-gate noise', async t => {
  const env = mountReader(t, {
    isWeir: true, phase: 'idle', activeChildrenCount: 0, notifyGate: {},
    telemetry: { mode: { label: 'Default' }, context: { ratio: 0.22, level: 'normal' }, todos: { completed: 4, total: 4 }, todoDriver: { enabled: true, armed: true } },
  })
  await flush()
  const dockCopy = JSON.stringify(env.render('dock'))
  assert.ok(dockCopy.includes('Ready'))
  assert.ok(!dockCopy.includes('Default'))
  assert.ok(!dockCopy.includes('Context 22%'))
  assert.ok(!dockCopy.includes('0 active'))
  assert.ok(!dockCopy.includes('Notifications active'))
  assert.ok(!dockCopy.includes('—'))
  const trigger = env.trigger('dock')
  button(env.render('dock')).props.onClick({ currentTarget: trigger })
  const { portal, cleanup } = mountPopover(popover(env.render('dock')), env.panel)
  const details = portal.content.props.children
  const popoverCopy = JSON.stringify(details.type(details.props))
  assert.ok(!popoverCopy.includes('Notifications active'))
  assert.ok(!popoverCopy.includes('Auto-continue ready'))
  cleanup()
})
test('settings save refreshes an idle dock immediately while the header remains usable', async t => {
  const idle = { isWeir: true, phase: 'idle' }
  const env = mountReader(t, idle)
  const unsubscribeDock = env.reader.acquire('root').subscribe(() => {})
  t.after(unsubscribeDock)
  await flush()
  assert.equal(env.calls.length, 1)
  assert.equal(env.settings.size, 1)
  assert.ok(button(env.render('dock')))
  env.setResponse({ ...idle, settings: { statusBarDock: false } })
  env.notifySave()
  await flush()
  assert.equal(env.calls.length, 2)
  assert.equal(env.render('dock'), null)
  assert.ok(button(env.render('pill')))
  env.setResponse(idle)
  env.notifySave()
  await flush()
  assert.ok(button(env.render('dock')))
  unsubscribeDock()
  env.unsubscribe()
  assert.equal(env.settings.size, 0)
  assert.equal(env.reader.get('root'), undefined)
})

test('a settings save supersedes a slow pre-save read', async t => {
  let resolveOld
  const old = new Promise(resolve => { resolveOld = resolve })
  const idle = { isWeir: true, phase: 'idle' }
  const original = { ...idle, settings: { statusBarDock: true } }
  const env = mountReader(t, original, async response => response === original ? old : response)
  await flush()
  env.setResponse({ ...idle, settings: { statusBarDock: false } })
  env.notifySave()
  await flush()
  assert.equal(env.calls[0].signal.aborted, true)
  assert.equal(env.render('dock'), null)
  assert.ok(button(env.render('pill')))
  resolveOld(original)
  await flush()
  assert.equal(env.render('dock'), null)
})

test('session reader polls active or open views but pauses hidden and resumes immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const idle = { isWeir: true, phase: 'idle' }
  const env = mountReader(t, idle)
  await flush()
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(env.calls.length, 1)
  env.setResponse(waiting)
  env.notifySession()
  await flush()
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(env.calls.length, 3)
  env.setHidden(true)
  env.notifySave()
  t.mock.timers.tick(10000)
  await flush()
  assert.equal(env.calls.length, 3)
  env.setResponse(idle)
  env.setHidden(false)
  await flush()
  assert.equal(env.calls.length, 4)
  button(env.render('pill')).props.onClick({ currentTarget: env.trigger('pill') })
  await flush()
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(env.calls.length, 6)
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
  assert.equal(view.WeirSidebarRowTrailing(props).props.title, 'Retrying')
  assert.deepEqual(view.WeirSidebarRowHover(props).props.children.slice(1), ['Retrying', '1 active', '15s'])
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

test('badge and popover timers tick smoothly every 1s between 2s host polls without extra fetches or backward jumps', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 })
  const active = { isWeir: true, phase: 'waiting_children', activeChildrenCount: 1, episode: { startedAt: 1000, elapsedMs: 125000 }, notifyGate: { awaitingChildren: true } }
  const env = mountReader(t, active)
  await flush()
  assert.equal(env.calls.length, 1)
  assert.ok(JSON.stringify(env.render('dock')).includes('2m 5s'))

  t.mock.timers.tick(1000)
  await flush()
  assert.equal(env.calls.length, 1)
  assert.ok(JSON.stringify(env.render('dock')).includes('2m 6s'))

  // Simulate slight RTT lag on the 2s host response: elapsed must never jump backwards.
  env.setResponse({ ...active, episode: { startedAt: 1000, elapsedMs: 125950 } })
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(env.calls.length, 2)
  assert.ok(JSON.stringify(env.render('dock')).includes('2m 7s'))

  env.setHidden(true)
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(env.calls.length, 2)
  assert.ok(JSON.stringify(env.render('dock')).includes('2m 7s'))
})
