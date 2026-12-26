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

async function mountToggle(t, { defaultEnabled = true, language = 'zh', initialSessionId = 'root-a', rpcOverride } = {}) {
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
  const chunk = await load('taste-toggle', requireStub)
  assert.equal(chunk.TOGGLE_ID, 'weir-taste-auto-answer')

  const home = mkdtempSync(join(tmpdir(), 'weir-taste-toggle-'))
  const lineages = new Map([
    ['root-a', { complete: true, root: { header: { id: 'root-a', cwd: home } } }],
    ['root-b', { complete: true, root: { header: { id: 'root-b', cwd: home } } }],
    ['child-of-a', { complete: true, root: { header: { id: 'root-a', cwd: home } } }],
  ])
  const broker = new TasteBroker({
    profileContext: { home, name: 'test' },
    config: () => ({ tasteAutoAnswerDefault: defaultEnabled }),
    sessionQuery: { traceSession: async id => lineages.get(id) ?? null },
  })
  const pendingRpc = new Set()
  const service = createTasteRemoteService({ broker: () => broker })
  const calls = []
  const busListeners = new Set()
  const settingsBus = {
    subscribe: fn => { busListeners.add(fn); return () => busListeners.delete(fn) },
    notify: () => { for (const fn of busListeners) fn() },
  }
  const connection = {
    rpc: {
      async call(path, method, envelope, signal) {
        assert.equal(path, '/api')
        const name = method.replace(/^weirTaste\//, '')
        const args = envelope.args.args
        calls.push({ name, args, signal })
        if (rpcOverride) {
          const override = await rpcOverride(name, args)
          if (override !== undefined) return override
        }
        const request = service[name](args)
        pendingRpc.add(request)
        try { return { ok: true, value: await request } } finally { pendingRpc.delete(request) }
      },
    },
  }
  const props = {
    sessionId: initialSessionId,
    model,
    ui,
    connection,
    settingsBus,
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
    tree = expand(node(chunk.TasteSessionToggle, props), 'root')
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

  const cleanup = () => { for (const state of runtimes.values()) state.unmount(); runtimes.clear() }
  t.after(async () => {
    cleanup()
    globalThis.window = previousWindow
    await broker.close()
    rmSync(home, { recursive: true, force: true })
  })

  return { broker, calls, settingsBus, render, settle, findAll, cleanup }
}

test('a toggle read failure cannot look off; late settings results cannot replace another session', async t => {
  const gate = Promise.withResolvers()
  let reads = 0
  const h = await mountToggle(t, { language: 'en', rpcOverride(name, args) {
    if (name !== 'sessionAutoAnswer' || args.sessionId !== 'root-a') return
    if (++reads === 1) return { ok: true, value: { enabled: false } }
    return gate.promise
  } })
  await h.settle()
  assert.equal(h.findAll(n => n.role === 'switch').length, 0)
  assert.match(textOf(h.render()), /retry/i)
  h.settingsBus.notify()
  await h.settle({ sessionId: 'root-b' })
  gate.resolve({ ok: true, value: { ok: true, value: { enabled: false } } })
  await h.settle()
  assert.equal(h.findAll(n => n.role === 'switch')[0]['aria-checked'], true)
  assert.ok(h.calls.filter(c => c.args.sessionId === 'root-a').at(-1).signal.aborted)
})
test('a pending toggle never invents a value; unknown receipt offers only a read and cleanup stops updates', async t => {
  const gate = Promise.withResolvers()
  const h = await mountToggle(t, { rpcOverride: name => name === 'setSessionAutoAnswer' ? gate.promise : undefined })
  assert.match(textOf(h.render()), /读取/)
  await h.settle()
  const sw = () => h.findAll(n => n.role === 'switch')[0]
  const pending = sw().onClick()
  h.render()
  assert.equal(sw()['aria-checked'], true)
  gate.resolve({ ok: true, value: { ok: false, error: { code: 'UNKNOWN' } } })
  await pending
  assert.match(textOf(h.render()), /待核对/)
  assert.equal(sw(), undefined)
  await h.findAll(n => n.type === 'button')[0].onClick()
  await h.settle()
  assert.equal(sw()['aria-checked'], true)
  assert.equal(h.calls.filter(c => c.name === 'setSessionAutoAnswer').length, 1)
  h.cleanup()
  const count = h.calls.length
  h.settingsBus.notify()
  assert.equal(h.calls.length, count)
})
test('toggle renders switch with default true, persists per-session state, and isolates sessions', async t => {
  const h = await mountToggle(t, { defaultEnabled: true, language: 'zh', initialSessionId: 'root-a' })
  let tree = await h.settle()
  const sw = () => h.findAll(n => n.role === 'switch')[0]
  assert.ok(sw())
  assert.equal(sw()['aria-checked'], true)
  assert.equal(sw()['data-weir-taste-toggle'], 'weir-taste-auto-answer')
  assert.equal(sw()['data-taste-auto-answer'], 'on')
  assert.match(textOf(sw()), /自动代答：开/)

  // Toggle off in root-a
  await sw().onClick()
  tree = await h.settle()
  assert.equal(sw()['aria-checked'], false)
  assert.equal(sw()['data-taste-auto-answer'], 'off')
  assert.match(textOf(sw()), /自动代答：关/)
  const persisted = await h.broker.sessionAutoAnswer({ sessionId: 'root-a' })
  assert.equal(persisted.rootSessionId, 'root-a')
  assert.equal(persisted.enabled, false)
  assert.equal(persisted.source, 'user')

  // Switch to root-b: stays default true (isolated from root-a)
  tree = await h.settle({ sessionId: 'root-b' })
  assert.equal(sw()['aria-checked'], true)
  assert.match(textOf(sw()), /自动代答：开/)

  // Child of root-a resolves to root-a's persisted false
  tree = await h.settle({ sessionId: 'child-of-a' })
  assert.equal(sw()['aria-checked'], false)

  // Missing sessionId renders null cleanly
  tree = await h.settle({ sessionId: '' })
  assert.equal(tree, null)
})

for (const fault of ['drop', 'throw', 'gateway']) test(`toggle checks persisted state without replay after ${fault}`, async t => {
  const h = await mountToggle(t, { rpcOverride: async (name, args) => {
    if (name !== 'setSessionAutoAnswer') return
    await h.broker.setSessionAutoAnswer(args)
    if (fault === 'throw') throw Error('disconnected')
    return fault === 'drop' ? null : { ok: false, error: { code: 'gateway/internal' } }
  } })
  await h.settle()
  const sw = () => h.findAll(n => n.role === 'switch')[0]
  await sw().onClick()
  assert.match(textOf(h.render()), /待核对/)
  assert.equal(sw(), undefined)
  await h.findAll(n => n.type === 'button')[0].onClick()
  await h.settle()
  assert.equal(sw()['aria-checked'], false)
  assert.deepEqual(h.calls.map(c => c.name), ['sessionAutoAnswer', 'setSessionAutoAnswer', 'sessionAutoAnswer'])
})
test('toggle renders English copy and handles RPC failures with accessible retry status', async t => {
  let failWrite = true
  const h = await mountToggle(t, {
    defaultEnabled: true,
    language: 'en',
    initialSessionId: 'root-a',
    rpcOverride: async (name) => {
      if (name === 'setSessionAutoAnswer' && failWrite) {
        return { ok: true, value: { ok: false, error: { code: 'TASTE_REMOTE_FAILED', message: 'db locked' } } }
      }
      return undefined
    },
  })
  await h.settle()
  const sw = () => h.findAll(n => n.role === 'switch')[0]
  assert.match(textOf(sw()), /Auto-answer: On/)
  assert.equal(sw()['aria-checked'], true)

  // Failed toggle reverts checked state and announces error
  await sw().onClick()
  await h.settle()
  assert.equal(sw()['aria-checked'], true)
  assert.equal(sw()['data-error'], 'true')
  const status = h.findAll(n => n.role === 'status')
  assert.ok(status.some(n => /Auto-answer toggle failed/.test(textOf(n))))

  // Retrying after recovery succeeds
  failWrite = false
  await sw().onClick()
  await h.settle()
  assert.equal(sw()['aria-checked'], false)
  assert.equal(sw()['data-error'], undefined)
  assert.match(textOf(sw()), /Auto-answer: Off/)
})
