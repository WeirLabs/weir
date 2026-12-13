import assert from 'node:assert/strict'
// Worktree lane surfaces around the service: guard decisions, the session
// projection, the tool and command adapters, the spawn-adapter lane guard,
// the delegate binding, and the Worktree mode guard.
import { describe, expect, it } from './helpers.js'
import { decideLaneCall, decideModeCall, isLaneQuery, laneGitViolation, tokenize } from '../src/worktree/guard.js'
import { APPROVE_MODES, WORKTREE_PROJECTION_KEY, foldWorktreeState, initialWorktreeState, worktreeStateSchema, worktreeView } from '../src/worktree/projection.js'
import { createWorktreeTools, renderResult } from '../src/worktree/tools.js'
import { COMMAND_USAGE, createWorktreeCommand } from '../src/worktree/command.js'
import { WorktreeError } from '../src/worktree/errors.js'
import { LANES_CONTEXT_NAME, LANES_SECTION_NAME, LANES_SECTION_TEXT, LANES_VARIABLE_NAME, renderBoard, renderChildContract, renderNotice, renderWatchHit } from '../src/worktree/prompts.js'
import { WORKTREE_SERVICE, apply, worktreeSettings } from '../src/worktree/index.js'
import { oneShotLane, spawnGuardedChild, supervisedLane } from '../src/delegate/spawn-adapter.js'
import { createDelegateTool } from '../src/delegate/tool.js'
import { createGroupCoordinator } from '../src/delegate/group-coordinator.js'
import { attachWorktreeModeGuard } from '../src/delegate/worktree-mode.js'
import { DEFAULT_ROBASH, checkBashCommand } from '../src/delegate/robash-guard.js'
import { DEFAULT_ROBASH_PWSH } from '../src/delegate/robash-guard-pwsh.js'
import { createHandlerRecorder } from './helpers/spawn-harness.js'
import { createChildComposition } from '../src/delegate/child-composition.js'

const LANE = '/r/.weir/worktrees/a-001'
const spec = (overrides = {}) => ({
  laneId: 'a-001',
  lanePath: LANE,
  scope: null,
  readOnly: false,
  resolve: (path) => (path.startsWith('/') ? path : `/r/${path}`).replace(/\/+$/, ''),
  ...overrides,
})

describe('lane guard decisions', () => {
  it('requires a workdir inside the lane on every shell call', () => {
    expect(decideLaneCall({ name: 'bash', arguments: { command: 'ls' } }, spec())).toContain(`workdir set to the lane (${LANE})`)
    expect(decideLaneCall({ name: 'bash', arguments: { command: 'ls', workdir: '/r' } }, spec())).toContain('outside the lane')
    expect(decideLaneCall({ name: 'bash', arguments: { command: 'ls', workdir: '/r/.weir/worktrees/a-0010' } }, spec())).toContain('outside the lane')
    expect(decideLaneCall({ name: 'bash', arguments: { command: 'ls', workdir: `${LANE}/src` } }, spec())).toBeUndefined()
    expect(decideLaneCall({ name: 'pwsh', arguments: { command: 'ls', workdir: LANE } }, spec())).toBeUndefined()
  })

  it('refuses branch-moving git and allows ordinary lane git', () => {
    for (const command of ['git checkout main', 'git switch -c x', 'git push', 'git -C /r status', 'cd x && git worktree add y', 'git branch -D weir/a-001', 'git reset --hard origin/main', 'echo $(git checkout main)', '/usr/bin/git switch main', 'echo a | xargs git checkout', 'FOO=1 git push', 'if true; then git switch x; fi', 'sudo -n git push']) {
      expect(laneGitViolation(command), command).toBeTruthy()
    }
    for (const command of ['git status', 'git add . && git commit -m "x; git push"', 'git merge main', 'git rebase main', 'git reset --soft HEAD~1', 'git reset', 'git branch', 'git log --oneline', 'echo git checkout']) {
      expect(laneGitViolation(command), command).toBeNull()
    }
    expect(decideLaneCall({ name: 'bash', arguments: { command: 'git checkout main', workdir: LANE } }, spec())).toContain('git checkout would move or escape the lane branch')
    expect(tokenize('a "b c" d;e')).toEqual(['a', 'b c', 'd', ';', 'e'])
  })

  it('confines write paths to the lane and its scope', () => {
    expect(decideLaneCall({ name: 'write', arguments: { file_path: '/r/a.txt' } }, spec())).toContain('outside the lane')
    expect(decideLaneCall({ name: 'hash_edit', arguments: { file_path: `${LANE}/src/auth/x.js` } }, spec({ scope: ['src/auth/**'] }))).toBeUndefined()
    expect(decideLaneCall({ name: 'edit', arguments: { file_path: `${LANE}/src/billing/x.js` } }, spec({ scope: ['src/auth/**'] }))).toContain('outside the lane scope')
    expect(decideLaneCall({ name: 'write', arguments: { file_path: '.weir/worktrees/a-001/new.txt' } }, spec())).toBeUndefined()
    expect(decideLaneCall({ name: 'read', arguments: { file_path: '/etc/hosts' } }, spec())).toBeUndefined()
  })

  it('refuses unbounded writers for lane writers only', () => {
    expect(decideLaneCall({ name: 'lsp_rename', arguments: { file_path: `${LANE}/a.ts` } }, spec())).toContain('disabled for lane workers')
    expect(decideLaneCall({ name: 'lsp_rename', arguments: {} }, spec({ readOnly: true }))).toBeUndefined()
  })

  it('Worktree mode lets the main agent inspect branches and lanes, nothing more', () => {
    for (const command of ['git branch', 'git branch -a', 'git branch -vv', 'git branch --show-current', 'git branch --list weir/*', 'git branch --merged main', 'git worktree list', 'git worktree list --porcelain']) {
      expect(isLaneQuery(tokenize(command)), command).toBe(true)
    }
    for (const command of ['git branch new', 'git branch -D x', 'git branch -m a b', 'git branch -f x', 'git worktree add y', 'git worktree remove y', 'git -C /x branch', 'git status']) {
      expect(isLaneQuery(tokenize(command)), command).toBe(false)
    }
    const real = (command, _shell, allowLiteralCommand) => checkBashCommand(command, DEFAULT_ROBASH, { allowLiteralCommand })
    const call = (command) => decideModeCall({ name: 'bash', arguments: { command } }, real)
    expect(call('git branch && git worktree list && git log --oneline -3')).toBeUndefined()
    expect(call('git branch -D weir/x')).toContain('read-only')
    expect(call('git worktree add z && git branch')).toContain('read-only')
    expect(call("git branch --list 'weir/*'")).toBeUndefined()
    expect(call("git branch --list weir/*")).toContain('literal argument words')
    expect(call("git ls-files -- '|' '*.txt'")).toBeUndefined()
  })

  it('Worktree mode refuses main-agent writes and mutating shell commands', () => {
    const check = (command) => (command.startsWith('rm') ? 'rm is not allowed' : undefined)
    expect(decideModeCall({ name: 'write', arguments: { file_path: '/r/a' } }, check)).toContain('worktree_open')
    expect(decideModeCall({ name: 'bash', arguments: { command: 'rm -rf x' } }, check)).toContain('read-only')
    expect(decideModeCall({ name: 'bash', arguments: { command: 'git log' } }, check)).toBeUndefined()
    expect(decideModeCall({ name: 'read', arguments: {} }, check)).toBeUndefined()
  })
})

describe('worktree session projection', () => {
  it('exposes current RC1 mode to delegate only while worktree is enabled', () => {
    const session = { id: 'main', seq: 3 }
    const settings = { enabled: true }
    let mode = true
    const projections = {
      getProjections(target, keys) {
        assert.equal(target, session)
        assert.deepEqual(keys, [WORKTREE_PROJECTION_KEY])
        return { asOfSeq: 2, values: { [WORKTREE_PROJECTION_KEY]: { mode } } }
      },
    }
    const services = new Map([['sessionProjections', projections], ['weirSettings', { get: () => settings }]])
    const dispose = apply({
      get: key => services.get(key),
      reflect: { provide: (key, service) => services.set(key, service) },
      tools: { register() {} },
      systemPrompt: { section() {}, variable() {} },
    })
    try {
      const lanes = services.get(WORKTREE_SERVICE)
      assert.equal(lanes.modeOf(session), true)
      mode = false
      assert.equal(lanes.modeOf(session), false)
      mode = true
      settings.enabled = false
      assert.equal(lanes.modeOf(session), false)
    } finally {
      dispose()
    }
  })

  it('flips the mode only when the /worktree command succeeded', () => {
    let state = initialWorktreeState()
    state = foldWorktreeState(state, { type: 'command/run', data: { commandId: 'c1', name: 'worktree', args: ' on' } })
    expect(state.mode).toBe(false)
    state = foldWorktreeState(state, { type: 'command/done', data: { commandId: 'c1', kind: 'error' } })
    expect(state.mode).toBe(false)
    state = foldWorktreeState(state, { type: 'command/run', data: { commandId: 'c2', name: 'worktree', args: 'on' } })
    state = foldWorktreeState(state, { type: 'command/done', data: { commandId: 'c2', kind: 'success' } })
    expect(state.mode).toBe(true)
    expect(state.pending).toEqual({})
    state = foldWorktreeState(state, { type: 'command/run', data: { commandId: 'c3', name: 'worktree', args: 'off' } })
    state = foldWorktreeState(state, { type: 'command/done', data: { commandId: 'c3', kind: 'success' } })
    expect(state.mode).toBe(false)
  })

  it('collects lanes from worktree_open results and ignores unrelated events by reference', () => {
    const state = initialWorktreeState()
    expect(foldWorktreeState(state, { type: 'assistant/message', data: {} })).toBe(state)
    expect(foldWorktreeState(state, { type: 'command/run', data: { commandId: 'x', name: 'worktree', args: 'land a' } })).toBe(state)
    const next = foldWorktreeState(state, { type: 'tool/result', data: { meta: { worktree: { tool: 'worktree_open', lane: 'a-001' } } } })
    expect(next.lanes).toEqual(['a-001'])
    expect(foldWorktreeState(next, { type: 'tool/result', data: { meta: { worktree: { tool: 'worktree_open', lane: 'a-001' } } } })).toBe(next)
    expect(foldWorktreeState(next, { type: 'tool/result', data: { meta: { worktree: { tool: 'worktree_land', lane: 'b-002' } } } })).toBe(next)
    expect(worktreeView(next)).toBe(worktreeView(next))
    expect(worktreeView(next)).toEqual({ mode: false, lanes: ['a-001'], approve: null })
  })

  it('folds /worktree approve only on a successful command pair', () => {
    let state = initialWorktreeState()
    expect(state.approve).toBeNull()
    state = foldWorktreeState(state, { type: 'command/run', data: { commandId: 'a1', name: 'worktree', args: ' approve auto-keep' } })
    expect(state.approve).toBeNull() // pending only: the flip waits for command/done
    state = foldWorktreeState(state, { type: 'command/done', data: { commandId: 'a1', kind: 'error' } })
    expect(state.approve).toBeNull()
    expect(state.pending).toEqual({})
    state = foldWorktreeState(state, { type: 'command/run', data: { commandId: 'a2', name: 'worktree', args: 'approve auto-keep' } })
    state = foldWorktreeState(state, { type: 'command/done', data: { commandId: 'a2', kind: 'success' } })
    expect(state.approve).toBe('auto-keep')
    expect(state.pending).toEqual({})
    // a later switch overwrites the override, and the mode marker is untouched
    state = foldWorktreeState(state, { type: 'command/run', data: { commandId: 'a3', name: 'worktree', args: 'approve manual' } })
    state = foldWorktreeState(state, { type: 'command/done', data: { commandId: 'a3', kind: 'success' } })
    expect(state.approve).toBe('manual')
    expect(state.mode).toBe(false)
  })

  it('an invalid approve value never enters the pending slot, so no settlement can flip it', () => {
    const state = initialWorktreeState()
    const afterRun = foldWorktreeState(state, { type: 'command/run', data: { commandId: 'bad', name: 'worktree', args: 'approve sometimes' } })
    expect(afterRun).toBe(state) // no pending entry: same state reference
    expect(afterRun.pending).toEqual({})
    const settled = foldWorktreeState(afterRun, { type: 'command/done', data: { commandId: 'bad', kind: 'success' } })
    expect(settled.approve).toBeNull()
    // a missing argument is rejected the same way
    expect(foldWorktreeState(state, { type: 'command/run', data: { commandId: 'x', name: 'worktree', args: 'approve' } })).toBe(state)
  })

  it('restart replay restores the same folded state (cold-read safe)', () => {
    const events = [
      { type: 'command/run', data: { commandId: 'c1', name: 'worktree', args: 'on' } },
      { type: 'command/done', data: { commandId: 'c1', kind: 'success' } },
      { type: 'command/run', data: { commandId: 'c2', name: 'worktree', args: 'approve auto-keep' } },
      { type: 'command/done', data: { commandId: 'c2', kind: 'success' } },
      { type: 'tool/result', data: { meta: { worktree: { tool: 'worktree_open', lane: 'a-001' } } } },
    ]
    let state = initialWorktreeState()
    for (const event of events) state = foldWorktreeState(state, event)
    let replayed = initialWorktreeState()
    for (const event of events) replayed = foldWorktreeState(replayed, event)
    expect(replayed).toEqual(state)
    expect(replayed).toEqual({ mode: true, lanes: ['a-001'], pending: {}, approve: 'auto-keep' })
    expect(worktreeView(replayed)).toEqual({ mode: true, lanes: ['a-001'], approve: 'auto-keep' })
  })

  it('legacy logs without an approve command fold to a null override', () => {
    // An old log (before /worktree approve existed) replays into the SAME
    // initial state: the mode marker folds, no approve field is ever set.
    let state = initialWorktreeState()
    state = foldWorktreeState(state, { type: 'command/run', data: { commandId: 'c1', name: 'worktree', args: 'on' } })
    state = foldWorktreeState(state, { type: 'command/done', data: { commandId: 'c1', kind: 'success' } })
    expect(state).toEqual({ mode: true, lanes: [], pending: {}, approve: null })
    expect(worktreeView(state)).toEqual({ mode: true, lanes: [], approve: null })
    // the schema accepts a persisted legacy shape without the approve field,
    // and the fold still works from one
    expect(worktreeStateSchema.parse({ mode: true, lanes: [], pending: {} })).toEqual({ mode: true, lanes: [], pending: {} })
    const legacy = { mode: true, lanes: ['a-001'], pending: {} }
    const next = foldWorktreeState(legacy, { type: 'command/run', data: { commandId: 'a1', name: 'worktree', args: 'approve manual' } })
    expect(foldWorktreeState(next, { type: 'command/done', data: { commandId: 'a1', kind: 'success' } }).approve).toBe('manual')
    // a corrupted approve value is rejected loudly by the schema, never folded
    expect(() => worktreeStateSchema.parse({ mode: true, lanes: [], pending: {}, approve: 'sometimes' })).toThrow(/approve/)
    expect(APPROVE_MODES).toEqual(['manual', 'auto-keep', 'auto-clean'])
  })
})

describe('worktree tools and command', () => {
  const lane = { lane: 'a-001', state: 'ready', summary: 'opened', path: LANE, branch: 'weir/a-001', next: { tool: 'delegate', args: { worktree: 'a-001' } } }
  const fakeService = (overrides = {}) => ({
    open: async () => lane,
    check: async () => ({ ...lane, state: 'landable' }),
    land: async () => ({ ...lane, state: 'landed', merge: { commit: 'abc' } }),
    askCleanup: async () => ({ ...lane, state: 'cleaned', summary: 'removed', next: null }),
    cleanup: async () => ({ ...lane, state: 'kept' }),
    abandon: async () => ({ ...lane, state: 'abandoned' }),
    view: async () => ({ available: true, mode: false, lanes: [] }),
    watch: async (_session, args) => ({ ...lane, state: 'working', summary: `watching for ${args.states.join(', ')}`, watch: { lane: args.lane, states: args.states, expiresAt: 1234 } }),
    ...overrides,
  })
  const exec = (depth = 0) => ({ agent: { session: { id: 's', header: { cwd: '/r', delegationDepth: depth } } }, signal: new AbortController().signal })

  it('declares object-rooted schemas and persists worktree meta', () => {
    const tools = createWorktreeTools(fakeService())
    expect(tools.map((tool) => tool.name)).toEqual(['worktree_open', 'worktree_check', 'worktree_land', 'worktree_cleanup', 'worktree_abandon', 'worktree_watch', 'worktree_scope'])
    for (const tool of tools) {
      expect(tool.parameters.type).toBe('object')
      expect(typeof tool.output.presentationMeta).toBe('function')
    }
    const open = tools[0]
    expect(open.output.presentationMeta({}, lane)).toEqual({ worktree: { tool: 'worktree_open', lane: 'a-001', state: 'ready', summary: 'opened', next: lane.next } })
    expect(renderResult(lane)).toContain('next: delegate({"worktree":"a-001"})')
  })

  it('declares effective mode consequences and exposes idle scope changes only to the main agent', async () => {
    const file = 'test/snapshot.test.js'
    let calls = 0
    const tools = createWorktreeTools(fakeService({ expandScope: async (session, id, add) => {
      calls++
      expect(session.id).toBe('s')
      expect(id).toBe('a-001')
      expect(add).toEqual([file])
      return { ...lane, scope: ['src/**', file], added: [file] }
    } }))
    const scope = tools.find((tool) => tool.name === 'worktree_scope')
    expect(scope.parameters.required).toEqual(['lane', 'add'])
    expect(scope.parameters.properties.add.items.type).toBe('string')
    await scope.execute({ lane: 'a-001', add: [file] }, exec(1)).then(() => expect(1).toBe(0), (error) => expect(error.message).toContain('MAIN_AGENT_ONLY'))
    expect(calls).toBe(0)
    const value = await scope.execute({ lane: 'a-001', add: [file] }, exec())
    expect(scope.output.presentationMeta({}, value).worktree.added).toEqual([file])
    for (const name of ['worktree_land', 'worktree_abandon']) {
      const { description } = tools.find((tool) => tool.name === name)
      expect(description).toMatch(/manual.*auto-keep.*auto-clean/)
      expect(description).toContain('never silently force')
    }
    expect(LANES_SECTION_TEXT).toContain('worktree_scope')
    expect(LANES_SECTION_TEXT).toContain('effective approval mode')
    expect(LANES_SECTION_TEXT).toContain('Do not poll blocked workers')
    expect(LANES_SECTION_TEXT).not.toContain('Only the user approves')
  })

  it('lands then asks for cleanup, and refuses delegated children', async () => {
    const tools = createWorktreeTools(fakeService())
    const land = tools.find((tool) => tool.name === 'worktree_land')
    const value = await land.execute({ lane: 'a-001' }, exec())
    expect(value.state).toBe('landed')
    expect(value.cleanup).toEqual({ state: 'cleaned', summary: 'removed' })
    expect(value.next).toBeNull()
    await land.execute({ lane: 'a-001' }, exec(1)).then(() => expect(1).toBe(0), (error) => expect(error.message).toContain('MAIN_AGENT_ONLY'))
  })

  it('worktree_land passes an already-cleaned auto-path value through without asking again', async () => {
    let askCleanupCalls = 0
    const tools = createWorktreeTools(fakeService({
      land: async () => ({ ...lane, state: 'landed', cleanup: { state: 'cleaned', summary: 'removed' }, next: null }),
      askCleanup: async () => { askCleanupCalls++; return null },
    }))
    const land = tools.find((tool) => tool.name === 'worktree_land')
    const value = await land.execute({ lane: 'a-001' }, exec())
    expect(value.state).toBe('landed')
    expect(value.cleanup).toEqual({ state: 'cleaned', summary: 'removed' })
    expect(askCleanupCalls).toBe(0)
  })

  it('worktree_watch: object-rooted schema without any timeout field, watch meta, main-agent only', async () => {
    const tools = createWorktreeTools(fakeService())
    const watch = tools.find((tool) => tool.name === 'worktree_watch')
    expect(watch.parameters.type).toBe('object')
    expect(watch.parameters.required).toEqual(['lane', 'states'])
    // The model can never set or override the timeout (settings-own lifetime).
    expect(Object.keys(watch.parameters.properties)).toEqual(['lane', 'states'])
    expect(watch.parameters.properties.states.type).toBe('array')
    const value = await watch.execute({ lane: 'a-001', states: ['landable'] }, exec())
    expect(value.watch).toEqual({ lane: 'a-001', states: ['landable'], expiresAt: 1234 })
    expect(watch.output.presentationMeta({}, value).worktree).toEqual({
      tool: 'worktree_watch', lane: 'a-001', state: 'working', summary: 'watching for landable', next: lane.next,
      watch: { lane: 'a-001', states: ['landable'], expiresAt: 1234 },
    })
    await watch.execute({ lane: 'a-001', states: ['landable'] }, exec(1)).then(() => expect(1).toBe(0), (error) => expect(error.message).toContain('MAIN_AGENT_ONLY'))
    // an UNWATCHABLE_STATE refusal surfaces the code and the watchable states
    const refusing = createWorktreeTools(fakeService({ watch: async () => { throw new WorktreeError('UNWATCHABLE_STATE', 'cannot watch "working"', { data: { watchable: ['landable'] } }) } }))
    await refusing.find((tool) => tool.name === 'worktree_watch').execute({ lane: 'a-001', states: ['working'] }, exec()).then(
      () => expect(1).toBe(0),
      (error) => {
        expect(error.message).toContain('UNWATCHABLE_STATE')
        expect(error.message).toContain('landable')
      },
    )
  })

  it('renders lane errors with their code and next step', async () => {
    const tools = createWorktreeTools(fakeService({ open: async () => { throw new WorktreeError('MAX_ACTIVE', 'too many', { next: { waitFor: 'user', hint: 'free one' } }) } }))
    await tools[0].execute({ title: 'x' }, exec()).then(() => expect(1).toBe(0), (error) => {
      expect(error.message).toContain('MAX_ACTIVE: too many')
      expect(error.message).toContain('next: wait for user (free one)')
    })
  })

  it('the command maps verbs to the service and treats a user land as approval', async () => {
    const calls = []
    const service = fakeService({
      land: async (_agent, id, options) => { calls.push(['land', id, options]); return { ...lane, state: 'landed' } },
      askCleanup: async () => { calls.push(['askCleanup']); return null },
      cleanup: async (_session, id, mode) => { calls.push(['clean', id, mode]); return { ...lane, state: 'cleaned' } },
    })
    const command = createWorktreeCommand(service, { modeAvailable: async () => null })
    const agent = { session: { id: 's', header: { cwd: '/r' } } }
    expect((await command.handler({ agent, rawInput: ' land a-001' })).kind).toBe('success')
    expect(calls[0]).toEqual(['land', 'a-001', { userApproved: true }])
    expect((await command.handler({ agent, rawInput: 'clean a-001 all' })).kind).toBe('success')
    expect(calls.at(-1)).toEqual(['clean', 'a-001', 'all'])
    expect((await command.handler({ agent, rawInput: 'clean a-001 nuke' })).kind).toBe('error')
    expect((await command.handler({ agent, rawInput: 'bogus' })).text).toContain('Usage: /worktree')
    const switched = await command.handler({ agent, rawInput: 'on' })
    expect(switched.kind).toBe('success')
    expect(switched.text).toContain('changes go through lanes')
    expect(switched.text).toContain('Lanes work without this mode; it is optional discipline.')
    const refusing = createWorktreeCommand(service, { modeAvailable: async () => 'not inside a git repository' })
    expect((await refusing.handler({ agent, rawInput: 'on' })).text).toContain('not inside a git repository')
  })

  it('the command maps a trailing --force on clean and abandon, and rejects unknown extras', async () => {
    const calls = []
    const service = fakeService({
      cleanup: async (_session, id, mode, options) => { calls.push(['clean', id, mode, options]); return { ...lane, state: 'cleaned' } },
      abandon: async (_agent, id, options) => { calls.push(['abandon', id, options]); return { ...lane, state: 'abandoned' } },
    })
    const command = createWorktreeCommand(service, { modeAvailable: async () => null })
    const agent = { session: { id: 's', header: { cwd: '/r' } } }
    // without the flag: never forced
    expect((await command.handler({ agent, rawInput: 'clean a-001 all' })).kind).toBe('success')
    expect(calls.at(-1)).toEqual(['clean', 'a-001', 'all', { by: 'user', force: false }])
    // the typed override, position-independent among the trailing words
    expect((await command.handler({ agent, rawInput: 'clean a-001 worktree --force' })).kind).toBe('success')
    expect(calls.at(-1)).toEqual(['clean', 'a-001', 'worktree', { by: 'user', force: true }])
    expect((await command.handler({ agent, rawInput: 'clean a-001 --force all' })).kind).toBe('success')
    expect(calls.at(-1)).toEqual(['clean', 'a-001', 'all', { by: 'user', force: true }])
    expect((await command.handler({ agent, rawInput: 'abandon a-001 --force' })).kind).toBe('success')
    expect(calls.at(-1)).toEqual(['abandon', 'a-001', { mode: undefined, force: true }])
    expect((await command.handler({ agent, rawInput: 'abandon a-001 --force all' })).kind).toBe('success')
    expect(calls.at(-1)).toEqual(['abandon', 'a-001', { mode: 'all', force: true }])
    // unknown extras and a missing mode still fall to Usage
    expect((await command.handler({ agent, rawInput: 'clean a-001 all bogus' })).text).toContain('Usage: /worktree clean <lane> keep|worktree|all [--force]')
    expect((await command.handler({ agent, rawInput: 'clean a-001 --force' })).text).toContain('Usage: /worktree clean')
    expect((await command.handler({ agent, rawInput: 'clean a-001 --force --force' })).text).toContain('Usage: /worktree clean')
    expect((await command.handler({ agent, rawInput: 'abandon a-001 bogus --force' })).text).toContain('Usage: /worktree abandon <lane> [keep|worktree|all] [--force]')
    // the usage string names the override on both verbs
    expect(COMMAND_USAGE).toContain('clean <lane> worktree|all|keep [--force]')
    expect(COMMAND_USAGE).toContain('abandon <lane> [keep|worktree|all] [--force]')
  })

  it('the command renders a blocked removal concisely with its next hint (no raw git output)', async () => {
    const service = fakeService({
      cleanup: async () => {
        throw new WorktreeError('REMOVE_BLOCKED', 'removal blocked: the worktree contains modified or untracked files (0 modified, 1 untracked)', {
          lane: 'a-001',
          next: { waitFor: 'user', hint: 'the user retries with the explicit force override: /worktree clean a-001 worktree --force' },
        })
      },
    })
    const command = createWorktreeCommand(service, { modeAvailable: async () => null })
    const agent = { session: { id: 's', header: { cwd: '/r' } } }
    const out = await command.handler({ agent, rawInput: 'clean a-001 worktree' })
    expect(out.kind).toBe('error')
    expect(out.text).toContain('REMOVE_BLOCKED')
    expect(out.text).toContain('modified or untracked')
    expect(out.text).toContain('next: wait for user')
    expect(out.text).toContain('/worktree clean a-001 worktree --force')
    expect(out.text).not.toContain('fatal:')
  })

  it('the command skips the cleanup card when land() already cleaned up (auto path)', async () => {
    const calls = []
    const service = fakeService({
      land: async () => { calls.push(['land']); return { ...lane, state: 'landed', cleanup: { state: 'cleaned', summary: 'removed all' }, next: null } },
      askCleanup: async () => { calls.push(['askCleanup']); return null },
    })
    const command = createWorktreeCommand(service, { modeAvailable: async () => null })
    const agent = { session: { id: 's', header: { cwd: '/r' } } }
    const out = await command.handler({ agent, rawInput: 'land a-001' })
    expect(out.kind).toBe('success')
    expect(out.text).toContain('lane a-001: landed')
    expect(calls).toEqual([['land']])
  })

  it('/worktree approve echoes the effective mode and its source, rejecting anything else', async () => {
    const service = fakeService({ approveGlobal: () => 'auto-clean' })
    const command = createWorktreeCommand(service, { modeAvailable: async () => null })
    const agent = { session: { id: 's', header: { cwd: '/r' } } }
    const manual = await command.handler({ agent, rawInput: 'approve manual' })
    expect(manual.kind).toBe('success')
    expect(manual.text).toContain('Auto-approve mode: manual')
    expect(manual.text).toContain('session override')
    expect(manual.text).toContain('auto-clean')
    const matching = await command.handler({ agent, rawInput: 'approve auto-clean' })
    expect(matching.kind).toBe('success')
    expect(matching.text).toContain('Auto-approve mode: auto-clean')
    expect(matching.text).toContain('matches the global default')
    const invalid = await command.handler({ agent, rawInput: 'approve sometimes' })
    expect(invalid.kind).toBe('error')
    expect(invalid.text).toContain('valid modes: manual, auto-keep, auto-clean')
    const missing = await command.handler({ agent, rawInput: 'approve' })
    expect(missing.kind).toBe('error')
    expect(missing.text).toContain('Usage: /worktree approve')
    // the global default falls back to auto-clean without a service echo
    const bare = createWorktreeCommand(fakeService(), { modeAvailable: async () => null })
    const override = await bare.handler({ agent, rawInput: 'approve auto-keep' })
    expect(override.text).toContain('session override')
    expect(override.text).toContain('auto-clean')
    const usage = await bare.handler({ agent, rawInput: 'bogus' })
    expect(usage.text).toContain('approve manual|auto-keep|auto-clean')
  })
})

describe('worktree text and settings', () => {
  it('renders the board, the child contract, and notices', () => {
    const record = { id: 'a-001', state: 'landable', landableTree: 'abcdef1234', path: LANE, branch: 'weir/a-001', base: { branch: 'main' }, scope: ['src/**'] }
    expect(renderBoard({ lanes: [], mode: false })).toBe('')
    expect(renderBoard({ lanes: [record], mode: true })).toContain('a-001 · landable · next: worktree_land({"lane":"a-001"})')
    expect(renderChildContract(record, { readOnly: false })).toContain('Commit your finished work on weir/a-001')
    expect(renderChildContract(record, { readOnly: false })).toContain('src/**')
    expect(renderNotice(record)).toContain('[worktree] lane a-001 landable@abcdef1 → next: worktree_land({"lane":"a-001"})')
    // watch facts: the board appends `· N watching` only when watches exist
    expect(renderBoard({ lanes: [record], mode: false, watches: [] })).toContain('a-001 · landable · next:')
    expect(renderBoard({ lanes: [record], mode: false, watches: [] })).not.toContain('watching')
    const watched = renderBoard({ lanes: [record], mode: false, watches: [
      { id: 'w1', laneId: 'a-001', sessionId: 's1', states: ['landable'], createdAt: 1, expiresAt: 2 },
      { id: 'w2', laneId: 'a-001', sessionId: 's2', states: ['abandoned'], createdAt: 1, expiresAt: 2 },
      { id: 'w3', laneId: 'b-002', sessionId: 's3', states: ['landable'], createdAt: 1, expiresAt: 2 },
    ] })
    expect(watched).toContain('a-001 · landable · 2 watching · next:')
    expect(renderWatchHit(record)).toContain('[worktree] watch hit: lane a-001 reached landable → next: worktree_land({"lane":"a-001"})')
  })

  it('layers settings over row config over defaults', () => {
    expect(worktreeSettings({}, undefined)).toEqual({ enabled: true, root: '.weir/worktrees', maxActive: 4, autoSetup: true, watchTimeoutMinutes: 360 })
    expect(worktreeSettings({ maxActive: 2 }, { autoSetup: false })).toEqual({ enabled: true, root: '.weir/worktrees', maxActive: 2, autoSetup: false, watchTimeoutMinutes: 360 })
    expect(worktreeSettings({}, { watchTimeoutMinutes: 90 }).watchTimeoutMinutes).toBe(90)
    expect(worktreeSettings({ watchTimeoutMinutes: 45 }, { watchTimeoutMinutes: undefined }).watchTimeoutMinutes).toBe(45)
    expect(worktreeSettings({}, { watchTimeoutMinutes: 0 }).watchTimeoutMinutes).toBe(360)
    expect(worktreeSettings({}, { watchTimeoutMinutes: 90.9 }).watchTimeoutMinutes).toBe(90)
    expect(worktreeSettings({}, { maxActive: 0, enabled: false }).maxActive).toBe(4)
  })
})

describe('spawn adapter lane guard', () => {
  /** One lane-guard spawn against a fake DSH 0.2.1 start surface. */
  async function laneSpawn({ laneGuard = spec(), robash = () => ({ enabled: false, lists: {} }), mutateChild } = {}) {
    const children = new Map()
    const recorder = createHandlerRecorder()
    const ctx = { on: recorder.on }
    // A minimal deps surface: no composition here (the lane guard is the unit
    // under test), one reserved child id, and the captured live agent.
    const deps = {
      subagents: {
        async startActivation(activation) {
          const applied = { guards: [] }
          const agent = {
            id: activation.childId,
            session: { header: { delegationDepth: 1 } },
            ctx: { tools: { guard: (fn) => { applied.guards.push(fn); return () => {} } } },
          }
          mutateChild?.(agent, applied)
          children.set(activation.childId, { agent, applied })
          return { childId: activation.childId, result: Promise.resolve({}), dispose: async () => { children.delete(activation.childId); (applied.disposed = (applied.disposed ?? 0) + 1) } }
        },
      },
      agents: { get: (id) => children.get(id)?.agent },
      reserveChildId: () => 'c1',
      robash,
    }
    const started = await spawnGuardedChild({ target: { persona: 'p', label: 'l' }, prompt: [], parent: {}, signal: undefined, laneGuard }, oneShotLane(), deps)
    return { started, children, ...deps }
  }

  it('attaches the lane guard to a writing one-shot child', async () => {
    const { children } = await laneSpawn()
    const guards = children.get('c1').applied.guards
    expect(guards).toHaveLength(1)
    expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toContain('workdir')
  })

  it('tears a one-shot child down when the lane guard cannot attach', async () => {
    const spawned = await laneSpawn({ mutateChild: (agent) => { agent.ctx = {} } }).then(
      () => { throw new Error('expected a rejection') },
      (error) => error,
    )
    // The supervise-style teardown wraps the guard failure for one-shot lanes.
    expect(spawned.message).toContain('lane guard')
  })

  it('rethrows for supervised members so the group rollback terminates them', async () => {
    const members = []
    const children = new Map()
    const lane = supervisedLane({ coordinator: { registerMember: (record) => record }, groupName: 'g', members })
    const deps = {
      subagents: {
        async startActivation(activation) {
          // A live agent whose scope exposes no guard channel at all.
          children.set(activation.childId, { agent: { id: activation.childId, ctx: {} } })
          return { childId: activation.childId }
        },
      },
      agents: { get: (id) => children.get(id)?.agent },
      reserveChildId: () => 'm1',
      robash: () => ({ enabled: false }),
    }
    await spawnGuardedChild({ target: { persona: 'p', label: 'l' }, prompt: [], parent: {}, laneGuard: spec() }, lane, deps).then(
      () => expect(1).toBe(0),
      (error) => expect(error.message).toContain('no tool guard'),
    )
    expect(members.map((member) => member.id)).toEqual(['m1'])
  })
})

describe('delegate lane binding', () => {
  function delegateWith({ lanes, target = { persona: 'p', label: 'quick', readOnly: false }, resultText = () => 'done', startActivation } = {}) {
    const disposed = []
    const spawned = []
    const continued = []
    const children = new Map()
    const recorder = createHandlerRecorder()
    // A REAL child-composition shim: the implicit-supervision assertions read
    // the persona section and tool restriction the child actually received.
    const composition = createChildComposition({
      ctx: { on: recorder.on },
      audit: () => {},
      logger: { warn: () => {} },
    })
    let reserved = 0
    const makeChild = (id) => {
      const applied = { sections: [], restrictions: [], guards: [] }
      const agent = {
        id,
        session: { header: { delegationDepth: 1 } },
        ctx: {
          systemPrompt: { section: (section) => { applied.sections.push(section); return () => {} }, getSectionOrder: () => 0 },
          tools: {
            view: () => ({ restrictableNames: new Set(['bash', 'read', 'write', 'edit', 'delegate', 'send_message', 'workflow']) }),
            restrict: (filter) => { applied.restrictions.push(filter); return () => {} },
            guard: (fn) => { applied.guards.push(fn); return () => {} },
          },
        },
      }
      children.set(id, { agent, applied })
      recorder.handlers['agent/created']?.({ agent, source: 'startup' })
      return { agent, applied }
    }
    // A REAL coordinator: the implicit-supervision tests assert registration,
    // resume/terminate lookups, and group-name reuse through it.
    const coordinator = createGroupCoordinator({ sendTo: async () => {}, interruptChild: () => {}, schedule: () => {} })
    const tool = createDelegateTool({
      resolveTarget: async () => target,
      loadSkill: async () => '',
      subagents: {
        // DSH 0.2.1 single start entry: 'caller' is the one-shot lane, 'parent'
        // the continuable/supervised lanes. The child id is the caller-reserved
        // one (the composition registration is keyed by it).
        startActivation: startActivation ?? (async (activation) => {
          const id = activation.childId
          if (activation.delivery === 'caller') {
            spawned.push(activation)
            makeChild(id)
            return { childId: id, result: Promise.resolve({ output: [{ type: 'text', text: resultText(activation) }], stopReason: 'completed' }), dispose: async () => disposed.push(id) }
          }
          continued.push(activation)
          makeChild(id)
          return { childId: id, messageId: `msg-${id}` }
        }),
      },
      jobs: undefined,
      robash: () => ({ enabled: false, lists: {} }),
      coordinatorFor: async () => coordinator,
      agents: { get: (id) => children.get(id)?.agent },
      lanes: () => lanes,
      composition,
      // Deterministic reserved child ids (the adapter's name for the caller-
      // allocated 0.2.1 child identity), one counter across both lanes.
      reserveChildId: () => `child-${++reserved}`,
    })
    return { tool, spawned, continued, coordinator, children, disposed }
  }
  const exec = { agent: { id: 'p', session: { id: 'p', header: { cwd: '/r', delegationDepth: 0 } } }, signal: new AbortController().signal }

  function fakeLanes({ mode = false, settled = { id: 'a-001', state: 'landable', notice: '[worktree] lane a-001 landable → next: worktree_land' } } = {}) {
    const log = []
    return {
      log,
      enabled: () => true,
      modeOf: () => mode,
      resolveArgPath: (_cwd, path) => path,
      prepareBind: async (_session, laneId, options) => {
        log.push(['bind', laneId, options.readOnly])
        return {
          lane: { id: laneId },
          spec: { laneId, lanePath: LANE, scope: null, readOnly: options.readOnly },
          contract: `<lane id="${laneId}">contract</lane>`,
          commit: async (childId) => log.push(['commit', childId]),
          rollback: async () => log.push(['rollback']),
          transfer: async (from, to) => log.push(['transfer', from, to]),
        }
      },
      childSettled: async (childId, _session, options) => {
        log.push(['settled', childId, options])
        return settled
      },
    }
  }

  it('binds, labels, adds the contract, guards, and reports the host check', async () => {
    const lanes = fakeLanes()
    const { tool, spawned } = delegateWith({ lanes })
    const value = await tool.execute({ category: 'quick', prompt: 'TASK: x', worktree: 'a-001' }, exec)
    expect(spawned[0].label).toBe('quick · lane:a-001')
    expect(spawned[0].prompt.at(-1).text).toContain('<lane id="a-001">')
    expect(lanes.log).toEqual([['bind', 'a-001', false], ['commit', 'child-1'], ['settled', 'child-1', { silent: true }]])
    expect(value.results[0].lane.notice).toContain('worktree_land')
    expect(tool.output.render({}, value)[0].text).toContain('[worktree] lane a-001 landable')
  })

  it('rolls the reservation back when the spawn fails', async () => {
    const lanes = fakeLanes()
    const { tool } = delegateWith({ lanes, startActivation: async () => { throw new Error('spawn failed') } })
    await tool.execute({ category: 'quick', prompt: 'TASK: x', worktree: 'a-001' }, exec).then(() => expect(1).toBe(0), () => {})
    expect(lanes.log.map((entry) => entry[0])).toEqual(['bind', 'rollback'])
  })

  it('Worktree mode requires a lane for writing delegations, not for read-only ones', async () => {
    const lanes = fakeLanes({ mode: true })
    const writer = delegateWith({ lanes })
    await writer.tool.execute({ category: 'quick', prompt: 'TASK: x' }, exec).then(() => expect(1).toBe(0), (error) => expect(error.message).toContain('WORKTREE_REQUIRED'))
    expect(writer.spawned).toHaveLength(0)
    const reader = delegateWith({ lanes, target: { persona: 'p', label: 'finder', readOnly: true, robash: { enabled: false }, toolFilter: { allow: ['read'] } } })
    await reader.tool.execute({ agent: 'finder', prompt: 'TASK: find' }, exec)
    expect(reader.spawned).toHaveLength(1)
  })

  it('surfaces lane refusals with their next step and spawns nothing', async () => {
    const lanes = fakeLanes()
    lanes.prepareBind = async () => { throw new WorktreeError('LANE_BUSY', 'lane a-001 already has a bound worker', { next: { waitFor: 'child-settle' } }) }
    const { tool, spawned } = delegateWith({ lanes })
    await tool.execute({ category: 'quick', prompt: 'TASK: x', worktree: 'a-001' }, exec).then(() => expect(1).toBe(0), (error) => {
      expect(error.message).toContain('LANE_BUSY')
      expect(error.message).toContain('next: wait for child-settle')
    })
    expect(spawned).toHaveLength(0)
  })

  it('transfers an escalated foreground binding and settles only the replacement id', async () => {
    const lanes = fakeLanes()
    const { tool, spawned } = delegateWith({ lanes, resultText: ({ label }) => label.endsWith('(escalated)') ? 'second report' : 'ESCALATE: deep-plus\nfindings' })
    const value = await tool.execute({ category: 'deep', worktree: 'a-001', prompt: 'TASK: investigate' }, exec)
    assert.deepEqual(lanes.log, [['bind', 'a-001', false], ['commit', 'child-1'], ['transfer', 'child-1', 'child-2'], ['settled', 'child-2', { silent: true }]])
    assert.match(spawned[1].prompt[0].text, /findings/)
    assert.equal(value.results[0].id, 'child-2')
    assert.equal(value.results[0].text, 'second report')
  })

  it('disposes the escalation replacement before surfacing a refused transfer', async () => {
    const lanes = fakeLanes()
    const prepare = lanes.prepareBind
    lanes.prepareBind = async (...args) => ({ ...await prepare(...args), transfer: async () => {
      throw new WorktreeError('LANE_RESERVATION_LOST', 'binding was reclaimed')
    } })
    const { tool, disposed } = delegateWith({ lanes, resultText: () => 'ESCALATE: deep-plus' })
    await assert.rejects(tool.execute({ category: 'deep', worktree: 'a-001', prompt: 'TASK: investigate' }, exec), { code: 'LANE_RESERVATION_LOST' })
    assert.deepEqual(disposed, ['child-2'])
    assert.deepEqual(lanes.log, [['bind', 'a-001', false], ['commit', 'child-1']])
  })

  it('dispatches one mixed implicit batch to distinct lane groups and ordinary children', async () => {
    const lanes = fakeLanes()
    const { tool, continued, spawned } = delegateWith({ lanes })
    const value = await tool.execute({ tasks: [
      { category: 'quick', prompt: 'a', mode: 'continuable', worktree: 'a-001' },
      { category: 'quick', prompt: 'unbound', mode: 'continuable' },
      { category: 'quick', prompt: 'b', mode: 'continuable', worktree: 'b-002' },
      { category: 'quick', prompt: 'one-shot', worktree: 'c-003' },
    ] }, exec)
    assert.deepEqual(value.groups.map(({ lane, group, members }) => [lane, group, members[0].id]), [
      ['a-001', 'lane:a-001', 'child-1'], ['b-002', 'lane:b-002', 'child-3'],
    ])
    assert.equal(value.children[0].childId, 'child-2')
    assert.equal(value.results[0].id, 'child-4')
    assert.equal(spawned[0].label, 'quick · lane:c-003')
    assert.deepEqual(continued.map(({ label }) => label), ['quick · lane:a-001', 'quick', 'quick · lane:b-002'])
    const text = tool.output.render({}, value)[0].text
    for (const token of ['lane:a-001', 'lane:b-002', 'child-2', 'lane:c-003']) assert.ok(text.includes(token))
  })

  it('without the parameter and without Worktree mode nothing changes', async () => {
    const lanes = fakeLanes()
    const { tool, spawned } = delegateWith({ lanes })
    await tool.execute({ category: 'quick', prompt: 'TASK: x' }, exec)
    expect(spawned[0].label).toBe('quick')
    expect(lanes.log).toEqual([])
  })

  it('refuses the parameter when the capability is off', async () => {
    const { tool } = delegateWith({ lanes: undefined })
    await tool.execute({ category: 'quick', prompt: 'TASK: x', worktree: 'a-001' }, exec).then(() => expect(1).toBe(0), (error) => expect(error.message).toContain('WORKTREE_DISABLED'))
  })

  it('routes a lane-bound continuable worker through the implicit supervised group (resumable-lane-workers D3)', async () => {
    const lanes = fakeLanes()
    const { tool, spawned, continued, coordinator, children } = delegateWith({ lanes })
    const value = await tool.execute({ category: 'quick', prompt: 'TASK: x', mode: 'continuable', worktree: 'a-001', name: 'worker' }, exec)
    expect(value.supervised).toBe(true)
    expect(value.implicit).toBe(true)
    expect(value.group).toBe('lane:a-001')
    expect(value.lane).toBe('a-001')
    expect(value.members).toEqual([{ id: 'child-1', name: 'quick' }])
    expect(spawned).toHaveLength(0) // not the one-shot lane
    expect(continued).toHaveLength(1)
    const spec = continued[0]
    // The full supervision package: SUPERVISION_CONTRACT persona, send_message
    // denied, the lane contract appended to the prompt, the lane binding committed.
    const child = children.get('child-1')
    const persona = child.applied.sections.find((section) => section.name === 'deployment:persona-prefix')
    expect(persona.text).toContain('Terminal status contract')
    expect(child.applied.restrictions[0].deny).toContain('send_message')
    expect(spec.prompt.at(-1).text).toContain('<lane id="a-001">')
    expect(lanes.log).toEqual([['bind', 'a-001', false], ['commit', 'child-1']])
    // Registered: resume_agent / terminate_agent / supervised_status find the member.
    expect(coordinator.memberOf('child-1')?.group).toBe('lane:a-001')
    const rendered = tool.output.render({}, value)[0].text
    expect(rendered).toContain('implicit supervised group "lane:a-001"')
    expect(rendered).toContain('lane a-001')
    expect(rendered).toContain('child-1')
  })

  it('rejects an explicit group name with the reserved lane: prefix before any lane work (D5)', async () => {
    const lanes = fakeLanes()
    const { tool, spawned, continued } = delegateWith({ lanes })
    await tool.execute({ group: 'lane:a-001', tasks: [{ category: 'quick', prompt: 'TASK: x' }] }, exec).then(
      () => expect(1).toBe(0),
      (error) => expect(error.message).toContain('reserved "lane:" prefix'),
    )
    expect(spawned).toHaveLength(0)
    expect(continued).toHaveLength(0)
    expect(lanes.log).toEqual([])
  })

  it('still rejects mode combined with an explicit group when a lane is named (D5)', async () => {
    const lanes = fakeLanes()
    const { tool, spawned, continued } = delegateWith({ lanes })
    await tool.execute({ group: 'crew', mode: 'continuable', worktree: 'a-001', tasks: [{ category: 'quick', prompt: 'TASK: x' }] }, exec).then(
      () => expect(1).toBe(0),
      (error) => expect(error.message).toContain('mode and group cannot be combined'),
    )
    expect(spawned).toHaveLength(0)
    expect(continued).toHaveLength(0)
    expect(lanes.log).toEqual([])
  })

  it('keeps group + worktree (no mode) legal: an explicit supervised group binds the lane (D5)', async () => {
    const lanes = fakeLanes()
    const { tool, continued } = delegateWith({ lanes })
    const value = await tool.execute({ group: 'crew', worktree: 'a-001', tasks: [{ category: 'quick', prompt: 'TASK: x' }] }, exec)
    expect(value.supervised).toBe(true)
    expect(value.implicit).toBeUndefined()
    expect(value.group).toBe('crew')
    expect(continued[0].prompt.at(-1).text).toContain('<lane id="a-001">')
    expect(lanes.log).toEqual([['bind', 'a-001', false], ['commit', 'child-1']])
  })

  it('a mixed batch keeps sequential item order: one-shot settles the lane, then the continuable joins the implicit group', async () => {
    const lanes = fakeLanes()
    const { tool, spawned, continued } = delegateWith({ lanes })
    const value = await tool.execute({
      worktree: 'a-001',
      tasks: [
        { category: 'quick', prompt: 'TASK: one', mode: 'one-shot' },
        { category: 'quick', prompt: 'TASK: two', mode: 'continuable' },
      ],
    }, exec)
    expect(value.implicit).toBe(true)
    expect(value.group).toBe('lane:a-001')
    expect(value.results).toHaveLength(1)
    expect(value.results[0].text).toBe('done')
    expect(spawned).toHaveLength(1)
    expect(continued).toHaveLength(1)
    expect(lanes.log).toEqual([
      ['bind', 'a-001', false],
      ['commit', 'child-1'],
      ['settled', 'child-1', { silent: true }],
      ['bind', 'a-001', false],
      ['commit', 'child-2'],
    ])
    const rendered = tool.output.render({}, value)[0].text
    expect(rendered).toContain('implicit supervised group')
    expect(rendered).toContain('done')
  })

  it('a second lane-bound continuable dispatch into the live implicit group is refused (no silent insertion)', async () => {
    const lanes = fakeLanes()
    const { tool, continued } = delegateWith({ lanes })
    await tool.execute({ category: 'quick', prompt: 'TASK: x', mode: 'continuable', worktree: 'a-001' }, exec)
    await tool.execute({ category: 'quick', prompt: 'TASK: y', mode: 'continuable', worktree: 'a-001' }, exec).then(
      () => expect(1).toBe(0),
      (error) => expect(error.message).toContain('does not accept insertion'),
    )
    expect(continued).toHaveLength(1) // the refusal spawned nothing
  })

  it('the implicit group name is reusable once the group settled', async () => {
    const lanes = fakeLanes()
    const { tool, continued, coordinator } = delegateWith({ lanes })
    await tool.execute({ category: 'quick', prompt: 'TASK: x', mode: 'continuable', worktree: 'a-001' }, exec)
    coordinator.terminate('child-1', 'batch done') // terminal: the group settles
    const again = await tool.execute({ category: 'quick', prompt: 'TASK: y', mode: 'continuable', worktree: 'a-001' }, exec)
    expect(again.group).toBe('lane:a-001')
    expect(again.members).toEqual([{ id: 'child-2', name: 'quick' }])
    expect(continued).toHaveLength(2)
  })
})

describe('Worktree mode guard on main agents', () => {
  function harness(mode) {
    const handlers = {}
    const ctx = { on: (name, fn) => { handlers[name] = fn; return () => {} } }
    attachWorktreeModeGuard(ctx, { lanes: () => ({ modeOf: () => mode.on }), robash: () => ({ enabled: true, lists: { bash: DEFAULT_ROBASH, pwsh: DEFAULT_ROBASH_PWSH } }) })
    const guards = []
    const main = { id: 'm', session: { header: { delegationDepth: 0 } }, ctx: { tools: { guard: (fn) => { guards.push(fn); return () => {} } } } }
    const child = { id: 'c', session: { header: { delegationDepth: 1 } }, ctx: { tools: { guard: (fn) => { guards.push(fn); return () => {} } } } }
    handlers['agent/created']({ agent: main })
    handlers['agent/created']({ agent: child })
    return { guard: guards[0], count: guards.length, main, child }
  }

  it('covers a main agent that existed before the plugin mounted, through the scope guard and the existing roots', () => {
    const mode = { on: true }
    const scopeGuards = []
    const existingGuards = []
    const existing = { id: 'early', session: { header: { delegationDepth: 0 } }, ctx: { tools: { guard: (fn) => { existingGuards.push(fn); return () => {} } } } }
    const ctx = {
      on: () => () => {},
      tools: { guard: (fn) => { scopeGuards.push(fn); return () => {} } },
      get: (name) => (name === 'agents' ? { roots: () => [existing] } : undefined),
    }
    attachWorktreeModeGuard(ctx, { lanes: () => ({ modeOf: () => mode.on }), robash: () => ({ enabled: true, lists: { bash: DEFAULT_ROBASH, pwsh: DEFAULT_ROBASH_PWSH } }) })
    expect(scopeGuards).toHaveLength(1)
    expect(existingGuards).toHaveLength(1)
    const call = { name: 'bash', agent: existing, arguments: { command: 'git branch -D x' } }
    expect(scopeGuards[0](call)).toContain('read-only')
    expect(existingGuards[0](call)).toContain('read-only')
    expect(scopeGuards[0]({ name: 'bash', agent: existing, arguments: { command: 'git branch' } })).toBeUndefined()
    const child = { id: 'c', session: { header: { delegationDepth: 1 } } }
    expect(scopeGuards[0]({ name: 'write', agent: child, arguments: { file_path: '/r/a' } })).toBeUndefined()
    mode.on = false
    expect(scopeGuards[0](call)).toBeUndefined()
  })

  it('guards only main agents and only while the mode is on', () => {
    const mode = { on: false }
    const { guard, count, main, child } = harness(mode)
    expect(count).toBe(1)
    expect(guard({ name: 'write', agent: main, arguments: { file_path: '/r/a' } })).toBeUndefined()
    mode.on = true
    expect(guard({ name: 'write', agent: main, arguments: { file_path: '/r/a' } })).toContain('Worktree mode is on')
    expect(guard({ name: 'bash', agent: main, arguments: { command: 'git checkout -b x' } })).toContain('read-only')
    expect(guard({ name: 'bash', agent: main, arguments: { command: 'git status' } })).toBeUndefined()
    expect(guard({ name: 'write', agent: child, arguments: { file_path: '/r/a' } })).toBeUndefined()
  })
})

describe('worktree orchestrator-only prompt surfaces', () => {
  // The lanes section and the live board are orchestrator-facing: both render
  // '' when the assembly context is a delegated child (a lane-bound child gets
  // the lane contract in its delegation prompt instead). Driven through the
  // real apply() with a minimal ctx double.
  function fakePluginCtx() {
    const sections = []
    const variables = new Map()
    const contexts = []
    const ctx = {
      logger: { warn() {} },
      emit() {},
      systemPrompt: {
        section: (section) => { sections.push(section); return () => {} },
        variable: (name, provider) => { variables.set(name, provider); return () => {} },
        context: (entry) => { contexts.push(entry); return () => {} },
      },
      tools: { register: () => () => {} },
      get: (key) =>
        key === 'sessionProjections'
          ? { register: () => () => {}, stateOf: () => ({ mode: true }) }
          : undefined,
      inject: () => {},
    }
    return { ctx, sections, contexts, variables }
  }

  it('renders the lanes section and board for main agents, empty for delegated children', () => {
    const { ctx, sections, contexts, variables } = fakePluginCtx()
    const dispose = apply(ctx, {})
    const child = { agent: { session: { header: { delegationDepth: 1 } } } }
    const main = { agent: { session: { id: 'main-1', header: { cwd: '/nonexistent' } } } }

    expect(sections).toHaveLength(1)
    expect(sections[0].name).toBe(LANES_SECTION_NAME)
    // Static bare variable reference: the suppression rides the variable
    // provider (a function-valued section text proved fragile in this
    // runtime). Main-shaped contexts render LANES_SECTION_TEXT
    // byte-identically; a delegated child renders ''.
    expect(sections[0].text).toBe(`{{${LANES_VARIABLE_NAME}}}`)
    const lanesSection = variables.get(LANES_VARIABLE_NAME)
    expect(typeof lanesSection).toBe('function')
    expect(lanesSection(undefined)).toBe(LANES_SECTION_TEXT)
    expect(lanesSection(main)).toBe(LANES_SECTION_TEXT)
    expect(lanesSection(child)).toBe('')

    expect(contexts).toHaveLength(1)
    expect(contexts[0].name).toBe(LANES_CONTEXT_NAME)
    // Main agent: the wrapper calls through to the live board (Worktree mode
    // ON renders even with no resolved repo). Child: suppressed.
    expect(contexts[0].text(main)).toContain('Worktree lanes')
    expect(contexts[0].text(child)).toBe('')
    dispose()
  })
})
