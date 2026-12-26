// Regression for the panel's hook-count stability (React #310): every hook
// must run before the early returns, so the loading→loaded transition keeps
// an identical hook count.
import { test, expect } from './helpers.js'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { makeReactRuntime } from './helpers/react-test-helpers.js'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

function loadModel() {
  const source = readFileSync(new URL('../lib/client.capability-model.js', import.meta.url), 'utf8')
  const loaded = {}
  const sandbox = { __ModuleLoader__: { load: ({ factory }) => { loaded.exports = factory(() => { throw new Error('zero-dependency chunk') }) } } }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  return Object.fromEntries(Object.entries(loaded.exports).map(([key, fn]) => [key, (...args) => JSON.parse(JSON.stringify(fn(...args)))]))
}

function makeReactStub(counts) {
  const reactState = []
  let hookCursor = 0
  let cleanup
  let effectRan = false
  return {
    unmount() { cleanup?.() },
    reset() { reactState.length = 0; effectRan = false },
    begin() { hookCursor = 0 },
    useState(initial) {
      counts.useState += 1
      const at = hookCursor++
      if (!(at in reactState)) reactState[at] = [initial, (next) => { reactState[at][0] = typeof next === 'function' ? next(reactState[at][0]) : next }]
      return reactState[at]
    },
    useEffect(fn) { counts.useEffect += 1; if (!effectRan) { effectRan = true; cleanup = fn() } return undefined },
    useCallback(fn) { return fn },
    useRef(initial) {
      const at = hookCursor++
      if (!(at in reactState)) reactState[at] = { current: initial }
      return reactState[at]
    },
  }
}

const requireStubFor = reactStub => name => {
  if (name === 'react') return reactStub
  if (name === 'react/jsx-runtime') return { jsx: (t, p) => ({ __type: t, ...(p ?? {}) }), jsxs: (t, p) => ({ __type: t, ...(p ?? {}) }) }
  throw new Error(`unexpected require ${name}`)
}

function findAll(node, pred, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  return findAll(node.children, pred, out)
}

const SKELETON_BG = 'var(--dsw-alias-bg-skeleton)'

test('the panel keeps an identical hook count across loading, loaded and MCP view renders', async () => {
  const counts = { useState: 0, useEffect: 0 }
  const reactStub = makeReactStub(counts)
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(reactStub))
  const { CapabilityManagerPanel } = exports
  const model = loadModel()
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const props = {
    sessionId: 's1', model, onClose: () => {}, t: (key, fallback) => fallback,
    fetchListing: async () => ({ skills: [{ name: 'a', description: '', scope: 'user', status: 'parsed', selected: false, conflict: false }], mcpServers: [{ identity: 'docs', state: 'mounted' }, { serverName: 'gamma', state: 'unmanaged' }] }),
    fetchConditions: async () => ({ conditions: [] }),
    fetchReceipt: async () => ({ status: 'applied', revision: 1, effective: { skills: ['a'], mcpServers: ['docs'] }, warnings: [] }),
    applySelection: async () => ({ status: 'applied', revision: 2 }),
    McpManagerView: () => null,
  }
  reactStub.reset()
  const renders = []
  const renderOnce = () => { counts.useState = 0; counts.useEffect = 0; reactStub.begin(); const out = CapabilityManagerPanel(props); renders.push({ useState: counts.useState, useEffect: counts.useEffect }); return out }
  renderOnce()
  await flush()
  const loaded = renderOnce()
  loaded.children[0].children[1].onClick()
  const mcp = renderOnce()
  expect(findAll(mcp, node => typeof node.__type === 'function' && node.managed)).toHaveLength(1)
  const hookCounts = renders.map(render => `${render.useState}/${render.useEffect}`)
  expect(new Set(hookCounts).size).toBe(1)
  expect(hookCounts[0]).toBe('7/1')
})

test('open MCP panel refreshes on matching session frames and can Apply a same-name Classic selection', async () => {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  let notify, stopped = false, listings = 0, receipts = 0, applied
  let mode = 'classic', stamp = 'classic-id'
  const props = { sessionId: 's1', model: loadModel(), t: (_, fallback) => fallback, McpManagerView: () => null,
    subscribeFrames(fn) { notify = fn; return () => { stopped = true } },
    fetchListing: async () => { listings++; return { skills: [], mcpMode: mode, mcpServers: [{ identity: 'docs', state: 'mounted' }] } },
    fetchReceipt: async () => { receipts++; return { status: 'applied', revision: 1, effective: { skills: [], mcpServers: ['docs'], mcpIncarnations: { docs: stamp } } } },
    applySelection: async (_, request) => { applied = request; stamp = 'dsh-connectors'; return { status: 'applied', revision: 2 } },
  }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  const apply = tree => findAll(tree, node => node.children === 'Apply')[0]
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  render()
  await flush()
  render().children[0].children[1].onClick()
  expect(apply(render()).disabled).toBe(true)
  mode = 'connectors'
  notify({ sessionId: 'other' })
  expect([listings, receipts]).toEqual([1, 1])
  notify({ sessionId: 's1' })
  await flush()
  expect([listings, receipts]).toEqual([2, 2])
  const tree = render()
  const view = findAll(tree, node => node.managed)[0]
  expect(view.listing.mcpMode).toBe('connectors')
  expect(view.receipt.effective.mcpIncarnations.docs).toBe('classic-id')
  expect(apply(tree).disabled).toBe(false)
  apply(tree).onClick()
  await flush()
  expect(applied.mcpServers).toEqual(['docs'])
  expect(apply(render()).disabled).toBe(true)
  react.unmount()
  expect(stopped).toBe(true)
})

// Visual polish (capabilities-panel-visual-polish): additive structural
// assertions for the new presentation layer. Every existing pin above stays
// as-is; these only ADD coverage for the new invariants.
test('visual polish: skeleton loading, sidebar scroll wrapper, sticky group headers with counts, segmented tabs, search icon', async () => {
  const counts = { useState: 0, useEffect: 0 }
  const reactStub = makeReactStub(counts)
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(reactStub))
  const { CapabilityManagerPanel } = exports
  const model = loadModel()
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const props = {
    sessionId: 's1', model, onClose: () => {}, t: (key, fallback) => fallback, shell: 'sidebar',
    fetchListing: async () => ({ skills: [{ name: 'a', description: 'alpha skill', scope: 'user', status: 'parsed', selected: false, conflict: false }], mcpServers: [{ identity: 'docs', state: 'mounted' }, { serverName: 'gamma', state: 'unmanaged' }] }),
    fetchConditions: async () => ({ conditions: [] }),
    fetchReceipt: async () => ({ status: 'applied', revision: 1, effective: { skills: ['a'], mcpServers: ['docs'] }, warnings: [] }),
    applySelection: async () => ({ status: 'applied', revision: 2 }),
    McpManagerView: () => null,
  }

  // Loading: skeleton rows replace the plain text line (the text survives for
  // the a11y tree via the visually-hidden status span).
  reactStub.reset()
  reactStub.begin()
  const loading = CapabilityManagerPanel(props)
  expect(loading.role).toBe('status')
  expect(findAll(loading, (node) => node.style && node.style.background === SKELETON_BG).length).toBeGreaterThanOrEqual(3)
  expect(findAll(loading, (node) => node.children === 'Loading capabilities…')).toHaveLength(1)

  await flush()
  reactStub.begin()
  const loaded = CapabilityManagerPanel(props)
  const header = loaded.children[0]

  // Segmented-control tab bar: pinned children[1] is still the MCP tab; the
  // three segments share the track with 2px gutters and outer radii only.
  expect(header.children[0].__type).toBe('button')
  expect(header.children[1].__type).toBe('button')
  expect(header.children[2].__type).toBe('button')
  expect(header.children[0].style.marginLeft).toBe('0')
  expect(header.children[1].style.marginLeft).toBe('2px')
  expect(header.children[2].style.marginLeft).toBe('2px')
  expect(header.children[0].style.borderRadius).toBe('var(--dsw-radius-md) 0 0 var(--dsw-radius-md)')
  expect(header.children[1].style.borderRadius).toBe('0')
  expect(header.children[2].style.borderRadius).toBe('0 var(--dsw-radius-md) var(--dsw-radius-md) 0')
  expect(header.children[1].children).toBe('MCP')
  // The active segment is the raised layer-1 pill.
  expect(header.children[0].style.background).toBe('var(--dsw-alias-bg-layer-1)')
  expect(header.children[1].style.background).toContain('--dsw-alias-interactive-bg-hover')
  // Keyboard focus affordance on the interactive header controls.
  expect(typeof header.children[0].onFocus).toBe('function')
  expect(typeof header.children[1].onFocus).toBe('function')
  expect(typeof header.children[2].onFocus).toBe('function')

  // The low-priority applied summary may shrink and ellipsize so the search
  // and trailing Skill path trigger retain their places in the same flex row.
  // This pins the style contract only; it does not simulate browser layout.
  const appliedSummary = findAll(header, (node) => node.__type === 'span' && node.children === '1 skills · 1 MCP')[0]
  expect(appliedSummary).toBeTruthy()
  expect({
    flex: appliedSummary.style.flex,
    minWidth: appliedSummary.style.minWidth,
    overflow: appliedSummary.style.overflow,
    textOverflow: appliedSummary.style.textOverflow,
  }).toEqual({ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' })

  // Search input sits in an icon wrapper with an inline SVG (no icon font).
  const searchWrap = findAll(header, (node) => node.style && node.style.position === 'relative')[0]
  expect(searchWrap).toBeTruthy()
  // (Icon is a component element in the stub tree — the inline SVG it renders
  // keeps the chunk icon-font free.)
  expect(findAll(searchWrap, (node) => typeof node.__type === 'function' && node.name === 'search')).toHaveLength(1)
  expect(findAll(searchWrap, (node) => node.__type === 'input')).toHaveLength(1)

  // The sidebar shell keeps its scroll wrapper as root children[1].
  const scroll = loaded.children[1]
  expect(scroll.style.overflowY).toBe('auto')
  expect(scroll.style.minHeight).toBe(0)
  // The path manager lives in the header; the inventory's former addBlock is empty.
  expect(header.children[5].__type.name).toBe('SkillPathManager')
  expect(loaded.children[1].children[0]).toBeNull()
  expect(findAll(loaded.children[1], (node) => node.__type === 'form' || node['data-weir-skill-path-manager'] !== undefined || node['data-weir-skill-path'])).toHaveLength(0)

  // Sticky group headers carry the scope label plus a count badge.
  const stickyHeaders = findAll(loaded, (node) => node.style && node.style.position === 'sticky' && node.style.top === 0)
  expect(stickyHeaders).toHaveLength(1)
  expect(findAll(stickyHeaders[0], (node) => node.__type === 'span' && node.children === 'user')).toHaveLength(1)
  expect(findAll(stickyHeaders[0], (node) => node.__type === 'span' && node.children === '1')).toHaveLength(1)

  // Skill rows keep the real checkbox and gain the scope-colored source tag
  // (user → success family hue) plus the painted hover/focus handlers.
  const skillCheckbox = findAll(loaded, (node) => node.__type === 'input' && node.type === 'checkbox' && node['aria-label'] === 'a — user')[0]
  expect(skillCheckbox).toBeTruthy()
  expect(skillCheckbox.checked).toBe(true)
  const sourceTag = findAll(loaded, (node) => node.__type === 'span' && node.children === 'user' && node.style && typeof node.style.border === 'string' && node.style.border.includes('--dsw-alias-state-success-primary'))
  expect(sourceTag).toHaveLength(1)

  // The MCP tab delegates to the isolated view with the exact managed/unmanaged data.
  header.children[1].onClick()
  reactStub.begin()
  const mcp = CapabilityManagerPanel(props)
  const mcpScroll = mcp.children[1]
  expect(mcpScroll.style.overflowY).toBe('auto')
  const mcpView = findAll(mcp, node => typeof node.__type === 'function' && node.managed)[0]
  expect(mcpView).toBeTruthy()
  expect(mcpView.managed).toHaveLength(1)
  expect(mcpView.unmanaged).toHaveLength(1)
  expect(mcpView.listing.mcpServers[0].state).toBe('mounted')
  expect(typeof mcpView.refreshAll).toBe('function')
})

test('header controls and Skill rows paint focus only for keyboard-style focus and clear it for pointer input', async () => {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const model = loadModel()
  const props = {
    shell: 'sidebar', sessionId: 's', model,
    fetchListing: async () => ({ skills: [{ name: 'a', description: '', scope: 'user', status: 'parsed', selected: false, conflict: false }], mcpServers: [] }),
    fetchConditions: async () => ({ conditions: [] }),
    fetchReceipt: async () => ({ status: 'applied', revision: 1, effective: { skills: ['a'], mcpServers: [] }, warnings: [] }),
  }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render()
  await new Promise(resolve => setTimeout(resolve, 0))
  const tree = render()
  const header = tree.children[0]
  const tabs = header.children.slice(0, 3)
  expect(tabs.map(tab => tab.children)).toEqual(['Skills', 'MCP', 'Presets'])

  const focusRing = '2px solid var(--dsw-alias-state-business-primary)'
  const eventTarget = (focusVisible) => ({
    style: {},
    matches(selector) {
      expect(selector).toBe(':focus-visible')
      return focusVisible
    },
  })

  const keyboard = eventTarget(true)
  tabs[0].onFocus({ currentTarget: keyboard })
  expect(keyboard.style).toEqual({ outline: focusRing, outlineOffset: '1px' })
  tabs[0].onBlur({ currentTarget: keyboard })
  expect(keyboard.style).toEqual({ outline: 'none', outlineOffset: '' })

  const pointer = eventTarget(false)
  pointer.style = { outline: '2px solid stale', outlineOffset: '4px' }
  tabs[1].onFocus({ currentTarget: pointer })
  expect(pointer.style).toEqual({ outline: 'none', outlineOffset: '' })

  const pointerAfterKeyboard = eventTarget(true)
  tabs[2].onFocus({ currentTarget: pointerAfterKeyboard })
  expect(pointerAfterKeyboard.style.outline).toBe(focusRing)
  tabs[2].onPointerDown({ currentTarget: pointerAfterKeyboard })
  expect(pointerAfterKeyboard.style).toEqual({ outline: 'none', outlineOffset: '' })

  // React focus bubbles from the real row checkbox to its non-focusable label.
  const skillCheckbox = findAll(tree, node => node.__type === 'input' && node.type === 'checkbox' && node['aria-label'] === 'a — user')[0]
  expect(skillCheckbox).toBeTruthy()
  const skillRow = findAll(tree, node => node.__type === 'label' && findAll(node, child => child === skillCheckbox).length === 1)[0]
  expect(skillRow).toBeTruthy()
  skillCheckbox.matches = selector => {
    expect(selector).toBe(':focus-visible')
    return true
  }
  skillRow.matches = selector => {
    expect(selector).toBe(':focus-visible')
    return false
  }
  skillRow.style.outline = focusRing
  skillRow.style.outlineOffset = '1px'
  skillRow.onFocus({ target: skillCheckbox, currentTarget: skillRow })
  expect(skillRow.style.outline).toBe(focusRing)
  expect(skillRow.style.outlineOffset).toBe('1px')

  // Hosts or stubs without matches() keep the accessible legacy behavior.
  const fallback = { style: {} }
  tabs[0].onFocus({ currentTarget: fallback })
  expect(fallback.style).toEqual({ outline: focusRing, outlineOffset: '1px' })
})


test('same-named rows check independently and Apply carries the exact identity', async () => {
  const counts = { useState: 0, useEffect: 0 }
  const react = makeReactStub(counts)
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const model = loadModel()
  const a = { scope: 'custom', root: '/a', name: 'same', provenance: null, opaqueId: 'a', portable: false }
  const b = { ...a, root: '/b', opaqueId: 'b' }
  let applied
  const props = {
    sessionId: 'same-names', model,
    fetchListing: async () => ({ skills: [a, b].map(identity => ({ name: 'same', scope: 'custom', status: 'parsed', identity })), mcpServers: [] }),
    fetchReceipt: async () => ({ status: 'applied', revision: 1, effective: { skills: [], skillIdentities: [], mcpServers: [] }, warnings: [] }),
    fetchConditions: async () => ({ conditions: [] }),
    applySelection: async (_sessionId, draft) => { applied = draft; return { status: 'missing' } },
  }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render()
  await new Promise(resolve => setTimeout(resolve, 0))
  const first = findAll(render(), node => node.type === 'checkbox')
  expect(first.map(row => row.checked)).toEqual([false, false])
  first[0].onChange()
  const edited = render()
  expect(findAll(edited, node => node.type === 'checkbox').map(row => row.checked)).toEqual([true, false])
  expect(findAll(edited, node => node.children === '+1 skills')).toHaveLength(1)
  findAll(edited, node => node.__type === 'button' && node.children === 'Apply')[0].onClick()
  expect(applied.skills).toEqual([a])
})

test('both shells keep unparsed Skills read-only beside a selected Skill, through repair and legacy staging', async () => {
  for (const shell of ['sidebar', 'popover']) {
    const runtime = makeReactRuntime()
    const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(runtime.react))
    const identity = { name: 'same', scope: 'user', root: '/private/root' }
    const selected = { name: 'same', scope: 'user', status: 'parsed', selected: true, identity }
    const broken = { status: 'unparsed', identity: null, selected: false, entryName: 'same', scope: 'project', reason: 'invalid-frontmatter' }
    let listing = { selectionError: { error: 'blocked', reason: '/private/error' }, skills: [selected, broken,
      { ...broken, scope: 'custom', entryName: 'lost', reason: 'unreadable' },
      { ...broken, scope: 'custom', entryName: 'other.md', reason: 'unavailable' }], mcpServers: [] }
    let locale = 'en'
    const requests = []
    const props = { shell, sessionId: 's', model: loadModel(), t: key => exports.dictionaries[locale][key],
      fetchConditions: async () => [], fetchListing: async () => listing,
      fetchReceipt: async () => ({ status: 'applied', revision: 1, warnings: [], effective: { skills: ['same'], skillIdentities: [identity], mcpServers: [], digest: 'a'.repeat(64) } }),
      useProjection: key => requests.push(key), loadModePin: async () => { requests.push('pin') } }
    const render = () => { runtime.begin(); const tree = exports.CapabilityManagerPanel(props); runtime.effects(); return tree }
    const settle = () => new Promise(resolve => setImmediate(resolve))
    render(); await settle(); render(); await settle()
    const boxes = tree => findAll(tree, node => node.type === 'checkbox')
    for (const [lang, warning, ...reasons] of [
      ['en', 'Skill selection could not be resolved.', 'Invalid or unsupported frontmatter', 'File missing or unreadable', 'Skill unavailable'],
      ['zh', '无法确认技能选择。', '文件头格式无效或不支持', '文件缺失或无法读取', '技能不可用'],
    ]) {
      locale = lang
      const tree = render()
      const [valid, ...disabled] = boxes(tree)
      expect(valid.checked).toBe(true)
      expect(valid.disabled).toBe(false)
      expect(disabled.map(box => box.disabled)).toEqual([true, true, true])
      disabled.forEach((box, index) => {
        expect(box.checked).toBe(false)
        expect(box.onChange).toBe(undefined)
        expect(box['aria-label']).toContain(reasons[index])
        expect(findAll(tree, node => node.children === reasons[index])).toHaveLength(1)
      })
      expect(requests).toEqual([])
      expect(findAll(tree, node => node['aria-pressed'] !== undefined && node.title?.includes('same'))).toHaveLength(0)
      expect(findAll(tree, node => node.role === 'alert' && node.children === warning)).toHaveLength(1)
      expect(JSON.stringify(tree).includes('/private/error')).toBe(false)
      expect(findAll(tree, node => node.children === 'Apply')[0].disabled).toBe(true)
    }
    locale = 'en'
    let tree = render()
    listing = { skills: [selected, { status: 'parsed', scope: 'project', identity: { name: 'fixed', scope: 'project', root: '/project' }, name: 'fixed', description: 'Repaired Skill' }] }
    await tree.children[0].children[5].refreshCapabilities()
    tree = render()
    expect(boxes(tree)[1]['aria-label']).toBe('fixed — project')
    expect(boxes(tree)[1].disabled).toBe(false)
    expect(findAll(tree, node => node.children === 'Repaired Skill')).toHaveLength(1)
    expect(findAll(tree, node => node.children === 'Invalid or unsupported frontmatter' || node.role === 'alert')).toHaveLength(0)
    expect(findAll(tree, node => node.children === 'Apply')[0].disabled).toBe(true)
    listing = { skills: [broken] }
    await tree.children[0].children[5].refreshCapabilities()
    render().children[0].children[2].onClick()
    findAll(render(), node => node.stagePreset)[0].stagePreset({ selection: { skills: ['same'], mcpServers: [] } })
    render().children[0].children[0].onClick()
    tree = render()
    expect(boxes(tree)[0].checked).toBe(false)
    expect(findAll(tree, node => node.children === 'Remove legacy name same')).toHaveLength(1)
  }
})

test('both manager shells block full-draft same-name conflicts despite search and preserve applied count', async () => {
  for (const shell of ['sidebar', 'popover']) {
    const react = makeReactStub({ useState: 0, useEffect: 0 })
    const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
    const model = loadModel()
    const a = { scope: 'custom', root: '/private/a', name: 'same', opaqueId: 'secret-a' }
    const b = { scope: 'custom', root: '/private/b', name: 'same', opaqueId: 'secret-b' }
    let calls = 0
    const props = { shell, sessionId: 's', model, fetchConditions: async () => ({ conditions: [] }),
      fetchListing: async () => ({ skills: [a, b].map(identity => ({ name: 'same', scope: 'custom', status: 'parsed', identity, description: identity === a ? 'one' : 'two' })), mcpServers: [] }),
      fetchReceipt: async () => ({ status: 'applied', revision: 1, effective: { skills: [], skillIdentities: [], mcpServers: [] }, warnings: [] }),
      applySelection: async () => { calls++; return { status: 'applied' } } }
    const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
    render(); await new Promise(resolve => setTimeout(resolve, 0))
    let tree = render()
    let boxes = findAll(tree, node => node.type === 'checkbox')
    expect(boxes.map(box => box['aria-label'])).toEqual(['same — custom · source 1', 'same — custom · source 2'])
    boxes[0].onChange(); tree = render()
    findAll(tree, node => node.type === 'checkbox')[1].onChange(); tree = render()
    expect(findAll(tree, node => node.type === 'checkbox').map(box => box.checked)).toEqual([true, true])
    expect(findAll(tree, node => node.type === 'checkbox').every(box => box['aria-invalid'] === true)).toBe(true)
    const apply = findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0]
    expect(apply.disabled).toBe(true); apply.onClick(); expect(calls).toBe(0)
    const warning = findAll(tree, node => node.role === 'alert')[0]
    expect(warning['aria-live']).toBe('assertive')
    expect(warning.children).toContain('custom · source 1, custom · source 2')
    expect(warning.children.includes('secret')).toBe(false)
    expect(findAll(tree, node => node.__type === 'button' && node.children === 'Discard')).toHaveLength(1)
    expect(findAll(tree, node => node.children === '0 skills · 0 MCP').length).toBe(shell === 'sidebar' ? 1 : 0)
    findAll(tree, node => node.__type === 'input' && node.placeholder === 'Search')[0].onChange({ target: { value: 'one' } })
    tree = render(); expect(findAll(tree, node => node.type === 'checkbox')).toHaveLength(1)
    expect(findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0].disabled).toBe(true)
    findAll(tree, node => node.type === 'checkbox')[0].onChange(); tree = render()
    expect(findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0].disabled).toBe(false)
  }
})

test('legacy name needs an explicit exact-source action; checkbox does not consume it', async () => {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const model = loadModel()
  const a = { scope: 'user', root: '/a', name: 'same' }, b = { scope: 'project', root: '/b', name: 'same' }
  const props = { sessionId: 's', model, fetchConditions: async () => ({ conditions: [] }),
    fetchListing: async () => ({ skills: [a, b].map(identity => ({ name: 'same', scope: identity.scope, status: 'parsed', identity })), mcpServers: [{ identity: 'docs', state: 'mounted' }] }),
    fetchReceipt: async () => ({ revision: 1, effective: { skills: [], skillIdentities: [], mcpServers: [] } }),
    McpManagerView: () => null, applySelection: async () => ({ status: 'missing', missing: ['same'] }) }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render(); await new Promise(resolve => setTimeout(resolve, 0))
  let tree = render()
  tree.children[0].children[2].onClick() // Presets tab, stage the legacy document via child props
  tree = render()
  const preset = findAll(tree, node => typeof node.__type === 'function' && node.stagePreset)[0]
  preset.stagePreset({ selection: { skills: ['same'], mcpServers: ['docs'] } })
  tree = render()
  expect(findAll(tree, node => node.role === 'alert')[0].children).toContain('legacy name')
  tree.children[0].children[0].onClick(); tree = render()
  expect(findAll(tree, node => node.type === 'checkbox').map(box => box.checked)).toEqual([false, false])
  findAll(tree, node => node.type === 'checkbox')[0].onChange(); tree = render()
  expect(findAll(tree, node => node.role === 'alert')[0].children).toContain('legacy name')
  const buttons = findAll(tree, node => node.__type === 'button' && String(node.children).startsWith('Replace same'))
  expect(buttons).toHaveLength(2)
  buttons[1].onClick(); tree = render()
  expect(findAll(tree, node => node.role === 'alert')[0].children).toContain('only one source')
  expect(findAll(tree, node => node.type === 'checkbox').map(box => box.checked)).toEqual([true, true])
  expect(findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0].disabled).toBe(true)
  findAll(tree, node => node.type === 'checkbox')[0].onChange(); tree = render()
  expect(findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0].disabled).toBe(false)
  tree.children[0].children[2].onClick(); tree = render()
  findAll(tree, node => typeof node.__type === 'function' && node.stagePreset)[0].stagePreset({ selection: { skills: ['same'], mcpServers: ['docs'] } })
  tree.children[0].children[0].onClick(); tree = render()
  findAll(tree, node => node.__type === 'button' && node.children === 'Remove legacy name same')[0].onClick()
  tree = render()
  expect(findAll(tree, node => node.role === 'alert')).toHaveLength(0)
  expect(findAll(tree, node => node.type === 'checkbox').map(box => box.checked)).toEqual([false, false])
  tree.children[0].children[1].onClick()
  tree = render()
  const mcpView = findAll(tree, node => typeof node.__type === 'function' && node.managed)[0]
  expect(mcpView.draft.mcpServers).toContain('docs')
})

test('stale server conflict and missing replies show named accessible guidance while retaining the draft', async () => {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const model = loadModel()
  const a = { scope: 'user', root: '/a', name: 'alpha' }
  let response = { status: 'rejected', reason: 'same-name-conflict', conflicts: [{ name: 'alpha', root: '/private' }] }
  const props = { sessionId: 's', model, fetchConditions: async () => ({ conditions: [] }),
    fetchListing: async () => ({ skills: [{ name: 'alpha', scope: 'user', status: 'parsed', identity: a }], mcpServers: [] }),
    fetchReceipt: async () => ({ status: 'applied', revision: 1, effective: { skills: [], skillIdentities: [], mcpServers: [] }, warnings: [] }),
    applySelection: async () => response }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render(); await new Promise(resolve => setTimeout(resolve, 0))
  findAll(render(), node => node.type === 'checkbox')[0].onChange()
  findAll(render(), node => node.__type === 'button' && node.children === 'Apply')[0].onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = render()
  expect(findAll(tree, node => node.role === 'alert')[0].children).toContain('alpha')
  expect(findAll(tree, node => node.role === 'alert')[0].children.includes('/private')).toBe(false)
  expect(findAll(tree, node => node.type === 'checkbox')[0].checked).toBe(true)
  response = { status: 'missing', missing: ['alpha'] }
  findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0].onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = render()
  expect(findAll(tree, node => node.role === 'alert')[0].children).toContain('could not resolve alpha')
  expect(findAll(tree, node => node.type === 'checkbox')[0].checked).toBe(true)
})

test('accepted Apply with degraded refresh keeps the selection, marks counts unknown and never double submits', async () => {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const model = loadModel()
  const identity = { scope: 'user', root: '/skills', name: 'chosen' }
  const complete = { status: 'applied', revision: 9, effective: { skills: [], skillIdentities: [], mcpServers: [], digest: 'a'.repeat(64) }, warnings: [] }
  const degraded = { status: 'applied', revision: 10, effective: { skills: [], skillIdentities: [], mcpServers: [], digest: 'b'.repeat(64) }, warnings: ['selection-unavailable'] }
  let reads = 0, writes = 0
  const props = { shell: 'sidebar', sessionId: 's', model, t: key => ({ 'capability.effectiveUnknown': '已应用数量未知——请刷新并检查技能来源', 'capability.effectiveUnknownShort': '技能 ? · MCP ?', 'capability.effectiveUnknownDetail': '修订已接受，但有效能力暂无法核实。请刷新并检查技能来源。草稿已保留；只有手动应用才会更改会话。' })[key] ?? key,
    fetchListing: async () => ({ skills: [{ name: 'chosen', scope: 'user', status: 'parsed', identity }], mcpServers: [] }),
    fetchConditions: async () => ({ conditions: [] }),
    fetchReceipt: async () => ++reads === 1 ? complete : degraded,
    applySelection: async () => { writes++; return { status: 'applied', revision: 10 } } }
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render(); await flush()
  let tree = render()
  expect(findAll(tree, node => node.children === '0 skills · 0 MCP')).toHaveLength(1)
  findAll(tree, node => node.type === 'checkbox')[0].onChange()
  tree = render()
  const apply = findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0]
  apply.onClick(); apply.onClick()
  expect(writes).toBe(1)
  await flush()
  tree = render()
  expect(findAll(tree, node => node.type === 'checkbox')[0].checked).toBe(true)
  expect(findAll(tree, node => node.children === '0 skills · 0 MCP')).toHaveLength(0)
  expect(findAll(tree, node => node.children === '技能 ? · MCP ?')).toHaveLength(1)
  expect(findAll(tree, node => node.title === '已应用数量未知——请刷新并检查技能来源')).toHaveLength(1)
  expect(findAll(tree, node => node.role === 'status' && String(node.children).includes('草稿已保留'))).toHaveLength(1)
  expect(findAll(tree, node => node.children === 'Accepted · effective count unknown')).toHaveLength(1)
  tree.children[0].children[2].onClick()
  const preset = findAll(render(), node => typeof node.__type === 'function' && node.stagePreset)[0]
  expect(preset.draft.appliedSourceIssue).toBe('unavailable')
  expect(preset.draft.appliedDigest).toBeUndefined()
  expect(preset.draft.skills).toEqual([identity])
})

test('manager ignores an older initial receipt after a newer degraded refresh', async () => {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const model = loadModel()
  const pending = []
  const props = { sessionId: 's', shell: 'sidebar', model,
    fetchListing: async () => ({ skills: [], mcpServers: [] }), fetchConditions: async () => ({ conditions: [] }),
    fetchReceipt: () => new Promise(resolve => pending.push(resolve)),
    McpManagerView: () => null, applySelection: () => { throw new Error('no Apply expected') } }
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render(); await flush()
  let tree = render()
  tree.children[0].children[1].onClick()
  tree = render()
  const mcpView = findAll(tree, node => typeof node.__type === 'function' && node.managed)[0]
  void mcpView.refreshAll()
  await flush()
  expect(pending).toHaveLength(2)
  pending[1]({ status: 'applied', revision: 10, effective: { skills: [], mcpServers: [] }, warnings: ['selection-unavailable'] })
  await flush()
  expect(findAll(render(), node => node.role === 'status' && String(node.children).includes('cannot be verified'))).toHaveLength(1)
  pending[0]({ status: 'applied', revision: 9, effective: { skills: [], mcpServers: [] }, warnings: [] })
  await flush()
  expect(findAll(render(), node => node.children === '0 skills · 0 MCP')).toHaveLength(0)
})

test('popover without prior draft still announces an incomplete applied receipt', async () => {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const props = { shell: 'popover', sessionId: 's', model: loadModel(),
    fetchListing: async () => ({ skills: [], mcpServers: [] }),
    fetchConditions: async () => ({ conditions: [] }),
    fetchReceipt: async () => ({ status: 'applied', revision: 10, effective: { skills: [], mcpServers: [] }, warnings: ['selection-unavailable'] }) }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render(); await new Promise(resolve => setTimeout(resolve, 0))
  const tree = render()
  expect(tree.children[1]).toBeNull() // pinned popover addBlock stays empty
  expect(tree.children[0].children[1].children).toBe('MCP')
  expect(tree.children[0].children[5].sessionId).toBe('s')
  expect(tree.children[0].children[5].__type.name).toBe('SkillPathManager')
  expect(typeof tree.children[0].children[5].refreshCapabilities).toBe('function')
  expect(findAll(tree, node => node.role === 'status' && String(node.children).includes('cannot be verified'))).toHaveLength(1)
  expect(findAll(tree, node => node.children === '0 skills · 0 MCP')).toHaveLength(0)
  expect(findAll(tree, node => node.children === 'Apply')[0].disabled).toBe(true)
})

test('first degraded open requires explicit overwrite confirmation before recovery Apply', async () => {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const model = loadModel()
  const identity = { scope: 'user', root: '/skills', name: 'new' }
  let writes = 0
  const props = { shell: 'popover', sessionId: 's', model,
    fetchListing: async () => ({ skills: [{ name: 'new', scope: 'user', status: 'parsed', identity }], mcpServers: [] }),
    fetchConditions: async () => ({ conditions: [] }),
    fetchReceipt: async () => ({ status: 'applied', revision: 10, effective: { skills: [], skillIdentities: [], mcpServers: [] }, warnings: ['selection-unavailable'] }),
    applySelection: async (_id, request) => { writes++; expect(request.expectedRevision).toBe(10); return { status: 'applied', revision: 11 } } }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render(); await new Promise(resolve => setTimeout(resolve, 0))
  let tree = render()
  expect(findAll(tree, node => node.role === 'alert' && String(node.children).includes('other accepted Skills'))).toHaveLength(1)
  findAll(tree, node => node.type === 'checkbox')[0].onChange()
  tree = render()
  expect(findAll(tree, node => node.children === '+1 skills')).toHaveLength(0)
  let apply = findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0]
  expect(apply.disabled).toBe(true)
  apply.onClick(); expect(writes).toBe(0)
  findAll(tree, node => node.__type === 'button' && node.children === 'Discard')[0].onClick()
  expect(writes).toBe(0)
  findAll(render(), node => node.type === 'checkbox')[0].onChange()
  tree = render()
  findAll(tree, node => node.__type === 'button' && node.children === 'Confirm replacing unknown selection')[0].onClick()
  tree = render()
  expect(findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0].disabled).toBe(false)
  findAll(tree, node => node.type === 'checkbox')[0].onChange()
  tree = render()
  expect(findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0].disabled).toBe(true)
  findAll(tree, node => node.type === 'checkbox')[0].onChange()
  tree = render()
  expect(findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0].disabled).toBe(true)
  findAll(tree, node => node.__type === 'button' && node.children === 'Confirm replacing unknown selection')[0].onClick()
  findAll(render(), node => node.__type === 'button' && node.children === 'Apply')[0].onClick()
  expect(writes).toBe(1)
})

test('a preset reference the listing cannot resolve never disables Apply and reports the skipped set', async () => {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const model = loadModel()
  // The local identity exists here; the workspace-A identity is the same
  // invocation name saved in another workspace and has no applicable row.
  const local = { scope: 'project', root: '/ws-b/.dsh/skills', name: 'travel', provenance: null, opaqueId: 'local-travel', portable: false }
  const foreign = { scope: 'project', root: '/ws-a/.dsh/skills', name: 'travel', provenance: null, opaqueId: 'foreign-travel', portable: false }
  let applied = null
  const props = {
    shell: 'sidebar', sessionId: 's', model,
    fetchListing: async () => ({ skills: [{ name: 'travel', scope: 'project', status: 'parsed', identity: local, selected: false }], mcpServers: [] }),
    fetchConditions: async () => ({ conditions: [] }),
    fetchReceipt: async () => ({ status: 'applied', revision: 1, effective: { skills: [], skillIdentities: [], mcpServers: [] }, warnings: [] }),
    applySelection: async (_sessionId, request) => {
      applied = request
      return { status: 'applied', revision: 2, skipped: [{ name: 'travel', reason: 'not applicable in this workspace' }] }
    },
  }
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render(); await flush()
  let tree = render()
  tree.children[0].children[2].onClick() // Presets tab
  tree = render()
  findAll(tree, node => typeof node.__type === 'function' && node.stagePreset)[0]
    .stagePreset({ selection: { skills: [local, foreign], mcpServers: [] } })
  tree = render()
  // No same-name warning: only the resolvable local identity participates.
  expect(findAll(tree, node => node.role === 'alert')).toHaveLength(0)
  tree.children[0].children[0].onClick() // Skills tab
  tree = render()
  const apply = findAll(tree, node => node.__type === 'button' && node.children === 'Apply')[0]
  expect(apply.disabled).toBe(false)
  apply.onClick()
  await flush()
  // The draft travels verbatim (order is the model's identity sort): the
  // server owns the skip-vs-unknown decision.
  expect(applied.skills.map(entry => entry.root).sort()).toEqual([foreign.root, local.root])
  tree = render()
  expect(findAll(tree, node => node.children === 'skipped 1 (not applicable here)')).toHaveLength(1)
  const chip = findAll(tree, node => node.__type === 'span' && typeof node.title === 'string' && node.title.includes('not applicable in this workspace'))
  expect(chip).toHaveLength(1)
})

test('pending Classic inventory refreshes only listing with a bounded budget and stops on disposal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  let reads = 0, receipts = 0
  const props = { sessionId: 's1', model: loadModel(), McpManagerView() {},
    fetchListing: async () => { reads++; return { skills: [], mcpServers: [{ identity: 'docs', state: 'starting' }] } },
    fetchReceipt: async () => { receipts++; return null },
  }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  const tick = async () => { t.mock.timers.tick(60000); await new Promise(resolve => setImmediate(resolve)) }
  render()
  await new Promise(resolve => setImmediate(resolve))
  render().children[0].children[1].onClick()
  render()
  for (let i = 0; i < 12; i++) await tick()
  expect(reads).toBeGreaterThan(1)
  expect(reads <= 6).toBe(true)
  expect(receipts).toBe(1)
  const count = reads
  react.unmount()
  await tick()
  expect(reads).toBe(count)
})

test('unanswered first list can retry without accepting its late response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  const old = Promise.withResolvers()
  let n = 0
  const props = { sessionId: 's1', model: loadModel(), fetchListing: () => ++n === 1 ? old.promise : Promise.resolve({ skills: [], mcpServers: [] }) }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  render()
  t.mock.timers.tick(60000)
  await new Promise(resolve => setImmediate(resolve))
  findAll(render(), node => node.children === 'Refresh')[0].onClick()
  await new Promise(resolve => setImmediate(resolve))
  old.resolve({ error: true })
  await new Promise(resolve => setImmediate(resolve))
  expect(n).toBe(2)
  expect(render().children[0].children[1].onClick).toBeTruthy()
})

const settlePanel = () => new Promise(resolve => setImmediate(resolve))
async function managerFixture(overrides) {
  const react = makeReactStub({ useState: 0, useEffect: 0 })
  const { exports } = await loadClientChunk('lib/client.capability-manager.js', requireStubFor(react))
  let notify
  const props = { sessionId: 's', model: loadModel(), McpManagerView() {},
    subscribeFrames(fn) { notify = fn }, ...overrides }
  const render = () => { react.begin(); return exports.CapabilityManagerPanel(props) }
  const open = async () => {
    render(); await settlePanel()
    render().children[0].children[1].onClick?.()
  }
  await open()
  return { frame: () => notify({ sessionId: 's' }), view: () => findAll(render(), n => n.refreshAll)[0],
    close: () => { react.unmount(); react.reset() }, open, render }
}

const inventory = version => ({ version, skills: [], mcpServers: [] })
const receiptAt = revision => ({ status: 'applied', revision, effective: { skills: [], mcpServers: [] } })

test('matching frames and manual refresh keep one trailing read per slow resource', async () => {
  const gate = Promise.withResolvers()
  let lists = 0, receipts = 0
  const panel = await managerFixture({
    fetchListing: async () => { const n = ++lists; if (n > 1) await gate.promise; return inventory(n) },
    fetchReceipt: async () => { const n = ++receipts; if (n > 1) await gate.promise; return receiptAt(n) },
  })
  try {
    const view = panel.view()
    for (let i = 0; i < 64; i++) i % 2 ? panel.frame() : void view.refreshAll()
    await settlePanel()
    expect(panel.view().listing.version).toBe(1)
    expect([lists, receipts]).toEqual([2, 2])
    gate.resolve(); await settlePanel()
    expect([lists, receipts]).toEqual([3, 3])
    expect(panel.view().listing.version).toBe(3)
    expect(panel.view().receipt.revision).toBe(3)
  } finally { panel.close(); gate.resolve() }
})

test('reopening cannot free unreturned calls; a freed slot serves only the live panel', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lists = [], receipts = []
  const hold = calls => { const gate = Promise.withResolvers(); calls.push(gate); return gate.promise }
  const panel = await managerFixture({ fetchListing: () => hold(lists), fetchReceipt: () => hold(receipts) })
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(10000); await settlePanel()
    panel.close(); await panel.open()
  }
  expect([lists.length, receipts.length]).toEqual([2, 2])
  lists[1].resolve(inventory(2)); receipts[1].resolve(receiptAt(2)); await settlePanel()
  expect([lists.length, receipts.length]).toEqual([3, 3])
  lists[2].resolve(inventory(3)); receipts[2].resolve(receiptAt(3)); await settlePanel()
  lists[0].resolve(inventory(1)); receipts[0].resolve(receiptAt(1)); await settlePanel()
  panel.render().children[0].children[1].onClick()
  expect(panel.view().listing.version).toBe(3)
  expect(panel.view().receipt.revision).toBe(3)
  panel.close()
})

test('Apply verifies on fresh reads even with a pending pre-write frame', async () => {
  let lists = 0, receipts = 0, writes = 0
  const gate = Promise.withResolvers()
  const panel = await managerFixture({
    fetchListing: async () => { const n = ++lists; if (n === 2) await gate.promise; return inventory(n) },
    fetchReceipt: async () => { const n = ++receipts; if (n === 2) await gate.promise; return receiptAt(n) },
    applySelection: async () => { writes++; return receiptAt(3) },
  })
  try {
    panel.view().toggle('mcpServers', 'docs')
    panel.frame()
    findAll(panel.render(), n => n.children === 'Apply')[0].onClick()
    await settlePanel()
    expect(writes).toBe(1)
    expect(panel.view().listing.version).toBe(3)
    gate.resolve(); await settlePanel()
    expect(panel.view().receipt.revision).toBe(3)
    expect(panel.view().listing.version).toBe(3)
  } finally { panel.close(); gate.resolve() }
})

test('invalid inventory never verifies a write or replaces the last rows and dirty draft', async () => {
  let data = inventory(1)
  const panel = await managerFixture({ fetchListing: async () => data, fetchReceipt: async () => receiptAt(1) })
  panel.view().toggle('mcpServers', 'docs')
  for (const mcpServers of [{}, [null], [42], [{ identity: {} }]]) {
    data = { ...inventory(2), mcpServers }
    const result = await panel.view().refreshAll()
    expect(result.listing).toBeNull()
    expect(panel.view().listing.version).toBe(1)
    expect(panel.view().listing.stale).toBe(true)
    expect(panel.view().draft.mcpServers).toEqual(['docs'])
  }
  panel.close()
})

test('invalid MCP receipt rows cannot prove the applied count or discard edits', async () => {
  let receipt = receiptAt(1)
  const panel = await managerFixture({ fetchListing: () => inventory(1), fetchReceipt: () => receipt })
  panel.view().toggle('mcpServers', 'docs')
  receipt = receiptAt(2)
  receipt.effective.mcpServers = [null]
  await panel.view().refreshAll()
  expect(panel.view().draft.unknownBaseline).toBe(true)
  expect(panel.view().draft.mcpServers).toEqual(['docs'])
  expect(findAll(panel.render(), n => n.role === 'status' && String(n.children).includes('cannot be verified'))).toHaveLength(1)
  panel.close()
})

test('a slow receipt cannot return a superseded listing as fresh evidence', async () => {
  const old = Promise.withResolvers()
  let lists = 0, receipts = 0
  const panel = await managerFixture({ fetchListing: () => inventory(++lists),
    fetchReceipt: () => ++receipts === 2 ? old.promise : receiptAt(receipts) })
  const first = panel.view().refreshAll()
  await settlePanel()
  const next = panel.view().refreshAll()
  await settlePanel()
  old.resolve(receiptAt(2))
  expect((await first).listing).toBeNull()
  expect((await next).listing.version).toBe(3)
  panel.close()
})
