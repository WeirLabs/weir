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

test('a stalled icon process cannot delay delivery or apply a late icon', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const icons = mockCommands(), sent = []
  const create = () => createNotifier({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Mock' }, execBranding: icons.execFile,
    execFile(file, args, opts, cb) { sent.push(opts.env.DSH_NOTIFY_ICON_ICO); cb(null) },
  })
  const first = create()
  first.send(note, options)
  assert.deepEqual(sent, [''])
  t.mock.timers.tick(5000)
  assert.equal(icons.calls[0].child.kills, 1)
  const second = create()
  assert.equal(icons.calls.length, 1)
  icons.calls[0].callback(null, '{"ico":true,"png":true}')
  icons.calls[0].child.emit('close')
  first.send(note, options)
  assert.deepEqual(sent, ['', ''])
  first.close()
  second.close()
  const third = create()
  third.close()
  assert.equal(icons.calls[1].child.kills, 1)
  icons.calls[1].child.emit('close')
})

test('late child and pipe errors during disposal do not escape or retain listeners', () => {
  const { calls, execFile } = mockCommands()
  const notifier = createNotifier({ platform: 'linux', execFile(...args) {
    const child = execFile(...args)
    child.stdout = new EventEmitter()
    return child
  } })
  notifier.send(note, options)
  notifier.close()
  const { child } = calls[0]
  child.emit('error', Error('late kill'))
  child.stdout.emit('error', Error('late read'))
  child.emit('close')
  assert.equal(child.listenerCount('error'), 0)
  assert.equal(child.stdout.listenerCount('error'), 0)
})

test('mount shutdown seals delivery immediately but drains launched commands until close or deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, execFile } = mockCommands()
  const notifier = createNotifier({ platform: 'darwin', execFile })
  notifier.send(note, options)
  notifier.send(note, options)
  const draining = notifier.drainAndClose()
  assert.equal(notifier.send(note, options), false)
  assert.equal(calls.length, 2)
  const [normal, stuck] = calls
  assert.equal(normal.child.kills, 0)
  normal.callback(null, '', '')
  normal.child.emit('close')
  t.mock.timers.tick(1000)
  await draining
  assert.equal(normal.child.kills, 0)
  assert.equal(stuck.child.kills, 1)
  stuck.child.emit('error', Error('late failure'))
  stuck.child.emit('close')
})

test('an execFile callback before close cannot recycle a live slot or defeat termination', () => {
  const { calls, execFile } = mockCommands()
  const notifier = createNotifier({ platform: 'linux', execFile(...args) {
    const child = execFile(...args)
    args.at(-1)(Error('early failure'))
    return child
  } })
  for (let i = 0; i < 9; i++) notifier.send(note, options)
  notifier.close()
  for (const { child } of calls) child.emit('close')
  assert.equal(calls.length, 8)
  assert.ok(calls.every(({ child }) => child.kills === 1))
})

test('exit prevents termination but only close frees delivery capacity across mounts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, execFile } = mockCommands()
  const open = () => createNotifier({ platform: 'linux', execFile })
  const first = open()
  for (let i = 0; i < 8; i++) first.send(note, options)
  const children = calls.map(call => call.child)
  children[0].exitCode = 0
  children[1].signalCode = 'SIGTERM'
  children[2].emit('exit', 1, null)
  children[3].emit('exit', null, 'SIGTERM')
  children[3].emit('error', Error('late failure'))
  const next = open()
  const drain = first.drainAndClose()
  t.mock.timers.tick(1000)
  await drain
  assert.equal(next.send(note, options), false)
  children[0].emit('close')
  assert.equal(next.send(note, options), true)
  next.close()
  for (const { child } of calls) child.emit('close')
  assert.deepEqual(children.map(child => child.kills), [0, 0, 0, 0, 1, 1, 1, 1])
})
