import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { findAll, makeReactRuntime, textOf } from './helpers/react-test-helpers.js'

const { exports: model } = await loadClientChunk('lib/client.mode-model.js')
const jsx = (type, props) => ({ type, ...props })
const review = { kind: 'file', scope: 'builtin', id: 'review', name: 'Review', icon: 'shield', path: '/builtins/review.md', definition: { tools: { preset: 'readonly' } } }
const skill = { kind: 'skill', id: 'tdd', name: 'tdd' }
const t = key => model.dictionaries.en[key]

function kit() {
  const runtime = makeReactRuntime()
  Object.assign(runtime.react, { useSyncExternalStore: (_subscribe, read) => read(), useCallback: fn => fn, useMemo: fn => fn() })
  const stub = name => name === 'react' ? runtime.react : { jsx, jsxs: jsx }
  return { ...runtime, stub }
}

test('mode reads and file mutations use exact raw RPC envelopes; commands are a separate write path', async () => {
  const calls = []
  const channel = model.createModeChannel({ rpc: { call: async (...args) => {
    calls.push(args)
    switch (args[1]) {
      case 'weirModes/catalog': return { ok: true, value: { modes: [review], definitions: [review], enabledSkills: [skill] } }
      case 'weirModes/status': return { ok: true, value: { active: review, pending: { kind: 'off' }, warnings: ['one', 'one'] } }
      case 'weirModes/delete': return { ok: true, value: { ok: false, error: 'cannot delete' } }
      case 'weirModes/save': return { ok: false, error: { code: 'denied', message: 'denied by host' } }
      case 'weirModes/duplicate': return { ok: true, value: { ok: true, entry: review } }
    }
  } } })
  assert.equal((await channel.catalog()).enabledSkills[0].id, 'tdd')
  const state = await channel.status('s1')
  assert.deepEqual(state.pending, model.OFF)
  assert.deepEqual(state.warnings, ['one'])
  assert.equal(state.active.name, 'Review')
  await assert.rejects(channel.status(null), /requires a session/)
  const request = { scope: 'profile', id: 'review' }
  await assert.rejects(channel.delete(null, request), /cannot delete/)
  await assert.rejects(channel.save('s1', request), /denied by host/)
  await channel.duplicate('s1', request)
  assert.deepEqual(calls, [
    ['/api', 'weirModes/catalog', { args: { sessionId: null } }], ['/api', 'weirModes/status', { args: { sessionId: 's1' } }],
    ['/api', 'weirModes/delete', { args: { sessionId: null, request } }], ['/api', 'weirModes/save', { args: { sessionId: 's1', request } }],
    ['/api', 'weirModes/duplicate', { args: { sessionId: 's1', request } }],
  ])
  const writes = []
  const commands = { execute: async (...args) => { writes.push(args); return { ok: true, value: { result: { kind: 'success' } } } } }
  for (const target of [review, skill, model.OFF]) await model.executeMode(commands, 's1', target)
  await assert.rejects(model.executeMode(commands, 's1', { kind: 'file', id: 'list' }), /Invalid mode target/)
  assert.deepEqual(writes, [['s1', '/mode review', []], ['s1', '/mode pin tdd', []], ['s1', '/mode off', []]])
})

test('rows prefer one project cue over tool metadata, and status maps warnings once', () => {
  assert.equal(model.rowOf(review, t).cue, 'Read-only')
  assert.deepEqual(model.rowOf({ ...review, scope: 'project', description: 'One line\nSecond line' }, t), { name: 'Review', subtitle: 'One line', cue: 'Project' })
  assert.equal(model.rowOf(skill, t).cue, null)
  assert.equal(model.warningOf(['Pinned Skill "tdd" is not enabled or available.'], t), t('pinDrift'))
  assert.equal(model.warningOf(['Permission Preset "fast" not applied: Project modes cannot escalate permissions.'], t), t('projectEscalation'))
  const clean = model.stateOf({ active: review })
  const stale = model.stateOf({ active: skill, warnings: ['stale'] })
  assert.deepEqual(model.statusWarnings(clean, stale), [])
  assert.deepEqual(Object.keys(model.dictionaries.zh).sort(), Object.keys(model.dictionaries.en).sort())
})

test('composer keeps the pill quiet, switches and exits in one click, and renders one popover notice', async () => {
  const runtime = kit()
  const { exports: ui } = await loadClientChunk('lib/client.weir-ui.js', runtime.stub)
  const { exports: { ModeSwitcher } } = await loadClientChunk('lib/client.mode-switcher.js', runtime.stub)
  let wire = { active: null, pending: null, warnings: [] }, enabledSkills = [], managed = 0
  const calls = []
  const props = {
    model, ui, t, sessionId: 's1', useProjection: key => { assert.equal(key, 'weirMode'); return wire },
    channel: { status: async () => model.stateOf(wire), catalog: async () => ({ modes: [review], enabledSkills }) },
    revisions: { subscribe() {}, getSnapshot: () => 0 },
    execute: async (_sid, mode) => { calls.push(model.commandFor(mode)) }, manage: () => { managed++ },
  }
  const render = () => { runtime.begin(); const tree = ModeSwitcher(props); runtime.effects(); return tree }
  let tree = render()
  assert.equal(textOf(tree.children[0]), 'Mode')
  assert.equal(tree.children[1], null)
  tree.children[0].onClick()
  render()
  await Promise.resolve()
  tree = render()
  const menu = tree.children[2]
  assert.equal(menu.portal, true)
  assert.equal(findAll(menu, node => node['aria-label'] === t('pinSection')).length, 0)
  await menu.children.find(node => textOf(node).startsWith('Review')).onSelect()
  assert.deepEqual(calls, ['/mode review'])
  assert.equal(render().children[2].open, false)
  wire = { active: review, pending: { kind: 'off' }, warnings: ['Mode model unchanged: fallback unavailable.'] }
  tree = render()
  assert.equal(tree['data-pending'], true)
  assert.equal(textOf(tree.children[0]), 'Review')
  assert.equal(findAll(tree.children[0], node => node.className === 'weir-mode-warning-dot').length, 1)
  assert.doesNotMatch(textOf(tree.children[0]), /fallback|model|warning/i)
  assert.equal(tree.children[1]['aria-label'], 'Exit mode')
  await tree.children[1].onClick()
  assert.deepEqual(calls, ['/mode review', '/mode off'])
  enabledSkills = [skill]
  tree.children[0].onClick()
  render()
  await Promise.resolve()
  const opened = render().children[2]
  assert.equal(findAll(opened, node => node.type === ui.Notice).length, 1)
  assert.equal(findAll(opened, node => node['aria-label'] === t('pinSection')).length, 1)
  opened.children.at(-1).onSelect()
  assert.equal(managed, 1)
  assert.equal(render().children[2].open, false)
})

test('the shortcut handles both primary modifiers only in its own conversation and cleans up', async () => {
  const { exports: { installShortcut } } = await loadClientChunk('lib/client.mode-switcher.js', kit().stub)
  const listeners = new Set()
  const doc = { addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn) }
  const occurrence = {}
  const inside = { closest: selector => selector === '[data-conversation-session]' ? occurrence : null }
  let toggles = 0
  const dispose = installShortcut({ ownerDocument: doc, closest: () => occurrence }, () => { toggles++ }, () => false)
  const press = props => {
    const e = { key: '.', metaKey: false, ctrlKey: false, target: inside, preventDefault() { this.defaultPrevented = true }, stopPropagation() {}, ...props }
    for (const listener of listeners) listener(e)
    return !!e.defaultPrevented
  }
  assert.equal(press({ metaKey: true }), true)
  assert.equal(press({ ctrlKey: true }), true)
  assert.equal(press({ ctrlKey: true, target: { closest: () => null } }), false)
  assert.equal(press({ metaKey: true, isComposing: true }), false)
  assert.equal(press({ metaKey: true, repeat: true }), false)
  dispose()
  assert.equal(press({ metaKey: true }), false)
  assert.equal(toggles, 2)
})

test('the mode menu portals into the trigger document and all nine mode glyphs share the stroke grid', async () => {
  const body = {}
  const stub = name => name === 'react-dom' ? { createPortal: (node, into) => ({ node, into }) }
    : name === 'react' ? { useRef: () => ({}), useLayoutEffect() {} } : { jsx, jsxs: jsx }
  const { exports: ui } = await loadClientChunk('lib/client.weir-ui.js', stub)
  const portal = ui.Menu({ open: true, anchorRef: { current: { ownerDocument: { body } } }, portal: true })
  assert.equal(portal.into, body)
  assert.equal(portal.node.role, 'menu')
  const icons = [...model.ICONS, 'pin'].map(name => ui.WeirIcon({ name }))
  for (const icon of icons) assert.deepEqual([icon.width, icon.height, icon.viewBox, icon.stroke, icon['aria-hidden']], [16, 16, '0 0 16 16', 'currentColor', 'true'])
  assert.equal(new Set(icons.map(icon => JSON.stringify(icon.children))).size, 9)
})
