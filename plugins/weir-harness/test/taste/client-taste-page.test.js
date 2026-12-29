import { tasteRegistry } from '../helpers/taste-workspace-registry.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TasteBroker } from '../../src/taste/broker.js'
import { createTasteRemoteService } from '../../src/taste/remote.js'
import { createLegacyDecisionSchema } from '../helpers/legacy-decision-fixture.js'
import { loadClientChunk } from '../helpers/load-client-chunk.js'
import { makeReactRuntime, textOf } from '../helpers/react-test-helpers.js'

const tuple = { when: 'When reviewing patches', prefer: 'Keep changes small', over: 'Batch unrelated changes', because: 'Focused reviews are easier', categories: ['coding'], exceptions: ['Generated changes'] }
const node = (elementType, props, key) => ({ elementType, props: props ?? {}, key })
const load = async (url, scope) => (await loadClientChunk(`lib/client.${url}.js`, scope)).exports

// Keep the hook state of each mounted element separately (especially the editor,
// disclosures and confirmation). RPCs go to the real broker and SQLite store.
async function mount(t, { bound = true, registry = true, language = 'en', visualViewport, seedLegacy, config, projectOverview = value => value, beforeRpc } = {}) {
  const previousWindow = globalThis.window
  const runtimes = new Map()
  let runtime
  const models = await load('taste-model')
  const requireStub = name => {
    if (name === 'react') return new Proxy({}, { get: (_, key) => (...args) => runtime.react[key](...args) })
    if (name === 'react/jsx-runtime') return { jsx: node, jsxs: node }
    throw new Error(`Unexpected require: ${name}`)
  }
  const ui = await load('weir-ui', requireStub)
  const page = await load('taste-page', requireStub)
  assert.equal(page.PAGE_ID, 'weir-taste')
  Object.assign(globalThis.window, { innerWidth: visualViewport ? 360 : 1440, visualViewport })
  const home = mkdtempSync(join(tmpdir(), 'weir-taste-page-'))
  const legacy = join(home, 'weir', 'profiles', 'test', 'decisions', 'decision.db')
  if (seedLegacy) {
    mkdirSync(join(legacy, '..'), { recursive: true })
    const old = new DatabaseSync(legacy)
    createLegacyDecisionSchema(old, 1)
    old.prepare(`INSERT INTO agent_profiles (agent_id, workspace_key, name, state, scope_json, user_desc_rev, chain_json, created_at, updated_at)
      VALUES ('legacy-id', ?, 'Old profile', 'enabled', '{}', 1, '[]', 0, 1)`).run(home)
    old.exec("INSERT INTO agent_profile_revisions VALUES ('legacy-id', 'user', 1, 'Prefer short release notes', 0)")
    old.close()
  }
  const workspaces = ['workspace-a', 'workspace-b'].map((id, index) => ({
    id, path: join(home, index ? 'writing-b' : 'writing-a'), title: 'Writing', sessionIds: index ? [] : ['fixture-session'],
  }))
  for (const workspace of workspaces) mkdirSync(workspace.path)
  const session = { id: 'fixture-session', header: { cwd: workspaces[0].path } }
  const broker = new TasteBroker({ profileContext: { home, name: 'test' }, config,
    workspaceRegistry: registry ? tasteRegistry(workspaces) : undefined,
    agents: { get: id => bound && id === session.id ? { session } : null } })
  const pendingRpc = new Set()
  const service = createTasteRemoteService({ broker: () => broker })
  const calls = [], counts = [], refreshes = []
  const props = {
    ui, model: models, getSessionId: () => bound ? 'fixture-session' : null,
    connection: { rpc: { async call(path, method, envelope, signal) {
      assert.equal(path, '/api')
      const name = method.replace(/^weirTaste\//, '')
      const args = envelope.args.args
      calls.push({ name, args, signal })
      await beforeRpc?.(name, args, broker)
      const request = service[name](args)
      pendingRpc.add(request)
      const result = await request.finally(() => pendingRpc.delete(request))
      return { ok: true, value: name === 'overview' && result.ok ? { ...result, value: projectOverview(result.value) } : result }
    } } },
    publishPendingCount: (...args) => counts.push(args), refreshPending: () => refreshes.push(true),
    t: (key, values = {}) => {
      const text = models.dictionaries[language][key]
      assert.ok(text, `Missing ${language} string: ${key}`)
      return text.replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
    },
  }
  let tree, focused
  let dom = new Map()
  const noop = () => {}
  const ownerDocument = { addEventListener: noop, removeEventListener: noop, defaultView: { innerWidth: 1440, innerHeight: 900, addEventListener: noop, removeEventListener: noop } }
  const render = () => {
    const mounted = new Set()
    const nextDom = new Map()
    const expand = (element, path) => {
      if (Array.isArray(element)) return element.map((child, i) => expand(child, `${path}.${child?.key ?? i}`))
      if (!element || typeof element !== 'object') return element
      const { elementType, props } = element
      if (typeof elementType === 'function') {
        const key = `${path}/${elementType.name}:${element.key ?? ''}`
        let record = runtimes.get(key)
        if (!record) {
          const instance = makeReactRuntime()
          const { react } = instance
          // useCallback participates in the hook order and keeps dependencies stable.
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
          react.useLayoutEffect = react.useEffect
          const originalId = react.useId
          const prefix = runtimes.size
          react.useId = () => `${prefix}-${originalId()}`
          record = instance
          runtimes.set(key, record)
        }
        mounted.add(key)
        runtime = record
        runtime.begin()
        const result = elementType(props)
        return expand(result, key)
      }
      const domKey = `${path}/${elementType}`
      const target = dom.get(domKey) ?? {
        ownerDocument, style: {}, querySelectorAll: () => [], getBoundingClientRect: () => ({ left: 80, right: 120, top: 70, bottom: 110 }),
        focus() { focused = this }, getClientRects: () => [1],
        scrollIntoView(options) { this.scrollOptions = options },
        ...(elementType === 'dialog' ? { showModal() { this.open = true }, close() { this.open = false } } : {}),
      }
      Object.assign(target, { isConnected: true, disabled: props.disabled })
      nextDom.set(domKey, target)
      if (typeof props.ref === 'function') props.ref(target)
      else if (props.ref) props.ref.current = target
      const rendered = { ...props, type: elementType, inputType: elementType === 'input' ? props.type : undefined, children: expand(props.children, `${path}/children`) }
      Object.defineProperty(rendered, 'target', { value: target })
      return rendered
    }
    tree = expand(node(page.TastePage, props), 'root')
    for (const [key, target] of dom) if (!nextDom.has(key)) target.isConnected = false
    dom = nextDom
    for (const [key, state] of runtimes) {
      if (mounted.has(key)) state.effects()
      else { state.unmount(); runtimes.delete(key) }
    }
    return tree
  }
  const cleanup = () => { for (const state of runtimes.values()) state.unmount(); runtimes.clear() }
  t.after(async () => { cleanup(); globalThis.window = previousWindow; await broker.close(); rmSync(home, { recursive: true, force: true }) })
  const settle = async () => {
    render()
    await new Promise(resolve => setImmediate(resolve))
    await Promise.all([...pendingRpc])
    await new Promise(resolve => setImmediate(resolve))
    render()
    await new Promise(resolve => setImmediate(resolve))
    await Promise.all([...pendingRpc])
    await new Promise(resolve => setImmediate(resolve))
    return render()
  }
  const descendants = (match, element) => Array.isArray(element) ? element.flatMap(item => descendants(match, item)) :
    element && typeof element === 'object' ? [...(match(element) ? [element] : []), ...descendants(match, element.children)] : []
  const all = (match, root = tree) => descendants(match, root)
  const one = (match, label, root) => {
    const found = all(match, root)
    assert.equal(found.length, 1, `Expected one ${label}`)
    return found[0]
  }
  const button = (label, root) => one(n => n.type === 'button' && n.role !== 'radio' && textOf(n) === label, `button ${label}`, root)
  const click = async (label, root) => {
    const control = button(label, root)
    assert.equal(control.disabled === true, false, label)
    await control.onClick({ currentTarget: control.target })
    return settle()
  }
  const tab = async label => {
    const nav = one(n => n.type === 'nav', 'nav')
    const control = one(n => n.type === 'button' && textOf(n).startsWith(label), label, nav)
    control.onClick({ currentTarget: control.target })
    return settle()
  }
  const dialog = () => one(n => n.type === 'dialog' && !n.className.includes('weir-taste-sync-dialog'), 'native confirmation')
  const syncDialog = () => one(n => n.type === 'dialog' && n.className.includes('weir-taste-sync-dialog'), 'native sync modal')
  const group = (label, root) => one(n => n.role === 'radiogroup' && n['aria-label'] === label, label, root)
  const radio = (label, value, root) => one(n => n.role === 'radio' && n['data-value'] === value, `${label}: ${value}`, group(label, root))
  const choose = async (label, value, root) => { const option = radio(label, value, root); assert.equal(option.disabled, false); await option.onClick(); return settle() }
  const confirm = async label => {
    const modal = dialog()
    assert.equal(modal.ref.current.open, true)
    return click(label, modal)
  }
  const row = prefer => one(n => n.className === 'weir-taste-row' && textOf(one(child => child.type === 'strong', 'row title', n)) === prefer, `row ${prefer}`)
  const select = async prefer => { row(prefer).onClick({ currentTarget: row(prefer).target }); return settle() }
  const change = (control, value) => { control.onChange({ target: { value } }); return render() }
  const action = (name, root) => one(n => n['data-taste-action'] === name, name, root)
  const invoke = async control => { assert.notEqual(control.disabled, true); await control.onClick({ currentTarget: control.target }); return settle() }
  const review = text => invoke(one(n => n.className === 'weir-taste-row' && textOf(n).includes(text), text))
  const search = () => one(n => n.inputType === 'search', 'search')
  const fields = () => all(n => n.type === 'textarea')
  const save = async () => { await one(n => n.type === 'form', 'editor form').onSubmit({ preventDefault() {} }); return settle() }
  const selectField = label => one(n => n.type === 'select' && (n['aria-label'] === label || all(item => item.type === 'label' && item.htmlFor === n.id && textOf(item) === label).length), label)
  return { action, invoke, review, search, broker, workspaces, legacy, calls, counts, refreshes, props, one, all, button, click, tab, dialog, syncDialog, group, radio, choose, focused: () => focused, confirm, render, settle, row, select, change, fields, save, selectField, cleanup }
}

test('a burst of sidebar notifications queues one latest refresh behind a slow list', async t => {
  const gate = Promise.withResolvers()
  const h = await mount(t, { beforeRpc: name => name === 'listEntries' ? gate.promise : undefined })
  const listeners = new Set()
  h.props.subscribePendingChanges = fn => { listeners.add(fn); return () => listeners.delete(fn) }
  await h.settle()
  for (let i = 0; i < 20; i++) for (const listener of listeners) listener()
  const lists = () => h.calls.filter(c => c.name === 'listEntries').length
  assert.equal(lists(), 1)
  gate.resolve()
  await h.settle()
  assert.equal(lists(), 2)
})
test('expired matching rechecks readiness without a forbidden retry or an endless spinner', async t => {
  const h = await mount(t)
  await h.broker.createEntry(tuple)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const call = h.props.connection.rpc.call
  let checks = 0, ready = false
  h.props.connection.rpc.call = async (...args) => {
    if (args[1] !== 'weirTaste/readiness') return call(...args)
    checks++
    return { ok: true, value: { ok: true, value: { storage: h.broker.readiness().storage,
      matching: { state: ready ? 'ready' : 'loading', retryable: false, generation: 1 } } } }
  }
  await h.settle()
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(500); await new Promise(resolve => setImmediate(resolve)) }
  await h.settle()
  assert.ok(checks <= 13)
  assert.match(textOf(h.one(n => n.role === 'alert', 'matching timeout')), /matching/)
  ready = true
  await h.click('Retry')
  assert.equal(h.calls.filter(c => c.name === 'retry').length, 0)
  assert.equal(h.calls.filter(c => c.name === 'listWorkspaces').length, 2)
})
test('session subscription switches scope even when the previous session is busy reading', async t => {
  const h = await mount(t)
  let sessionId = 'fixture-session'
  const listeners = new Set()
  h.props.getSessionId = () => sessionId
  h.props.subscribePendingChanges = fn => { listeners.add(fn); return () => listeners.delete(fn) }
  await h.settle()
  const start = h.calls.length
  sessionId = 'next-session'
  for (const listener of listeners) listener()
  await h.settle()
  assert.deepEqual(h.calls.slice(start).filter(c => c.name === 'overview').map(c => c.args.sessionId), ['next-session'])
})
test('hiding stops readiness reads and showing resumes one visible refresh, not a poll after unmount', async t => {
  const h = await mount(t)
  const doc = new EventTarget(), previous = globalThis.document
  globalThis.document = doc
  t.after(() => { globalThis.document = previous })
  const listeners = new Set()
  h.props.subscribePendingChanges = fn => { listeners.add(fn); return () => listeners.delete(fn) }
  await h.settle()
  doc.visibilityState = 'hidden'
  doc.dispatchEvent(new Event('visibilitychange'))
  const before = h.calls.length
  for (const listener of listeners) listener()
  await h.settle()
  assert.equal(h.calls.length, before)
  doc.visibilityState = 'visible'
  doc.dispatchEvent(new Event('visibilitychange'))
  await h.settle()
  assert.equal(h.calls.slice(before).filter(c => c.name === 'listEntries').length, 1)
  h.cleanup()
  assert.equal(listeners.size, 0)
  const after = h.calls.length
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(h.calls.length, after)
})
test('a read started before an edit cannot confirm it when the gateway drops the receipt', async t => {
  const h = await mount(t)
  await h.broker.createEntry(tuple)
  let reload, delay = false
  const captured = Promise.withResolvers(), release = Promise.withResolvers()
  h.props.subscribePendingChanges = fn => { reload = fn }
  const call = h.props.connection.rpc.call
  h.props.connection.rpc.call = async (...args) => {
    const result = await call(...args)
    if (delay && args[1] === 'weirTaste/listEntries') {
      captured.resolve()
      await release.promise
    }
    if (args[1] !== 'weirTaste/updateEntry') return result
  }
  await h.settle()
  await h.invoke(h.action('edit-row'))
  h.change(h.fields()[0], 'Compare saved draft')
  delay = true
  reload()
  await captured.promise
  await h.save()
  release.resolve()
  await h.settle()
  assert.match(textOf(h.one(n => n.role === 'alert', 'unconfirmed')), /pending confirmation/)
  assert.equal(h.fields()[0].value, 'Compare saved draft')
  await h.save()
  await h.click('Refresh')
  assert.ok(h.row('Compare saved draft'))
  assert.equal(h.calls.filter(c => c.name === 'updateEntry').length, 1)
})
test('lost edit acknowledgement leaves the draft for comparison and refresh never resubmits', async t => {
  const h = await mount(t)
  await h.broker.createEntry(tuple)
  const call = h.props.connection.rpc.call
  h.props.connection.rpc.call = async (...args) => {
    const result = await call(...args)
    return args[1] === 'weirTaste/updateEntry' ? { ok: true, value: { ok: false, error: { code: 'UNKNOWN' } } } : result
  }
  await h.settle()
  await h.invoke(h.action('edit-row'))
  h.change(h.fields()[0], 'Check this edit')
  await h.save()
  assert.match(textOf(h.one(n => n.role === 'alert', 'unconfirmed')), /pending confirmation/)
  assert.equal(h.fields()[0].value, 'Check this edit')
  await h.click('Refresh')
  assert.ok(h.row('Check this edit'))
  assert.equal(h.calls.filter(c => c.name === 'updateEntry').length, 1)
})
test('legacy inspection errors retry inside Data & Sync without reloading cards', async t => {
  let fail = true
  const h = await mount(t, { seedLegacy: true, beforeRpc(name) { if (fail && name === 'inspectLegacyDecision') throw Error() } })
  await h.settle()
  await h.click('Data & Sync')
  assert.match(textOf(h.one(n => n.role === 'alert', 'legacy failure', h.syncDialog())), /legacy/i)
  fail = false
  await h.click('Retry', h.syncDialog())
  assert.match(textOf(h.syncDialog()), /Import/)
  assert.equal(h.calls.filter(c => c.name === 'inspectLegacyDecision').length, 2)
  assert.equal(h.calls.filter(c => c.name === 'listEntries').length, 1)
})
test('a stalled inventory expires locally, retry wins over late data, and session switches clear the old view', async t => {
  const gate = Promise.withResolvers()
  const h = await mount(t)
  await h.broker.createEntry(tuple)
  await h.broker.reconcileWorkspaces()
  const call = h.props.connection.rpc.call
  const signals = []
  h.props.connection.rpc.call = async (...args) => {
    if (args[1] === 'weirTaste/listWorkspaces') {
      signals.push(args[3])
      if (signals.length === 1) return gate.promise
    }
    return call(...args)
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await h.settle()
  t.mock.timers.tick(10000)
  await h.settle()
  assert.match(textOf(h.one(n => n.role === 'alert', 'inventory failure')), /workspaces/i)
  assert.ok(signals[0].aborted)
  await h.click('Retry')
  gate.resolve({ ok: true, value: { ok: true, value: { defaultTarget: { scope: 'global' }, workspaces: [], owners: [] } } })
  await h.settle()
  assert.equal(signals.length, 2)
  await h.click('+ New preference')
  assert.ok(h.all(n => n.type === 'select' && n.value === 'workspace:workspace-a').length)
  h.props.getSessionId = () => 'other-session'
  h.render()
  assert.equal(h.fields().length, 0)
  assert.equal(h.all(n => n.role === 'meter').length, 0)
  assert.equal(h.all(n => n.className === 'weir-taste-row').length, 0)
  h.cleanup()
  assert.ok(signals.at(-1).aborted)
})
test('storage recovery retries the failed generation without replaying other reads or writes', async t => {
  const h = await mount(t)
  await h.broker.createEntry(tuple)
  await h.broker.reconcileWorkspaces()
  const call = h.props.connection.rpc.call
  let unavailable = true
  const retries = []
  h.props.connection.rpc.call = async (...args) => {
    const [, name, payload] = args
    if (name === 'weirTaste/retry') {
      retries.push(payload.args.args)
      unavailable = false
    }
    if (unavailable && name === 'weirTaste/readiness') return { ok: true, value: { ok: true, value: {
      ...h.broker.readiness(), storage: { state: 'unavailable', generation: 3, retryable: true },
    } } }
    if (unavailable && name === 'weirTaste/listEntries') return { ok: true, value: { ok: false, error: { code: 'STORE_UNAVAILABLE' } } }
    return call(...args)
  }
  await h.settle()
  assert.match(textOf(h.one(n => n.role === 'alert', 'storage failure')), /storage/)
  await h.click('Retry')
  assert.deepEqual(retries, [{ part: 'storage', generation: 3 }])
  assert.ok(h.row(tuple.prefer))
  assert.equal(h.calls.filter(c => c.name === 'autoAnswerHistory').length, 1)
})
test('matching retry uses the displayed generation and updates scope without replacing a focused draft', async t => {
  const h = await mount(t, { language: 'zh' })
  await h.broker.createEntry(tuple)
  const call = h.props.connection.rpc.call
  let matching = { state: 'unavailable', generation: 9, retryable: true }
  const attempts = []
  h.props.connection.rpc.call = async (...args) => {
    const [, name, payload] = args
    if (name === 'weirTaste/retry') {
      attempts.push(payload.args.args)
      matching = { state: 'loading', generation: 10, retryable: false }
    } else if (name !== 'weirTaste/readiness') return call(...args)
    return { ok: true, value: { ok: true, value: { storage: h.broker.readiness().storage, matching } } }
  }
  await h.settle()
  assert.match(textOf(h.one(n => n.role === 'alert', 'matching failure')), /工作区匹配/)
  h.change(h.search(), 'changes')
  await h.click('重试')
  assert.deepEqual(attempts, [{ part: 'matching', generation: 9 }])
  assert.match(textOf(h.render()), /正在匹配工作区/)
  await h.invoke(h.action('edit-row'))
  h.change(h.fields()[0], '草稿')
  const field = h.fields()[0].target
  assert.equal(h.focused(), field)
  matching = { ...matching, state: 'ready' }
  await t.waitFor(() => assert.equal(h.calls.filter(c => c.name === 'listWorkspaces').length, 2))
  assert.doesNotMatch(textOf(await h.settle()), /正在匹配工作区/)
  assert.equal(h.search().value, 'changes')
  assert.equal(h.fields()[0].value, '草稿')
  assert.equal(h.focused(), field)
  assert.equal(h.calls.filter(c => c.name === 'listEntries').length, 1)
})
test('cold page shows confirmed cards before scope and history without claiming an empty view', async t => {
  const gate = Promise.withResolvers()
  const h = await mount(t, { beforeRpc(name) { if (['overview', 'listWorkspaces', 'autoAnswerHistory'].includes(name)) return gate.promise } })
  await h.broker.createEntry(tuple)
  assert.match(textOf(h.render()), /Loading preferences/)
  await h.settle()
  assert.ok(h.row(tuple.prefer))
  assert.equal(h.button('+ New preference').disabled, true)
  const waiting = textOf(await h.tab('Auto-answer history'))
  assert.match(waiting, /Loading auto-answer history/)
  assert.doesNotMatch(waiting, /No auto-answer history|Auto-answer history0/)
  gate.resolve()
  assert.match(textOf(await h.settle()), /No auto-answer history/)
  assert.ok(!h.button('+ New preference').disabled)
})
test('four tabs show real counts with workspace scope, readable text, and no internal identifiers', async t => {
  const h = await mount(t, { language: 'zh' })
  const active = await h.broker.createEntry({ ...tuple, scope: 'workspace', sessionId: 'fixture-session' })
  const { entryId } = active
  const suggested = await h.broker.entries.update(entryId, { addExceptions: ['新的例外'] }, { actor: 'auto_refine' })
  await h.broker.entries.create({ ...tuple, prefer: '候选记录', actor: 'auto_extract' })
  await h.broker.entries.create({ ...tuple, prefer: '试运行记录', status: 'trial' })
  const disabled = await h.broker.entries.create({ ...tuple, prefer: '停用记录', status: 'disabled' })
  await h.broker.setStatus({ entryId: disabled.entryId, status: 'rejected' })
  await h.broker.entries.create({ ...tuple, prefer: '另一条停用记录', status: 'disabled' })
  let tree = await h.settle()
  assert.equal(textOf(h.one(n => n.type === 'h1', 'page title')), '偏好与品味')
  assert.match(textOf(tree), /会话使用全局偏好与「Writing」/)
  assert.deepEqual(h.all(n => n.type === 'button', h.one(n => n.type === 'nav', 'nav')).map(textOf), ['生效中2', '待确认2', '已停用与抑制2', '代答记录0'])
  assert.equal(h.all(n => n['data-variant'] === 'primary').length, 1)
  assert.deepEqual(h.counts.at(-1).slice(0, 2), [3, 'fixture-session'])
  assert.deepEqual(h.calls.find(call => call.name === 'overview').args, { sessionId: 'fixture-session' })
  assert.deepEqual(h.calls.find(call => call.name === 'listEntries').args, {})
  await h.select(tuple.prefer)
  assert.match(textOf(h.render()), /尚无使用记录/)
  tree = await h.tab('待确认')
  assert.match(textOf(tree), /候选记录/)
  assert.match(textOf(tree), /新的例外/)
  for (const secret of [entryId, active.ownerId, suggested.pendingSuggestions[0].suggestionId, active.originDeviceId]) {
    assert.equal(JSON.stringify(tree).includes(secret), false, 'internal ID was rendered into a prop or text')
  }
  tree = await h.tab('已停用与抑制')
  assert.match(textOf(tree), /另一条停用记录/)
  assert.match(textOf(tree), /解除抑制/)
  const rows = h.all(n => n.type === 'article' && n.className === 'weir-taste-inactive-row')
  assert.equal(rows.length, 2)
  assert.match(textOf(rows[0]), /另一条停用记录/)
  assert.doesNotMatch(textOf(rows[0]), /解除抑制/)
  assert.match(textOf(rows[1]), /解除抑制/)
  await h.click('解除抑制')
  assert.equal((await h.broker.entries.listSuppressions()).length, 0)
})

test('review surfaces show source excerpts and acknowledge notices without clearing the trial', async t => {
  const h = await mount(t, { language: 'zh' })
  const trial = await h.broker.entries.create({ ...tuple, status: 'trial', actor: 'auto_extract' })
  const candidate = await h.broker.entries.create({ ...tuple, prefer: '候选偏好', status: 'candidate', actor: 'auto_extract' })
  const trialText = '每次审查补丁时，先解释最难复验的改动。'
  const candidateText = '交接时先列出未解决的问题。'
  const evidence = await h.broker.entries.addEvidence({ entryId: trial.entryId, sessionId: 'trial-private-session-id', excerpt: trialText, triggerKind: 'explicit_preference' })
  await h.broker.entries.addEvidence({ entryId: candidate.entryId, sessionId: 'candidate-private-session-id', excerpt: candidateText, triggerKind: 'question_answer' })
  const notice = h.broker.notifications.record({ kind: 'trial_created', entryId: trial.entryId, summary: trial.prefer })
  let tree = await h.settle()
  assert.doesNotMatch(textOf(tree), /新偏好开始试运行：Keep changes small/)
  tree = await h.click('通知 1')
  assert.match(textOf(tree), /新偏好开始试运行：Keep changes small/)
  await h.click('查看')
  assert.equal(h.focused(), h.one(n => n.type === 'h2', 'trial').target)
  assert.equal(h.broker.listNotifications({ unacknowledgedOnly: true }).length, 1)
  await h.click('通知 1')
  assert.deepEqual(h.calls.find(call => call.name === 'listNotifications').args, { unacknowledgedOnly: true })
  assert.equal(h.calls.filter(call => call.name === 'listEvidence').length, 1)
  assert.equal(h.all(node => node.autoFocus).length, 0)
  tree = await h.click('关闭通知')
  assert.doesNotMatch(textOf(tree), /新偏好开始试运行：/)
  assert.match(textOf(tree), /只看试运行 1/)
  assert.deepEqual(h.calls.find(call => call.name === 'ackNotification').args, { notificationId: notice.notificationId })
  assert.equal(h.broker.listNotifications({ unacknowledgedOnly: true }).length, 0)
  assert.equal(h.counts.at(-1)[0], 2)
  tree = await h.select(trial.prefer)
  assert.match(textOf(tree), new RegExp(trialText))
  assert.equal(textOf(h.one(n => n.type === 'blockquote', 'trial quote')), trialText)
  assert.doesNotMatch(textOf(tree), new RegExp(candidateText))
  for (const secret of [trial.entryId, notice.notificationId, evidence.evidenceId, 'trial-private-session-id']) assert.equal(JSON.stringify(tree).includes(secret), false)
  tree = await h.tab('待确认')
  assert.match(textOf(tree), new RegExp(`来源摘录${candidateText}`))
  assert.equal(textOf(h.one(n => n.type === 'blockquote', 'candidate quote')), candidateText)
  assertReading(h, candidate, true)
  assert.doesNotMatch(textOf(tree), new RegExp(trialText))
  assert.deepEqual(h.calls.filter(call => call.name === 'listEvidence').map(call => call.args), [{ entryId: trial.entryId }, { entryId: candidate.entryId }])
})

test('Pending shows both workspace docs but the runtime badge counts only A; Markdown copies verbatim', async t => {
  const h = await mount(t)
  const make = workspaceId => h.broker.createEntry({ entry: tuple, target: { scope: 'workspace', workspaceId } })
  const [a, b] = await Promise.all(h.workspaces.map(item => make(item.id)))
  const content = '## Review workflow\n\n-   Include an empty-workspace case.\n'
  const suggestion = await h.broker.entries.addDocSuggestion({ ownerId: a.ownerId, title: 'Record the review workflow', content, targetDoc: 'docs/spikes.md' })
  await h.broker.entries.addDocSuggestion({ ownerId: b.ownerId, title: 'Research workspace documentation', content, targetDoc: 'AGENTS.md' })
  const copied = []
  const oldClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => copied.push(text) } })
  t.after(() => { if (oldClipboard) Object.defineProperty(navigator, 'clipboard', oldClipboard); else delete navigator.clipboard })
  await h.settle()
  const tree = await h.tab('Pending review')
  assert.equal(h.all(n => n['data-review-kind'] === 'doc').length, 2)
  await h.review('Record the review workflow')
  assert.match(textOf(tree), /Record the review workflow/)
  assert.match(textOf(tree), /Document.*docs\/spikes\.md/)
  assert.match(textOf(tree), /Research workspace documentation/)
  const doc = h.one(n => n.type === 'article' && textOf(n).includes('Record the review workflow'), 'A document suggestion')
  assert.equal(h.one(n => n.type === 'pre' && n.className === 'weir-taste-snippet', 'Markdown', doc).children, suggestion.content)
  assert.deepEqual(h.calls.find(call => call.name === 'listDocSuggestions').args, {})
  assert.equal(h.counts.at(-1)[0], 1)
  await h.click('Copy Markdown', doc)
  assert.deepEqual(copied, [suggestion.content])
  const currentDoc = h.one(n => n.type === 'article' && textOf(n).includes('Record the review workflow'), 'A document suggestion')
  const remaining = await h.click('Mark handled', currentDoc)
  assert.doesNotMatch(textOf(remaining), /Record the review workflow/)
  assert.match(textOf(remaining), /Research workspace documentation/)
  assert.deepEqual(h.calls.find(call => call.name === 'dismissDocSuggestion').args, { suggestionId: suggestion.suggestionId })
  assert.equal((await h.broker.listDocSuggestions({ ownerId: a.ownerId })).length, 0)
  assert.equal(h.counts.at(-1)[0], 0)
  assert.equal(h.refreshes.length, 1)
})

test('create, edit, pin, disable, re-enable, roll back and permanently delete in the actual store', async t => {
  const h = await mount(t)
  await h.settle()
  await h.click('+ New preference')
  assert.equal(h.fields().length, 4)
  assert.equal(h.all(n => n['data-variant'] === 'primary').map(textOf).join(), 'Save')
  await h.save()
  assert.match(textOf(h.render()), /This field is required/)
  const fields = ['prefer', 'when', 'over', 'because']
  fields.forEach((field, i) => h.change(h.fields()[i], tuple[field]))
  assert.match(textOf(h.render()), /26\/600/)
  assert.equal(h.selectField('Applies to').value, 'workspace:workspace-a')
  await h.invoke(h.action('settings'))
  await h.click('Coding')
  await h.click('Add exception')
  h.change(h.one(n => n['aria-label'] === 'Exception 1', 'exception'), 'To meet a release')
  await h.click('Add exception')
  const remove = h.all(n => n.type === 'button' && textOf(n) === 'Remove')[1]
  remove.onClick()
  await h.save()
  const [entry] = (await h.broker.entries.list())
  assert.equal(entry.prefer, tuple.prefer)
  assert.equal(entry.status, 'active')
  assert.equal(entry.scope, 'workspace')
  assert.equal(entry.userLocked, true)
  assert.deepEqual(entry.categories, ['coding', 'general'])
  assert.deepEqual(entry.exceptions, ['To meet a release'])
  assert.match(textOf(h.render()), /To meet a release/)

  const setTier = tier => h.choose('Placement', tier)
  await setTier('hot')
  assert.equal((await h.broker.getEntry(entry)).tier, 'hot')
  await setTier('warm')
  assert.equal((await h.broker.getEntry(entry)).tier, 'warm')
  await h.click('Edit')
  h.change(h.fields()[0], 'Keep reviews focused')
  await h.tab('Pending review')
  assert.match(textOf(h.dialog()), /Discard unsaved changes/)
  assert.equal(h.focused(), h.button('Cancel', h.dialog()).target, 'native Cancel receives initial focus')
  await h.click('Cancel', h.dialog())
  assert.equal(h.fields()[0].value, 'Keep reviews focused')
  await h.save()
  assert.equal((await h.broker.getEntry(entry)).prefer, 'Keep reviews focused')
  assert.equal(h.calls.some(call => call.name === 'revisions'), false, 'history is lazy')
  await h.click('History (v4)')
  const revision = h.one(n => n.type === 'li' && textOf(n).startsWith('Revision 1'), 'original revision')
  assertReading(h, { ...tuple, exceptions: ['To meet a release'] }, false, revision)
  await h.click('Restore this version', revision)
  await h.confirm('Restore')
  assert.equal((await h.broker.getEntry(entry)).prefer, tuple.prefer)
  assert.equal((await h.broker.getEntry(entry)).revision, 5)
  await h.click('Doc snippet')
  assert.match(textOf(h.one(n => n.type === 'pre', 'copyable Markdown')), /\*\*Prefer\*\*: Keep changes small/)

  await h.click('More')
  await h.click('Disable')
  assert.equal((await h.broker.getEntry(entry)).status, 'disabled')
  await h.tab('Disabled & suppressed')
  await h.click('Re-enable')
  assert.equal((await h.broker.getEntry(entry)).status, 'active')
  await h.tab('Active')
  await h.select(tuple.prefer)
  await h.click('More')
  await h.click('Delete permanently')
  await h.click('Cancel', h.dialog())
  assert.equal(h.focused(), h.button('More').target)
  await h.click('More')
  await h.click('Delete permanently')
  assert.ok((await h.broker.getEntry(entry)), 'delete requires confirmation')
  await h.confirm('Delete permanently')
  assert.equal((await h.broker.getEntry(entry)), null)
  assert.deepEqual((await h.broker.revisions(entry)), [])
  assert.equal(h.refreshes.length, 8)
})

test('review trials, adopt or suppress candidates, and merge or dismiss locked suggestions', async t => {
  const h = await mount(t)
  const make = (prefer, status) => h.broker.entries.create({ ...tuple, prefer, status, actor: 'auto_extract' })
  const kept = await make('Keep this trial', 'trial')
  const withdrawn = await make('Withdraw this trial', 'trial')
  const adopted = await make('Adopt this candidate', 'candidate')
  const edited = await make('Edit this candidate', 'candidate')
  const rejected = await make('Suppress this candidate', 'candidate')
  const locked = await h.broker.createEntry({ ...tuple, prefer: 'Locked' })
  await h.broker.entries.addEvidence({ entryId: locked.entryId, excerpt: 'Original reason for keeping patches small.', triggerKind: 'explicit_preference' })
  await h.broker.entries.update(locked.entryId, { addExceptions: ['Merge this'] }, { actor: 'auto_refine' })
  await h.broker.entries.update(locked.entryId, { prefer: 'Do not merge this' }, { actor: 'auto_refine' })
  await h.settle()
  const item = title => h.one(n => n.type === 'article' && textOf(n).includes(title), `card ${title}`)
  await h.review('Keep this trial')
  await h.click('Keep & promote', item('Keep this trial'))
  assert.equal((await h.broker.getEntry(kept)).status, 'active')
  await h.review('Withdraw this trial')
  await h.click('Withdraw & suppress', item('Withdraw this trial'))
  assert.equal((await h.broker.getEntry(withdrawn)).status, 'trial')
  await h.confirm('Withdraw & suppress')
  assert.equal((await h.broker.getEntry(withdrawn)).status, 'rejected')
  assert.ok((await h.broker.entries.listSuppressions()).some(item => item.entryId === withdrawn.entryId))
  await h.tab('Pending review')
  await h.review('Adopt this candidate')
  await h.click('Adopt', item('Adopt this candidate'))
  assert.equal((await h.broker.getEntry(adopted)).status, 'active')
  await h.review('Suppress this candidate')
  await h.click('Dismiss & suppress', item('Suppress this candidate'))
  await h.confirm('Dismiss & suppress')
  assert.equal((await h.broker.getEntry(rejected)).status, 'rejected')
  await h.review('Do not merge this')
  const suggestion = text => h.one(n => n['data-review'] === 'update' && textOf(n).includes(text), 'suggestion')
  assert.match(textOf(item('Locked')), /Original reason for keeping patches small/)
  assert.equal(textOf(h.one(n => n.type === 'del', 'existing preference', suggestion('Do not merge this'))), 'Locked')
  assert.equal(textOf(h.one(n => n.type === 'ins', 'proposed preference', suggestion('Do not merge this'))), 'Do not merge this')
  await h.review('Merge this')
  await h.click('Merge suggestion', suggestion('Merge this'))
  await h.review('Do not merge this')
  await h.click('Ignore', suggestion('Do not merge this'))
  assert.equal((await h.broker.getEntry(locked)).prefer, 'Locked')
  assert.deepEqual((await h.broker.getEntry(locked)).exceptions, ['Generated changes', 'Merge this'])
  assert.deepEqual((await h.broker.getEntry(locked)).pendingSuggestions, [])
  await h.review('Edit this candidate')
  await h.click('Edit & adopt', item('Edit this candidate'))
  h.change(h.fields()[0], 'Refined candidate')
  await h.save()
  assert.equal((await h.broker.getEntry(edited)).status, 'active')
  assert.equal((await h.broker.getEntry(edited)).prefer, 'Refined candidate')
  assert.equal((await h.broker.getEntry(edited)).revision, 2, 'edit and adoption are one revision')
  assert.equal(h.counts.at(-1)[0], 0)
})

test('legacy confirmation reports imported/skipped and leaves the source byte-identical', async t => {
  const h = await mount(t, { seedLegacy: true })
  const before = readFileSync(h.legacy)
  // Seed one already-imported preference, so both counts are checked on the UI.
  await h.broker.importLegacyDecision()
  const tree = await h.settle()
  assert.match(textOf(tree), /Import preferences from Decision Assistant/)
  await h.click('Review import')
  assert.ok(h.syncDialog().ref.current.open)
  const close = h.one(n => n.type === 'button' && n['aria-label'] === 'Close', 'sync close', h.syncDialog())
  assert.equal(h.focused(), close.target)
  await h.click('Import from Decision Assistant', h.syncDialog())
  assert.equal(h.calls.filter(call => call.name === 'importLegacyDecision').length, 0)
  await h.click('Cancel', h.dialog())
  await h.click('Import from Decision Assistant', h.syncDialog())
  const after = await h.confirm('Import now')
  assert.match(textOf(after), /Imported 0 preference\(s\) \(1 already present\)/)
  assert.equal(h.all(n => n.type === 'button' && textOf(n) === 'Import from Decision Assistant').length, 0)
  assert.deepEqual((await h.broker.entries.list()).map(({ prefer, status, userLocked }) => ({ prefer, status, userLocked })), [{ prefer: 'Prefer short release notes', status: 'active', userLocked: true }])
  assert.deepEqual(readFileSync(h.legacy), before)
})

test('compact drill-in tracks the 200% visual viewport without page timers or body manipulation', async t => {
  const source = readFileSync(new URL('../../lib/client.taste-page.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\bsetInterval\b|\bsetTimeout\b|document\??\.body|@deepseek-ai\//)
  const listeners = new Map()
  const viewport = {
    scale: 2, width: 180, height: 385, offsetLeft: 12, offsetTop: 18,
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: (name, callback) => { assert.equal(listeners.get(name), callback); listeners.delete(name) },
  }
  const h = await mount(t, { bound: false, registry: false, visualViewport: viewport })
  await h.broker.createEntry(tuple)
  const page = await h.settle()
  assert.equal(page['data-visual-viewport'], 'compact')
  assert.deepEqual(page.style, { position: 'fixed', left: '12px', top: '18px', width: 180, height: 385, margin: 0, maxWidth: 'none', maxHeight: 'none', zIndex: 1000 })
  const drillIn = () => h.one(n => n['data-drill-in'] !== undefined, 'master-detail')['data-drill-in']
  assert.equal(drillIn(), false)
  await h.select(tuple.prefer)
  assert.equal(drillIn(), true)
  await h.click('Back to list')
  assert.equal(drillIn(), false)
  await h.click('+ New preference')
  const scope = h.selectField('Applies to')
  assert.deepEqual(h.all(n => n.type === 'option', scope).map(textOf), ['Global'])
  assert.match(textOf(h.render()), /Add a folder as a workspace in Harness/)
  h.change(h.fields()[0], 'Unsaved draft')
  await h.click('Back to list')
  await h.confirm('Discard changes')
  assert.equal(h.fields().length, 0)
  viewport.offsetLeft = 21
  listeners.get('scroll')()
  assert.equal(h.render().style.left, '21px')
  viewport.scale = 1
  listeners.get('resize')()
  assert.equal(h.render().style, undefined)
  assert.equal(page['data-compact'], true)
  assert.match(uiCss(page), /data-compact="true"\] \.weir-ui-page-inner \{ height: auto; min-height: 100%; overflow: visible/)
  assert.match(uiCss(page), /@media \(max-width: 760px\)[\s\S]*data-drill-in="true"\] \.weir-ui-record-list \{ display: none; \}/)
  h.cleanup()
  assert.equal(listeners.size, 0)
  function uiCss(tree) { return tree.children[0].children }
})

test('Auto-answer history tab lists records in reverse chronological order and supports acknowledge, correct, and preference jump', async t => {
  const h = await mount(t, { language: 'zh' })
  const trialPref = await h.broker.entries.create({ ...tuple, prefer: '优先最小改动', status: 'trial' })
  const activePref = await h.broker.entries.create({ ...tuple, prefer: '直接硬替换', status: 'active' })
  const q1 = [{ id: 'q1', question: '是否直接替换旧字段？', options: [{ label: '直接替换' }, { label: '保留兼容' }] }]
  const q2 = [{ id: 'q2', question: '要不要拆成小补丁？', options: [{ label: '小补丁' }, { label: '大补丁' }] }]

  const flight1 = h.broker.graceCoordinator.startGrace({
    rootSessionId: 'fixture-session',
    callId: 'hist-1',
    questions: q1,
    proposedAnswers: [{ id: 'q1', selected: ['直接替换'] }],
    rationale: '命中直接硬替换偏好。',
    citedEntryIds: [activePref.entryId],
    citedEntries: [activePref],
    minMs: 5000,
    maxMs: 8000,
  })
  const row1 = await h.broker.waitForCase({ sessionId: 'fixture-session', callId: 'hist-1', afterUpdatedAt: -1 })
  await h.broker.applyCaseNow({ caseId: row1.caseId })
  await flight1

  const flight2 = h.broker.graceCoordinator.startGrace({
    rootSessionId: 'other-session',
    callId: 'hist-2',
    questions: q2,
    proposedAnswers: [{ id: 'q2', selected: ['小补丁'] }],
    rationale: '命中试运行最小改动偏好。',
    citedEntryIds: [trialPref.entryId],
    citedEntries: [trialPref],
    minMs: 5000,
    maxMs: 8000,
  })
  const row2 = await h.broker.waitForCase({ sessionId: 'other-session', callId: 'hist-2', afterUpdatedAt: -1 })
  await h.broker.applyCaseNow({ caseId: row2.caseId })
  await flight2

  await h.settle()
  assert.deepEqual(h.all(n => n.type === 'button', h.one(n => n.type === 'nav', 'nav')).map(textOf), ['生效中2', '待确认0', '已停用与抑制0', '代答记录2'])

  let tree = await h.tab('代答记录')
  const cards = h.all(n => n['data-history-state'] === 'applied')
  assert.equal(cards.length, 2)
  const list = h.one(n => n['data-taste-history'] === 'true', 'history')
  assert.deepEqual(Array.from(list.children, card => card.type), ['article', 'article'])
  for (const [i, card] of cards.entries()) {
    assert.equal(card.className, 'weir-taste-history-record')
    assert.equal(textOf(h.one(n => n.className === 'weir-taste-history-answer-value', 'answer', card)), i ? '直接替换' : '小补丁')
    assert.equal(textOf(h.one(n => n.className === 'weir-taste-cited-chip', 'citation', card)), (i ? activePref : trialPref).prefer)
    const footer = h.one(n => n.type === 'footer', 'feedback', card)
    assert.match(textOf(footer), /事后纠正/)
    assert.equal(textOf(footer).includes('认可并转正试运行偏好'), i === 0)
  }
  // Reverse chronological order: hist-2 first, hist-1 second
  assert.match(textOf(cards[0]), /要不要拆成小补丁？/)
  assert.match(textOf(cards[0]), /小补丁/)
  assert.doesNotMatch(textOf(cards[0]), /命中试运行最小改动偏好/)
  await h.click('依据', cards[0])
  assert.match(textOf(h.all(n => n['data-history-state'] === 'applied')[0]), /命中试运行最小改动偏好/)
  assert.match(textOf(cards[1]), /是否直接替换旧字段？/)
  assert.match(textOf(cards[1]), /当前会话/)
  assert.equal(textOf(cards[1]).split(q1[0].question).length - 1, 1)
  assert.match(textOf(cards[1]), /已应用回答直接替换/)
  assert.doesNotMatch(textOf(cards[1]), /拟定回答/)

  // Acknowledge & promote trial on the first record
  tree = await h.click('认可并转正试运行偏好', cards[0])
  assert.equal((await h.broker.entries.get(trialPref.entryId)).status, 'active')
  assert.match(textOf(tree), /已认可/)

  // Post-apply correction on the second record
  const secondCard = h.all(n => n['data-history-state'] === 'applied')[1]
  tree = await h.click('事后纠正', secondCard)
  assert.deepEqual(h.all(n => n['data-variant'] === 'primary').map(textOf), ['发送纠正'])
  await h.click(h.props.t('tasteSyncButton'))
  assert.equal(h.all(n => n['data-variant'] === 'primary').length, 0)
  h.syncDialog().onCancel({ preventDefault() {} })
  await h.settle()
  assert.deepEqual(h.all(n => n['data-variant'] === 'primary').map(textOf), ['发送纠正'])
  const noteField = h.one(n => n.type === 'textarea', 'history correction textarea')
  const editingCards = h.all(n => n['data-history-state'] === 'applied')
  assert.equal(h.all(n => n.type === 'textarea', editingCards[0]).length, 0)
  assert.equal(h.one(n => n.type === 'textarea', 'second card editor', editingCards[1]), noteField)
  h.change(noteField, '这次例外需要保留兼容一天')
  h.change(h.search(), 'no such note')
  assert.equal(h.fields().length, 0)
  await h.click('清空筛选')
  assert.equal(h.fields()[0].value, '这次例外需要保留兼容一天')
  await h.click(h.props.t('tasteNewPreference'))
  await h.click('取消')
  assert.equal(h.fields()[0].value, '这次例外需要保留兼容一天')
  tree = await h.click('发送纠正')
  assert.match(textOf(tree), /已纠正/)
  assert.deepEqual(h.all(n => n['data-variant'] === 'primary').map(textOf), [h.props.t('tasteNewPreference')])

  // Clicking a cited preference chip jumps to Active tab with that preference selected
  const chip = h.one(n => n.type === 'button' && textOf(n) === '直接硬替换', 'cited preference chip')
  chip.onClick()
  tree = await h.settle()
  assert.equal(textOf(h.one(n => n.type === 'h3' && n.className === 'weir-taste-prefer-heading', 'selected preference heading')), '直接硬替换')
})

test('an applied History citation follows a preference into Disabled without changing the store', async t => {
  const h = await mount(t)
  const preference = 'Review one change at a time'
  const entry = await h.broker.createEntry({ entry: { ...tuple, prefer: preference }, target: { scope: 'workspace', workspaceId: h.workspaces[0].id } })
  const flight = h.broker.graceCoordinator.startGrace({
    rootSessionId: 'fixture-session', callId: 'disable-citation', questions: [{ id: 'q', question: 'Split the review?' }],
    proposedAnswers: [{ id: 'q', selected: ['Split it'] }], rationale: 'The preference favors small reviews.',
    citedEntryIds: [entry.entryId], citedEntries: [entry], minMs: 5000, maxMs: 8000,
  })
  const record = await h.broker.waitForCase({ sessionId: 'fixture-session', callId: 'disable-citation', afterUpdatedAt: -1 })
  await h.broker.applyCaseNow({ caseId: record.caseId })
  await flight

  await h.settle()
  await h.tab('Auto-answer history')
  await h.click(preference)
  assert.equal(h.focused(), h.one(n => n.type === 'h2' && textOf(n) === `When${tuple.when}`, 'active context heading').target)
  assert.equal(textOf(h.one(n => n.className === 'weir-taste-prefer-heading', 'cited preference')), preference)
  await h.click('More')
  await h.click('Disable')
  const before = (await h.broker.getEntry({ entryId: entry.entryId }))
  assert.equal(before.status, 'disabled')
  await h.tab('Disabled & suppressed')
  h.change(h.search(), 'does-not-match')
  await h.tab('Auto-answer history')
  h.change(h.search(), 'small reviews')
  const calls = h.calls.length
  await h.click(preference)
  const currentTab = h.one(n => n.type === 'button' && n['aria-pressed'] === true, 'selected tab', h.one(n => n.type === 'nav', 'nav'))
  assert.equal(textOf(currentTab), 'Disabled & suppressed1')
  const disabledRow = h.one(n => n.type === 'article' && textOf(n).includes(preference), 'cited disabled row')
  assert.match(textOf(disabledRow), /Writing.*writing-a.*current.* · When reviewing patches/)
  assert.equal(h.focused(), disabledRow.target)
  assert.equal(h.calls.length, calls, 'following a citation is local navigation')
  assert.deepEqual((await h.broker.getEntry({ entryId: entry.entryId })), before)
  await h.click('Restore filters')
  assert.equal(h.search().value, 'does-not-match')
  assert.equal(h.all(n => n.type === 'article').length, 0)
  await h.tab('Auto-answer history')
  assert.equal(h.search().value, 'small reviews')
})

test('quiet decay disclosure offers editing and disabling without adding to the sidebar badge', async t => {
  const h = await mount(t, { language: 'zh' })
  const stale = await h.broker.createEntry({ ...tuple, prefer: '需要检视的偏好' })
  const db = new DatabaseSync(h.broker.databasePath())
  try { db.prepare('UPDATE taste_entries SET updated_at=?, overridden_count=2 WHERE entry_id=?')
    .run(Date.now() - 61 * 86_400_000, stale.entryId) } finally { db.close() }
  await h.settle()
  assert.equal(h.counts.at(-1)[0], 0)
  assert.equal(h.button('建议检视的偏好（1 条）')['aria-expanded'], false)
  let tree = await h.click('建议检视的偏好（1 条）')
  assert.match(textOf(tree), /已被纠正 2 次.*已有 61 天未使用/)
  const panel = h.one(n => n.role === 'region' && n['aria-label'] === '建议检视的偏好（1 条）', 'decay panel')
  const suggestion = h.one(n => n.type === 'article' && n.className === 'weir-taste-decay-item', 'decay card', panel)
  assert.ok(textOf(suggestion).includes(stale.prefer))
  const edit = h.all(n => n.type === 'button', suggestion)[0]
  edit.onClick({ currentTarget: null })
  await h.settle()
  assert.ok(h.fields().some(field => field.value === stale.prefer))
  await h.click(h.props.t('tasteCancel'))
  tree = await h.click(h.props.t('tasteDisable'), h.one(n => n.role === 'region' && n['aria-label'] === '建议检视的偏好（1 条）', 'decay panel'))
  assert.equal((await h.broker.entries.get(stale.entryId)).status, 'disabled')
  assert.doesNotMatch(textOf(tree), /建议检视的偏好/)
  assert.equal(h.counts.at(-1)[0], 0)
})

test('Data & Sync exports, previews, validates pasted input, then imports from a file and reloads', async t => {
  let fail = false
  const h = await mount(t, { bound: false, beforeRpc(name) { if (fail && name === 'overview') throw Error('offline') } })
  await h.broker.createEntry(tuple)
  await h.settle()
  assert.equal(h.button('Data & Sync')['aria-haspopup'], 'dialog')
  assert.equal(h.all(n => n.type === 'dialog').length, 0)
  await h.click('Data & Sync')
  assert.equal(h.syncDialog().ref.current.open, true)
  assert.equal(h.button('+ New preference')['data-variant'], 'secondary')
  const copied = []
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => copied.push(text) } })
  t.after(() => { if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard); else delete navigator.clipboard })
  const action = key => h.one(n => n.type === 'button' && n['data-action'] === key, `${key} action`, h.syncDialog())
  for (const [key, method, expectedStatus, expectedPreview] of [
    ['export-markdown', 'exportMarkdown', /Saved taste-preferences-.*\.md \(1 preferences\)/, /# Preferences & Taste/],
    ['export-json', 'exportJsonBackup', /Saved taste-backup-.*\.json \(1 preferences, 1 revisions, 0 suppressions\)/, /weir-taste-backup/],
    ['export-ops', 'exportSyncOps', /Saved taste-ops-.*\.jsonl \(1 operations\)/, /weir-taste-op/],
  ]) {
    await action(key).onClick()
    const tree = await h.settle()
    assert.equal(h.calls.at(-1).name, method)
    assert.deepEqual(h.calls.at(-1).args, {})
    assert.match(textOf(tree), expectedStatus)
    const preview = h.button('Export preview')
    if (!preview['aria-expanded']) await h.click('Export preview')
    const bytes = textOf(h.one(n => n.type === 'pre', 'copyable preview', h.syncDialog()))
    assert.match(bytes, expectedPreview)
    await h.click('Copy export', h.syncDialog())
    assert.equal(copied.at(-1), bytes)
  }
  await action('open-import-ops').onClick()
  await h.settle()
  const field = () => h.one(n => n.type === 'textarea', 'JSONL draft')
  assert.equal(action('import-ops').disabled, true)
  assert.deepEqual(h.all(n => n['data-variant'] === 'primary').map(textOf), ['Confirm import'])
  h.change(field(), 'malformed JSONL')
  const form = () => h.one(n => n.type === 'form', 'import form')
  const submit = async () => { await form().onSubmit({ preventDefault() {} }); return h.settle() }
  let tree = await submit()
  assert.match(textOf(tree), /This sync package is invalid. No preferences were changed./)
  assert.equal(field().value, 'malformed JSONL')
  assert.deepEqual(h.calls.at(-1).args, { jsonl: 'malformed JSONL' })
  assert.equal((await h.broker.entries.list()).length, 1)
  assert.equal(h.refreshes.length, 0)

  const source = new TasteBroker({ profileContext: h.broker.profileContext, config: { tasteStorePath: join(h.broker.databasePath(), '..', '..', 'source') } })
  t.after(() => source.close())
  const incoming = await source.createEntry({ ...tuple, prefer: 'Preference from another device' })
  const { jsonl } = (await source.exportSyncOps({ writeFile: false }))
  const chooser = h.one(n => n.type === 'input' && n.inputType === 'file', 'file chooser')
  assert.equal(chooser.accept, '.jsonl,.txt,application/x-ndjson')
  const fileStatus = () => h.one(n => n.id === chooser['aria-describedby'], 'file status')
  assert.equal(textOf(fileStatus()), 'No file selected')
  const name = 'preferences-from-another-device.jsonl'
  await chooser.onChange({ currentTarget: { files: [{ name, size: Buffer.byteLength(jsonl), text: async () => jsonl }] } })
  await h.settle()
  assert.equal(textOf(fileStatus()), name)
  assert.equal(field().value, jsonl)
  fail = true
  tree = await submit()
  assert.equal(h.button('Refresh', h.syncDialog()).disabled, undefined)
  assert.equal(action('open-import-ops').disabled, true)
  assert.equal(h.all(n => n['data-action'] === 'import-ops').length, 0)
  fail = false
  tree = await h.click('Refresh', h.syncDialog())
  assert.equal(h.calls.filter(call => call.name === 'importSyncOps' && call.args.jsonl === jsonl).length, 1)
  assert.match(textOf(tree), /Created 1, merged 0, skipped 0, protected by user lock 0/)
  assert.equal(h.all(n => n.type === 'textarea').length, 0)
  assert.equal((await h.broker.entries.get(incoming.entryId)).prefer, incoming.prefer)
  assert.ok(h.row(incoming.prefer))
  assert.equal(h.refreshes.length, 1)
  assert.ok(h.calls.some(call => call.name === 'importSyncOps' && call.args.jsonl === jsonl))
  const trigger = h.button('Data & Sync').target
  let escapePrevented = false
  h.syncDialog().onCancel({ preventDefault() { escapePrevented = true } })
  await h.settle()
  assert.ok(escapePrevented)
  assert.equal(h.all(n => n.type === 'dialog').length, 0)
  assert.equal(h.focused(), trigger)
  await h.click('Data & Sync')
  h.syncDialog().onClick({ target: h.syncDialog().target, clientX: -1, clientY: -1 })
  await h.settle()
  assert.equal(h.all(n => n.type === 'dialog').length, 0)
  assert.equal(h.focused(), trigger)
})


for (const language of ['zh', 'en']) test(`compact core meter distinguishes loaded entries from the whole list (${language})`, async t => {
  const h = await mount(t, { language, visualViewport: { scale: 2, width: 180, height: 385 }, config: () => ({ tasteHotMaxEntries: 20 }) })
  for (const [i, tier] of ['hot', 'auto', 'auto', 'auto', 'warm'].entries()) await h.broker.createEntry({ ...tuple, tier, prefer: `Review ${i}` })
  assert.equal((await h.settle())['data-compact'], true)
  const label = language === 'zh' ? '核心品味卡' : 'Core card'
  const meter = h.one(n => n.role === 'meter', 'core card')
  const part = suffix => h.one(n => n.className === `weir-taste-capacity-${suffix}`, suffix, meter)
  assert.equal(textOf(part('label')), label)
  assert.equal(meter['aria-label'], label)
  assert.equal(textOf(part('ratio')), '4/20')
  assert.equal(meter['aria-valuenow'], 4)
  assert.equal(meter['aria-valuemax'], 20)
  assert.equal(part('pinned').style.width, '5%')
  assert.equal(part('auto').style.width, '15%')
  assert.equal(meter.title, meter['aria-valuetext'])
  assert.ok(meter.title.includes(String((await h.broker.overview({ sessionId: 'fixture-session' })).hotCard.estimatedTokens)))
})
test('capacity shows authoritative pinned, automatic and token occupancy, including an empty disabled card', async t => {
  const config = { tasteHotMaxEntries: 4, tasteHotMaxTokens: 540 }
  let validBudget = true
  const h = await mount(t, { config: () => config, projectOverview: value => validBudget ? value : { ...value, hotCard: { maxEntries: 4 } } })
  const pin = await h.broker.createEntry({ ...tuple, tier: 'hot' })
  const auto = await h.broker.createEntry({ ...tuple, tier: 'auto', prefer: 'Prefer targeted integration tests' })
  await h.broker.createEntry({ ...tuple, tier: 'warm', prefer: 'Unbounded zoom references' })
  await h.settle()
  const meter = () => h.one(n => n.role === 'meter', 'core card capacity')
  assert.equal(textOf(meter()), 'Core card2/4')
  assert.equal(meter()['aria-valuenow'], 2)
  assert.equal(meter()['aria-valuemax'], 4)
  const { hotCard } = await h.broker.overview({ sessionId: 'fixture-session' })
  assert.equal(meter().title, meter()['aria-valuetext'])
  assert.match(meter().title, new RegExp(`1 pinned.*${hotCard.estimatedTokens}/540 tokens`))
  assert.equal(h.one(n => n.className === 'weir-taste-capacity-pinned', 'pinned segment').style.width, '25%')
  assert.equal(h.one(n => n.className === 'weir-taste-capacity-auto', 'automatic segment').style.width, '25%')
  await h.select(pin.prefer)
  const detail = h.one(n => n.className === 'weir-taste-detail-card', 'detail')
  assert.equal(textOf(detail).split(pin.prefer).length - 1, 1)

  config.tasteLearningEnabled = false
  await h.choose('Placement', 'warm') // Real mutation reloads both list and overview.
  assert.equal(textOf(meter()), 'Core card0/4')
  assert.match(meter().title, /0\/540 tokens/)
  validBudget = false
  await h.select(auto.prefer)
  await h.choose('Placement', 'hot')
  assert.equal(h.all(n => n.role === 'meter').length, 0, 'do not invent a cap when a field is missing')
})

test('advanced filter, tier radio arrows and clearing filters leave focus on a useful control', async t => {
  const h = await mount(t)
  await h.settle()
  assert.match(textOf(h.render()), /No preferences yet/)
  const entry = await h.broker.createEntry(tuple)
  // Deliver a data-change notification through the page's real refresh hook.
  h.props.subscribePendingChanges = notify => { notify(); return () => {} }
  await h.settle()
  await h.click('More filters')
  const tierFilter = h.one(n => n.type === 'select' && n['aria-label'] === 'Priority', 'tier filter')
  h.change(tierFilter, 'auto')
  await h.select(entry.prefer)
  const current = h.radio('Placement', 'auto')
  assert.equal(current['aria-checked'], true)
  assert.equal(current.tabIndex, 0)
  assert.equal(h.radio('Placement', 'hot').tabIndex, -1)
  assert.equal(h.all(n => n.type === 'select' && n['aria-label'] === 'Placement').length, 0)
  let prevented = false
  await current.onKeyDown({ key: 'ArrowLeft', preventDefault() { prevented = true } })
  const filtered = await h.settle()
  assert.ok(prevented)
  assert.equal((await h.broker.getEntry(entry)).tier, 'hot')
  assert.deepEqual(h.calls.find(call => call.name === 'setTier').args, { entryId: entry.entryId, expectedRevision: entry.revision, tier: 'hot' })
  assert.match(textOf(filtered), /No active preferences match/)
  assert.equal(textOf(h.one(n => n['aria-live'] === 'polite', 'placement announcement')), 'Moved to Pinned Saved outside the current results.')
  const search = h.one(n => n.inputType === 'search', 'search')
  assert.equal(h.focused(), search.target)
  await h.click('Clear filters', h.one(n => n.className === 'weir-taste-empty-box', 'no matches'))
  assert.ok(h.row(entry.prefer))
  assert.equal(h.focused(), search.target)
})


test('a preference without exceptions has exactly four reading fields', async t => {
  const h = await mount(t)
  const entry = await h.broker.createEntry({ ...tuple, exceptions: [] })
  await h.settle()
  assertReading(h, entry, false)
})
function assertReading(h, entry, zh, snapshot) {
  const reading = h.one(n => n.className === 'weir-taste-reading', 'complete reading', snapshot)
  const names = ['when', 'over', 'prefer', 'because']
  if (entry.exceptions?.length) names.push('exceptions')
  const labels = zh ? ['适用情境', '相较于', '更偏好', '背后理由', '例外情形'] : ['When', 'Compared with', 'Prefer', 'Because', 'Exceptions']
  const fields = Array.from(reading.children).filter(Boolean)
  assert.equal(reading['data-snapshot'], Boolean(snapshot))
  assert.deepEqual(fields.map(field => field['data-read-field']), names)
  fields.forEach((field, i) => {
    assert.match(field.className, /\bweir-taste-read-field\b/)
    assert.equal(field.children.length, 2)
    const [label, body] = field.children
    assert.equal(label.className, 'weir-taste-read-label')
    assert.equal(label.children, labels[i])
    if (names[i] === 'exceptions') {
      assert.equal(body.type, 'ul')
      assert.equal(body.className, 'weir-taste-text-list')
      assert.deepEqual(Array.from(body.children, item => [item.type, textOf(item)]), entry.exceptions.map(value => ['li', value]))
    } else assert.equal(textOf(body), entry[names[i]])
  })
  assert.equal(fields[0].type, snapshot ? 'p' : 'h2')
  assert.match(fields[0].className, /\bweir-taste-context-heading\b/)
  assert.equal(fields[2].children[1].type, snapshot ? 'p' : 'h3')
  assert.equal(fields[2].children[1].className, 'weir-taste-prefer-heading')
}
for (const language of ['zh', 'en']) test(`active and candidate summaries preserve context before action and separate hidden hits (${language})`, async t => {
  const h = await mount(t, { language })
  const zh = language === 'zh'
  const when = zh ? '当提交前检查时' : 'Before committing'
  const prefer = zh ? '先运行测试' : 'Run tests first'
  const entry = { ...tuple, when, prefer, exceptions: ['Local only', 'Offline'] }
  await h.broker.createEntry(entry)
  await h.broker.entries.create({ ...entry, actor: 'auto_extract', status: 'candidate' })
  await h.settle()
  for (const pending of [false, true]) {
    if (pending) await h.tab(zh ? '待确认' : 'Pending review')
    const rowText = () => textOf(h.row(prefer))
    assert.ok(rowText().startsWith(when + prefer))
    assert.doesNotMatch(rowText(), /Batch|Focused|Offline/)
    assertReading(h, entry, zh)
    for (const [query, label, value] of [['Batch', zh ? '相较于' : 'Compared with', tuple.over], ['Focused', zh ? '背后理由' : 'Because', tuple.because], ['Offline', zh ? '例外情形' : 'Exceptions', 'Offline']]) {
      h.change(h.search(), query)
      assert.ok(rowText().includes(`${when}${prefer}${label}: ${value}`), rowText())
      assert.equal(rowText().split(value).length, 2)
    }
  }
})
for (const language of ['zh', 'en']) test(`long trial cards keep direct actions separate from reading (${language})`, async t => {
  const h = await mount(t, { language })
  const zh = language === 'zh'
  const keep = zh ? '保留转正' : 'Keep & promote'
  const edit = zh ? '编辑' : 'Edit'
  const when = (zh ? '审阅多工作区的变更时，' : 'When reviewing cross-workspace changes, ').repeat(4).trim()
  const entries = []
  for (let i = 0; i < 12; i++) {
    const prefer = `${i}: ${(zh ? '先单独核对每项变更。' : 'Review each change independently. ').repeat(5).trim()}`
    entries.push(await h.broker.entries.create({ ...tuple, prefer, when, status: 'trial', actor: 'auto_extract' }))
  }
  await h.settle()
  const cards = () => h.all(n => n.className === 'weir-taste-result')
  assert.equal(cards().length, entries.length)
  const selected = h.one(n => n.className === 'weir-taste-result' && n['data-selected'], 'current card')
  for (const card of cards()) {
    const row = h.one(n => n.className === 'weir-taste-row', 'row', card)
    const title = textOf(h.one(n => n.type === 'strong' && n.className.includes('weir-ui-clamp-2'), 'title', row))
    assert.ok(entries.some(entry => entry.prefer === title))
    assert.equal(h.all(n => n.type === 'button', row).length, 1)
    assert.equal(h.one(n => n.title === when, 'context', row).title, when)
    assert.ok(textOf(row).startsWith(when + title))
    const meta = h.one(n => n.className === 'weir-taste-row-when', 'metadata', row)
    assert.equal(textOf(h.one(n => n.className === 'weir-taste-trial-mark', 'trial', meta)), zh ? '试运行' : 'Trial')
    for (const [action, icon, label, tooltip] of [['keep', 'check', keep, keep], ['edit-row', 'edit', `${edit}${zh ? '：' : ': '}${title}`, edit]]) {
      const button = h.action(action, card)
      assert.equal(button.tabIndex, card === selected ? 0 : -1)
      assert.equal(button['aria-label'], label)
      assert.equal(button.title, tooltip)
      assert.equal(textOf(button), '')
      h.one(n => n['data-weir-icon'] === icon, icon, button)
    }
  }
  const title = textOf(h.one(n => n.type === 'strong', 'selected title', selected))
  assertReading(h, entries.find(entry => entry.prefer === title), zh)
  assert.equal(h.button(keep)['data-variant'], 'primary')
  await h.invoke(h.action('keep', selected))
  assert.equal((await h.broker.getEntry(entries.find(entry => entry.prefer === title))).status, 'active')
  const other = cards().find(card => textOf(h.one(n => n.type === 'strong', 'row title', card)) !== title)
  await h.invoke(h.action('edit-row', other))
  assert.equal(h.fields()[0].value, textOf(h.one(n => n.type === 'strong', 'edited preference', other)))
})
test('one trial list: conditional counts, direct promotion, cancellable withdrawal and last-trial exit', async t => {
  const h = await mount(t)
  for (const prefer of ['Trial A', 'Trial B', 'Trial C', 'Trial D']) {
    await h.broker.entries.create({ ...tuple, prefer, status: 'trial', actor: 'auto_extract' })
  }
  await h.settle()
  assert.equal(h.all(n => n.className === 'weir-taste-trial-strip').length, 0)
  assert.equal(h.all(n => n.className === 'weir-taste-row').length, 4)
  assert.equal(h.all(n => n['data-taste-action'] === 'keep').length, 4)
  h.change(h.search(), 'not a match')
  assert.equal(textOf(h.action('trials')), 'Trials only · 0')
  h.change(h.search(), 'Trial')
  await h.click('Trials only · 4')
  for (const title of ['Trial A', 'Trial B', 'Trial C']) {
    await h.invoke(h.action('keep', h.one(n => n.className === 'weir-taste-result' && textOf(n).includes(title), title)))
  }
  assert.equal(h.all(n => n.className === 'weir-taste-row').length, 1)
  await h.select('Trial D')
  await h.click('Withdraw & suppress')
  await h.click('Cancel', h.dialog())
  assert.equal(h.calls.filter(call => call.name === 'setStatus').length, 3)
  await h.click('Withdraw & suppress')
  await h.confirm('Withdraw & suppress')
  assert.equal(h.all(n => n.className === 'weir-taste-row').length, 0)
  await h.click('Trials only · 0')
  assert.equal(h.search().value, 'Trial')
  assert.equal(h.all(n => n.className === 'weir-taste-row').length, 3)
})

test('history labels every non-applied state as proposed and separates a multi-question record', async t => {
  const h = await mount(t)
  const questions = [{ id: 'first', question: 'First question?' }, { id: 'second', question: 'Second question?' }]
  const proposedAnswers = [{ id: 'second', selected: ['Second proposal'] }, { id: 'first', selected: ['First proposal'] }]
  const states = ['grace_countdown', 'held', 'cancelled', 'interrupted', 'applied']
  for (const state of states) {
    const { caseId } = await h.broker.autoAnswerStore.createCase({ rootSessionId: 'fixture-session', callId: state, questions,
      proposedAnswers, rationale: 'A case rationale', citedEntryIds: [], graceMs: 5000 })
    if (state !== 'grace_countdown') {
      const finalAnswers = [{ id: 'first', selected: ['First final'] }, { id: 'second', selected: ['Second final'] }]
      await h.broker.autoAnswerStore.transitionCase(caseId, ['grace_countdown'], { state, ...(state === 'applied' ? { finalAnswers } : {}) })
    }
  }
  await h.settle()
  await h.tab('Auto-answer history')
  for (const state of states) {
    const card = h.one(n => n['data-history-state'] === state, state)
    const text = textOf(card)
    const applied = state === 'applied'
    const pairs = h.all(n => n.className === 'weir-taste-history-answer', card)
    assert.equal(pairs.length, 2)
    for (const [i, pair] of pairs.entries()) {
      assert.equal(pair['data-applied'], applied)
      assert.equal(textOf(pair), questions[i].question + (applied ? 'Applied answer' : 'Proposed answer') +
        (i ? 'Second' : 'First') + (applied ? ' final' : ' proposal'))
    }
    assert.equal(h.all(n => n.type === 'footer', card).length, applied ? 1 : 0)
    assert.equal(textOf(h.one(n => n.type === 'h2', 'history heading', card)), '2 questions')
    assert.equal(text.split(questions[0].question).length - 1, 1)
    assert.equal(text.split(questions[1].question).length - 1, 1)
    assert.match(text, state === 'applied' ? /Applied answerFirst final/ : /Proposed answerFirst proposal/)
    assert.doesNotMatch(text, state === 'applied' ? /proposal/ : /Applied answer/)
  }
})

for (const bound of [true, false]) test(`concrete scope saves to B ${bound ? 'from A' : 'without an active session'} and an unchanged edit keeps B`, async t => {
  const h = await mount(t, { bound })
  const [a, b] = h.workspaces
  await h.broker.createEntry({ entry: { ...tuple, prefer: 'Always global' }, target: { scope: 'global' } })
  await h.settle()
  await h.click('+ New preference')
  const field = () => h.selectField('Applies to')
  const options = h.all(n => n.type === 'option', field())
  assert.deepEqual(options.map(textOf), ['Global', `Writing — ${a.path}`, `Writing — ${b.path}`])
  assert.equal(field().value, options[bound ? 1 : 0].value)
  h.change(field(), options[2].value)
  for (const [i, key] of ['prefer', 'when', 'over', 'because'].entries()) h.change(h.fields()[i], tuple[key])
  await h.save()
  const inventory = await h.broker.listWorkspaces({})
  const ownerId = inventory.workspaces.find(item => item.workspaceId === b.id).ownerId
  assert.ok(ownerId)
  const [entry] = (await h.broker.listEntries({ ownerId }))
  assert.equal(entry.prefer, tuple.prefer)
  assert.deepEqual(h.calls.find(call => call.name === 'createEntry').args.target, { scope: 'workspace', workspaceId: b.id })
  const meter = () => h.one(n => n.role === 'meter', 'core card').title
  const beforeMeter = meter(), beforeBadge = h.counts.at(-1)[0]
  const filter = h.selectField('Scope')
  const onlyB = h.one(n => n.type === 'option' && textOf(n) === `Writing — ${b.path}`, 'B filter', filter)
  h.change(filter, onlyB.value)
  assert.ok(h.row(tuple.prefer))
  assert.equal(h.all(n => n.className === 'weir-taste-row' && textOf(n).includes('Always global')).length, 0)
  assert.equal(meter(), beforeMeter)
  assert.equal(h.counts.at(-1)[0], beforeBadge)
  const recalls = await h.broker.recall({}, h.broker.agents.get('fixture-session')?.session ?? { id: 'fixture-session', header: { cwd: a.path } })
  assert.deepEqual(recalls.map(row => row.prefer), ['Always global'])
  await h.click('Edit')
  const current = h.one(n => n.type === 'option' && n.value === field().value, 'selected B scope', field())
  assert.equal(textOf(current), `Writing — ${b.path}`)
  h.change(h.fields()[0], 'Edited in place')
  await h.save()
  assert.equal((await h.broker.getEntry(entry)).ownerId, ownerId)
  const update = h.calls.find(call => call.name === 'updateEntry').args
  assert.equal('target' in update, false)
  assert.equal('sessionId' in update, false)
  assert.equal(update.expectedRevision, 1)
})

for (const language of ['en', 'zh']) test(`association confirms replacement, preserves pending edits, and rejects stale previews (${language})`, async t => {
  const h = await mount(t, { language })
  const tr = h.props.t
  const [a, b] = h.workspaces
  const make = (workspaceId, prefer) => h.broker.createEntry({ entry: { ...tuple, prefer }, target: { scope: 'workspace', workspaceId } })
  const first = await make(a.id, 'First Writing preference')
  const second = await make(a.id, 'Second Writing preference')
  const occupied = await make(b.id, 'Other Writing preference')
  // Export from these workspaces, then simulate a new registered folder for A.
  a.id = 'different-registration'
  await h.settle()
  await h.select(first.prefer)
  await h.click(tr('tasteEdit'))
  const scope = h.selectField(tr('tasteFieldScope'))
  assert.match(textOf(h.one(n => n.type === 'option' && n.value === scope.value, 'retained group')), language === 'en' ? /Writing \(not associated\)/ : /Writing（待关联）/)
  h.change(h.fields()[3], 'Updated without a move')
  await h.save()
  assert.equal((await h.broker.getEntry(first)).ownerId, first.ownerId)
  assert.equal((await h.broker.getEntry(first)).revision, 2)
  const before = (await h.broker.listEntries({}))

  await h.click(tr('tasteSyncButton'))
  assert.match(textOf(h.syncDialog()), language === 'en' ? /1 group.*not associated/ : /1 个.*待关联/)
  const target = () => h.selectField(tr('tasteBindingTarget'))
  const pick = workspace => h.change(target(), h.one(n => n.type === 'option' && textOf(n).includes(workspace.path), 'local target', target()).value)
  pick(b)
  await h.click(tr('tasteBindingAction'), h.syncDialog())
  assert.match(textOf(h.dialog()), /Writing.*Writing/)
  assert.equal(h.focused(), h.button(tr('tasteCancel'), h.dialog()).target)
  const origin = h.button(tr('tasteBindingAction'), h.syncDialog()).target
  await h.click(tr('tasteCancel'), h.dialog())
  assert.equal(h.focused(), origin)
  assert.equal(h.calls.filter(call => call.name === 'bindWorkspace').length, 0)

  await h.click(tr('tasteBindingAction'), h.syncDialog())
  // A different client changes the target after the user sees the warning.
  const current = await h.broker.previewWorkspaceBinding({ ownerId: occupied.ownerId, workspaceId: a.id })
  await h.broker.bindWorkspace({ ownerId: occupied.ownerId, workspaceId: a.id, confirmation: current.confirmation })
  let rendered = await h.confirm(tr('tasteBindingConfirm'))
  assert.match(textOf(rendered), language === 'en' ? /association changed/i : /关联.*变化/)
  assert.equal((await h.broker.listEntries({ ownerId: first.ownerId })).length, 2)
  assert.equal((await h.broker.listWorkspaces({})).owners.find(item => item.ownerId === first.ownerId).workspaceId, null)

  pick(b)
  rendered = await h.click(tr('tasteBindingAction'), h.syncDialog())
  assert.equal(h.all(n => n.type === 'dialog').length, 1, 'unoccupied folder needs no extra confirmation')
  assert.match(textOf(rendered), /Writing/)
  assert.equal((await h.broker.listWorkspaces({})).owners.find(item => item.ownerId === first.ownerId).workspaceId, b.id)
  assert.deepEqual((await h.broker.listEntries({})), before, 'association does not mutate either group’s content or revisions')
  assert.equal((await h.broker.getEntry(second)).ownerId, first.ownerId)
})

test('a stale editor target keeps the draft and focuses the scope instead of silently saving globally', async t => {
  let removeB = true
  const h = await mount(t, { beforeRpc(name, args) {
    if (name === 'createEntry' && removeB) {
      assert.deepEqual(args.target, { scope: 'workspace', workspaceId: 'workspace-b' })
      h.workspaces.pop()
      removeB = false
    }
  } })
  await h.settle()
  await h.click('+ New preference')
  const scope = () => h.selectField('Applies to')
  const b = h.one(n => n.type === 'option' && n.value === 'workspace:workspace-b', 'B option', scope())
  h.change(scope(), b.value)
  for (const [i, key] of ['prefer', 'when', 'over', 'because'].entries()) h.change(h.fields()[i], tuple[key])
  const rejected = await h.save()
  assert.match(textOf(rejected), /That workspace is no longer available. Choose another scope./)
  assert.equal(h.focused(), scope().target)
  assert.equal(h.fields()[0].value, tuple.prefer)
  assert.equal((await h.broker.listEntries({})).length, 0)
  h.change(scope(), 'global')
  await h.save()
  const [entry] = (await h.broker.listEntries({}))
  assert.equal(entry.ownerId, null)
  assert.equal(entry.prefer, tuple.prefer)
})


test('wide browsing is read-only, lazy and keyboard reachable; row edit cancels to its origin', async t => {
  let fail = true
  const h = await mount(t, { beforeRpc(name) { if (name === 'listEvidence' && fail) throw Error('offline') } })
  for (let i = 0; i < 15; i++) await h.broker.createEntry({ ...tuple, prefer: `Short change ${i}` })
  await h.settle()
  const rows = () => h.all(n => n.className === 'weir-taste-row')
  const title = () => h.one(n => n.className === 'weir-taste-prefer-heading', 'preview')
  assert.equal(rows().length, 15)
  assert.equal(h.row(textOf(title())), rows()[0])
  assert.equal(h.focused(), undefined)
  assert.equal(h.calls.filter(c => ['listEvidence', 'revisions'].includes(c.name)).length, 0)
  assert.equal(rows().filter(row => row.tabIndex === 0).length, 1)
  assert.equal(h.all(n => n['data-taste-action'] === 'edit-row' && n.tabIndex === 0).length, 1)
  const list = h.one(n => n.className === 'weir-ui-record-list', 'list').target
  list.scrollTop = 100
  rows()[0].onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  await h.settle()
  assert.equal(h.focused(), rows()[1].target)
  assert.equal(rows()[1].tabIndex, 0)
  assert.equal(h.row(textOf(title())), rows()[1])
  const origin = h.all(n => n['data-taste-action'] === 'edit-row')[7]
  await h.invoke(origin)
  assert.equal(h.row(h.fields()[0].value), rows()[7])
  h.change(h.fields()[0], 'new draft')
  assert.ok(rows().every(row => row.disabled))
  await h.click('Cancel')
  await h.click('Cancel', h.dialog())
  assert.equal(h.fields()[0].value, 'new draft')
  await h.click('Cancel')
  await h.confirm('Discard changes')
  assert.equal(h.focused(), origin.target)
  assert.equal(list.scrollTop, 100)
  await h.click('Sources')
  assert.match(textOf(h.one(n => n.className === 'weir-taste-sources-box', 'source')), /could not be loaded/)
  fail = false
  await h.click('Retry')
  assert.match(textOf(h.one(n => n.className === 'weir-taste-sources-box', 'source')), /No source excerpts/)
  await h.click('Doc snippet')
  assert.equal(h.all(n => n.className === 'weir-taste-sources-box').length, 0)
  assert.equal(h.refreshes.length, 0)
})

test('editing outside results retains conditions and a committed write only retries the refresh', async t => {
  let fail = false
  const h = await mount(t, { beforeRpc(name) { if (name === 'listEntries' && fail) throw Error('offline') } })
  const entry = await h.broker.createEntry(tuple)
  await h.settle()
  h.change(h.search(), 'changes small')
  await h.invoke(h.action('edit-row'))
  h.change(h.fields()[0], 'Edited preference')
  fail = true
  await h.save()
  assert.equal((await h.broker.getEntry(entry)).prefer, 'Edited preference')
  assert.match(textOf(h.one(n => n.role === 'alert', 'read failure')), /Saved. Refresh/)
  assert.equal(h.fields().length, 0)
  assert.equal(h.action('edit-row').disabled, true)
  fail = false
  await h.click('Refresh')
  assert.equal(h.calls.filter(c => c.name === 'updateEntry').length, 1)
  assert.equal(h.search().value, 'changes small')
  assert.equal(h.focused(), h.search().target)
  await h.click('View')
  assert.equal(textOf(h.one(n => n.className === 'weir-taste-prefer-heading', 'located preference')), 'Edited preference')
  await h.click('Restore filters')
  assert.equal(h.search().value, 'changes small')
  assert.equal(h.all(n => n.className === 'weir-taste-row').length, 0)
})

test('live revision conflicts retain the original draft and preserve the other write', async t => {
  const h = await mount(t)
  const entry = await h.broker.createEntry(tuple)
  await h.settle()
  await h.click('Edit')
  h.change(h.fields()[0], 'My draft')
  await h.broker.entries.update(entry.entryId, { prefer: 'Other write' }, { actor: 'user' })
  await h.save()
  assert.equal(h.fields()[0].value, 'My draft')
  assert.match(textOf(h.one(n => n.role === 'alert', 'conflict')), /changed elsewhere/)
  assert.equal((await h.broker.getEntry(entry)).prefer, 'Other write')
})

test('pending mounts one source reader, cancels stale responses and keeps per-view queries', async t => {
  let release
  const delayed = new Promise(resolve => { release = resolve })
  let reads = 0
  const h = await mount(t, { beforeRpc(name) { if (name === 'listEvidence' && ++reads === 1) return delayed } })
  for (const prefer of ['First', 'Second']) {
    const item = await h.broker.entries.create({ ...tuple, prefer, status: 'candidate', actor: 'auto_extract' })
    await h.broker.entries.addEvidence({ entryId: item.entryId, excerpt: `${prefer} excerpt`, triggerKind: 'explicit_preference' })
  }
  await h.settle()
  h.change(h.search(), 'active search')
  await h.tab('Pending review')
  const first = h.calls.find(c => c.name === 'listEvidence')
  assert.equal(reads, 1)
  const other = h.one(n => n.className === 'weir-taste-row' && n.tabIndex === -1, 'second candidate')
  await h.invoke(other)
  assert.ok(first.signal.aborted)
  assert.equal(reads, 2)
  release()
  await h.settle()
  const title = textOf(h.one(n => n.className === 'weir-taste-prefer-heading', 'selected candidate'))
  assert.match(textOf(h.one(n => n.className === 'weir-taste-sources-box', 'source')), new RegExp(`${title} excerpt`))
  h.change(h.search(), title)
  assert.equal(h.all(n => n.className === 'weir-taste-row').length, 1)
  await h.tab('Active')
  assert.equal(h.search().value, 'active search')
  await h.tab('Pending review')
  assert.equal(h.search().value, title)
  assert.equal(h.calls.filter(c => c.name === 'listEntries').length, 1)
})

test('narrow keyboard review continues across candidate, two independent updates and one document', async t => {
  let fail = true
  const h = await mount(t, { visualViewport: { scale: 2, width: 180, height: 385 }, beforeRpc(name) {
    if (name === 'acceptSuggestion' && fail) throw Error('offline')
  } })
  const candidate = await h.broker.entries.create({ ...tuple, when: tuple.when.repeat(15), over: tuple.over.repeat(14), prefer: 'Candidate 1', status: 'candidate', actor: 'auto_extract' })
  const locked = await h.broker.createEntry({ ...tuple, prefer: 'Locked' })
  for (const exception of ['Release', 'Preview']) await h.broker.entries.update(locked.entryId, { addExceptions: [exception] }, { actor: 'auto_refine' })
  await h.broker.entries.addDocSuggestion({ ownerId: locked.ownerId, title: 'Doc', content: 'Full note', targetDoc: 'AGENTS.md' })
  await h.settle()
  await h.tab('Pending review')
  const rows = () => h.all(n => n.className === 'weir-taste-row')
  const heading = () => h.one(n => n.type === 'h2', 'review title')
  assert.equal(rows().length, 4)
  assert.notEqual(textOf(rows()[1]), textOf(rows()[2]))
  rows()[0].onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  await h.settle()
  assert.equal(h.focused(), rows()[1].target)
  assert.equal(h.calls.filter(c => c.name === 'listEvidence').length, 0)
  assert.equal(h.all(n => n['data-review']).length, 0)
  await h.invoke(rows()[0])
  assert.equal(h.focused(), heading().target)
  assert.equal(textOf(heading()), `When${candidate.when}`)
  assert.equal(h.focused().scrollOptions.block, 'start')
  await h.click('Edit & adopt')
  h.change(h.fields()[0], 'Refined')
  await h.save()
  assert.equal((await h.broker.getEntry(candidate)).status, 'active')
  assert.equal(rows().length, 3)
  assert.equal(h.focused(), heading().target)
  assert.equal(textOf(heading()), 'Locked')
  const first = textOf(h.one(n => n.type === 'ins', 'first proposal'))
  await h.click('Merge suggestion')
  assert.equal(textOf(h.one(n => n.type === 'ins', 'same proposal')), first)
  assert.match(textOf(h.one(n => n.role === 'alert', 'check suggestion')), /pending confirmation/)
  await h.click('Refresh')
  assert.equal(h.calls.filter(c => c.name === 'acceptSuggestion').length, 1)
  fail = false
  await h.click('Merge suggestion')
  assert.notEqual(textOf(h.one(n => n.type === 'ins', 'second proposal')), first)
  assert.equal(h.focused(), heading().target)
  await h.click('Back to list')
  assert.equal(h.focused(), rows()[0].target)
  await h.invoke(rows()[0])
  await h.click('Ignore')
  assert.equal(h.focused(), heading().target)
  assert.equal(textOf(heading()), 'Doc')
  await h.click('Mark handled')
  assert.equal(h.focused(), h.search().target)
  assert.equal(rows().length, 0)
  assert.match(textOf(h.one(n => n.className === 'weir-ui-state', 'queue complete')), /Nothing waiting/)
})

test('optional History errors stay local and retry independently of writing preferences', async t => {
  let fail = true
  const h = await mount(t, { beforeRpc(name) { if (name === 'autoAnswerHistory' && fail) throw Error('offline') } })
  await h.broker.createEntry(tuple)
  await h.settle()
  assert.ok(h.row(tuple.prefer))
  await h.tab('Auto-answer history')
  assert.match(textOf(h.one(n => n.role === 'alert', 'history error')), /history could not be loaded/)
  fail = false
  await h.click('Retry')
  assert.match(textOf(h.one(n => n.className === 'weir-ui-state', 'empty history')), /No auto-answer history/)
})


test('notification targets show the whole update group, not an invented suggestion or a stale link', async t => {
  const h = await mount(t, { language: 'zh' })
  const locked = await h.broker.createEntry(tuple)
  for (const text of ['一', '二']) await h.broker.entries.update(locked.entryId, { addExceptions: [text] }, { actor: 'auto_refine' })
  h.broker.notifications.record({ kind: 'locked_suggestion', entryId: locked.entryId, summary: '两项修改' })
  const stale = h.broker.notifications.record({ kind: 'trial_created', entryId: 'gone', summary: '旧通知' })
  await h.settle()
  await h.tab('待确认')
  h.change(h.search(), '二')
  await h.tab('生效中')
  assert.equal(h.all(n => n.className === 'weir-taste-notice-list').length, 0)
  await h.click('通知 2')
  const group = h.one(n => n.role === 'status' && n.className === 'weir-taste-banner', 'notice group')
  const notices = h.one(n => n.type === 'ul' && n.className === 'weir-taste-notice-list', 'notice list', group)
  assert.equal(notices.children.length, 2)
  for (const row of notices.children) {
    assert.equal(row.type, 'li')
    assert.equal(row.className, 'weir-taste-banner-row')
    const [summary, actions] = row.children
    assert.equal(actions.className, 'weir-ui-actions')
    assert.equal(textOf(actions), textOf(summary).includes('两项修改') ? '查看关闭通知' : '关闭通知')
  }
  const missing = h.one(n => n.type === 'li' && textOf(n).includes('旧通知'), 'stale notice', notices)
  assert.equal(h.all(n => n.type === 'button', missing).length, 1)
  await h.click('关闭通知', missing)
  assert.deepEqual(h.calls.find(call => call.name === 'ackNotification').args, { notificationId: stale.notificationId })
  await h.click('查看')
  assert.equal(h.focused(), h.all(n => n.className === 'weir-taste-row')[0].target)
  assert.equal(h.all(n => n['data-review-kind'] === 'update').length, 2)
  assert.equal(h.broker.listNotifications({ unacknowledgedOnly: true }).length, 1)
  await h.click('恢复筛选')
  assert.equal(h.search().value, '二')
  assert.equal(h.all(n => n['data-review-kind'] === 'update').length, 1)
})

test('measured panel width controls automatic preview without dropping an editor draft', async t => {
  const h = await mount(t)
  let resize, root, disconnected = false
  globalThis.window.ResizeObserver = class {
    constructor(callback) { resize = callback }
    observe(node) { root = node; root.clientWidth = 900; resize() }
    disconnect() { disconnected = true }
  }
  await h.broker.createEntry(tuple)
  await h.settle()
  assert.equal(h.all(n => n.className === 'weir-taste-prefer-heading').length, 1)
  root.clientWidth = 360
  resize()
  await h.settle()
  assert.equal(h.all(n => n.className === 'weir-taste-prefer-heading').length, 0)
  await h.invoke(h.action('edit-row'))
  h.change(h.fields()[0], 'Unsaved edit')
  for (const width of [768, 1440, 180]) {
    root.clientWidth = width
    resize()
    const tree = await h.settle()
    assert.equal(tree['data-compact'], width <= 760)
    assert.equal(h.fields()[0].value, 'Unsaved edit')
  }
  h.cleanup()
  assert.ok(disconnected)
})

test('an absent external target never focuses the automatic preview', async t => {
  const h = await mount(t)
  await h.broker.createEntry(tuple)
  h.props.consumeOpenEntry = () => 'missing'
  await h.settle()
  assert.equal(h.focused(), undefined)
  assert.match(textOf(h.one(n => n['aria-live'] === 'polite', 'missing target')), /no longer available/)
  assert.equal(h.refreshes.length, 0)
})

for (const language of ['en', 'zh']) test(`scope-only proposal previews the actual merged owner (${language})`, async t => {
  const h = await mount(t, { language })
  const entry = await h.broker.createEntry({ entry: tuple, target: { scope: 'workspace', workspaceId: h.workspaces[0].id } })
  const proposed = await h.broker.entries.update(entry.entryId, { scope: 'global' }, { actor: 'auto_refine' })
  assert.deepEqual(proposed.pendingSuggestions[0].patch, { scope: 'global' })
  await h.settle()
  await h.tab(language === 'en' ? 'Pending review' : '待确认')
  const detail = h.one(n => n['data-review'] === 'update', 'update')
  const diff = h.all(n => ['del', 'ins'].includes(n.type), detail).map(textOf)
  await h.click(h.props.t('tasteMergeSuggestion'), detail)
  const merged = (await h.broker.getEntry(entry))
  assert.equal(merged.scope, 'global')
  assert.equal(merged.ownerId, null)
  assert.equal(diff[1], language === 'en' ? 'Global' : '全局')
  assert.match(diff[0], /Writing.*writing-a/)
  assert.ok(!textOf(detail).includes(entry.ownerId))
  const [same] = h.props.model.reviewQueue([{ ...merged, pendingSuggestions: [{ patch: { ownerId: entry.ownerId } }] }], [])
  assert.deepEqual(same.changes, [])
})

for (const status of ['candidate', 'disabled']) test(`restore locates the filtered ${status} among identical titles`, async t => {
  const h = await mount(t)
  const make = when => h.broker.entries.create({ ...tuple, when, status, actor: 'auto_extract' })
  const entry = await make('Original context')
  await make('Another context')
  await h.settle()
  await h.tab(status === 'candidate' ? 'Pending review' : 'Disabled & suppressed')
  if (status === 'candidate') {
    await h.review('Original context')
    await h.click('Adopt')
  } else {
    await h.click('Re-enable', h.one(n => n.type === 'article' && textOf(n).includes('Original context'), 'inactive'))
  }
  h.change(h.search(), 'Another')
  await h.tab('Active')
  await h.click('History (v2)')
  await h.click('Restore this version', h.one(n => n.type === 'li' && textOf(n).startsWith('Revision 1'), 'original'))
  await h.confirm('Restore')
  const tree = await h.settle()
  assert.equal((await h.broker.getEntry(entry)).status, status)
  assert.ok(!textOf(tree).includes('Saved outside the current results.'))
  const target = status === 'candidate' ? h.one(n => n['data-review'] === 'candidate', 'candidate') : h.one(n => n.target === h.focused(), 'focused row')
  assert.match(textOf(target), /Original context/)
  if (status === 'candidate') assert.ok(h.all(n => n.target === h.focused(), target).length)
  await h.click('Restore filters')
  assert.equal(h.search().value, 'Another')
})

for (const [method, refresh] of [['deleteEntry', true], ['rollbackEntry', true], ['deleteEntry', false], ['rollbackEntry', false]]) {
  test(`${method} rejects external edits ${refresh ? 'after' : 'before'} inventory refresh`, async t => {
    const h = await mount(t)
    const entry = await h.broker.createEntry({ entry: tuple, target: { scope: 'workspace', workspaceId: h.workspaces[0].id } })
    await h.broker.entries.update(entry.entryId, { prefer: 'Current wording' })
    let reload
    h.props.subscribePendingChanges = notify => { reload = notify }
    await h.settle()
    const open = async version => {
      if (method === 'deleteEntry') {
        await h.click('More')
        await h.click('Delete permanently')
      } else {
        if (!h.button(`History (v${version})`)['aria-expanded']) await h.click(`History (v${version})`)
        await h.click('Restore this version', h.one(n => n.type === 'li' && textOf(n).startsWith('Revision 1'), 'original'))
      }
      return textOf(h.dialog())
    }
    const prompt = await open(2)
    await h.broker.entries.update(entry.entryId, { prefer: 'External wording' })
    if (refresh) { reload(); await h.settle() }
    const label = method === 'deleteEntry' ? 'Delete permanently' : 'Restore'
    if (h.all(n => n.type === 'dialog').length) await h.confirm(label)
    assert.equal(h.calls.filter(call => call.name === method).length, 0)
    assert.equal((await h.broker.getEntry(entry))?.prefer, 'External wording')
    assert.match(prompt, /Current wording/)
    assert.match(prompt, /Writing/)
    assert.match(textOf(h.render()), /confirm again/)
    assert.match(await open(3), /External wording/)
    await h.confirm(label)
    assert.equal(h.calls.filter(call => call.name === method).length, 1)
  })
}

test('inventory removal closes delete confirmation without retargeting a namesake', async t => {
  const h = await mount(t)
  const entry = await h.broker.createEntry(tuple)
  let reload
  h.props.subscribePendingChanges = notify => { reload = notify }
  await h.settle()
  await h.click('More')
  await h.click('Delete permanently')
  assert.match(textOf(h.dialog()), /Global/)
  await h.broker.deleteEntry({ entryId: entry.entryId, hard: true })
  await h.broker.createEntry(tuple)
  reload()
  assert.match(textOf(await h.settle()), /confirm again/)
  assert.equal(h.all(n => n.type === 'dialog').length, 0)
  assert.equal(h.calls.some(call => call.name === 'deleteEntry'), false)
})

test('compact tabs restore independent page positions and Back restores the list', async t => {
  const h = await mount(t, { visualViewport: { width: 360, height: 700, scale: 1 } })
  await h.broker.createEntry(tuple)
  await h.broker.entries.create({ ...tuple, status: 'candidate', actor: 'auto_extract' })
  const page = (await h.settle()).target
  page.scrollTop = 340
  await h.tab('Pending review')
  assert.equal(page.scrollTop, 0)
  page.scrollTop = 125
  await h.tab('Active')
  assert.equal(page.scrollTop, 340)
  await h.select(tuple.prefer)
  page.scrollTop = 75
  await h.tab('Pending review')
  assert.equal(page.scrollTop, 125)
  await h.tab('Active')
  assert.equal(page.scrollTop, 75)
  await h.click('Back to list')
  assert.equal(page.scrollTop, 340)
  assert.equal(h.focused(), h.row(tuple.prefer).target)
})

test('short wide panels drill in instead of placing detail beside a long page', async t => {
  const h = await mount(t)
  globalThis.window.innerHeight = 520
  for (let i = 0; i < 30; i++) await h.broker.createEntry({ ...tuple, prefer: `Preference ${i}` })
  assert.equal((await h.settle())['data-compact'], true)
  assert.equal(h.all(n => n.className === 'weir-taste-prefer-heading').length, 0)
  await h.select('Preference 29')
  assert.equal(textOf(h.one(n => n.type === 'h2' && n.target === h.focused(), 'context heading')), `When${tuple.when}`)
  assert.equal(h.focused().scrollOptions.block, 'start')
  assert.equal(textOf(h.one(n => n.className === 'weir-taste-prefer-heading', 'preference')), 'Preference 29')
  await h.click('Back to list')
  assert.equal(h.focused(), h.row('Preference 29').target)
})
