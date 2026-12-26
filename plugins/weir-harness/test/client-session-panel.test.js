import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClientChunk } from './helpers/load-client-chunk.js'

const jsx = (type, props) => ({ type, props })
const load = async name => (await loadClientChunk(`lib/client.${name}.js`, id => id === 'react' ? {
  useMemo: make => make(), useSyncExternalStore: (_, snapshot) => snapshot(),
} : { jsx, jsxs: jsx })).exports
const model = await load('worktree-model'), lanes = await load('worktree-view')
const status = await load('status-model'), surface = await load('status-view'), ui = await load('weir-ui')
const t = (key, args) => status.zh[key].replace(/\{(\w+)\}/g, (_, k) => args[k])
const flush = () => new Promise(resolve => setImmediate(resolve))

test('one lane request across consumers; only observed transitions poll, failures retain warnings', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const document = new EventTarget()
  document.defaultView = new EventTarget()
  const own = { id: 'one', ownerSession: 's', state: 'working', baseMoved: true }
  const raw = { available: true, mode: false, ownedBySession: ['one'], lanes: [own, { ...own, id: 'two', ownerSession: 'other' }] }
  let count = 0, fail = false
  const reader = lanes.createLaneReader({ document, model, fetchView: async () => {
    count++; if (fail) throw Error('offline'); return raw
  } })
  const off = reader.subscribe('s', () => {}, false), close = reader.subscribe('s', () => {}, false)
  const pane = reader.subscribe('s', () => {}, true)
  await flush()
  assert.equal(count, 1)
  assert.equal(reader.get('s').summary.active, 1)
  assert.equal(reader.get('s').view.lanes.length, 2)
  fail = true
  ctx.mock.timers.tick(5000); await flush()
  assert.equal(count, 2)
  assert.equal(reader.get('s').stale, true)
  assert.equal(reader.get('s').summary.baseMoved, true)
  fail = false; own.state = 'ready'; own.baseMoved = false; raw.mode = true
  reader.refresh('s'); document.defaultView.dispatchEvent(new Event('focus')); await flush()
  assert.equal(reader.get('s').summary.mode, true)
  assert.equal(reader.get('s').summary.baseMoved, false)
  assert.equal(count, 3)
  ctx.mock.timers.tick(5000); await flush()
  assert.equal(count, 4)
  pane(); close(); ctx.mock.timers.tick(20000); await flush()
  assert.equal(count, 4)
  off(); assert.equal(reader.get('s'), undefined)
})

test('warning combines facts only, never reassigning a multi-target click', () => {
  const props = { t, panelAvailable: true, childAction: id => id && (() => {}), tabAction: () => () => {}, blocked: [] }
  assert.equal(surface.Warning(props), null)
  props.lanes = { summary: { baseMoved: true }, stale: true }
  assert.equal(surface.Warning(props).type, 'button')
  props.blocked = [{ child: { childId: 'a' } }]
  assert.equal(surface.Warning(props).type, 'span')
  assert.match(surface.Warning(props).props['aria-label'], /基线变化.*1 项受阻.*过期.*会话面板/)
  assert.doesNotMatch(surface.Warning({ ...props, panelAvailable: false }).props['aria-label'], /会话面板/)
  assert.equal(surface.Warning({ ...props, lanes: null }).type, 'button')
})

test('native body, sibling trailing, inline expansion and read-only progress have separate semantics', () => {
  const render = (action, expanded) => ui.SessionRow({ kind: 'todos', label: '待办', action, expanded }).props.children
  assert.equal(render()[0].type, 'span'); assert.equal(render()[1], null)
  const goto = render(() => {}), expand = render(() => {}, false)
  assert.equal(goto[0].type, 'button'); assert.equal(goto[0].props['aria-expanded'], undefined)
  assert.equal(expand[0].props['aria-expanded'], false)
  assert.equal(expand[1].props['data-row-part'], 'trailing')
  assert.notDeepEqual(expand[1], goto[1])
})

test('board counts are scoped to both session and preset; empty is reachable, unknown distinct', () => {
  const snapshot = { sessionId: 's', presetId: 'weir', isWeir: true, phase: 'idle', telemetry: {} }
  const props = { sessionId: 's', preset: 'weir', t, model: status, ui, tabAction: kind => () => kind,
    reader: { get: () => ({ getSnapshot: () => ({ snapshot }) }) } }
  const board = () => surface.SessionSurface(props).props.children[2].props
  assert.match(board().label, /未知/)
  snapshot.telemetry.blackboard = { entryCount: 0 }
  assert.equal(board().label, '黑板'); assert.equal(board().action(), 'weir-blackboard')
  snapshot.telemetry.blackboard.entryCount = 8
  assert.equal(board().label, '黑板 · 8 条')
  props.preset = 'weir-creative'
  assert.equal(surface.SessionSurface(props), null)
})

test('panel and warnings require matching identity before and after a verified response', async () => {
  const valid = { sessionId: 's', presetId: 'weir', isWeir: true, phase: 'idle', blockedChildrenCount: 1,
    children: [{ childId: 'worker', status: 'blocked' }] }
  const offline = Error('offline')
  for (const invalid of [null, {}, offline, ...[{ sessionId: 'other' }, { presetId: 'weir-creative' },
    { presetId: null }, { isWeir: false }, { isWeir: 'true' }, { sessionId: undefined }].map(patch => ({ ...valid, ...patch }))]) {
    let raw = invalid
    const reader = surface.createStatusReader({ model: status, document: new EventTarget(),
      fetchView: async () => { if (raw === offline) throw offline; return raw } })
    const store = reader.acquire('s', 'weir')
    const off = store.subscribe(() => {}, false)
    const render = warning => surface.SessionSurface({ reader, sessionId: 's', preset: 'weir', model: status, ui, t,
      warning, tabAction: kind => () => kind, childAction: () => undefined })
    const hidden = () => { assert.equal(render(false), null); assert.equal(render(true), null) }
    const refresh = async value => { raw = value; store.refresh(); await flush() }
    await flush(); hidden()
    await refresh(valid)
    assert.equal(render(false).props.children[2].props.action(), 'weir-blackboard')
    await refresh(offline)
    const warning = render(true).props.render(null)
    assert.match(warning.type(warning.props).props['aria-label'], /受阻.*过期/)
    if (invalid !== offline) {
      await refresh(invalid); hidden()
      await refresh(offline); hidden()
      await refresh(valid); assert.ok(render(false)); assert.ok(render(true))
    }
    off()
  }
})

test('a native question moves only independent warnings, then gives the dock back', () => {
  const snapshot = { sessionId: 's', presetId: 'weir', isWeir: true, phase: 'waiting_user', children: [] }
  const sessions = new Map([['s', { pendingInteraction: { kind: 'question' } }], ['other', { pendingInteraction: true }]])
  const props = { sessionId: 's', preset: 'weir', model: status, ui, t, panelAvailable: true,
    useSessionStatus: select => select(sessions), tabAction: () => undefined, childAction: () => undefined,
    reader: { get: () => ({ getSnapshot: () => ({ snapshot }) }) } }
  const lanes = { summary: { baseMoved: false, active: 1, mode: false } }
  const render = header => {
    const source = surface.SessionSurface({ ...props, warning: true, header })
    const node = source.props.render(lanes)
    return node.type(node.props)?.props ?? null
  }
  assert.deepEqual([render(false), render(true)], [null, null])
  snapshot.children.push({ childId: 'worker', status: 'blocked' })
  assert.equal(render(false), null)
  assert.match(render(true).children[1].props.children, /受阻/)
  lanes.summary.baseMoved = true
  const combined = render(true)
  assert.match(combined.children[1].props.children, /基线.*受阻.*Weir/)
  assert.match(combined['aria-label'], /车道基线变化.*1 项受阻.*会话面板/)
  sessions.delete('s')
  assert.equal(render(true), null)
  assert.equal(render(false)['aria-label'], combined['aria-label'])
  const row = surface.SessionSurface(props).props.children[1].props.render(lanes)
  assert.equal(row.props.detail, '1 条活跃车道')
})

for (const [language, brief, full] of [
  ['en', 'Base moved · 2 blocked · Stale · Weir panel', 'Lane base changed · 2 blocked · Out of date · Session panel › Weir'],
  ['zh', '基线变动 · 2 项受阻 · 过期 · Weir 分区', '车道基线变化 · 2 项受阻 · 已过期 · 会话面板 › Weir'],
]) test(`compact ${language} warnings keep both causes, age and full accessible destination`, () => {
  const props = { blocked: [{}, {}], lanes: { summary: { baseMoved: true } }, panelAvailable: true,
    t: (key, args) => status[language][key].replace('{count}', args?.count) }
  for (const header of [true, false]) {
    const render = stale => surface.Warning({ ...props, stale, header, useSessionStatus: () => header }).props
    const warning = render(true)
    assert.equal(warning.role, 'note')
    assert.equal(warning['data-weir-warning'], header ? 'header' : 'dock')
    assert.equal(warning['aria-label'], full)
    assert.equal(warning.title, full)
    assert.deepEqual(Array.from(warning.children, node => node?.props.children), [full, brief])
    assert.equal(render(false).children[1].props.children, brief.replace(/(Stale|过期) · /, ''))
  }
})

const lease = await load('file-lease-badge')
for (const kind of ['status', 'sidebar', 'lanes', 'lease']) test(`${kind}: cancelled reads keep their physical slots until settlement`, async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const document = new EventTarget(), calls = []
  const fetchView = (id, signal) => new Promise(resolve => calls.push({ signal, resolve }))
  const reader = kind === 'status' ? surface.createStatusReader({ model: status, document, fetchView }) :
    kind === 'sidebar' ? surface.createSidebarReader({ document, fetchSidebar: fetchView }) :
    kind === 'lanes' ? lanes.createLaneReader({ model, document, fetchView }) : lease.createLeaseReader({ document, fetchView })
  const mount = () => kind === 'status' ? reader.acquire('s', 'weir').subscribe(() => {}, false) : reader.subscribe('s', () => {}, true)
  const value = n => kind === 'status' ? { sessionId: 's', isWeir: true, presetId: 'weir', children: [], blockedChildrenCount: 0, phase: 'idle', n } :
    kind === 'sidebar' ? { s: { n } } : kind === 'lanes' ? { available: true, lanes: [], ownedBySession: [], repo: { branch: String(n) } } :
    { mine: [], others: [], arbiter: 'ok', n }
  const latest = () => kind === 'status' ? reader.get('s').getSnapshot().snapshot?.n : kind === 'sidebar' ? reader.getSnapshot('s')?.n :
    kind === 'lanes' ? Number(reader.get('s').view?.repo.branch) : reader.get('s')?.view?.n
  const tick = async () => { ctx.mock.timers.tick(50); await flush() }
  for (let i = 0; i < 6; i++) { const stop = mount(); await tick(); stop() }
  const stop = mount(); ctx.after(stop); await tick()
  assert.ok(calls.length > 0 && calls.length <= 2, `${calls.length} physical reads`)
  const old = calls.splice(0)
  for (const call of old) { assert.ok(call.signal.aborted); call.resolve(value(99)) }
  await flush(); await tick()
  assert.notEqual(latest(), 99)
  assert.equal(calls.length, 1)
  ctx.mock.timers.tick(6000); await flush()
  assert.ok(calls[0].signal.aborted)
  calls[0].resolve(value(99)); await flush()
  assert.notEqual(latest(), 99)
  document.dispatchEvent(new Event('visibilitychange')); await tick()
  calls.at(-1).resolve(value(3)); await flush()
  assert.equal(latest(), 3)
})

for (const [locale, refreshLabel, unknown] of [['en', 'Refresh status', 'Unknown'], ['zh', '刷新状态', '未知']]) {
  const translate = (key, args) => status[locale][key].replace(/\{(\w+)\}/g, (_, k) => args[k])
  test(`pending worktree detail hides only an idle zero and keeps navigation (${locale})`, () => {
    const lane = (phase, activeCount) => {
      const snapshot = { sessionId: 's', presetId: 'weir', isWeir: true, live: true, phase,
        telemetry: { worktree: { enabled: true, activeCount } } }
      const reader = { get: () => ({ getSnapshot: () => ({ snapshot }) }) }
      const panel = surface.SessionSurface({ reader, sessionId: 's', preset: 'weir', ui, model: status, t: translate, tabAction: tab => () => tab })
      const row = panel.props.children[1].props.render(null)
      return row.type(row.props).props.children[0].props
    }
    const idle = lane('idle', 0)
    assert.equal(idle['aria-label'], `Worktree · ${translate('loading')}`)
    assert.equal(idle.onClick(), 'weir-worktrees')
    assert.match(lane('idle', 2)['aria-label'], /2/)
    assert.match(lane('running', 0)['aria-label'], /0/)
    assert.equal(lane('running', null)['aria-label'], `Worktree · ${translate('loading')}`)
  })

  for (const retry of [true, false]) test(`${retry ? 'first read retry' : 'refresh'} acts in place (${locale})`, () => {
    const calls = []
    const snapshot = retry ? undefined : { sessionId: 's', presetId: 'weir', isWeir: true, phase: 'running' }
    const reader = { get: () => ({ preset: 'weir', getSnapshot: () => ({ snapshot, stale: retry }), refresh: () => calls.push('status') }) }
    const panel = surface.SessionSurface({ reader, sessionId: 's', preset: 'weir', showReadState: true, ui, model: status, t: translate,
      tabAction: tab => () => calls.push(tab), refreshDetails: id => calls.push(id) })
    const row = retry ? panel.props.children : panel.props.children.at(-1)
    const [button, trailing] = row.type(row.props).props.children
    assert.equal(button.type, 'button')
    assert.ok(button.props['aria-label'].includes(refreshLabel))
    assert.equal(button.props['aria-expanded'], undefined)
    assert.equal(trailing, null)
    button.props.onClick()
    assert.deepEqual(calls, retry ? ['status'] : ['status', 's'])
  })
  test(`partial panel exposes wrapping and accessible actions (${locale})`, () => {
    const snapshot = { sessionId: 's', presetId: 'weir', isWeir: true, live: true, phase: 'running', telemetry: { blackboard: null } }
    const reader = { get: () => ({ getSnapshot: () => ({ snapshot }) }) }
    const panel = surface.SessionSurface({ reader, sessionId: 's', preset: 'weir', ui, model: status, t: translate, tabAction: () => () => {} })
    const [,, board,, refresh] = panel.props.children
    for (const [item, text] of [[board, unknown], [refresh, refreshLabel]]) {
      const button = item.type(item.props).props.children[0]
      assert.equal(button.type, 'button')
      assert.ok(button.props['aria-label'].includes(text))
      assert.equal(button.props.children[1].props['data-wrap'], true)
    }
  })
}

test('cold lane summary avoids live command enumeration and keeps navigation available', async ctx => {
  const calls = []
  const reader = lanes.createLaneReader({ document: new EventTarget(), model,
    commandsList: async id => { calls.push(id); return [] }, fetchView: async id => { calls.push(id); return null } })
  const { exports: source } = await loadClientChunk('lib/client.worktree-view.js', id => id === 'react' ? {
    useMemo: make => make(), useSyncExternalStore: (subscribe, get) => { ctx.after(subscribe(() => {})); return get() },
  } : { jsx, jsxs: jsx })
  const snapshot = { sessionId: 's', presetId: 'weir', isWeir: true, live: false, phase: 'idle', children: null }
  const panel = surface.SessionSurface({ reader: { get: () => ({ getSnapshot: () => ({ snapshot }) }) }, sessionId: 's',
    preset: 'weir', t, ui, model: status, tabAction: name => () => name })
  const row = source.LaneSummary({ ...panel.props.children[1].props, reader })
  await flush()
  assert.deepEqual(calls, [])
  assert.equal(row.props.action(), 'weir-worktrees')
  assert.match(row.props.detail, /暂不可用/)
})
