import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { createGitRunner, createShellRunner } from '../src/worktree/runner.js'

function service(send) {
  return {
    async resolveExecutable() { return '/mock/git' },
    spawn(spec) {
      const exit = Promise.withResolvers()
      const child = { stdout: new PassThrough(), stderr: new PassThrough(), done: exit.promise,
        exit: () => exit.resolve({ exitCode: 0 }) }
      setImmediate(() => send(child, spec))
      return child
    },
  }
}
const status = (subprocess, timeoutMs = 1500) => createGitRunner(subprocess)(['git', 'status'], { cwd: '/mock', timeoutMs })

test('git collects split UTF-8 from each pipe through EOF even after done', async () => {
  const result = await status(service(({ stdout, stderr, exit }) => {
    exit()
    setTimeout(() => {
      for (const byte of Buffer.from('计划.md')) stdout.write(Buffer.from([byte]))
      stdout.end()
      stderr.end('尾')
    }, 40)
  }))
  assert.equal(result.code, 0)
  assert.equal(result.stdout, '计划.md')
  assert.equal(result.stderr, '尾')
})

test('a late git lookup does not spawn and a new request can retry', async () => {
  const gate = Promise.withResolvers()
  let spawned = 0
  const runner = createGitRunner({ ...service(({ stdout, stderr, exit }) => {
    spawned++; stdout.end(); stderr.end(); exit()
  }), resolveExecutable: () => gate.promise })
  const pending = runner(['git', 'status'], { cwd: '/mock', timeoutMs: 40 })
  const result = await Promise.race([pending, delay(300, null)])
  gate.resolve('/mock/git')
  await pending
  assert.equal(result?.code, 124)
  assert.equal(spawned, 0)
  assert.equal((await runner(['git', 'status'], { cwd: '/mock' })).code, 0)
  assert.equal(spawned, 1)
})

test('shell keeps session sandbox, rejects denied zero exit, and bounds both display streams', async () => {
  const session = {}, policy = { mode: 'workspace-write' }
  const run = createShellRunner({
    resolve(spec) { assert.equal(spec.sandboxPolicy, policy); return spec },
    async execute() { return { result: async () => ({ exitCode: 0, sandbox: { denied: true },
      stdout: { text: '文'.repeat(500000), truncated: true }, stderr: { text: 'tail' } }) } },
  }, { resolve(request) { assert.equal(request.session, session); return policy } })
  const result = await run({ command: 'fixture', cwd: '/mock', timeoutMs: 1000, session })
  assert.notEqual(result.code, 0)
  assert.equal(result.denied, true)
  assert.ok(Buffer.byteLength(result.output) < 512 * 1024)
  assert.match(result.output, /truncated/)
  assert.match(result.output, /tail/)
  assert.ok(!result.output.includes('�'))
})

test('late shell handle is killed and its result rejection consumed', async () => {
  let killed = 0
  const run = createShellRunner({ resolve: request => request, async execute() {
    await delay(100)
    return { kill() { killed++ }, async result() { throw new Error('late') } }
  } })
  const result = await run({ command: 'fixture', cwd: '/mock', timeoutMs: 30 })
  assert.equal(result.timedOut, true)
  assert.notEqual(result.code, 0)
  await delay(120)
  assert.equal(killed, 1)
})

test('git cannot succeed on an error between one EOF and the other pipe closing', async () => {
  const result = await status(service(({ stdout, stderr, exit }) => {
    stdout.once('end', () => queueMicrotask(() => {
      stdout.emit('error', Error('late read error'))
      stderr.end()
      exit()
    }))
    stdout.end()
  }))
  assert.notEqual(result.code, 0)
})

test('an unknown exit cannot be treated as completed Git work', async () => {
  let stopped = 0
  const result = await status({ ...service(() => {}), spawn() {
    const stdout = new PassThrough(), stderr = new PassThrough()
    stdout.end(); stderr.end()
    return { stdout, stderr, done: Promise.resolve({ exitCode: 0 }), waitForExit: async () => false,
      async terminate() { stopped++; throw Error('termination rejected') } }
  } })
  assert.notEqual(result.code, 0)
  assert.equal(stopped, 1)
})

test('floods, invalid UTF-8 and late stream failures cannot return partial git output', async () => {
  for (const pipe of ['stdout', 'stderr']) {
    for (const mode of ['flood', 'utf8', 'error', 'close']) {
      const result = await status(service(child => {
        child.exit()
        const other = pipe === 'stdout' ? 'stderr' : 'stdout'
        child[other].end('partial')
        setTimeout(() => {
          if (mode === 'error') child[pipe].destroy(Error('pipe error'))
          if (mode === 'close') child[pipe].destroy()
          if (mode === 'utf8') child[pipe].end(Buffer.from([0xe2, 0x82]))
          if (mode === 'flood') child[pipe].end(Buffer.alloc(3 * 1024 * 1024))
        }, 20)
      }))
      assert.notEqual(result.code, 0)
      assert.equal(result.stdout, '')
      assert.ok(result.stderr.length < 256)
    }
  }
})

test('abandoned uncooperative shell does not pin an install timer', async () => {
  const controller = new AbortController()
  const before = process.getActiveResourcesInfo().filter(name => name === 'Timeout').length
  const run = createShellRunner({ resolve: q => q, execute: () => new Promise(() => {}) })
  const pending = run({ command: 'fixture', cwd: '/mock', timeoutMs: 1000, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, /interrupted/)
  assert.equal(process.getActiveResourcesInfo().filter(name => name === 'Timeout').length, before)
})

test('concurrent git lookups share one attempt without extending its deadline', async () => {
  const gate = Promise.withResolvers()
  let calls = 0
  const run = createGitRunner({ resolveExecutable() { calls++; return gate.promise } })
  const first = run(['git', 'status'], { cwd: '/mock', timeoutMs: 50 })
  const next = run(['git', 'status'], { cwd: '/mock', timeoutMs: 800 })
  const result = await first
  gate.resolve('/mock/git')
  assert.equal(result.code, 124)
  assert.equal((await next).code, 124)
  assert.equal(calls, 1)
})

test('an early timer cannot expire a shared Git lookup before its monotonic deadline', async t => {
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => schedule(fn, Math.max(1, ms - 40), ...args))
  const gate = Promise.withResolvers()
  let dispatched = 0
  const run = createGitRunner({ ...service(({ stdout, stderr, exit }) => {
    dispatched++; stdout.end(); stderr.end(); exit()
  }), resolveExecutable: () => gate.promise })
  const start = performance.now()
  const first = run(['git', 'status'], { cwd: '/mock', timeoutMs: 100 })
  const second = run(['git', 'status'], { cwd: '/mock', timeoutMs: 1500 })
  const result = await first
  const elapsed = performance.now() - start
  gate.resolve('/mock/git')
  assert.deepEqual([result.code, (await second).code, dispatched], [124, 124, 0])
  assert.ok(elapsed >= 100)
})

test('aborting one caller leaves the shared Git lookup available to its peer', async () => {
  const controller = new AbortController(), gate = Promise.withResolvers()
  let calls = 0
  const run = createGitRunner({ ...service(({ stdout, stderr, exit }) => {
    stdout.end(); stderr.end(); exit()
  }), resolveExecutable() { calls++; return gate.promise } })
  const first = run(['git', 'status'], { cwd: '/mock', signal: controller.signal })
  const second = run(['git', 'status'], { cwd: '/mock' })
  controller.abort()
  gate.resolve('/mock/git')
  assert.notEqual((await first).code, 0)
  assert.equal((await second).code, 0)
  assert.equal(calls, 1)
})
test('unconfirmed Git commands keep a finite slot through cancellation', async () => {
  const running = []
  const runner = createGitRunner({ async resolveExecutable() { return '/mock/git' }, spawn() {
    const exit = Promise.withResolvers()
    const stdout = new PassThrough(), stderr = new PassThrough()
    running.push(() => { stdout.end(); stderr.end(); exit.resolve(0) })
    return { stdout, stderr, done: exit.promise, terminate() {} }
  } })
  const controller = new AbortController()
  const run = () => runner(['git', 'status'], { cwd: '/mock', signal: controller.signal })
  const pending = Array.from({ length: 24 }, run)
  await delay(200)
  controller.abort()
  const results = await Promise.all(pending)
  assert.ok(results.every(result => result.code !== 0))
  assert.ok(running.length > 0 && running.length <= 16)
  assert.notEqual((await runner(['git', 'status'], { cwd: '/mock', timeoutMs: 100 })).code, 0)
  assert.ok(running.length <= 16)
  for (const finish of running) finish()
})

test('a service lookup which ignores cancellation still occupies finite capacity', async () => {
  const gate = Promise.withResolvers()
  let calls = 0
  const service = { resolveExecutable() { calls++; return gate.promise } }
  const waiting = Array.from({ length: 48 }, () => status(service, 60))
  const results = await Promise.all(waiting)
  assert.ok(results.every(result => result.code !== 0))
  assert.ok(calls > 0 && calls <= 16)
  assert.notEqual((await status(service, 60)).code, 0)
  assert.ok(calls <= 16)
  gate.reject(new Error('late error'))
})

test('a shared pipe cannot prove separate stdout and stderr', async () => {
  const result = await status({ async resolveExecutable() { return '/mock/git' }, spawn() {
    const stream = new PassThrough()
    stream.end('single')
    return { stdout: stream, stderr: stream, done: Promise.resolve(0) }
  } })
  assert.notEqual(result.code, 0)
})
