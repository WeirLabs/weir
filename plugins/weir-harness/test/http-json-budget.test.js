import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getEventListeners } from 'node:events'
import { registerNotifyPermissionEndpoints } from '../src/notify/permissions-admin.js'
import { createWebChannel } from '../src/notify/web-channel.js'
import { registerLspAdminEndpoints } from '../src/lsp/admin.js'
import { wireStatusEndpoints } from '../src/status/endpoint.js'

const post = (body, signal) => new Request('https://example.invalid/', { method: 'POST', body, signal, duplex: 'half' })
const next = () => new Promise(resolve => setImmediate(resolve))

function endpoints(t, deps = {}) {
  const routes = new Map(), calls = []
  const record = () => { calls.push('external') }
  const connection = { fetch: { register({ path, fetch }) { routes.set(path, fetch); return () => routes.delete(path) } } }
  const disposers = [
    registerNotifyPermissionEndpoints({ connection }, { platform: 'darwin', execFile(...args) { record(); args.at(-1)(null) }, sendTest: record, ...deps }),
    registerLspAdminEndpoints({ connection, subprocess: { resolveExecutable: record, spawn: record } }, { registry: () => { record(); return {} } }),
    wireStatusEndpoints({ inject: (_, run) => run({ connection }), get: record }),
  ]
  const close = () => disposers.forEach(off => off())
  t.after(close)
  return { calls, close, action: routes.get('/api/weir-notify/permissions/action'), routes }
}

test('idle pulls succeed empty, but abort and unmount cancel parked requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const channel = createWebChannel({ fallback: assert.fail })
  const { routes, close } = endpoints(t, { channel })
  const pull = routes.get('/api/weir-notify/web/pull')
  const idle = pull(post('{"holdMs":60000}'))
  await next()
  t.mock.timers.tick(4_000)
  const result = await Promise.race([idle, next()])
  assert.equal(result?.status, 200)
  assert.deepEqual(await result.json(), { ok: true, value: null })

  const controller = new AbortController()
  const aborted = pull(post('{}', controller.signal))
  const unmounted = pull(post('{}'))
  await next()
  controller.abort()
  assert.equal((await aborted).status, 409)
  close()
  assert.equal((await unmounted).status, 409)
  channel.close()
})
test('a stalled notification pull times out six seconds from entry including intake', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  let signal
  const { routes } = endpoints(t, { channel: {
    pull(_, stop) { signal = stop; return new Promise(() => {}) },
  } })
  const request = post('{"holdMs":60000}')
  const response = routes.get('/api/weir-notify/web/pull')(request)
  t.mock.timers.tick(500) // body read still pending
  await next()
  t.mock.timers.tick(5_499)
  assert.equal(signal.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(signal.aborted, true)
  const result = await Promise.race([response, next()])
  assert.equal(result?.status, 408)
  assert.equal((await result.json()).ok, false)
  assert.equal(getEventListeners(request.signal, 'abort').length, 0)
})
test('buffered POST without a body works for status but cannot authorize an action', async t => {
  const { routes, action, calls } = endpoints(t)
  const empty = () => new Request('https://example.invalid/', { method: 'POST' })
  assert.equal((await action(empty())).status, 400)
  assert.equal((await routes.get('/api/weir-lsp/install')(empty())).status, 400)
  assert.deepEqual(calls, [])
  for (const path of ['/api/weir-lsp/status', '/api/weir-notify/permissions/status']) {
    const response = await routes.get(path)(empty())
    assert.equal((await response.json()).ok, true, path)
  }
})
test('management routes reject oversized UTF-8 and invalid bytes before any external action', async t => {
  const { routes, calls, action } = endpoints(t)
  const body = JSON.stringify({ action: 'test', family: 'typescript', sessionId: 'cold', sessionIds: ['live'], text: '长'.repeat(24000) })
  for (const [path, fetch] of routes) {
    const response = await fetch(post(body))
    assert.equal(response.status, 413, path)
    assert.equal((await response.json()).ok, false)
  }
  assert.equal((await action(post(Buffer.from('{"action":"test","bad":"\xff"}', 'latin1')))).status, 400)
  assert.deepEqual(calls, [])
  assert.equal((await action(post('{"action":"test"'))).status, 400)
  assert.equal((await action(post('{"action":"test"}'))).status, 200)
  assert.equal(calls.length, 1)
})


test('abort, deadline and unmount interrupt intake on all routes and release reader locks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const mode of ['abort', 'deadline', 'unmount']) {
    const { routes, close, action, calls } = endpoints(t)
    const controller = new AbortController()
    let cancelled = 0
    const requests = [...routes.values()].map(fetch => {
      const request = post(new ReadableStream({ cancel() { cancelled++; return new Promise(() => {}) } }), controller.signal)
      return { request, response: fetch(request) }
    })
    await next()
    assert.equal((await action(post('{"action":"test"}'))).status, 200)
    if (mode === 'abort') controller.abort()
    if (mode === 'deadline') t.mock.timers.tick(1000)
    if (mode === 'unmount') close()
    await next()
    assert.equal(cancelled, requests.length, mode)
    for (const { request, response } of requests) {
      assert.equal((await response).ok, false)
      assert.equal(request.body.locked, false)
      assert.equal(getEventListeners(request.signal, 'abort').length, 0)
    }
    close()
    assert.equal((await action(post('{"action":"test"}'))).ok, false)
    assert.equal(calls.length, 1)
  }
})

test('late connection injection cannot revive unmounted management endpoints', async () => {
  const { wireNotifyPermissions } = await import('../src/notify/permissions-admin.js')
  const { wireLspAdmin } = await import('../src/lsp/admin.js')
  const callbacks = [], registered = []
  const ctx = { inject: (_, cb) => callbacks.push(cb) }
  for (const wire of [wireNotifyPermissions, wireLspAdmin, wireStatusEndpoints]) wire(ctx)()
  for (const cb of callbacks) cb({ connection: { fetch: { register: def => registered.push(def.path) } }, subprocess: {} })
  assert.deepEqual(registered, [])
})
