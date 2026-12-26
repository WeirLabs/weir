import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { clearStatusBridge, readStatusDetail, registerStatusProbe } from '../src/status/bridge.js'
import { wireStatusEndpoints } from '../src/status/endpoint.js'

afterEach(clearStatusBridge)

function fixture(t) {
  const routes = new Map(), agents = new Map()
  const attach = (id, status = 'running') => agents.set(id, { id, status, session: { id, header: { agentPreset: 'weir' } } })
  attach('root')
  const services = { agents, sessions: { get: id => agents.get(id)?.session }, sessionQuery: {} }
  const ctx = { get: key => services[key], inject: (_, run) => run({ connection: { fetch: {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
  } } }) }
  const mount = () => {
    const close = wireStatusEndpoints(ctx)
    t.after(close)
    return close
  }
  const view = async (sessionId = 'root', signal) => {
    const route = routes.get('/api/weir-status/view')
    const response = await route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', body: JSON.stringify({ sessionId }), signal,
    }))
    return { status: response.status, ...await response.json() }
  }
  return { services, attach, view, mount, close: mount() }
}

const lanes = { enabled: true, activeCount: 2, landableCount: 1, dirtyCount: 0 }

test('live view bounds a stalled probe, preserves known zero and charges unresolved reads', { timeout: 3000 }, async t => {
  const f = fixture(t), gate = Promise.withResolvers()
  let calls = 0
  registerStatusProbe('worktree', () => { calls++; return gate.promise })
  registerStatusProbe('blackboard', () => ({ entryCount: 0 }))
  const start = performance.now()
  const results = await Promise.all([f.view(), f.view()])
  assert.ok(performance.now() - start < 1500)
  for (const { value } of results) {
    assert.equal(value.phase, 'running')
    assert.equal(value.telemetry.worktree, null)
    assert.deepEqual(value.telemetry.blackboard, { entryCount: 0 })
  }
  assert.equal((await f.view()).value.telemetry.worktree, null)
  assert.equal(calls, 1)
  gate.reject(Error('late failure'))
  await tick()
  await f.view()
  assert.equal(calls, 2)
})

test('a stalled mount cannot hide a healthy peer, and detached reads never publish', async () => {
  const gate = Promise.withResolvers(), target = { sessionId: 'root' }
  let cancelled
  const off = registerStatusProbe('blackboard', ({ signal }) => { cancelled = signal; return gate.promise })
  registerStatusProbe('blackboard', () => ({ entryCount: 7 }))
  const start = performance.now()
  assert.deepEqual(await readStatusDetail('blackboard', target), { entryCount: 7 })
  assert.ok(performance.now() - start < 500)
  off()
  assert.equal(cancelled.aborted, true)
  gate.resolve({ entryCount: 99 })
  const retired = Promise.withResolvers()
  const detach = registerStatusProbe('worktree', () => retired.promise)
  const request = readStatusDetail('worktree', target)
  detach()
  registerStatusProbe('worktree', () => lanes)
  retired.resolve(lanes)
  assert.equal(await request, null)
  assert.deepEqual(await readStatusDetail('worktree', target), lanes)
})

test('a fast detail must still belong to its mount and live instance at publication', async t => {
  const f = fixture(t)
  const gate = Promise.withResolvers()
  const off = registerStatusProbe('blackboard', () => ({ entryCount: 4 }))
  registerStatusProbe('worktree', () => gate.promise)
  const pending = f.view()
  await tick()
  off()
  gate.resolve(lanes)
  const { value } = await pending
  assert.equal(value.telemetry.blackboard, null)
  assert.deepEqual(value.telemetry.worktree, lanes)
  const held = Promise.withResolvers()
  registerStatusProbe('blackboard', () => held.promise)
  const previous = f.view()
  await tick()
  f.attach('root', 'idle')
  held.resolve({ entryCount: 5 })
  const next = (await previous).value
  assert.equal(next.phase, 'idle')
  assert.equal(next.telemetry.blackboard, null)
  assert.equal(next.telemetry.worktree, null)
})

test('cold readers share a lease; cancellation is per request and remount fences late disposal', async t => {
  const f = fixture(t), gate = Promise.withResolvers(), signals = []
  let disposed = 0
  f.services.sessionQuery.observeSession = (_, options) => { signals.push(options?.signal); return gate.promise }
  const abort = new AbortController()
  const first = f.view('cold', abort.signal), second = f.view('cold')
  await tick()
  abort.abort()
  assert.equal((await first).status, 409)
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
  f.close()
  assert.equal((await second).status, 409)
  assert.equal(signals[0].aborted, true)
  f.mount()
  f.services.sessionQuery.observeSession = () => ({ header: { agentPreset: 'weir' } })
  assert.equal((await f.view('cold')).value.presetId, 'weir')
  gate.resolve({ [Symbol.dispose]() { disposed++ } })
  await tick()
  assert.equal(disposed, 1)
})

test('timed out observation stays unknown and disposes exactly once even after going live', { timeout: 3000 }, async t => {
  const f = fixture(t), gate = Promise.withResolvers()
  let signal, disposed = 0
  f.services.sessionQuery.observeSession = (_, options) => { signal = options.signal; return gate.promise }
  const { value } = await f.view('cold')
  assert.equal(signal.aborted, true)
  assert.equal(value.live, false)
  assert.equal(value.presetId, null)
  assert.equal(value.activeChildrenCount, null)
  assert.equal(value.children, null)
  f.attach('cold')
  gate.resolve({ header: { agentPreset: 'standard' }, [Symbol.dispose]() { disposed++ } })
  await tick()
  assert.equal(disposed, 1)
  assert.equal((await f.view('cold')).value.phase, 'running')
})

test('switching preset during a read cannot join an older preset flight', async t => {
  const f = fixture(t), gate = Promise.withResolvers()
  registerStatusProbe('blackboard', ({ session }) => session.header.agentPreset === 'weir' ? gate.promise : { entryCount: 3 })
  const old = f.view()
  await tick()
  f.services.sessions.get('root').header.agentPreset = 'weir-creative'
  const next = f.view()
  await tick()
  gate.resolve({ entryCount: 99 })
  assert.equal((await old).value.telemetry.blackboard, null)
  assert.equal((await next).value.telemetry.blackboard.entryCount, 3)
})

test('malformed optional counts cannot break the response or masquerade as zero', async t => {
  const f = fixture(t)
  registerStatusProbe('blackboard', () => ({ entryCount: -1 }))
  registerStatusProbe('worktree', () => ({ ...lanes, activeCount: 0n }))
  const { value } = await f.view()
  assert.equal(value.phase, 'running')
  assert.equal(value.telemetry.blackboard, null)
  assert.equal(value.telemetry.worktree, null)
})

test('cold observation cannot replace live state that attached while reading', async t => {
  const f = fixture(t), gate = Promise.withResolvers()
  let disposed = 0
  f.services.sessionQuery.observeSession = () => gate.promise
  const old = f.view('cold')
  await tick()
  f.attach('cold')
  gate.resolve({ header: { agentPreset: 'standard' }, [Symbol.dispose]() { disposed++ } })
  const { value } = await old
  assert.equal(value.phase, 'running')
  assert.equal(value.presetId, 'weir')
  assert.equal(value.live, true)
  assert.equal(disposed, 1)
})

test('retired reads retain bounded capacity across remounts without starving a different kind', async () => {
  const gate = Promise.withResolvers(), target = { sessionId: 'root' }
  let entered = 0
  for (let i = 0; i < 40; i++) {
    const off = registerStatusProbe('worktree', () => { entered++; return gate.promise })
    const pending = readStatusDetail('worktree', target)
    off()
    assert.equal(await pending, null)
  }
  assert.equal(entered, 32)
  registerStatusProbe('blackboard', () => ({ entryCount: 8 }))
  assert.deepEqual(await readStatusDetail('blackboard', target), { entryCount: 8 })
  gate.resolve(lanes)
  await tick()
  registerStatusProbe('worktree', () => lanes)
  assert.deepEqual(await readStatusDetail('worktree', target), lanes)
})
