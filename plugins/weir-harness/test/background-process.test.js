import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createBackground } from '../src/background/index.js'

function transport(t, start) {
  const children = []
  const patch = t.mock.method(childProcess, 'spawn', (bin, args, options) => {
    assert.equal(bin, process.execPath)
    assert.deepEqual(options.env, { ELECTRON_RUN_AS_NODE: '1' })
    const child = Object.assign(new EventEmitter(), {
      pid: children.length + 1, stdin: new PassThrough(), stdout: new PassThrough(), unref() {},
      kill() { setImmediate(() => child.emit('exit', null, 'SIGKILL')); return true },
    })
    children.push(child)
    start(child, children)
    return child
  })
  syncBuiltinESMExports()
  const profileContext = { home: tmpdir(), name: 'fake' }
  const host = createBackground({ profileContext, ownsWorkspace: () => true })
  t.after(async () => {
    patch.mock.restore()
    syncBuiltinESMExports()
    await host.close()
  })
  return { host, children, profileContext }
}

test('synchronous and asynchronous spawn failures stay private and settle once', async t => {
  const { host } = transport(t, (child, children) => {
    const error = new Error('/secret/path')
    if (children.length === 1) throw error
    child.pid = undefined
    setImmediate(() => {
      child.emit('error', error)
      child.stdin.emit('error', error)
      child.stdout.emit('error', error)
      child.emit('close', -1)
    })
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await host.run('sqliteReady'), { ok: false, code: 'START_FAILED' })
  }
})

function respond(child, message, value = true) {
  child.stdout.write(JSON.stringify({ id: message.id, ok: true, value }) + '\n')
}

test('stale, oversized, malformed and extra output cannot be mistaken for a result', async t => {
  const { host } = transport(t, (child, children) => {
    const index = children.length
    child.stdin.on('data', data => setImmediate(() => {
      const request = JSON.parse(data)
      if (index === 1) respond(child, { id: 'wrong' })
      if (index === 2) child.stdout.write(Buffer.alloc(2 * 1024 * 1024, 65))
      if (index === 3) child.stdout.write('bad\n')
      if (index === 4) respond(child, request, 'secret')
      if (index === 5) child.emit('exit', 13)
      if (index === 6) child.stdout.write('{}\n{}\n')
      if (index === 7) respond(child, request)
    }))
  })
  for (let i = 0; i < 6; i++) {
    assert.deepEqual(await host.run('sqliteReady'), { ok: false, code: 'UNAVAILABLE' })
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(await host.run('sqliteReady'), { ok: true, value: true })
})

test('a shared read survives one cancellation, including a late stale subscriber', async t => {
  const sent = []
  const { host } = transport(t, child => child.stdin.on('data', chunk => sent.push(() => respond(child, JSON.parse(chunk)))))
  const controller = new AbortController()
  let current = true
  const one = host.run('sqliteReady', {}, { signal: controller.signal })
  const two = host.run('sqliteReady')
  const three = host.run('sqliteReady', {}, { isCurrent: () => current })
  current = false
  controller.abort()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sent.length, 1)
  sent[0]()
  assert.equal((await one).code, 'CANCELLED')
  assert.equal((await two).ok, true)
  assert.equal((await three).code, 'STALE')
})

const tick = () => new Promise(resolve => setImmediate(resolve))
test('queue time counts; stuck probes cannot consume storage or unlimited mount slots', async t => {
  const { host, children, profileContext } = transport(t, child => {
    child.stdin.on('data', data => {
      const request = JSON.parse(data)
      if (request.op === 'sqliteReady') respond(child, request)
    })
  })
  const other = createBackground({ profileContext, ownsWorkspace: () => true })
  t.after(() => other.close())
  const work = Array.from({ length: 50 }, (_, i) => (i % 2 ? other : host).run('workspaceRealpath', { root: join(tmpdir(), `probe${i}`) }, { timeoutMs: i < 2 ? 150 : 40 }))
  await tick()
  assert.equal(children.length, 2)
  assert.equal((await other.run('sqliteReady')).ok, true)
  const results = await Promise.all(work)
  assert.ok(results.some(r => r.code === 'BUSY'))
  assert.ok(results.slice(2).some(r => r.code === 'TIMEOUT'))
  assert.equal(children.length, 3)
  assert.equal((await host.run('workspaceRealpath', { root: join(tmpdir(), 'probe0') })).code, 'BACKOFF')
})

test('only the newest refresh survives and foreground work passes preheats', async t => {
  const sent = []
  const { host } = transport(t, child => child.stdin.on('data', data => {
    const request = JSON.parse(data)
    sent.push({ root: request.input.root, done: () => respond(child, request, request.input.root) })
  }))
  const probe = (name, generation, preheat) => host.run('workspaceRealpath', { root: join(tmpdir(), name) }, { generation, preheat })
  const first = probe('held', 1)
  const other = probe('other', 1)
  await tick()
  const pending = probe('held', 2, true)
  const latest = probe('held', 3, true)
  const foreground = probe('fresh', 1)
  sent[1].done()
  await tick()
  assert.equal(sent[2].root, join(tmpdir(), 'fresh'))
  sent[2].done()
  sent[0].done()
  await tick()
  assert.equal(sent.length, 4)
  sent[3].done()
  assert.deepEqual((await Promise.all([first, other, pending, latest, foreground])).map(r => r.code ?? r.ok), ['STALE', true, 'STALE', true, true])
})

test('close fences reentry, releases the host and quarantines unconfirmed exits', { timeout: 3000 }, async t => {
  const { host, children, profileContext } = transport(t, child => { child.kill = () => false })
  const work = host.run('sqliteReady')
  await tick()
  const closed = host.close()
  assert.equal(closed, host.close())
  assert.equal((await work).code, 'CLOSED')
  assert.equal((await host.run('sqliteReady')).code, 'CLOSED')
  const next = createBackground({ profileContext })
  const pending = next.run('sqliteReady', {}, { timeoutMs: 50 })
  await closed
  assert.equal((await pending).code, 'TIMEOUT')
  assert.equal(children.length, 1)
  children[0].emit('exit', 0)
  await next.close()
})

test('a later subscriber cannot extend a running task indefinitely', async t => {
  const { host, children } = transport(t, () => {})
  const first = host.run('sqliteReady', {}, { timeoutMs: 80 })
  const late = host.run('sqliteReady', {}, { timeoutMs: 2000 })
  assert.equal((await first).code, 'TIMEOUT')
  await tick()
  assert.equal(children[0].stdin.destroyed, true)
  assert.equal((await late).code, 'TIMEOUT')
})

test('reentrant shutdown after delivery freezes the resource even across a stale readback', async t => {
  const input = { entryId: '43b970b9-690a-4810-bfad-ca61ac882c50', ownerId: null }
  const change = { ...input, tier: 'warm', expectedRevision: 1 }
  const allowed = { isCurrent: () => true }
  let current = true
  const { host, profileContext } = transport(t, child => child.stdin.on('data', data => {
    const request = JSON.parse(data)
    if (request.commit) { host.close(); return }
    if (request.op === 'tasteSetTier') child.stdout.write(JSON.stringify({ id: request.id, ready: true }) + '\n')
    else {
      current = false
      respond(child, request, { tier: 'warm', revision: 2 })
    }
  }))
  assert.equal((await host.run('tasteSetTier', change, allowed)).code, 'UNKNOWN')
  await host.close()
  const next = createBackground({ profileContext })
  t.after(() => next.close())
  assert.equal((await next.run('tasteTier', input, { isCurrent: () => current })).code, 'STALE')
  assert.equal((await next.run('tasteSetTier', change, allowed)).code, 'PENDING')
  assert.equal((await next.run('tasteTier', input)).value.revision, 2)
})

test('a receipt for a different revision never proves the write', async t => {
  const { host } = transport(t, child => child.stdin.on('data', data => {
    const request = JSON.parse(data)
    if (request.commit) respond(child, request, { tier: 'hot', revision: 70 })
    else child.stdout.write(JSON.stringify({ id: request.id, ready: true }) + '\n')
  }))
  const input = { entryId: '43b970b9-690a-4810-bfad-ca61ac882c51', ownerId: null, tier: 'hot', expectedRevision: 7 }
  assert.equal((await host.run('tasteSetTier', input, { isCurrent: () => true })).code, 'UNKNOWN')
})

test('queued writes are fenced on lost receipt even if readback runs first', async t => {
  const input = { entryId: '43b970b9-690a-4810-bfad-ca61ac882c52', ownerId: null }
  const change = { ...input, tier: 'warm', expectedRevision: 1 }
  const allowed = { isCurrent: () => true }
  let commits = 0
  const { host } = transport(t, child => child.stdin.on('data', data => {
    const request = JSON.parse(data)
    if (request.commit) {
      commits++
      child.emit('exit', 1)
    } else if (request.op === 'tasteSetTier') child.stdout.write(JSON.stringify({ id: request.id, ready: true }) + '\n')
    else respond(child, request, { tier: 'warm', revision: 2 })
  }))
  const pending = host.run('tasteSetTier', change, allowed)
  const readback = host.run('tasteTier', input)
  const queued = host.run('tasteSetTier', change, allowed)
  assert.equal((await pending).code, 'UNKNOWN')
  assert.equal((await readback).ok, true)
  assert.equal((await queued).code, 'PENDING')
  assert.equal(commits, 1)
})

test('bounded subscribers retain only one shared job and can be reclaimed on disposal', async t => {
  const { host, children } = transport(t, () => {})
  const work = Array.from({ length: 200 }, () => host.run('sqliteReady'))
  await tick()
  assert.equal(children.length, 1)
  await host.close()
  const results = await Promise.all(work)
  assert.equal(results.filter(r => r.code === 'BUSY').length, 168)
  assert.equal(results.filter(r => r.code === 'CLOSED').length, 32)
})

test('authority checks cannot recursively dispatch the same work while in progress', async t => {
  const { host, children } = transport(t, child => child.stdin.on('data', data => respond(child, JSON.parse(data))))
  let nested
  const result = await host.run('sqliteReady', {}, { isCurrent() {
    nested ??= host.run('sqliteReady')
    return true
  } })
  assert.equal(result.ok, true)
  assert.equal((await nested).code, 'BUSY')
  assert.equal(children.length, 1)
})

test('aggregate queued CPU payload bytes are bounded below the item cap', async t => {
  const { host } = transport(t, () => {})
  const jobs = Array.from({ length: 16 }, (_, n) => host.run('intentMatch', {
    text: '仓'.repeat(130000) + n, matchers: ['a'], suppressedMatchers: [],
  }))
  await host.close()
  const results = await Promise.all(jobs)
  assert.ok(results.some(r => r.code === 'BUSY'))
  assert.ok(results.some(r => r.code === 'CLOSED'))
})
