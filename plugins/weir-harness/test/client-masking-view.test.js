import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { contextTrackerProjection } from '../src/context-guard/tracker.js'
import { loadClientChunk } from './helpers/load-client-chunk.js'

const jsx = (type, props, key) => ({ type, props, key })
let currentHooks
const requireStub = name => {
  if (name === 'react') return {
    useState(initial) {
      const hooks = currentHooks
      const slot = hooks.cursor++
      if (!(slot in hooks.state)) hooks.state[slot] = initial
      return [hooks.state[slot], value => { hooks.state[slot] = typeof value === 'function' ? value(hooks.state[slot]) : value }]
    },
    useId: () => currentHooks.id,
    useRef: initial => ({ current: initial }),
    useCallback: fn => fn,
    useLayoutEffect: () => {},
    useSyncExternalStore: (_subscribe, read) => read(),
  }
  if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx }
  throw new Error(`unexpected require ${name}`)
}
const { exports: model } = await loadClientChunk('lib/client.masking-model.js')
const { exports: view } = await loadClientChunk('lib/client.masking-view.js', requireStub)
const ui = { WeirIcon: () => null }
const read = { seq: 81, originalSeq: 37, toolName: 'read', targetPath: '/repo/src/file.js', originalCharCount: 7800, reclaimedTokens: 1900, supersededByEdit: true }
const grep = { seq: 83, originalSeq: 49, toolName: 'grep', targetPath: '/repo/src', originalCharCount: 4100, reclaimedTokens: 1000, supersededByEdit: false }
const later = { seq: 91, originalSeq: 57, toolName: 'bash', originalCharCount: 3200, reclaimedTokens: 780 }
const batches = [
  { id: '81', firstItemSeq: 81, items: [read, grep], totalReclaimedTokens: 2900, totalShadowedTokens: 2975, totalOriginalChars: 11900 },
  { id: '91', firstItemSeq: 91, items: [later], totalReclaimedTokens: 780, totalShadowedTokens: 800, totalOriginalChars: 3200 },
]
const props = { model, ui, t: key => key, cwd: '/repo', useProjection: key => {
  assert.equal(key, contextTrackerProjection.key)
  return { batches, rereadSeqs: [37] }
} }

function makeHookRenderer(renderer = view) {
  const components = new Map()
  const render = (node, path) => {
    if (Array.isArray(node)) return node.map((child, index) => render(child, `${path}/${child?.key ?? index}`))
    if (!node?.props) return node
    if (typeof node.type === 'function') {
      const hooks = components.get(path) ?? { state: [], id: `masking-${path}` }
      components.set(path, hooks)
      hooks.cursor = 0
      currentHooks = hooks
      return render(node.type(node.props), `${path}/output`)
    }
    return { ...node, props: { ...node.props, children: render(node.props.children, path) } }
  }
  return props => render(jsx(renderer.WeirMaskingTimelineRow, props), props.node.key)
}

function collect(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => collect(child, predicate))
  if (!node || typeof node !== 'object') return []
  return [...(predicate(node) ? [node] : []), ...collect(node.props?.children, predicate)]
}
const textOf = node => Array.isArray(node) ? node.map(textOf).join(' ') : typeof node === 'string' ? node : textOfChildren(node)
const textOfChildren = node => node?.props ? textOf(node.props.children) : ''

test('the batch head discloses item details and the second timeline node renders nothing', () => {
  const renderRow = makeHookRenderer()
  const opened = []
  const render = seq => renderRow({ ...props, node: { key: String(seq), data: { seq } }, openFile: path => opened.push(path) })
  const collapsed = render(81)
  assert.match(textOf(collapsed), /2 outputs masked.*~2\.9k tokens reclaimed/)
  assert.doesNotMatch(textOf(collapsed), /#37|#49/)
  const trigger = collect(collapsed, node => node.type === 'button')[0]
  assert.equal(trigger.props['aria-expanded'], false)
  trigger.props.onClick()
  const open = render(81)
  const text = textOf(open)
  for (const detail of ['#37', '#49', 'read', 'grep', '7,800 original chars', '~1.9k tokens reclaimed', 'Superseded by edit', 'Reread']) assert.ok(text.includes(detail), detail)
  const pathButtons = collect(open, node => node.type === 'button' && node.props.className === 'weir-masking-path')
  assert.equal(pathButtons.length, 1, 'a grep directory is not a file target')
  assert.equal(textOf(pathButtons[0]), 'src/file.js')
  pathButtons[0].props.onClick()
  assert.deepEqual(opened, ['/repo/src/file.js'])
  assert.equal(render(83), null)
})

// Opt in to the release-tag comparison with the installed-registry canary;
// ordinary tests and prepack also run in shallow checkouts without tags.
test('the published 2.7.4 renderer keeps its projection or falls back to the recorded pointer', {
  skip: !process.env.WEIR_MASK_NATIVE_PACKAGES,
}, () => {
  function releasedChunk(name) {
    const source = execFileSync('git', ['show', `v2.7.4:plugins/weir-harness/lib/client.masking-${name}.js`], {
      cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8',
    })
    let exports
    runInNewContext(source, { window: { __ModuleLoader__: { load: ({ factory }) => { exports = factory(requireStub) } } } })
    return exports
  }
  const oldModel = releasedChunk('model'), oldView = releasedChunk('view')
  const renderRow = makeHookRenderer(oldView)
  const oldKey = 'weirContextTracker'
  const values = { [oldKey]: { batches, rereadSeqs: [37] } }
  const useProjection = key => { assert.equal(key, oldKey); return values[key] }
  const render = () => renderRow({ ...props, model: oldModel, useProjection, node: { key: '81', data: {
    seq: 81, text: '[Weir masked observation] read at "/repo/src/file.js": 7800 characters, 9 steps ago. Read the recorded output with reread_observation({"seq":37}).',
  } } })
  assert.match(textOf(render()), /2 outputs masked.*~2\.9k tokens reclaimed/)
  // A new wire value exists but cannot impersonate the retained projection.
  values[contextTrackerProjection.key] = { batches: [], rereadSeqs: [] }
  assert.match(textOf(render()), /2 outputs masked.*~2\.9k tokens reclaimed/)
  delete values[oldKey]
  const fallback = render()
  assert.match(textOf(fallback), /1 output masked/)
  headers(fallback)[0].props.onClick()
  assert.match(textOf(render()), /read\s+src\/file\.js\s+#37/)
})

const headers = tree => collect(tree, node => node.props.className === 'weir-masking-head')
const lists = tree => collect(tree, node => node.props.className === 'weir-masking-list')

test('the group and each pass disclose independently using the standalone item details', () => {
  const { coordinator, rows } = makeFlowFixture()
  const renderRow = makeHookRenderer(), opened = []
  const render = key => renderRow({ ...props, node: { key, data: rows[key] }, runCoordinator: coordinator, openFile: path => opened.push(path) })
  const collapsed = render('first')
  assert.equal(collapsed.props['data-group'], 'true')
  assert.match(textOf(collapsed), /2 passes · 3 outputs masked · ~3\.7k tokens reclaimed/)
  assert.equal(render('follower'), null)
  assert.equal(render('second'), null)
  assert.equal(headers(collapsed).length, 1)
  headers(collapsed)[0].props.onClick()
  const group = render('first')
  const [outer, first, second] = headers(group)
  assert.equal(outer.props['aria-expanded'], true)
  assert.match(textOf(first), /Pass 1.*2 outputs masked.*~2\.9k tokens reclaimed/)
  assert.match(textOf(second), /Pass 2.*1 output masked.*~780 tokens reclaimed/)
  assert.equal(lists(group).length, 0)
  first.props.onClick()
  const firstOpen = render('first')
  assert.deepEqual(headers(firstOpen).map(header => header.props['aria-expanded']), [true, true, false])
  const [firstList] = lists(firstOpen)
  for (const detail of ['#37', '#49', 'read', '7,800 original chars', '~1.9k tokens reclaimed', 'Superseded by edit', 'Reread']) {
    assert.ok(textOf(firstList).includes(detail), detail)
  }
  assert.equal(headers(firstOpen)[1].props['aria-controls'], firstList.props.id)
  collect(firstList, node => node.type === 'button' && node.props.className === 'weir-masking-path')[0].props.onClick()
  assert.deepEqual(opened, ['/repo/src/file.js'])
  headers(firstOpen)[2].props.onClick()
  const bothOpen = render('first')
  assert.deepEqual(headers(bothOpen).map(header => header.props['aria-expanded']), [true, true, true])
  assert.match(textOf(lists(bothOpen)[1]), /bash\s+#57/)
  headers(bothOpen)[1].props.onClick()
  const secondOpen = render('first')
  assert.deepEqual(headers(secondOpen).map(header => header.props['aria-expanded']), [true, false, true])
  headers(secondOpen)[0].props.onClick()
  assert.equal(headers(render('first')).length, 1)
  assert.equal(lists(render('first')).length, 0)
  coordinator.dispose()
})

function element({ dataset = {}, textContent = '', children = [], hidden = false } = {}) {
  const el = { dataset, textContent, children, hidden, hasAttribute: name => name === 'hidden' && el.hidden }
  for (const child of children) child.parentElement = el
  return el
}

function makeFlowFixture({ attach = true } = {}) {
  const observers = []
  class MockObserver {
    constructor(notify) { this.notify = notify; this.disconnects = 0; observers.push(this) }
    observe(target, options) { this.target = target; this.options = options }
    disconnect() { this.disconnects++ }
  }
  const masking = key => element({ dataset: { chatFlowKind: 'weir-observation-masking', chatNodeKey: key } })
  const slot = element({ dataset: { slot: 'conversation.chat.node' }, textContent: ' ' })
  const emptyWrapper = element({ children: [slot], textContent: ' ' })
  const step = element({ hidden: true, textContent: 'Tool step', children: [element({ textContent: 'Tool step' })] })
  const barrier = element({ textContent: 'User message' })
  const flow = element({ children: [masking('first'), masking('follower'), emptyWrapper, step, element(), masking('second'), barrier, masking('third')] })
  const anchor = { closest(selector) { assert.equal(selector, '[data-slot="conversation.chat.flow"]'); return flow } }
  const coordinator = view.createMaskingRunCoordinator({ model, MutationObserverImpl: MockObserver })
  const rows = { first: { seq: 81 }, follower: { seq: 83 }, second: { seq: 91 }, third: { seq: 95 } }
  const unregister = Object.entries(rows).reverse().map(([key, data]) => coordinator.register(key, data))
  if (attach) coordinator.attachFlow(anchor)
  return { coordinator, rows, flow, slot, step, barrier, anchor, observers, unregister }
}

test('the flow coordinator tracks split/refold and preserves unaffected snapshot identities', () => {
  const { coordinator, rows, flow, slot, step, barrier, anchor, observers, unregister } = makeFlowFixture({ attach: false })
  const snapshot = key => coordinator.getSnapshot(key, rows[key])
  const changed = []
  const unsubscribe = Object.keys(rows).map(key => coordinator.subscribe(key, () => changed.push(key)))
  assert.deepEqual(snapshot('first'), [rows.first])
  assert.equal(coordinator.getSnapshot('missing', rows.first), coordinator.getSnapshot('missing', rows.first))
  assert.equal(coordinator.getSnapshot('missing'), coordinator.getSnapshot('missing'))
  coordinator.attachFlow(anchor)
  coordinator.attachFlow(anchor)
  assert.equal(observers.length, 1)
  const [observer] = observers
  assert.equal(observer.target, flow)
  assert.deepEqual(observer.options, { childList: true, attributes: true, subtree: true,
    attributeFilter: ['hidden', 'data-turn-process-hidden', 'data-chat-motion'] })
  assert.deepEqual(changed.splice(0), ['first', 'follower', 'second'])
  const folded = snapshot('first'), independent = snapshot('third')
  assert.deepEqual(folded, [rows.first, rows.follower, rows.second])
  assert.equal(folded, snapshot('second'))
  assert.equal(model.resolveMaskingNode({ batches }, rows.first, folded).kind, 'group')
  assert.deepEqual(independent, [rows.third])

  const attributeChange = (target, attributeName) => observer.notify([{ type: 'attributes', target, attributeName }])
  const childListChange = target => observer.notify([{ type: 'childList', target }])
  step.hidden = false
  attributeChange(step.children[0], 'hidden')
  assert.equal(snapshot('first'), folded, 'nested attribute mutations are ignored')
  attributeChange(step, 'hidden')
  assert.deepEqual(changed.splice(0), ['first', 'follower', 'second'])
  assert.deepEqual(snapshot('first'), [rows.first, rows.follower])
  assert.deepEqual(snapshot('second'), [rows.second])
  assert.equal(model.resolveMaskingNode({ batches }, rows.first, snapshot('first')).kind, 'batch')
  assert.equal(model.resolveMaskingNode({ batches }, rows.second, snapshot('second')).kind, 'batch')

  step.dataset.chatMotion = 'collapse'
  attributeChange(step, 'data-chat-motion')
  const refolded = snapshot('first')
  assert.equal(refolded, snapshot('second'))
  assert.deepEqual(changed.splice(0), ['first', 'follower', 'second'])
  delete step.dataset.chatMotion
  step.dataset.turnProcessHidden = 'true'
  attributeChange(step, 'data-turn-process-hidden')
  assert.equal(snapshot('first'), refolded)
  step.hidden = true
  delete step.dataset.turnProcessHidden
  attributeChange(step, 'hidden')
  assert.equal(snapshot('first'), refolded)
  assert.equal(snapshot('third'), independent)
  assert.deepEqual(changed, [])

  slot.textContent = slot.parentElement.textContent = 'Visible slot content'
  childListChange(slot)
  assert.deepEqual(snapshot('second'), [rows.second])
  slot.textContent = slot.parentElement.textContent = ''
  childListChange(slot)
  assert.equal(snapshot('second'), snapshot('first'))
  flow.children.splice(flow.children.indexOf(barrier), 1)
  childListChange(flow)
  assert.deepEqual(snapshot('third'), [rows.first, rows.follower, rows.second, rows.third])

  for (const stop of unsubscribe) stop()
  for (const remove of unregister.slice(0, -1)) remove()
  assert.equal(observer.disconnects, 0)
  unregister.at(-1)()
  assert.equal(observer.disconnects, 1)
  assert.equal(coordinator.getSnapshot('first', rows.first).length, 1)
  coordinator.register('first', rows.first)
  coordinator.attachFlow(anchor)
  assert.equal(observers.length, 2)
  coordinator.dispose()
  assert.equal(observers[1].disconnects, 1)
})

test('native reread toolview exposes metadata and restores text only on expansion', () => {
  let toggled = false
  const call = { argsRaw: '{"seq":37}' }
  const content = [{ type: 'text', text: 'a🌒z' }]
  const render = (open, isError = false) => view.WeirRereadObservationToolView({
    ...props, phase: 'result', block: { kind: 'result', call, content, isError },
    useDisclosure: () => ({ expanded: open, toggle: () => { toggled = true } }),
  })
  const collapsed = render(false)
  assert.match(textOf(collapsed), /Reread observation.*#37.*read.*src\/file\.js.*3 chars restored/)
  assert.doesNotMatch(textOf(collapsed), /a🌒z|"seq"/)
  collect(collapsed, node => node.type === 'button')[0].props.onClick()
  assert.equal(toggled, true)
  assert.equal(textOf(collect(render(true), node => node.type === 'pre')[0]), 'a🌒z')
  assert.match(textOf(render(true, true)), /Readback failed.*a🌒z/)
  assert.doesNotMatch(textOf(render(true, true)), /chars restored/)
})
