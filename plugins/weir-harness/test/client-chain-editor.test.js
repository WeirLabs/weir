import { describe, expect, it } from './helpers.js'
import { loadClientChunk } from './helpers/load-client-chunk.js'

import { findAll, makeReactRuntime, textOf } from './helpers/react-test-helpers.js'

describe('client.chain-editor chunk', () => {
  const PICKER_STUB = { ModelPickerField: (props) => ({ __picker: props }) }
  async function loadEditor() {
    const reactStub = makeReactRuntime()
    reactStub.react.Component = class { constructor(props) { this.props = props } }
    const jsx = (__type, props, key) => ({ __type, ...props, key: key ?? props.key })
    const requireStub = (name) => {
      if (name === 'react') return reactStub.react
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { Tag: (props) => ({ __tag: props }) }
      throw new Error(`unexpected require ${name}`)
    }
    const { definition, exports } = await loadClientChunk('lib/client.chain-editor.js', requireStub)
    const { exports: model } = await loadClientChunk('lib/client.chain-model.js')
    const { exports: picker } = await loadClientChunk('lib/client.model-picker.js', requireStub)
    return { definition, exports, model, reactStub, picker: picker.createModelPicker({}) }
  }

  const categories = { field: 'delegateCategoryChains' }
  const agents = { field: 'delegateAgentChains', rows: ['finder', 'scholar', 'advisor'], rowLabelPrefix: 'chainAgent_', panelHintKey: 'chainAgentPanelHint' }
  const button = (tree, label) => findAll(tree, n => n.__type === 'button' && textOf(n).includes(label))[0]
  const inputs = tree => findAll(tree, n => n.__type === 'input')
  const rung = model => ({ provider: 'p', model })
  async function route(page, options = {}) {
    const { exports, model, reactStub, picker } = await loadEditor()
    const edits = []
    const props = { model, modelPicker: picker, t: key => key, text: '', disabled: false, ...page,
      edit(field, text) { edits.push([field, text]); props.text = text }, ...options }
    const render = () => {
      reactStub.begin()
      const tree = exports.ChainEditorField(props)
      reactStub.mount(tree)
      reactStub.effects()
      return tree
    }
    const click = key => button(render(), key).onClick()
    const boundaries = () => findAll(render(), n => n.__type === picker.ModelPickerBoundary)
    return { render, click, props, edits, model, boundaries, picker, document: reactStub.document }
  }

  for (const page of [categories, agents]) {
    const row = page === categories ? 'quick' : 'finder'
    it(`${row}: shows translated summaries and priorities, restores inheritance and keyboard focus`, async () => {
      const { exports: settings } = await loadClientChunk('lib/client.settings-page.js', () => ({}))
      for (const locale of ['en', 'zh']) {
        const { render, click, props, model, boundaries, document } = await route(page)
        const dict = { ...settings.dictionaries[locale], ...model.dictionaries[locale] }
        props.t = (key, values) => dict[key].replace(/\{(\w+)\}/g, (_, id) => values[id])
        const rows = page.rows ?? model.CHAIN_CATEGORIES
        const inherited = page === categories ? dict.chainSession : dict.chainCaller
        const edit = button(render(), dict.chainEdit)
        expect(edit['aria-expanded']).toBe(false)
        expect(textOf(render())).toContain(`0 / ${rows.length}`)
        edit.onClick()
        const tree = render()
        expect(button(tree, dict.chainEdit)['aria-expanded']).toBe(true)
        expect(document.activeElement.id).toBe(button(tree, dict.chainEdit)['aria-controls'])
        expect(boundaries()).toHaveLength(0)
        expect(findAll(tree, n => n.children === inherited)).toHaveLength(rows.length)
        for (const name of rows) {
          const key = (page.rowLabelPrefix ?? 'chainCategory_') + name
          expect(textOf(tree)).toContain(dict[key])
          expect(textOf(tree)).toContain(dict[key + '_desc'])
        }
        for (let i = 0; i < 3; i++) {
          click(i ? dict.chainAddRung : dict.modelEmpty)
          boundaries()[i].children.onChange(rung('model' + i))
        }
        expect(textOf(render())).toContain(locale === 'zh' ? '备选 2' : 'Fallback 2')
        click(dict.chainRemove)
        expect(boundaries().map(b => b.children.label)).toEqual([
          `${dict[(page.rowLabelPrefix ?? 'chainCategory_') + row]} · ${dict.chainPrimary}`,
          `${dict[(page.rowLabelPrefix ?? 'chainCategory_') + row]} · ${locale === 'zh' ? '备选 1' : 'Fallback 1'}`,
        ])
        click(dict.chainApply)
        expect(textOf(render())).toContain(`1 / ${rows.length}`)
        expect(document.activeElement).toBe(edit.ref.current)
        click(dict.chainEdit)
        click(dict.chainClear)
        expect(findAll(render(), n => n.children === inherited)).toHaveLength(rows.length)
        click(dict.chainApply)
        expect(props.text).toBe('{}')
      }
    })

    it(`${row}: prevents partial drafts and repeated edits, permits cancel, reset and read-only review`, async () => {
      let resets = 0
      const { click, props, edits, render, document } = await route(page, { modelPicker: null, overridden: true, onReset: () => resets++ })
      click('chainEdit')
      click('modelEmpty')
      expect(button(render(), 'chainEdit').disabled).toBe(true)
      for (const pair of [['', 'm'], ['  ', 'm'], ['p', ' '], ['p', '']]) {
        inputs(render()).slice(0, 2).forEach((n, i) => n.onChange({ target: { value: pair[i] } }))
        click('chainEdit')
        expect(inputs(render()).slice(0, 2).map(n => n.value)).toEqual(pair)
        expect(button(render(), 'chainApply').disabled).toBe(true)
        expect(textOf(render())).toContain(pair[0].trim() ? 'chainMissingModel' : 'chainMissingProvider')
        click('chainApply')
        expect(edits).toHaveLength(0)
      }
      inputs(render())[1].onChange({ target: { value: 'complete' } })
      expect(button(render(), 'chainApply').disabled).toBe(false)
      props.disabled = true
      for (const key of ['chainApply', 'chainClear', 'chainAddRung', 'chainRemove', 'reset']) expect(button(render(), key).disabled).toBe(true)
      expect(inputs(render()).every(n => n.disabled)).toBe(true)
      expect(button(render(), 'chainCancel').disabled).toBe(false)
      props.disabled = false
      click('chainCancel')
      const closed = render()
      expect(document.activeElement).toBe(button(closed, 'chainEdit').ref.current)
      click('chainEdit')
      expect(inputs(render())).toHaveLength(0)
      click('modelEmpty')
      click('reset')
      expect(resets).toBe(1)
      expect(button(render(), 'chainEdit')['aria-expanded']).toBe(false)
      expect(edits).toHaveLength(0)
    })

    it(`${row}: isolates a broken rung, preserves adjacent keys and serializes only this field`, async () => {
      const text = JSON.stringify({ [row]: [rung('one'), rung('two')], ghost: [rung('x')] })
      const { click, render, edits, boundaries, picker } = await route(page, { text })
      expect(boundaries()).toHaveLength(0)
      click('chainEdit')
      expect(boundaries()).toHaveLength(2)
      click('chainAddRung')
      boundaries()[2].children.onChange({ ...rung('three'), reasoningEffort: 'low' })
      const [first, second] = boundaries()
      const boundary = new picker.ModelPickerBoundary(second)
      boundary.state = picker.ModelPickerBoundary.getDerivedStateFromError(new Error('bad picker'))
      const fields = inputs(boundary.render())
      expect(fields.map(n => n.value)).toEqual(['p', 'two', ''])
      fields[1].onChange({ target: { value: 'repaired' } })
      expect(first.children.__type).toBe(picker.ModelPickerField)
      const keys = () => findAll(render(), n => n.key != null && button(n, 'chainRemove') && findAll(n, item => item.__type === picker.ModelPickerBoundary).length === 1).map(n => n.key)
      const before = keys()
      expect(new Set(before).size).toBe(3)
      click('chainRemove')
      expect(keys()).toEqual(before.slice(1))
      expect(boundaries().map(n => n.children.value.model)).toEqual(['repaired', 'three'])
      click('chainApply')
      expect(edits).toEqual([[page.field, JSON.stringify({ [row]: [rung('repaired'), { ...rung('three'), reasoningEffort: 'low' }] }, null, 2)]])
    })

    it(`${row}: offers labelled text controls for existing and added models without a picker`, async () => {
      const { render, click, edits } = await route(page, { modelPicker: undefined, text: JSON.stringify({ [row]: [rung('one')] }) })
      click('chainEdit')
      click('chainAddRung')
      expect(inputs(render()).map(n => n.value)).toEqual(['p', 'one', '', '', '', ''])
      expect(findAll(render(), n => n.__type === 'label').slice(3).map(textOf)).toEqual(['tasteChainProvider', 'tasteChainModel', 'tasteChainEffort'])
      inputs(render()).slice(3).forEach((n, i) => n.onChange({ target: { value: ['p', 'two', 'high'][i] } }))
      click('chainApply')
      expect(JSON.parse(edits[0][1])).toEqual({ [row]: [rung('one'), { ...rung('two'), reasoningEffort: 'high' }] })
    })
  }

  it('preserves legal category chain serialization and ignores unknown rows', async () => {
    for (const text of ['', 'not json', '{"deep":[{"provider":"p","model":"m","reasoningEffort":"max"}]}',
      '{"quick":[{"provider":"p","model":"m","reasoningEffort":""}],"visual":[{"provider":"v","model":"m2"}],"unknown":[{"provider":"u","model":"m3"}]}',
      '{"deep":"not-an-array","artistry":[{"provider":"a","model":"m","reasoningEffort":"low"}]}']) {
      const { click, edits, model } = await route(categories, { text })
      click('chainEdit')
      click('chainApply')
      expect(edits).toEqual([[categories.field, model.chainsToJson(model.jsonToChains(text))]])
    }
  })

  it('edits a flat Taste route in plain fields when the picker is absent', async () => {
    const { exports: { TasteChainEditorField }, reactStub } = await loadEditor()
    const { exports: model } = await loadClientChunk('lib/client.taste-model.js')
    const saved = []
    const props = { ...model, t: key => key, text: '', edit: (...args) => saved.push(args) }
    const render = () => { reactStub.begin(); return TasteChainEditorField(props) }
    render().children[0].children[1].children[0].onClick()
    render().children[1].children[0].children[0].onClick() // Add rung
    let panel = render().children[1]
    expect(panel.children.at(-1).children[1].disabled).toBe(true)
    const labels = panel.children[0].children[0].children
    expect(labels.map(label => label.children[0])).toEqual(['tasteChainProvider', 'tasteChainModel', 'tasteChainEffort'])
    labels.forEach((label, index) => label.children[1].onChange({ target: { value: [' provider ', 'model-1', 'high'][index] } }))
    panel = render().children[1]
    expect(panel.children.at(-1).children[1].disabled).toBe(false)
    panel.children.at(-1).children[1].onClick()
    expect(saved).toEqual([['tasteSidecarChain', '[{"provider":"provider","model":"model-1","reasoningEffort":"high"}]']])
  })

  it('keeps each Taste picker within its own boundary and clears to the inherited route', async () => {
    const { exports: { TasteChainEditorField }, reactStub } = await loadEditor()
    const { exports: model } = await loadClientChunk('lib/client.taste-model.js')
    const modelPicker = { ...PICKER_STUB, ModelPickerBoundary: props => props.children }
    const saved = []
    const props = { ...model, t: key => key, text: '[{"provider":"p","model":"m"}]', modelPicker, edit: (...args) => saved.push(args) }
    const render = () => { reactStub.begin(); return TasteChainEditorField(props) }
    render().children[0].children[1].children[0].onClick()
    const [rung, controls] = render().children[1].children
    const [boundary] = rung.children
    expect(boundary.__type).toBe(modelPicker.ModelPickerBoundary)
    expect(boundary.children.__type).toBe(modelPicker.ModelPickerField)
    expect(boundary.children.value).toEqual({ provider: 'p', model: 'm', reasoningEffort: '' })
    expect(boundary.fallback.children).toHaveLength(3)
    boundary.children.onChange({ provider: 'p2', model: 'm2' })
    render().children[1].children.at(-1).children[1].onClick()
    render().children[0].children[1].children[0].onClick()
    controls.children[1].onClick() // Clear
    render().children[1].children.at(-1).children[1].onClick()
    expect(saved).toEqual([['tasteSidecarChain', '[{"provider":"p2","model":"m2"}]'], ['tasteSidecarChain', '']])
  })
})
