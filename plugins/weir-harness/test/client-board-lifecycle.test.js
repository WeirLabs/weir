import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { deferred, findAll, makeReactRuntime, textOf } from './helpers/react-test-helpers.js'

const ok = value => ({ ok: true, value })
const rows = id => ['alpha', 'beta'].map(key => ({ key, entryType: 'map', summary: `${id} ${key}`, updatedAt: 1 }))
const list = id => ok({ entries: rows(id) })
const grant = () => ok({ acquired: true, token: 'one', expiresAt: Date.now() + 60000 })
const busy = ok({ acquired: false, holder: 'other', subscribed: true })

async function mount(t, handlers = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const doc = globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  let active
  const jsx = (type, props, key) => typeof type === 'function' ? type(props) : { type, ...props, key }
  const modules = { react: new Proxy({}, { get: (_, key) => active.react[key] }), 'react/jsx-runtime': { jsx, jsxs: jsx } }
  const { exports: model } = await loadClientChunk('lib/client.blackboard-model.js')
  const { exports: { BlackboardPanel } } = await loadClientChunk('lib/client.blackboard-panel.js', name => modules[name])
  const calls = []
  const defaults = {
    resolve: id => ok({ sessionId: id }), list,
    read: (id, { keys }) => ok({ entries: rows(id).filter(r => keys.includes(r.key)).map(r => ({ ...r, content: `${r.summary} body` })) }),
    apply: grant, write: () => ok({ ok: true, revision: 2 }), remove: () => ok({ ok: true }),
  }
  async function callBoard(endpoint, { args: { agentId, args } }) {
    const method = endpoint.split('/')[1]
    calls.push({ method, agentId, args })
    return (handlers[method] ?? defaults[method])(agentId, args)
  }
  function panel(sessionId) {
    const runtime = makeReactRuntime(doc)
    let mounted = true
    const unmount = () => { if (mounted) runtime.unmount(); mounted = false }
    t.after(() => { unmount(); delete globalThis.document })
    const { react } = runtime
    react.useMemo = (fn, deps) => {
      const ref = react.useRef(null)
      if (!ref.current || deps.some((x, i) => !Object.is(x, ref.current.deps[i]))) ref.current = { deps, value: fn() }
      return ref.current.value
    }
    const props = { sessionId, pollMs: 100, watchMs: 50, model, callBoard }
    let tree
    const render = () => { active = runtime; runtime.begin(); tree = BlackboardPanel({ ...props }); runtime.effects() }
    const settle = async () => { for (let i = 0; i < 4; i++) { render(); await new Promise(resolve => setImmediate(resolve)) } }
    const click = label => {
      const button = findAll(tree, n => n.onClick && !n.disabled && (n['aria-label'] === label || n.children === label || (n.role === 'button' && textOf(n).startsWith(label))))[0]
      assert.ok(button, `missing ${label}: ${textOf(tree)}`)
      button.onClick()
    }
    return { props, click, settle, render, text: () => textOf(tree), nodes: pred => findAll(tree, pred),
      calls: method => calls.filter(c => c.method === method), unmount,
      tick: async ms => { t.mock.timers.tick(ms); await settle() },
      hide: async hidden => { doc.visibilityState = hidden ? 'hidden' : 'visible'; doc.dispatchEvent(new Event('visibilitychange')); await settle() } }
  }
  const ui = panel('first')
  await ui.settle()
  return { ...ui, sibling: () => panel('second') }
}

test('visible siblings share each list round, never the other editor’s grant', async t => {
  const first = deferred(), second = deferred(), authority = deferred()
  let reads = 0, active = 0, peak = 0
  const left = await mount(t, { resolve: () => ok({ sessionId: 'root' }), apply: () => authority.promise,
    async list() {
      peak = Math.max(peak, ++active)
      try { return await [first.promise, second.promise][reads++] } finally { active-- }
    } })
  const right = left.sibling()
  const draw = () => Promise.all([left.settle(), right.settle()])
  await draw()
  first.resolve(list('shared')); await draw()
  assert.equal(reads, 1)
  for (const ui of [left, right]) { assert.match(ui.text(), /shared alpha/); ui.click('Refresh') }
  await left.tick(500)
  second.resolve(list('updated')); await draw()
  assert.deepEqual({ reads, peak }, { reads: 2, peak: 1 })
  for (const ui of [left, right]) { assert.match(ui.text(), /updated alpha/); ui.click('alpha'); await ui.settle(); ui.click('Edit') }
  left.unmount(); authority.resolve(grant()); await right.settle()
  assert.equal(right.calls('apply').length, 1)
  assert.doesNotMatch(right.text(), /write authority \d/)
  assert.equal(right.calls('write').length, 0)
})

test('refresh and visible polls share one list; old polls cannot replace a new session', async t => {
  const gate = deferred()
  let n = 0
  const ui = await mount(t, { list: id => id === 'first' && n++ ? gate.promise : list(id) })
  ui.click('Refresh'); ui.click('Refresh'); await ui.tick(500)
  assert.equal(ui.calls('list').length, 2)
  ui.props.sessionId = 'second'; ui.render()
  assert.doesNotMatch(ui.text(), /first/)
  await ui.settle(); assert.match(ui.text(), /second alpha/)
  gate.resolve(list('old')); await ui.settle()
  assert.match(ui.text(), /second alpha/)
})

test('watch, double Edit and manual apply share one grant; navigation discards late authority', async t => {
  const gate = deferred()
  let n = 0
  const ui = await mount(t, { apply: () => n++ ? gate.promise : busy })
  ui.click('alpha'); await ui.settle()
  ui.click('Edit'); ui.click('Edit'); await ui.settle()
  assert.equal(ui.calls('apply').length, 1)
  ui.click('Notify me when free'); await ui.settle(); await ui.tick(500)
  ui.click('Edit'); await ui.settle()
  assert.equal(ui.calls('apply').length, 2)
  ui.click('Back'); await ui.settle(); ui.click('Back'); await ui.settle()
  ui.click('beta'); await ui.settle()
  gate.resolve(grant()); await ui.tick(100)
  assert.match(ui.text(), /first beta body/)
  assert.doesNotMatch(ui.text(), /you hold|write authority \d|watching alpha/)
  assert.equal(ui.calls('apply').length, 2)
})

test('hidden create never writes on late apply, and reopening preserves the editable draft', async t => {
  const gate = deferred()
  const ui = await mount(t, { apply: () => gate.promise })
  ui.click('New entry'); await ui.settle()
  for (const field of ui.nodes(n => ['Key', 'Summary'].includes(n['aria-label']) || n.type === 'textarea')) field.onChange({ target: { value: 'sample' } })
  ui.render(); ui.click('Save'); await ui.settle()
  assert.equal(ui.calls('apply').length, 1)
  await ui.hide(true); await ui.tick(500); await ui.hide(false)
  gate.resolve(grant()); await ui.settle()
  assert.equal(ui.calls('write').length, 0)
  assert.equal(ui.nodes(n => n.type === 'textarea' && !n.disabled && n.value === 'sample').length, 1)
  assert.doesNotMatch(ui.text(), /write authority \d/)
})

test('stuck and malformed reads keep known rows, expose retry and do not accumulate across reopen', async t => {
  const gate = deferred()
  let n = 0
  const ui = await mount(t, { list: () => [list('known'), gate.promise, ok({}), list('new')][n++] })
  ui.click('Refresh'); await ui.settle(); await ui.tick(12000)
  assert.match(ui.text(), /known alpha/); ui.click('Retry')
  for (let i = 0; i < 4; i++) { await ui.hide(true); await ui.hide(false) }
  assert.equal(n, 2)
  gate.resolve(list('obsolete')); await ui.settle()
  assert.match(ui.text(), /known alpha/); ui.click('Retry'); await ui.settle()
  assert.match(ui.text(), /new alpha/)
})

test('lost write receipt needs fresh readback, not another write or an earlier poll', async t => {
  const before = deferred(), after = deferred()
  let reads = 0
  const ui = await mount(t, { resolve: () => ok({ sessionId: 'first' }), list: () => [list('first'), before.promise, after.promise][reads++], write: () => ({ ok: false }) })
  ui.click('alpha'); await ui.settle(); ui.click('Edit'); await ui.settle()
  assert.match(ui.text(), /write authority \d/)
  ui.click('Refresh')
  const sibling = ui.sibling(); await sibling.settle()
  ui.click('Save'); ui.click('Save'); await ui.settle()
  assert.equal(ui.calls('write').length, 1)
  assert.match(ui.text(), /unconfirmed/i)
  before.resolve(list('stale')); await ui.settle()
  assert.equal(reads, 3)
  assert.equal(ui.nodes(n => n.children === 'Save' && !n.disabled).length, 0)
  after.resolve(list('new')); await ui.settle(); await sibling.settle()
  assert.equal(reads, 3)
  assert.match(sibling.text(), /new alpha/)
  assert.equal(ui.calls('write').length, 1)
  assert.equal(ui.calls('apply').length, 1)
  assert.equal(ui.nodes(n => n.value === 'first alpha body').length, 1)
  ui.click('Cancel'); await ui.settle(); ui.click('Back'); await ui.settle()
  ui.click('alpha'); await ui.settle()
  assert.equal(ui.calls('read').length, 2)
  assert.equal(ui.calls('write').length, 1)
})

test('changing the proposed key cancels its contention and late watch', async t => {
  const gate = deferred()
  let n = 0
  const ui = await mount(t, { apply: () => n++ ? gate.promise : busy })
  ui.click('New entry'); await ui.settle()
  for (const field of ui.nodes(n => ['Key', 'Summary'].includes(n['aria-label']) || n.type === 'textarea')) field.onChange({ target: { value: 'sample' } })
  ui.render(); ui.click('Save'); await ui.settle(); ui.click('Notify me when free'); await ui.settle(); await ui.tick(50)
  ui.nodes(n => n['aria-label'] === 'Key')[0].onChange({ target: { value: 'other' } })
  await ui.settle(); gate.resolve(grant()); await ui.tick(200)
  assert.doesNotMatch(ui.text(), /held by|watching sample|you hold|write authority \d/)
  assert.equal(ui.calls('apply').length, 2)
  assert.equal(ui.calls('write').length, 0)
})

test('a delivered save survives hiding without freezing or overriding a newer draft', async t => {
  const gate = deferred()
  const ui = await mount(t, { write: () => gate.promise })
  ui.click('alpha'); await ui.settle(); ui.click('Edit'); await ui.settle()
  ui.click('Save'); await ui.settle(); await ui.hide(true); await ui.hide(false)
  assert.match(ui.text(), /unconfirmed/i)
  ui.click('New entry'); await ui.settle()
  ui.nodes(n => n.type === 'textarea')[0].onChange({ target: { value: 'next' } })
  gate.resolve(ok({ ok: true, revision: 2 })); await ui.settle()
  assert.equal(ui.nodes(n => n.value === 'next').length, 1)
  assert.equal(ui.calls('write').length, 1)
})

test('a late receipt may refresh rows but cannot close a draft changed after timeout', async t => {
  const gate = deferred()
  const ui = await mount(t, { write: () => gate.promise })
  ui.click('alpha'); await ui.settle(); ui.click('Edit'); await ui.settle()
  ui.click('Save'); await ui.tick(11000)
  ui.nodes(n => n.type === 'textarea' && !n.disabled)[0].onChange({ target: { value: 'newer draft' } })
  await ui.settle(); gate.resolve(ok({ ok: true, revision: 2 })); await ui.settle()
  assert.equal(ui.nodes(n => n.value === 'newer draft').length, 1)
  assert.equal(ui.calls('write').length, 1)
})

test('a newer list invalidates a pending detail, including deletion', async t => {
  const gate = deferred()
  let n = 0
  const ui = await mount(t, { list: () => n++ ? ok({ entries: [] }) : list('first'), read: () => gate.promise })
  ui.click('alpha'); await ui.settle(); await ui.tick(100)
  gate.resolve(ok({ entries: [{ ...rows('first')[0], content: 'old body' }] })); await ui.settle()
  assert.doesNotMatch(ui.text(), /old body/)
  assert.match(ui.text(), /entry is gone/)
})

test('siblings resolve independently but an old parent grant cannot authorize the new view', async t => {
  const gate = deferred()
  const ui = await mount(t, { resolve: () => ok({ sessionId: 'root' }), apply: () => gate.promise })
  ui.click('alpha'); await ui.settle(); ui.click('Edit'); await ui.settle()
  ui.props.sessionId = 'sibling'; await ui.settle()
  assert.match(ui.text(), /parent conversation/)
  ui.click('alpha'); await ui.settle(); ui.click('Edit'); await ui.settle()
  gate.resolve(grant()); await ui.settle()
  assert.deepEqual(ui.calls('apply').map(c => c.agentId), ['root'])
  assert.doesNotMatch(ui.text(), /write authority \d/)
  assert.equal(ui.calls('write').length, 0)
})

test('an expired grant cannot open a delete confirmation; unmount ends polling', async t => {
  const ui = await mount(t, { apply: () => ok({ acquired: true, token: 'old', expiresAt: 1 }) })
  ui.click('alpha'); await ui.settle(); ui.click('Delete'); await ui.settle()
  assert.match(ui.text(), /expired/)
  assert.doesNotMatch(ui.text(), /Delete this entry/)
  ui.unmount(); t.mock.timers.tick(20000)
  assert.equal(ui.calls('list').length, 1)
  assert.equal(ui.calls('remove').length, 0)
})

test('Edit consumes the current watch result without renewing its TTL', async t => {
  let n = 0
  const ui = await mount(t, { apply: () => n++ ? grant() : busy })
  ui.click('alpha'); await ui.settle(); ui.click('Edit'); await ui.settle()
  ui.click('Notify me when free'); await ui.settle(); await ui.tick(50)
  assert.match(ui.text(), /you hold/)
  ui.click('Edit'); await ui.settle()
  assert.equal(ui.calls('apply').length, 2)
  ui.click('Save'); await ui.settle()
  assert.equal(ui.calls('write').length, 1)
})
