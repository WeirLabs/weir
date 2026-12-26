// Read-only panel endpoints are cold-safe across a DSH restart: the GUI reads
// sessions through page/follow/projections, which never activate an agent, so
// /api/weir-worktree/view and /api/weir-worktree/diff must answer from the
// persisted log (a sessionQuery observation driving a pseudo session) instead
// of requiring a live session — while the live path stays byte-identical.
import { Readable } from 'node:stream'
import { describe, expect, it } from './helpers.js'
import { apply } from '../src/worktree/index.js'
import { makeRepo, nodeGitRun } from './helpers/worktree-fixtures.js'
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
