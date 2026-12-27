import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountPreset } from './helpers/tool-contract-inventory.js'
import { createSpawnHarness } from './helpers/spawn-harness.js'
import { createDelegateTool } from '../src/delegate/tool.js'
import { createResumeTool, createTerminateTool } from '../src/delegate/supervision-tools.js'
import { createWorktreeTools } from '../src/worktree/tools.js'
import { createLspTools } from '../src/lsp/tools.js'
import { anchorFor } from '../src/hashline-edit/anchors.js'
import { createMcpInstallTool } from '../src/capabilities/mcp-install-tool.js'
import { parseMcpDocument } from '../src/capabilities/mcp-config.js'

// Independent declarations. Compare the JSON contract, excluding prose; never
// infer optionality, types, enums or bounds from the mounted definitions.
const string = { type: 'string' }, boolean = { type: 'boolean' }
const choice = (...values) => ({ type: 'string', enum: values })
const array = items => ({ type: 'array', items })
const nonempty = items => ({ ...array(items), minItems: 1 })
const object = (properties, required = []) => ({ type: 'object', properties, required })
const closed = (properties, required) => ({ ...object(properties, required), additionalProperties: false })
const positive = { type: 'number', exclusiveMinimum: 0 }
const coordinate = { type: 'integer', minimum: 1 }
const file = { file_path: string }
const position = { ...file, line: coordinate, character: coordinate }
const approval = { sandbox_permissions: choice('workspace-write', 'danger-full-access'), justification: string }
const edit = object({ op: choice('replace', 'append', 'prepend'), pos: string, end: string, text: string }, ['op', 'pos', 'text'])
const task = { prompt: string, category: string, agent: string, name: string, task_summary: string, model: string,
  timeline: closed({ tree: string, tasks: { ...nonempty(string), uniqueItems: true } }, ['tree', 'tasks']),
  worktree: string, mode: choice('one-shot', 'continuable'), run_in_background: boolean, load_skills: array(string) }
const lane = { lane: string }
const states = choice('setup-failed', 'ready', 'dirty', 'no-commits', 'branch-moved', 'check-failed', 'landable',
  'conflicted', 'declined', 'landed', 'kept', 'cleaned', 'abandoned')
const key = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$' }
const entryType = choice('map', 'contract', 'deadend', 'wiring', 'recipe', 'why')
const category = choice('architecture', 'ui', 'coding', 'writing', 'workflow', 'communication', 'general')
const scope = choice('global', 'workspace')
const phrase = { type: 'string', minLength: 1, maxLength: 400 }
const ref = closed({ ref: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*$' }, prefix: string }, ['ref'])
const refs = { type: 'object', additionalProperties: ref }
const plan = closed({ identity: string, label: string, transport: choice('stdio', 'streamable-http'),
  serverName: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$' }, command: string, cwd: string,
  args: { ...array({ anyOf: [string, ref] }), maxItems: 128 }, secretArgs: refs, env: refs, headers: refs,
  url: { anyOf: [{ type: 'string', pattern: '^https?://' }, ref] }, toolCallTimeoutMs: positive,
  maxInstructionBytes: coordinate, toolLoading: choice('eager', 'on-demand'),
  reconnect: { type: 'object', additionalProperties: false, properties: { enabled: boolean,
    initialDelayMs: positive, maxDelayMs: positive, maxAttempts: { type: 'integer', minimum: 0 } } },
}, ['identity', 'transport'])

const contracts = {
  delegate: {
    delegate: object({ ...task, tasks: { ...array(object(task, ['prompt'])), maxItems: 16 }, group: string }),
    resume_agent: object({ agent: string, context: string }, ['agent', 'context']),
    terminate_agent: object({ agent: string, reason: string }, ['agent']),
    supervised_status: object({}),
  },
  worktree: {
    worktree_open: object({ title: string, scope: array(string) }, ['title']),
    worktree_check: object({ ...lane, verification_only: boolean }, ['lane']),
    worktree_land: object(lane, ['lane']),
    worktree_cleanup: object({ ...lane, mode: choice('keep', 'worktree', 'all') }, ['lane', 'mode']),
    worktree_abandon: object(lane, ['lane']),
    worktree_watch: object({ ...lane, states: nonempty(states) }, ['lane', 'states']),
    worktree_scope: object({ ...lane, add: nonempty(string) }, ['lane', 'add']),
  },
  'file-lease': {
    edit_lock_acquire: object({ paths: nonempty(string) }, ['paths']),
    edit_lock_release: object({ paths: nonempty(string) }, ['paths']),
    edit_lock_hold: object({ paths: nonempty(string), minutes: positive }, ['paths']),
    edit_lock_try_steal: object(file, ['file_path']),
    edit_lock_status: object({}),
    edit_lock_watch: object(file, ['file_path']),
    edit_lock_reply: object({ request_id: string, decision: choice('release', 'keep') }, ['request_id', 'decision']),
  },
  blackboard: {
    blackboard_list: object({ query: string, entryType }),
    blackboard_read: object({ keys: nonempty(key) }, ['keys']),
    blackboard_apply: object({ key }, ['key']),
    blackboard_write: object({ key, entryType, summary: string, content: string, supersedes: array(string) }, ['key', 'entryType', 'summary', 'content']),
    blackboard_delete: object({ key }, ['key']),
    blackboard_mark_promoted: object({ key, destination: choice('docs/spikes.md', 'runtime-map', 'agents-pointer') }, ['key', 'destination']),
  },
  lsp: {
    lsp: object({ enabled: boolean }, ['enabled']),
    lsp_diagnostics: object(file, ['file_path']),
    lsp_definition: object(position, ['file_path', 'line', 'character']),
    lsp_references: object({ ...position, includeDeclaration: boolean }, ['file_path', 'line', 'character']),
    lsp_symbols: object(file, ['file_path']),
    lsp_rename: object({ ...position, new_name: { type: 'string', pattern: '\\S' } }, ['file_path', 'line', 'character', 'new_name']),
  },
  'hashline-edit': {
    write: object({ ...file, content: string, ...approval }, ['file_path', 'content']),
    hash_edit: object({ ...file, edits: nonempty(edit), ...approval }, ['file_path', 'edits']),
  },
  'context-guard': {
    compact_context: object({ goal: string, next_step: string, decisions: string }),
    reread_observation: closed({ seq: { type: 'integer', minimum: 0 } }, ['seq']),
  },
  taste: {
    taste_remember: closed({ when: phrase, prefer: phrase, over: phrase, because: { ...phrase, maxLength: 600 },
      exceptions: { ...array(phrase), maxItems: 32 }, scope, categories: array(category), tier: choice('hot', 'auto', 'warm') }, ['when', 'prefer', 'over', 'because']),
    taste_recall: closed({ query: { type: 'string', maxLength: 1000 }, category, scope, limit: { ...coordinate, maximum: 20 } }, ['query']),
  },
  'todo-driver': { stop_continuation: object({ reason: string }, ['reason']) },
  'skill-selection': { mcp_install: closed({ action: choice('preview', 'install'), plan }, ['action', 'plan']) },
}

function verify(rows, stock) {
  const expected = Object.entries(contracts).flatMap(([source, tools]) => Object.keys(tools).map(name => `${source}/${name}`))
  assert.equal(expected.length, 38)
  assert.deepEqual(rows.map(({ source, tool }) => `${source}/${tool.name}`).sort(), expected.sort())
  for (const { source, tool } of rows) {
    assert.notEqual(tool, stock)
    assert.equal(typeof tool.execute, 'function', tool.name)
    const schema = JSON.parse(JSON.stringify(tool.parameters, (k, v) => k === 'description' ? undefined : v))
    assert.deepEqual(schema, contracts[source][tool.name], tool.name)
  }
}

// Each function runs both sides. For services requiring real repositories,
// subprocesses or a profile, use the same production factory with inert ports.
function laneCase(method, args, forwarded) {
  return async ({ name, root, child, tool }) => {
    const calls = []
    const service = { view: async () => ({}), [method]: async (...values) => { calls.push(values); return { state: 'ready' } } }
    const subject = createWorktreeTools(service).find(t => t.name === name)
    assert.deepEqual(subject.parameters, tool.parameters)
    await assert.rejects(tool.execute(args, { agent: child }), /MAIN_AGENT_ONLY/)
    assert.equal((await subject.execute(args, { agent: root })).state, 'ready')
    assert.deepEqual(calls, [forwarded(root)])
  }
}

const point = { file_path: 'a.ts', line: 1, character: 1 }
function semantic(args, message) {
  return async ({ tool, root }) => {
    const manager = { diagnosticsFor: () => ({ uri: 'file:///a.ts', diagnostics: [] }), capabilitiesOf: () => ({ renameProvider: true }), requestOn: () => null }
    const ctx = { fs: { resolve: displayPath => ({ displayPath }) } }
    const subject = createLspTools({ manager, ctx, agent: root }).find(t => t.name === tool.name)
    assert.deepEqual(subject.parameters, tool.parameters)
    assert.match((await subject.execute(args, { agent: root })).text, message)
    await assert.rejects(tool.execute({ ...args, file_path: 'a.unknown' }, { agent: root }), /no language server/)
  }
}

function supervision(factory, method, args) {
  return async ({ tool, root }) => {
    const calls = []
    const subject = factory({ coordinatorFor: async () => ({ [method]: (...values) => { calls.push(values); return { id: 'worker' } } }) })
    await assert.rejects(tool.execute({ ...args, agent: ' ' }, { agent: root }), /agent must be/)
    const signal = new AbortController().signal, toolStep = {}
    assert.equal((await subject.execute(args, { agent: root, signal, toolStep })).id, 'worker')
    assert.deepEqual(calls, [method === 'resume' ? ['worker', 'done', toolStep, signal] : ['worker', 'done']])
  }
}

const entry = { key: 'k', entryType: 'map', summary: 'summary', content: 'body' }
const paths = { paths: ['a.js'] }
const examples = {
  async delegate({ tool, root }) {
    const args = { category: 'general-low', prompt: 'compute', tasks: [] }
    await assert.rejects(tool.execute({ ...args, agent: 'advisor' }, { agent: root }), /DELEGATE_INVALID_ARGUMENTS/)
    const harness = createSpawnHarness({ deps: { resolveTarget: async () => ({ persona: 'worker', label: 'worker', agentOptions: {} }) } })
    root.session.header.cwd = '/repo'
    const result = await createDelegateTool(harness.deps).execute(args, { agent: root })
    assert.equal(result.results[0].id, 'child-1')
    assert.equal(harness.spawned.length, 1)
  },
  resume_agent: supervision(createResumeTool, 'resume', { agent: 'worker', context: 'done' }),
  terminate_agent: supervision(createTerminateTool, 'terminate', { agent: 'worker', reason: 'done' }),
  async supervised_status({ run, child }) {
    assert.deepEqual((await run({})).children, [])
    await assert.rejects(run({}, child), /main agent/)
  },
  worktree_open: laneCase('open', { title: 'one', scope: [] }, a => [a.session, { title: 'one', scope: [] }]),
  worktree_check: laneCase('check', { lane: 'one', verification_only: false }, a => [a.session, 'one', { verificationOnly: false }]),
  worktree_land: laneCase('land', { lane: 'one' }, a => [a, 'one', { signal: undefined }]),
  worktree_cleanup: laneCase('cleanup', { lane: 'one', mode: 'keep' }, a => [a.session, 'one', 'keep', { by: 'agent' }]),
  worktree_abandon: laneCase('abandon', { lane: 'one' }, a => [a, 'one', { signal: undefined }]),
  worktree_watch: laneCase('watch', { lane: 'one', states: ['ready'] }, a => [a.session, { lane: 'one', states: ['ready'] }]),
  worktree_scope: laneCase('expandScope', { lane: 'one', add: ['a'] }, a => [a.session, 'one', ['a']]),
  async edit_lock_acquire({ run }) {
    await assert.rejects(run({ paths: [] }), /at least one/)
    assert.deepEqual((await run(paths)).paths, paths.paths)
  },
  async edit_lock_hold({ run, call }) {
    await call('edit_lock_acquire', paths)
    await assert.rejects(run({ ...paths, minutes: true }), /minutes/)
    assert.equal((await run({ ...paths, minutes: 0.5 })).held[0].path, 'a.js')
  },
  async edit_lock_status({ run, child }) {
    assert.deepEqual((await run({})).mine, ['a.js'])
    await assert.rejects(run({}, child), /working directory is unavailable/)
  },
  async edit_lock_release({ run, call }) {
    await call('edit_lock_acquire', { paths: ['release.js'] })
    await assert.rejects(run({ paths: [] }), /at least one/)
    assert.deepEqual((await run({ paths: ['release.js'] })).released, ['release.js'])
  },
  async edit_lock_try_steal({ run }) {
    await assert.rejects(run({}), /file_path/)
    assert.equal((await run({ file_path: 'a.js' })).state, 'self')
  },
  async edit_lock_watch({ run }) {
    await assert.rejects(run({}), /file_path/)
    assert.equal((await run({ file_path: 'free.js' })).state, 'free')
  },
  async edit_lock_reply({ run, requestId }) {
    await assert.rejects(run({ request_id: requestId, decision: 'maybe' }), /decision/)
    assert.equal((await run({ request_id: requestId, decision: 'keep' })).state, 'declined')
  },
  async blackboard_list({ run }) {
    await assert.rejects(run({ query: false }), /query/)
    assert.deepEqual((await run({ query: '' })).entries, [])
  },
  async blackboard_read({ run }) {
    await assert.rejects(run({ keys: [] }), /keys/)
    assert.deepEqual((await run({ keys: ['missing'] })).missing, ['missing'])
  },
  async blackboard_apply({ run }) {
    await assert.rejects(run({ key: ' ' }), /key/)
    assert.match((await run({ key: 'fresh' })).message, /authority granted/)
  },
  async blackboard_write({ run }) {
    await assert.rejects(run({ ...entry, summary: ' ' }), /summary/)
    assert.equal((await run({ ...entry, key: 'written', supersedes: [] })).status, 'created')
  },
  async blackboard_delete({ run, call }) {
    const target = { key: 'delete' }
    await call('blackboard_write', { ...entry, ...target })
    await assert.rejects(run(target), /blackboard_apply/)
    await call('blackboard_apply', target)
    assert.equal((await run(target)).status, 'deleted')
  },
  async blackboard_mark_promoted({ run, call }) {
    await call('blackboard_write', entry)
    await assert.rejects(run({ key: 'k', destination: 'other' }), /destination/)
    assert.equal((await run({ key: 'k', destination: 'runtime-map' })).status, 'promoted')
  },
  async lsp({ run, toggle }) {
    await assert.rejects(run({ enabled: 'false' }), /boolean/)
    assert.deepEqual(await toggle(true), { enabled: true })
  },
  lsp_diagnostics: semantic({ file_path: 'a.ts' }, /No diagnostics/),
  lsp_definition: semantic(point, /No definition/),
  lsp_references: semantic({ ...point, includeDeclaration: false }, /No references/),
  lsp_symbols: semantic({ file_path: 'a.ts' }, /No document symbols/),
  lsp_rename: semantic({ ...point, new_name: 'next' }, /no-op/),
  async write({ run, writes }) {
    const file_path = '/inventory/new'
    await assert.rejects(run({ file_path }), /content/)
    assert.equal((await run({ file_path, content: '' })).operation, 'create')
    assert.deepEqual(writes, [[file_path]], 'managed write must claim the file lease')
  },
  async hash_edit({ run }) {
    const file_path = '/inventory/old'
    await assert.rejects(run({ file_path, edits: [] }), /edits must/)
    const edits = [{ op: 'replace', pos: anchorFor(1, 'old'), text: '' }]
    assert.equal((await run({ file_path, edits })).changed, true)
  },
  async compact_context({ run }) {
    assert.equal((await run({ goal: false })).queued, false)
    assert.equal((await run({})).queued, true)
  },
  async reread_observation({ run }) {
    await assert.rejects(run({ seq: 1 }), /not a masked observation/)
    assert.deepEqual((await run({ seq: 0 })).content, [{ type: 'text', text: 'saved' }])
  },
  async taste_remember({ run, child }) {
    const args = { when: 'coding', prefer: 'a', over: 'b', because: 'clearer', categories: [] }
    assert.equal((await run(args)).entryId, 'saved')
    await assert.rejects(run(args, child), /not available/)
  },
  async taste_recall({ run, child }) {
    assert.equal((await run({ query: '' })).entries[0].entryId, 'known')
    await assert.rejects(run({ query: '' }, child), /not available/)
  },
  async stop_continuation({ run }) {
    await assert.rejects(run({ reason: ' ' }), /STOP_CONTINUATION_INVALID_REASON/)
    assert.deepEqual(await run({ reason: 'missing approval' }), { stopped: true, reason: 'missing approval' })
  },
  async mcp_install({ root, child, run }) {
    const plan = { identity: 'example', transport: 'stdio', command: 'node' }
    const args = { action: 'preview', plan }
    const digest = parseMcpDocument(plan, { surface: 'refs' }).digest
    const tool = createMcpInstallTool({ operationsFor: () => ({ preview: () => ({ status: 'preview', digest }) }) })
    assert.equal((await tool.execute(args, { agent: root })).next.action, 'review-plan-then-install')
    assert.equal((await run(args, child)).saved, false)
    const result = await tool.execute({ action: 'preview', plan: { ...plan, command: '' } }, { agent: root })
    assert.equal(result.status, 'validation-failed')
    assert.match(result.error.message, /plan.command/)
  },
}

for (const preset of ['weir', 'weir-creative']) {
  test(`${preset}: production tool union`, async t => {
    const h = await mountPreset(t, preset)
    const ordinary = h.visible()
    assert.equal(ordinary.length, 29)
    assert.throws(() => verify(ordinary, h.stock), assert.AssertionError)
    await h.toggle(true)
    h.flags.tasteLearningEnabled = true
    h.root.session.surface.nodes = [1]
    await h.promote()
    const requestId = await h.request()
    const all = h.visible()
    verify(all, h.stock)
    assert.deepEqual(all.map(row => row.tool.name).sort(), Object.keys(examples).sort())
    const foreign = { source: 'third-party', tool: { name: 'external' } }
    for (const bad of [all.slice(1), [...all, all[0]], [...all, foreign],
      all.map(row => row.tool.name === 'write' ? { ...row, tool: h.stock } : row),
      all.map(row => row.tool.name === 'write' ? { ...row, source: 'host' } : row)]) {
      assert.throws(() => verify(bad, h.stock), assert.AssertionError)
    }
    for (const [name, exercise] of Object.entries(examples)) {
      await t.test(`${name}: accepted and boundary`, async () => {
        const tool = h.get(name)
        const run = (args, agent = h.root) => tool.execute(Object.freeze(args), { agent })
        // Only path-based calls need a cwd. Leave audit-producing calls diskless.
        if (name.startsWith('edit_lock_')) h.root.session.header.cwd = '/inventory'
        try { await exercise({ ...h, name, tool, run, requestId }) }
        finally { delete h.root.session.header.cwd }
      })
    }
  })
}
