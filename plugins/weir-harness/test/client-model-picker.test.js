// The model picker is a package-local chunk of weir-harness
// (lib/client.model-picker.js) since the standalone `weir-model-picker` package
// turned out to be undeliverable: it was private, never published, and the
// bundle patch mounted it by a bare specifier no consumer profile could
// resolve. These are the pre-move assertions of that package's client test,
// kept verbatim as behaviour pins, plus the registration contract that now
// binds the chunk to its owning package.
import { describe, expect, it } from './helpers.js'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { deferred, makeReactRuntime, textOf } from './helpers/react-test-helpers.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

async function mountablePicker(readCatalog) {
  const h = makeReactRuntime()
  const stub = makeRequireStub()
  const { exports } = await loadClientChunk('lib/client.model-picker.js', name => name === 'react' ? { ...stub(name), ...h.react } : stub(name))
  const { exports: ui } = await loadClientChunk('lib/client.weir-ui.js', stub)
  const { ModelPickerField } = exports.createModelPicker(ui, readCatalog)
  const changes = []
  const render = (...values) => {
    h.begin()
    const fields = values.map(value => ModelPickerField({ value, t: key => key, onChange: v => changes.push(v), getSession: () => ({}) }))
    h.mount(fields)
    h.effects()
    return fields.map(field => field.children)
  }
  return { render, changes, unmount: h.unmount }
}

const CATALOG_GROUPS = [
  { id: 'p', models: [{ id: 'm', name: 'M Name', reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }] } }] },
]

function makeRequireStub(states = {}) {
  return (name) => {
    if (name === 'react') {
      return {
        useState: (initial) => {
          if (initial === false) return [states.open ?? false, () => {}]
          if (initial === 'root') return [states.pane ?? 'root', () => {}]
          if (initial && initial.status === 'idle') {
            return [states.catalog ?? { status: 'ready', groups: CATALOG_GROUPS }, states.setCatalog ?? (() => {})]
          }
          return [initial, () => {}]
        },
        useEffect: () => {},
        useRef: (initial) => ({ current: initial }),
        useCallback: (fn) => fn,
        Component: class {
          constructor(props) {
            this.props = props
          }
        },
      }
    }
    if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ __type: type, ...(props ?? {}) }), jsxs: (type, props) => ({ __type: type, ...(props ?? {}) }) }
    throw new Error(`unexpected require ${name}`)
  }
}

async function loadPicker(states) {
  const { exports: ui } = await loadClientChunk('lib/client.weir-ui.js', makeRequireStub())
  const { definition, exports } = await loadClientChunk('lib/client.model-picker.js', makeRequireStub(states))
  return { definition, picker: exports.createModelPicker(ui) }
}

/**
 * The model picker library (lib/client.model-picker.js) in its build-output
 * format, executed under Node with a stubbed loader and stub React/baseline
 * requires. Guards the crash that motivated the split: model-pane entries must
 * read their {id, name} shape directly (never entry.model.name). The chunk
 * only requires react and react/jsx-runtime; the entry injects the shared UI.
 */
describe('weir model picker client chunk', () => {
  it('registers under its owning package with its chunk name and exports the picker surface', async () => {
    const { definition, picker } = await loadPicker()
    // A package-local chunk registers under the package id plus its `chunk`
    // field; it is NOT a package client plugin, so it carries no inject/apply.
    expect(definition.id).toBe('weir-harness')
    expect(definition.chunk).toBe('client.model-picker.js')
    expect(typeof picker.ModelPickerField).toBe('function')
    expect(typeof picker.ModelPickerBoundary).toBe('function')
  })

  it('shares a lazy RC1 catalog across mounted rungs and uses group names, model IDs and supported efforts', async () => {
    const request = deferred()
    const calls = []
    const { render, changes } = await mountablePicker((...args) => { calls.push(args); return request.promise })
    const selected = { provider: 'p', model: 'm', reasoningEffort: 'low' }
    const draw = () => render(selected, {})
    expect(calls).toEqual([])
    draw()
    await flush()
    expect(calls).toEqual([[]])
    request.resolve({ ok: true, value: { groups: [{ ...CATALOG_GROUPS[0], name: 'Provider' }], failures: [{ id: 'missing' }] } })
    await flush()
    const [[first], [second]] = draw()
    expect(textOf(first)).toBe('M Name · Low')
    first.onClick()
    second.onClick()
    const [[, root], [, other]] = draw()
    root.children[1].onSelect()
    other.children[0].onSelect()
    const [[, efforts], [, models]] = draw()
    expect(textOf(efforts)).toContain('Low')
    expect(textOf(models)).toBe('ProviderM Name')
    models.children[1].onSelect()
    expect(changes).toEqual([selected])
    expect(calls).toHaveLength(1)
    render(selected, {}, {}) // a later mount refreshes rather than reading a stale cache
    await flush()
    expect(calls).toHaveLength(2)
  })

  it('a hanging catalog releases the retry trigger without rewriting the intent selection', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const old = deferred()
    let calls = 0
    const h = await mountablePicker(() => ++calls === 1 ? old.promise : { ok: true, value: { groups: CATALOG_GROUPS } })
    const draw = () => h.render({ provider: 'p', model: 'm' })[0][0]
    draw(); await flush()
    t.mock.timers.tick(15000); await flush()
    const retry = draw()
    expect(retry.disabled).toBe(false)
    expect(textOf(retry)).toContain('p/m')
    retry.onClick({}); draw(); await flush()
    old.resolve({ ok: true, value: { groups: [] } }); await flush()
    expect(textOf(draw())).toContain('M Name')
    expect(h.changes).toEqual([])
    h.unmount()
  })

  it('bounds retries across synchronous throws, rejection, negative and unusable results; recovers manually', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const attempts = [
      () => { throw new Error('not connected') }, () => Promise.reject(new Error('offline')),
      () => ({ ok: false }), () => ({ ok: true, value: { groups: [{}] } }),
      () => ({ ok: true, value: { groups: [], failures: [{ id: 'offline' }] } }),
      () => ({ ok: true, value: { groups: CATALOG_GROUPS } }),
    ]
    let count = 0
    const h = await mountablePicker(() => attempts[count++]())
    const draw = () => h.render({ provider: 'p', model: 'm' })[0]
    draw()
    for (const [index, delay] of [2000, 4000, 8000, 16000, 60000].entries()) {
      await flush()
      const field = draw()
      expect(textOf(field[0])).toContain('catalogFailed')
      expect(textOf(field)).toContain('p/m')
      t.mock.timers.tick(delay - 1)
      draw()
      await flush()
      expect(count).toBe(index + 1)
      t.mock.timers.tick(1)
      draw()
    }
    await flush()
    expect(count).toBe(5)
    draw()[0].onClick()
    draw()
    await flush()
    expect(textOf(draw())).toContain('M Name')
    expect(h.changes).toEqual([])
  })

  it('keeps valid empty results out of backoff and never opens a blank menu', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let calls = 0
    const h = await mountablePicker(() => { calls++; return { ok: true, value: { groups: [], failures: [] } } })
    h.render({})
    await flush()
    const [field] = h.render({})
    expect(textOf(field)).toContain('catalogEmpty')
    t.mock.timers.tick(10000)
    h.render({})
    await flush()
    expect(calls).toBe(1)
    field[0].onClick()
    expect(h.render({})[0][1]).toBeNull()
  })

  it('keeps the latest selection and does not retry after unmount', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const request = deferred()
    let calls = 0
    const h = await mountablePicker(() => { calls++; return request.promise })
    h.render({ provider: 'p', model: 'm' })
    h.render({ provider: 'other', model: 'unknown' })
    request.resolve({ ok: false })
    await flush()
    expect(textOf(h.render({ provider: 'other', model: 'unknown' }))).toContain('other/unknown')
    const cancel = t.mock.method(globalThis, 'clearTimeout')
    h.unmount()
    expect(cancel.mock.callCount()).toBe(1)
    t.mock.timers.tick(30000)
    await flush()
    expect(calls).toBe(1)
    expect(h.changes).toEqual([])
  })

  it('loads and renders the trigger for every catalog state', async () => {
    const t = (key) => key
    const empty = { provider: '', model: '', reasoningEffort: '' }
    const base = { value: { provider: 'p', model: 'm', reasoningEffort: 'low' }, onChange: () => {}, getSession: () => undefined, t, disabled: false }
    // catalog ready via the stub: trigger shows "model · effort"
    const { picker: ready } = await loadPicker()
    const rendered = ready.ModelPickerField(base)
    expect(rendered.children[0].className).toBe('weir-ui-picker-trigger')
    expect(rendered.children[0]['aria-haspopup']).toBe('menu')
    expect(rendered.children[0].children[1].children.stroke).toBe('currentColor')
    expect(rendered.children[0].children[0].children).toBe('M Name · Low')
    // catalog loading: the trigger names the state
    const { picker: loading } = await loadPicker({ catalog: { status: 'loading', groups: [] } })
    expect(loading.ModelPickerField({ ...base, value: empty }).children[0].children[0].children).toBe('catalogLoading')
    // catalog failed: the failure text with nothing selected, the stored
    // selection while one exists (manual entry stays usable)
    const { picker: failed } = await loadPicker({ catalog: { status: 'error', groups: [] } })
    expect(failed.ModelPickerField({ ...base, value: empty }).children[0].children[0].children).toBe('catalogFailed')
    expect(failed.ModelPickerField(base).children[0].children[0].children).toBe('p/m')
  })

  it('model-pane entries read their own name shape (regression guard)', async () => {
    const { picker: surface } = await loadPicker({ open: true, pane: 'model' })
    const t = (key) => key
    const rendered = surface.ModelPickerField({
      value: { provider: '', model: '', reasoningEffort: '' },
      onChange: () => {},
      getSession: () => undefined,
      t,
      disabled: false,
    })
    // open menu on the model pane: group header + one model row reading
    // entry.name directly (the old code read entry.model.name → crash)
    const menu = rendered.children[1]
    expect(menu.__type.name).toBe('Menu')
    expect(menu.modelPicker).toBe(true)
    expect(menu.focusKey).toBe('model:ready')
    const [header, row] = menu.children
    expect(header.className).toBe('weir-ui-menu-heading')
    expect(row.__type.name).toBe('MenuItem')
    expect(header.children).toBe('p')
    expect(row.children[0].children).toBe('M Name')
    expect(row.children[1]).toBeNull()
    // selection commits the full selection with the default effort
    let selected = null
    const clickable = surface.ModelPickerField({
      value: { provider: '', model: '', reasoningEffort: '' },
      onChange: (selection) => {
        selected = selection
      },
      getSession: () => undefined,
      t,
      disabled: false,
    })
    // drive the row's onSelect from the just-rendered menu directly
    const menu2 = clickable.children[1]
    menu2.children[1].onSelect()
    expect(selected).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'low' })
  })

  it('preserves provider-default effort and restores focus when choosing reasoning', async () => {
    const catalog = { status: 'ready', groups: [{ id: 'p', models: [
      { id: 'n', name: 'N Name', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
    ] }] }
    const { picker } = await loadPicker({ open: true, pane: 'effort', catalog })
    const events = []
    const rendered = picker.ModelPickerField({ value: { provider: 'p', model: 'n', reasoningEffort: 'high' }, onChange: value => events.push(value), t: key => key })
    const [trigger, menu] = rendered.children
    trigger.ref.current = { focus: options => events.push(options) }
    expect(trigger.children[0].children).toBe('N Name · High')
    expect(menu.focusKey).toBe('effort:ready')
    expect(menu.children[1].checked).toBe(true)
    expect(menu.children[0].children[0].children).toBe('effortProviderDefault')
    menu.children[0].onSelect()
    expect(events).toEqual([{ preventScroll: true }, { provider: 'p', model: 'n', reasoningEffort: '' }])
  })

  it('makes a failed catalog retryable without replacing the stored selection', async () => {
    const updates = []
    const { picker } = await loadPicker({
      catalog: { status: 'error', groups: [] }, setCatalog: update => updates.push(update),
    })
    const [trigger] = picker.ModelPickerField({ value: { provider: 'p', model: 'm' }, t: key => key }).children
    expect(trigger.children[0].children).toBe('p/m')
    trigger.onClick()
    expect(updates).toEqual([{ status: 'idle', groups: [] }])
  })

  it('the boundary renders the caller fallback only after the picker throws', async () => {
    const { picker: surface } = await loadPicker()
    const boundary = new surface.ModelPickerBoundary({ fallback: 'fallback-node', children: 'picker-node' })
    expect(boundary.state.failed).toBe(false)
    expect(boundary.render()).toBe('picker-node')
    boundary.state = { failed: true }
    expect(boundary.render()).toBe('fallback-node')
  })
})

it('catalog timeouts keep physical slots until settlement and permit later recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = []
  const h = await mountablePicker(() => { const gate = deferred(); calls.push(gate); return gate.promise })
  const draw = () => h.render({ provider: 'p', model: 'm' })[0][0]
  draw(); await flush()
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(10000); await flush()
    const retry = draw()
    expect(textOf(retry)).toContain('p/m')
    retry.onClick({}); draw(); await flush()
  }
  expect(calls).toHaveLength(2)
  calls[0].resolve({ ok: false }); await flush()
  draw().onClick({}); draw(); await flush()
  expect(calls).toHaveLength(3)
  calls[2].resolve({ ok: true, value: { groups: CATALOG_GROUPS } }); await flush()
  calls[1].resolve({ ok: false }); await flush()
  expect(textOf(draw())).toContain('M Name')
  h.unmount()
})
