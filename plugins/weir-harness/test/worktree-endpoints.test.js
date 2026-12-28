// Read-only panel endpoints are cold-safe across a DSH restart: the GUI reads
// sessions through page/follow/projections, which never activate an agent, so
// /api/weir-worktree/view and /api/weir-worktree/diff must answer from the
// persisted log (a sessionQuery observation driving a pseudo session) instead
// of requiring a live session — while the live path stays byte-identical.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from './helpers.js'
import { apply } from '../src/worktree/index.js'
import { createLaneService } from '../src/worktree/lanes.js'
import { createGit } from '../src/worktree/git.js'
import { makeRepo, nodeGitRun, sh } from './helpers/worktree-fixtures.js'
import { WORKTREE_PROJECTION_KEY } from '../src/worktree/projection.js'

// A git double behind the subprocess seam: `--version` reports a supported git
// (>= the 2.38 floor) and every repository probe exits 128 the way git does
// outside a repository, so repoFor rejects with NOT_A_REPO without ever
// touching the host's real git or filesystem.
const gitStub = {
  resolveExecutable: async () => '/stub/git',
  spawn: ({ argv }) => {
    const payload = argv.includes('--version')
      ? { code: 0, stdout: 'git version 2.43.0\n', stderr: '' }
      : { code: 128, stdout: '', stderr: 'fatal: not a git repository' }
    return {
      stdout: Readable.from(Buffer.from(payload.stdout)),
      stderr: Readable.from(Buffer.from(payload.stderr)),
      done: Promise.resolve({ exitCode: payload.code }),
      terminate: () => {},
    }
  },
}

/**
 * Minimal plugin ctx double: captures the ['connection'] inject callback and
 * fires it with a fetch registry that records each route definition by path,
 * so the test can POST to the endpoints directly.
 * @param {{ agentsValue?: any, observeSession?: any, stateOf?: any }} [options]
 */
function fakePluginCtx({ agentsValue, observeSession, stateOf } = {}) {
  /** @type {Map<string, any>} */
  const routes = new Map()
  const ctx = {
    logger: { warn() {} },
    emit() {},
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, variable: () => () => {}, context: () => () => {} },
    get: (/** @type {string} */ key) => {
      if (key === 'sessionProjections') return { register: () => () => {}, stateOf: stateOf ?? (() => ({ mode: true })) }
      if (key === 'agents') return { get: () => agentsValue }
      if (key === 'sessions') return { get: () => undefined }
      if (key === 'sessionQuery') return { observeSession }
      if (key === 'subprocess') return gitStub
      return undefined
    },
    inject: (/** @type {string[]} */ list, /** @type {any} */ fn) => {
      if (Array.isArray(list) && list.includes('connection')) {
        fn({ connection: { fetch: { register: (/** @type {any} */ route) => { routes.set(route.path, route); return () => {} } } } })
      }
      return () => {}
    },
  }
  return { ctx, routes }
}

/** POST one JSON body to a registered route and parse the reply. */
async function call(routes, path, body) {
  const route = routes.get(path)
  expect(route, `route ${path} registered`).toBeTruthy()
  const response = await route.fetch(new Request(`https://example.invalid${path}`, { method: 'POST', body: JSON.stringify(body) }))
  return { status: response.status, reply: await response.json() }
}

/** A cold observation lease over the persisted log of `sessionId`. */
function coldObservation({ sessionId, cwd, mode, approve, onDispose }) {
  return {
    source: 'prepared',
    header: { id: sessionId, cwd },
    projections: { values: { [WORKTREE_PROJECTION_KEY]: { mode, lanes: [], ...(approve !== undefined ? { approve } : {}) } } },
    retain() { return this },
    [Symbol.dispose]() { onDispose() },
  }
}

function historyPanel(count, { cold = false, onGit = () => {} } = {}) {
  const { repo, cleanup } = makeRepo()
  const root = join(repo, '.weir', 'worktrees')
  mkdirSync(root, { recursive: true })
  const file = join(root, 'lanes.json')
  const lanes = Array.from({ length: count }, (_, i) => ({
    id: `old-${i}`, path: join(root, `old-${i}`), branch: `weir/old-${i}`, ownerSession: 's1',
    base: { branch: 'main' }, state: i < 500 ? 'cleaned' : 'abandoned', cleanup: { mode: 'all' },
  }))
  const ledger = { schemaVersion: 1, seq: count, lanes, watches: [] }
  writeFileSync(file, JSON.stringify(ledger))
  const agent = { session: { id: 's1', header: { cwd: repo } } }
  let releases = 0, commands = 0
  const { ctx, routes } = fakePluginCtx({ agentsValue: cold ? undefined : agent,
    observeSession: async sessionId => coldObservation({ sessionId, cwd: repo, mode: true, onDispose() { releases++ } }) })
  ctx.subprocess = { ...gitStub, spawn({ argv, cwd }) {
    commands++
    const intercepted = onGit(argv, agent)
    if (intercepted) return intercepted
    const result = nodeGitRun(argv, { cwd })
    const pipe = key => Readable.from((async function* () { yield (await result)[key] })())
    return { stdout: pipe('stdout'), stderr: pipe('stderr'), done: result.then(({ code }) => ({ exitCode: code })) }
  } }
  const dispose = apply(ctx, {})
  return { repo, file, ledger, routes, stats: () => ({ releases, commands }), close() { dispose(); cleanup() } }
}

function legacyBytes(ledger, compactSize = 1_126_187, fileSize = 1_668_542) {
  ledger.extension = ''
  ledger.extension = 'x'.repeat(compactSize - Buffer.byteLength(JSON.stringify(ledger)))
  const formatted = JSON.stringify(ledger, null, 2)
  return formatted + ' '.repeat(fileSize - Buffer.byteLength(formatted))
}

it('reads a single large v1 lane without conflict or rewriting the file', async () => {
  const panel = historyPanel(1)
  try {
    const bytes = legacyBytes(panel.ledger)
    writeFileSync(panel.file, bytes)
    const { reply } = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
    assert.equal(reply.value.available, true, reply.value.error?.code)
    assert.equal(reply.value.lanes[0].id, 'old-0')
    assert.ok(readFileSync(panel.file, 'utf8') === bytes)
  } finally { panel.close() }
})

function writer(panel, autoSetup = false, run = nodeGitRun) {
  const session = { id: 's1', header: { cwd: panel.repo } }
  const service = createLaneService({ git: createGit(run), settings: () => ({ enabled: true, root: '.weir/worktrees', maxActive: 4, autoSetup }),
    audit() {}, notify() {}, modeOf: () => false })
  return { open: () => service.open(session, { title: 'growth' }), close: service.close }
}

it('opens lane 540 on a formatted large ledger and reads back all rows and live subscriptions', async () => {
  const panel = historyPanel(539, { cold: true })
  const service = writer(panel)
  try {
    const { ledger, file } = panel
    ledger.watches.push({ id: 'watch', sessionId: 'other', laneId: 'old-0', states: ['landable'], createdAt: Date.now(), expiresAt: Date.now() + 60000 })
    writeFileSync(file, legacyBytes(ledger))
    // Exercise a helper first used by a completed panel request, then by a writer.
    const initial = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
    assert.equal(initial.reply.value.lanes.length, 539)
    const opened = await service.open()
    const next = JSON.parse(readFileSync(file, 'utf8'))
    assert.ok(readFileSync(file, 'utf8') === JSON.stringify(next) + '\n')
    assert.equal(next.seq, 540)
    assert.equal(next.schemaVersion, 1)
    assert.deepEqual(next.watches, ledger.watches)
    assert.ok(next.extension === ledger.extension)
    const { reply } = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
    assert.equal(reply.value.lanes.length, 540)
    assert.equal(reply.value.lanes[0].id, opened.lane)
    assert.equal(reply.value.lanes[0].ahead, 0)
    assert.equal(reply.value.lanes[539].watchCount, 1)
  } finally { service.close(); panel.close() }
})

for (const [kind, compact, raw] of [['raw', 1000, 2097153], ['compact', 1966081, 2097152]]) {
  it(`reports a valid oversized ${kind} ledger without corruption or empty success`, async () => {
    const panel = historyPanel(1)
    try {
      const bytes = legacyBytes(panel.ledger, compact, raw)
      writeFileSync(panel.file, bytes)
      const { reply } = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
      assert.equal(reply.value.error?.code, 'LEDGER_TOO_LARGE')
      assert.equal(reply.value.available, false)
      assert.deepEqual(readdirSync(join(panel.file, '..')), ['lanes.json'])
      assert.ok(readFileSync(panel.file, 'utf8') === bytes)
    } finally { panel.close() }
  })
}

it('rejects foreseeable ledger growth before creating a branch or worktree', async () => {
  const panel = historyPanel(1)
  const service = writer(panel)
  try {
    const bytes = legacyBytes(panel.ledger, 1920 * 1024, 2 * 1024 * 1024)
    writeFileSync(panel.file, bytes)
    const before = sh(panel.repo, 'worktree', 'list', '--porcelain')
    await assert.rejects(service.open(), { code: 'LEDGER_TOO_LARGE' })
    assert.equal(sh(panel.repo, 'worktree', 'list', '--porcelain'), before)
    assert.equal(sh(panel.repo, 'for-each-ref', 'refs/heads/weir/'), '')
    assert.ok(readFileSync(panel.file, 'utf8') === bytes)
  } finally { service.close(); panel.close() }
})

for (const autoSetup of [false, true]) {
  it(`reserves capacity for ready before worktree add (autoSetup=${autoSetup}, no command)`, async () => {
    const panel = historyPanel(539)
    let adds = 0
    const service = writer(panel, autoSetup, (argv, options) => {
      if (argv.includes('worktree') && argv.includes('add')) adds++
      return nodeGitRun(argv, options)
    })
    try {
      const { repo, file, ledger } = panel
      function seed(margin) {
        ledger.extension = ''
        ledger.extension = 'x'.repeat(1920 * 1024 - margin - Buffer.byteLength(JSON.stringify(ledger)))
        const bytes = JSON.stringify(ledger)
        writeFileSync(file, bytes)
        return bytes
      }
      // Leave room for preparing (+431 bytes beyond the encoded repo path),
      // but not ready (+507 or +511), even with a short temporary directory.
      const original = seed(Buffer.byteLength(JSON.stringify(repo)) + 470)
      await assert.rejects(service.open(), { code: 'LEDGER_TOO_LARGE' })
      assert.equal(adds, 0)
      assert.deepEqual(readdirSync(join(file, '..')), ['lanes.json'])
      assert.equal(sh(repo, 'for-each-ref', 'refs/heads/weir/'), '')
      assert.ok(readFileSync(file, 'utf8') === original)
      seed(8192)
      assert.equal((await service.open()).state, 'ready')
      assert.equal(adds, 1)
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).lanes.at(-1).state, 'ready')
    } finally { service.close(); panel.close() }
  })
}
it('keeps retained branches, abandoned worktrees, actions, unmanaged paths and diff in large views', async () => {
  const panel = historyPanel(539)
  try {
    const { repo, file, ledger } = panel
    const [retained, removed] = ledger.lanes
    const kept = ledger.lanes.at(-1)
    kept.cleanup.mode = 'keep'
    retained.cleanup.mode = 'worktree'
    sh(repo, 'worktree', 'add', '-q', '-b', kept.branch, kept.path)
    writeFileSync(join(kept.path, 'a.txt'), 'changed\n')
    sh(kept.path, 'commit', '-qam', 'change')
    sh(repo, 'branch', retained.branch, kept.branch)
    const unmanaged = join(file, '..', 'outside')
    sh(repo, 'worktree', 'add', '-q', '--detach', unmanaged)
    writeFileSync(file, legacyBytes(ledger))
    const { reply } = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
    const rows = reply.value.lanes
    assert.equal(rows.length, 539)
    assert.deepEqual(reply.value.unmanaged, [unmanaged.replaceAll('\\', '/')])
    assert.equal(rows[0].exists, true)
    assert.equal(rows[0].actions.clean.enabled, true)
    assert.equal(rows.at(-1).exists, false)
    assert.equal(rows.at(-2).id, removed.id)
    assert.equal(rows.at(-2).ahead, null)
    for (const row of [rows[0], rows.at(-1)]) {
      assert.equal(row.ahead, 1)
      assert.equal(row.behind, 0)
      assert.deepEqual(row.stat, { files: 1, added: 1, removed: 1 })
    }
    const diff = await call(panel.routes, '/api/weir-worktree/diff', { sessionId: 's1', lane: retained.id })
    assert.match(diff.reply.value.diff, /\+changed/)
  } finally { panel.close() }
})

it('refreshes 301 retained branches and the oldest active lane without repeating identical comparisons', async () => {
  const panel = historyPanel(539)
  try {
    const { repo, file, ledger } = panel
    const active = ledger.lanes[0]
    active.state = 'ready'
    delete active.cleanup
    sh(repo, 'worktree', 'add', '-q', '-b', active.branch, active.path)
    writeFileSync(join(active.path, 'a.txt'), 'changed\n')
    sh(active.path, 'commit', '-qam', 'change')
    const retained = ledger.lanes.slice(1, 302)
    for (const lane of retained) {
      lane.cleanup.mode = 'worktree'
      sh(repo, 'branch', lane.branch)
    }
    writeFileSync(file, legacyBytes(ledger))
    for (const ahead of [0, 1]) {
      if (ahead) {
        sh(repo, 'branch', 'other\u00a0branch')
        for (const lane of retained) sh(repo, 'branch', '-f', lane.branch, active.branch)
      }
      const before = panel.stats().commands
      const { status, reply } = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
      assert.equal(status, 200)
      assert.equal(reply.value.available, true)
      const rows = reply.value.lanes
      assert.equal(rows.length, 539)
      assert.equal(rows.at(-1).ahead, 1)
      assert.equal(rows.at(-1).state, 'ready')
      for (const row of rows.slice(-302, -1)) {
        assert.equal(row.ahead, ahead)
        assert.equal(row.behind, 0)
        assert.deepEqual(row.stat, { files: ahead, added: ahead, removed: ahead })
      }
      assert.ok(panel.stats().commands - before < 25)
    }
  } finally { panel.close() }
})

function distinctTips({ repo, file, ledger }) {
  const [active, kept] = ledger.lanes
  active.state = 'ready'
  kept.state = 'kept'
  for (const lane of [active, kept]) {
    sh(repo, 'worktree', 'add', '-q', '-b', lane.branch, lane.path)
    writeFileSync(join(lane.path, 'a.txt'), 'changed\n')
    sh(lane.path, 'commit', '-qam', lane.id)
  }
  const tree = sh(active.path, 'rev-parse', 'HEAD^{tree}')
  for (const lane of ledger.lanes.slice(2)) {
    lane.cleanup.mode = 'worktree'
    const tip = sh(repo, 'commit-tree', tree, '-p', 'main', '-m', lane.id)
    sh(repo, 'branch', lane.branch, tip)
  }
  writeFileSync(file, JSON.stringify(ledger))
}

it('reports every comparable tip in a 48-lane view and leaves only the missing base unknown', async () => {
  const panel = historyPanel(48)
  try {
    panel.ledger.lanes.at(-1).base.branch = 'unknown-base'
    distinctTips(panel)
    const { status, reply } = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
    assert.equal(status, 200)
    const rows = reply.value.lanes
    assert.equal(rows.length, 48)
    assert.equal(rows[0].ahead, null)
    assert.equal(rows[0].behind, null)
    assert.equal(rows[0].stat, null)
    assert.equal(rows.filter(row => row.ahead === 1).length, 47)
    for (const row of rows.slice(1)) {
      assert.equal(row.behind, 0)
      assert.deepEqual(row.stat, { files: 1, added: 1, removed: 1 })
    }
  } finally { panel.close() }
})

it('keeps all 301 distinct retained tips visible even when only part of the history fits', async t => {
  const panel = historyPanel(303)
  try {
    distinctTips(panel)
    const start = performance.now()
    const { status, reply } = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
    assert.equal(status, 200)
    const rows = reply.value.lanes
    assert.equal(rows.length, 303)
    const verified = rows.slice(0, -2).filter(row => row.stat !== null).length
    t.diagnostic(`${verified}/301 retained stats in ${Math.round(performance.now() - start)} ms`)
    assert.ok(verified > 0)
    for (const row of rows) {
      if (row.ahead === null) assert.equal(row.behind, null)
      else assert.deepEqual([row.ahead, row.behind], [1, 0])
      if (row.stat !== null || row.state !== 'cleaned') assert.deepEqual(row.stat, { files: 1, added: 1, removed: 1 })
    }
  } finally { panel.close() }
})
it('returns priority rows and cancels only unfinished statistics before the cold panel expires', async () => {
  const retained = new Set()
  let started = 0, stopped = 0, late = 0
  const panel = historyPanel(20, { cold: true, onGit(argv) {
    if (stopped) late++
    if (!argv.includes('--numstat') || !retained.has(argv.at(-1).split('...')[1])) return
    started++
    const { promise, resolve } = Promise.withResolvers()
    return { stdout: Readable.from([]), stderr: Readable.from([]), done: promise,
      terminate() { stopped++; resolve({ exitCode: 1 }) } }
  } })
  const watchdog = setTimeout(() => {}, 6500)
  try {
    distinctTips(panel)
    for (const lane of panel.ledger.lanes.slice(2)) retained.add(sh(panel.repo, 'rev-parse', lane.branch))
    const { status, reply } = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
    assert.equal(status, 200)
    assert.equal(panel.stats().releases, 1)
    assert.ok(started > 0 && started < 16)
    assert.equal(stopped, started)
    assert.equal(late, 0)
    const rows = reply.value.lanes
    assert.equal(rows.length, 20)
    assert.deepEqual(rows.slice(-2).map(row => row.state), ['kept', 'ready'])
    for (const row of rows.slice(-2)) {
      assert.equal(row.ahead, 1)
      assert.deepEqual(row.stat, { files: 1, added: 1, removed: 1 })
    }
    assert.equal(rows[0].ahead, 1)
    assert.equal(rows[0].stat, null)
    assert.ok(rows.slice(0, -2).some(row => row.ahead === null && row.behind === null && row.stat === null))
  } finally { clearTimeout(watchdog); panel.close() }
})
it('stops at branch enumeration if the owning Session changes', async () => {
  let replaced = false, stale = 0
  const panel = historyPanel(3, { onGit(argv, agent) {
    if (replaced) stale++
    if (argv.includes('for-each-ref')) { agent.session = { ...agent.session }; replaced = true }
  } })
  try {
    sh(panel.repo, 'branch', panel.ledger.lanes[2].branch)
    const result = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
    assert.equal(result.status, 409)
    assert.equal(replaced, true)
    assert.equal(stale, 0)
  } finally { panel.close() }
})
for (const cold of [false, true]) {
  it(`returns all 539 small history rows within the panel deadline (${cold ? 'cold' : 'live'})`, async () => {
    const panel = historyPanel(539, { cold })
    try {
      const { status, reply } = await call(panel.routes, '/api/weir-worktree/view', { sessionId: 's1' })
      assert.equal(status, 200)
      assert.equal(reply.value.available, true)
      assert.deepEqual(reply.value.lanes.map(row => row.id), panel.ledger.lanes.map(row => row.id).reverse())
      assert.equal(panel.stats().releases, cold ? 1 : 0)
      assert.ok(panel.stats().commands < 25, `issued ${panel.stats().commands} Git commands`)
    } finally { panel.close() }
  })
}
describe('worktree panel endpoints (cold-safe)', () => {
  for (const path of ['/api/weir-worktree/view', '/api/weir-worktree/diff']) {
    it(`${path} rejects oversized, malformed and retired requests before observation`, async () => {
      let reads = 0
      const { ctx, routes } = fakePluginCtx({ observeSession: () => { reads++ } })
      const dispose = apply(ctx, {})
      const route = routes.get(path)
      const post = body => route.fetch(new Request(`https://example.invalid${path}`, { method: 'POST', body }))
      const payload = { sessionId: 's1', lane: 'a-001' }
      expect((await post(JSON.stringify({ ...payload, extra: '界'.repeat(22000) }))).status).toBe(413)
      expect((await post('{')).status).toBe(400)
      const pending = post(JSON.stringify(payload))
      dispose()
      expect((await pending).status).toBe(409)
      expect((await post(JSON.stringify(payload))).status).toBe(409)
      expect(reads).toBe(0)
    })
  }
  it('stops before the next Git command when the live Session is replaced mid-probe', async () => {
    const agent = { session: { id: 's1', header: { cwd: '/original' } } }
    const { ctx, routes } = fakePluginCtx({ agentsValue: agent })
    let commands = 0
    ctx.subprocess = { ...gitStub, spawn(options) {
      commands++
      agent.session = { id: 's1', header: { cwd: '/replacement' } }
      return gitStub.spawn(options)
    } }
    const dispose = apply(ctx, {})
    try {
      expect((await call(routes, '/api/weir-worktree/view', { sessionId: 's1' })).status).toBe(409)
      expect(commands).toBe(1)
    } finally { dispose() }
  })

  it('does not launch the next reconciliation command after replacement', async () => {
    const { repo, cleanup } = makeRepo()
    const agent = { session: { id: 's1', header: { cwd: repo } } }
    const { ctx, routes } = fakePluginCtx({ agentsValue: agent })
    let lists = 0, staleCommands = 0
    ctx.subprocess = { ...gitStub, spawn({ argv, cwd }) {
      if (lists === 2) staleCommands++
      if (argv.includes('--porcelain') && ++lists === 2) agent.session = { ...agent.session }
      const result = nodeGitRun(argv, { cwd })
      const pipe = key => Readable.from((async function* () { yield (await result)[key] })())
      return { stdout: pipe('stdout'), stderr: pipe('stderr'), done: result.then(({ code }) => ({ exitCode: code })) }
    } }
    const dispose = apply(ctx, {})
    try {
      expect((await call(routes, '/api/weir-worktree/view', { sessionId: 's1' })).status).toBe(409)
      expect(lists).toBe(2)
      expect(staleCommands).toBe(0)
    } finally { dispose(); cleanup() }
  })
  it('releases a late cold observation once without consulting its header or Git', async () => {
    const delayed = Promise.withResolvers()
    let reads = 0, disposed = 0, observedSignal
    const { ctx, routes } = fakePluginCtx({ observeSession: (_, { signal }) => {
      observedSignal = signal
      return delayed.promise
    } })
    const dispose = apply(ctx, {})
    try {
      const { reply } = await call(routes, '/api/weir-worktree/view', { sessionId: 'late' })
      expect(reply.value.error.code).toBe('SESSION_NOT_LIVE')
      expect(observedSignal.aborted).toBe(true)
      delayed.resolve({ get header() { reads++; return { id: 'late', cwd: '/old' } }, [Symbol.dispose]() { disposed++ } })
      await new Promise(resolve => setImmediate(resolve))
      expect(reads).toBe(0)
      expect(disposed).toBe(1)
    } finally { dispose() }
  })
  it('serves the view from a cold sessionQuery observation when no agent is live', async () => {
    let observed = 0
    let disposed = 0
    const { ctx, routes } = fakePluginCtx({
      agentsValue: undefined,
      // The live projection registry can only fold a real Session; a pseudo
      // session has no live cells, so a correct cold view never consults it.
      stateOf: () => { throw new Error('no live projection cells on a pseudo session') },
      observeSession: async (sessionId) => {
        observed++
        return coldObservation({ sessionId, cwd: '/nonexistent-cold', mode: true, approve: 'auto-keep', onDispose: () => { disposed++ } })
      },
    })
    const dispose = apply(ctx, {})
    const { reply } = await call(routes, '/api/weir-worktree/view', { sessionId: 's1' })
    expect(observed).toBe(1)
    expect(reply.ok).toBe(true)
    expect(reply.value.available).toBe(false)
    // The cold cwd actually drove the repo probe: /nonexistent-cold is not a repo.
    expect(reply.value.error.code).toBe('NOT_A_REPO')
    expect(reply.value.error.message).toContain('/nonexistent-cold')
    // The cold-folded mode override reached the view (stateOf would have thrown).
    expect(reply.value.mode).toBe(true)
    // The cold-folded approve override reached the view the same way: a
    // session override wins and is reported with its source.
    expect(reply.value.approveMode).toBe('auto-keep')
    expect(reply.value.approveModeSource).toBe('session')
    expect(disposed).toBe(1)
    dispose()
  })

  it('keeps the live-session path: the agent session cwd is used and sessionQuery is never consulted', async () => {
    let observed = 0
    const { ctx, routes } = fakePluginCtx({
      agentsValue: { session: { id: 's1', header: { cwd: '/nonexistent-live' } } },
      observeSession: async () => { observed++; throw new Error('must not be called for a live session') },
    })
    const dispose = apply(ctx, {})
    const { reply } = await call(routes, '/api/weir-worktree/view', { sessionId: 's1' })
    expect(reply.ok).toBe(true)
    expect(reply.value.available).toBe(false)
    expect(reply.value.error.code).toBe('NOT_A_REPO')
    // The LIVE cwd drove the probe.
    expect(reply.value.error.message).toContain('/nonexistent-live')
    expect(observed).toBe(0)
    dispose()
  })

  it('keeps the SESSION_NOT_LIVE degraded reply when the session is neither live nor persisted', async () => {
    const { ctx, routes } = fakePluginCtx({
      agentsValue: undefined,
      observeSession: async () => { throw Object.assign(new Error('unknown session'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' }) },
    })
    const dispose = apply(ctx, {})
    const { reply } = await call(routes, '/api/weir-worktree/view', { sessionId: 'gone' })
    expect(reply.ok).toBe(true)
    expect(reply.value.available).toBe(false)
    expect(reply.value.error.code).toBe('SESSION_NOT_LIVE')
    expect(reply.value.lanes).toEqual([])
    // No session context at all: the degraded reply falls back to the global
    // default (auto-clean without an weirSettings service).
    expect(reply.value.approveMode).toBe('auto-clean')
    expect(reply.value.approveModeSource).toBe('global')
    dispose()
  })

  it('serves the diff route from a cold observation: the repo error surfaces as a 500 and the lease is disposed', async () => {
    let disposed = 0
    const { ctx, routes } = fakePluginCtx({
      agentsValue: undefined,
      observeSession: async (sessionId) => coldObservation({ sessionId, cwd: '/nonexistent-cold', mode: false, onDispose: () => { disposed++ } }),
    })
    const dispose = apply(ctx, {})
    const { status, reply } = await call(routes, '/api/weir-worktree/diff', { sessionId: 's1', lane: 'a-001' })
    // /nonexistent-cold is not a repo: the lane/repo failure surfaces as a 500
    // with the WorktreeError code — not the 400 invalid shape.
    expect(status).toBe(500)
    expect(reply.ok).toBe(false)
    expect(reply.error.code).toBe('NOT_A_REPO')
    expect(reply.error.message).toContain('/nonexistent-cold')
    expect(disposed).toBe(1)
    dispose()
  })

  it('keeps the 400 invalid reply when the lane param is missing or no session resolves at all', async () => {
    const cold = fakePluginCtx({
      agentsValue: undefined,
      observeSession: async () => { throw Object.assign(new Error('unknown session'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' }) },
    })
    const disposeCold = apply(cold.ctx, {})
    const missing = await call(cold.routes, '/api/weir-worktree/diff', { sessionId: 'gone', lane: 'a-001' })
    expect(missing.status).toBe(400)
    expect(missing.reply.ok).toBe(false)
    expect(missing.reply.error.code).toBe('weir-worktree/invalid')
    disposeCold()
    // Lane param missing, even with a live session.
    const live = fakePluginCtx({ agentsValue: { session: { id: 's1', header: { cwd: '/nonexistent-live' } } } })
    const disposeLive = apply(live.ctx, {})
    const noLane = await call(live.routes, '/api/weir-worktree/diff', { sessionId: 's1' })
    expect(noLane.status).toBe(400)
    expect(noLane.reply.ok).toBe(false)
    expect(noLane.reply.error.code).toBe('weir-worktree/invalid')
    disposeLive()
  })
})
