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
  assert.match(render(true).children[2].props.children[0], /受阻/)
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

for (const [language, tiny, brief, full] of [
  ['en', 'Base↑', 'Base moved · 2 blocked · Stale · Weir panel', 'Lane base changed · 2 blocked · Out of date · Session panel › Weir'],
  ['zh', '基线↑', '基线变动 · 2 项受阻 · 过期 · Weir 分区', '车道基线变化 · 2 项受阻 · 已过期 · 会话面板 › Weir'],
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
    const [wide, compact, mini] = warning.children
    assert.equal(wide.props.children, full)
    assert.equal(compact.props.children, brief)
    if (!header) { assert.equal(mini, null); continue }
    const [base, blocked, clock] = mini.props.children
    assert.equal(base, tiny)
    assert.equal(blocked.type, 'svg')
    assert.equal(clock.type, 'svg')
    assert.notDeepEqual(blocked, clock)
    assert.equal(render(false).children[2].props.children[2], null)
  }
})
