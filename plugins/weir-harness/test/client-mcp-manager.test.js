import { test, expect } from './helpers.js'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

function loadModel() {
  const source = readFileSync(new URL('../lib/client.capability-model.js', import.meta.url), 'utf8')
  const loaded = {}
  const sandbox = { __ModuleLoader__: { load: ({ factory }) => { loaded.exports = factory(() => { throw new Error('zero-dependency chunk') }) } } }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  return loaded.exports
}
const model = loadModel()
const requireStubFor = react => name => {
  if (name === 'react') return react
  if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ __type: type, ...(props ?? {}) }), jsxs: (type, props) => ({ __type: type, ...(props ?? {}) }) }
  throw new Error(`unexpected require ${name}`)
}
function makeReact() {
  const states = []
  let cursor = 0
  return {
    begin() { cursor = 0 },
    useState(initial) {
      const at = cursor++
      if (!(at in states)) states[at] = [initial, next => { states[at][0] = typeof next === 'function' ? next(states[at][0]) : next }]
      return states[at]
    },
    useRef(initial) {
      const at = cursor++
      if (!(at in states)) states[at] = { current: initial }
      return states[at]
    },
    useEffect(fn) { fn(); return undefined },
    Component: class { constructor(props) { this.props = props; this.state = undefined } },
  }
}
function findAll(node, predicate, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out }
  if (predicate(node)) out.push(node)
  return findAll(node.children, predicate, out)
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const t = (_key, fallback) => fallback
const buttons = (tree, label) => findAll(tree, node => node.__type === 'button' && node.children === label)
const click = (tree, label, index = 0) => { const matches = buttons(tree, label); expect(matches.length).toBeGreaterThan(index); matches[index].onClick(); }
const input = (tree, label, index = 0) => findAll(tree, node => node.__type === 'input' && node['aria-label'] === label)[index]
const setInput = (node, value) => { expect(node, 'input exists').toBeTruthy(); node.onChange({ target: { value } }) }
const textareas = tree => findAll(tree, node => node.__type === 'textarea')

function server(overrides = {}) {
  return {
    identity: 'docs', label: 'Documentation', serverName: 'docs-public', transport: 'stdio', incarnation: 'inc-1', generation: 3,
    defaultEnabled: true, state: 'degraded', fingerprint: 'fp-docs',
    discovery: { toolCount: null, toolNamesPreview: [], truncated: false },
    lastMount: { status: 'saved-degraded', generation: 3, diagnostic: { message: 'sanitized mount failure' } },
    lastTest: { status: 'mounted', generation: 2 }, startErrors: [], liveReconnect: 'unknown',
    config: {
      identity: 'docs', label: 'Documentation', transport: { kind: 'stdio', ref: 'cmd:node' },
      client: { transport: 'stdio', serverName: 'docs-public', command: 'node', args: ['--flag', '[redacted]'], env: { LEGACY: '[redacted]' } },
      secretRefs: { env: { TOKEN: { ref: 'USER_TOKEN' } }, args: { 1: { ref: 'CLI_TOKEN' } } },
    },
    ...overrides,
  }
}

function fixture(options = {}) {
  const react = makeReact()
  const currentServer = server(options.server)
  const listing = {
    mcpRegistryRevision: 5,
    mcpServers: options.empty ? [] : [currentServer],
    mcpWarnings: [],
    mcpCapabilities: { credentials: true, ephemeral: true },
    ...(options.listing ?? {}),
  }
  const calls = { preview: [], mutate: [], batch: [], toggle: [], apply: [], refresh: 0 }
  const props = {
    sessionId: 's1', model, t, listing,
    managed: options.empty ? [] : [currentServer], unmanaged: [{ serverName: 'host-gamma', state: 'unmanaged', readOnly: true }],
    draft: { mcpServers: options.empty ? [] : ['docs'] },
    selectionDisabled: false,
    toggle: (...args) => { calls.toggle.push(args) },
    applySelection: (...args) => { calls.apply.push(args) },
    refreshAll: async () => { calls.refresh += 1; return { listing } },
    mcpPreview: async (_sid, request) => {
      calls.preview.push(request)
      return options.preview?.(request) ?? {
        status: 'preview', digest: 'd'.repeat(64), plan: [], registryRevision: 5,
        targets: [{ identity: request.identity ?? 'docs', fingerprint: 'fp-docs', conflict: null, namespaceConflict: null }],
        capabilities: options.capabilities ?? { credentials: true, ephemeral: true },
      }
    },
    mcpMutate: async (_sid, request) => {
      calls.mutate.push(request)
      return options.mutate?.(request) ?? { status: 'mounted', identity: request.identity, generation: 4, incarnation: 'inc-1', discovery: { toolCount: 1 }, saved: true }
    },
    mcpBatch: async (_sid, request) => {
      calls.batch.push(request)
      return options.batch?.(request) ?? { status: 'mounted', atomic: false, items: [] }
    },
  }
  let exports
  const render = () => { react.begin(); return exports.McpManagerView(props) }
  return { react, props, calls, render, async init() { ({ exports } = await loadClientChunk('lib/client.mcp-manager.js', requireStubFor(react))); return this } }
}

test('inventory exposes real lifecycle facts without probing or unmanaged actions', async () => {
  const f = await fixture().init()
  const tree = f.render()
  expect(f.calls.preview).toEqual([])
  expect(f.calls.mutate).toEqual([])
  expect(f.calls.batch).toEqual([])
  expect(findAll(tree, node => String(node.children).includes('incarnation inc-1 · generation 3'))).toHaveLength(1)
  expect(findAll(tree, node => node.children === 'Tools: unknown')).toHaveLength(1)
  expect(findAll(tree, node => node.children === 'Live reconnect/process/stderr: unknown')).toHaveLength(1)
  expect(findAll(tree, node => String(node.children).includes('Last mount: saved-degraded'))).toHaveLength(1)
  expect(findAll(tree, node => node.children === 'sanitized mount failure')).toHaveLength(1)
  expect(buttons(tree, 'Remove')).toHaveLength(1) // only the managed row; unmanaged remains read-only
  expect(findAll(tree, node => node.children === 'unmanaged')).toHaveLength(1)
})

test('inventory shows deferred only for servers whose configuration enables it', async () => {
  const deferred = server()
  deferred.config.deferLoading = true
  const enabled = await fixture({ server: deferred }).init()
  const tree = enabled.render()
  expect(findAll(tree, node => node.children === 'deferred')).toHaveLength(1)
  expect(enabled.calls.toggle).toEqual([])
  expect(enabled.calls.apply).toEqual([])
  expect(enabled.calls.mutate).toEqual([])

  const legacy = await fixture().init()
  expect(findAll(legacy.render(), node => node.children === 'deferred')).toHaveLength(0)
})

test('Add Basic/Advanced uses inert preview then exact mutation, with pending disabled and no automatic Select/Apply', async () => {
  let resolvePreview
  const f = await fixture({ empty: true, preview: request => new Promise(resolve => {
    resolvePreview = () => resolve({ status: 'preview', digest: 'd'.repeat(64), plan: [], registryRevision: 5, targets: [{ identity: request.identity, fingerprint: null }], capabilities: { credentials: true, ephemeral: true } })
  }) }).init()
  click(f.render(), '+ Add managed MCP server')
  let tree = f.render()
  expect(input(tree, 'Defer tool definitions')).toBeUndefined()
  setInput(input(tree, 'identity (e.g. my-docs)'), 'docs')
  tree = f.render()
  setInput(input(tree, 'label (display name, optional)'), 'Docs')
  tree = f.render()
  setInput(input(tree, 'command (e.g. npx)'), 'node')
  tree = f.render()
  click(tree, 'Advanced')
  tree = f.render()
  const defer = input(tree, 'Defer tool definitions')
  expect(defer).toBeTruthy()
  expect(defer.type).toBe('checkbox')
  expect(defer.checked).toBe(false)
  expect(defer['aria-describedby']).toBe('weir-mcp-defer-loading-help')
  expect(findAll(tree, node => node.id === 'weir-mcp-defer-loading-help'
    && node.children === 'Supported models load full tool definitions when needed. Permissions and tool invocation stay unchanged.')).toHaveLength(1)
  defer.onChange({ target: { checked: true } })
  tree = f.render()
  expect(input(tree, 'Defer tool definitions').checked).toBe(true)
  click(tree, '+ Add secret/reference')
  tree = f.render()
  setInput(input(tree, 'secret key'), 'TOKEN')
  tree = f.render()
  setInput(input(tree, 'secret value'), 'client-canary')
  tree = f.render()
  click(tree, 'Preview')
  tree = f.render()
  expect(input(tree, 'identity (e.g. my-docs)').disabled).toBe(true)
  expect(buttons(tree, 'Preview')[0].disabled).toBe(true)
  resolvePreview()
  await flush()
  tree = f.render()
  expect(f.calls.preview[0].config.deferLoading).toBe(true)
  expect(f.calls.preview[0].config.client).toBeUndefined()
  expect(JSON.parse(JSON.stringify(f.calls.preview[0].config.secretValues.env.TOKEN))).toEqual({ action: 'replace', value: 'client-canary' })
  expect(JSON.stringify(f.calls.preview[0])).not.toContain('status": "mounted"')
  expect(f.calls.mutate).toEqual([])
  click(tree, 'Confirm')
  await flush()
  expect(f.calls.mutate).toHaveLength(1)
  expect(f.calls.mutate[0].expectedRevision).toBe(5)
  expect(f.calls.mutate[0].targetFingerprint).toBeNull()
  expect(f.calls.mutate[0].config.deferLoading).toBe(true)
  expect(f.calls.mutate[0].config.client).toBeUndefined()
  expect(f.calls.mutate[0].config.secretValues.env.TOKEN.value).toBe('client-canary')
  expect(f.calls.toggle).toEqual([])
  expect(f.calls.apply).toEqual([])
  expect(f.calls.refresh).toBeGreaterThan(0)
  expect(buttons(f.render(), '+ Add managed MCP server')[0].disabled).toBe(false)
})

test('Edit Advanced preserves enabled deferLoading on unrelated edits and sends explicit false when disabled', async () => {
  for (const disable of [false, true]) {
    const enabled = server()
    enabled.config.deferLoading = true
    const f = await fixture({ server: enabled }).init()
    click(f.render(), 'Edit')
    click(f.render(), 'Advanced')
    let tree = f.render()
    const defer = input(tree, 'Defer tool definitions')
    expect(defer.checked).toBe(true)
    if (disable) defer.onChange({ target: { checked: false } })
    else setInput(input(tree, 'label (display name, optional)'), 'Only label changed')
    tree = f.render()
    expect(input(tree, 'Defer tool definitions').checked).toBe(!disable)
    click(tree, 'Preview')
    await flush()
    expect(f.calls.preview[0].config.deferLoading).toBe(!disable)
    expect(f.calls.preview[0].config.client).toBeUndefined()
    click(f.render(), 'Confirm')
    await flush()
    expect(f.calls.mutate[0].config.deferLoading).toBe(!disable)
    expect(f.calls.mutate[0].config.client).toBeUndefined()
    expect(f.calls.toggle).toEqual([])
    expect(f.calls.apply).toEqual([])
  }
})

test('failed edit preserves non-secret draft, clears replacement secrets, and offers re-preview', async () => {
  const f = await fixture({ mutate: async () => ({ status: 'revision-conflict', saved: false, error: { code: 'revision-conflict', message: 'changed elsewhere' } }) }).init()
  click(f.render(), 'Edit')
  let tree = f.render()
  setInput(input(tree, 'label (display name, optional)'), 'Edited label')
  tree = f.render()
  click(tree, 'Advanced')
  tree = f.render()
  click(tree, '+ Add secret/reference')
  tree = f.render()
  setInput(input(tree, 'secret key'), 'NEW_TOKEN')
  tree = f.render()
  setInput(input(tree, 'secret value'), 'replacement-canary')
  tree = f.render()
  click(tree, 'Preview')
  await flush()
  click(f.render(), 'Confirm')
  await flush()
  tree = f.render()
  expect(input(tree, 'label (display name, optional)').value).toBe('Edited label')
  expect(input(tree, 'secret value').value).toBe('')
  expect(findAll(tree, node => node.children === 'changed elsewhere')).toHaveLength(1)
  expect(findAll(tree, node => String(node.children).includes('replacement-canary'))).toHaveLength(0)
  click(tree, 'Preview')
  await flush()
  expect(f.calls.preview.length).toBeGreaterThan(1)
})

test('blank secret keep preserves refs; namespace change needs a separate focus-restoring confirmation', async () => {
  const f = await fixture().init()
  click(f.render(), 'Edit')
  setInput(input(f.render(), 'label (display name, optional)'), 'Only label changed')
  f.render()
  click(f.render(), 'Preview')
  await flush()
  click(f.render(), 'Confirm')
  await flush()
  expect(f.calls.mutate[0].config.secretValues).toBeUndefined()
  expect(f.calls.mutate[0].config.secretRefs).toBeUndefined()
  expect(f.calls.mutate[0].confirmNamespaceChange).toBe(false)

  const namespace = await fixture().init()
  click(namespace.render(), 'Edit')
  setInput(input(namespace.render(), 'public server name'), 'renamed-public')
  namespace.render()
  click(namespace.render(), 'Preview')
  await flush()
  const focusCalls = []
  const confirmOrigin = buttons(namespace.render(), 'Confirm')[0]
  confirmOrigin.ref({ focus: () => focusCalls.push('origin') })
  confirmOrigin.onClick()
  let tree = namespace.render()
  expect(namespace.calls.mutate).toEqual([])
  const dialog = findAll(tree, node => node.role === 'dialog')[0]
  expect(dialog).toBeTruthy()
  expect(findAll(dialog, node => String(node.children).includes('docs-public') && String(node.children).includes('renamed-public'))).toHaveLength(1)
  const cancelControl = buttons(dialog, 'Cancel')[0]
  const approveControl = buttons(dialog, 'Confirm')[0]
  cancelControl.ref.current = { focus: () => focusCalls.push('cancel') }
  approveControl.ref.current = { focus: () => focusCalls.push('approve') }
  dialog.onKeyDown({ key: 'Tab', target: approveControl, preventDefault() {} })
  expect(focusCalls).toContain('cancel')
  click(dialog, 'Cancel')
  expect(focusCalls.at(-1)).toBe('origin')
  tree = namespace.render()
  expect(findAll(tree, node => node.role === 'dialog')).toHaveLength(0)
  expect(namespace.calls.mutate).toEqual([])
  click(tree, 'Confirm')
  click(findAll(namespace.render(), node => node.role === 'dialog')[0], 'Confirm')
  await flush()
  expect(namespace.calls.mutate).toHaveLength(1)
  expect(namespace.calls.mutate[0].confirmNamespaceChange).toBe(true)
})

test('Select, default and confirmed Remove never rewrite session selection', async () => {
  const f = await fixture({ mutate: async request => ({ status: request.action === 'remove' ? 'removed' : 'saved', saved: true, defaultRemoved: request.action === 'remove', defaultEnabled: request.enabled }) }).init()
  let tree = f.render()
  const checkbox = findAll(tree, node => node.__type === 'input' && node.type === 'checkbox')[0]
  checkbox.onChange()
  expect(f.calls.toggle).toEqual([['mcpServers', 'docs']])
  expect(f.calls.mutate).toEqual([])

  click(tree, 'Disable default')
  await flush()
  expect(f.calls.mutate[0].action).toBe('setDefault')
  expect(f.calls.mutate[0].identity).toBe('docs')
  expect(f.calls.mutate[0].enabled).toBe(false)
  expect(f.calls.mutate[0].expectedRevision).toBe(5)

  tree = f.render()
  const removeFocus = []
  const removeOrigin = buttons(tree, 'Remove')[0]
  removeOrigin.ref({ focus: () => removeFocus.push('origin') })
  removeOrigin.onClick()
  tree = f.render()
  const dialog = findAll(tree, node => node.role === 'dialog')[0]
  expect(f.calls.mutate).toHaveLength(1)
  dialog.onKeyDown({ key: 'Escape', preventDefault() {} })
  expect(removeFocus).toEqual(['origin'])
  expect(f.calls.mutate).toHaveLength(1)
  expect(findAll(f.render(), node => node.role === 'dialog')).toHaveLength(0)
  click(f.render(), 'Remove')
  click(findAll(f.render(), node => node.role === 'dialog')[0], 'Remove server')
  await flush()
  expect(f.calls.mutate.at(-1).action).toBe('remove')
  expect(f.calls.mutate.at(-1).identity).toBe('docs')
  expect(f.calls.mutate.at(-1).expectedRevision).toBe(5)
  expect(f.calls.mutate.at(-1).targetFingerprint).toBe('fp-docs')
  expect(f.props.draft.mcpServers).toEqual(['docs'])
  expect(f.calls.toggle).toHaveLength(1)
})

test('JSON enforces raw byte bounds and confirms partial per-entry results with retry paths', async () => {
  const document = JSON.stringify({ mcpServers: { docs: { command: 'node' }, other: { command: 'node' } } })
  const f = await fixture({
    empty: true,
    preview: async () => ({ status: 'preview', digest: 'd'.repeat(64), plan: [{ identity: 'docs' }, { identity: 'other' }], registryRevision: 5, targets: [], capabilities: { credentials: true, ephemeral: true } }),
    batch: async () => ({ status: 'partial', atomic: false, items: [
      { identity: 'docs', status: 'saved-degraded', saved: true, error: { code: 'timeout', message: 'mount failed' } },
      { identity: 'other', status: 'not-attempted', saved: false, error: { code: 'batch-aborted', message: 'owner changed' } },
    ] }),
  }).init()
  click(f.render(), 'Paste JSON')
  let tree = f.render()
  textareas(tree)[0].onChange({ target: { value: `{"x":"${'x'.repeat(1024 * 1024 + 1)}"}` } })
  click(f.render(), 'Preview')
  expect(f.calls.preview).toEqual([])
  expect(findAll(f.render(), node => String(node.children).includes('1 MiB'))).toHaveLength(1)

  tree = f.render()
  textareas(tree)[0].onChange({ target: { value: document } })
  click(f.render(), 'Preview')
  await flush()
  expect(f.calls.preview).toHaveLength(1)
  click(f.render(), 'Confirm batch')
  expect(f.calls.batch).toEqual([])
  click(findAll(f.render(), node => node.role === 'dialog')[0], 'Confirm')
  await flush()
  expect(f.calls.batch).toHaveLength(1)
  tree = f.render()
  expect(findAll(tree, node => node.children === 'saved-degraded')).toHaveLength(1)
  expect(findAll(tree, node => node.children === 'not attempted')).toHaveLength(1)
  expect(findAll(tree, node => String(node.children).includes('no atomic rollback'))).toHaveLength(1)
  click(tree, 'Retry / edit', 1)
  tree = f.render()
  expect(textareas(tree)[0].value).toContain('"other"')
  expect(textareas(tree)[0].value).not.toContain('"docs"')
})

test('capability degradation disables secret work and saved-degraded remains failed with saved facts', async () => {
  const f = await fixture({ capabilities: { credentials: false, ephemeral: false } }).init()
  click(f.render(), 'Edit')
  click(f.render(), 'Preview')
  await flush()
  const tree = f.render()
  expect(buttons(tree, 'Confirm')[0].disabled).toBe(true)
  expect(buttons(tree, 'Test')[0].disabled).toBe(true)
  expect(findAll(tree, node => node.children === 'credentials-unavailable')).toHaveLength(1)
  expect(findAll(tree, node => node.children === 'ephemeral-loader-unavailable')).toHaveLength(1)
  expect(f.calls.mutate).toEqual([])

  const degraded = await fixture({ mutate: async () => ({ status: 'saved-degraded', saved: true, generation: 4, error: { code: 'timeout', message: 'still degraded' } }) }).init()
  click(degraded.render(), 'Edit')
  click(degraded.render(), 'Preview')
  await flush()
  click(degraded.render(), 'Confirm')
  await flush()
  const result = degraded.render()
  expect(findAll(result, node => node.children === 'saved-degraded')).toHaveLength(1)
  expect(findAll(result, node => node.children === 'saved')).toHaveLength(1)
  expect(findAll(result, node => node.children === 'still degraded')).toHaveLength(1)
  expect(buttons(result, 'Edit')).toHaveLength(1)
})

test('stale inventory and the MCP-only error boundary stay explicit', async () => {
  const f = await fixture({ listing: { stale: true, refreshError: true, mcpUnavailable: { status: 'corrupt' } } }).init()
  const tree = f.render()
  expect(findAll(tree, node => node.children === 'stale — last good inventory')).toHaveLength(1)
  expect(findAll(tree, node => String(node.children).includes('MCP registry unavailable: corrupt'))).toHaveLength(1)
  expect(findAll(tree, node => node.children === 'Documentation')).toHaveLength(1)

  const { exports } = await loadClientChunk('lib/client.mcp-manager.js', requireStubFor(makeReact()))
  const boundary = new exports.McpManagerBoundary({ t, children: null })
  boundary.state = exports.McpManagerBoundary.getDerivedStateFromError(new Error('boom'))
  const fallback = boundary.render()
  expect(fallback.role).toBe('alert')
  expect(fallback.children).toContain('Other capability controls remain available')
})

test('row lifecycle actions are disabled while an edit-mode Test is in flight', async () => {
  let resolveTest
  const f = await fixture({ mutate: request => request.action === 'test'
    ? new Promise(resolve => { resolveTest = () => resolve({ status: 'mounted', identity: 'docs', saved: false, probe: true }) })
    : undefined }).init()
  click(f.render(), 'Edit')
  click(f.render(), 'Preview')
  await flush()
  click(f.render(), 'Test')
  const busy = f.render()
  for (const label of ['Restart', 'Remove', 'Edit', 'Disable default']) expect(buttons(busy, label)[0].disabled, label).toBe(true)
  resolveTest()
  await flush()
  const idle = f.render()
  for (const label of ['Restart', 'Remove', 'Edit', 'Disable default']) expect(buttons(idle, label)[0].disabled, label).toBe(false)
})

test('a row with residue offers Recover through the shared mutation; a healthy row does not', async () => {
  const healthy = await fixture({ server: { state: 'mounted', lastMount: { status: 'mounted', generation: 3 } } }).init()
  expect(buttons(healthy.render(), 'Recover')).toHaveLength(0)
  const f = await fixture({
    server: { state: 'cleanup-unknown' },
    mutate: request => ({ status: 'recovered', recovered: 1, results: [{ identity: request.identity, status: 'mounted' }] }),
  }).init()
  click(f.render(), 'Recover')
  await flush()
  expect(f.calls.mutate).toHaveLength(1)
  expect(f.calls.mutate[0].action).toBe('recover')
  expect(f.calls.mutate[0].identity).toBe('docs')
  expect(findAll(f.render(), node => node.role === 'status')).toHaveLength(1)
  expect(f.calls.refresh).toBeGreaterThan(0)
})

const textOf = tree => findAll(tree, node => typeof node.children === 'string').map(node => node.children).join('\n')
const dialogOf = tree => findAll(tree, node => node.role === 'dialog')[0]
const migrateButton = 'Migrate legacy Weir servers…'
const legacy = { count: 4, migratableCount: 2, alreadyExistsCount: 1, manualRequiredCount: 1 }
const migrationListing = { mcpMode: 'connectors', mcpLegacyMigration: legacy }
const migrationPreview = {
  status: 'preview', available: true, digest: 'c'.repeat(64), summary: { total: 4, migratable: 2, alreadyExists: 1, manualRequired: 1 },
  items: [
    { identity: 'old-docs', serverName: 'docs', label: 'Documentation', transport: 'stdio', disposition: 'migratable', credentialRefs: ['PRIVATE_REF', 'ANOTHER_REF'] },
    { identity: 'cloud', serverName: 'cloud', transport: 'streamable-http', disposition: 'already-exists' },
    { identity: 'legacy', serverName: 'legacy', transport: 'unknown', disposition: 'manual-required', reason: 'unsupported-transport' },
    { identity: 'notes', serverName: 'notes', transport: 'stdio', disposition: 'migratable' },
  ],
}

test('Classic banner points to the experimental plugin and keeps management, editing and JSON paste intact', async () => {
  const f = await fixture({ listing: { mcpMode: 'classic', mcpLegacyMigration: legacy }, server: { state: 'cleanup-failed' } }).init()
  f.props.managed.push(server({ identity: 'other', defaultEnabled: false }))
  const tree = f.render()
  expect(tree.children[0].role).toBe('note')
  for (const text of ['DSH 0.3', 'Plugins → Experimental → Connectors', 'one click', 'each session']) expect(textOf(tree.children[0])).toContain(text)
  for (const label of ['+ Add managed MCP server', 'Paste JSON', 'Refresh', 'Edit', 'Restart', 'Disable default', 'Enable default', 'Remove', 'Recover']) {
    expect(buttons(tree, label).length, label).toBeGreaterThan(0)
  }
  expect(buttons(tree, migrateButton)).toHaveLength(0)
  click(tree, 'Edit')
  expect(input(f.render(), 'public server name').value).toBe('docs-public')
  click(f.render(), 'Cancel')
  click(f.render(), 'Paste JSON')
  expect(textareas(f.render())).toHaveLength(1)
  expect(buttons(f.render(), 'Preview')).toHaveLength(1)
})

test('Connectors shows only Refresh and session checkboxes, live badges, sources and unmanaged rows', async () => {
  const f = await fixture({ listing: { mcpMode: 'connectors', stale: true } }).init()
  const rows = [
    ['docs', 'connected', 'connector', 8], ['cloud', 'waiting-authorization', 'custom'], ['local', 'disabled', 'config'],
    ['mail', 'waiting-credentials'], ['stream', 'connecting'], ['slow', 'reconnecting'], ['down', 'failed'],
    ['empty', 'connected', 'custom', 0], ['single', 'connected', 'custom', 1], ['unknown-count', 'connected'],
  ].map(([identity, connectorStatus, source = 'custom', toolCount = null]) => ({
    identity, serverName: identity, label: `${identity} label`, transport: 'stdio', connectorStatus, source,
    state: 'mounted', readOnly: true, managedBy: 'dsh-connectors', discovery: { toolCount },
    statusDetail: identity === 'cloud' ? 'Sign in first' : null,
  }))
  const listing = { ...f.props.listing, mcpServers: [...rows, ...f.props.unmanaged] }
  const partition = model.partitionManagerListing(listing)
  Object.assign(f.props, { listing, managed: partition.mcpManaged, unmanaged: partition.mcpUnmanaged })
  const tree = f.render()
  expect(findAll(tree, node => node.__type === 'button').map(node => node.children)).toEqual(['Refresh'])
  for (const label of ['Official Connectors mode', 'Apply', 'OAuth sign-in', 'DSH Plugins → Connectors', 'stale — last good inventory',
    'docs label', 'Connector', 'Custom MCP', 'cloud · stdio · Sign in first', 'Globally disabled in DSH Connectors', 'once you enable it there', 'host-gamma']) {
    expect(textOf(tree)).toContain(label)
  }
  for (const badge of ['Official Connectors', '10', 'Connected · 8 tools', 'Connected · 0 tools', 'Connected · 1 tool', 'Connected',
    'Needs authorization', 'Needs credentials', 'Disabled in Connectors', 'Connecting…', 'Reconnecting…', 'Failed', 'selected', 'Unmanaged']) {
    expect(findAll(tree, node => node.children === badge), badge).toHaveLength(1)
  }
  expect(findAll(tree, node => node.children === 'Custom MCP')).toHaveLength(9)
  expect(findAll(tree, node => node.type === 'checkbox')).toHaveLength(rows.length)
  expect(input(tree, 'Select docs for this session').checked).toBe(true)
  const globalOff = input(tree, 'Select local for this session')
  expect(globalOff.checked).toBe(false)
  expect(globalOff.disabled).toBe(false)
  globalOff.onChange()
  expect(f.calls.toggle).toEqual([['mcpServers', 'local']])
  f.props.selectionDisabled = true
  expect(input(f.render(), 'Select docs for this session').disabled).toBe(true)
  click(tree, 'Refresh')
  expect(f.calls.refresh).toBe(1)
  expect(f.calls.mutate).toEqual([])
  expect(f.calls.apply).toEqual([])
})

test('Connectors lets users clear stale Classic selections and flags same-name servers until applied', async () => {
  const f = await fixture({ listing: { mcpMode: 'connectors', mcpWarnings: ['text warning', { code: 'fallback-code' },
    { code: 'classic-shutdown-incomplete', message: 'Shutdown incomplete' }] } }).init()
  f.props.draft.mcpServers.push('old-server')
  f.props.receipt = { effective: { mcpIncarnations: { docs: 'old-incarnation' } } }
  const tree = f.render()
  for (const label of ['old-server', 'Needs Apply', 'Shutdown incomplete', 'fallback-code', 'text warning']) expect(textOf(tree)).toContain(label)
  expect(textOf(tree)).not.toContain('[object Object]')
  click(tree, 'Remove from draft')
  expect(f.calls.toggle).toEqual([['mcpServers', 'old-server']])
  expect(f.calls.mutate).toEqual([])
  f.props.draft.mcpServers = ['docs']
  f.props.receipt.effective.mcpIncarnations.docs = 'dsh-connectors'
  expect(textOf(f.render())).not.toContain('Needs Apply')
  expect(buttons(f.render(), 'Remove from draft')).toHaveLength(0)
})

test('Connectors empty state and migration eligibility depend on the official list and positive legacy count only', async () => {
  const f = await fixture({ empty: true, listing: { mcpMode: 'connectors' } }).init()
  for (const migration of [null, { count: 0 }, undefined]) {
    f.props.listing.mcpLegacyMigration = migration
    const tree = f.render()
    expect(textOf(tree)).toContain('No official servers configured yet. Add one in DSH Plugins → Connectors')
    expect(textOf(tree)).toContain('host-gamma')
    expect(buttons(tree, migrateButton)).toHaveLength(0)
    expect(findAll(tree, node => node.type === 'checkbox')).toHaveLength(0)
  }
  f.props.listing.mcpLegacyMigration = legacy
  f.props.t = (key, fallback) => model.mcpDictionaries.zh[key] ?? model.dictionaries.zh[key] ?? fallback
  const zh = f.render()
  expect(textOf(zh)).toContain('已启用官方连接器模式')
  expect(textOf(zh)).toContain('本地已保存 4 个 Weir MCP 服务器 · 2 个可迁移')
  expect(buttons(zh, '迁移旧版 Weir 服务器…')).toHaveLength(1)
})

test('mode switches discard inactive editors and approvals, even with Classic recovery metadata', async () => {
  for (const action of ['Edit', 'Paste JSON', 'Remove']) {
    const f = await fixture({ server: { state: 'cleanup-unknown' } }).init()
    click(f.render(), action)
    f.props.listing.mcpMode = 'connectors'
    const tree = f.render()
    expect(findAll(tree, node => node.__type === 'button').map(node => node.children)).toEqual(['Refresh'])
    expect(textareas(tree)).toHaveLength(0)
    expect(input(tree, 'public server name')).toBeUndefined()
    expect(dialogOf(tree)).toBeUndefined()
    f.props.listing.mcpMode = 'classic'
    const restored = f.render()
    expect(buttons(restored, 'Recover')).toHaveLength(1)
    expect(buttons(restored, 'Paste JSON')[0].disabled).toBe(false)
    expect(dialogOf(restored)).toBeUndefined()
    expect(f.calls.mutate).toEqual([])
  }
})

test('migration previews only safe fields, waits for confirmation, refreshes and reports every returned outcome', async () => {
  const f = await fixture({ listing: migrationListing }).init()
  const requests = []
  const preview = Promise.withResolvers(), execute = Promise.withResolvers()
  f.props.mcpPreview = (sid, request) => { requests.push([sid, { ...request }]); return preview.promise }
  f.props.mcpMutate = (sid, request) => { requests.push([sid, { ...request }]); return execute.promise }
  const tree = f.render()
  expect(textOf(tree)).toContain('4 saved · 2 ready to migrate')
  expect(textOf(tree)).toContain('without deleting local Weir configurations or credentials')
  expect(textOf(tree)).toContain('Disable Connectors to restore them immediately')
  expect(requests).toEqual([])
  const opening = buttons(tree, migrateButton)[0].onClick()
  expect(buttons(f.render(), migrateButton)[0].disabled).toBe(true)
  expect(input(f.render(), 'Select docs for this session').disabled).toBe(true)
  preview.resolve(migrationPreview)
  await opening
  expect(requests).toEqual([['s1', { action: 'migratePreview' }]])
  expect(f.calls.refresh).toBe(0)
  const dialog = dialogOf(f.render())
  expect(dialog['aria-modal']).toBe('true')
  for (const text of ['docs', 'Documentation', 'cloud', 'legacy', 'notes', 'stdio', 'streamable-http', 'Ready to migrate',
    'Already in DSH (skipped)', 'Manual setup required', 'unsupported-transport', 'Credential references: 2', 'credentials will stay intact']) {
    expect(textOf(dialog)).toContain(text)
  }
  expect(JSON.stringify(dialog)).not.toContain('PRIVATE_REF')
  const confirm = buttons(dialog, 'Confirm migration')[0]
  expect(confirm.disabled).toBe(false)
  const saving = confirm.onClick()
  const busy = dialogOf(f.render())
  expect(buttons(busy, 'Confirm migration')[0].disabled).toBe(true)
  busy.onCancel({ preventDefault() {} })
  expect(dialogOf(f.render())).toBeTruthy()
  execute.resolve({ status: 'partial', legacyPreserved: true, summary: { migrated: 1, skippedExisting: 1, failed: 1 }, results: [
    { identity: 'old-docs', serverName: 'docs', status: 'migrated' },
    { identity: 'cloud', serverName: 'cloud', status: 'skipped-existing' },
    { identity: 'notes', serverName: 'notes', status: 'failed', reason: 'insert failed' },
  ] })
  await saving
  expect(requests).toEqual([['s1', { action: 'migratePreview' }], ['s1', { action: 'migrateExecute', expectedDigest: migrationPreview.digest, identities: ['old-docs', 'notes'] }]])
  expect(f.calls.refresh).toBe(1)
  expect(f.calls.toggle).toEqual([])
  expect(f.calls.apply).toEqual([])
  f.props.listing.mcpLegacyMigration = null
  const result = dialogOf(f.render())
  for (const text of ['1 migrated · 1 skipped · 1 failed', 'docs\nMigrated', 'cloud\nAlready in DSH (skipped)', 'notes\nFailed\ninsert failed', 'credentials were preserved']) {
    expect(textOf(result)).toContain(text)
  }
  expect(buttons(result, 'Confirm migration')).toHaveLength(0)
  click(result, 'Close')
  expect(dialogOf(f.render())).toBeUndefined()
})

test('stale migration confirmation displays localized review guidance and never offers a second submit', async () => {
  const f = await fixture({ listing: migrationListing,
    preview: () => ({ ...migrationPreview, items: [migrationPreview.items[0], { ...migrationPreview.items[2], reason: 'sensitive-arg-requires-manual-setup' }] }),
    mutate: () => ({ status: 'preview-changed', error: { message: 'raw host diagnostic' }, results: [] }),
  }).init()
  await buttons(f.render(), migrateButton)[0].onClick()
  expect(textOf(dialogOf(f.render()))).toContain('sensitive or unsupported argument')
  await buttons(dialogOf(f.render()), 'Confirm migration')[0].onClick()
  const result = dialogOf(f.render())
  expect(textOf(result)).toContain('Refresh and review a new preview')
  expect(textOf(result)).not.toContain('raw host diagnostic')
  expect(buttons(result, 'Confirm migration')).toHaveLength(0)
  f.props.t = (key, fallback) => model.mcpDictionaries.zh[key] ?? fallback
  expect(textOf(dialogOf(f.render()))).toContain('重新预览')
})

test('unavailable or empty migration previews never execute; Escape and Cancel dismiss without writes', async () => {
  for (const changes of [{ available: false }, { summary: { migratable: 0 } }, { digest: undefined }]) {
    const f = await fixture({ listing: migrationListing, preview: () => ({ ...migrationPreview, ...changes }) }).init()
    await buttons(f.render(), migrateButton)[0].onClick()
    const dialog = dialogOf(f.render())
    const confirm = buttons(dialog, 'Confirm migration')[0]
    expect(confirm.disabled).toBe(true)
    await confirm.onClick()
    if (changes.summary) click(dialog, 'Cancel')
    else dialog.onCancel({ preventDefault() {} })
    expect(dialogOf(f.render())).toBeUndefined()
    expect(f.calls.mutate).toEqual([])
    expect(f.calls.refresh).toBe(0)
  }
})

test('migration handles preview refusal and uncertain execution without asserting success or preservation', async () => {
  const f = await fixture({ listing: migrationListing, preview: () => ({ status: 'unsupported', error: { message: 'Not available' } }) }).init()
  await buttons(f.render(), migrateButton)[0].onClick()
  expect(dialogOf(f.render())).toBeUndefined()
  expect(textOf(f.render())).toContain('Not available')
  expect(f.calls.mutate).toEqual([])
  f.props.mcpPreview = async () => migrationPreview
  f.props.mcpMutate = async () => { throw new Error('reply lost') }
  await buttons(f.render(), migrateButton)[0].onClick()
  await buttons(dialogOf(f.render()), 'Confirm migration')[0].onClick()
  const result = dialogOf(f.render())
  expect(textOf(result)).toContain('Could not confirm the migration result')
  expect(textOf(result)).not.toContain('credentials were preserved')
  expect(f.calls.refresh).toBe(1)
})

test('a late preview cannot open a dialog after disabling and re-enabling Connectors', async () => {
  const preview = Promise.withResolvers()
  const f = await fixture({ listing: migrationListing, preview: () => preview.promise }).init()
  const opening = buttons(f.render(), migrateButton)[0].onClick()
  f.props.listing.mcpMode = 'classic'
  expect(buttons(f.render(), migrateButton)).toHaveLength(0)
  f.props.listing.mcpMode = 'connectors'
  f.render()
  preview.resolve(migrationPreview)
  await opening
  expect(dialogOf(f.render())).toBeUndefined()
  expect(buttons(f.render(), migrateButton)[0].disabled).toBe(false)
  expect(f.calls.mutate).toEqual([])
})

test('a Classic test finishing after a switch cannot revive its editor or crash the Connectors view', async () => {
  const probe = Promise.withResolvers()
  const f = await fixture({ mutate: () => probe.promise }).init()
  click(f.render(), 'Edit')
  await buttons(f.render(), 'Preview')[0].onClick()
  const running = buttons(f.render(), 'Test')[0].onClick()
  f.props.listing.mcpMode = 'connectors'
  expect(buttons(f.render(), 'Test')).toHaveLength(0)
  probe.resolve({ status: 'mounted', probe: true })
  await running
  expect(input(f.render(), 'public server name')).toBeUndefined()
  f.props.listing.mcpMode = 'classic'
  expect(buttons(f.render(), 'Paste JSON')[0].disabled).toBe(false)
})

test('Classic starting stays distinct alongside mounted and cleanup-unknown in both languages', async () => {
  const f = await fixture({ server: { state: 'starting' } }).init()
  f.props.managed.push(server({ identity: 'healthy', state: 'mounted' }), server({ identity: 'old', state: 'cleanup-unknown' }))
  for (const [locale, labels] of [['en', ['Starting…', 'mounted', 'Cleanup unconfirmed']], ['zh', ['启动中…', '已挂载', '清理待确认']]]) {
    f.props.t = (key, fallback) => model.mcpDictionaries[locale][key] ?? model.dictionaries[locale][key] ?? fallback
    const tree = f.render()
    for (const label of labels) expect(findAll(tree, node => node.children === label), label).toHaveLength(1)
    expect(findAll(tree, node => node.role === 'status').length).toBeGreaterThan(0)
  }
  expect(f.calls.mutate).toHaveLength(0)
})

test('lost restart receipt requires fresh inventory, never repeats restart', async () => {
  const f = await fixture({ mutate: () => { throw Error('lost') } }).init()
  const restart = buttons(f.render(), 'Restart')[0]
  restart.onClick()
  restart.onClick()
  await flush()
  expect(f.calls.mutate).toHaveLength(1)
  expect(f.calls.refresh).toBe(1)
  expect(JSON.stringify(f.render())).toContain('Outcome unknown')
})

test('stalled preview frees the draft and never turns into a late confirmation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = Promise.withResolvers()
  const f = await fixture({ preview: () => old.promise }).init()
  click(f.render(), 'Edit')
  setInput(input(f.render(), 'public server name'), 'changed')
  click(f.render(), 'Preview')
  t.mock.timers.tick(60000)
  await new Promise(resolve => setImmediate(resolve))
  expect(buttons(f.render(), 'Preview')[0].disabled).toBe(false)
  old.resolve({ status: 'preview', targets: [] })
  await new Promise(resolve => setImmediate(resolve))
  expect(input(f.render(), 'public server name').value).toBe('changed')
  expect(buttons(f.render(), 'Confirm')).toHaveLength(0)
  expect(f.calls.mutate).toHaveLength(0)
})
