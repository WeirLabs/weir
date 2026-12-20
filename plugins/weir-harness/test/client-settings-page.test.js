import { describe, expect, it } from './helpers.js'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { CURATED_AGENTS } from '../src/delegate/agents.js'
import { DEFAULT_CATEGORIES } from '../src/delegate/categories.js'
import { CONFIG_FACE_ONLY_KEYS, FIELD_DEFAULTS as SERVER_FIELD_DEFAULTS, RESTART_KEYS } from '../src/settings/sections.js'

/**
 * client.settings-page.js chunk test: shared helper + react/jsx-runtime/
 * primitives stubs per the chunk's require face. The special
 * field editors arrive as sentinel props (composition-root injection).
 * Covers the pure exports (evaluateCondition / resolveEffectiveValue /
 * validateLayout / buildLayout), the env three-state gating, the card/tree
 * render structure, the always-on restart tag, the local form shell with
 * its floating save bar (host SettingsForm contract preserved), and the
 * save-flow contract migrated from the pre-split client.test.js settings
 * page blocks.
 */

describe('client.settings-page chunk', () => {
  async function loadPage() {
    const reactState = []
    // State and effect slots are indexed apart: the card and the form shell are
    // separate components, so one component's state slot cannot shadow another's
    // effect registration.
    const reactEffects = []
    let stateCursor = 0
    let effectCursor = 0
    const reactStub = {
      reset() {
        reactState.length = 0
        reactEffects.length = 0
      },
      begin() {
        stateCursor = 0
        effectCursor = 0
      },
      useState(initial) {
        const at = stateCursor++
        if (!(at in reactState)) reactState[at] = [initial, (next) => {
          reactState[at][0] = typeof next === 'function' ? next(reactState[at][0]) : next
        }]
        return reactState[at]
      },
      useEffect(fn) {
        const at = effectCursor++
        if (!(at in reactEffects)) reactEffects[at] = { cleanup: fn() }
        return undefined
      },
      useRef: (initial) => ({ current: initial }),
      Component: class {
        constructor(props) {
          this.props = props
          this.state = undefined
        }
      },
    }
    const specsSeen = []
    const primitivesStub = {
      settingsNumberField: (field) => ({ field, kind: 'number' }),
      settingsTextField: (field) => ({ field, kind: 'text' }),
      SettingsValueField: (props) => ({ __field: props }),
      Switch: (props) => ({ __switch: props }),
      SegmentedControl: (props) => ({ __segmented: props }),
      Tag: (props) => ({ __tag: props }),
      Modal: (props) => ({ __modal: props }),
      Button: (props) => ({ __button: props }),
      // The page renders its own form shell (WeirSettingsForm) for the
      // floating save bar: the host SettingsForm is no longer consumed, and
      // the Proxy below turns a regression into a named failure.
      SettingsFormModel: class {
        constructor(scope, specs) {
          this.scope = scope
          this.specs = specs
          specsSeen.push(...specs)
          this.store = { marker: 'store' }
        }
        bind(project) {
          this.bound = project
          this.store = { marker: 'store', set: () => {} }
          return this.store
        }
        field(name) {
          return { text: '', overridden: false, invalid: false, name }
        }
        sectionValue(name) {
          return this.savedValues?.[name]
        }
        plan() {
          return this.planItems ?? []
        }
        async save() {
          this.saveCalls = (this.saveCalls ?? 0) + 1
          return this.saveResult
        }
        publish() {
          this.publishCount = (this.publishCount ?? 0) + 1
        }
        shell() {
          return this.shellState ?? { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }
        }
        actions() {
          return { edit: () => {}, resetField: () => {}, save: async () => {}, discard: () => {} }
        }
        dispose() {}
      },
    }
    const primitives = new Proxy(primitivesStub, {
      get(target, prop) {
        if (prop === 'SettingsForm') throw new Error('the settings page renders its own WeirSettingsForm shell; primitives.SettingsForm is no longer consumed')
        return target[prop]
      },
    })
    const requireStub = (name) => {
      if (name === 'react') return reactStub
      if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ __type: type, ...(props ?? {}) }), jsxs: (type, props) => ({ __type: type, ...(props ?? {}) }) }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      throw new Error(`unexpected require ${name}`)
    }
    const { definition, exports } = await loadClientChunk('lib/client.settings-page.js', requireStub)
    const editors = {
      ChainEditorField: (props) => ({ __chainEditor: props }),
      TasteChainEditorField: (props) => ({ __tasteChainEditor: props }),
      RobashListEditorField: (props) => ({ __robashEditor: props }),
      DisabledCategoriesEditorField: (props) => ({ __disabledCategoriesEditor: props }),
      LspManagerField: (props) => ({ __lspPanel: props }),
      NotifyPermissionsField: (props) => ({ __notifyPermissions: props }),
      EditLockMaintenanceField: (props) => ({ __editLockMaintenance: props }),
    }
    return { definition, exports, editors, specsSeen, reactStub, reactState, reactEffects, primitivesStub }
  }

  // The settings page dictionary now rides the chunk data faces: the entry
  // merges every settings-batch slice into the single "settings.weir.page"
  // registration when the batch arrives. This helper reproduces that merge
  // over the real chunks (the entry-side wiring is pinned in
  // test/client.test.js).
  async function loadDictionaries() {
    const chunkRequire = (name) => {
      if (name === 'react') return { Component: class {} }
      if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ __type: type, ...(props ?? {}) }), jsxs: (type, props) => ({ __type: type, ...(props ?? {}) }) }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`unexpected require ${name}`)
    }
    // sequential: loadClientChunk captures globalThis.window per call
    const slices = []
    for (const [spec, stub] of [
      ['lib/client.settings-page.js', chunkRequire],
      ['lib/client.chain-model.js', undefined],
      ['lib/client.robash-model.js', undefined],
      ['lib/client.lsp-model.js', undefined],
      ['lib/client.disabled-categories-editor.js', chunkRequire],
      ['lib/client.notify-permissions.js', chunkRequire],
    ]) {
      slices.push(await loadClientChunk(spec, ...(stub ? [stub] : [])))
    }
    const dicts = { en: {}, zh: {} }
    for (const { exports } of slices) {
      Object.assign(dicts.en, exports.dictionaries.en)
      Object.assign(dicts.zh, exports.dictionaries.zh)
    }
    return dicts
  }

  const FIELD_NAMES = ['intentGateClassifier','intentGateProvider','intentGateModel','intentGateReasoningEffort','intentGateTimeoutMs','jevEndpoint','jevModel','jevApiKeyEnv','delegateCategoryChains','delegateDisabledCategories','delegateAgentChains','supervisionMaxRetries','supervisionInitialBackoffMs','supervisionMaxBackoffMs','todoEnabled','todoMaxConsecutive','todoErrorRetryMax','guardEnabled','guardSoftThreshold','guardHardThreshold','guardObservationMaskingEnabled','tasteLearningEnabled','tasteAutoAnswerDefault','tasteSidecarChain','tasteHotMaxEntries','tasteHotMaxTokens','tasteGraceMinMs','tasteGraceMaxMs','tasteTimeoutMs','hashlineHideStockEdit','hashlineBlockAutoGenerated','worktreeEnabled','worktreeAutoSetup','worktreeMaxActive','worktreeRoot','worktreeWatchTimeoutMinutes','worktreeAutoApprove','robashEnabled','robashAllow','robashGitAllow','robashDeny','robashPwshAllow','robashPwshDeny','lspEnabled','lspServers','notifyEnabled','notifyOnComplete','notifyOnAttention','notifyMinTurnSeconds','notifySound','notifyForeground','orchestratorInstructions']

  const ROUTING_FIELD_NAMES = ['delegateCategoryChains', 'delegateDisabledCategories', 'delegateAgentChains', 'supervisionMaxRetries', 'supervisionInitialBackoffMs', 'supervisionMaxBackoffMs']
  const ROUTING_GROUPS = ['routingCategories', 'routingAgents', 'routingSupervision']
  const MAIN_GROUPS = ['intent', 'todo', 'guard', 'editing', 'worktree', 'robash', 'lsp', 'notify', 'instructions']
  // The boolean product defaults that are ON in the bundle yet have no saved
  // value in a profile that never touched them (src/notify/policy.js DEFAULTS).
  // A profile-level row replaces the bundle row wholesale, so an unset key must
  // still read ON for the Switch AND for the `when` conditions of its children.
  // The Edit Lock switches left this list with their settings keys
  // (edit-lock-rebuild task 4.4).
  const MIRRORED_ON_BOOLEANS = ['hashlineBlockAutoGenerated', 'notifyEnabled', 'notifyOnComplete', 'notifyOnAttention', 'notifySound']

  // Retired with the Edit Lock mechanism (edit-lock-rebuild task 4.4): the three
  // rows the eight editLock* settings keys rode, and the copy only they used.
  const RETIRED_EDIT_LOCK_FIELDS = ['editLockEnabled', 'editLockAutoResume', 'editLockStaleSweep']
  const RETIRED_EDIT_LOCK_COPY = ['editLockEnabled', 'editLockEnabledHint', 'editLockOptOutWarning', 'editLockAutoResume', 'editLockAutoResumeHint', 'editLockStaleSweep', 'editLockStaleSweepHint']

  /** The picker chunk's exports, as the composition root hands them down. */
  const PICKER_STUB = {
    ModelPickerField: (props) => ({ __picker: props }),
    ModelPickerBoundary: class { constructor(props) { this.props = props } render() { return this.props.children } },
  }

  /** A full fields map at rest (every text the formatted saved value). */
  function makeFields(overrides = {}) {
    const fields = Object.fromEntries(FIELD_NAMES.map((name) => [name, { text: '', invalid: false, overridden: false }]))
    // production default: the classifier arrives set from the composition layer
    fields.intentGateClassifier.text = 'regex'
    for (const [name, patch] of Object.entries(overrides)) fields[name] = { ...fields[name], ...patch }
    return fields
  }

  function renderCard(exports, editors, state, spies = {}) {
    return exports.WeirCard({
      view: 'form',
      page: spies.page,
      t: spies.t ?? ((key) => key),
      useWeirSettingsCard: (selector) => selector({ writable: true, ...state }),
      edit: spies.edit ?? (() => {}),
      resetField: spies.resetField ?? (() => {}),
      save: spies.save ?? (() => {}),
      discard: spies.discard ?? (() => {}),
      dismissRestartReminder: spies.dismissRestartReminder ?? (() => {}),
      editors,
      modelPicker: 'modelPicker' in spies ? spies.modelPicker : PICKER_STUB,
    })
  }
  /** The form shell's registered unmount-discard effect (effect slots are indexed apart from state slots). */
  function unmountEffect(reactEffects) {
    expect(reactEffects[0]).toBeTruthy()
    return reactEffects[0]
  }

  /** Card lookup: rendered.children[0] is the cards column; cards carry data-group. */
  function cardsOf(rendered) {
    const column = rendered.children[0]
    return Object.fromEntries(column.children.map((card) => [card['data-group'], card]))
  }
  /** Row keys of one card, in render order (card children minus the title). */
  function rowKeys(cards, groupId) {
    return cards[groupId].children.slice(1).map((row) => row.key)
  }
  /** Recursive element-tree search (styles are leaf objects; functions skipped). */
  function findAll(node, pred, acc = []) {
    if (node && typeof node === 'object') {
      if (pred(node)) acc.push(node)
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) for (const item of value) findAll(item, pred, acc)
        else if (value && typeof value === 'object') findAll(value, pred, acc)
      }
    }
    return acc
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('keeps the flat FIELDS table (in group order) and renders the summary description per page', async () => {
    const { definition, exports, editors } = await loadPage()
    expect(definition.id).toBe('weir-harness')
    expect(definition.chunk).toBe('client.settings-page.js')
    // the form-layer field table covers all three pages in GROUPS declaration
    // order (main-page fields, the routing page's six model fields, and the
    // Taste page's basics + advanced rows)
    expect(exports.FIELDS.map((descriptor) => descriptor.field)).toEqual(FIELD_NAMES)
    const summary = (page) => exports.WeirCard({ view: 'summary', page, t: (key) => key, useWeirSettingsCard: (selector) => selector({ writable: true, fields: {} }), editors })
    expect(summary(undefined)).toBe('description')
    expect(summary('routing')).toBe('routingDescription')
    expect(summary('taste')).toBe('tasteDescription')
  })

  it('renders the flat group sections and the default visible set per group', async () => {
    const { exports, editors } = await loadPage()
    const rendered = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    // one child: the cards column (no restart reminder)
    expect(rendered.children).toHaveLength(1)
    const column = rendered.children[0]
    expect(column.style).toEqual({ display: 'flex', flexDirection: 'column', gap: '28px' })
    const cards = cardsOf(rendered)
    const groupIds = Object.keys(cards)
    expect(groupIds).toEqual(MAIN_GROUPS)
    // every group is flat (no second outline inside the settings dialog) and
    // keeps its title as the first child
    for (const [id, card] of Object.entries(cards)) {
      expect(card.style.background).toBeUndefined()
      expect(card.style.border).toBeUndefined()
      expect(card.style.borderRadius).toBeUndefined()
      expect(findAll(card.children[0], n => n.children === `group${id.charAt(0).toUpperCase()}${id.slice(1)}`)).toHaveLength(1)
    }
    // the default visible set (product defaults: todo/guard/worktree/robash/
    // notify and Edit Lock on; LSP off; classifier regex — its timeout row
    // only exists for the llm/jev classifiers; platform darwin)
    expect(rowKeys(cards, 'intent')).toEqual(['intentGateClassifier'])
    expect(rowKeys(cards, 'todo')).toEqual(['todoEnabled', 'todoMaxConsecutive', 'todoErrorRetryMax'])
    expect(rowKeys(cards, 'guard')).toEqual(['guardEnabled', 'guardSoftThreshold', 'guardHardThreshold', 'guardObservationMaskingEnabled'])
    expect(rowKeys(cards, 'editing')).toEqual(['hashlineHideStockEdit', 'hashlineBlockAutoGenerated', 'editLockMaintenance'])
    expect(rowKeys(cards, 'worktree')).toEqual(['worktreeEnabled', 'worktreeAutoSetup', 'worktreeMaxActive', 'worktreeRoot', 'worktreeWatchTimeoutMinutes', 'worktreeAutoApprove'])
    expect(rowKeys(cards, 'robash')).toEqual(['robashEnabled', 'robashAllow', 'robashGitAllow', 'robashDeny'])
    expect(rowKeys(cards, 'lsp')).toEqual(['lspEnabled'])
    expect(rowKeys(cards, 'notify')).toEqual(['notifyEnabled', 'notifyOnComplete', 'notifyMinTurnSeconds', 'notifyOnAttention', 'notifySound', 'notifyForeground', 'notifyPermissions'])
    // hairline separators: the first row in a card has none, the rest do
    const todoRows = cards.todo.children.slice(1)
    expect(todoRows[0].style.borderTop).toBe('none')
    for (const row of todoRows.slice(1)) expect(row.style.borderTop).toBe('0.5px solid var(--dsw-alias-border-l2)')
  })

  it('explains one scoped task preference and a shared limit in both locales', async () => {
    const { en, zh } = await loadDictionaries()
    expect(en.groupTodo).toBe('Automatic task continuation')
    expect(zh.groupTodo).toBe('任务自动续推')
    for (const dict of [en, zh]) {
      expect(dict.todoEnabled).toBe(dict.groupTodo)
      expect(dict.todoEnabledHint).toMatch(/Todo.*Timeline.*(current scope|当前范围).*(paused or past|暂停或历史)/)
      expect(dict.todoMaxConsecutiveHint).toMatch(/retries share|重试合计/)
    }
  })

  it('renders an opt-in switch and explains what masking changes in both locales', async () => {
    const { exports, editors, primitivesStub } = await loadPage()
    const dicts = await loadDictionaries()
    const field = 'guardObservationMaskingEnabled'
    const edits = []
    for (const [locale, copy] of [
      ['en', [/off by default/i, /in the model context/i, /chat tool cards still show the original/i, /without rerunning the tool/i, /prefix cache/i, /stops new rewrites.*existing pointers still work/i]],
      ['zh', [/默认关闭/, /模型上下文/, /聊天中的工具卡片仍显示原始输出/, /无需重跑工具/, /前缀缓存/, /停止新的改写.*已有指针仍可回查/]],
    ]) {
      const t = (key) => dicts[locale][key] ?? key
      const tree = renderCard(exports, editors, shellState(), { t, edit: (...args) => edits.push(args) })
      const [row] = findAll(cardsOf(tree).guard, (node) => node.descriptor?.field === field)
      expect(row, locale).toBeTruthy()
      const rendered = row.__type(row)
      const [control] = findAll(rendered, (node) => node.__type === primitivesStub.Switch)
      expect(control.checked, locale).toBe(false)
      expect(control.label, locale).not.toBe(field)
      expect(findAll(rendered, (node) => node.__type === primitivesStub.Tag), locale).toHaveLength(0)
      expect(findAll(rendered, (node) => typeof node.children === 'string' && copy.every(pattern => pattern.test(node.children))), locale).toHaveLength(1)
      expect(edits, `opening ${locale} must not stage an override`).toEqual([])
      control.onChange(true)
      expect(edits.splice(0)).toEqual([[field, 'true']])
    }
  })

  it('keeps both taste switches and its folded settings independent of each other', async () => {
    const { exports, editors, reactStub } = await loadPage()
    const state = { fields: makeFields({ tasteLearningEnabled: { text: 'false' } }), env: { status: 'ready', facts: { platform: 'darwin' } } }
    reactStub.begin()
    const cards = cardsOf(renderCard(exports, editors, state, { page: 'taste' }))
    expect(Object.keys(cards)).toEqual(['tasteBasics', 'tasteAdvanced'])
    expect(rowKeys(cards, 'tasteBasics')).toEqual(['tasteLearningEnabled', 'tasteAutoAnswerDefault'])
    expect(cards.tasteAdvanced.children[0]['aria-expanded']).toBe(false)
    expect(findAll(cards.tasteAdvanced, node => node.__type === editors.TasteChainEditorField)).toHaveLength(0)
    cards.tasteAdvanced.children[0].onClick()
    reactStub.begin()
    const expanded = cardsOf(renderCard(exports, editors, state, { page: 'taste' }))
    const [editor] = findAll(expanded.tasteAdvanced, node => node.__type === editors.TasteChainEditorField)
    expect(editor.field).toBe('tasteSidecarChain')
    expect(editor.text).toBe('')
    expect(editor.modelPicker).toBe(PICKER_STUB)
    expect(findAll(expanded.tasteAdvanced, node => node.type === 'textarea')).toHaveLength(0)
  })

  it('saves staged advanced rows while the fold is closed — the fold is not a form boundary', async () => {
    const { exports, editors, reactStub } = await loadPage()
    const saves = []
    reactStub.begin()
    const rendered = renderCard(exports, editors, {
      fields: makeFields({ tasteTimeoutMs: { text: '90000' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
      available: true,
      dirty: true,
      pendingCount: 2,
    }, { page: 'taste', save: () => saves.push('save') })
    const cards = cardsOf(rendered)
    // folded: no body, but the staged draft stays in the form plan
    expect(findAll(cards.tasteAdvanced, (node) => node['data-advanced-body'] === true)).toHaveLength(0)
    const form = renderForm(rendered, reactStub)
    const bar = findAll(form, (node) => node['data-save-bar'] !== undefined)[0]
    expect(bar).toBeTruthy()
    // the pending-count label still renders (t() is the bare key in this test scaffold)
    expect(findAll(bar, (node) => node.children === 'pendingChanges').length).toBeGreaterThan(0)
    const saveButton = findAll(bar, (node) => node.variant === 'primary' && typeof node.onClick === 'function')[0]
    saveButton.onClick()
    expect(saves).toEqual(['save'])
  })

  it('splits the three pages: main, routing and taste render only their own groups', async () => {
    const { exports, editors } = await loadPage()
    const state = { fields: makeFields(), env: { status: 'ready', facts: { platform: 'darwin' } } }
    const main = cardsOf(renderCard(exports, editors, state))
    expect(Object.keys(main)).toEqual(MAIN_GROUPS)
    expect(Object.keys(main)).not.toContain('routingCategories')
    expect(Object.keys(main)).not.toContain('tasteBasics')
    const routing = cardsOf(renderCard(exports, editors, state, { page: 'routing' }))
    expect(Object.keys(routing)).toEqual(ROUTING_GROUPS)
    for (const id of MAIN_GROUPS) expect(Object.keys(routing)).not.toContain(id)
    const taste = cardsOf(renderCard(exports, editors, state, { page: 'taste' }))
    expect(Object.keys(taste)).toEqual(['tasteBasics', 'tasteAdvanced'])
    for (const id of [...MAIN_GROUPS, ...ROUTING_GROUPS]) expect(Object.keys(taste)).not.toContain(id)
    expect(rowKeys(routing, 'routingCategories')).toEqual(['delegateCategoryChains', 'delegateDisabledCategories'])
    expect(rowKeys(routing, 'routingAgents')).toEqual(['delegateAgentChains'])
    expect(rowKeys(routing, 'routingSupervision')).toEqual(['supervisionMaxRetries', 'supervisionInitialBackoffMs', 'supervisionMaxBackoffMs'])
    // the routing groups are flat too and keep the translated group titles
    for (const id of ROUTING_GROUPS) {
      expect(routing[id].style.borderRadius).toBeUndefined()
      expect(routing[id].children[0].children).toBe(`group${id.charAt(0).toUpperCase()}${id.slice(1)}`)
    }
  })

  it('keeps all five masking knobs off all three pages even when configured and enabled', async () => {
    const { exports, editors } = await loadPage()
    const maskingKnobs = {
      guardMaskTriggerThreshold: '0.48',
      guardMaskMinReclaimTokens: '18000',
      guardMaskKeepRecentSteps: '1',
      guardMaskMinResultChars: '2000',
      guardMaskPenaltyRatio: '40',
    }
    const fields = makeFields({ guardObservationMaskingEnabled: { text: 'true', value: true, overridden: true } })
    for (const [key, text] of Object.entries(maskingKnobs)) fields[key] = { text, invalid: false, overridden: true }
    const state = { fields, env: { status: 'ready', facts: { platform: 'darwin' } } }
    for (const page of ['main', 'routing', 'taste']) {
      const cards = cardsOf(renderCard(exports, editors, state, { page }))
      const rows = Object.keys(cards).flatMap((group) => rowKeys(cards, group))
      for (const key of Object.keys(maskingKnobs)) expect(rows, `${page} renders ${key}`).not.toContain(key)
      if (page === 'main') expect(rows).toContain('guardObservationMaskingEnabled')
    }
  })

  it('keeps the Edit Lock diagnostics seat and renders no retired editLock* row, in both locales', async () => {
    const { exports, editors } = await loadPage()
    const dicts = await loadDictionaries()
    for (const locale of ['en', 'zh']) {
      const tree = renderCard(exports, editors, { fields: makeFields(), env: { status: 'ready', facts: {} } })
      const rows = rowKeys(cardsOf(tree), 'editing')
      // The anchor-editing switch and the (unbound) diagnostics seat stay; none
      // of the retired rows survives in either locale.
      expect(rows, locale).toEqual(['hashlineHideStockEdit', 'hashlineBlockAutoGenerated', 'editLockMaintenance'])
      for (const field of RETIRED_EDIT_LOCK_FIELDS) expect(rows, `${locale} renders retired ${field}`).not.toContain(field)
      const maintenance = findAll(tree.children, (node) => node.__type === editors.EditLockMaintenanceField)
      expect(maintenance, locale).toHaveLength(1)
      // The retired keys carry no dictionary entry either: t() falls back to the
      // key itself, so a resurrected copy key would return a translated run.
      for (const key of RETIRED_EDIT_LOCK_COPY) expect(dicts[locale][key], `${locale}.${key} must be retired copy`).toBe(undefined)
    }
  })

  it('indents child rows with a guide line scaled by depth, including the two-level case', async () => {
    const { exports, editors } = await loadPage()
    const rendered = renderCard(exports, editors, {
      fields: makeFields({
        notifyEnabled: { text: 'true' },
        notifyOnComplete: { text: 'true' },
      }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    const cards = cardsOf(rendered)
    // depth 1 children in the todo card
    const todoRows = cards.todo.children.slice(1)
    expect(todoRows[0]['data-depth']).toBe(undefined)
    expect(todoRows[0].style.borderLeft).toBe(undefined)
    for (const row of todoRows.slice(1)) {
      expect(row['data-depth']).toBe(1)
      expect(row.style.borderLeft).toBe('0.5px solid var(--dsw-alias-border-l2)')
      expect(row.style.paddingLeft).toBe('16px')
    }
    // the two-level case: notifyMinTurnSeconds nests under notifyOnComplete
    expect(rowKeys(cards, 'notify')).toEqual(['notifyEnabled', 'notifyOnComplete', 'notifyMinTurnSeconds', 'notifyOnAttention', 'notifySound', 'notifyForeground', 'notifyPermissions'])
    const notifyRows = cards.notify.children.slice(1)
    const minTurn = notifyRows.find((row) => row.key === 'notifyMinTurnSeconds')
    expect(minTurn['data-depth']).toBe(2)
    expect(minTurn.style.paddingLeft).toBe('32px')
    // it renders directly under its parent, before the later siblings
    expect(notifyRows.indexOf(minTurn)).toBe(notifyRows.findIndex((row) => row.key === 'notifyOnComplete') + 1)
  })

  it('flips dependent rows live with the staged switch draft — no save needed', async () => {
    const { exports, editors } = await loadPage()
    // todoEnabled product default is on; a staged "false" draft hides its
    // children immediately, a staged "true" draft brings them back
    const off = renderCard(exports, editors, {
      fields: makeFields({ todoEnabled: { text: 'false' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    expect(rowKeys(cardsOf(off), 'todo')).toEqual(['todoEnabled'])
    const on = renderCard(exports, editors, {
      fields: makeFields({ todoEnabled: { text: 'true' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    expect(rowKeys(cardsOf(on), 'todo')).toHaveLength(3)
    // hiding performs no writes: the hidden rows' staged drafts and saved
    // values are untouched by the render itself
    const editCalls = []
    const hidden = renderCard(exports, editors, {
      fields: makeFields({ todoEnabled: { text: 'false' }, todoMaxConsecutive: { text: '7' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    }, { edit: (...args) => editCalls.push(args) })
    const hiddenRowKeys = Object.values(cardsOf(hidden)).flatMap((card) => card.children.slice(1).map((row) => row.key))
    expect(hiddenRowKeys).not.toContain('todoMaxConsecutive')
    expect(editCalls).toEqual([])
  })

  it('evaluates enum conditions: classifier llm shows the picker row, jev shows the jev rows', async () => {
    const { exports, editors } = await loadPage()
    const llm = renderCard(exports, editors, {
      fields: makeFields({ intentGateClassifier: { text: 'llm' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    expect(rowKeys(cardsOf(llm), 'intent')).toEqual(['intentGateClassifier', 'intentGateProvider', 'intentGateTimeoutMs'])
    const jev = renderCard(exports, editors, {
      fields: makeFields({ intentGateClassifier: { text: 'jev' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    expect(rowKeys(cardsOf(jev), 'intent')).toEqual(['intentGateClassifier', 'intentGateTimeoutMs', 'jevEndpoint', 'jevModel', 'jevApiKeyEnv'])
  })

  it('gates env-dependent rows on the env three-state: pending hides, ready evaluates, failed stays hidden', async () => {
    const { exports, editors } = await loadPage()
    const pwshRows = ['robashPwshAllow', 'robashPwshDeny']
    // pending: no flicker — env rows render nothing, the rest renders
    const pending = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'pending', facts: {} },
    })
    const pendingKeys = rowKeys(cardsOf(pending), 'robash')
    expect(pendingKeys).toEqual(['robashEnabled', 'robashAllow', 'robashGitAllow', 'robashDeny'])
    // ready on macOS: the Windows-only rows stay hidden
    const darwin = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    expect(rowKeys(cardsOf(darwin), 'robash')).toEqual(pendingKeys)
    // ready on Windows: both pwsh rows appear under the master switch
    const win32 = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'ready', facts: { platform: 'win32' } },
    })
    expect(rowKeys(cardsOf(win32), 'robash')).toEqual(['robashEnabled', 'robashAllow', 'robashGitAllow', 'robashDeny', ...pwshRows])
    // failed: same as pending, the rest of the page unaffected
    const failed = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'failed', facts: {} },
    })
    expect(rowKeys(cardsOf(failed), 'robash')).toEqual(pendingKeys)
    expect(rowKeys(cardsOf(failed), 'todo')).toHaveLength(3)
    // ...but a disabled master switch hides even Windows-matching rows
    const win32Off = renderCard(exports, editors, {
      fields: makeFields({ robashEnabled: { text: 'false' } }),
      env: { status: 'ready', facts: { platform: 'win32' } },
    })
    expect(rowKeys(cardsOf(win32Off), 'robash')).toEqual(['robashEnabled'])
  })

  it('hides the whole subtree when a parent is hidden, whatever the children conditions say', async () => {
    const { exports, editors } = await loadPage()
    // notifyEnabled off → notifyOnComplete hidden → notifyMinTurnSeconds
    // hidden too, even with a staged "true" draft of its own condition key
    const rendered = renderCard(exports, editors, {
      fields: makeFields({
        notifyEnabled: { text: 'false' },
        notifyOnComplete: { text: 'true' },
      }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    expect(rowKeys(cardsOf(rendered), 'notify')).toEqual(['notifyEnabled', 'notifyPermissions'])
  })

  it('renders the special editors as custom tree nodes with their composition-root props', async () => {
    const { exports, editors } = await loadPage()
    const rendered = renderCard(exports, editors, {
      fields: makeFields({
        intentGateClassifier: { text: 'llm' },
        editLockEnabled: { text: 'true' },
        lspEnabled: { text: 'true' },
      }),
      env: { status: 'ready', facts: { platform: 'win32' } },
    })
    const cards = cardsOf(rendered)
    // the chain editors left the main page with the old delegate group: the
    // routing page hosts them (category lanes default, curated-agent lanes
    // pinned) — sentinel components arrive as element types, never invoked
    expect(findAll(rendered.children, (node) => node.__type === editors.ChainEditorField)).toHaveLength(0)
    const routingRendered = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'ready', facts: { platform: 'win32' } },
    }, { page: 'routing' })
    const chainRows = findAll(routingRendered.children, (node) => node.__type === editors.ChainEditorField)
    expect(chainRows).toHaveLength(2)
    expect(chainRows[0].field).toBe('delegateCategoryChains')
    expect(chainRows[0].rows).toBeUndefined()
    expect(chainRows[0].getSession).toBeUndefined()
    expect(chainRows[1].field).toBe('delegateAgentChains')
    expect(chainRows[1].rows).toBe(exports.CURATED_AGENT_NAMES)
    expect(chainRows[1].rowLabelPrefix).toBe('chainAgent_')
    expect(chainRows[1].panelHintKey).toBe('chainAgentPanelHint')
    // the disabled-categories editor over the parity-pinned category rows
    const disabledRow = findAll(routingRendered.children, (node) => node.__type === editors.DisabledCategoriesEditorField)
    expect(disabledRow).toHaveLength(1)
    expect(disabledRow[0].rows).toBe(exports.CATEGORY_NAMES)
    // the five robash list editors (master on + Windows env facts)
    const robashRows = findAll(rendered.children, (node) => node.__type === editors.RobashListEditorField)
    expect(robashRows.map((row) => row.field)).toEqual(['robashAllow', 'robashGitAllow', 'robashDeny', 'robashPwshAllow', 'robashPwshDeny'])
    // the Edit Lock maintenance panel as a child of the editLock switch
    const maintenance = findAll(rendered.children, (node) => node.__type === editors.EditLockMaintenanceField)
    expect(maintenance).toHaveLength(1)
    expect(rowKeys(cards, 'editing')).toContain('editLockMaintenance')
    // the LSP manager row: the raw lspServers JSON row folded in — ONE
    // custom node carrying the field (robashList pattern), keyed lspServers,
    // fed the lspServers draft plus the override/reset wiring
    const manager = findAll(rendered.children, (node) => node.__type === editors.LspManagerField)
    expect(manager).toHaveLength(1)
    expect(manager[0].field).toBe('lspServers')
    expect(manager[0].text).toBe('')
    expect(manager[0].serversText).toBe('')
    expect(manager[0].overridden).toBe(false)
    expect(manager[0].invalid).toBe(false)
    expect(typeof manager[0].edit).toBe('function')
    expect(typeof manager[0].onReset).toBe('function')
    expect(typeof manager[0].t).toBe('function')
    expect(manager[0].disabled).toBe(false)
    expect(rowKeys(cards, 'lsp')).toEqual(['lspEnabled', 'lspServers'])
    // the merged node declaration: custom-with-field sharing parent/when
    // with the old pair, exactly one lspManager slot in the group
    const lspGroup = exports.GROUPS.find((group) => group.id === 'lsp')
    const lspServersNode = lspGroup.fields.find((node) => node.field === 'lspServers')
    expect(lspServersNode.kind).toBe('custom')
    expect(lspServersNode.slot).toBe('lspManager')
    expect(lspServersNode.parent).toBe('lspEnabled')
    expect(lspGroup.fields.filter((node) => node.slot === 'lspManager')).toHaveLength(1)
    // onReset targets lspServers; an overridden saved value flows through
    const resets = []
    const overriddenRender = renderCard(exports, editors, {
      fields: makeFields({ lspEnabled: { text: 'true' }, lspServers: { text: '{"zig":{"command":"zls"}}', overridden: true } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    }, { resetField: (name) => resets.push(name) })
    const overriddenManager = findAll(overriddenRender.children, (node) => node.__type === editors.LspManagerField)[0]
    expect(overriddenManager.serversText).toBe('{"zig":{"command":"zls"}}')
    expect(overriddenManager.overridden).toBe(true)
    overriddenManager.onReset()
    expect(resets).toEqual(['lspServers'])
    // the notify permission entry stays rendered (self-gating inside)
    const permissions = findAll(rendered.children, (node) => node.__type === editors.NotifyPermissionsField)
    expect(permissions).toHaveLength(1)
    // the model picker merged row inside its error boundary
    const boundaries = findAll(rendered.children, (node) => node.fallback !== undefined)
    expect(boundaries).toHaveLength(1)
    const boundaryInstance = new boundaries[0].__type(boundaries[0])
    expect(boundaryInstance.render()).toBe(boundaries[0].children)
    const pickerRow = boundaryInstance.props.children
    const picker = pickerRow.children[1].children[0]
    expect(picker.value).toEqual({ provider: '', model: '', reasoningEffort: '' })
    expect(typeof picker.onChange).toBe('function')
    expect(picker.getSession).toBeUndefined()
    // the folded fields never render a row of their own
    expect(rowKeys(cards, 'intent')).not.toContain('intentGateModel')
    expect(rowKeys(cards, 'intent')).not.toContain('intentGateReasoningEffort')
  })

  it('falls back to the manual-entry fields when the picker chunk has not arrived', async () => {
    const { exports, editors } = await loadPage()
    const llmFields = { intentGateClassifier: { text: 'llm' } }
    const fallbackIds = (tree) => findAll(tree, (node) => typeof node.id === 'string' && node.id.startsWith('plugin-config-fallback-')).map((node) => node.id)

    // picker present: an error boundary wraps the picker component, and the
    // manual fields exist only as that boundary's fallback prop
    const withPicker = renderCard(exports, editors, { fields: makeFields(llmFields), env: { status: 'ready', facts: {} } })
    const pickerElements = findAll(withPicker.children, (node) => node.__type === PICKER_STUB.ModelPickerField)
    expect(pickerElements).toHaveLength(1)
    expect(pickerElements[0].value).toEqual({ provider: '', model: '', reasoningEffort: '' })
    expect(findAll(withPicker.children, (node) => node.fallback !== undefined)).toHaveLength(1)

    // picker absent (chunk in flight or failed): NO boundary at all — the same
    // three text fields the boundary would have swapped in, rendered directly
    const withoutPicker = renderCard(exports, editors, { fields: makeFields(llmFields), env: { status: 'ready', facts: {} } }, { modelPicker: null })
    expect(findAll(withoutPicker.children, (node) => node.fallback !== undefined)).toHaveLength(0)
    expect(fallbackIds(withoutPicker.children)).toEqual([
      'plugin-config-fallback-intentGateProvider',
      'plugin-config-fallback-intentGateModel',
      'plugin-config-fallback-intentGateReasoningEffort',
    ])
    expect(findAll(withoutPicker.children, (node) => node.__type === PICKER_STUB.ModelPickerField)).toEqual([])
  })

  it('wires every SettingsValueField edit callback per the host onEdit contract — a keystroke reaches the draft', async () => {
    const { exports, editors, primitivesStub } = await loadPage()
    const edits = []
    // picker chunk absent → the manual fallback rows render alongside the
    // generic value rows
    const rendered = renderCard(exports, editors, {
      fields: makeFields({ intentGateClassifier: { text: 'llm' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    }, { edit: (name, text) => edits.push([name, text]), modelPicker: null })
    // Every SettingsValueField element IS the props object the host component
    // receives. The installed host contract
    // (@deepseek-ai/dsh-client-ui-primitives/lib/index.js, SettingsValueField)
    // reports edits via props.onEdit(event.target.value) — onChange is never
    // read — so the keystroke simulation below goes through onEdit exactly
    // the way the host input's change handler drives it. (The old code
    // passed onChange: every keystroke in the real GUI threw
    // `TypeError: props.onEdit is not a function` and was dropped.)
    const valueFields = findAll(rendered.children, (node) => node.__type === primitivesStub.SettingsValueField)
    expect(valueFields.length).toBeGreaterThan(0)
    for (const el of valueFields) {
      expect(typeof el.onEdit, `${el.id} must pass onEdit (host SettingsValueField contract)`).toBe('function')
      expect(el.onChange, `${el.id} must not pass the dead onChange prop`).toBeUndefined()
    }
    const byId = Object.fromEntries(valueFields.map((el) => [el.id, el]))
    // the host input's change handler: (event) => props.onEdit(event.target.value)
    const hostKeystroke = (el, text) => el.onEdit(text)
    // the generic value row: a keystroke reaches the draft edit path
    expect(byId['plugin-config-weir-settings-intentGateTimeoutMs'], 'generic value row must render').toBeTruthy()
    hostKeystroke(byId['plugin-config-weir-settings-intentGateTimeoutMs'], '2500')
    // the three picker-fallback rows
    for (const [id, text] of [
      ['plugin-config-fallback-intentGateProvider', 'deepseek'],
      ['plugin-config-fallback-intentGateModel', 'deepseek-chat'],
      ['plugin-config-fallback-intentGateReasoningEffort', 'high'],
    ]) {
      expect(byId[id], `${id} must render`).toBeTruthy()
      hostKeystroke(byId[id], text)
    }
    expect(edits).toEqual([
      ['intentGateTimeoutMs', '2500'],
      ['intentGateProvider', 'deepseek'],
      ['intentGateModel', 'deepseek-chat'],
      ['intentGateReasoningEffort', 'high'],
    ])
  })
  it('renders the always-on restart tag exactly on the visible RESTART_FIELDS rows', async () => {
    const { exports, editors, primitivesStub } = await loadPage()
    const rendered = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    // the value rows carry their tags eagerly in the label prop (the
    // ChoiceField component tree only materializes when invoked — covered
    // below): the todo children todoMaxConsecutive + todoErrorRetryMax (the
    // backoff pair left the page; the classifier timeout row only exists for
    // llm/jev); guard thresholds are live
    const tags = findAll(rendered.children, (node) => node.__type === primitivesStub.Tag && node.children === 'restartRequired')
    expect(tags).toHaveLength(2)
    expect(tags.every((tag) => tag.tone === 'neutral')).toBe(true)
    // no other Tag elements on the page (nothing overridden by default)
    const allTags = findAll(rendered.children, (node) => node.__type === primitivesStub.Tag)
    expect(allTags).toHaveLength(2)
    // choice rows: invoking the ChoiceField element materializes the tag
    const choiceRows = findAll(rendered.children, (node) => node.descriptor && node.field && typeof node.onChange === 'function')
    const choiceByName = Object.fromEntries(choiceRows.map((el) => [el.descriptor.field, el]))
    const choiceTag = (name) => findAll(choiceByName[name].__type(choiceByName[name]), (node) => node.__type === primitivesStub.Tag && node.children === 'restartRequired')
    expect(choiceTag('intentGateClassifier')).toHaveLength(1)
    expect(choiceTag('todoEnabled')).toHaveLength(1)
    expect(choiceTag('guardEnabled')).toHaveLength(0)
    expect(choiceTag('hashlineHideStockEdit')).toHaveLength(1)
    // non-restart choice rows carry no tag
    expect(choiceTag('notifyEnabled')).toHaveLength(0)
    expect(choiceTag('worktreeEnabled')).toHaveLength(0)
    // with the picker row visible, its merged row carries the tag too
    const llm = renderCard(exports, editors, {
      fields: makeFields({ intentGateClassifier: { text: 'llm' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    const llmTags = findAll(llm.children, (node) => node.__type === primitivesStub.Tag && node.children === 'restartRequired')
    // value rows 3 (timeout + todoMaxConsecutive + todoErrorRetryMax) + the picker carrier = 4
    expect(llmTags).toHaveLength(4)
  })

  it('renders the restart reminder as a centered modal when the state carries one', async () => {
    const { exports, editors } = await loadPage()
    const dismissals = []
    const rendered = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'ready', facts: { platform: 'darwin' } },
      restartReminder: ['todoEnabled', 'hashlineHideStockEdit'],
    }, { dismissRestartReminder: () => dismissals.push('dismiss') })
    // the modal trails the cards column
    expect(rendered.children).toHaveLength(2)
    const modal = rendered.children[1]
    expect(modal.key).toBe('restart-reminder')
    expect(modal.open).toBe(true)
    expect(modal.title).toBe('restartReminderTitle')
    expect(modal.description).toBe('restartReminderBody')
    expect(modal.closeLabel).toBe('restartReminderDismiss')
    modal.onClose()
    expect(dismissals).toEqual(['dismiss'])
    const tags = modal.children.children
    expect(tags.map((tag) => tag.children)).toEqual(['todoEnabled', 'hashlineHideStockEdit'])
    expect(tags.every((tag) => tag.tone === 'accent')).toBe(true)
    expect(modal.footer.variant).toBe('primary')
    expect(modal.footer.children).toBe('restartReminderAcknowledge')
    modal.footer.onClick()
    expect(dismissals).toEqual(['dismiss', 'dismiss'])
  })

  // ---- floating save bar: the local form shell (WeirSettingsForm) ----
  // The shell replaces the host primitives.SettingsForm (whose page-bottom
  // footer could not be restyled from outside); the host contract is
  // preserved — discard staged edits on unmount, the unavailable line
  // INSTEAD of the form, the readOnly notice above the children — and the
  // save affordance is a sticky bar rendered ONLY while the form is dirty.

  /** A complete form-shell state at rest (the controller projection's face). */
  const shellState = (overrides = {}) => ({
    available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false, pendingCount: 0,
    fields: makeFields(),
    env: { status: 'ready', facts: { platform: 'darwin' } },
    ...overrides,
  })

  /** Invoke the rendered form-shell element (runs its hooks in the react stub). */
  function renderForm(rendered, reactStub) {
    reactStub.begin()
    return rendered.__type(rendered)
  }

  const saveBarsOf = (tree) => findAll(tree, (node) => node['data-save-bar'] !== undefined)

  it('renders NO save bar while clean, and the sticky bar with the interpolated pending count once dirty', async () => {
    const { exports, editors, reactStub } = await loadPage()
    const dicts = await loadDictionaries()
    // a t that interpolates {n} the way the host locale service does
    const tFor = (locale) => (key, params) => {
      const template = dicts[locale][key] ?? key
      return params ? template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : template
    }
    // clean form: nothing renders — no new visual noise
    const clean = renderCard(exports, editors, shellState(), { t: tFor('en') })
    expect(saveBarsOf(renderForm(clean, reactStub))).toHaveLength(0)
    // dirty with three staged writes: exactly one bar, pinned sticky to the
    // scroll container's bottom edge, on the dark toast surface
    const dirty = renderCard(exports, editors, shellState({ dirty: true, pendingCount: 3 }), { t: tFor('en') })
    const dirtyForm = renderForm(dirty, reactStub)
    const bars = saveBarsOf(dirtyForm)
    expect(bars).toHaveLength(1)
    const bar = bars[0]
    expect(bar.style.position).toBe('sticky')
    expect(bar.style.bottom).toBe('12px')
    expect(bar.style.zIndex).toBe(1)
    // toast surface: dark in both themes, no border, elevation shadow
    expect(bar.style.background).toBe('var(--dsw-alias-toast-bg)')
    expect(bar.style.border).toBe('none')
    expect(bar.style.borderRadius).toBe('var(--dsw-radius-lg)')
    // the pending count interpolates through the real dictionaries
    expect(JSON.stringify(dirtyForm)).toContain('3 unsaved change(s)')
    const dirtyZh = renderCard(exports, editors, shellState({ dirty: true, pendingCount: 2 }), { t: tFor('zh') })
    expect(JSON.stringify(renderForm(dirtyZh, reactStub))).toContain('2 项未保存的更改')
  })

  it('disables save on invalid or saving, labels it save/saving, and wires discard and save to the actions', async () => {
    const { exports, editors, reactStub, primitivesStub } = await loadPage()
    const calls = { save: [], discard: [] }
    const spies = { save: () => calls.save.push('save'), discard: () => calls.discard.push('discard') }
    const buttonsOf = (tree) => findAll(tree, (node) => node.__type === primitivesStub.Button)
    // plain dirty: both buttons live, save enabled with the save label
    const normal = renderForm(renderCard(exports, editors, shellState({ dirty: true, pendingCount: 1 }), spies), reactStub)
    const [save] = buttonsOf(normal)
    // discard is a plain text action on the dark toast surface (the host
    // toast's action pattern), not an outline Button
    const discards = findAll(normal, (node) => node.__type === 'button' && node.children === 'discardChanges')
    expect(discards).toHaveLength(1)
    const discard = discards[0]
    expect(discard.style.color).toBe('var(--dsw-alias-link)')
    expect(discard.children).toBe('discardChanges')
    expect(save.variant).toBe('primary')
    expect(save.disabled).toBe(false)
    expect(save.children).toBe('save')
    save.onClick()
    discard.onClick()
    expect(calls.save).toEqual(['save'])
    expect(calls.discard).toEqual(['discard'])
    // invalid draft: save disabled
    const invalid = renderForm(renderCard(exports, editors, shellState({ dirty: true, pendingCount: 1, invalid: true }), spies), reactStub)
    expect(buttonsOf(invalid)[0].disabled).toBe(true)
    // saving: save disabled with the saving label
    const saving = renderForm(renderCard(exports, editors, shellState({ dirty: true, pendingCount: 1, saving: true }), spies), reactStub)
    expect(buttonsOf(saving)[0].disabled).toBe(true)
    expect(buttonsOf(saving)[0].children).toBe('saving')
    // a failed save adds the saveFailed line in the warn token color
    const failed = renderForm(renderCard(exports, editors, shellState({ dirty: true, pendingCount: 1, failed: true }), spies), reactStub)
    const failedLines = findAll(failed, (node) => node.role === 'status' && node.children === 'saveFailed')
    expect(failedLines).toHaveLength(1)
    expect(failedLines[0].style.color).toBe('var(--dsw-alias-state-warn-label)')
    // not failed: no failure line inside the bar
    expect(findAll(normal, (node) => node.children === 'saveFailed')).toHaveLength(0)
  })

  it('discards staged edits on unmount (the preserved host contract), never on mount', async () => {
    const { exports, editors, reactStub, reactEffects } = await loadPage()
    const discards = []
    const rendered = renderCard(exports, editors, shellState({ dirty: true, pendingCount: 2 }), { discard: () => discards.push('discard') })
    renderForm(rendered, reactStub)
    // the mount pass of the effect discards nothing; the stored cleanup is the unmount
    expect(discards).toEqual([])
    unmountEffect(reactEffects).cleanup()
    expect(discards).toEqual(['discard'])
  })

  it('renders the unavailable notice INSTEAD of the form and the readOnly notice above it', async () => {
    const { exports, editors, reactStub, reactEffects } = await loadPage()
    // unavailable: one status line, no children, no bar — and the unmount
    // discard is still registered (hooks run before the early return)
    const discards = []
    const unavailable = renderCard(exports, editors, shellState({ available: false }), { discard: () => discards.push('discard') })
    const unavailableForm = renderForm(unavailable, reactStub)
    expect(unavailableForm.__type).toBe('p')
    expect(unavailableForm.role).toBe('status')
    expect(unavailableForm.children).toBe('unavailable')
    expect(saveBarsOf(unavailableForm)).toHaveLength(0)
    unmountEffect(reactEffects).cleanup()
    expect(discards).toEqual(['discard'])
    // readOnly: the notice renders above the (still rendered) children
    const readOnly = renderCard(exports, editors, shellState({ writable: false }))
    const readOnlyForm = renderForm(readOnly, reactStub)
    expect(readOnlyForm.children[0].role).toBe('status')
    expect(readOnlyForm.children[0].children).toBe('readOnly')
    expect(readOnlyForm.children[1]).toBe(readOnly.children)
    // a clean read-only form shows no bar (its disabled fields never stage)
    expect(saveBarsOf(readOnlyForm)).toHaveLength(0)
  })

  it('keeps the restart reminder modal rendering alongside the dirty save bar', async () => {
    const { exports, editors, reactStub, primitivesStub } = await loadPage()
    const rendered = renderCard(exports, editors, shellState({ dirty: true, pendingCount: 2, restartReminder: ['todoEnabled'] }))
    // the children contract is unchanged: the cards column, then the modal
    expect(rendered.children).toHaveLength(2)
    expect(rendered.children[1].key).toBe('restart-reminder')
    const form = renderForm(rendered, reactStub)
    expect(saveBarsOf(form)).toHaveLength(1)
    const modals = findAll(form, (node) => node.__type === primitivesStub.Modal)
    expect(modals).toHaveLength(1)
    expect(modals[0].open).toBe(true)
  })

  it('gives BOTH pages the bar: the main page and the routing page render it while dirty', async () => {
    const { exports, editors, reactStub } = await loadPage()
    for (const page of [undefined, 'routing']) {
      const rendered = renderCard(exports, editors, shellState({ dirty: true, pendingCount: 1 }), { page })
      const form = renderForm(rendered, reactStub)
      expect(saveBarsOf(form), page ?? 'main').toHaveLength(1)
      // and the page split itself is untouched by the shell swap
      expect(Object.keys(cardsOf(rendered)), page ?? 'main').toEqual(page === 'routing' ? ROUTING_GROUPS : MAIN_GROUPS)
    }
  })

  it('renders boolean rows via the shared effective-value helper and enum rows per their display marker', async () => {
    const { exports, editors, primitivesStub } = await loadPage()
    const edits = []
    const rendered = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    }, { edit: (name, text) => edits.push([name, text]) })
    // choice rows are component elements: invoke them to read the Switch /
    // SegmentedControl props (same pattern as the pre-overhaul suite)
    const choiceRows = findAll(rendered.children, (node) => node.descriptor && node.field && typeof node.onChange === 'function')
    const choiceByName = Object.fromEntries(choiceRows.map((el) => [el.descriptor.field, el]))
    const renderChoice = (name) => choiceByName[name].__type(choiceByName[name])
    const switchOf = (name) => findAll(renderChoice(name), (node) => node.__type === primitivesStub.Switch)[0]
    // product defaults through the SAME helper the conditions use:
    // todoEnabled on (unset text)
    expect(switchOf('todoEnabled').checked).toBe(true)
    expect(switchOf('lspEnabled').checked).toBe(false)
    expect(switchOf('worktreeEnabled').checked).toBe(true)
    // a staged draft flips the display the same way it flips the conditions
    const drafted = renderCard(exports, editors, {
      fields: makeFields({ todoEnabled: { text: 'false' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    const draftedRow = findAll(drafted.children, (node) => node.descriptor?.field === 'todoEnabled')[0]
    expect(findAll(draftedRow.__type(draftedRow), (node) => node.__type === primitivesStub.Switch)[0].checked).toBe(false)
    // the short-valued enums keep the segmented control with the dictionary options
    const segmented = findAll(renderChoice('intentGateClassifier'), (node) => node.__type === primitivesStub.SegmentedControl)
    const classifier = segmented.find((node) => node.label === 'intentGateClassifier')
    expect(classifier.value).toBe('regex')
    expect(classifier.options).toHaveLength(3)
    const foreground = findAll(renderChoice('notifyForeground'), (node) => node.__type === primitivesStub.SegmentedControl)
    expect(foreground.find((node) => node.label === 'notifyForeground').value).toBe('skip')
    // the worktree auto-approve enum carries `display: "select"` (its three
    // long option labels squeeze the row label in a segmented control) and
    // renders a compact native dropdown instead: no SegmentedControl, one
    // <select> whose options carry the option-label dictionary keys
    // (hyphenated values are quoted keys), the product default selected when unset
    const approveRow = renderChoice('worktreeAutoApprove')
    expect(findAll(approveRow, (node) => node.__type === primitivesStub.SegmentedControl)).toHaveLength(0)
    const approveSelects = findAll(approveRow, (node) => node.__type === 'select')
    expect(approveSelects).toHaveLength(1)
    const approve = approveSelects[0]
    expect(approve['aria-label']).toBe('worktreeAutoApprove')
    expect(approve.value).toBe('auto-clean')
    expect(approve.disabled).toBe(false)
    expect(approve.children.map((option) => [option.value, option.children])).toEqual([
      ['manual', 'worktreeAutoApproveOptionManual'],
      ['auto-keep', 'worktreeAutoApproveOptionAuto-keep'],
      ['auto-clean', 'worktreeAutoApproveOptionAuto-clean'],
    ])
    // a native change event writes the raw value through the row's onChange
    approve.onChange({ target: { value: 'auto-keep' } })
    expect(edits).toEqual([['worktreeAutoApprove', 'auto-keep']])
    // disabled passthrough: a read-only form disables the dropdown
    const readOnly = renderCard(exports, editors, {
      fields: makeFields(),
      writable: false,
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    const readOnlyRow = findAll(readOnly.children, (node) => node.descriptor?.field === 'worktreeAutoApprove')[0]
    expect(findAll(readOnlyRow.__type(readOnlyRow), (node) => node.__type === 'select')[0].disabled).toBe(true)
  })

  it('mirrors the late boolean product defaults in the map, the helper and the conditions', async () => {
    const { exports } = await loadPage()
    const { BOOLEAN_DEFAULTS, FIELDS, resolveEffectiveValue, evaluateCondition } = exports
    const descriptorByName = Object.fromEntries(FIELDS.map((descriptor) => [descriptor.field, descriptor]))
    for (const field of MIRRORED_ON_BOOLEANS) {
      expect(BOOLEAN_DEFAULTS[field], `${field} must be a true product default`).toBe(true)
      const descriptor = descriptorByName[field]
      expect(descriptor.kind, `${field} must be a boolean row`).toBe('boolean')
      // an unset text is the clear gesture → product default: ON, never "off"
      expect(resolveEffectiveValue(descriptor, { text: '' }, undefined), `${field} unset must resolve ON`).toBe(true)
      // the absent field face behaves like an unset text
      expect(resolveEffectiveValue(descriptor, undefined, undefined), `${field} absent must resolve ON`).toBe(true)
      // the `when` conditions read the SAME helper, so an untouched key is ON
      const resolve = {
        value: (key) => resolveEffectiveValue(descriptorByName[key], { text: '' }, undefined),
        env: () => undefined,
      }
      expect(evaluateCondition({ key: field, equals: true }, resolve), `${field} must satisfy when-enabled`).toBe(true)
    }
  })

  it('mirrors FIELD_DEFAULTS from the server schema and derives BOOLEAN_DEFAULTS from it', async () => {
    const { exports } = await loadPage()
    const { FIELD_DEFAULTS, BOOLEAN_DEFAULTS } = exports
    // the hand-maintained mirror of src/settings/sections.js FIELD_DEFAULTS:
    // exact key set + values, frozen (the settings-fields suite additionally
    // pins the literal text; here the loaded export is checked)
    expect(Object.isFrozen(FIELD_DEFAULTS)).toBe(true)
    expect(Object.keys(FIELD_DEFAULTS).sort()).toEqual(Object.keys(SERVER_FIELD_DEFAULTS).sort())
    expect(FIELD_DEFAULTS).toEqual(SERVER_FIELD_DEFAULTS)
    // BOOLEAN_DEFAULTS is exactly the derived boolean subset.
    expect(BOOLEAN_DEFAULTS).toEqual({
      todoEnabled: true,
      guardEnabled: true,
      guardObservationMaskingEnabled: false,
      tasteLearningEnabled: true,
      tasteAutoAnswerDefault: true,
      hashlineHideStockEdit: true,
      hashlineBlockAutoGenerated: true,
      worktreeEnabled: true,
      worktreeAutoSetup: true,
      robashEnabled: true,
      lspEnabled: false,
      notifyEnabled: true,
      notifyOnComplete: true,
      notifyOnAttention: true,
      notifySound: true,
    })
    const derived = Object.fromEntries(Object.entries(FIELD_DEFAULTS).filter(([, value]) => typeof value === 'boolean'))
    expect(BOOLEAN_DEFAULTS).toEqual(derived)
  })

  it('renders the product default as the displayed value of an unset field — without overriding or staging it', async () => {
    const { exports, editors, primitivesStub } = await loadPage()
    const fields = makeFields({ intentGateClassifier: { text: '' } })
    const rendered = renderCard(exports, editors, {
      fields,
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    // number input: the formatted default is the displayed text, and the
    // field stays non-overridden with no invalid marking — the timeout row
    // only renders under the llm/jev classifiers, so this render sets llm
    const llm = renderCard(exports, editors, {
      fields: makeFields({ intentGateClassifier: { text: 'llm' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    const byId = Object.fromEntries(findAll(llm.children, (node) => node.__type === primitivesStub.SettingsValueField).map((el) => [el.id, el]))
    const timeout = byId['plugin-config-weir-settings-intentGateTimeoutMs']
    expect(timeout.text).toBe('1500')
    expect(timeout.overridden).toBe(false)
    expect(timeout.invalid).toBe(false)
    // text input with a default
    expect(byId['plugin-config-weir-settings-worktreeRoot'].text).toBe('.weir/worktrees')
    // a field WITHOUT a default stays empty (displayText pure check: the
    // lspServers row is hidden under the off-by-default lspEnabled switch)
    expect(exports.displayText({ field: 'lspServers', kind: 'text' }, { text: '' })).toBe('')
    expect(exports.displayText({ field: 'intentGateTimeoutMs', kind: 'number' }, undefined)).toBe('1500')
    // the underlying form field is untouched: nothing staged, so the save
    // plan has no entry for it and it is never written unless edited
    expect(fields.intentGateTimeoutMs.text).toBe('')
    expect(fields.intentGateTimeoutMs.overridden).toBe(false)
    // enum controls: the default is the selected segment/option when unset
    const choiceRows = findAll(rendered.children, (node) => node.descriptor && node.field && typeof node.onChange === 'function')
    const choiceByName = Object.fromEntries(choiceRows.map((el) => [el.descriptor.field, el]))
    const segmentedOf = (name) => findAll(choiceByName[name].__type(choiceByName[name]), (node) => node.__type === primitivesStub.SegmentedControl)[0]
    expect(segmentedOf('intentGateClassifier').value).toBe('regex')
    expect(segmentedOf('notifyForeground').value).toBe('skip')
    const selectOf = (name) => findAll(choiceByName[name].__type(choiceByName[name]), (node) => node.__type === 'select')[0]
    expect(selectOf('worktreeAutoApprove').value).toBe('auto-clean')
  })

  it('staged drafts and saved values win over the default display; clearing re-shows it', async () => {
    const { exports, editors, primitivesStub } = await loadPage()
    const valueFieldProps = (fields, name) => {
      // the timeout row only renders under the llm/jev classifiers
      const rendered = renderCard(exports, editors, {
        fields: { ...fields, intentGateClassifier: { ...fields.intentGateClassifier, text: 'llm' } },
        env: { status: 'ready', facts: { platform: 'darwin' } },
      })
      return findAll(rendered.children, (node) => node.__type === primitivesStub.SettingsValueField && node.id === `plugin-config-weir-settings-${name}`)[0]
    }
    // a staged draft text wins
    expect(valueFieldProps(makeFields({ intentGateTimeoutMs: { text: '2500' } }), 'intentGateTimeoutMs').text).toBe('2500')
    // a saved value (arrives as the formatted resting text) wins over the default
    const saved = valueFieldProps(makeFields({ intentGateTimeoutMs: { text: '2000', overridden: true } }), 'intentGateTimeoutMs')
    expect(saved.text).toBe('2000')
    expect(saved.overridden).toBe(true)
    // an invalid draft is shown as-is (the form layer owns invalid marking)
    expect(valueFieldProps(makeFields({ intentGateTimeoutMs: { text: 'abc', invalid: true } }), 'intentGateTimeoutMs').text).toBe('abc')
    // cleared back to empty → the default reappears
    expect(valueFieldProps(makeFields({ intentGateTimeoutMs: { text: '' } }), 'intentGateTimeoutMs').text).toBe('1500')
    // enum: a staged/saved selection wins over the default segment
    const rendered = renderCard(exports, editors, {
      fields: makeFields({ intentGateClassifier: { text: 'llm' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    const choiceRow = findAll(rendered.children, (node) => node.descriptor?.field === 'intentGateClassifier')[0]
    expect(findAll(choiceRow.__type(choiceRow), (node) => node.__type === primitivesStub.SegmentedControl)[0].value).toBe('llm')
    // the dropdown enum: a staged/saved selection wins over the default option
    const approveRendered = renderCard(exports, editors, {
      fields: makeFields({ worktreeAutoApprove: { text: 'auto-keep' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    const approveRow = findAll(approveRendered.children, (node) => node.descriptor?.field === 'worktreeAutoApprove')[0]
    expect(findAll(approveRow.__type(approveRow), (node) => node.__type === 'select')[0].value).toBe('auto-keep')
  })

  it('evaluates the classifier conditions against the regex product default when unset — same visible set as before', async () => {
    const { exports, editors } = await loadPage()
    const { evaluateCondition, resolveEffectiveValue, FIELDS } = exports
    const descriptorByName = Object.fromEntries(FIELDS.map((descriptor) => [descriptor.field, descriptor]))
    const resolve = {
      value: (key) => resolveEffectiveValue(descriptorByName[key], { text: '' }, undefined),
      env: () => undefined,
    }
    // unset resolves to the concrete 'regex' default, so both alternative-
    // classifier conditions are false — exactly the rows the old undefined-
    // driven behavior hid, now via a real value
    expect(resolveEffectiveValue(descriptorByName.intentGateClassifier, { text: '' }, undefined)).toBe('regex')
    expect(evaluateCondition({ key: 'intentGateClassifier', equals: 'llm' }, resolve)).toBe(false)
    expect(evaluateCondition({ key: 'intentGateClassifier', equals: 'jev' }, resolve)).toBe(false)
    expect(evaluateCondition({ key: 'intentGateClassifier', equals: 'regex' }, resolve)).toBe(true)
    const rendered = renderCard(exports, editors, {
      fields: makeFields({ intentGateClassifier: { text: '' } }),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    expect(rowKeys(cardsOf(rendered), 'intent')).toEqual(['intentGateClassifier'])
  })

  it('renders the mirrored switches ON with their children visible when the profile never saved them', async () => {
    const { exports, editors, primitivesStub } = await loadPage()
    const rendered = renderCard(exports, editors, {
      fields: makeFields(),
      env: { status: 'ready', facts: { platform: 'darwin' } },
    })
    const choiceRows = findAll(rendered.children, (node) => node.descriptor && node.field && typeof node.onChange === 'function')
    const choiceByName = Object.fromEntries(choiceRows.map((el) => [el.descriptor.field, el]))
    const switchOf = (name) => findAll(choiceByName[name].__type(choiceByName[name]), (node) => node.__type === primitivesStub.Switch)[0]
    for (const field of MIRRORED_ON_BOOLEANS) {
      expect(choiceByName[field], `${field} must render a choice row`).toBeTruthy()
      expect(switchOf(field).checked, `${field} renders ON while unset`).toBe(true)
    }
    // the conditional-visibility engine agrees: the children are on screen
    const cards = cardsOf(rendered)
    expect(rowKeys(cards, 'notify')).toEqual(['notifyEnabled', 'notifyOnComplete', 'notifyMinTurnSeconds', 'notifyOnAttention', 'notifySound', 'notifyForeground', 'notifyPermissions'])
    expect(rowKeys(cards, 'editing')).toEqual(['hashlineHideStockEdit', 'hashlineBlockAutoGenerated', 'editLockMaintenance'])
  })

  it('renders the section as the nested item slot', async () => {
    const { exports } = await loadPage()
    const { WeirSection } = exports
    const section = WeirSection({ renderSlot: (slot) => slot })
    expect(section.children).toBe('settings.weir.item')
    // the routing section reuses the shell with its own item slot
    const routingSection = WeirSection({ renderSlot: (slot) => slot, slot: 'settings.weir-routing.item' })
    expect(routingSection.children).toBe('settings.weir-routing.item')
  })

  // ---- pure export: evaluateCondition ----

  it('evaluateCondition: key/env predicates and all/any/not combinations', async () => {
    const { exports } = await loadPage()
    const { evaluateCondition } = exports
    const resolve = {
      value: (key) => ({ classifier: 'llm', enabled: true, count: 3 })[key],
      env: (name) => ({ platform: 'darwin' })[name],
    }
    expect(evaluateCondition({ key: 'classifier', equals: 'llm' }, resolve)).toBe(true)
    expect(evaluateCondition({ key: 'classifier', equals: 'jev' }, resolve)).toBe(false)
    expect(evaluateCondition({ key: 'enabled', equals: true }, resolve)).toBe(true)
    expect(evaluateCondition({ key: 'count', in: [1, 3, 5] }, resolve)).toBe(true)
    expect(evaluateCondition({ key: 'count', in: [1, 5] }, resolve)).toBe(false)
    expect(evaluateCondition({ env: 'platform', equals: 'darwin' }, resolve)).toBe(true)
    expect(evaluateCondition({ env: 'platform', in: ['win32'] }, resolve)).toBe(false)
    // strict membership: no coercion between types
    expect(evaluateCondition({ key: 'count', in: ['3'] }, resolve)).toBe(false)
    // combinations
    expect(evaluateCondition({ all: [{ key: 'enabled', equals: true }, { env: 'platform', in: ['darwin', 'linux'] }] }, resolve)).toBe(true)
    expect(evaluateCondition({ all: [{ key: 'enabled', equals: true }, { env: 'platform', equals: 'win32' }] }, resolve)).toBe(false)
    expect(evaluateCondition({ any: [{ key: 'classifier', equals: 'jev' }, { key: 'classifier', equals: 'llm' }] }, resolve)).toBe(true)
    expect(evaluateCondition({ not: { key: 'classifier', equals: 'jev' } }, resolve)).toBe(true)
    expect(evaluateCondition({ not: { all: [{ key: 'enabled', equals: true }] } }, resolve)).toBe(false)
    // unknown keys resolve undefined and never match (except an explicit equals: undefined)
    expect(evaluateCondition({ key: 'missing', equals: 'x' }, resolve)).toBe(false)
    expect(evaluateCondition({ key: 'missing', equals: undefined }, resolve)).toBe(true)
    // malformed nodes evaluate false (validateLayout is the loud gate)
    expect(evaluateCondition({}, resolve)).toBe(false)
    expect(evaluateCondition({ key: 'count' }, resolve)).toBe(false)
  })

  it('conditionUsesEnv: detects env references through combinators', async () => {
    const { exports } = await loadPage()
    const { conditionUsesEnv } = exports
    expect(conditionUsesEnv({ env: 'platform', equals: 'win32' })).toBe(true)
    expect(conditionUsesEnv({ key: 'a', equals: 1 })).toBe(false)
    expect(conditionUsesEnv({ all: [{ key: 'a', equals: 1 }, { env: 'platform', in: ['win32'] }] })).toBe(true)
    expect(conditionUsesEnv({ any: [{ key: 'a', equals: 1 }] })).toBe(false)
    expect(conditionUsesEnv({ not: { env: 'platform', equals: 'win32' } })).toBe(true)
  })

  // ---- pure export: resolveEffectiveValue (design D3) ----

  it('resolveEffectiveValue: parseable draft → saved value → product default', async () => {
    const { exports } = await loadPage()
    const { resolveEffectiveValue } = exports
    const boolean = { field: 'todoEnabled', kind: 'boolean' }
    const robashBoolean = { field: 'robashEnabled', kind: 'boolean' }
    const number = { field: 'todoMaxConsecutive', kind: 'number' }
    const text = { field: 'worktreeRoot', kind: 'text' }
    const enumField = { field: 'intentGateClassifier', kind: 'enum', values: ['regex', 'llm', 'jev'] }
    // parseable staged draft wins over the saved value
    expect(resolveEffectiveValue(boolean, { text: 'false' }, true)).toBe(false)
    expect(resolveEffectiveValue(number, { text: '12' }, 4)).toBe(12)
    expect(resolveEffectiveValue(enumField, { text: 'llm' }, 'regex')).toBe('llm')
    expect(resolveEffectiveValue(text, { text: 'custom/dir' }, 'old')).toBe('custom/dir')
    // empty draft is the clear gesture → product default
    expect(resolveEffectiveValue(boolean, { text: '' }, false)).toBe(true)
    expect(resolveEffectiveValue(robashBoolean, { text: '' }, false)).toBe(true)
    expect(resolveEffectiveValue(number, { text: '' }, 4)).toBe(8)
    expect(resolveEffectiveValue(enumField, { text: '' }, 'llm')).toBe('regex')
    // unparseable draft falls back to the saved value (no visibility flicker)
    expect(resolveEffectiveValue(number, { text: 'abc' }, 4)).toBe(4)
    expect(resolveEffectiveValue(number, { text: 'abc' }, undefined)).toBe(8)
    expect(resolveEffectiveValue(boolean, { text: 'yes' }, true)).toBe(true)
    expect(resolveEffectiveValue(enumField, { text: 'nope' }, 'regex')).toBe('regex')
    // resting state: the text IS the formatted saved value
    expect(resolveEffectiveValue(number, { text: '4' }, undefined)).toBe(4)
    expect(resolveEffectiveValue(boolean, { text: 'true' }, undefined)).toBe(true)
    // never set: every kind takes its concrete product default (booleans
    // via the derived BOOLEAN_DEFAULTS subset)
    expect(resolveEffectiveValue(boolean, { text: '' }, undefined)).toBe(true)
    expect(resolveEffectiveValue(robashBoolean, { text: '' }, undefined)).toBe(true)
    expect(resolveEffectiveValue(number, { text: '' }, undefined)).toBe(8)
    expect(resolveEffectiveValue(enumField, { text: '' }, undefined)).toBe('regex')
    expect(resolveEffectiveValue(text, { text: '' }, undefined)).toBe('.weir/worktrees')
    // absent field face behaves like an unset text
    expect(resolveEffectiveValue(boolean, undefined, undefined)).toBe(true)
  })

  // ---- pure export: validateLayout (design D4, fail-loud) ----

  it('validateLayout: accepts the real GROUPS and rejects every illegal declaration with a named error', async () => {
    const { exports } = await loadPage()
    const { validateLayout, GROUPS } = exports
    validateLayout(GROUPS) // does not throw
    const expectLayoutError = (groups, pattern) => {
      let thrown = null
      try {
        validateLayout(groups)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeTruthy()
      expect(thrown.name).toBe('SettingsLayoutError')
      expect(thrown.message).toContain(pattern)
    }
    // unknown parent
    expectLayoutError([{ id: 'g', fields: [{ field: 'a', kind: 'text' }, { field: 'b', kind: 'text', parent: 'zzz' }] }], `unknown parent 'zzz'`)
    // the error names the offending row
    expectLayoutError([{ id: 'g', fields: [{ field: 'a', kind: 'text' }, { field: 'b', kind: 'text', parent: 'zzz' }] }], `'b'`)
    // cross-group parent
    expectLayoutError([
      { id: 'g1', fields: [{ field: 'a', kind: 'text' }] },
      { id: 'g2', fields: [{ field: 'b', kind: 'text', parent: 'a' }] },
    ], `cross-group parent 'a'`)
    // parent cycle
    expectLayoutError([{ id: 'g', fields: [
      { field: 'a', kind: 'text', parent: 'b' },
      { field: 'b', kind: 'text', parent: 'a' },
    ] }], 'parent cycle')
    // self-parent cycle
    expectLayoutError([{ id: 'g', fields: [{ field: 'a', kind: 'text', parent: 'a' }] }], 'parent cycle')
    // condition on an unknown settings key
    expectLayoutError([{ id: 'g', fields: [{ field: 'a', kind: 'text', when: { key: 'zzz', equals: 1 } }] }], `unknown key 'zzz'`)
    // condition on an unknown env fact
    expectLayoutError([{ id: 'g', fields: [{ field: 'a', kind: 'text', when: { env: 'os', equals: 'x' } }] }], `unknown env fact 'os'`)
    // malformed conditions: two branches, missing predicate, empty all
    expectLayoutError([{ id: 'g', fields: [
      { field: 'a', kind: 'text' },
      { field: 'b', kind: 'text', when: { key: 'a', equals: 1, not: { key: 'a', equals: 2 } } },
    ] }], 'malformed condition')
    expectLayoutError([{ id: 'g', fields: [
      { field: 'a', kind: 'text' },
      { field: 'b', kind: 'text', when: { key: 'a' } },
    ] }], 'exactly one of equals/in')
    expectLayoutError([{ id: 'g', fields: [
      { field: 'a', kind: 'text' },
      { field: 'b', kind: 'text', when: { all: [] } },
    ] }], `empty 'all' condition`)
    // duplicate field
    expectLayoutError([{ id: 'g', fields: [{ field: 'a', kind: 'text' }, { field: 'a', kind: 'number' }] }], `duplicate field 'a'`)
    // an invalid group page names the group
    expectLayoutError([{ id: 'g', page: 'side', fields: [{ field: 'a', kind: 'text' }] }], `group 'g' declares an invalid page 'side'`)
    // every declared page passes; any other value is rejected by name
    validateLayout([
      { id: 'g1', page: 'main', fields: [{ field: 'a', kind: 'text' }] },
      { id: 'g2', page: 'routing', fields: [{ field: 'b', kind: 'text' }] },
      { id: 'g3', page: 'taste', fields: [{ field: 'c', kind: 'text' }] },
    ])
    // conditions may reference keys of other groups (existence only)
    validateLayout([
      { id: 'g1', fields: [{ field: 'a', kind: 'text' }] },
      { id: 'g2', fields: [{ field: 'b', kind: 'text', when: { key: 'a', equals: 'x' } }] },
    ]) // does not throw
  })

  // ---- pure export: buildLayout (design D4) ----

  it('buildLayout: children nest under their parent regardless of declaration order, with depth', async () => {
    const { exports } = await loadPage()
    const { buildLayout } = exports
    const [layout] = buildLayout([{ id: 'g', fields: [
      { field: 'grandchild', kind: 'text', parent: 'child' },
      { field: 'root', kind: 'text' },
      { field: 'child2', kind: 'text', parent: 'root' },
      { field: 'child', kind: 'text', parent: 'root' },
      { field: 'other', kind: 'text' },
    ] }])
    // roots keep declaration order; children follow declaration order within
    // their parent
    expect(layout.roots.map((node) => node.field)).toEqual(['root', 'other'])
    const root = layout.roots[0]
    expect(root.depth).toBe(0)
    expect(root.children.map((node) => node.field)).toEqual(['child2', 'child'])
    expect(root.children.every((node) => node.depth === 1)).toBe(true)
    const child = root.children[1]
    expect(child.children.map((node) => node.field)).toEqual(['grandchild'])
    expect(child.children[0].depth).toBe(2)
    // DFS flatten: the grandchild renders inside its parent's subtree
    const flat = []
    const walk = (node) => {
      flat.push(`${node.field}@${node.depth}`)
      for (const next of node.children) walk(next)
    }
    for (const node of layout.roots) walk(node)
    expect(flat).toEqual(['root@0', 'child2@1', 'child@1', 'grandchild@2', 'other@0'])
  })

  it('the real LAYOUT nests the declared sub-settings (two-level notify case included)', async () => {
    const { exports } = await loadPage()
    const byId = Object.fromEntries(exports.LAYOUT.map((group) => [group.id, group]))
    const flatten = (group) => {
      const flat = []
      const walk = (node) => {
        flat.push({ key: node.field ?? node.slot, depth: node.depth })
        for (const child of node.children) walk(child)
      }
      for (const root of group.roots) walk(root)
      return flat
    }
    const notify = flatten(byId.notify)
    expect(notify.find((row) => row.key === 'notifyMinTurnSeconds').depth).toBe(2)
    expect(notify.find((row) => row.key === 'notifyOnComplete').depth).toBe(1)
    expect(notify.find((row) => row.key === 'notifyPermissions').depth).toBe(0)
    // the min-turn row sits directly inside its parent's subtree
    expect(notify.indexOf(notify.find((row) => row.key === 'notifyMinTurnSeconds')))
      .toBe(notify.indexOf(notify.find((row) => row.key === 'notifyOnComplete')) + 1)
    const editing = flatten(byId.editing)
    expect(editing.find((row) => row.key === 'editLockMaintenance').depth).toBe(0)
  })

  // ---- controller: inject face, env fetch, save flow ----

  it('controller: builds the main-page field specs, exposes the inject face, and bumps the prop-injected bus on save', async () => {
    const { exports, specsSeen } = await loadPage()
    const { WeirCardController, fieldsForPage } = exports

    const notifications = []
    const settingsBus = { subscribe: () => () => {}, notify: () => notifications.push('bump') }
    const scope = { ns: 'weir-settings' }
    const controller = new WeirCardController(scope, { settingsBus, fetchEnv: () => new Promise(() => {}) })

    // the form model tracks the main page's spec list by default (custom
    // rows naming a field — robash lists, the picker carrier — are
    // text-backed); the routing page's form covers exactly its six fields
    const ROBASH_LIST_FIELDS = ['robashAllow', 'robashGitAllow', 'robashDeny', 'robashPwshAllow', 'robashPwshDeny']
    expect(specsSeen.map((spec) => spec.field)).toEqual(fieldsForPage('main').map((descriptor) => descriptor.field))
    expect(specsSeen.filter((spec) => ROBASH_LIST_FIELDS.includes(spec.field))).toHaveLength(5)

    // the inject face: hooks + edit/reset/save/discard
    const face = controller.inject()
    expect(face.hooks.weirSettingsCard).toBeTruthy()
    expect(typeof face.edit).toBe('function')
    expect(typeof face.resetField).toBe('function')
    expect(typeof face.save).toBe('function')
    expect(typeof face.discard).toBe('function')
    expect(typeof face.dismissRestartReminder).toBe('function')
    expect(face.getSession).toBeUndefined()

    // a successful save bumps the prop-injected settings bus (the composer
    // toggle's re-check propagation)
    face.save()
    await flush()
    expect(notifications).toEqual(['bump'])

    controller.dispose()
  })

  it('controller: Taste saves through its own form with only Taste fields', async () => {
    const { exports, specsSeen } = await loadPage()
    const settingsBus = { subscribe: () => () => {}, notify() {} }
    const controller = new exports.WeirCardController({ ns: 'weir-settings' }, { settingsBus, fetchEnv: () => new Promise(() => {}) }, 'taste')
    expect(specsSeen.map(spec => spec.field)).toEqual(FIELD_NAMES.filter(name => name.startsWith('taste')))
    await controller.inject().save()
    expect(controller.form.saveCalls).toBe(1)
    controller.dispose()
  })

  it('controller: the routing page form tracks exactly the six routing fields', async () => {
    const { exports, specsSeen } = await loadPage()
    const settingsBus = { subscribe: () => () => {}, notify: () => {} }
    const scope = { ns: 'weir-settings' }
    const controller = new exports.WeirCardController(scope, { settingsBus, fetchEnv: () => new Promise(() => {}) }, 'routing')
    // the constructor's third parameter selects the page: specs and the
    // projection cover exactly the routing groups' fields
    expect(specsSeen.map((spec) => spec.field)).toEqual(ROUTING_FIELD_NAMES)
    expect(exports.fieldsForPage('routing').map((descriptor) => descriptor.field)).toEqual(ROUTING_FIELD_NAMES)
    const projection = controller.projection()
    expect(Object.keys(projection.fields).sort()).toEqual([...ROUTING_FIELD_NAMES].sort())
    expect(projection.restartReminder).toBe(null)
    // the three pages partition the chunk FIELDS
    const mainFields = exports.fieldsForPage('main').map((descriptor) => descriptor.field)
    expect([...mainFields, ...exports.fieldsForPage('routing').map((descriptor) => descriptor.field), ...exports.fieldsForPage('taste').map((descriptor) => descriptor.field)].sort())
      .toEqual(exports.FIELDS.map((descriptor) => descriptor.field).sort())
    expect(mainFields.some((field) => ROUTING_FIELD_NAMES.includes(field))).toBe(false)
    controller.dispose()
  })

  it('controller: env fetch resolves to ready facts and re-projects; failure degrades to failed with one warning', async () => {
    const { exports } = await loadPage()
    const settingsBus = { subscribe: () => () => {}, notify: () => {} }
    // pending until the fetch settles
    let settleEnv
    const envPromise = new Promise((resolve) => { settleEnv = resolve })
    const pendingController = new exports.WeirCardController({ ns: 'weir-settings' }, { settingsBus, fetchEnv: () => envPromise })
    expect(pendingController.env).toEqual({ status: 'pending', facts: {} })
    expect(pendingController.projection().env.status).toBe('pending')
    settleEnv({ platform: 'darwin' })
    await flush()
    expect(pendingController.env).toEqual({ status: 'ready', facts: { platform: 'darwin' } })
    expect(pendingController.form.publishCount).toBe(1)
    pendingController.dispose()

    // failed: env failed, one console.warn total across controllers
    const warns = []
    const originalWarn = console.warn
    console.warn = (message) => warns.push(message)
    try {
      const failedOne = new exports.WeirCardController({ ns: 'weir-settings' }, { settingsBus, fetchEnv: () => Promise.reject(new Error('endpoint down')) })
      const failedTwo = new exports.WeirCardController({ ns: 'weir-settings' }, { settingsBus, fetchEnv: () => Promise.reject(new Error('endpoint down')) })
      await flush()
      expect(failedOne.env.status).toBe('failed')
      expect(failedTwo.env.status).toBe('failed')
      expect(warns).toHaveLength(1)
      expect(warns[0]).toContain('endpoint down')
      failedOne.dispose()
      failedTwo.dispose()
    } finally {
      console.warn = originalWarn
    }
  })

  // Save-flow controller tests: the stub SettingsFormModel is driven through
  // planItems / saveResult / shellState / save overrides; publish() is a
  // counter (the real model re-notifies bound stores from it).
  async function makeController() {
    const { exports } = await loadPage()
    const notifications = []
    const settingsBus = { subscribe: () => () => {}, notify: () => notifications.push('bump') }
    const controller = new exports.WeirCardController({ ns: 'weir-settings' }, { settingsBus, fetchEnv: () => new Promise(() => {}) })
    return { controller, notifications, face: controller.inject() }
  }

  it('controller: the projection carries pendingCount from the staged-write plan', async () => {
    const { controller } = await makeController()
    // nothing staged: no pending writes, and the save bar stays hidden
    expect(controller.projection().pendingCount).toBe(0)
    controller.form.planItems = [
      { field: 'todoEnabled', op: { op: 'set', path: ['todoEnabled'], value: false } },
      { field: 'guardEnabled', op: { op: 'set', path: ['guardEnabled'], value: false } },
    ]
    expect(controller.projection().pendingCount).toBe(2)
    controller.dispose()
  })

  it('save flow: a landed save touching restart-required keys raises the reminder in registry order', async () => {
    const { controller, notifications, face } = await makeController()
    controller.form.planItems = [
      { field: 'hashlineHideStockEdit', op: { op: 'set', path: ['hashlineHideStockEdit'], value: false } },
      { field: 'todoEnabled', op: { op: 'set', path: ['todoEnabled'], value: false } },
      { field: 'supervisionMaxRetries', op: { op: 'set', path: ['supervisionMaxRetries'], value: 7 } },
      { field: 'guardHardThreshold', op: { op: 'set', path: ['guardHardThreshold'], value: 0.9 } },
      { field: 'guardObservationMaskingEnabled', op: { op: 'set', path: ['guardObservationMaskingEnabled'], value: true } },
    ]
    await face.save()
    expect(notifications).toEqual(['bump'])
    // registry order (todoEnabled precedes hashlineHideStockEdit), not plan order
    expect(controller.restartReminder).toEqual(['todoEnabled', 'hashlineHideStockEdit'])
    expect(controller.projection().restartReminder).toEqual(['todoEnabled', 'hashlineHideStockEdit'])
    expect(controller.form.publishCount).toBe(1)
  })

  it('save flow: a landed save touching only live keys raises no reminder', async () => {
    const { controller, notifications, face } = await makeController()
    controller.form.planItems = ['guardEnabled', 'guardSoftThreshold', 'guardHardThreshold'].map(field => ({ field, op: { op: 'set', path: [field], value: field === 'guardEnabled' ? false : field === 'guardSoftThreshold' ? 0.65 : 0.85 } }))
    await face.save()
    expect(controller.restartReminder).toBe(null)
    expect(notifications).toEqual(['bump'])
    expect(controller.form.publishCount).toBe(1)
  })

  it('save flow: turning observation masking on or off does not prompt a restart', async () => {
    const { controller, notifications, face } = await makeController()
    const field = 'guardObservationMaskingEnabled'
    expect(controller.projection().fields[field]).toBeTruthy()
    for (const value of [true, false]) {
      controller.form.planItems = [{ field, op: { op: 'set', path: [field], value } }]
      await face.save()
      expect(controller.projection().restartReminder).toBe(null)
    }
    expect(notifications).toEqual(['bump', 'bump'])
    controller.dispose()
  })

  it('save flow: an invalid draft refuses the save and raises no reminder', async () => {
    const { controller, notifications, face } = await makeController()
    // a plan item without op/run is an unparseable draft: the form refuses
    // the save, and a refused save must not name the field in the reminder
    controller.form.planItems = [{ field: 'todoEnabled' }]
    await face.save()
    expect(controller.restartReminder).toBe(null)
    expect(notifications).toEqual(['bump'])
    expect(controller.form.publishCount).toBe(1)
  })

  it('save flow: a failed save raises no reminder but still bumps the bus after the settle', async () => {
    const { controller, notifications, face } = await makeController()
    controller.form.planItems = [{ field: 'todoEnabled', op: { op: 'set', path: ['todoEnabled'], value: false } }]
    controller.form.shellState = { available: true, writable: true, dirty: true, invalid: false, saving: false, failed: true }
    await face.save()
    expect(controller.restartReminder).toBe(null)
    expect(notifications).toEqual(['bump'])
    expect(controller.form.publishCount).toBe(1)
  })

  it('save flow: a live-only save keeps an already-shown reminder, and a later restart save replaces it', async () => {
    const { controller, face } = await makeController()
    controller.form.planItems = [{ field: 'todoEnabled', op: { op: 'set', path: ['todoEnabled'], value: false } }]
    await face.save()
    expect(controller.restartReminder).toEqual(['todoEnabled'])
    controller.form.planItems = [{ field: 'supervisionMaxRetries', op: { op: 'set', path: ['supervisionMaxRetries'], value: 7 } }]
    await face.save()
    expect(controller.restartReminder).toEqual(['todoEnabled'])
    controller.form.planItems = [{ field: 'todoMaxConsecutive', op: { op: 'set', path: ['todoMaxConsecutive'], value: 9 } }]
    await face.save()
    expect(controller.restartReminder).toEqual(['todoMaxConsecutive'])
    expect(controller.form.publishCount).toBe(3)
  })

  it('save flow: dismiss clears the reminder and re-publishes', async () => {
    const { controller, face } = await makeController()
    controller.form.planItems = [{ field: 'todoEnabled', op: { op: 'set', path: ['todoEnabled'], value: false } }]
    await face.save()
    expect(controller.restartReminder).toEqual(['todoEnabled'])
    face.dismissRestartReminder()
    expect(controller.restartReminder).toBe(null)
    expect(controller.projection().restartReminder).toBe(null)
    expect(controller.form.publishCount).toBe(2)
  })

  it('save flow: the settings bus bumps only after the save promise settles (no save-start fire)', async () => {
    const { controller, notifications, face } = await makeController()
    controller.form.planItems = [{ field: 'todoEnabled', op: { op: 'set', path: ['todoEnabled'], value: false } }]
    let settle
    controller.form.save = () => new Promise((resolve) => { settle = resolve })
    const pending = face.save()
    await flush()
    // save still in flight: neither the bus bump nor the reminder may fire early
    expect(notifications).toEqual([])
    expect(controller.restartReminder).toBe(null)
    settle()
    await pending
    expect(notifications).toEqual(['bump'])
    expect(controller.restartReminder).toEqual(['todoEnabled'])
    expect(controller.form.publishCount).toBe(1)
  })

  it('opens optional instructions only from Edit, in both locales and only on the main page', async () => {
    const { exports, editors, reactStub } = await loadPage()
    for (const [locale, title, warning, optional, edit, collapse] of [
      ['zh', '主代理自定义指令', '密钥', '可选', '编辑', '收起'],
      ['en', 'Orchestrator Instructions', 'secrets', 'Optional', 'Edit', 'Collapse'],
    ]) {
      reactStub.reset()
      const dict = exports.dictionaries[locale]
      expect(dict.description.toLowerCase()).not.toContain(locale === 'zh' ? '指令' : 'instructions')
      const render = page => {
        reactStub.begin()
        return renderCard(exports, editors, shellState(), { page, t: key => dict[key] })
      }
      for (const page of ['routing', 'taste']) {
        expect(exports.fieldsForPage(page).map(d => d.field)).not.toContain('orchestratorInstructions')
        expect(cardsOf(render(page)).instructions).toBeUndefined()
        expect(findAll(render(page), n => n.__type === 'textarea')).toHaveLength(0)
      }
      const closed = cardsOf(render('main')).instructions
      expect(findAll(closed, n => typeof n.children === 'string').map(n => n.children)).toEqual([title, optional, edit])
      expect(findAll(closed, n => n.__type === 'textarea')).toHaveLength(0)
      const [button] = findAll(closed, n => n.__type === 'button')
      expect(button.children).toBe(edit)
      expect(button.type).toBe('button')
      expect(button['aria-expanded']).toBe(false)
      button.onClick()
      const main = render('main')
      const fields = findAll(main, n => n.__type === 'textarea')
      expect(fields).toHaveLength(1)
      const input = fields[0]
      const group = cardsOf(main).instructions
      const [toggle] = findAll(group, n => n.__type === 'button')
      expect(toggle.children).toBe(collapse)
      expect(toggle['aria-expanded']).toBe(true)
      expect(toggle['aria-controls']).toBe(button['aria-controls'])
      expect(group.children[1].id).toBe(toggle['aria-controls'])
      expect(findAll(group, n => n.__type === 'label' && n.htmlFor === input.id)[0].children).toBe(title)
      expect(input.autoFocus).toBe(true)
      const scrolls = []
      input.ref({ scrollIntoView: options => scrolls.push(options) })
      expect(scrolls).toEqual([{ block: 'center' }])
      expect(findAll(group, n => n.id === input['aria-describedby'])[0].children).toContain(warning)
      expect(input.value).toBe('')
      expect(input.rows).toBeGreaterThan(2)
      expect(input.style.width).toBe('100%')
      expect(input.style.minWidth).toBe(0)
      expect(input.style.boxSizing).toBe('border-box')
      expect(input.style.resize).toBe('vertical')
      expect(input.style.background).toContain('var(--dsw-alias-')
      expect(input.style.color).toContain('var(--dsw-alias-')
      expect(findAll(group, n => n.__type === 'style')[0].children).toContain(`#${input.id}:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary)`)
    }
  })

  it('stages literal instructions through the main form spec, retries rejection, discards and clears', async () => {
    const { exports, editors, reactStub, reactEffects } = await loadPage()
    const controller = new exports.WeirCardController({}, { settingsBus: { notify() {} }, fetchEnv: () => ({}) })
    const { form } = controller
    const key = 'orchestratorInstructions'
    const spec = form.specs.find(s => s.field === key)
    const descriptor = exports.FIELDS.find(d => d.field === key)
    const body = '    先列证据\n\n  - `{{model}}` {{unknown_variable}} <b>  \n'
    expect(exports.resolveEffectiveValue(descriptor, { text: body })).toBe(body)
    expect(exports.resolveEffectiveValue(descriptor, { text: '  \n' }, body)).toBeUndefined()
    expect(spec.parse(body)).toEqual({ kind: 'set', value: body })
    expect(spec.parse('')).toEqual({ kind: 'clear' })
    expect(spec.parse(' \t\n')).toEqual({ kind: 'clear' })
    // Only the host storage boundary is simulated; use the registered spec on both paths.
    let saved, draft
    let reject = true
    let writable = true
    const writes = []
    const edit = (field, text) => { expect(field).toBe(key); draft = text }
    const discard = () => { draft = undefined }
    form.actions = () => ({ edit, discard, resetField: field => edit(field, '') })
    form.field = name => name === key ? { text: draft ?? spec.format(saved), overridden: saved !== undefined } : { text: '' }
    form.plan = () => {
      if (draft === undefined || draft === spec.format(saved)) return []
      return [{ field: key, op: spec.parse(draft) }]
    }
    form.shell = () => ({ available: true, writable, invalid: false, saving: false, dirty: form.plan().length > 0, failed: writes.length > 0 && reject })
    form.save = async () => {
      const [{ op }] = form.plan()
      writes.push(op)
      if (!reject) { saved = op.value; discard() }
    }
    const render = () => renderForm(renderCard(exports, editors, controller.projection(), controller.inject()), reactStub)
    const input = () => findAll(render(), n => n.__type === 'textarea')[0]
    const change = value => input().onChange({ target: { value } })
    const save = () => findAll(saveBarsOf(render())[0], n => n.variant === 'primary')[0]
    const reset = () => findAll(render(), n => n.__type === 'button' && n.children === 'reset')[0]
    const toggle = () => findAll(render(), n => n['aria-controls'] === 'weir-settings-group-instructions')[0]
    toggle().onClick()
    change('    ')
    expect(input().value).toBe('    ')
    change(body)
    toggle().onClick()
    expect(input()).toBeUndefined()
    expect(save().disabled).toBe(false)
    toggle().onClick()
    expect(input().value).toBe(body)
    expect(controller.projection().pendingCount).toBe(1)
    expect(writes).toEqual([])
    await save().onClick()
    expect(saved).toBeUndefined()
    expect(input().value).toBe(body)
    expect(findAll(render(), n => n.role === 'status' && n.children === 'saveFailed')).toHaveLength(1)
    expect(save().disabled).toBe(false)
    reject = false
    await save().onClick()
    expect(saved).toBe(body)
    expect(input().value).toBe(body)
    expect(controller.restartReminder).toBe(null)
    change('other')
    change(body)
    expect(saveBarsOf(render())).toHaveLength(0)
    change('other')
    findAll(render(), n => n.children === 'discardChanges')[0].onClick()
    expect(input().value).toBe(body)
    change('leaving')
    unmountEffect(reactEffects).cleanup()
    reactStub.reset()
    writable = false
    expect(input()).toBeUndefined()
    expect(reset()).toBeUndefined()
    expect(JSON.stringify(findAll(render(), n => n['data-group'] === 'instructions'))).not.toContain('先列证据')
    expect(toggle()['aria-expanded']).toBe(false)
    toggle().onClick()
    expect(input().value).toBe(body)
    expect(input().autoFocus).toBe(false)
    expect(input().disabled).toBe(true)
    expect(reset().disabled).toBe(true)
    writable = true
    reset().onClick()
    expect(input().value).toBe('')
    expect(saved).toBe(body)
    await save().onClick()
    expect(saved).toBeUndefined()
    expect(writes).toEqual([{ kind: 'set', value: body }, { kind: 'set', value: body }, { kind: 'clear' }])
    expect(controller.restartReminder).toBe(null)
    controller.dispose()
  })

  it('names only restart keys when instructions land alongside them', async () => {
    const { exports } = await loadPage()
    const controller = new exports.WeirCardController({}, { settingsBus: { notify() {} }, fetchEnv: () => ({}) })
    controller.form.planItems = ['orchestratorInstructions', 'todoEnabled'].map(field => ({ field, op: { op: 'set' } }))
    await controller.inject().save()
    expect(controller.restartReminder).toEqual(['todoEnabled'])
    controller.dispose()
  })

  it('routing save keeps the rejected draft and unrelated fields available for retry, but blocks read-only persistence', async () => {
    const { exports, editors, reactStub } = await loadPage()
    const controller = new exports.WeirCardController({}, { settingsBus: { notify() {} }, fetchEnv: () => new Promise(() => {}) }, 'routing')
    const draft = '{"finder":[{"provider":"p","model":"fast"}]}'
    const form = controller.form
    form.shellState = shellState({ dirty: true })
    form.field = name => ({ text: name === 'delegateAgentChains' ? draft : name === 'supervisionMaxRetries' ? '7' : '' })
    form.planItems = [{ field: 'delegateAgentChains', op: { op: 'set', path: ['delegateAgentChains'], value: draft } }]
    let saves = 0
    form.save = async () => { saves++; form.shellState.failed = true }
    const render = () => renderForm(renderCard(exports, editors, controller.projection(), { page: 'routing', ...controller.inject() }), reactStub)
    const save = tree => findAll(saveBarsOf(tree)[0], n => n.variant === 'primary')[0]
    const tree = render()
    expect(saves).toBe(0)
    await save(tree).onClick()
    expect(saves).toBe(1)
    const failed = render()
    expect(findAll(failed, n => n.role === 'status' && n.children === 'saveFailed')).toHaveLength(1)
    expect(findAll(failed, n => n.__type === editors.ChainEditorField).map(n => n.text)).toEqual(['', draft])
    expect(findAll(failed, n => n.__type === editors.DisabledCategoriesEditorField)).toHaveLength(1)
    expect(findAll(failed, n => n['data-group'] === 'routingSupervision')).toHaveLength(1)
    expect(save(failed).disabled).toBe(false)
    form.shellState.writable = false
    expect(save(render()).disabled).toBe(true)
    controller.dispose()
  })

  it('save flow: a routing-page save never raises the restart reminder', async () => {
    // The routing page has no restart-required fields: every landed save is
    // live, and the reminder code path (shared with the main page) finds no
    // restart field among the touched ones.
    const { exports } = await loadPage()
    const notifications = []
    const settingsBus = { subscribe: () => () => {}, notify: () => notifications.push('bump') }
    const controller = new exports.WeirCardController({ ns: 'weir-settings' }, { settingsBus, fetchEnv: () => new Promise(() => {}) }, 'routing')
    const face = controller.inject()
    controller.form.planItems = [
      { field: 'supervisionMaxRetries', op: { op: 'set', path: ['supervisionMaxRetries'], value: 7 } },
      { field: 'delegateCategoryChains', op: { op: 'set', path: ['delegateCategoryChains'], value: '{}' } },
    ]
    await face.save()
    expect(notifications).toEqual(['bump'])
    expect(controller.restartReminder).toBe(null)
    expect(controller.projection().restartReminder).toBe(null)
    expect(controller.form.publishCount).toBe(1)
    controller.dispose()
  })

  it('pins the curated agent lane names to the server registry (rename drift guard)', async () => {
    const { exports } = await loadPage()
    // The client keeps the curated agent names in ONE exported constant; the
    // server registry (src/delegate/agents.js) is the authority. A rename on
    // either side turns this red instead of drifting the settings page.
    expect(exports.CURATED_AGENT_NAMES).toEqual(Object.keys(CURATED_AGENTS))
  })

  it('pins the category names to the server registry (registry drift guard)', async () => {
    const { exports } = await loadPage()
    // The client keeps the delegation category names in ONE exported constant;
    // the server registry (src/delegate/categories.js) is the authority. A
    // registry change on either side turns this red instead of drifting the
    // disabled-categories editor rows.
    expect(exports.CATEGORY_NAMES).toEqual(Object.keys(DEFAULT_CATEGORIES))
  })

  it('pins the restart-required field list to the server schema (drift guard)', async () => {
    const { exports } = await loadPage()
    // The client keeps the restart-required keys in ONE exported constant —
    // the same list driving both the post-save modal and the always-on
    // inline tag; the server schema (RESTART_KEYS, derived from the FIELDS
    // restart markers in src/settings/sections.js) is the authority.
    expect(exports.RESTART_FIELDS).toEqual([...RESTART_KEYS])
  })

  it('resolves a label and a hint for every field on all pages in both dictionaries — never the raw key, no orphans', async () => {
    const { exports } = await loadPage()
    const { exports: chainModel } = await loadClientChunk('lib/client.chain-model.js')
    const dicts = await loadDictionaries()
    // The locale service falls back to the KEY itself (lookup(...) ?? key), so
    // a missing entry renders the raw camelCase key to the user — the exact
    // gap that shipped delegateAgentChains / delegateDisabledCategories
    // invisibly. Assert the RESOLVED text exists and differs from the key.
    const expectResolved = (dict, key) => {
      expect(typeof dict[key]).toBe('string')
      expect(dict[key].length).toBeGreaterThan(0)
      expect(dict[key]).not.toBe(key)
    }
    for (const locale of ['en', 'zh']) {
      const dict = dicts[locale]
      // every field on all pages (the chunk FIELDS partition into main,
      // routing and taste groups) resolves its label, hint, and enum options
      expect(exports.fieldsForPage('main').length + exports.fieldsForPage('routing').length + exports.fieldsForPage('taste').length).toBe(exports.FIELDS.length)
      for (const descriptor of exports.FIELDS) {
        expectResolved(dict, descriptor.field)
        expectResolved(dict, `${descriptor.field}Hint`)
        // every enum row resolves the option labels its control renders
        // (segmented control or, for display: "select" rows, the dropdown)
        for (const value of descriptor.values ?? []) {
          expectResolved(dict, `${descriptor.field}Option${value.charAt(0).toUpperCase()}${value.slice(1)}`)
        }
      }
      // every chain-editor lane (categories + curated agents) has a human label
      const laneKeys = [
        ...chainModel.CHAIN_CATEGORIES.map((name) => `chainCategory_${name}`),
        ...exports.CURATED_AGENT_NAMES.map((name) => `chainAgent_${name}`),
      ]
      for (const key of laneKeys) {
        expectResolved(dict, key)
        expectResolved(dict, `${key}_desc`)
      }
      // the restart reminder banner's own keys resolve too, plus the
      // always-on inline restart tag's key
      for (const key of ['restartReminderTitle', 'restartReminderBody', 'restartReminderDismiss', 'restartRequired']) {
        expectResolved(dict, key)
      }
      // the floating save bar's own keys resolve too (pendingChanges keeps
      // its {n} placeholder for the locale's vars-object interpolation)
      for (const key of ['pendingChanges', 'discardChanges']) {
        expectResolved(dict, key)
      }
      expect(dict.pendingChanges).toContain('{n}')
      // the disabled-categories editor's own panel keys resolve too
      for (const key of ['disabledCategoriesCount', 'disabledCategoriesPanelHint', 'disabledCategoriesInvalid']) {
        expectResolved(dict, key)
      }
      // the LSP manager's malformed-JSON hint resolves too (the folded
      // lspServers row's error state)
      for (const key of ['lspManagerInvalidJson']) {
        expectResolved(dict, key)
      }
      // both pages' section descriptions resolve (the section TITLES —
      // title/routingTitle — stayed in the entry's sync registration, pinned
      // in test/client.test.js)
      for (const key of ['description', 'routingDescription', 'tasteDescription', 'tasteAdvancedHint']) {
        expectResolved(dict, key)
      }
      // every group on all pages has its translated card title, and no
      // departed group (delegate, blackboard) leaves an orphan label behind
      const groupLabelKeys = exports.GROUPS.map((group) => `group${group.id.charAt(0).toUpperCase()}${group.id.slice(1)}`)
      expect(groupLabelKeys).toHaveLength(14)
      for (const key of groupLabelKeys) expectResolved(dict, key)
      expect(Object.keys(dict).filter((key) => key.startsWith('group')).sort()).toEqual([...groupLabelKeys].sort())
      // no orphans: the config-face-only keys (server-declared page:false)
      // left the page, so their label/hint rows left the dictionaries too
      for (const key of CONFIG_FACE_ONLY_KEYS) {
        expect(Object.hasOwn(dict, key), `${locale} must not keep an orphan label for ${key}`).toBe(false)
        expect(Object.hasOwn(dict, `${key}Hint`), `${locale} must not keep an orphan hint for ${key}`).toBe(false)
      }
    }
    // the two dictionaries stay key-identical: an entry added to only one
    // side (the exact class of slip the save-bar keys would have been)
    // turns this red
    expect(Object.keys(dicts.zh).sort()).toEqual(Object.keys(dicts.en).sort())
  })
})
