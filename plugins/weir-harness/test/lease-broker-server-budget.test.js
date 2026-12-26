import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { connect } from 'node:net'
import test from 'node:test'
import { startServer } from '../src/lease-broker/server.js'

async function fixture(t, overrides = {}) {
  const socketPath = (process.platform === 'win32' ? '\\\\.\\pipe\\' : '/tmp/') + randomUUID()
  const broker = { connect() {}, disconnect() {}, sweep() {}, ...overrides }
  const server = await startServer({ socketPath, broker })
  const socket = connect(socketPath)
  t.after(async () => { socket.destroy(); await server.close() })
  await once(socket, 'connect')
  socket.write('{"op":"hello","protocol":1}\n')
  await once(socket, 'data')
  return { socket, server }
}

test('broker closes on oversized unterminated UTF-8 input', async (t) => {
  const { socket } = await fixture(t)
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(1000) })
  socket.write('{"padding":"')
  socket.write('界'.repeat(350000))
  await closed
  assert.equal(socket.destroyed, true)
})

test('broker never reports an oversized push as sent', async (t) => {
  const { server } = await fixture(t)
  assert.equal(server.send('c1', { event: 'released', path: '界'.repeat(350000) }), false)
})

test('broker expires an incomplete frame without waiting for another byte', async (t) => {
  const { socket } = await fixture(t)
  socket.write('{"op":"status"}')
  await once(socket, 'close', { signal: AbortSignal.timeout(3500) })
})

test('oversized conflict detail never turns a refusal into transport degradation', async (t) => {
  const { socket } = await fixture(t, {
    acquire: () => ({ ok: false, code: 'held', conflicts: [{ path: '界'.repeat(350000) }] }),
  })
  const received = Promise.race([once(socket, 'data'), once(socket, 'close')])
  socket.write(JSON.stringify({ op: 'acquire', reqId: 'a', owner: { id: 'a', label: 'a', session: 'a' }, paths: ['/a'], scope: '/' }) + '\n')
  const [line] = await received
  assert.deepEqual(JSON.parse(String(line)), { ok: false, error: { code: 'held' }, reqId: 'a' })
})
