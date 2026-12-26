import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { createNotifier } from '../src/notify/notifier.js'
import { registerNotifyPermissionEndpoints } from '../src/notify/permissions-admin.js'

const note = { title: 'Example', body: 'private', urgent: false }
const options = { sound: false }
function mockCommands() {
  const calls = []
  function execFile(file, args, opts, callback) {
    const child = Object.assign(new EventEmitter(), { kills: 0, kill() { this.kills++ } })
    calls.push({ file, opts, child, callback })
    return child
  }
  return { calls, execFile }
}

test('delivery times out without recycling live slots; close seals ingress and suppresses late results', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, execFile } = mockCommands(), warnings = []
  const open = () => createNotifier({ platform: 'linux', execFile, logger: { warn: m => warnings.push(m) } })
  const notifier = open()
  for (let i = 0; i < 16; i++) notifier.send(note, options)
  assert.equal(calls.length, 8)
  assert.equal(calls[0].opts.maxBuffer, 16384)
  t.mock.timers.tick(10000)
  assert.equal(calls.every(c => c.child.kills === 1), true)
  assert.equal(notifier.send(note, options), false)
  calls[0].child.emit('close')
  assert.equal(notifier.send(note, options), true)
  notifier.close()
  notifier.close()
  assert.equal(calls.at(-1).child.kills, 1)
  assert.equal(notifier.send(note, options), false)
  const other = open()
  assert.equal(other.send(note, options), false)
  const before = warnings.length
  for (const { child, callback } of calls) {
    callback(new Error('private'))
    child.emit('close')
    assert.equal(child.listenerCount('close'), 0)
  }
  assert.equal(warnings.length, before)
  assert.equal(other.send(note, options), true)
  calls.at(-1).child.emit('close')
  other.close()
})

test('permission command abort and timeout kill only their own child; excess data grants nothing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, execFile } = mockCommands(), routes = new Map()
  const connection = { fetch: { register: route => routes.set(route.path, route.fetch) } }
  const off = registerNotifyPermissionEndpoints({ connection }, { platform: 'darwin', execFile })
  t.after(off)
  const status = routes.get('/api/weir-notify/permissions/status')
  const ac = new AbortController()
  const requests = [ac.signal, undefined, undefined].map(signal => status(new Request('https://example.invalid', { method: 'POST', signal })))
  await new Promise(resolve => setImmediate(resolve))
  ac.abort()
  assert.equal(calls[0].child.kills, 1)
  calls[1].callback(null, ' '.repeat(17000) + '{"ok":true,"entry":{"auth":7}}')
  assert.equal((await (await requests[1]).json()).value.state, 'unknown')
  t.mock.timers.tick(8000)
  assert.equal(calls[2].child.kills, 1)
  assert.equal((await requests[0]).ok, false)
  assert.equal((await (await requests[2]).json()).value.state, 'unknown')
  for (const call of calls) call.child.emit('close')
})
