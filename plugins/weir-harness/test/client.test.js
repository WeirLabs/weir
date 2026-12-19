import { describe, expect, it } from './helpers.js'
import { readdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { loadClientChunk } from './helpers/load-client-chunk.js'

/**
 * Entry composition-root test for the browser half (lib/client.js, authored
 * in the build-output `window.__ModuleLoader__.load` format). One scaffold
 * executes the entry under Node with a stubbed loader, stub baseline
 * requires, and sentinel chunk modules behind require.async, then drives the
 * factory and apply against fake cordis/browser services to prove: the
 * synchronous apply contract (dictionaries + slot wrappers, no chunk needed),
 * the require.async specifier sequence per surface, the loading/error/
 * arrived wrapper states, the settingsBus prop threading, and the S17
 * remote.session laziness. Feature-level assertions live in the per-chunk
 * test files (client-*.test.js via test/helpers/load-client-chunk.js).
 */

describe('weir settings client half', () => {
  // Entry composition scaffold: hook-state-preserving react stub, jsx marker
  // factory, sentinel chunk modules behind require.async, and a fake cordis
  // ctx whose remote.session getter counts dereferences (S17 laziness pin).
  // Hook-state-preserving react stub shared by the entry scaffold and the
  // real-chunk panel tests below.
  function makeReactStub() {
    const reactState = []
    let hookCursor = 0
    return {
      reset() {
        reactState.length = 0
      },
      begin() {
        hookCursor = 0
      },
      useState(initial) {
        const at = hookCursor++
        if (!(at in reactState)) reactState[at] = [initial, (next) => {
          reactState[at][0] = typeof next === 'function' ? next(reactState[at][0]) : next
        }]
        return reactState[at]
      },
      useEffect(fn) {
        const at = hookCursor++
        if (!(at in reactState)) reactState[at] = { cleanup: fn() }
        return undefined
      },
      useRef: (initial) => ({ current: initial }),
      useCallback: fn => fn,
      useSyncExternalStore: (_subscribe, read) => read(),
      useMemo: make => make(),
      Component: class {
        constructor(props) {
          this.props = props
          this.state = undefined
        }
      },
    }
  }
  async function loadEntry({ realPicker = false } = {}) {
    const loaded = []
    // The entry's own listeners (window focus) are driven from the tests.
    const windowListeners = new Map()
    globalThis.window = {
      __ModuleLoader__: {
        load: (definition) => loaded.push(definition),
      },
      addEventListener: (event, listener) => {
        if (!windowListeners.has(event)) windowListeners.set(event, new Set())
        windowListeners.get(event).add(listener)
      },
      removeEventListener: (event, listener) => { windowListeners.get(event)?.delete(listener) },
    }
    await import(`../lib/client.js?composition=${Math.random()}`)

    const reactStub = makeReactStub()
    // baseline requires: the entry's sync require face (react/jsx-runtime plus
    // the pre-split regions still in the file until the final slim-down)
    const requireStub = (name) => {
      if (name === 'react') return reactStub
      if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ __type: type, ...(props ?? {}) }), jsxs: (type, props) => ({ __type: type, ...(props ?? {}) }) }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`unexpected require ${name}`)
    }
    // sentinel chunk modules behind require.async
    const asyncCalls = []
    const notifyWebStarts = []
    const notifyWebStops = []
    const controllerConstructed = []
    const sentinelSnapshot = { marker: 'snapshot' }
    // Marker data faces: the dictionary migration pins assert these arrive as
    // one merged "settings.weir.page" registration (never as duplicate pairs).
    const markerDict = (name) => ({ en: { [`pageSentinel.${name}`]: `${name} en` }, zh: { [`pageSentinel.${name}`]: `${name} zh` } })
    const settingsPageChunk = {
      WeirCardController: class {
        constructor(scope, deps, page) {
          this.scope = scope
          this.deps = deps
          this.page = page
          this.store = { getSnapshot: () => sentinelSnapshot, subscribe: () => () => {} }
          controllerConstructed.push(this)
        }
        inject() {
          return { hooks: { weirSettingsCard: this.store }, edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} }
        }
        dispose() {
          this.disposed = true
        }
      },
      WeirCard: (props) => ({ __card: props }),
      WeirSection: (props) => ({ __section: props }),
      dictionaries: markerDict('settingsPage'),
    }
    const chainEditorChunk = { ChainEditorField: (props) => ({ __chainEditor: props }), TasteChainEditorField: (props) => ({ __tasteChainEditor: props }) }
    const robashEditorChunk = { RobashListEditorField: (props) => ({ __robashEditor: props }) }
    const disabledCategoriesEditorChunk = { DisabledCategoriesEditorField: (props) => ({ __disabledCategoriesEditor: props }) }
    const lspPanelChunk = { LspManagerField: (props) => ({ __lspPanel: props }) }
    const modelPickerChunk = { ModelPickerField: (props) => ({ __picker: props }), ModelPickerBoundary: (props) => ({ __pickerBoundary: props }) }
    const chainModelChunk = { marker: 'chain-model', dictionaries: markerDict('chain') }
    const robashModelChunk = { marker: 'robash-model', dictionaries: markerDict('robash') }
    const lspModelChunk = { marker: 'lsp-model', dictionaries: markerDict('lsp') }
    const notifyPermissionsChunk = { NotifyPermissionsField: (props) => ({ __notifyPermissions: props }), dictionaries: markerDict('notifyPermissions') }
    // The file-lease ownership badge (edit-lock rebuild D13): a read-only
    // composer entry, pulled lazily like every other feature chunk.
    const fileLeaseBadgeChunk = { FileLeaseBadge: (props) => ({ __fileLeaseBadge: props }), dictionaries: markerDict('fileLeaseBadge') }
    const notifyWebChunk = { startWebDelivery: (env) => { notifyWebStarts.push(env); return { stop: () => notifyWebStops.push(1) } } }
    const lspToggleChunk = { LspToggle: (props) => ({ __toggle: props }) }
    const hashEditViewChunk = { HashEditRow: (props) => ({ __row: props }) }
    const hashEditModelChunk = { HASH_EDIT_TOOL: 'hash_edit', marker: 'hash-edit-model' }
    const worktreeViewChunk = {
      WorktreeRowMarker: (props) => ({ __worktreeMarker: props }),
      LaneSummary: () => null,
      LanesPanel: (props) => ({ __worktreePanel: props }),
      WorktreeToolRow: (props) => ({ __worktreeTool: props }),
    }
    const worktreeModelChunk = { WORKTREE_PROJECTION_KEY: 'weirWorktree', marker: 'worktree-model' }
    const fileLeaseToolViewChunk = { FileLeaseToolRow: (props) => ({ __leaseToolRow: props }), dictionaries: markerDict('fileLeaseTools') }
    const fileLeaseToolModelChunk = { marker: 'file-lease-tool-model' }
    const presetChunk = { CapabilityPresetsView: () => null }
    const capabilityBadgeChunk = { CapabilityBadge: (props) => ({ __badge: props }) }
    const capabilityModelChunk = { marker: 'capability-model', dictionaries: { en: { 'capability.sentinel': 'cap en' }, zh: { 'capability.sentinel': 'cap zh' } } }
    const capabilityManagerChunk = { CapabilityManagerPanel: (props) => ({ __capabilityPanel: props }) }
    const mcpManagerChunk = { McpManagerView: () => null, McpManagerBoundary: () => null }
    const blackboardModelChunk = { marker: 'blackboard-model', dictionaries: { en: { 'blackboard.sentinel': 'board en' }, zh: { 'blackboard.sentinel': 'board zh' } } }
    const blackboardPanelChunk = { BlackboardPanel: (props) => ({ __blackboardPanel: props }) }
    const weirUiChunk = { WeirStyles: () => null }
    const statusViewChunk = {
      createStatusReader: options => options,
      createSidebarReader: options => options,
      SessionSurface: () => null,
      WeirSidebarRowTrailing: () => null,
      WeirSidebarRowHover: () => null,
    }
    const entryWindow = globalThis.window
    const { exports: tasteModelChunk } = await loadClientChunk('lib/client.taste-model.js')
    const { exports: modeModelChunk } = await loadClientChunk('lib/client.mode-model.js')
    const { exports: maskingModelChunk } = await loadClientChunk('lib/client.masking-model.js')
    const maskingViewChunk = {
      WeirMaskingTimelineRow: () => null,
      WeirRereadObservationToolView: () => null,
      createMaskingRunCoordinator: modelProps => ({ ...modelProps, dispose() { this.disposed = true } }),
    }
    globalThis.window = entryWindow
    const tastePageChunk = { TastePage: (props) => ({ __tastePage: props }) }
    const chunkModules = {
      './client.capability-presets.js': presetChunk,
      './client.capability-badge.js': capabilityBadgeChunk,
      './client.capability-model.js': capabilityModelChunk,
      './client.capability-manager.js': capabilityManagerChunk,
      './client.mcp-manager.js': mcpManagerChunk,
      './client.blackboard-model.js': blackboardModelChunk,
      './client.blackboard-panel.js': blackboardPanelChunk,
      './client.settings-page.js': settingsPageChunk,
      './client.model-picker.js': { createModelPicker: () => modelPickerChunk },
      './client.chain-editor.js': chainEditorChunk,
      './client.robash-editor.js': robashEditorChunk,
      './client.disabled-categories-editor.js': disabledCategoriesEditorChunk,
      './client.lsp-panel.js': lspPanelChunk,
      './client.chain-model.js': chainModelChunk,
      './client.robash-model.js': robashModelChunk,
      './client.lsp-model.js': lspModelChunk,
      './client.notify-permissions.js': notifyPermissionsChunk,
      './client.file-lease-badge.js': fileLeaseBadgeChunk,
      './client.notify-web.js': notifyWebChunk,
      './client.lsp-toggle.js': lspToggleChunk,
      './client.hash-edit-view.js': hashEditViewChunk,
      './client.hash-edit-model.js': hashEditModelChunk,
      './client.worktree-view.js': worktreeViewChunk,
      './client.worktree-model.js': worktreeModelChunk,
      './client.status-view.js': statusViewChunk,
      './client.status-model.js': { dictionaries: markerDict('status') },
      './client.masking-model.js': maskingModelChunk,
      './client.masking-view.js': maskingViewChunk,
      './client.file-lease-tool-view.js': fileLeaseToolViewChunk,
      './client.file-lease-tool-model.js': fileLeaseToolModelChunk,
      './client.weir-ui.js': weirUiChunk,
      './client.taste-model.js': tasteModelChunk,
      './client.taste-page.js': tastePageChunk,
      './client.mode-model.js': modeModelChunk,
      './client.mode-switcher.js': { ModeSwitcher: () => null },
      './client.mode-studio.js': { ModeStudio: () => null, dictionaries: markerDict('modeStudio') },
    }
    if (realPicker) {
      const { exports: ui } = await loadClientChunk('lib/client.weir-ui.js', requireStub)
      chunkModules['./client.weir-ui.js'] = ui
      const { exports: picker } = await loadClientChunk('lib/client.model-picker.js', requireStub)
      chunkModules['./client.model-picker.js'] = picker
    }
    let asyncFailure = null
    // Per-spec failures: the picker chunk must be failable on its own, without
    // taking the settings chunks down with it (the isolation this design buys).
    const chunkFailures = new Map()
    requireStub.async = (spec) => {
      asyncCalls.push(spec)
      if (asyncFailure) return Promise.reject(asyncFailure)
      if (chunkFailures.has(spec)) return Promise.reject(chunkFailures.get(spec))
      const module = chunkModules[spec]
      if (!module) return Promise.reject(new Error(`unexpected chunk ${spec}`))
      return Promise.resolve(module)
    }
    return {
      surface: loaded[0].factory(requireStub),
      reactStub,
      asyncCalls,
      notifyWebStarts,
      notifyWebStops,
      controllerConstructed,
      sentinelSnapshot,
      dispatchWindowEvent: (event) => { for (const listener of [...(windowListeners.get(event) ?? [])]) listener() },
      settingsPageChunk,
      modelPickerChunk,
      chainEditorChunk,
      disabledCategoriesEditorChunk,
      chainModelChunk,
      lspToggleChunk,
      hashEditViewChunk,
      hashEditModelChunk,
      worktreeViewChunk,
      worktreeModelChunk,
      statusViewChunk,
      fileLeaseToolViewChunk,
      fileLeaseToolModelChunk,
      presetChunk,
      setAsyncFailure: (error) => {
        asyncFailure = error
      },
      failChunk: (spec, error) => {
        if (error === undefined) chunkFailures.delete(spec)
        else chunkFailures.set(spec, error)
      },
    }
  }

  function makeCtx() {
    const effects = []
    const effectCleanups = new Map()
    const localeRegistrations = []
    const whileServedCalls = []
    const slotInjects = []
    const slotRegistrations = []
    const scope = { ns: 'weir-settings' }
    let sessionAccesses = 0
    const executed = []
    const rpcCalls = []
    // The capability read channel (silent-capability-reads): raw gateway calls
    // over the shared connection — rpc.call('/api', 'weirCapabilities/<m>',
    // { args }) answered with a RemoteResult envelope. The fake records every
    // call and answers with sentinel envelopes; tests override rpcCallBehavior
    // to simulate failures.
    const connection = {
      rpc: {
        call: async (channel, endpoint, payload, signal) => {
          rpcCalls.push({ channel, endpoint, payload })
          if (connection.rpcBehavior) return connection.rpcBehavior(channel, endpoint, payload, signal)
          const method = endpoint.split('/')[1]
          if (method === 'receipt') return { ok: true, value: { status: 'applied', revision: 1, effective: { skills: [], mcpServers: [] }, warnings: [], sid: payload?.args?.sessionId } }
          if (method === 'list') return { ok: true, value: { skills: [], mcpServers: [] } }
          if (method === 'conditions') return { ok: true, value: { conditions: [] } }
          if (method === 'presets') return { ok: true, value: { presets: [], workspaceKey: 'ws-test' } }
          if (method === 'defaultGet') return { ok: true, value: { status: 'ok', revision: 1, cleared: false, snapshot: null, workspaceKey: 'ws-test' } }
          return { ok: false, error: { code: 'gateway/unknown', message: 'unknown endpoint' } }
        },
      },
    }
    const eventSubscriptions = []
    const conversationDefinitions = []
    const remote = {
      $on: (event, listener) => {
        const subscription = { event, listener }
        eventSubscriptions.push(subscription)
        return () => { eventSubscriptions.splice(eventSubscriptions.indexOf(subscription), 1) }
      },
      commands: {
        execute: async (sessionId, input, args) => {
          executed.push({ sessionId, input, args })
          if (input === '/lsp on') return { ok: true, value: { kind: 'success' } }
          return { ok: false, error: { message: 'boom', code: 'X' } }
        },
        list: async () => ({ ok: true, value: [{ name: 'lsp' }, { name: 'plan' }] }),
      },
    }
    Object.defineProperty(remote, 'session', {
      get: () => {
        sessionAccesses += 1
        return { projections: async ({ sessionId }) => ({ ok: true, value: sessionId === 'on-session' ? { weirLsp: { enabled: true } } : null }) }
      },
    })
    const ctx = {
      locale: {
        bind: () => (key) => key,
        register: (ns, dicts) => localeRegistrations.push({ ns, dicts }),
      },
      effect: (fn, label) => {
        effects.push(fn)
        const dispose = fn() // cordis effects run their setup synchronously at registration
        if (typeof dispose === 'function') effectCleanups.set(label, dispose)
        return () => {}
      },
      configForms: {
        get: () => scope,
        whileServed: (namespaces, register) => {
          whileServedCalls.push({ namespaces, register })
          return () => {}
        },
      },
      get: (name) => (name === 'connection' ? connection : undefined),
      remote,
      layout: { selectPanel: () => {}, panelInfo: { subscribe: () => () => {} } },
      uiConversation: { events: { register: definition => { conversationDefinitions.push(definition); return () => {} } } },
      slots: {
        inject: (name, fn) => {
          slotInjects.push({ name, fn })
          return () => {}
        },
        register: (definition, component) => {
          slotRegistrations.push({ definition, component })
          return () => {}
        },
      },
    }
    return { ctx, effects, effectCleanups, localeRegistrations, whileServedCalls, slotInjects, slotRegistrations, scope, executed, rpcCalls, connection, eventSubscriptions, conversationDefinitions, sessionAccesses: () => sessionAccesses }
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  // apply starts web notification delivery, which requests its own chunk.
  const NOTIFY_WEB_SPEC = './client.notify-web.js'
  const MODEL_PICKER_SPEC = './client.model-picker.js'
  const SETTINGS_CHUNK_SPECS = [
    './client.settings-page.js',
    './client.chain-editor.js',
    './client.robash-editor.js',
    './client.disabled-categories-editor.js',
    './client.lsp-panel.js',
    './client.chain-model.js',
    './client.robash-model.js',
    './client.lsp-model.js',
    './client.notify-permissions.js',
    './client.taste-model.js',
  ]

  it('loads, exposes the plugin surface, and registers the page chain', async () => {
    const { surface, reactStub } = await loadEntry()

    expect(surface.inject).toEqual(['slots', 'locale', 'configForms', 'remote', 'remote.session', 'remote.models', 'remote.commands', 'connection', 'layout', 'uiConversation'])
    expect(surface.NS).toBe('settings.weir')
    // the test-only export grab-bag is gone — only the host contract remains
    expect(surface.chainEditor).toBeUndefined()
    expect(surface.lspManager).toBeUndefined()
    expect(surface.robashEditor).toBeUndefined()
    expect(surface.disabledCategoriesEditor).toBeUndefined()
    expect(surface.hashEditView).toBeUndefined()

    // apply: the synchronously rendered dictionaries register first, then the
    // slot registration chain — no chunk request needed for apply itself (S18)
    const { ctx, localeRegistrations, whileServedCalls, slotInjects, slotRegistrations, conversationDefinitions, sessionAccesses } = makeCtx()
    surface.apply(ctx)

    // Exactly one apply-time registration: NS carries only the strings that
    // apply-time-registered synchronous faces read (tab titles, guide copy,
    // pill labels, loading states); feature dictionaries arrive with their
    // chunks (the arrival registrations are pinned further down and in the
    // dedup pin below).
    expect(localeRegistrations).toHaveLength(1)
    expect(localeRegistrations[0].ns).toBe('settings.weir')
    expect(localeRegistrations[0].dicts.en.title).toBe('Weir')
    expect(localeRegistrations[0].dicts.zh.title).toBe('Weir')
    // the third settings page carries its own navigation label
    // the chunk arrival states carry dictionary entries (templates in English)
    expect(localeRegistrations[0].dicts.en.loading).toBe('Loading Weir settings…')
    expect(localeRegistrations[0].dicts.en.loadFailed).toBe('Weir settings could not be loaded:')
    expect(localeRegistrations[0].dicts.zh.loading).toBe('正在加载 Weir 设置…')
    expect(localeRegistrations[0].dicts.zh.loadFailed).toBe('Weir 设置加载失败：')
    // the tab titles / guide copy and the pre-arrival hash_edit fallback stay sync
    for (const key of ['worktreeTabLabel', 'capabilityTabLabel', 'blackboardTabLabel', 'hashEditInput', 'hashEditOutput']) {
      expect(typeof localeRegistrations[0].dicts.en[key], `en.${key} stays in NS`).toBe('string')
      expect(typeof localeRegistrations[0].dicts.zh[key], `zh.${key} stays in NS`).toBe('string')
    }
    // Migrated (not deleted): the settings switch labels now live in the chunk
    // data faces and register on arrival. The eight editLock* settings keys —
    // and the copy only their three rows used — left with the Edit Lock
    // mechanism (edit-lock-rebuild task 4.4).
    const chunkRequire = (name) => {
      if (name === 'react') return { Component: class {} }
      if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ __type: type, ...(props ?? {}) }), jsxs: (type, props) => ({ __type: type, ...(props ?? {}) }) }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`unexpected require ${name}`)
    }
    const { exports: realSettingsPage } = await loadClientChunk('lib/client.settings-page.js', chunkRequire)
    expect(realSettingsPage.dictionaries.en.worktreeEnabled).toBe('Worktree lanes')
    expect(realSettingsPage.dictionaries.zh.worktreeEnabled).toBe('Worktree 车道')
    for (const key of ['editLockEnabled', 'editLockEnabledHint', 'editLockOptOutWarning', 'editLockAutoResume', 'editLockAutoResumeHint', 'editLockStaleSweep', 'editLockStaleSweepHint']) {
      expect(realSettingsPage.dictionaries.en[key], `en.${key} must be retired copy`).toBe(undefined)
      expect(realSettingsPage.dictionaries.zh[key], `zh.${key} must be retired copy`).toBe(undefined)
    }
    // The file-lease badge carries the whole ownership surface's strings, and
    // the entry renders none of them before the chunk arrives: every key it
    // reads is a data-face key, in both locales.
    const { exports: realFileLeaseBadge } = await loadClientChunk('lib/client.file-lease-badge.js', chunkRequire)
    for (const key of ['fileLeaseLabel', 'fileLeaseLoading', 'fileLeaseStale', 'fileLeaseUnknown', 'fileLeaseState_holding', 'fileLeaseState_degraded', 'fileLeaseMine', 'fileLeaseOthers', 'fileLeaseEmpty', 'fileLeaseDegradedHint', 'fileLeaseRetainedFor']) {
      expect(typeof realFileLeaseBadge.dictionaries.en[key], `en.${key} in the file-lease slice`).toBe('string')
      expect(typeof realFileLeaseBadge.dictionaries.zh[key], `zh.${key} in the file-lease slice`).toBe('string')
    }
    expect(whileServedCalls).toHaveLength(1)
    expect(whileServedCalls[0].namespaces).toEqual(['weir-settings'])

    // drive the whileServed registration: the composer toggle and the hash_edit
    // toolview registered at apply, then the two pages' slot injects (main +
    // model routing)
    whileServedCalls[0].register(new Set(['weir-settings']))
    expect(slotInjects.map((inject) => inject.name)).toEqual([
      'conversation.input.right', 'tool.call.toolview', 'sidebar.session.row.leading',
      'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview',
      // the session capability Badge (12.1): order 95, apply-level registration
      'conversation.input.right',
      // the seven read-only edit-lock conversation cards (edit-lock-tool-cards D2)
      'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview', 'tool.call.toolview',
      'conversation.composer.dock', 'conversation.chat.node', 'sidebar.panellist', 'main',
      'conversation.input.left', 'settings.section',
      'conversation.chat.node', 'tool.call.toolview',
      'conversation.session.panel.section',
      'conversation.composer.dock', 'conversation.session.header.utilities', 'sidebar.session.row.trailing', 'sidebar.session.row.hover',
      'settings.section', 'settings.weir.item',
      // the model-routing page: its own section + item slot registrations
      'settings.section', 'settings.weir-routing.item',
      'settings.section', 'settings.weir-taste.item',
    ])
    expect(conversationDefinitions).toHaveLength(2)
    const tasteDefinition = conversationDefinitions.find(def => def.kind === 'weir-taste-card')
    const askCall = { type: 'tool/call', seq: 50, data: { name: 'ask_user_question', callId: 'call-t', arguments: JSON.stringify({ questions: [{ id: 'q', question: 'Choose' }] }) } }
    expect(tasteDefinition.match(askCall)).toEqual({ id: 'call-t', role: 'start' })
    const tasteState = tasteDefinition.start(null, { event: askCall })
    const tasteNode = tasteDefinition.buildViewNode({ key: 'taste-node', id: 'call-t', state: tasteState, start: { location: { kind: 'unresolved' } } })
    expect(tasteNode).toMatchObject({ kind: 'weir-taste-card', groupTree: 'turn', visibility: 'visible', anchorSeq: 50 })
    expect(tasteNode.data).toEqual({ callId: 'call-t', questions: [{ id: 'q', question: 'Choose' }] })
    const result = { type: 'tool/result', seq: 51, data: { message: { source: { callId: 'call-t' } } } }
    expect(tasteDefinition.match(result)).toEqual({ id: 'call-t', role: 'update' })
    const settled = tasteDefinition.buildViewNode({ key: tasteNode.key, id: tasteNode.id, state: tasteDefinition.update({ state: tasteState }, { event: result }) })
    expect(settled).toMatchObject({ key: tasteNode.key, id: tasteNode.id, groupTree: 'turn', visibility: 'visible', anchorSeq: 51, data: { ...tasteNode.data, settledSeq: 51 } })
    expect(tasteDefinition.match({ ...askCall, data: { ...askCall.data, name: 'bash' } })).toBe(null)
    // the per-session LSP toggle in the conversation composer bar slot
    slotInjects[0].fn()
    expect(slotRegistrations).toHaveLength(1)
    expect(slotRegistrations[0].definition.name).toBe('conversation.input.right')
    expect(slotRegistrations[0].definition.id).toBe('weir-lsp-toggle')
    expect(slotRegistrations[0].definition.order).toBe(100)

    // the keyed hash_edit conversation view registration
    slotInjects[1].fn()
    expect(slotRegistrations).toHaveLength(2)
    const { definition: toolviewDef, component: toolviewComponent } = slotRegistrations[1]
    expect(toolviewDef.name).toBe('tool.call.toolview')
    expect(toolviewDef.key).toBe('hash_edit')
    expect(toolviewDef.locale).toBe('settings.weir')
    expect(typeof toolviewComponent).toBe('function')

    for (const index of [2, 3, 4, 5, 6, 7, 8, 9]) slotInjects[index].fn()
    const marker = slotRegistrations.find((registration) => registration.definition.id === 'weir-worktree-marker')
    expect(marker.definition.name).toBe('sidebar.session.row.leading')
    expect(marker.definition.inject('s1')).toEqual({ sessionId: 's1' })
    const laneToolViews = slotRegistrations.filter(({ definition }) => definition.name === 'tool.call.toolview' && definition.key.startsWith('worktree_'))
    expect(laneToolViews.map((registration) => registration.definition.key).sort()).toEqual([
      'worktree_abandon', 'worktree_check', 'worktree_cleanup', 'worktree_land', 'worktree_open', 'worktree_scope', 'worktree_watch',
    ])

    // the edit-lock conversation cards: one keyed tool view per edit_lock_*
    // tool (indices 14..20), registered literally under the entry namespace
    for (const index of [11, 12, 13, 14, 15, 16, 17]) slotInjects[index].fn()
    const leaseToolViews = slotRegistrations.filter((registration) => registration.definition.name === 'tool.call.toolview' && registration.definition.key.startsWith('edit_lock_'))
    expect(leaseToolViews.map((registration) => registration.definition.key)).toEqual([
      'edit_lock_acquire', 'edit_lock_release', 'edit_lock_hold', 'edit_lock_status', 'edit_lock_try_steal', 'edit_lock_reply', 'edit_lock_watch',
    ])
    for (const registration of leaseToolViews) {
      expect(registration.definition.locale).toBe('settings.weir')
      expect(typeof registration.component).toBe('function')
    }

    // the top-level settings section registrations: the main page (order 40),
    // the model-routing page (order 41) and the Taste page (order 42)
    slotInjects.filter(inject => inject.name === 'settings.section').forEach(inject => inject.fn())
    const sectionEntries = slotRegistrations.filter((registration) => registration.definition.name === 'settings.section')
    expect(sectionEntries).toHaveLength(4)
    const modes = sectionEntries.find(registration => registration.definition.id === 'weir-modes')
    expect(modes.definition.order).toBe(43)
    expect(modes.definition.label()).toBe('modesTitle')
    expect(modes.definition.children).toBeUndefined()
    slotInjects.find(inject => inject.name === 'conversation.input.left').fn()
    const modeSwitcher = slotRegistrations.find(registration => registration.definition.id === 'weir-mode-switcher')
    expect(modeSwitcher.definition.order).toBe(10)
    expect(modeSwitcher.definition.inject('s1')).toEqual({ sessionId: 's1' })
    const openedSections = []
    ctx.slots.entriesOfSlot = name => {
      expect(name).toBe('sidebar.settings')
      return [{ options: {}, store: { create: () => ({ actions: { openSection: id => openedSections.push(id) } }) } }]
    }
    reactStub.begin()
    modeSwitcher.component({ sessionId: 's1' })
    await flush()
    reactStub.begin()
    modeSwitcher.component({ sessionId: 's1' }).manage()
    expect(openedSections).toEqual(['weir-modes'])
    reactStub.reset()
    const { definition: sectionDef, component: sectionComponent } = sectionEntries.find((registration) => registration.definition.id === 'weir-settings')
    const routingSectionEntry = sectionEntries.find((registration) => registration.definition.id === 'weir-model-routing')
    expect(routingSectionEntry).toBeTruthy()
    expect(routingSectionEntry.definition.order).toBe(41)
    expect(routingSectionEntry.definition.children['settings.weir-routing.item']).toEqual({ kind: 'list', scope: 'root' })
    expect(routingSectionEntry.definition.label()).toBe('routingTitle')
    const tasteSectionEntry = sectionEntries.find(registration => registration.definition.id === 'weir-taste')
    expect(tasteSectionEntry.definition.order).toBe(42)
    expect(tasteSectionEntry.definition.label()).toBe('tasteTitle')
    expect(tasteSectionEntry.definition.children['settings.weir-taste.item']).toEqual({ kind: 'list', scope: 'root' })
    reactStub.begin()
    tasteSectionEntry.component({ renderSlot: (slot) => slot, t: (key) => key })
    await flush()
    reactStub.begin()
    const tasteSection = tasteSectionEntry.component({ renderSlot: (slot) => slot, t: (key) => key })
    expect(tasteSection.slot).toBe('settings.weir-taste.item')
    reactStub.begin()
    expect(routingSectionEntry.component({ renderSlot: (slot) => slot, t: (key) => key })).toBeTruthy()
    expect(sectionDef.name).toBe('settings.section')
    expect(sectionDef.id).toBe('weir-settings')
    expect(sectionDef.order).toBe(40)
    expect(sectionDef.children['settings.weir.item']).toEqual({ kind: 'list', scope: 'root' })
    expect(typeof sectionDef.label).toBe('function')
    reactStub.begin()
    expect(sectionComponent({ renderSlot: (slot) => slot, t: (key) => key })).toBeTruthy()

    // the item slot registrations hosting the form cards (the single entry
    // per page: no plugins.item registration anymore)
    slotInjects.find(inject => inject.name === 'settings.weir.item').fn()
    slotInjects.find(inject => inject.name === 'settings.weir-routing.item').fn()
    const itemEntry = slotRegistrations.find((registration) => registration.definition.name === 'settings.weir.item')
    const routingItemEntry = slotRegistrations.find((registration) => registration.definition.name === 'settings.weir-routing.item')
    expect(routingItemEntry).toBeTruthy()
    expect(routingItemEntry.definition.id).toBe('weir-routing-config')
    expect(routingItemEntry.definition.order).toBe(0)
    expect(itemEntry.definition.id).toBe('weir-config')
    expect(slotRegistrations.find((registration) => registration.definition.name === 'plugins.item')).toBeUndefined()

    // the session capability Badge slot registration (12.1)
    slotInjects[10].fn()
    const badgeEntry = slotRegistrations.find((registration) => registration.definition.id === 'weir-capability-badge')
    expect(badgeEntry.definition.name).toBe('conversation.input.right')
    expect(badgeEntry.definition.order).toBe(95)
    expect(badgeEntry.definition.inject()).toEqual({})
    const badgeVerbs = badgeEntry.definition.inject('s0')
    expect(badgeVerbs.sessionId).toBe('s0')
    expect(typeof badgeVerbs.fetchReceipt).toBe('function')

    // the page inject(): form hooks + save/edit/discard actions (a stable
    // deferred-store face plus controller-delegating verbs) — the routing
    // item carries the same face shape against its own controller
    const routingInjected = routingItemEntry.definition.inject()
    expect(routingInjected.hooks.weirSettingsCard).toBeTruthy()
    expect(typeof routingInjected.save).toBe('function')
    expect(typeof routingInjected.edit).toBe('function')
    expect(typeof routingInjected.discard).toBe('function')
    expect(typeof routingInjected.dismissRestartReminder).toBe('function')
    const injected = itemEntry.definition.inject()
    expect(injected.hooks.weirSettingsCard).toBeTruthy()
    expect(typeof injected.save).toBe('function')
    expect(typeof injected.edit).toBe('function')
    expect(typeof injected.discard).toBe('function')

    // S17: apply and the registration chain never dereference remote.session
    expect(sessionAccesses()).toBe(0)
  })

  it('wires the composer slash Skill to the retained session and the host draft revision guard', async () => {
    const { surface, reactStub } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations, executed } = makeCtx()
    surface.apply(ctx)
    slotInjects.find(inject => inject.name === 'conversation.input.left').fn()
    const { component } = slotRegistrations.find(row => row.definition.id === 'weir-mode-switcher')
    const render = () => { reactStub.begin(); return component({ sessionId: 's1' }) }
    render(); await flush()
    const { slashSkillPin, execute } = render()
    expect(slashSkillPin('s1')).toBeUndefined()

    const original = 'before /td after'
    let draft = original, rev = 17, dismissals = 0
    const span = { start: 7, end: 10, draftRev: 17 }
    const guards = []
    const actx = { bail(scope, event, { guard }) {
      expect(scope).toBe(actx)
      expect(event).toBe('slash/input-consume-token')
      guards.push(guard)
      if (guard.kind !== 'span' || guard.span.draftRev !== rev) return undefined
      draft = draft.slice(0, guard.span.start) + draft.slice(guard.span.end)
      rev++
      return true
    } }
    const skill = { source: 'skill', status: 'ready', items: [{ name: 'not-picked' }, { name: 'tdd', label: 'Test-driven development' }] }
    const menu = { open: true, hit: { trigger: '/', span }, highlight: { source: 'skill', index: 1 }, groups: [skill] }
    let snap = menu
    const controller = { menu: { getSnapshot: () => snap }, dismiss: () => { dismissals++ } }
    const sessions = { scope: id => id === 's1' ? actx : undefined, subagentAddress: id => id === 'child' ? { mode: 'continuable' } : undefined }
    const get = ctx.get
    const inputTriggers = { sessionOf(scope) { expect(scope).toBe(actx); return controller } }
    ctx.get = name => ({ sessions, inputTriggers }[name] ?? get(name))
    expect(slashSkillPin('other')).toBeUndefined()
    expect(slashSkillPin('child')).toBeUndefined()
    for (const invalid of [
      { open: false }, { highlight: { source: 'command', index: 1 } }, { highlight: { source: 'skill', index: 9 } },
      { hit: { trigger: '@', span } }, { hit: { trigger: '/', span: { start: 7, end: 10 } } },
      { groups: [{ ...skill, status: 'pending' }] }, { groups: [{ ...skill, items: [null, { name: 'folder', drill: true }] }] },
    ]) {
      snap = { ...menu, ...invalid }
      expect(slashSkillPin('s1')).toBeUndefined()
    }
    expect(guards).toEqual([])
    snap = menu
    const pick = slashSkillPin('s1')
    expect(pick.name).toBe('tdd')
    expect(pick.consume()).toBe(true)
    expect(draft).toBe('before  after')
    expect(guards).toEqual([{ kind: 'span', span }])
    expect(dismissals).toBe(1)
    expect(pick.consume()).toBe(false)
    expect(draft).toBe('before  after')
    expect(dismissals).toBe(1)
    inputTriggers.sessionOf = () => { throw new Error('retention ended') }
    expect(slashSkillPin('s1')).toBeUndefined()
    ctx.remote.commands.execute = async (...args) => { executed.push(args); return { ok: true, value: { result: { kind: 'success' } } } }
    await execute('s1', { kind: 'skill', id: pick.name })
    expect(executed).toEqual([['s1', '/mode pin tdd', []]])
  })

  it('fans out the settings chunks plus the picker, constructs all three page controllers on arrival, and renders loading/arrived states', async () => {
    const { surface, reactStub, asyncCalls, controllerConstructed, sentinelSnapshot, settingsPageChunk, modelPickerChunk, chainEditorChunk, chainModelChunk, lspToggleChunk, disabledCategoriesEditorChunk } = await loadEntry()
    const { ctx, whileServedCalls, slotInjects, slotRegistrations, scope, sessionAccesses } = makeCtx()
    surface.apply(ctx)
    whileServedCalls[0].register(new Set(['weir-settings']))
    slotInjects.find(inject => inject.name === 'settings.weir.item').fn()
    const { definition, component } = slotRegistrations.find((registration) => registration.definition.name === 'settings.weir.item')
    const injected = definition.inject()

    const settle = async (props) => {
      reactStub.reset()
      reactStub.begin()
      const first = component(props)
      await flush()
      reactStub.begin()
      return { first, settled: component(props) }
    }
    const formProps = { view: 'form', t: (key) => key }

    // loading state: the settings Promise.all plus the picker's own arrival
    const { first, settled } = await settle(formProps)
    expect(first.children).toBe('loading')
    // apply also starts web notification delivery, which pulls its own chunk first
    expect(asyncCalls.filter((spec) => spec !== NOTIFY_WEB_SPEC)).toEqual([...SETTINGS_CHUNK_SPECS, MODEL_PICKER_SPEC, './client.weir-ui.js'])

    // arrived: the settings-page chunk's WeirCard with bound editors
    expect(settled.__type).toBe(settingsPageChunk.WeirCard)
    expect(settled.view).toBe('form')
    expect(typeof settled.editors.ChainEditorField).toBe('function')
    expect(typeof settled.editors.RobashListEditorField).toBe('function')
    expect(typeof settled.editors.DisabledCategoriesEditorField).toBe('function')
    expect(typeof settled.editors.LspManagerField).toBe('function')
    // The maintenance seat is gone with its panel (edit-lock rebuild): the
    // settings card renders nothing there instead of an unbound editor.
    expect(settled.editors.EditLockMaintenanceField).toBe(undefined)
    // editors arrive pre-bound with their model chunks (stable identity)
    const boundChain = settled.editors.ChainEditorField({ text: 'x' })
    expect(boundChain.__type).toBe(chainEditorChunk.ChainEditorField)
    expect(boundChain.text).toBe('x')
    expect(boundChain.model).toBe(chainModelChunk)
    // the disabled-categories editor arrives bound to its chunk (no model)
    const boundDisabled = settled.editors.DisabledCategoriesEditorField({ text: 'x' })
    expect(boundDisabled.__type).toBe(disabledCategoriesEditorChunk.DisabledCategoriesEditorField)
    expect(boundDisabled.text).toBe('x')
    // the retired A/B/C class-set editor is gone from the settings card
    expect(settled.editors.ClassSetEditorField).toBe(undefined)
    // the picker chunk arrives on its OWN arrival state and reaches the card as
    // a prop — never through the settings-chunk Promise.all
    expect(settled.modelPicker).toBe(modelPickerChunk)

    // all three page controllers were constructed on arrival with the served
    // scope and the prop-injected deps; each deferred store now serves its
    // controller's snapshot
    expect(controllerConstructed).toHaveLength(3)
    expect(controllerConstructed.map((c) => c.page)).toEqual(['main', 'routing', 'taste'])
    expect(controllerConstructed[0].scope).toBe(scope)
    expect(controllerConstructed[1].scope).toBe(scope)
    expect(controllerConstructed[2].scope).toBe(scope)
    expect(controllerConstructed[0].deps.getSession).toBeUndefined()
    expect(typeof controllerConstructed[0].deps.settingsBus.notify).toBe('function')
    expect(injected.hooks.weirSettingsCard.getSnapshot()).toBe(sentinelSnapshot)

    // the routing item renders the same WeirCard on the routing page against
    // the second controller's store
    slotInjects.find(inject => inject.name === 'settings.weir-routing.item').fn()
    const routingItem = slotRegistrations.find((registration) => registration.definition.name === 'settings.weir-routing.item')
    expect(routingItem.definition.inject().hooks.weirSettingsCard.getSnapshot()).toBe(sentinelSnapshot)
    reactStub.reset()
    reactStub.begin()
    routingItem.component(formProps)
    await flush()
    reactStub.begin()
    const routingSettled = routingItem.component(formProps)
    expect(routingSettled.__type).toBe(settingsPageChunk.WeirCard)
    expect(routingSettled.page).toBe('routing')
    expect(routingSettled.modelPicker).toBe(modelPickerChunk)

    slotInjects.find(inject => inject.name === 'settings.weir-taste.item').fn()
    const tasteItem = slotRegistrations.find(registration => registration.definition.name === 'settings.weir-taste.item')
    expect(tasteItem.definition.id).toBe('weir-taste-config')
    expect(tasteItem.definition.inject().hooks.weirSettingsCard.getSnapshot()).toBe(sentinelSnapshot)
    reactStub.reset()
    reactStub.begin()
    tasteItem.component(formProps)
    await flush()
    reactStub.begin()
    const tasteSettled = tasteItem.component(formProps)
    expect(tasteSettled.__type).toBe(settingsPageChunk.WeirCard)
    expect(tasteSettled.page).toBe('taste')
    expect(tasteSettled.modelPicker).toBe(modelPickerChunk)
    const boundTaste = tasteSettled.editors.TasteChainEditorField({ text: '[{"provider":"p","model":"m"}]' })
    expect(boundTaste.__type).toBe(chainEditorChunk.TasteChainEditorField)
    expect(boundTaste.parseSidecarChain(boundTaste.text)).toEqual([{ provider: 'p', model: 'm', reasoningEffort: '' }])
    expect(boundTaste.serializeSidecarChain([])).toBe('')

    // settingsBus 贯通: the composer toggle wrapper receives the same bus object
    slotInjects[0].fn()
    const composer = slotRegistrations.find((registration) => registration.definition.id === 'weir-lsp-toggle')
    const composerSettle = async (props) => {
      reactStub.reset()
      reactStub.begin()
      composer.component(props)
      await flush()
      reactStub.begin()
      return composer.component(props)
    }
    const toggleRendered = await composerSettle({ sessionId: 'sess-1', t: (key) => key })
    expect(toggleRendered.__type).toBe(lspToggleChunk.LspToggle)
    expect(toggleRendered.settingsBus).toBe(controllerConstructed[0].deps.settingsBus)

    // S17: even a full arrival cycle never dereferences remote.session
    expect(sessionAccesses()).toBe(0)
  })

  it('renders the error state on chunk failure and retries on re-entry', async () => {
    const { surface, reactStub, setAsyncFailure, settingsPageChunk } = await loadEntry()
    const { ctx, whileServedCalls, slotInjects, slotRegistrations } = makeCtx()
    surface.apply(ctx)
    whileServedCalls[0].register(new Set(['weir-settings']))
    slotInjects.find(inject => inject.name === 'settings.weir.item').fn()
    const { component } = slotRegistrations.find((registration) => registration.definition.name === 'settings.weir.item')

    const settle = async (props) => {
      reactStub.reset()
      reactStub.begin()
      const first = component(props)
      await flush()
      reactStub.begin()
      return { first, settled: component(props) }
    }
    const formProps = { view: 'form', t: (key) => key }

    // a failed chunk request (e.g. a stale revision URL) degrades the section
    // body to an explicit error state naming the failure
    setAsyncFailure(new Error('stale revision'))
    const failed = await settle(formProps)
    expect(failed.settled.children).toContain('loadFailed')
    expect(failed.settled.children).toContain('stale revision')

    // the failure is not memoized: re-entering the surface retries and arrives
    setAsyncFailure(null)
    const retried = await settle(formProps)
    expect(retried.settled.__type).toBe(settingsPageChunk.WeirCard)
  })

  it('a failed picker chunk never blanks the card: the picker prop is simply absent, and re-entry retries', async () => {
    const { surface, reactStub, failChunk, settingsPageChunk, modelPickerChunk } = await loadEntry()
    const { ctx, whileServedCalls, slotInjects, slotRegistrations } = makeCtx()
    surface.apply(ctx)
    whileServedCalls[0].register(new Set(['weir-settings']))
    slotInjects.find(inject => inject.name === 'settings.weir.item').fn()
    const { component } = slotRegistrations.find((registration) => registration.definition.name === 'settings.weir.item')

    const settle = async (props) => {
      reactStub.reset()
      reactStub.begin()
      const first = component(props)
      await flush()
      reactStub.begin()
      return { first, settled: component(props) }
    }
    const formProps = { view: 'form', t: (key) => key }

    // the picker chunk fails (e.g. a stale revision URL) while the settings
    // chunks arrive: the card renders, only the picker prop is missing
    failChunk(MODEL_PICKER_SPEC, new Error('picker chunk gone'))
    const degraded = await settle(formProps)
    expect(degraded.settled.__type).toBe(settingsPageChunk.WeirCard)
    expect(degraded.settled.modelPicker).toBeUndefined()

    // the failure is not memoized: a later entry retries the picker chunk
    failChunk(MODEL_PICKER_SPEC, undefined)
    const retried = await settle(formProps)
    expect(retried.settled.modelPicker).toBe(modelPickerChunk)
  })

  it('resolves remote.models lazily on real picker mount, not startup or card arrival', async () => {
    const { surface, reactStub } = await loadEntry({ realPicker: true })
    const { ctx, whileServedCalls, slotInjects, slotRegistrations, sessionAccesses } = makeCtx()
    const calls = []
    Object.defineProperty(ctx.remote, 'models', { get() {
      calls.push('models')
      return { catalog: async (...args) => { calls.push(args); return { ok: true, value: { groups: [] } } } }
    } })
    surface.apply(ctx)
    whileServedCalls[0].register(new Set(['weir-settings']))
    slotInjects.find(inject => inject.name === 'settings.weir-routing.item').fn()
    const render = () => { reactStub.begin(); return slotRegistrations[0].component({ view: 'form', t: key => key }) }
    render()
    await flush()
    const { modelPicker } = render()
    expect(calls).toEqual([])
    reactStub.reset()
    reactStub.begin()
    modelPicker.ModelPickerField({ t: key => key, getSession: () => ctx.remote.session })
    await flush()
    expect(calls).toEqual(['models', []])
    expect(sessionAccesses()).toBe(0)
  })
  it('installs the shared stylesheet before exposing the recovered settings-only picker', async (t) => {
    const { surface, reactStub, asyncCalls, failChunk, settingsPageChunk } = await loadEntry({ realPicker: true })
    const { ctx, effectCleanups, whileServedCalls, slotInjects, slotRegistrations } = makeCtx()
    const styles = new Set()
    const document = globalThis.document
    globalThis.document = {
      head: { appendChild: (node) => styles.add(node) },
      createElement: (tag) => ({ tag, attributes: {}, textContent: '',
        setAttribute(name, value) { this.attributes[name] = value },
        remove() { styles.delete(this) },
      }),
    }
    const dispose = () => effectCleanups.get('ui-weir-settings: design-system stylesheet')?.()
    t.after(() => { dispose(); globalThis.document = document })
    const uiSpec = './client.weir-ui.js'
    failChunk(uiSpec, new Error('stylesheet preload unavailable'))
    surface.apply(ctx)
    await flush()
    expect(asyncCalls.filter((spec) => spec === uiSpec)).toHaveLength(1)
    expect([...styles].some((style) => style.textContent)).toBe(false)

    failChunk(uiSpec, undefined)
    whileServedCalls[0].register(new Set(['weir-settings']))
    slotInjects.find((inject) => inject.name === 'settings.weir-routing.item').fn()
    const { component } = slotRegistrations[0]
    const render = () => {
      reactStub.begin()
      return component({ view: 'form', t: (key) => key })
    }
    render()
    await flush()
    const card = render()
    expect(card.__type).toBe(settingsPageChunk.WeirCard)
    expect(card.modelPicker.ModelPickerField.name).toBe('ModelPickerField')
    expect(asyncCalls).not.toContain('./client.taste-page.js')
    expect(asyncCalls.filter((spec) => spec === uiSpec)).toHaveLength(2)
    expect(styles.size).toBe(1)
    const [shared] = styles
    expect(shared.attributes['data-weir-ui-styles']).toBe('')
    expect(shared.textContent.includes('.weir-ui-picker-trigger'), 'shared stylesheet contains the picker trigger rule').toBe(true)
    reactStub.reset()
    render()
    await flush()
    expect([...styles]).toEqual([shared])
    dispose()
    expect(styles.size).toBe(0)

    // A new application disposed before its preload settles cannot insert CSS.
    const nextApp = makeCtx()
    surface.apply(nextApp.ctx)
    nextApp.effectCleanups.get('ui-weir-settings: design-system stylesheet')()
    await flush()
    expect(styles.size).toBe(0)
  })

  it('keeps neighboring slots when panel is absent, remounted or fails to load', async () => {
    const { surface, failChunk, reactStub } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations } = makeCtx()
    surface.apply(ctx)
    const section = slotInjects.find(s => s.name === 'conversation.session.panel.section')
    for (const s of slotInjects) if (s !== section) s.fn()
    expect(slotRegistrations.some(r => r.definition.id === 'weir-session-warning')).toBe(true)
    const dispose = section.fn()
    dispose()
    section.fn()
    const panel = slotRegistrations.find(r => r.definition.id === 'weir-session')
    failChunk('./client.status-view.js', Error('offline'))
    const render = sessionId => { reactStub.begin(); return panel.component({ sessionId, useProjection: () => 'weir' }) }
    expect(render('')).toBe(null)
    reactStub.reset(); render('s'); await flush()
    expect(render('s')).toBe(null)
    expect(slotRegistrations.some(r => r.definition.id === 'weir-lsp-toggle')).toBe(true)
  })
  it('isolates failed section injection and header registration from the dock and sidebar', async () => {
    const { surface } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations } = makeCtx()
    const { inject, register } = ctx.slots
    ctx.slots.inject = (name, fn) => {
      if (name === 'conversation.session.panel.section') throw Error('missing section')
      return inject(name, fn)
    }
    ctx.slots.register = (definition, component) => {
      if (definition.id === 'weir-interaction-warning') throw Error('header unavailable')
      return register(definition, component)
    }
    surface.apply(ctx)
    for (const slot of slotInjects) slot.fn()
    const ids = slotRegistrations.map(row => row.definition.id)
    expect(ids).toContain('weir-session-warning')
    expect(ids).toContain('weir-status-row-trailing')
  })
  it('shares the native section, conditional warning and sidebar reads; verifies targets again on click', async (t) => {
    const { surface, reactStub, asyncCalls, statusViewChunk } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations, localeRegistrations } = makeCtx()
    const actions = []
    const http = []
    let list = { byId: { root: { running: false } }, projectionsBySession: {} }
    let onList
    let target = 'root', dismissals = 0
    const address = { childSessionId: 'worker', parentSessionId: 'root', mode: 'continuable' }
    const services = {
      sessions: { subagentAddress: () => address, refreshProjections: id => actions.push(['projections', id]), list: {
        getSnapshot: () => list,
        subscribe: fn => { onList = fn; return () => { onList = undefined } },
      } },
      uiWorkspace: { openSession: id => actions.push(['session', id]) },
      sidebarRight: { mounted: { getSnapshot: () => target }, openTab: id => actions.push(['tab', id]) },
      sidebarRightTabs: { get: () => true },
    }
    const originalGet = ctx.get
    ctx.get = name => services[name] ?? originalGet(name)
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      http.push([url, options.method, JSON.parse(options.body)])
      return { json: async () => ({ ok: true, value: url.endsWith('/sidebar') ? { sessions: { root: { phase: 'idle' } } } : { sessionId: 'root' } }) }
    })
    surface.apply(ctx)
    expect(asyncCalls.some(name => name.startsWith('./client.status-'))).toBe(false)
    for (const slot of slotInjects) slot.fn()
    const settled = []
    for (const [name, id, order, key] of [
      ['conversation.composer.dock', 'weir-session-warning', 35, 'SessionSurface'],
      ['conversation.session.header.utilities', 'weir-interaction-warning', 10, 'SessionSurface'],
      ['conversation.session.panel.section', 'weir-session', 50, 'SessionSurface'],
      ['sidebar.session.row.trailing', 'weir-status-row-trailing', 20, 'WeirSidebarRowTrailing'],
      ['sidebar.session.row.hover', 'weir-status-row-hover', 20, 'WeirSidebarRowHover'],
    ]) {
      const { definition, component } = slotRegistrations.find(row => row.definition.id === id)
      expect(definition.name).toBe(name)
      expect(definition.order).toBe(order)
      expect(definition.locale).toBe('settings.weir.status')
      const props = definition.inject?.('root') ?? { sessionId: 'root' }
      if (definition.inject) {
        for (const preset of [undefined, 'default', null]) {
          reactStub.reset(); reactStub.begin(); expect(component({ ...props, useProjection: () => preset })).toBe(null)
        }
        props.useProjection = () => id === 'weir-session' ? 'weir-creative' : 'weir'
        props.dismissOverlay = () => { dismissals++ }
      }
      reactStub.reset(); reactStub.begin(); component(props)
      await flush()
      reactStub.begin()
      const result = component(props)
      expect(result.__type).toBe(statusViewChunk[key])
      settled.push(result)
    }
    expect(asyncCalls.filter(name => name.startsWith('./client.status-'))).toEqual(['./client.status-view.js', './client.status-model.js'])
    expect(localeRegistrations.filter(({ ns }) => ns === 'settings.weir.status')).toHaveLength(1)
    const [dock, header, panel, trailing, hover] = settled
    expect(header.reader).toBe(dock.reader)
    expect(header.header).toBe(true)
    expect(header.warning).toBe(true)
    expect(dock.reader).toBe(panel.reader)
    expect(dock.warning).toBe(true)
    expect(slotRegistrations.filter(r => r.definition.label === 'Weir')).toHaveLength(1)
    expect(trailing.sidebar).toBe(hover.sidebar)
    expect(await dock.reader.fetchView('root')).toEqual({ sessionId: 'root' })
    expect(await trailing.sidebar.fetchSidebar(['root'])).toEqual({ root: { phase: 'idle' } })
    expect(http).toEqual([['api/weir-status/view', 'POST', { sessionId: 'root' }], ['api/weir-status/sidebar', 'POST', { sessionIds: ['root'] }]])
    await panel.childAction('worker')()
    expect(panel.childAction('unrelated')).toBeUndefined()
    await panel.tabAction('weir-worktrees')()
    const board = panel.tabAction('weir-blackboard')
    await board()
    target = 'other'; await board()
    expect(panel.tabAction('weir-blackboard')).toBeUndefined()
    target = 'root'; delete services.sidebarRight.openTab; await board()
    expect(dismissals).toBe(3)
    trailing.sidebar.refreshProjections('root')
    expect(actions).toEqual([['session', address], ['tab', 'weir-worktrees'], ['tab', 'weir-blackboard'], ['projections', 'root']])
    let refreshed = 0
    const off = dock.reader.subscribeSession('root', () => { refreshed++ })
    onList()
    expect(refreshed).toBe(0)
    list = { ...list, byId: { root: { running: true } } }
    onList()
    list = { ...list, projectionsBySession: { root: { values: { todos: [] } } } }
    onList()
    expect(refreshed).toBe(2)
    off()
    expect(onList).toBeUndefined()
  })

  it('injects the composer-bar switch verbs, drives /lsp via commands, and reads the projection', async () => {
    const { surface } = await loadEntry()
    expect(surface.inject).toContain('remote.commands')
    const { ctx, slotInjects, slotRegistrations, executed } = makeCtx()
    surface.apply(ctx)
    expect(slotInjects.map(inject => inject.name)).toEqual([
      'conversation.input.right', 'tool.call.toolview', 'sidebar.session.row.leading',
      ...Array(7).fill('tool.call.toolview'), 'conversation.input.right',
      ...Array(7).fill('tool.call.toolview'), 'conversation.composer.dock', 'conversation.chat.node', 'sidebar.panellist', 'main',
      'conversation.input.left', 'settings.section', 'conversation.chat.node', 'tool.call.toolview',
      'conversation.session.panel.section',
      'conversation.composer.dock', 'conversation.session.header.utilities', 'sidebar.session.row.trailing', 'sidebar.session.row.hover',
    ])
    slotInjects[0].fn()
    const { definition } = slotRegistrations[0]
    expect(definition.id).toBe('weir-lsp-toggle')
    expect(definition.locale).toBe('settings.weir')

    // inject without a session id renders nothing
    expect(definition.inject(undefined)).toEqual({})

    // inject verbs: toggleLsp maps /lsp on|off through remote commands
    const injected = definition.inject('sess-1')
    expect(injected.sessionId).toBe('sess-1')
    expect(await injected.toggleLsp(true)).toBe(null)
    expect(executed).toEqual([{ sessionId: 'sess-1', input: '/lsp on', args: [] }])
    expect(await injected.toggleLsp(false)).toBe('boom (X)')
    expect(executed[1]).toEqual({ sessionId: 'sess-1', input: '/lsp off', args: [] })
    expect(await injected.commandsList('sess-1')).toEqual([{ name: 'lsp' }, { name: 'plan' }])
    expect(await injected.fetchLspState()).toBe(undefined)
    const onInjected = definition.inject('on-session')
    expect(await onInjected.fetchLspState()).toBe(true)
  })

  it('composer wrapper renders null before the toggle chunk arrives and never pulls it when the gate is absent', async () => {
    const { surface, reactStub, asyncCalls, lspToggleChunk } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations } = makeCtx()
    surface.apply(ctx)
    slotInjects[0].fn()
    const { component } = slotRegistrations[0]

    // wrapper: renders null until the toggle chunk arrives, then renders the
    // chunk's LspToggle with the entry-owned settingsBus as a prop
    const baseProps = {
      sessionId: 'sess-1',
      t: (key) => key,
      toggleLsp: async () => null,
      fetchLspState: async () => undefined,
      commandsList: async () => [{ name: 'lsp' }],
    }
    const settle = async (props) => {
      reactStub.reset()
      reactStub.begin()
      const first = component(props)
      await flush()
      reactStub.begin()
      return { first, settled: component(props) }
    }
    const { first, settled } = await settle(baseProps)
    expect(first).toBe(null)
    expect(asyncCalls.filter((spec) => spec !== NOTIFY_WEB_SPEC)).toEqual(['./client.lsp-toggle.js'])
    expect(settled.__type).toBe(lspToggleChunk.LspToggle)
    expect(settled.sessionId).toBe('sess-1')
    expect(typeof settled.settingsBus?.subscribe).toBe('function')

    // gate absent (no session id): nothing renders and the chunk is not pulled
    asyncCalls.length = 0
    const gated = await settle({ ...baseProps, sessionId: undefined })
    expect(gated.first).toBe(null)
    expect(gated.settled).toBe(null)
    expect(asyncCalls).toEqual([])
  })

  it('hash_edit toolview wrapper renders the flattened body before arrival and the diff row after', async () => {
    const { surface, reactStub, asyncCalls, hashEditViewChunk, hashEditModelChunk } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations } = makeCtx()
    surface.apply(ctx)
    slotInjects[1].fn()
    const { definition, component } = slotRegistrations.find((registration) => registration.definition.key === 'hash_edit')
    // registration carries the literal key — no chunk pull just to register
    expect(definition.key).toBe('hash_edit')
    expect(asyncCalls.filter((spec) => spec !== NOTIFY_WEB_SPEC)).toEqual([])

    const block = {
      call: { name: 'hash_edit', argsRaw: '{"file_path":"/ws/a.js","edits":[]}' },
      content: [{ type: 'text', text: 'applied 1 op' }],
    }
    const props = { phase: 'result', block, cwd: '/ws', t: (key) => key }

    // pre-arrival: the generic flattened input/output body
    reactStub.begin()
    const first = component(props)
    expect(asyncCalls.filter((spec) => spec !== NOTIFY_WEB_SPEC)).toEqual(['./client.hash-edit-view.js', './client.hash-edit-model.js'])
    const body = first.__type(props)
    expect(body['data-tool']).toBe('hash_edit')
    expect(body.children[0].children[0].children).toBe('hashEditInput')
    expect(body.children[0].children[1].children).toBe(block.call.argsRaw)
    expect(body.children[1].children[0].children).toBe('hashEditOutput')
    expect(body.children[1].children[1].children).toBe('applied 1 op')

    // post-arrival: the view chunk's HashEditRow with the model exports as prop
    await flush()
    reactStub.begin()
    const settled = component(props)
    expect(settled.__type).toBe(hashEditViewChunk.HashEditRow)
    expect(settled.model).toBe(hashEditModelChunk)
    expect(settled.phase).toBe('result')
    expect(settled.block).toBe(block)
  })

  it('edit-lock toolview wrappers render a title+paths placeholder before arrival and the card after', async () => {
    const { surface, reactStub, asyncCalls, fileLeaseToolViewChunk, fileLeaseToolModelChunk } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations } = makeCtx()
    surface.apply(ctx)
    for (const index of [11, 12, 13, 14, 15, 16, 17]) slotInjects[index].fn()
    // registration carries the literal keys — no chunk pull just to register
    expect(asyncCalls.filter((spec) => spec !== NOTIFY_WEB_SPEC)).toEqual([])
    const { component } = slotRegistrations.find((registration) => registration.definition.key === 'edit_lock_acquire')
    const block = { call: { name: 'edit_lock_acquire', argsRaw: '{"paths":["src/a.js","src/b.js"]}' } }
    const props = { phase: 'start', block, cwd: '/ws', t: (key) => `t:${key}` }

    // pre-arrival: the localized title (entry namespace) and the argument paths
    reactStub.begin()
    const first = component(props)
    expect(asyncCalls.filter((spec) => spec !== NOTIFY_WEB_SPEC)).toEqual(['./client.file-lease-tool-view.js', './client.file-lease-tool-model.js'])
    expect(first.toolName).toBe('edit_lock_acquire')
    const placeholder = first.__type(first)
    expect(placeholder['data-tool']).toBe('edit_lock_acquire')
    expect(placeholder.children[0].children).toBe('t:leaseToolTitle_edit_lock_acquire')
    expect(placeholder.children[1].children).toBe('src/a.js +1')
    // no paths in the arguments: the title alone, never a blank card
    const bare = first.__type({ ...first, block: { argsRaw: '{' } })
    expect(bare.children[0].children).toBe('t:leaseToolTitle_edit_lock_acquire')
    expect(bare.children[1]).toBe(null)

    // post-arrival: the view chunk's card with the model exports, the tool
    // name and the feature-namespace t
    await flush()
    reactStub.begin()
    const settled = component(props)
    expect(settled.__type).toBe(fileLeaseToolViewChunk.FileLeaseToolRow)
    expect(settled.model).toBe(fileLeaseToolModelChunk)
    expect(settled.toolName).toBe('edit_lock_acquire')
    expect(settled.block).toBe(block)
    expect(typeof settled.t).toBe('function')
    // the watch wrapper names its own tool from the same batch
    const watch = slotRegistrations.find((registration) => registration.definition.key === 'edit_lock_watch')
    reactStub.reset()
    reactStub.begin()
    watch.component(props)
    await flush()
    reactStub.begin()
    expect(watch.component(props).toolName).toBe('edit_lock_watch')
  })

  it('worktree surfaces: gated arrival, one model chunk, and no host call before arrival', async () => {
    const { surface, reactStub, asyncCalls, worktreeViewChunk, worktreeModelChunk } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations } = makeCtx()
    surface.apply(ctx)
    // registration costs no chunk pull (the keyed tool views register literally)
    expect(asyncCalls.filter((spec) => spec !== NOTIFY_WEB_SPEC)).toEqual([])
    slotInjects[2].fn()
    const marker = slotRegistrations.find((registration) => registration.definition.id === 'weir-worktree-marker')
    // the lane tool views are registered by their own injects (indices 5..10)
    for (const index of [3, 4, 5, 6, 7, 8, 9]) slotInjects[index].fn()
    const laneTool = slotRegistrations.find((registration) => registration.definition.key === 'worktree_land')

    // session row marker: renders nothing until the chunks arrive, then the view
    reactStub.begin()
    expect(marker.component({ sessionId: 's1', t: (key) => key })).toBe(null)
    await flush()
    reactStub.begin()
    const markerRendered = marker.component({ sessionId: 's1', t: (key) => key })
    expect(markerRendered.__type).toBe(worktreeViewChunk.WorktreeRowMarker)
    expect(markerRendered.model).toBe(worktreeModelChunk)
    expect(markerRendered.WORKTREE_PROJECTION_KEY).toBe('weirWorktree')
    // the views' short keys resolve to the prefixed dictionary entries
    expect(markerRendered.t('abandon')).toBe('worktreeAbandon')
    expect(markerRendered.t('state_setup-failed')).toBe('worktreeState_setup_failed')
    expect(markerRendered.t('tool_worktree_land')).toBe('worktreeTool_worktree_land')

    // the lane tool view carries the model and narrows through it
    reactStub.begin()
    laneTool.component({ phase: 'result', block: { meta: null }, t: (key) => key })
    await flush()
    reactStub.begin()
    const toolRendered = laneTool.component({ phase: 'result', block: { meta: null }, t: (key) => key })
    expect(toolRendered.__type).toBe(worktreeViewChunk.WorktreeToolRow)
    expect(toolRendered.model).toBe(worktreeModelChunk)
    expect(toolRendered.t('mergeCommit')).toBe('worktreeMergeCommit')
    expect(asyncCalls).toContain('./client.worktree-view.js')
    expect(asyncCalls).toContain('./client.worktree-model.js')
  })

  it('lanes panel toolbar hosts the persistent Worktree mode toggle', async () => {
    // The composer mode switch is gone; mode toggling lives in the lanes
    // panel toolbar as a persistent toggle (off = outlined chip, on = solid
    // business badge), driven through the panel's runWorktree channel.
    const reactStub = makeReactStub()
    const jsxRuntime = { jsx: (type, props) => ({ __type: type, ...(props ?? {}) }), jsxs: (type, props) => ({ __type: type, ...(props ?? {}) }) }
    const requireStub = (name) => {
      if (name === 'react') return reactStub
      if (name === 'react/jsx-runtime') return jsxRuntime
      throw new Error(`unexpected require ${name}`)
    }
    const { exports: viewChunk } = await loadClientChunk('lib/client.worktree-view.js', requireStub)
    const { exports: modelChunk } = await loadClientChunk('lib/client.worktree-model.js')

    const findNode = (node, pred) => {
      if (node === null || node === undefined || typeof node !== 'object') return undefined
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findNode(child, pred)
          if (hit !== undefined) return hit
        }
        return undefined
      }
      if (pred(node)) return node
      return findNode(node.children, pred)
    }
    // The toggle element carries the chunk-internal component as __type (the
    // jsx stub records, never renders); invoke it like the hash_edit body.
    const isToggle = (node) => typeof node.__type === 'function' && typeof node.onToggle === 'function'
    const renderToggle = (tree) => {
      const element = findNode(tree, isToggle)
      return element?.__type(element)
    }

    const settle = async (props) => {
      reactStub.reset()
      reactStub.begin()
      viewChunk.LanesPanel(props)
      await flush()
      reactStub.begin()
      return viewChunk.LanesPanel(props)
    }
    const panelProps = (viewPayload, runs) => ({
      available: true,
      t: (key) => key,
      model: modelChunk,
      sessionId: 'root', getLanes: () => ({ get: () => ({ view: modelChunk.narrowView(viewPayload) }), refresh() {} }),
      narrowView: modelChunk.narrowView,
      needsPolling: () => false,
      fetchView: async () => viewPayload,
      fetchDiff: async () => '',
      runWorktree: async (line) => { runs.push(line); return { kind: 'success', text: 'ok' } },
      ago: () => 'now',
      intervalMs: 60000,
    })
    const baseView = { available: true, mode: false, lanes: [], ownedBySession: [], unmanaged: [] }

    // off state: outlined chip with the mode tooltip; a click issues
    // /worktree on through the panel command channel
    const offRuns = []
    const offTree = await settle(panelProps({ ...baseView, mode: false }, offRuns))
    const offToggle = renderToggle(offTree)
    expect(offToggle['data-weir-worktree-mode']).toBe('off')
    expect(offToggle['aria-pressed']).toBe(false)
    expect(offToggle.disabled).toBe(false)
    expect(offToggle.title).toBe('modeTitle')
    expect(offToggle.style.borderColor).toBe('var(--dsw-alias-border-l2)')
    offToggle.onClick()
    expect(offRuns).toEqual(['on'])
    await flush()

    // on state: solid business badge style; the retired static mode badge
    // no longer renders
    const onRuns = []
    const onTree = await settle(panelProps({ ...baseView, mode: true }, onRuns))
    const onToggle = renderToggle(onTree)
    expect(onToggle['data-weir-worktree-mode']).toBe('on')
    expect(onToggle['aria-pressed']).toBe(true)
    expect(onToggle.style.background).toBe('var(--dsw-alias-state-business-primary)')
    expect(JSON.stringify(onTree)).not.toContain('modeOn')
    onToggle.onClick()
    expect(onRuns).toEqual(['off'])
    await flush()

    // unavailable: the toggle persists, disabled, its tooltip naming the reason
    const disabledTree = await settle(panelProps({ ...baseView, available: false, enabled: false }, []))
    const disabledToggle = renderToggle(disabledTree)
    expect(disabledToggle.disabled).toBe(true)
    expect(disabledToggle.title).toContain('modeUnavailable')
    expect(disabledToggle.title).toContain('disabled')
    const errorTree = await settle(panelProps({ ...baseView, available: false, error: { code: 'NOT_A_REPO', message: 'not inside a git repository' } }, []))
    const errorToggle = renderToggle(errorTree)
    expect(errorToggle.disabled).toBe(true)
    expect(errorToggle.title).toContain('not inside a git repository')
  })

  it('starts web notification delivery at apply, independent of the settings page, and stops it on dispose', async () => {
    const { surface, notifyWebStarts, notifyWebStops } = await loadEntry()
    const { ctx, effects } = makeCtx()
    // run the effects with a disposer-capturing ctx.effect
    const disposers = []
    ctx.effect = (fn) => {
      effects.push(fn)
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    }
    surface.apply(ctx)
    await flush()
    // started once, on the real global environment (fetch/Notification/document
    // come from the page via the prototype) plus the composition root's channel
    expect(notifyWebStarts).toHaveLength(1)
    expect(Object.getPrototypeOf(notifyWebStarts[0])).toBe(globalThis)
    expect(typeof notifyWebStarts[0].channel).toBe('function')
    expect(notifyWebStarts[0].fetch).toBe(globalThis.fetch)
    expect(notifyWebStops).toHaveLength(0)
    for (const dispose of disposers) dispose()
    expect(notifyWebStops).toHaveLength(1)
  })

  it('does not start delivery if the effect is disposed before the chunk arrives', async () => {
    const { surface, notifyWebStarts, notifyWebStops } = await loadEntry()
    const { ctx } = makeCtx()
    const disposers = []
    ctx.effect = (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    }
    surface.apply(ctx)
    // dispose synchronously, before the lazy chunk promise resolves
    for (const dispose of disposers) dispose()
    await flush()
    expect(notifyWebStarts).toHaveLength(0)
    expect(notifyWebStops).toHaveLength(0)
  })

  it('a failed delivery chunk load is harmless: apply completes, nothing starts, nothing throws', async () => {
    const { surface, setAsyncFailure, notifyWebStarts } = await loadEntry()
    const { ctx, localeRegistrations, whileServedCalls } = makeCtx()
    setAsyncFailure(new Error('stale revision'))
    // the unhandled-rejection guard: a rejected lazy chunk must be swallowed by apply
    let unhandled = null
    const onUnhandled = (error) => { unhandled = error }
    process.once('unhandledRejection', onUnhandled)
    surface.apply(ctx)
    await flush()
    await flush()
    process.off('unhandledRejection', onUnhandled)
    expect(unhandled).toBeNull()
    expect(notifyWebStarts).toHaveLength(0)
    // everything else still registered
    expect(localeRegistrations).toHaveLength(1)
    expect(whileServedCalls).toHaveLength(1)
  })
  it('registers the capabilities panel as a right-sidebar tab when the sidebar package is available', async () => {
    const { surface } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations, sessionAccesses } = makeCtx()

    // A shell WITH the sidebar right package: the optional inject runs and
    // hands the composition root a sidebar scope (worktree + capabilities).
    const sidebarTabRegistrations = []
    const sidebarSlotRegistrations = []
    const sidebarScope = {
      effect: (fn) => { fn(); return () => {} },
      sidebarRightTabs: { register: (definition) => { sidebarTabRegistrations.push(definition); return () => {} } },
      slots: { register: (definition, component) => { sidebarSlotRegistrations.push({ definition, component }); return () => {} } },
      locale: { bind: () => (key) => key },
    }
    ctx.inject = (names, fn) => {
      if (Array.isArray(names) && names.includes('sidebarRightTabs')) fn(sidebarScope)
      return () => {}
    }
    const openedTabs = []
    ctx.get = (name) => (name === 'sidebarRight' ? { openTab: (id) => openedTabs.push(id) } : undefined)

    surface.apply(ctx)

    // the weir-capabilities tab type registration (D1)
    const tab = sidebarTabRegistrations.find((registration) => registration.id === 'weir-capabilities')
    expect(tab).toBeTruthy()
    expect(tab.kind).toBe('weir-capabilities')
    expect(tab.priority).toBe('extension')
    expect(tab.title()).toBe('capabilityTabLabel')
    expect(tab.guide).toHaveLength(1)
    expect(tab.guide[0].id).toBe('capabilities')
    expect(tab.guide[0].order).toBe(40)
    expect(tab.guide[0].title()).toBe('capabilityGuideTitle')
    expect(tab.guide[0].description()).toBe('capabilityGuideDescription')

    // the pane tab slot: same verb face as the composer Badge, gated on a session
    const pane = sidebarSlotRegistrations.find((registration) => registration.definition.key === 'weir-capabilities')
    expect(pane).toBeTruthy()
    expect(pane.definition.name).toBe('sidebar.right.pane.tab')
    expect(pane.definition.locale).toBe('settings.weir')
    expect(pane.definition.inject()).toEqual({})
    const paneVerbs = pane.definition.inject('s9')
    expect(paneVerbs.sessionId).toBe('s9')
    for (const verb of ['fetchReceipt', 'subscribeFrames', 'applySelection', 'mcpAdd', 'mcpPreview', 'mcpMutate', 'mcpBatch', 'fetchListing', 'fetchConditions', 'loadPresets', 'fetchPresets', 'presetSave', 'presetLoad', 'presetDelete', 'presetExport', 'presetImport', 'defaultGet', 'defaultSave', 'defaultClear']) {
      expect(typeof paneVerbs[verb]).toBe('function')
    }

    // with the tab mounted, the Badge's inject gains openPanel (D4) and it
    // opens exactly this tab
    slotInjects[10].fn()
    const badgeEntry = slotRegistrations.find((registration) => registration.definition.id === 'weir-capability-badge')
    const badgeVerbs = badgeEntry.definition.inject('s0')
    expect(typeof badgeVerbs.openPanel).toBe('function')
    badgeVerbs.openPanel()
    expect(openedTabs).toEqual(['weir-capabilities'])

    // S17: even the sidebar registration never dereferences remote.session
    expect(sessionAccesses()).toBe(0)
  })

  it('lazy Presets wrapper carries rename/re-save commands without staging or Apply', async () => {
    const { surface, presetChunk } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations, executed } = makeCtx()
    surface.apply(ctx)
    slotInjects[10].fn()
    const badge = slotRegistrations.find(row => row.definition.id === 'weir-capability-badge')
    const verbs = badge.definition.inject('s7')
    const module = await verbs.loadPresets()
    const element = module.CapabilityPresetsView({ sessionId: 's7' })
    expect(element.__type).toBe(presetChunk.CapabilityPresetsView)
    const id = { scope: 'workspace', presetId: 'p', expectedRevision: 3 }
    await element.presetRename('s7', { ...id, name: 'New' })
    await element.presetResave('s7', { ...id, from: 'applied', expectedSelectionRevision: 2 })
    expect(executed.map(call => call.input)).toEqual([
      '/capabilities preset-rename {"scope":"workspace","presetId":"p","expectedRevision":3,"name":"New"}',
      '/capabilities preset-resave {"scope":"workspace","presetId":"p","expectedRevision":3,"from":"applied","expectedSelectionRevision":2}',
    ])
  })

  it('registers ZERO capability sidebar surface when the sidebar package is absent', async () => {
    const { surface } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations } = makeCtx() // no ctx.inject: the optional block is skipped
    surface.apply(ctx)
    for (const inject of slotInjects) inject.fn()

    // no right-sidebar pane tab from any capability surface
    expect(slotRegistrations.filter((registration) => registration.definition.name === 'sidebar.right.pane.tab')).toEqual([])

    // the Badge keeps its popover fallback: no openPanel verb is injected
    const badgeEntry = slotRegistrations.find((registration) => registration.definition.id === 'weir-capability-badge')
    expect(badgeEntry).toBeTruthy()
    const badgeVerbs = badgeEntry.definition.inject('s0')
    expect(badgeVerbs.sessionId).toBe('s0')
    expect(typeof badgeVerbs.fetchReceipt).toBe('function')
    expect('openPanel' in badgeVerbs).toBe(false)
  })

  it('an MCP-only lazy chunk failure leaves the composer Badge and other capability controls mounted', async () => {
    const { surface, reactStub, failChunk } = await loadEntry()
    failChunk('./client.mcp-manager.js', new Error('mcp chunk down'))
    const { ctx, slotInjects, slotRegistrations, localeRegistrations } = makeCtx()
    surface.apply(ctx)
    slotInjects[10].fn()
    const badge = slotRegistrations.find((registration) => registration.definition.id === 'weir-capability-badge')
    reactStub.begin()
    expect(badge.component({ sessionId: 's1' })).toBe(null)
    await flush()
    await flush()
    reactStub.begin()
    const wrapped = badge.component({ sessionId: 's1' })
    expect(wrapped).not.toBe(null)
    expect(typeof wrapped.ManagerPanel).toBe('function')
    expect(wrapped.McpManagerView).toBeUndefined()
    expect(localeRegistrations.some((registration) => registration.ns === 'settings.weir.capability')).toBe(true)
    const direct = wrapped.__type(wrapped)
    expect(direct.__badge.McpManagerView).toBeUndefined()
    expect(typeof direct.__badge.ManagerPanel).toBe('function')
  })
  it('capability read verbs travel as raw gateway calls over the shared connection, never the command channel', async () => {
    const { surface } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations, executed, rpcCalls, connection, eventSubscriptions } = makeCtx()
    surface.apply(ctx)
    slotInjects[10].fn()
    const badgeEntry = slotRegistrations.find((registration) => registration.definition.id === 'weir-capability-badge')
    const verbs = badgeEntry.definition.inject('s7')

    // The raw channel contract: POST /api/<ns>/<method> with { args: { sessionId } },
    // answered with a RemoteResult envelope the verb unwraps (never the bare payload).
    expect(await verbs.fetchReceipt('s7')).toEqual({ status: 'applied', revision: 1, effective: { skills: [], mcpServers: [] }, warnings: [], sid: 's7' })
    expect(await verbs.fetchListing('s7')).toEqual({ skills: [], mcpServers: [] })
    expect(await verbs.fetchConditions('s7')).toEqual({ conditions: [] })
    // The Presets view's two automatic reads ride the same channel
    // (silent-preset-reads); domain statuses like no-workspace arrive as
    // VALUES, not channel fallbacks.
    expect(await verbs.fetchPresets('s7')).toEqual({ presets: [], workspaceKey: 'ws-test' })
    connection.rpcBehavior = (channel, endpoint) => (endpoint.endsWith('/defaultGet') ? { ok: true, value: { status: 'no-workspace' } } : { ok: true, value: {} })
    expect(await verbs.defaultGet('s7')).toEqual({ status: 'no-workspace' })
    connection.rpcBehavior = null
    expect(rpcCalls).toEqual([
      { channel: '/api', endpoint: 'weirCapabilities/receipt', payload: { args: { sessionId: 's7' } } },
      { channel: '/api', endpoint: 'weirCapabilities/list', payload: { args: { sessionId: 's7' } } },
      { channel: '/api', endpoint: 'weirCapabilities/conditions', payload: { args: { sessionId: 's7' } } },
      { channel: '/api', endpoint: 'weirCapabilities/presets', payload: { args: { sessionId: 's7' } } },
      { channel: '/api', endpoint: 'weirCapabilities/defaultGet', payload: { args: { sessionId: 's7' } } },
    ])
    // Frame convergence rides ctx.remote.$on('agent-preset/selected') — the
    // only API that delivers forwarded host events; the session id arg is
    // wrapped into the { sessionId } frame the Badge model matches on.
    const frames = []
    const stop = verbs.subscribeFrames((frame) => frames.push(frame))
    expect(eventSubscriptions).toHaveLength(1)
    expect(eventSubscriptions[0].event).toBe('agent-preset/selected')
    eventSubscriptions[0].listener('s7')
    expect(frames).toEqual([{ sessionId: 's7' }])
    expect(typeof stop).toBe('function')

    // Reads produced ZERO command executions (no session-log events).
    expect(executed).toEqual([])

    // Degraded: the connection is not offered (non-Weir composition) — the
    // Badge settles its unavailable state, the panel its error surface.
    const receiptPayload = { status: 'applied', revision: 2, effective: { skills: ['debugging'], mcpServers: [] }, warnings: [] }
    ctx.get = () => undefined
    expect(await verbs.fetchReceipt('s7')).toBe(null)
    expect(await verbs.fetchListing('s7')).toEqual({ error: true })
    expect(await verbs.fetchConditions('s7')).toEqual({ error: true })

    // Degraded: a failing call maps identically — production failures RESOLVE
    // { ok: false, error } (the gateway folds carrier failures into the
    // envelope); a structural rejection is covered too. Still no commands.
    ctx.get = (name) => (name === 'connection' ? connection : undefined)
    connection.rpcBehavior = (channel, endpoint) => {
      if (endpoint.endsWith('/conditions')) return Promise.reject(new Error('gateway/down'))
      return { ok: false, error: { code: 'gateway/internal', message: 'down' } }
    }
    expect(await verbs.fetchReceipt('s7')).toBe(null)
    expect(await verbs.fetchListing('s7')).toEqual({ error: true })
    expect(await verbs.fetchConditions('s7')).toEqual({ error: true })
    expect(executed).toEqual([])

    // Recovered: a healthy envelope flows through again.
    connection.rpcBehavior = (channel, endpoint) => (endpoint.endsWith('/receipt') ? { ok: true, value: receiptPayload } : { ok: true, value: {} })
    expect(await verbs.fetchReceipt('s7')).toEqual(receiptPayload)
  })

  it('MCP mutations use the independent request channel with exact sessionId/request envelopes', async () => {
    const { surface } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations, executed, rpcCalls, connection } = makeCtx()
    connection.rpcBehavior = (_channel, endpoint) => {
      if (endpoint.endsWith('/batch')) return { ok: true, value: { status: 'partial', items: [] } }
      if (endpoint.endsWith('/mutate')) return { ok: true, value: { status: 'mounted', saved: true } }
      return { ok: false, error: { code: 'gateway/unknown', message: 'unknown endpoint' } }
    }
    surface.apply(ctx)
    slotInjects[10].fn()
    const badgeEntry = slotRegistrations.find((registration) => registration.definition.id === 'weir-capability-badge')
    const verbs = badgeEntry.definition.inject('s7')
    const previewRequest = { action: 'preview', config: { secretValues: { env: { TOKEN: 'client-canary' } } } }
    expect(await verbs.mcpPreview('s7', previewRequest)).toEqual({ status: 'mounted', saved: true })
    expect(await verbs.mcpMutate('s7', { action: 'edit', identity: 'docs', expectedRevision: 4 })).toEqual({ status: 'mounted', saved: true })
    expect(await verbs.mcpBatch('s7', { mode: 'add', document: '{"mcpServers":{}}' })).toEqual({ status: 'partial', items: [] })
    expect(rpcCalls).toEqual([
      { channel: '/api', endpoint: 'weirCapabilityMutations/mutate', payload: { args: { sessionId: 's7', request: previewRequest } } },
      { channel: '/api', endpoint: 'weirCapabilityMutations/mutate', payload: { args: { sessionId: 's7', request: { action: 'edit', identity: 'docs', expectedRevision: 4 } } } },
      { channel: '/api', endpoint: 'weirCapabilityMutations/batch', payload: { args: { sessionId: 's7', request: { mode: 'add', document: '{"mcpServers":{}}' } } } },
    ])
    expect(executed).toEqual([])
  })
  it('a rejecting rpc channel never breaks apply, and the read path settles on its existing fallbacks', async () => {
    const { surface } = await loadEntry()
    const { ctx, localeRegistrations, slotInjects, slotRegistrations, connection } = makeCtx()
    connection.rpc.call = () => Promise.reject(new Error('gateway/down'))
    // the unhandled-rejection guard: a rejected call must be swallowed by the verb
    let unhandled = null
    const onUnhandled = (error) => { unhandled = error }
    process.once('unhandledRejection', onUnhandled)
    surface.apply(ctx) // must not throw
    await flush()
    await flush()
    process.off('unhandledRejection', onUnhandled)
    expect(unhandled).toBeNull()
    // everything else still registered
    expect(localeRegistrations).toHaveLength(1)
    slotInjects[10].fn()
    const badgeEntry = slotRegistrations.find((registration) => registration.definition.id === 'weir-capability-badge')
    const verbs = badgeEntry.definition.inject('s1')
    expect(await verbs.fetchReceipt('s1')).toBe(null)
    expect(await verbs.fetchListing('s1')).toEqual({ error: true })
    expect(await verbs.fetchConditions('s1')).toEqual({ error: true })
  })

  it('Apply verb preserves structured error JSON and honestly degrades non-JSON transport errors', async () => {
    const { surface } = await loadEntry()
    const { ctx, slotInjects, slotRegistrations, executed, localeRegistrations } = makeCtx()
    ctx.remote.commands.execute = async (sid, input) => {
      executed.push({ sid, input })
      return { ok: true, value: { result: { kind: 'error', text: JSON.stringify({ status: 'rejected', reason: 'same-name-conflict', conflicts: [{ name: 'research' }] }) } } }
    }
    surface.apply(ctx)
    slotInjects[10].fn()
    const badge = slotRegistrations.find(item => item.definition.id === 'weir-capability-badge')
    const verbs = badge.definition.inject('s1')
    expect(await verbs.applySelection('s1', { skills: ['research'] })).toEqual({ status: 'rejected', reason: 'same-name-conflict', conflicts: [{ name: 'research' }] })
    expect(executed[0].input).toContain('/capabilities apply ')
    ctx.remote.commands.execute = async () => ({ ok: true, value: { kind: 'error', text: JSON.stringify({ status: 'missing', missing: ['research'] }) } })
    expect(await verbs.applySelection('s1', {})).toEqual({ status: 'missing', missing: ['research'] })
    ctx.remote.commands.execute = async () => ({ ok: true, value: { kind: 'error', text: 'not JSON' } })
    expect(await verbs.applySelection('s1', {})).toBeNull()
    // migrated to the capability chunk's data face (registered on arrival)
    const { exports: capabilityModel } = await loadClientChunk('lib/client.capability-model.js')
    expect(capabilityModel.dictionaries.en['capability.serverSameName']).toContain('{names}')
    expect(capabilityModel.dictionaries.zh['capability.serverMissing']).toContain('{names}')
  })
  it('registers Taste lazily, follows the selected session, and refreshes its polite badge only while visible', async t => {
    const { surface, reactStub, asyncCalls, dispatchWindowEvent } = await loadEntry()
    const base = makeCtx()
    const listeners = new Map(), polls = [], live = [], cleared = []
    const doc = {
      visibilityState: 'visible', body: { appendChild: node => live.push(node) },
      createElement: () => ({ attributes: {}, setAttribute(key, value) { this.attributes[key] = value }, remove() { live.splice(live.indexOf(this), 1) } }),
      addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name),
    }
    const previous = [globalThis.document, globalThis.setInterval, globalThis.clearInterval]
    globalThis.document = doc
    globalThis.setInterval = (fn, delay) => { polls.push({ fn, delay }); return 42 }
    globalThis.clearInterval = id => cleared.push(id)
    t.after(() => { [globalThis.document, globalThis.setInterval, globalThis.clearInterval] = previous })
    base.ctx.locale.bind = ns => (key, values = {}) => (base.localeRegistrations.find(item => item.ns === ns)?.dicts.en[key] ?? key)
      .replace(/\{(\w+)\}/g, (token, name) => values[name] ?? token)
    let counts = { trial: 1, candidate: 1, pendingSuggestions: 1, docSuggestions: 1 }
    let notifications = []
    base.connection.rpcBehavior = (_channel, endpoint) => ({ ok: true, value: { ok: true, value: endpoint === 'weirTaste/listNotifications' ? notifications : { counts } } })
    surface.apply(base.ctx)
    for (const inject of base.slotInjects) inject.fn()
    const panel = base.slotRegistrations.find(item => item.definition.name === 'sidebar.panellist' && item.definition.id === 'weir-taste')
    expect(panel.definition.order).toBe(11)
    expect(panel.definition.label()).toBe('Preferences & Taste')
    const page = base.slotRegistrations.find(item => item.definition.name === 'main' && item.definition.key === 'weir-taste')
    expect(page.definition.children).toEqual({ 'weir-taste.tab': { kind: 'list', scope: 'root' } })
    expect(asyncCalls.some(spec => spec.startsWith('./client.taste-'))).toBe(false)
    const toggle = base.slotRegistrations.find(item => item.definition.name === 'conversation.composer.dock' && item.definition.id === 'weir-taste-auto-answer')
    const card = base.slotRegistrations.find(item => item.definition.name === 'conversation.chat.node' && item.definition.key === 'weir-taste-card')
    expect(toggle.definition.inject('current-session')).toEqual({ sessionId: 'current-session' })
    expect(base.slotRegistrations.filter(item => item.definition.name === 'tool.call.toolview' && item.definition.key === 'ask_user_question')).toHaveLength(0)
    reactStub.begin()
    const icon = panel.component({ size: 16 }).children[0]
    expect(icon.width).toBe(16)
    expect(icon.stroke).toBe('currentColor')
    await flush()
    expect(base.rpcCalls).toEqual([
      { channel: '/api', endpoint: 'weirTaste/overview', payload: { args: { args: { sessionId: 'current-session' } } } },
      { channel: '/api', endpoint: 'weirTaste/listNotifications', payload: { args: { args: { unacknowledgedOnly: true } } } },
    ])
    expect(polls.map(poll => poll.delay)).toEqual([30_000])
    reactStub.begin()
    const badge = panel.component({ size: 16 }).children[1]
    expect(badge.__type(badge)['data-weir-taste-bubble']).toBe('true')
    expect(badge.count).toBe(4)
    expect(live[0].attributes['aria-live']).toBe('polite')
    expect(live[0].textContent).toBe('Preferences & Taste: 4 to review')
    expect(asyncCalls.includes('./client.taste-page.js')).toBe(false)
    doc.visibilityState = 'hidden'
    polls[0].fn()
    dispatchWindowEvent('focus')
    await flush()
    expect(base.rpcCalls).toHaveLength(2)
    doc.visibilityState = 'visible'
    counts = { trial: 1, candidate: 2, docSuggestions: 1 }
    notifications = [{ notificationId: 'trial-1', kind: 'trial_promoted', summary: 'Keep reviews focused' }]
    listeners.get('visibilitychange')()
    await flush()
    expect(live[0].textContent).toBe('Repeated preference now in trial: Keep reviews focused')
    let announcements = 0
    Object.defineProperty(live[0], 'textContent', { configurable: true, set: () => announcements++ })
    dispatchWindowEvent('focus')
    await flush()
    expect(base.rpcCalls).toHaveLength(6)
    expect(announcements).toBe(0)
    expect(live).toHaveLength(1)

    // Use the plug-in effect cleanup, leaving no interval or orphaned live region.
    reactStub.reset()
    reactStub.begin()
    expect(page.component({}).children).toBe('Loading preferences…')
    await flush()
    reactStub.begin()
    const arrived = page.component({})
    expect(arrived.__type.name).toBe('TastePage')
    expect(arrived.getSessionId()).toBe('current-session')
    arrived.publishPendingCount(6, 'current-session')
    expect(announcements).toBe(1)
    arrived.refreshPending()
    await flush()
    expect(base.rpcCalls).toHaveLength(8)
    expect(announcements).toBe(1)
    expect(asyncCalls.filter(spec => spec === './client.taste-model.js')).toHaveLength(1)
    expect(card.definition.inject('next-session')).toEqual({ sessionId: 'next-session' })
    expect(arrived.getSessionId()).toBe('next-session')
    arrived.publishPendingCount(99, 'current-session')
    expect(announcements).toBe(1)
    await flush()
    expect(base.rpcCalls.at(-2).payload.args.args).toEqual({ sessionId: 'next-session' })
    reactStub.reset()
    reactStub.begin()
    expect(toggle.component({ sessionId: 'third-session' })).toBe(null)
    await flush()
    expect(arrived.getSessionId()).toBe('third-session')
    expect(base.rpcCalls.at(-2).payload.args.args).toEqual({ sessionId: 'third-session' })
    base.effectCleanups.get('ui-weir-settings: pending preferences')()
    expect(cleared).toEqual([42])
    expect(listeners.has('visibilitychange')).toBe(false)
    expect(live).toEqual([])
  })

  it('anchors native masking replacements at their commit sequence and shares lazy chunks with the reread card', async () => {
    const { surface, asyncCalls, reactStub } = await loadEntry()
    const base = makeCtx()
    surface.apply(base.ctx)
    const def = base.conversationDefinitions.find(def => def.kind === 'weir-observation-masking')
    const text = '[Weir masked observation] bash: 9000 characters, 8 steps ago. Read the recorded output with reread_observation({"seq":37}).'
    const content = [{ type: 'text', text }]
    const event = { type: 'tool/result', seq: 81, time: 123, surfaceOp: { op: 'replace', startSeq: 37, endSeq: 37 },
      data: { turn: 1, step: 1, message: { toolCallId: 'original', content } } }
    expect(def.match(event)).toEqual({ id: '81', role: 'start' })
    expect(def.match({ ...event, surfaceOp: 'append' })).toBe(null)
    expect(def.match({ ...event, type: 'compaction/prune' })).toBe(null)
    expect(def.match({ ...event, data: { message: { content: [{ type: 'text', text: 'native trim' }] } } })).toBe(null)
    const start = { event, location: { kind: 'step', turn: { turn: 1 }, step: { step: 1 } } }
    const node = def.buildViewNode({ key: 'mask-81', id: '81', state: def.start(null, start), start })
    expect(node).toEqual({ key: 'mask-81', id: '81', kind: 'weir-observation-masking', target: 'chat', location: { kind: 'session' },
      visibility: 'visible', anchorSeq: 81, data: { seq: 81, time: 123, text, callId: 'original' } })
    for (const inject of base.slotInjects) inject.fn()
    const maskingSlot = base.slotRegistrations.find(item => item.definition.key === def.kind)
    const row = maskingSlot.component
    const reader = base.slotRegistrations.find(item => item.definition.key === 'reread_observation').component
    const firstSession = maskingSlot.definition.inject('first-session')
    expect(firstSession).toEqual({ sessionId: 'first-session' })
    expect(asyncCalls.filter(spec => spec.includes('masking-'))).toHaveLength(0)
    reactStub.begin()
    expect(row({ node, ...firstSession })).toBe(null)
    await flush()
    reactStub.begin()
    const arrived = row({ node, ...firstSession })
    expect(arrived.__type.name).toBe('WeirMaskingTimelineRow')
    expect(arrived.model.isObservationPointerContent(content)).toBe(true)
    expect(arrived.runCoordinator.model).toBe(arrived.model)
    reactStub.begin()
    const sameSession = row({ node: { ...node, key: 'mask-83' }, ...firstSession })
    expect(sameSession.runCoordinator).toBe(arrived.runCoordinator)
    reactStub.begin()
    const otherSession = row({ node, ...maskingSlot.definition.inject('second-session') })
    expect(otherSession.runCoordinator).not.toBe(arrived.runCoordinator)
    reactStub.begin()
    expect(row({ node }).runCoordinator).toBe(null)
    base.effectCleanups.get('ui-weir-settings: masking run coordinators')()
    expect(arrived.runCoordinator.disposed).toBe(true)
    expect(otherSession.runCoordinator.disposed).toBe(true)
    reactStub.reset()
    reactStub.begin()
    expect(reader({ phase: 'start' })).toBe(null)
    await flush()
    reactStub.begin()
    expect(reader({ phase: 'start' }).__type.name).toBe('WeirRereadObservationToolView')
    expect(asyncCalls.filter(spec => spec.includes('masking-'))).toEqual(['./client.masking-view.js', './client.masking-model.js'])
    expect(base.localeRegistrations.filter(item => item.ns === 'settings.weir.masking')).toHaveLength(1)
  })

  it('build binds the entry to every chunk digest', () => {
    // Content binding is the red line: the entry header pins each chunk's
    // sha256, so a chunk edit without `pnpm build` fails here
    // deterministically. mtime ordering is deliberately NOT asserted: git
    // relayout (merge/checkout/clone) rewrites mtimes in arbitrary order,
    // which made the old mtime assertion a guaranteed false positive after
    // any lane merge touching lib/ (see client-module-chunking.md).
    const libDir = new URL('../lib/', import.meta.url)
    const chunks = readdirSync(libDir).filter((name) => /^client\..+\.js$/.test(name))
    expect(chunks.length).toBeGreaterThan(0)
    const firstLine = readFileSync(new URL('client.js', libDir), 'utf8').split('\n')[0]
    const manifest = JSON.parse(firstLine.replace('// Weir client chunks: ', ''))
    expect(Object.keys(manifest).sort()).toEqual([...chunks].sort())
    for (const name of chunks) {
      expect(manifest[name], `${name} differs from the manifest — run pnpm build`)
        .toBe(createHash('sha256').update(readFileSync(new URL(name, libDir))).digest('hex'))
    }
  })

  it('chunk dictionaries register per namespace on arrival, effect-owned, never duplicating a (namespace, locale) pair', async () => {
    const { surface, reactStub } = await loadEntry()
    // A fake locale service enforcing the real register contract (DSH
    // dsh-client-locale): a duplicate (namespace, locale) pair throws
    // synchronously; the disposer frees the pair.
    const occupied = new Set()
    const events = []
    const effectCleanups = []
    const base = makeCtx()
    const registrations = base.localeRegistrations
    base.ctx.locale.register = (ns, dicts) => {
      for (const locale of Object.keys(dicts)) {
        if (occupied.has(`${ns}/${locale}`)) throw new Error(`locale namespace "${ns}" already has locale "${locale}"`)
      }
      for (const locale of Object.keys(dicts)) occupied.add(`${ns}/${locale}`)
      events.push(`register:${ns}`)
      registrations.push({ ns, dicts })
      return () => {
        for (const locale of Object.keys(dicts)) occupied.delete(`${ns}/${locale}`)
        events.push(`dispose:${ns}`)
      }
    }
    base.ctx.effect = (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      return () => {}
    }
    const sidebarSlotRegistrations = []
    const sidebarScope = {
      effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') effectCleanups.push(cleanup); return () => {} },
      sidebarRightTabs: { register: () => () => {} },
      slots: { register: (definition, component) => { sidebarSlotRegistrations.push({ definition, component }); return () => {} } },
      locale: { bind: () => (key) => key },
    }
    base.ctx.inject = (names, fn) => {
      if (Array.isArray(names) && names.includes('sidebarRightTabs')) fn(sidebarScope)
      return () => {}
    }

    surface.apply(base.ctx)
    expect(events).toEqual(['register:settings.weir'])

    // the settings batch arrival merges every slice into ONE page registration
    base.whileServedCalls[0].register(new Set(['weir-settings']))
    const itemInject = base.slotInjects.find((inject) => inject.name === 'settings.weir.item')
    itemInject.fn()
    const item = base.slotRegistrations.find((registration) => registration.definition.name === 'settings.weir.item')
    reactStub.begin()
    item.component({ view: 'form', t: (key) => key })
    await flush()
    expect(events).toEqual(['register:settings.weir', 'register:settings.weir.taste', 'register:settings.weir.page'])
    const pageRegistration = registrations.find((registration) => registration.ns === 'settings.weir.page')
    for (const slice of ['settingsPage', 'chain', 'robash', 'lsp', 'notifyPermissions']) {
      expect(pageRegistration.dicts.en[`pageSentinel.${slice}`], `page merge carries the ${slice} slice`).toBe(`${slice} en`)
      expect(pageRegistration.dicts.zh[`pageSentinel.${slice}`], `page merge carries the ${slice} zh slice`).toBe(`${slice} zh`)
    }

    // chunk re-arrival inside one apply: the badge batch and the pane batch
    // both carry the capability namespace — exactly one registration survives
    for (const inject of base.slotInjects) inject.fn()
    const badge = base.slotRegistrations.find((registration) => registration.definition.id === 'weir-capability-badge')
    // the react stub's hook state is per test: reset between different components
    reactStub.reset()
    reactStub.begin()
    badge.component({ sessionId: 's1', t: (key) => key })
    const capabilityPane = sidebarSlotRegistrations.find((registration) => registration.definition.key === 'weir-capabilities')
    reactStub.reset()
    reactStub.begin()
    capabilityPane.component({ sessionId: 's1', t: (key) => key })
    const blackboardPane = sidebarSlotRegistrations.find((registration) => registration.definition.key === 'weir-blackboard')
    reactStub.reset()
    reactStub.begin()
    blackboardPane.component({ sessionId: 's1', t: (key) => key })
    await flush()
    await flush()
    expect(events.filter((event) => event === 'register:settings.weir.capability')).toHaveLength(1)
    expect(events.filter((event) => event === 'register:settings.weir.blackboard')).toHaveLength(1)
    expect(events.filter((event) => event.startsWith('register:'))).toHaveLength(5)

    // fiber unload: the effect disposers free every pair before any
    // re-registration (the HMR/restart ordering contract)
    for (const dispose of effectCleanups) dispose()
    expect([...occupied]).toEqual([])

    // second apply (the HMR shape): registers everything again, never throws —
    // round 2's registers come strictly after round 1's disposes
    const base2 = makeCtx()
    base2.ctx.locale.register = base.ctx.locale.register
    surface.apply(base2.ctx)
    expect(registrations[registrations.length - 1].ns).toBe('settings.weir')
    const lastDispose = events.lastIndexOf('dispose:settings.weir')
    expect(lastDispose).toBeGreaterThan(-1)
    expect(events.indexOf('register:settings.weir', lastDispose)).toBeGreaterThan(lastDispose)

    // the negative witness: a second apply WITHOUT the disposal throws on the
    // duplicate pair — the contract the effect ownership defends
    expect(() => surface.apply(base2.ctx)).toThrow(/already has locale/)
  })

  it('dictionary union pin: entry NS keys ∪ chunk data-face keys reproduce the pre-move dictionaries key-for-key', async () => {
    // The frozen key set: any key dropped in a future edit
    // of the data faces or the entry dictionary reddens here (the design's
    // 键集并集 pin), and any cross-slice duplicate inside the page merge would
    // silently shadow — pinned too.
    const GOLDEN_KEYS = [
    'blackboard.applying',
    'blackboard.back',
    'blackboard.cancel',
    'blackboard.content',
    'blackboard.contention',
    'blackboard.created',
    'blackboard.delete',
    'blackboard.deleteConfirm',
    'blackboard.deleted',
    'blackboard.deleting',
    'blackboard.dismiss',
    'blackboard.edit',
    'blackboard.editorNew',
    'blackboard.empty',
    'blackboard.emptyDesc',
    'blackboard.entries',
    'blackboard.error',
    'blackboard.filterAll',
    'blackboard.formKey',
    'blackboard.formKeyInvalid',
    'blackboard.formRequired',
    'blackboard.formSummaryPlaceholder',
    'blackboard.formSupersedes',
    'blackboard.formSupersedesPlaceholder',
    'blackboard.formSupersedesSelf',
    'blackboard.formType',
    'blackboard.gone',
    'blackboard.goneDesc',
    'blackboard.loading',
    'blackboard.new',
    'blackboard.noMatch',
    'blackboard.parentBoard',
    'blackboard.promote',
    'blackboard.promoteDisabled',
    'blackboard.promoted',
    'blackboard.promotedReadonly',
    'blackboard.promotedReadonlyDetail',
    'blackboard.promotedTo',
    'blackboard.promotionRequested',
    'blackboard.reacquire',
    'blackboard.refresh',
    'blackboard.released',
    'blackboard.retry',
    'blackboard.rowMeta',
    'blackboard.save',
    'blackboard.saved',
    'blackboard.saving',
    'blackboard.search',
    'blackboard.summary',
    'blackboard.superseded',
    'blackboard.supersededBy',
    'blackboard.supersedes',
    'blackboard.title',
    'blackboard.tokenExpired',
    'blackboard.tokenExpiredShort',
    'blackboard.tokenHeld',
    'blackboard.type.contract',
    'blackboard.type.deadend',
    'blackboard.type.map',
    'blackboard.type.recipe',
    'blackboard.type.why',
    'blackboard.type.wiring',
    'blackboard.unavailable',
    'blackboard.updated',
    'blackboard.watch',
    'blackboard.watching',
    'blackboard.watchingState',
    'blackboardGuideDescription',
    'blackboardGuideTitle',
    'blackboardTabLabel',
    'capability.acceptedUnknown',
    'capability.applied',
    'capability.appliedSkipped',
    'capability.apply',
    'capability.applying',
    'capability.badge',
    'capability.close',
    'capability.confirmUnknownOverwrite',
    'capability.conflict',
    'capability.conflictState',
    'capability.diff.addMcp',
    'capability.diff.addSkills',
    'capability.diff.removeMcp',
    'capability.diff.removeSkills',
    'capability.discard',
    'capability.effectiveUnknown',
    'capability.effectiveUnknownDetail',
    'capability.effectiveUnknownShort',
    'capability.error',
    'capability.failed',
    'capability.inventoryUnavailableName',
    'capability.loading',
    'capability.mcp.add',
    'capability.mcp.addConfirm',
    'capability.mcp.adding',
    'capability.mcp.args',
    'capability.mcp.cancel',
    'capability.mcp.command',
    'capability.mcp.errorIdentityInvalid',
    'capability.mcp.errorRequired',
    'capability.mcp.boundary',
    'capability.mcp.unavailableView',
    'capability.mcp.unavailableRegistry',
    'capability.mcp.stale',
    'capability.mcp.refresh',
    'capability.mcp.pasteJson',
    'capability.mcp.secretArgIndex',
    'capability.mcp.secretKey',
    'capability.mcp.secretAction',
    'capability.mcp.keep',
    'capability.mcp.replace',
    'capability.mcp.removeSecret',
    'capability.mcp.secretSource',
    'capability.mcp.secretValueSource',
    'capability.mcp.secretRefSource',
    'capability.mcp.removeRow',
    'capability.mcp.ref',
    'capability.mcp.secretBlankKeep',
    'capability.mcp.secretValue',
    'capability.mcp.prefix',
    'capability.mcp.addSecret',
    'capability.mcp.saved',
    'capability.mcp.notAttempted',
    'capability.mcp.defaultRemoved',
    'capability.mcp.discovery',
    'capability.mcp.nonAtomic',
    'capability.mcp.planDigest',
    'capability.mcp.editTitle',
    'capability.mcp.transport',
    'capability.mcp.basic',
    'capability.mcp.advanced',
    'capability.mcp.serverName',
    'capability.mcp.argsJson',
    'capability.mcp.cwd',
    'capability.mcp.sensitiveConfigured',
    'capability.mcp.urlMode',
    'capability.mcp.urlLiteral',
    'capability.mcp.urlRef',
    'capability.mcp.url',
    'capability.mcp.namespacePending',
    'capability.mcp.preview',
    'capability.mcp.recover',
    'capability.mcp.confirm',
    'capability.mcp.test',
    'capability.mcp.pasteTitle',
    'capability.mcp.pasteLabel',
    'capability.mcp.tooLarge',
    'capability.mcp.confirmBatch',
    'capability.mcp.retryEdit',
    'capability.mcp.selectSession',
    'capability.mcp.default',
    'capability.mcp.selected',
    'capability.mcp.toolsUnknown',
    'capability.mcp.toolsCount',
    'capability.mcp.liveUnknown',
    'capability.mcp.lastMount',
    'capability.mcp.lastTest',
    'capability.mcp.edit',
    'capability.mcp.restart',
    'capability.mcp.defaultOff',
    'capability.mcp.defaultOn',
    'capability.mcp.remove',
    'capability.mcp.pending',
    'capability.mcp.removeTitle',
    'capability.mcp.namespaceTitle',
    'capability.mcp.batchTitle',
    'capability.mcp.removeConfirm',
    'capability.mcp.namespaceConfirm',
    'capability.mcp.batchConfirm',
    'capability.mcp.removeConfirmButton',
    'capability.mcp.credentials-unavailable',
    'capability.mcp.ephemeral-loader-unavailable',
    'capability.mcp.groupManaged',
    'capability.mcp.groupUnmanaged',
    'capability.mcp.identity',
    'capability.mcp.label',
    'capability.mcp.none',
    'capability.mcp.stateMounted',
    'capability.mcp.stateRegistered',
    'capability.mcp.unmanagedHint',
    'capability.missing',
    'capability.missingAction',
    'capability.noSkills',
    'capability.pending',
    'capability.presets.appliedReceiptMissing',
    'capability.presets.appliedUnavailable',
    'capability.presets.cancel',
    'capability.presets.clearing',
    'capability.presets.close',
    'capability.presets.collisionCancel',
    'capability.presets.collisionCoexist',
    'capability.presets.collisionReplace',
    'capability.presets.confirmAgain',
    'capability.presets.copied',
    'capability.presets.copy',
    'capability.presets.counts',
    'capability.presets.countsUnresolved',
    'capability.presets.currentRevision',
    'capability.presets.defaultClearConfirm',
    'capability.presets.defaultClearConfirmButton',
    'capability.presets.defaultClearFailed',
    'capability.presets.defaultClearOpen',
    'capability.presets.defaultCleared',
    'capability.presets.defaultEmpty',
    'capability.presets.defaultEntries',
    'capability.presets.defaultNone',
    'capability.presets.defaultSaveConfirm',
    'capability.presets.defaultSaveConfirmButton',
    'capability.presets.defaultSaveFailed',
    'capability.presets.defaultSaveOpen',
    'capability.presets.defaultSaved',
    'capability.presets.defaultTitle',
    'capability.presets.defaultUnavailable',
    'capability.presets.defaultUnresolved',
    'capability.presets.delete',
    'capability.presets.deleteConfirm',
    'capability.presets.deleteConfirmButton',
    'capability.presets.deleteFailed',
    'capability.presets.deleted',
    'capability.presets.deleting',
    'capability.presets.downloaded',
    'capability.presets.editConflict',
    'capability.presets.editTarget',
    'capability.presets.emptyGlobal',
    'capability.presets.emptyWorkspace',
    'capability.presets.errorName',
    'capability.presets.export',
    'capability.presets.exportDownload',
    'capability.presets.exportFailed',
    'capability.presets.exportLabel',
    'capability.presets.fromApplied',
    'capability.presets.fromDraft',
    'capability.presets.gone',
    'capability.presets.groupGlobal',
    'capability.presets.groupWorkspace',
    'capability.presets.groupWorkspaceNone',
    'capability.presets.importCollision',
    'capability.presets.importCollisionDecision',
    'capability.presets.importConfirm',
    'capability.presets.importFailed',
    'capability.presets.importFiles',
    'capability.presets.importInstallFailed',
    'capability.presets.importInstalledNote',
    'capability.presets.importInvalidJson',
    'capability.presets.importNameConflict',
    'capability.presets.importNoInstalls',
    'capability.presets.importNoTargetRoot',
    'capability.presets.importOpen',
    'capability.presets.importPartial',
    'capability.presets.importPlaceholder',
    'capability.presets.importRejected',
    'capability.presets.importResultTitle',
    'capability.presets.importSubmit',
    'capability.presets.importSummaryTitle',
    'capability.presets.importUnresolvedTitle',
    'capability.presets.imported',
    'capability.presets.importedPackage',
    'capability.presets.importing',
    'capability.presets.load',
    'capability.presets.loadFailed',
    'capability.presets.loaded',
    'capability.presets.loadedUnresolved',
    'capability.presets.loading',
    'capability.presets.locked',
    'capability.presets.missingSelection',
    'capability.presets.name',
    'capability.presets.nameConflict',
    'capability.presets.namespace',
    'capability.presets.needsReceipt',
    'capability.presets.newName',
    'capability.presets.noWorkspace',
    'capability.presets.noneKnown',
    'capability.presets.rename',
    'capability.presets.renameCollision',
    'capability.presets.renameHint',
    'capability.presets.renameRow',
    'capability.presets.renameSubmit',
    'capability.presets.renamed',
    'capability.presets.replace',
    'capability.presets.replaceTarget',
    'capability.presets.replaced',
    'capability.presets.resaveConfirm',
    'capability.presets.resaveRow',
    'capability.presets.resaveSubmit',
    'capability.presets.resaved',
    'capability.presets.revisionConflict',
    'capability.presets.save',
    'capability.presets.saveFailed',
    'capability.presets.saveOpen',
    'capability.presets.saved',
    'capability.presets.saving',
    'capability.presets.scopeGlobal',
    'capability.presets.scopeProject',
    'capability.presets.scopeUser',
    'capability.presets.scopeWorkspace',
    'capability.presets.source',
    'capability.presets.sourceChanged',
    'capability.presets.sourceUnavailable',
    'capability.presets.unavailable',
    'capability.presets.uncertain',
    'capability.presets.unreadable',
    'capability.presets.unsupported',
    'capability.removeName',
    'capability.replaceName',
    'capability.sameNameWarning',
    'capability.search',
    'capability.serverMissing',
    'capability.serverSameName',
    'capability.sourceNumber',
    'capability.sourceUnknown',
    'capability.tab.mcp',
    'capability.tab.presets',
    'capability.tab.skills',
    'capability.unavailable',
    'capability.unavailable.short',
    'capability.unknownLegacyName',
    'capability.unknownName',
    'capability.unknownOverwriteRisk',
    'capability.unmanaged',
    'capability.unresolvedNameTitle',
    'capability.unresolvedNameWarning',
    'capability.unsupported',
    'capabilityGuideDescription',
    'capabilityGuideTitle',
    'capabilityTabLabel',
    'catalogEmpty',
    'catalogFailed',
    'catalogLoading',
    'chainAddRung',
    'chainAgentPanelHint',
    'chainAgent_advisor',
    'chainAgent_advisor_desc',
    'chainAgent_finder',
    'chainAgent_finder_desc',
    'chainAgent_scholar',
    'chainAgent_scholar_desc',
    'chainCancel',
    'chainCategory_architect',
    'chainCategory_architect_desc',
    'chainCategory_artistry',
    'chainCategory_artistry_desc',
    'chainCategory_deep',
    'chainCategory_deep-plus',
    'chainCategory_deep-plus_desc',
    'chainCategory_deep_desc',
    'chainCategory_general-high',
    'chainCategory_general-high_desc',
    'chainCategory_general-low',
    'chainCategory_general-low_desc',
    'chainCategory_quick',
    'chainCategory_quick_desc',
    'chainCategory_visual',
    'chainCategory_visual_desc',
    'chainCategory_writing',
    'chainCategory_writing_desc',
    'chainClear',
    'chainEdit',
    'chainPanelHint',
    'chainRemove',
    'chainConfigured',
    'chainSession',
    'chainCaller',
    'chainPrimary',
    'chainFallback',
    'chainDraftHint',
    'chainMissingProvider',
    'chainMissingModel',
    'chainMissingBoth',
    'chainApply',
    'chainSave',
    'delegateAgentChains',
    'delegateAgentChainsHint',
    'delegateCategoryChains',
    'delegateCategoryChainsHint',
    'delegateDisabledCategories',
    'delegateDisabledCategoriesHint',
    'description',
    'disabledCategoriesCount',
    'disabledCategoriesInvalid',
    'disabledCategoriesPanelHint',
    'discardChanges',
    'effortProviderDefault',
    'fileLeaseDegradedHint',
    'fileLeaseEmpty',
    'fileLeaseLabel',
    'fileLeaseMine',
    'fileLeaseOthers',
    'fileLeaseLoading', 'fileLeaseStale', 'fileLeaseUnknown',
    'fileLeaseRetainedFor',
    'fileLeaseState_degraded',
    'fileLeaseState_holding',
    'groupEditing',
    'groupGuard',
    'groupIntent',
    'groupLsp',
    'groupNotify',
    'groupRobash',
    'groupRoutingAgents',
    'groupRoutingCategories',
    'groupRoutingSupervision',
    'groupTodo',
    'groupWorktree',
    'guardEnabled',
    'guardEnabledHint',
    'guardHardThreshold',
    'guardHardThresholdHint',
    'guardObservationMaskingEnabled',
    'guardObservationMaskingEnabledHint',
    'guardSoftThreshold',
    'guardSoftThresholdHint',
    'hashEditCodeLabel',
    'hashEditCollapse',
    'hashEditCollapseAria',
    'hashEditCopied',
    'hashEditCopy',
    'hashEditExpand',
    'hashEditExpandAria',
    'hashEditFailed',
    'hashEditInput',
    'hashEditOutput',
    'hashEditPlanned',
    'hashEditPreparing',
    'hashEditRunning',
    'hashEditStopped',
    'hashEditTitle',
    'hashEditUnwrap',
    'hashEditWrap',
    'hashlineBlockAutoGenerated',
    'hashlineBlockAutoGeneratedHint',
    'hashlineHideStockEdit',
    'hashlineHideStockEditHint',
    'intentGateClassifier',
    'intentGateClassifierHint',
    'intentGateClassifierOptionJev',
    'intentGateClassifierOptionLlm',
    'intentGateClassifierOptionRegex',
    'intentGateModel',
    'intentGateModelHint',
    'intentGateProvider',
    'intentGateProviderHint',
    'intentGateReasoningEffort',
    'intentGateReasoningEffortHint',
    'intentGateTimeoutMs',
    'intentGateTimeoutMsHint',
    'invalidValue',
    'jevApiKeyEnv',
    'jevApiKeyEnvHint',
    'jevEndpoint',
    'jevEndpointHint',
    'jevModel',
    'jevModelHint',
    'loadFailed',
    'loading',
    'lspEnabled',
    'lspEnabledHint',
    'lspFamily_bash',
    'lspFamily_cpp',
    'lspFamily_css',
    'lspFamily_dockerfile',
    'lspFamily_go',
    'lspFamily_html',
    'lspFamily_json',
    'lspFamily_lua',
    'lspFamily_markdown',
    'lspFamily_python',
    'lspFamily_rust',
    'lspFamily_typescript',
    'lspFamily_yaml',
    'lspManager',
    'lspManagerAddServer',
    'lspManagerArgs',
    'lspManagerCancel',
    'lspManagerCommand',
    'lspManagerConfirmInstall',
    'lspManagerCustom',
    'lspManagerCustomHint',
    'lspManagerExitCode',
    'lspManagerFailed',
    'lspManagerFamily',
    'lspManagerHint',
    'lspManagerInstall',
    'lspManagerInstallCmd',
    'lspManagerInstalled',
    'lspManagerInstallerMissing',
    'lspManagerInstalling',
    'lspManagerInvalidJson',
    'lspManagerLoading',
    'lspManagerMissing',
    'lspManagerPendingStatus',
    'lspManagerRemove',
    'lspManagerRetry',
    'lspManagerTimedOut',
    'lspManagerUnavailable',
    'lspServers',
    'lspServersHint',
    'lspToggleLabel',
    'lspToggleTitle',
    'modelEmpty',
    'notifyEnabled',
    'notifyEnabledHint',
    'notifyForeground',
    'notifyForegroundHint',
    'notifyForegroundOptionAlways',
    'notifyForegroundOptionSkip',
    'notifyMinTurnSeconds',
    'notifyMinTurnSecondsHint',
    'notifyOnAttention',
    'notifyOnAttentionHint',
    'notifyOnComplete',
    'notifyOnCompleteHint',
    'notifyPermBestEffort',
    'notifyPermChecking',
    'notifyPermClose',
    'notifyPermConfirm',
    'notifyPermDescription',
    'notifyPermDetails',
    'notifyPermError',
    'notifyPermFailed',
    'notifyPermFocusNote',
    'notifyPermManualPath',
    'notifyPermNotSeen',
    'notifyPermOpenHint',
    'notifyPermOpenSettings',
    'notifyPermOpening',
    'notifyPermReason_alerts-allowed',
    'notifyPermReason_default',
    'notifyPermReason_no-record',
    'notifyPermReason_not-allowed',
    'notifyPermReason_unreadable',
    'notifyPermRecheck',
    'notifyPermRetry',
    'notifyPermSeen',
    'notifyPermSeenNo',
    'notifyPermSeenYes',
    'notifyPermSendAgain',
    'notifyPermSendTest',
    'notifyPermSending',
    'notifyPermState_denied',
    'notifyPermState_granted',
    'notifyPermState_unknown',
    'notifyPermTitle',
    'notifyPermWaiting',
    'notifyPermissions',
    'notifyPermissionsHint',
    'notifyPermissionsOpen',
    'notifySound',
    'notifySoundHint',
    'notifyWebDeniedHint',
    'notifyWebPerm_default',
    'notifyWebPerm_denied',
    'notifyWebPerm_granted',
    'notifyWebPermission',
    'notifyWebUnsupported',
    'overridden',
    'pendingChanges',
    'pickerEffort',
    'pickerModel',
    'pickerUnavailable',
    'providerEmpty',
    'readOnly',
    'reset',
    'restartReminderAcknowledge',
    'restartReminderBody',
    'restartReminderDismiss',
    'restartReminderTitle',
    'restartRequired',
    'robashAllow',
    'robashAllowHint',
    'robashDeny',
    'robashDenyHint',
    'robashEnabled',
    'robashEnabledHint',
    'robashGitAllow',
    'robashGitAllowHint',
    'robashListAdd',
    'robashListEntries',
    'robashListEntryPlaceholder',
    'robashListInvalid',
    'robashListPanelHint',
    'robashPwshAllow',
    'robashPwshAllowHint',
    'robashPwshDeny',
    'robashPwshDenyHint',
    'routingDescription',
    'routingTitle',
    'save',
    'saveFailed',
    'saving',
    'supervisionInitialBackoffMs',
    'supervisionInitialBackoffMsHint',
    'supervisionMaxBackoffMs',
    'supervisionMaxBackoffMsHint',
    'supervisionMaxRetries',
    'supervisionMaxRetriesHint',
    'title',
    'todoEnabled',
    'todoEnabledHint',
    'todoErrorRetryMax',
    'todoErrorRetryMaxHint',
    'todoMaxConsecutive',
    'todoMaxConsecutiveHint',
    'unavailable',
    'worktreeAbandon',
    'worktreeAbandonConfirm',
    'worktreeActionFailed',
    'worktreeActionUnavailable',
    'worktreeAheadBehind',
    'worktreeApproveLabel',
    'worktreeApproveOptionAutoClean',
    'worktreeApproveOptionAutoKeep',
    'worktreeApproveOptionManual',
    'worktreeApproveTitle',
    'worktreeAutoApprove',
    'worktreeAutoApproveHint',
    'worktreeAutoApproveOptionAuto-clean',
    'worktreeAutoApproveOptionAuto-keep',
    'worktreeAutoApproveOptionManual',
    'worktreeAutoSetup',
    'worktreeAutoSetupHint',
    'worktreeBaseMoved',
    'worktreeCancel',
    'worktreeCleanup',
    'worktreeCleanupAll',
    'worktreeCleanupAllConfirm',
    'worktreeCleanupWorktree',
    'worktreeConfigAdd',
    'worktreeConfigChecks',
    'worktreeConfigHint',
    'worktreeConfigName',
    'worktreeConfigRemove',
    'worktreeConfigRun',
    'worktreeConfigSave',
    'worktreeConfigSetup',
    'worktreeConfigure',
    'worktreeConflicts',
    'worktreeCopyPath',
    'worktreeDiffUnavailable',
    'worktreeDisabled',
    'worktreeEmpty',
    'worktreeEmptyBody',
    'worktreeEmptyTitle',
    'worktreeEnabled',
    'worktreeEnabledHint',
    'worktreeExcludeMissing',
    'worktreeExcludeOk',
    'worktreeExitCode',
    'worktreeFiles',
    'worktreeFlatInput',
    'worktreeFlatOutput',
    'worktreeGuideDescription',
    'worktreeGuideTitle',
    'worktreeHideDiff',
    'worktreeHideHistory',
    'worktreeInitParseFailed',
    'worktreeLand',
    'worktreeLandConfirm',
    'worktreeLoadFailed',
    'worktreeLoading',
    'worktreeMaxActive',
    'worktreeMaxActiveHint',
    'worktreeMergeCommit',
    'worktreeModeLabel',
    'worktreeModeTitle',
    'worktreeModeUnavailable',
    'worktreeNextLabel',
    'worktreeNext_delegate',
    'worktreeNext_worktree_check',
    'worktreeNext_worktree_cleanup',
    'worktreeNext_worktree_land',
    'worktreeNoChanges',
    'worktreeRecheck',
    'worktreeRefresh',
    'worktreeRetrySetup',
    'worktreeRoot',
    'worktreeRootHint',
    'worktreeShowHistory',
    'worktreeSkipSetup',
    'worktreeStaleData',
    'worktreeState_abandoned',
    'worktreeState_awaiting_approval',
    'worktreeState_branch_moved',
    'worktreeState_check_failed',
    'worktreeState_checking',
    'worktreeState_cleaned',
    'worktreeState_conflicted',
    'worktreeState_declined',
    'worktreeState_dirty',
    'worktreeState_kept',
    'worktreeState_landable',
    'worktreeState_landed',
    'worktreeState_no_commits',
    'worktreeState_preparing',
    'worktreeState_ready',
    'worktreeState_setup_failed',
    'worktreeState_working',
    'worktreeTabLabel',
    'worktreeTool_worktree_abandon',
    'worktreeTool_worktree_check',
    'worktreeTool_worktree_cleanup',
    'worktreeTool_worktree_land',
    'worktreeTool_worktree_open',
    'worktreeTool_worktree_watch',
    'worktreeTool_worktree_scope',
    'worktreeScopeAdded',
    'worktreeScopeUnchanged',
    'worktreeUnavailable',
    'worktreeUnmanaged',
    'worktreeVerificationOff',
    'worktreeVerificationOn',
    'worktreeViewDiff',
    'worktreeWait_check_complete',
    'worktreeWait_child_settle',
    'worktreeWait_lane_ready',
    'worktreeWait_user',
    'worktreeWatchExpires',
    'worktreeWatchHit',
    'worktreeWatchStates',
    'worktreeWatchTimeoutMinutes',
    'worktreeWatchTimeoutMinutesHint',
    'worktreeWatching',
    // the edit-lock conversation cards' data face (edit-lock-tool-cards D3);
    // the seven tool titles also live in NS for the pre-arrival placeholder
    'leaseToolClaimedPaths',
    'leaseToolCode',
    'leaseToolDegraded',
    'leaseToolErrorText',
    'leaseToolFailedDetail',
    'leaseToolHeldUntil',
    'leaseToolHolder',
    'leaseToolHolderUnknown',
    'leaseToolLapsed',
    'leaseToolMine',
    'leaseToolMineEmpty',
    'leaseToolNotOwnedPaths',
    'leaseToolNothingClaimed',
    'leaseToolNothingHeld',
    'leaseToolNothingReleased',
    'leaseToolOthers',
    'leaseToolPendingDetail',
    'leaseToolPendingExpires',
    'leaseToolRawOutput',
    'leaseToolReadAt',
    'leaseToolReleasedPaths',
    'leaseToolReplyDeclined',
    'leaseToolReplyTransferred',
    'leaseToolRequest',
    'leaseToolRequestedPaths',
    'leaseToolRunning',
    'leaseToolSnapshot',
    'leaseToolState_cancelled',
    'leaseToolState_claimed',
    'leaseToolState_declined',
    'leaseToolState_degraded',
    'leaseToolState_failed',
    'leaseToolState_free',
    'leaseToolState_held',
    'leaseToolState_pending',
    'leaseToolState_raw',
    'leaseToolState_released',
    'leaseToolState_reset',
    'leaseToolState_running',
    'leaseToolState_self',
    'leaseToolState_status',
    'leaseToolState_stopped',
    'leaseToolState_transferred',
    'leaseToolState_unsupported',
    'leaseToolState_watch_released',
    'leaseToolState_watching',
    'leaseToolStatusSummary',
    'leaseToolStealFree',
    'leaseToolStealSelf',
    'leaseToolStoppedDetail',
    'leaseToolTitle_edit_lock_acquire',
    'leaseToolTitle_edit_lock_hold',
    'leaseToolTitle_edit_lock_release',
    'leaseToolTitle_edit_lock_reply',
    'leaseToolTitle_edit_lock_status',
    'leaseToolTitle_edit_lock_try_steal',
    'leaseToolTitle_edit_lock_watch',
    'leaseToolTitle_unknown',
    'leaseToolUntil',
    'leaseToolValidUntil',
    'leaseToolWatchCancelled',
    'leaseToolWatchFree',
    'leaseToolWatchNote',
    'leaseToolWatchReleased',
    'leaseToolWatchReset',
    'leaseToolWatchSelf',
    'leaseToolWatchUnsupported',
    'leaseToolWatchWaiting',
    'groupTasteBasics', 'groupTasteAdvanced', 'tasteDescription', 'tasteAdvancedHint',
    'tasteLearningEnabled', 'tasteLearningEnabledHint', 'tasteAutoAnswerDefault', 'tasteAutoAnswerDefaultHint',
    'tasteSidecarChain', 'tasteSidecarChainHint', 'tasteHotMaxEntries', 'tasteHotMaxEntriesHint',
    'tasteHotMaxTokens', 'tasteHotMaxTokensHint', 'tasteGraceMinMs', 'tasteGraceMinMsHint',
    'tasteGraceMaxMs', 'tasteGraceMaxMsHint', 'tasteTimeoutMs', 'tasteTimeoutMsHint',
    // Taste shell, visual sidecar editor, and management page.
    'tasteTitle', 'tastePanelLabel', 'tasteLoading', 'tasteReadFailed',
    'modesTitle', 'modesLoading', 'modesLoadFailed',
    'tastePendingBubbleTitle', 'tastePendingAnnounce', 'tasteChainProvider', 'tasteChainModel',
    'tasteChainEffort', 'tasteChainIncomplete', 'tastePageTitle', 'tastePageSummaryGlobal',
    'tastePageSummaryWorkspace', 'tastePageSummaryAll', 'tasteNewPreference', 'tasteLoadFailed',
    'tasteRetry', 'tasteActionFailed', 'tasteRevisionConflict', 'tasteConfirmChanged', 'tasteDialogFailed',
    'tasteTabActive', 'tasteTabPending', 'tasteTabInactive', 'tasteLegacyBannerTitle',
    'tasteLegacyBannerBody', 'tasteLegacyImportButton', 'tasteLegacyConfirmTitle', 'tasteLegacyConfirmBody',
    'tasteLegacyConfirmAction', 'tasteLegacyResult', 'tasteLegacyReviewButton',
    'tasteHistoryFailed', 'tasteNotifications', 'tasteLocate', 'tasteMissing', 'tasteRestoreFilters',
    'tasteOutside', 'tasteSavedRefresh', 'tasteRefresh', 'tasteTrialsOnly',
    'tasteTrialActive', 'tasteMatches', 'tasteNoMatches', 'tasteSearchPending',
    'tasteSearchInactive', 'tasteSearchHistory', 'tasteLoadedHistory', 'tasteRemoveFilter',
    'tasteEditRow', 'tasteMore', 'tasteRowHint', 'tasteUpdate',
    'tasteDocument', 'tasteNotActive', 'tasteNotMerged', 'tasteEntrySources',
    'tasteSame', 'tasteFieldStatus', 'tasteUsage', 'tasteCurrentScope',
    'tasteRemoved',
    'tasteDecayTitle', 'tasteDecayBadge', 'tasteDecayOverridden', 'tasteDecayUnused', 'tasteSyncButton',
    'tasteSyncMarkdown', 'tasteSyncBackup', 'tasteSyncOps', 'tasteSyncMarkdownSaved', 'tasteSyncBackupSaved', 'tasteSyncOpsSaved',
    'tasteSyncPreview', 'tasteSyncCopy', 'tasteSyncOpenImport', 'tasteSyncSubmit', 'tasteSyncFile', 'tasteSyncPaste',
    'tasteSyncImported', 'tasteSyncInvalid', 'tasteSyncFileFailed', 'tasteSyncTooLarge', 'tasteSyncExportTooLarge', 'tasteSyncWriteFailed',
    'tasteSyncDialogTitle', 'tasteSyncDialogDesc',
    'tasteBindings', 'tasteBindingPending', 'tasteBindingGroup', 'tasteBindingGroupCount', 'tasteBindingCurrent',
    'tasteBindingPendingHint', 'tasteBindingTarget', 'tasteBindingChoose', 'tasteBindingAction', 'tasteBindingConfirmTitle',
    'tasteBindingConfirm', 'tasteBindingMove', 'tasteBindingRelease', 'tasteBindingDisplace', 'tasteBindingSaved',
    'tasteBindingStale', 'tasteBindingWorkspaceMissing', 'tasteBindingGroupMissing',
    'tasteNoticeTitle', 'tasteNoticeTrialCreated', 'tasteNoticeTrialPromoted', 'tasteNoticeLockedSuggestion', 'tasteNoticeAck',
    'tasteDrawerSources', 'tasteSourcesLoading', 'tasteSourcesFailed', 'tasteNoSources',
    'tasteDocSuggestionsTitle', 'tasteDocTargetLabel', 'tasteDocMarkHandled', 'tasteDocCopy',
    'tasteCandidateProposal', 'tasteKeepAndPromote', 'tasteWithdrawAndSuppress', 'tasteSuppressConfirmBody', 'tasteEdit',
    'tasteFilterScope', 'tasteFilterScopeAll',
    'tasteFilterCategory', 'tasteFilterCategoryAll', 'tasteFilterTier', 'tasteFilterTierAll',
    'tasteFilterSearch', 'tasteFilterSearchPlaceholder', 'tasteFilterMore', 'tasteSearchClear', 'tasteClearFilters', 'tasteBackToList', 'tasteEmptyActive',
    'tasteEmptyPending', 'tasteEmptyInactive', 'tasteEmptyNoEntries', 'tasteFieldWhen',
    'tasteReadOver', 'tasteReadPrefer',
    'tasteFieldWhenHint', 'tasteFieldPrefer', 'tasteFieldPreferHint', 'tasteFieldOver',
    'tasteFieldOverHint', 'tasteFieldBecause', 'tasteFieldBecauseHint', 'tasteFieldExceptions',
    'tasteFieldExceptionsHint', 'tasteAddException', 'tasteRemoveException', 'tasteExceptionPlaceholder',
    'tasteExceptionNumber', 'tasteFieldScope', 'tasteScopeGlobal', 'tasteScopeWorkspace',
    'tasteScopeWorkspaceHint', 'tasteScopePending', 'tasteScopeMissing', 'tasteFieldCategories',
    'tasteFieldTier', 'tasteTierHot', 'tasteTierAuto', 'tasteTierWarm',
    'tasteStatusActive', 'tasteStatusTrial', 'tasteStatusCandidate', 'tasteStatusDisabled',
    'tasteTierShortHot', 'tasteTierShortAuto', 'tasteTierShortWarm', 'tasteTierChangedAnnounce',
    'tasteHotCardLabel', 'tasteHotCardRatio', 'tasteHotCardTooltip',
    'tasteStatusRejected', 'tasteCatArchitecture', 'tasteCatUi', 'tasteCatCoding',
    'tasteCatWriting', 'tasteCatWorkflow', 'tasteCatCommunication', 'tasteCatGeneral',
    'tasteUsageEmpty', 'tasteUsageApplied', 'tasteUsageRecalled', 'tasteUsageOverridden',
    'tasteLockedBadge', 'tasteDisable', 'tasteReenable',
    'tasteDrawerDoc', 'tastePromoteDocHint', 'tasteCopySnippet', 'tasteCopied',
    'tasteCopyManually', 'tasteDrawerRevisions', 'tasteRevisionsLoading', 'tasteRevisionsEmpty',
    'tasteRevisionLabel', 'tasteActorUser', 'tasteActorAutoExtract', 'tasteActorAutoRefine',
    'tasteActorMigration', 'tasteActorSync', 'tasteRestoreRevision', 'tasteRestoreConfirmTitle',
    'tasteRestoreConfirmBody', 'tasteRestoreConfirmAction', 'tasteDeletePermanent', 'tasteDeleteConfirmTitle',
    'tasteDeleteConfirmBody', 'tasteDeleteConfirmAction', 'tasteCancel', 'tasteClose', 'tasteSave',
    'tasteSaving', 'tasteCreateHeading', 'tasteEditHeading', 'tasteUnsavedTitle',
    'tasteUnsavedBody', 'tasteUnsavedConfirm', 'tasteCharCount', 'tasteErrRequired',
    'tasteErrTooLong', 'tasteErrInvalid', 'tasteErrTooManyExceptions', 'tasteErrWorkspaceUnavailable',
    'tastePendingCandidatesTitle', 'tastePendingSuggestionsTitle', 'tasteAdopt', 'tasteEditAndAdopt',
    'tasteDismissAndSuppress', 'tasteMergeSuggestion', 'tasteIgnoreSuggestion', 'tasteSuggestionProposedExceptions',
    'tasteSuggestionProposedUpdate', 'tasteDisabledSectionTitle', 'tasteSuppressionsSectionTitle', 'tasteSuppressionsHint',
    'tasteRemoveSuppression',
    'tasteAutoAnswerLabel', 'tasteAutoAnswerLoading', 'tasteTabHistory', 'tasteEmptyHistory',
    'tasteHistoryCurrentSession', 'tasteHistoryJumpPreference', 'tasteToggleOn', 'tasteToggleOff',
    'tasteHistoryProposedLabel', 'tasteHistoryAppliedLabel', 'tasteHistoryQuestionCount', 'tasteHistoryStatePending', 'tasteHistoryStateUnknown',
    'tasteToggleTitleOn', 'tasteToggleTitleOff', 'tasteToggleLabel', 'tasteToggleError',
    'tasteCardHeaderCountdown', 'tasteCardHeaderHeld', 'tasteCardHeaderApplied', 'tasteCardHeaderCancelled',
    'tasteCardHeaderInterrupted', 'tasteCardStateCountdown', 'tasteCardStateHeld', 'tasteCardStateApplied',
    'tasteCardStateCancelled', 'tasteCardStateInterrupted', 'tasteCardApplyNow', 'tasteCardApplyNowZero',
    'tasteCardStopHold', 'tasteCardHeldCaption', 'tasteCardCountdownProgress', 'tasteCardUpdateTaste',
    'tasteCardSubmitHeld', 'tasteCardSubmitting', 'tasteCardRationale', 'tasteCardCited', 'tasteCardNoAnswer',
    'tasteCardAcknowledge', 'tasteCardAcknowledgePromote', 'tasteCardCorrect', 'tasteCardCorrectLabel',
    'tasteCardCorrectPlaceholder', 'tasteCardCorrectSubmit', 'tasteCardCorrectDelivered', 'tasteCardCorrectRecorded',
    'tasteCardFeedbackAcknowledged', 'tasteCardFeedbackCorrected', 'tasteCardFeedbackOverridden',
    'tasteCardCustomAnswer', 'tasteCardCustomAnswerPlaceholder', 'tasteCardAnswersIncomplete',
    'tasteCardConflict', 'tasteCardReadFailed', 'tasteCardActionFailed',
    ]
    const chunkRequire = (name) => {
      if (name === 'react') return { Component: class {} }
      if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ __type: type, ...(props ?? {}) }), jsxs: (type, props) => ({ __type: type, ...(props ?? {}) }) }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`unexpected require ${name}`)
    }
    // the entry's sync registration (dictionary-only apply)
    const { exports: entry } = await loadClientChunk('lib/client.js', Object.assign(() => ({}), { async: () => Promise.reject(new Error('chunks are not loaded in a dictionary-only test')) }))
    const registrations = []
    entry.apply({
      locale: { bind: () => (key) => key, register: (ns, dicts) => registrations.push({ ns, dicts }) },
      effect: (fn) => { fn(); return () => {} },
      slots: { inject: () => () => {} },
      configForms: { whileServed: () => () => {} },
      remote: {},
      uiConversation: { events: { register: () => () => {} } },
    })
    expect(registrations).toHaveLength(1)
    expect(registrations[0].ns).toBe('settings.weir')

    const homes = [
      ['NS (entry)', null],
      ['lib/client.settings-page.js', chunkRequire],
      ['lib/client.chain-model.js', undefined],
      ['lib/client.robash-model.js', undefined],
      ['lib/client.lsp-model.js', undefined],
      ['lib/client.disabled-categories-editor.js', chunkRequire],
      ['lib/client.taste-model.js', undefined],
      ['lib/client.notify-permissions.js', chunkRequire],
      ['lib/client.file-lease-badge.js', chunkRequire],
      ['lib/client.capability-model.js', undefined],
      ['lib/client.blackboard-model.js', undefined],
      ['lib/client.lsp-toggle.js', chunkRequire],
      ['lib/client.hash-edit-model.js', undefined],
      ['lib/client.worktree-model.js', undefined],
      ['lib/client.file-lease-tool-view.js', chunkRequire],
    ]
    const seen = new Map() // key -> home name (first writer)
    const union = new Set()
    // the documented cross-namespace duplicates: a loading/fallback string a
    // second surface reads from its own namespace
    const allowedDupes = new Map([
      ['capability.loading', ['NS (entry)', 'lib/client.capability-model.js']],
      ['unavailable', ['lib/client.settings-page.js', 'lib/client.capability-model.js']],
      ['save', ['lib/client.settings-page.js', 'lib/client.capability-model.js']],
      ['blackboard.loading', ['NS (entry)', 'lib/client.blackboard-model.js']],
      ['hashEditInput', ['NS (entry)', 'lib/client.hash-edit-model.js']],
      ['hashEditOutput', ['NS (entry)', 'lib/client.hash-edit-model.js']],
      // worktreeLoading: the lanes panel's pre-arrival state resolves it from
      // NS (entry-side, sync-rendered); the chunk's own loading row reads it
      // from its feature namespace — byte-identical in both homes.
      ['worktreeLoading', ['NS (entry)', 'lib/client.worktree-model.js']],
      ['tasteLoading', ['NS (entry)', 'lib/client.taste-model.js']],
      // the edit-lock card titles: the pre-arrival placeholder reads them from
      // NS, the card from its feature namespace — byte-identical in both homes
      ['leaseToolTitle_edit_lock_acquire', ['NS (entry)', 'lib/client.file-lease-tool-view.js']],
      ['leaseToolTitle_edit_lock_release', ['NS (entry)', 'lib/client.file-lease-tool-view.js']],
      ['leaseToolTitle_edit_lock_hold', ['NS (entry)', 'lib/client.file-lease-tool-view.js']],
      ['leaseToolTitle_edit_lock_status', ['NS (entry)', 'lib/client.file-lease-tool-view.js']],
      ['leaseToolTitle_edit_lock_try_steal', ['NS (entry)', 'lib/client.file-lease-tool-view.js']],
      ['leaseToolTitle_edit_lock_reply', ['NS (entry)', 'lib/client.file-lease-tool-view.js']],
      ['leaseToolTitle_edit_lock_watch', ['NS (entry)', 'lib/client.file-lease-tool-view.js']],
    ])
    const entryDicts = registrations[0].dicts
    for (const [home, requireStub] of homes) {
      const dictionaries = home === 'NS (entry)'
        ? { en: entryDicts.en, zh: entryDicts.zh }
        : (await loadClientChunk(home, ...(requireStub ? [requireStub] : []))).exports.dictionaries
      expect(dictionaries, `${home} carries a data face`).toBeTruthy()
      const enKeys = Object.keys(dictionaries.en)
      const zhKeys = Object.keys(dictionaries.zh)
      expect(enKeys.sort(), `${home} en/zh key parity`).toEqual(zhKeys.sort())
      for (const key of enKeys) {
        union.add(key)
        const holder = seen.get(key)
        if (holder !== undefined) {
          const allowed = allowedDupes.get(key)
          expect(allowed, `${key} duplicated across ${holder} and ${home}`).toBeTruthy()
          expect(allowed).toContain(holder)
          expect(allowed).toContain(home)
          // a duplicated key must carry the same string in both homes
          expect(dictionaries.en[key], `${key} en text drift between homes`).toBe(seen.get(`${key}en`))
        } else {
          seen.set(key, home)
          seen.set(`${key}en`, dictionaries.en[key])
        }
      }
    }
    expect([...union].sort(), 'entry ∪ chunk data faces == the pre-move key set').toEqual([...GOLDEN_KEYS].sort())
  })
})
