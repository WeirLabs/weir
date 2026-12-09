import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../src/notify/index.js'

function fixture(t) {
  const routes = new Map(), listeners = new Map()
  let reads = 0, disposals = 0
  const ctx = {
    on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name) },
    get(key) {
      if (key === 'sessions') return { get: id => id === 'live' || id === 'other' ? { id, header: { agentPreset: id === 'live' ? 'weir' : 'standard' } } : undefined }
      if (key === 'sessionQuery') return { async observeSession(id) {
        reads++
        assert.equal(id, 'cold')
        return { header: { agentPreset: 'weir-creative' }, [Symbol.dispose]: () => { disposals++ } }
      } }
      if (key === 'weirSettings') return { get: section => section === 'status' ? { dockBar: false } : undefined }
    },
    logger: { warn() {} },
    inject(keys, run) {
      assert.deepEqual(keys, ['connection'])
      return run({ connection: { fetch: { register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      } } } })
    },
  }
  const dispose = apply(ctx, {}, { platform: 'freebsd' })
  t.after(dispose)
  const call = (path, body) => {
    const route = routes.get(`/api/weir-status/${path}`)
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
    return route.fetch(new Request(`http://localhost${route.path}`, { method: 'POST', body }))
  }
  return { routes, listeners, dispose, call, reads: () => reads, disposals: () => disposals }
}

test('notify mounts view for live, cold and non-Weir sessions; teardown removes routes', async t => {
  const f = fixture(t)
  f.listeners.get('session/event')({ id: 'live', header: { agentPreset: 'weir' } }, { type: 'approval/asked', data: { id: 'approval' } })
  for (const [sessionId, isWeir, live] of [['live', true, true], ['cold', true, false], ['other', false, true]]) {
    const response = await f.call('view', JSON.stringify({ sessionId }))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/json')
    const { ok, value } = await response.json()
    assert.equal(ok, true)
    assert.equal(value.sessionId, sessionId)
    assert.equal(value.isWeir, isWeir)
    assert.equal(value.live, live)
    assert.equal(value.phase, sessionId === 'live' ? 'waiting_user' : 'idle')
    assert.equal(value.settings.statusBarDock, false)
  }
  assert.equal(f.reads(), 1)
  assert.equal(f.disposals(), 1)
  f.dispose()
  assert.equal(f.routes.size, 0)
})

test('routes reject missing or malformed ids without reading history', async t => {
  const f = fixture(t)
  for (const body of ['null', '{', '{}', '{"sessionId":42}', '{"sessionId":"  "}']) {
    const response = await f.call('view', body)
    assert.equal(response.status, 400)
    assert.equal((await response.json()).ok, false)
  }
  for (const body of ['{}', '{"sessionIds":"a"}', '{"sessionIds":[null]}']) {
    assert.equal((await f.call('sidebar', body)).status, 400)
  }
  assert.equal(f.reads(), 0)
})

test('sidebar is a bounded dictionary of compact snapshots and never performs cold reads', async t => {
  const f = fixture(t)
  const sessionIds = ['live', 'other', '__proto__', ...Array.from({ length: 110 }, (_, i) => `cold-${i}`)]
  const response = await f.call('sidebar', JSON.stringify({ sessionIds }))
  const { ok, value: { sessions } } = await response.json()
  assert.equal(response.status, 200)
  assert.equal(ok, true)
  assert.equal(Object.keys(sessions).length, 100)
  assert.equal(sessions.live.isWeir, true)
  assert.equal(sessions.other.isWeir, false)
  assert.equal(sessions.__proto__.phase, 'idle')
  assert.equal(sessions['cold-97'], undefined)
  assert.equal(f.reads(), 0)
})
