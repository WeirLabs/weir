import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { findAll, makeReactRuntime, textOf } from './helpers/react-test-helpers.js'
import { validateDefinition, resolveModePolicy } from '../src/modes/schema.js'
import { parseModeMarkdown, serializeModeMarkdown } from '../src/modes/frontmatter.js'
import { createModeStore } from '../src/modes/loader.js'

const { exports: model } = await loadClientChunk('lib/client.mode-model.js')
const jsx = (tag, props) => ({ tag, ...props })
const review = { kind: 'file', id: 'review', name: 'Review', scope: 'builtin', icon: 'shield', path: '/builtins/review.md', definition: { id: 'review', name: 'Review', tools: { preset: 'readonly' }, instructions: 'Review only.' } }
const shadow = { ...review, scope: 'project', path: '/project/.weir/modes/review.md', name: 'Local Review', definition: { ...review.definition, name: 'Local Review' } }
const catalog = { definitions: [review, shadow], roots: { profile: '/profile/modes', project: '/project/.weir/modes' }, capabilityPresets: ['Front end'], diagnostics: [{ scope: 'project', path: '/project/.weir/modes/broken.md', message: 'Malformed header' }] }

async function kit(locale = 'en') {
  const runtime = makeReactRuntime()
  runtime.react.useReducer = (fn, initial) => {
    const [state, setState] = runtime.react.useState(initial)
    return [state, () => setState(fn)]
  }
  runtime.react.Component = class {}
  const stub = name => name === 'react' ? runtime.react : { jsx, jsxs: jsx }
  const { exports: ui } = await loadClientChunk('lib/client.weir-ui.js', stub)
  const { exports: studio } = await loadClientChunk('lib/client.mode-studio.js', stub)
  const { exports: picker } = await loadClientChunk('lib/client.model-picker.js', stub)
  const t = key => model.dictionaries[locale][key] ?? studio.dictionaries[locale][key] ?? key
  return { runtime, ui, studio, t, picker: picker.createModelPicker(ui) }
}

test('Read-only Save writes the scope and all four policy restrictions; ID conflicts cannot overwrite a sibling', async () => {
  const { studio } = await kit()
  const draft = studio.makeDraft(undefined, 'project')
  draft.access = 'readonly'
  draft.definition = { name: '  Café Checklist  ', instructions: '# Check the spec' }
  const request = studio.saveRequest(draft, catalog, model)
  assert.equal(request.scope, 'project')
  const def = validateDefinition(request.definition)
  assert.equal(def.id, 'cafe-checklist')
  assert.equal(def.name, 'Café Checklist')
  assert.equal(def.instructions, '# Check the spec')
  assert.deepEqual(def.tools, { preset: 'readonly', bash: 'readonly' })
  assert.deepEqual(def.orchestration, { delegation: 'readonly-only', todoDriver: false, worktree: 'deny' })
  draft.definition.name = 'Review'
  assert.deepEqual(studio.saveRequest(draft, catalog, model), { error: 'idConflict', advanced: true })
  draft.definition.id = '../escape'
  assert.deepEqual(studio.saveRequest(draft, catalog, model), { error: 'invalidId', advanced: true })
  assert.equal(model.validId(studio.newId('只读', model.validId)), true)
  assert.equal(studio.newId('Off', model.validId), 'off-mode')
})

test('existing nonstandard policies round-trip without relaxing them; routes and exit restore survive', async () => {
  const { studio } = await kit()
  const original = { ...shadow, definition: {
    ...shadow.definition, tools: { preset: 'edit-only', allow: ['read'], deny: ['write'] },
    orchestration: { worktree: 'deny' }, permissionPreset: 'read-only', capabilityPreset: 'Front end', restoreCapabilitiesOnExit: false,
    model: { chain: [{ provider: 'one', model: 'fast', reasoningEffort: 'low' }, { provider: 'two', model: 'backup' }], restoreOnExit: false },
  } }
  const draft = studio.makeDraft(original)
  assert.equal(draft.access, 'custom')
  const request = studio.saveRequest(draft, catalog, model)
  assert.deepEqual(resolveModePolicy(validateDefinition(request.definition), 'project'), resolveModePolicy(original.definition, 'project'))
  draft.chain = false
  assert.deepEqual(studio.saveRequest(draft, catalog, model).definition.model, { provider: 'one', model: 'fast', reasoningEffort: 'low', restoreOnExit: false })
})

test('the editor discloses Custom controls and keeps technical fields behind Advanced', async () => {
  const { runtime, ui, studio, t, picker } = await kit('zh')
  let draft = studio.makeDraft()
  const props = { model, ui, catalog, t, picker, onSave() {}, setDraft: next => { draft = next } }
  const render = (extra = {}) => { runtime.begin(); return studio.ModeEditor({ ...props, draft, advanced: 0, ...extra }) }
  let editor = render()
  assert.equal(findAll(editor, node => node.tag === ui.Button && node.variant === 'primary').length, 1)
  const details = findAll(editor, node => node.tag === ui.Disclosure)[0]
  assert.equal(details.label, '高级')
  assert.equal(details.defaultOpen, false)
  const detailTree = textOf(details.children)
  assert.match(detailTree, /Malformed header/)
  const disclosureKit = await kit('zh')
  const closed = disclosureKit.ui.Disclosure(details)
  assert.equal(findAll(closed, node => node.tag === 'button')[0]['aria-expanded'], false)
  assert.doesNotMatch(textOf(closed), /Malformed header|broken\.md/)
  const access = findAll(editor, node => node.tag === ui.SegmentedControl)[0]
  assert.deepEqual(access.options.map(item => item.value), ['all', 'readonly', 'custom'])
  const controlsKit = await kit('zh')
  const radios = controlsKit.ui.SegmentedControl(access)
  assert.equal(radios.role, 'radiogroup')
  assert.equal(radios.children[0].role, 'radio')
  assert.equal(radios.children[0]['aria-checked'], true)
  assert.equal(findAll(editor, node => node.tag === ui.Field && node.label === 'Bash').length, 0)
  radios.children[0].onKeyDown({ key: 'End', preventDefault() {} })
  editor = render()
  assert.equal(findAll(editor, node => node.tag === ui.Field && node.label === 'Bash').length, 1)
  assert.equal(findAll(editor, node => node.tag === 'label' && textOf(node).includes('允许编辑文件')).length, 1)
  const pickerSeat = findAll(editor, node => node.tag === picker.ModelPickerBoundary)[0]
  assert.equal(pickerSeat.children.tag, picker.ModelPickerField)
  assert.equal(pickerSeat.children.getSession, undefined)
  assert.equal(pickerSeat.children.t('catalogEmpty'), '暂无模型 · 刷新')
  assert.equal(pickerSeat.children.t('catalogFailed'), '模型列表不可用 · 重试')
  assert.equal(textOf(pickerSeat.fallback), '保持当前')
  assert.ok(findAll(editor, node => node.tag === 'option' && node.value === 'Front end').length)
  assert.deepEqual(Object.keys(studio.dictionaries.en).sort(), Object.keys(studio.dictionaries.zh).sort())
})

test('scope groups retain shadowed built-ins; duplicate and delete use the independent modes channel', async () => {
  const { runtime, ui, studio, t } = await kit()
  const calls = []
  const duplicated = { ...review, id: 'review-copy', scope: 'profile', name: 'Review Copy', definition: { ...review.definition, id: 'review-copy', name: 'Review Copy' } }
  let library = catalog
  const channel = {
    catalog: async sid => { calls.push(['catalog', sid]); return library },
    duplicate: async (sid, req) => { calls.push(['duplicate', sid, req]); library = { ...catalog, definitions: [...catalog.definitions, duplicated] }; return { entry: duplicated } },
    delete: async (sid, req) => { calls.push(['delete', sid, req]); library = catalog; return { id: req.id } },
  }
  let revisions = 0
  const render = () => {
    runtime.begin()
    const tree = studio.ModeStudio({ model, ui, t, channel, sessionId: 's1', title: 'Weir Modes', onCatalogChanged() { revisions++ } })
    runtime.effects()
    return tree
  }
  render()
  await Promise.resolve()
  const listing = render()
  assert.deepEqual(findAll(listing, node => node.tag === 'h3').map(textOf), ['Built-in', 'Project'])
  findAll(listing, node => node.tag === ui.Button && textOf(node) === 'Review')[0].onClick()
  let editor = findAll(render(), node => node.tag === studio.ModeEditor)[0]
  assert.equal(editor.draft.entry.scope, 'builtin')
  const builtIn = studio.ModeEditor(editor)
  assert.equal(findAll(builtIn, node => node.tag === 'form' || node.variant === 'primary').length, 0)
  await findAll(builtIn, node => node.tag === ui.Button && textOf(node) === 'Duplicate to Profile')[0].onClick()
  render(); await Promise.resolve()
  editor = findAll(render(), node => node.tag === studio.ModeEditor)[0]
  assert.equal(editor.draft.entry.scope, 'profile')
  editor.onDelete()
  await findAll(render(), node => node.tag === ui.ConfirmDialog)[0].onConfirm()
  assert.deepEqual(calls.filter(([verb]) => verb !== 'catalog'), [
    ['duplicate', 's1', { sourceScope: 'builtin', id: 'review', scope: 'profile', name: 'Review Copy' }],
    ['delete', 's1', { id: 'review-copy', scope: 'profile' }],
  ])
  assert.equal(revisions, 2)
  assert.equal(model.mainSessionOf({ byId: { p: { id: 'p', retainedBy: { rightPane: 1 } }, s1: { id: 's1', retainedBy: { mainView: 1 } } } }), 's1')
  assert.equal(model.mainSessionOf(null), null)
})

test('Studio offers five accents plus Automatic and saves untouched raw colors', async () => {
  for (const [locale, automatic, purple] of [['en', 'Automatic', 'Purple'], ['zh', '自动', '紫色']]) {
    const { studio, ui, t } = await kit(locale)
    for (const raw of ['cyan', 'default', 'custom-accent']) {
      const definition = parseModeMarkdown(`---\nid: review\nname: Local Review\ncolor: ${raw}\n---\nReview only.`)
      const draft = studio.makeDraft({ ...shadow, definition })
      const tree = studio.ModeEditor({ draft, catalog, model, ui, t })
      const [select] = findAll(tree, node => node.tag === 'select' && node.value === raw)
      assert.deepEqual(select.children.map(node => node.value), ['', 'blue', 'green', 'amber', 'red', 'purple', raw])
      assert.equal(textOf(select.children[0]), automatic)
      assert.equal(textOf(select.children[5]), purple)
      assert.equal(textOf(select.children[6]), raw)
      assert.equal(parseModeMarkdown(serializeModeMarkdown(studio.saveRequest(draft, catalog, model).definition)).color, raw)
    }
  }
  const colors = { blue: 'blue', cyan: 'blue', brand: 'blue', green: 'green', amber: 'amber', orange: 'amber', yellow: 'amber', red: 'red', purple: 'purple', magenta: 'purple', default: undefined, typo: undefined, ['__proto__']: undefined, constructor: undefined }
  for (const [color, accent] of Object.entries(colors)) assert.equal(model.colorOf({ color }), accent, color)
})

test('the bundled debug presentation is localized; Studio offers duplication but not editing', async () => {
  const { modes } = createModeStore().catalog()
  const debug = modes.find(mode => mode.id === 'debug')
  for (const [locale, title, description, duplicate] of [
    ['en', 'Debug', 'Diagnose issues with hypotheses, verify root cause, and clean up temporary instrumentation.', 'Duplicate to Profile'],
    ['zh', '调试', '用假设定位问题、验证根因，并清理临时诊断手段。', '复制到个人'],
  ]) {
    const { studio, ui, t } = await kit(locale)
    assert.deepEqual(model.rowOf(debug, t), { name: title, subtitle: description, cue: null })
    assert.deepEqual([model.iconOf(debug), model.colorOf(debug)], ['bug', 'amber'])
    const editor = studio.ModeEditor({ draft: studio.makeDraft(debug), catalog, model, ui, t })
    assert.equal(textOf(findAll(editor, node => node.tag === 'h2')[0]), title)
    assert.ok(textOf(editor).includes(description))
    assert.equal(findAll(editor, node => node.tag === 'form').length, 0)
    assert.equal(findAll(editor, node => node.tag === ui.Button && textOf(node) === duplicate).length, 1)
  }
})

test('the existing mode switch covers task continuation in both locales', async () => {
  assert.equal((await kit('en')).t('todo'), 'Allow automatic task continuation')
  assert.equal((await kit('zh')).t('todo'), '允许任务自动续推')
})
