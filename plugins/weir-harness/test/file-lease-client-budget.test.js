import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { createLeaseClient } from '../src/file-lease/client.js'

function clientFor(t, connect, options = {}) {
  const client = createLeaseClient({ socketPath: '/mock', spawnDaemon: null, connect, ...options })
  t.after(() => client.close())
  return client
}

for (const redial of [false, true]) {
  test(`a stalled ${redial ? 'redial' : 'initial dial'} expires and discards a late socket`, async (t) => {
    const late = Promise.withResolvers()
    let attempts = 0
    const client = clientFor(t, () => {
      if (++attempts === 1 && redial) throw Object.assign(new Error(), { code: 'ENOENT' })
      return late.promise
    }, { timeoutMs: 30, connectRetryMs: 1, connectRetryBudgetMs: 100, now: () => 0 })
    const guard = setTimeout(() => late.reject(new Error('external cutoff')), 500)
    t.after(() => clearTimeout(guard))
    await assert.rejects(client.acquire('owner', ['/a'], '/'), { code: 'transport' })
    let closes = 0
    let writes = 0
    late.resolve({ close: () => closes++, write: () => writes++ })
    await tick()
    assert.equal(closes, 1)
    assert.equal(writes, 0)
    assert.equal(client.connectionState(), 'unavailable')
  })
}

function peer(answer) {
  let receive, disconnect
  return {
    onData(fn) { receive = fn },
    onClose(fn) { disconnect = fn },
    close() { disconnect?.() },
    write(text) {
      const frame = JSON.parse(text)
      const reply = (fields = {}) => receive(JSON.stringify({ ok: true, reqId: frame.reqId, ...fields }) + '\n')
      answer(frame, reply, receive)
    },
  }
}

test('shared dial, handshake and queued calls spend one monotonic budget', async (t) => {
  let time = 0
  t.mock.method(performance, 'now', () => time)
  const calls = []
  const client = clientFor(t, async () => {
    await tick()
    time += 60
    return peer(({ op }, reply) => {
      calls.push(op)
      time += 50
      reply()
    })
  }, { totalTimeoutMs: 100, timeoutMs: 100 })
  await Promise.all([client.status(), client.status()].map(p => assert.rejects(p, { code: 'transport' })))
  assert.deepEqual(calls, ['hello'])
  assert.equal(client.connectionState(), 'unavailable')
})

test('retention replay expires as a unit, keeps intent and never sends the queued status', async (t) => {
  let time = 0, generation = 0, socket
  t.mock.method(performance, 'now', () => time)
  const calls = []
  const client = clientFor(t, () => {
    generation++
    socket = peer(({ op, paths }, reply) => {
      calls.push(op)
      if (generation === 2) time += 40
      const entries = paths?.map(path => ({ path, holdUntil: 120000 }))
      reply({ startedAt: generation, granted: entries, held: entries })
    })
    return socket
  }, { now: () => 0, totalTimeoutMs: 100 })
  await client.acquire('owner', ['/a', '/b'], '/')
  await client.hold(['/a', '/b'], 2)
  socket.close()
  calls.length = 0
  await assert.rejects(client.status(), { code: 'transport' })
  assert.deepEqual(calls, ['hello', 'acquire', 'hold'])
  assert.deepEqual(await client.replayHolds(), { replayed: 2, dropped: 0 })
})

test('broker refusals other than conflicts are not transport outages either', async (t) => {
  let attempts = 0, writes = 0
  const audit = []
  const client = clientFor(t, () => peer(({ op }, reply) => {
    if (op === 'hello') return reply()
    attempts++
    reply({ ok: false, error: { code: 'invalid-path' } })
  }), { audit: kind => audit.push(kind) })
  await assert.rejects(client.withLeases('owner', ['/a'], '/', () => writes++), { code: 'invalid-path' })
  assert.deepEqual([attempts, writes, audit], [1, 0, []])
})

test('managed recovery spends only remaining time, audits and writes once', async (t) => {
  let time = 0, attempts = 0, writes = 0
  t.mock.method(performance, 'now', () => time)
  const audit = []
  const client = clientFor(t, () => {
    attempts++
    time += 60
    if (attempts === 1) throw new Error('offline')
    return peer((_, reply) => reply())
  }, { totalTimeoutMs: 100, audit: kind => audit.push(kind) })
  await client.withLeases('owner', ['/a'], '/', () => writes++)
  assert.deepEqual([attempts, writes, audit], [2, 1, ['degraded']])
})

const huge = '界'.repeat(350000)
test('oversized UTF-8 responses, even before LF, disconnect and cannot push later events', async (t) => {
  const events = []
  let push
  const client = clientFor(t, () => peer(({ op }, reply, receive) => {
    if (op === 'hello') return reply({ startedAt: 1 })
    push = receive
    receive('{"padding":"')
    receive(huge)
    receive('"}\n')
    reply({ leases: [] })
  }))
  client.onEvent(event => events.push(event))
  await assert.rejects(client.status(), { code: 'transport' })
  push('{"event":"released"}\n')
  assert.equal(client.connectionState(), 'degraded')
  assert.deepEqual(events, [])
})

test('oversized local requests cannot bypass arbitration', async (t) => {
  let writes = 0
  const client = clientFor(t, () => peer((_, reply) => reply()))
  await assert.rejects(client.withLeases('owner', ['/' + huge], '/', () => writes++), { code: 'bad-request' })
  assert.equal(writes, 0)
})

test('unterminated push on an idle connection expires without a request waiter', async (t) => {
  let push
  const client = clientFor(t, () => peer((_, reply, receive) => {
    push = receive
    reply({ startedAt: 1 })
  }), { timeoutMs: 25 })
  await client.status()
  push('{"event":"released"}')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(client.connectionState(), 'degraded')
})

test('session disposal uses one cleanup window across lineages', async (t) => {
  let time = 0
  t.mock.method(performance, 'now', () => time)
  const client = clientFor(t, () => peer(({ op, paths }, reply) => {
    if (op === 'release') time += 1100
    reply({ granted: paths?.map(path => ({ path })), released: paths })
  }))
  for (const id of ['a', 'b']) await client.acquire({ id, session: 's' }, ['/' + id], '/')
  assert.deepEqual(await client.releaseAll('s'), { released: ['/a'] })
})

test('an expired caller does not drop a healthy socket used by other sessions', async (t) => {
  let time = 0
  t.mock.method(performance, 'now', () => time)
  const client = clientFor(t, () => peer((_, reply) => reply({ startedAt: 1 })), { totalTimeoutMs: 100 })
  await client.status()
  const write = client.withLeases('owner', ['/a'], '/', () => 'written')
  time = 200
  assert.equal(await write, 'written')
  assert.equal(client.connectionState(), 'ok')
})

test('malformed response invalidates the stream before any purported success', async (t) => {
  const client = clientFor(t, () => peer(({ op }, reply, receive) => {
    if (op === 'acquire') receive('not JSON\n')
    reply()
  }))
  await assert.rejects(client.acquire('owner', ['/a'], '/'), { code: 'transport' })
})
