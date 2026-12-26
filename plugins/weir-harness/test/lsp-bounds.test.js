import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createLspClient } from '../src/lsp/client.js'
import { createLspManager } from '../src/lsp/manager.js'
import { runFaultProbe } from './helpers/fault-probe.js'

function frame(message) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}
const ok = frame({ id: 1, result: 'ok' })
function channel(options = {}) {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  return { stdout, stdin, client: createLspClient({ stdout, stdin, ...options }) }
}

test('ambiguous lengths never authorize a valid prefix', async () => {
  for (const bad of [ok.replace('\r', 'x\r'), ok.replace('Content', 'X-Content'), ok.replace('\r', '\r\nContent-Length: 2\r')]) {
    const { client, stdout } = channel()
    const result = client.request('rename')
    stdout.write(bad + ok)
    await assert.rejects(result, /header/)
  }
})

test('rejects excessive header or declared frame before body arrival', async () => {
  for (const bad of ['a'.repeat(8193), 'Content-Length: 2097153\r\n\r\n']) {
    const { client, stdout } = channel()
    const result = client.request('definition')
    stdout.write(bad)
    await assert.rejects(result, /limit/)
  }
})

test('invalid JSON, encoding or RPC envelope poisons this connection only', async () => {
  for (const bad of ['Content-Length: 1\r\n\r\n{', Buffer.from(ok.replace('ok', '\xffk'), 'latin1'),
    frame({ id: 1, error: null, result: true }), frame({ id: 1 }), frame({ jsonrpc: '1', id: 1, result: true })]) {
    const { client, stdout } = channel()
    const result = client.request('rename')
    stdout.write(bad)
    stdout.write(ok)
    await assert.rejects(result, /invalid/)
    await assert.rejects(client.request('next'), /invalid/)
  }
})

test('yields across chunks and preserves order through a notification flood', async () => {
  let count = 0
  const { client, stdout } = channel({ onNotification: () => count++ })
  const result = client.request('definition')
  const note = frame({ method: 'note' })
  for (let i = 0; i < 128; i++) stdout.write(note)
  stdout.write(note.repeat(1000) + ok)
  assert.ok(count <= 64, `synchronous: ${count}`)
  assert.equal(await result, 'ok')
  assert.equal(count, 1128)
})

test('oversize backlog is rejected before parsing a prefix', async () => {
  const { client, stdout } = channel()
  const result = client.request('rename')
  stdout.write(ok + 'x'.repeat(4 * 1024 * 1024))
  await assert.rejects(result, /buffer limit/)
})

test('EOF drains complete frames but rejects partial frames and absorbs late stream errors', async () => {
  const { client, stdout, stdin } = channel({ timeoutMs: 150 })
  const first = client.request('one')
  const second = client.request('two')
  stdout.end(ok + 'Content-Length: 100\r\n\r\n{')
  assert.equal(await first, 'ok')
  await assert.rejects(second, /closed/)
  stdout.emit('error', new Error('late'))
  stdin.emit('error', new Error('late'))
})

test('rejects excess waiters without sending the request', async () => {
  const { client, stdin, stdout } = channel({ timeoutMs: 100 })
  const waiting = Promise.allSettled(Array.from({ length: 64 }, () => client.request('wait')))
  await assert.rejects(client.request('excess'), /busy/)
  assert.doesNotMatch(String(stdin.read()), /excess/)
  stdout.emit('error', new Error('broken'))
  assert.ok((await waiting).every(item => item.reason.message === 'broken'))
})

test('bounds writes even when the peer never reads', async () => {
  const { client, stdin } = channel({ timeoutMs: 100 })
  for (let i = 0; i < 10; i++) client.notify('sync', 'x'.repeat(1024 * 1024))
  assert.ok(stdin.writableLength <= 4 * 1024 * 1024)
  await assert.rejects(client.request('query'), /limit/)
})

function service(options = {}, answer = () => ({ capabilities: {} })) {
  const handles = [], started = Promise.withResolvers()
  const subprocess = {
    resolveExecutable: async name => name,
    spawn(spec) {
      const done = Promise.withResolvers()
      const handle = {
        spec, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        terminated: 0, terminate() { this.terminated++ }, done: done.promise, finish: done.resolve,
      }
      handles.push(handle)
      started.resolve()
      handle.stdin.on('data', chunk => {
        const msg = JSON.parse(String(chunk).split('\r\n\r\n')[1])
        const result = answer(msg, handle)
        if (msg.id && result !== undefined) handle.stdout.write(frame({ id: msg.id, result }))
      })
      return handle
    },
  }
  const fs = { readText: async () => 'text' }
  const registry = { typescript: { command: 'ts', args: [] } }
  const manager = createLspManager({ subprocess, fs, options, registry })
  const caps = (id = 'a', signal) => manager.capabilitiesOf('typescript', '/ws', id, signal)
  return { handles, caps, manager, subprocess, fs, started: started.promise }
}

test('does not publish an invalid initialize result', async () => {
  const { caps, handles } = service({}, () => null)
  await assert.rejects(caps(), /initialize/)
  assert.equal(handles[0].terminated, 1)
})

test('concurrent users share one complete handshake', async () => {
  const { caps, handles } = service({}, () => ({ capabilities: { renameProvider: true } }))
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => caps(i)))
  assert.equal(handles.length, 1)
  assert.ok(results.every(r => r.renameProvider))
})

test('late exit of an old server never removes the replacement', async () => {
  const { caps, handles, manager } = service()
  await caps()
  await manager.releaseSession('a')
  await caps()
  handles[0].finish()
  await new Promise(resolve => setImmediate(resolve))
  await caps()
  assert.equal(handles.length, 2)
})

test('release during lookup retires that attempt before a replacement starts', async () => {
  const { caps, handles, manager, subprocess } = service()
  const lookup = Promise.withResolvers()
  subprocess.resolveExecutable = () => lookup.promise
  const old = assert.rejects(caps(), /closed/)
  await manager.releaseSession('a')
  subprocess.resolveExecutable = async () => 'new'
  const fresh = caps()
  lookup.resolve('old')
  await Promise.all([old, fresh])
  assert.deepEqual(handles.map(h => h.spec.argv[0]), ['new'])
})

test('dispose promptly closes a stalled handshake and seals admission', async () => {
  const { caps, handles, manager, started } = service({ requestTimeoutMs: 2000 }, () => undefined)
  const old = assert.rejects(caps(), /closed/)
  await started
  await manager.dispose()
  await old
  await assert.rejects(caps(), /closed/)
  assert.equal(handles[0].terminated, 1)
})

test('stdio faults and process exit retire only the failed instance', async () => {
  for (const pipe of ['stderr', 'stdout', 'stdin', 'done']) {
    const { caps, handles } = service()
    await caps()
    const old = handles[0]
    if (pipe === 'done') old.finish()
    else old[pipe].emit('error', new Error('broken'))
    await new Promise(resolve => setImmediate(resolve))
    await caps()
    assert.equal(handles.length, 2)
    assert.equal(old.terminated, pipe === 'done' ? 0 : 1)
  }
})

test('hung shutdown has a separate deadline and absorbs terminate rejection', { timeout: 2400 }, async () => {
  const { caps, handles, manager } = service({ requestTimeoutMs: 3000 }, msg => msg.method === 'initialize' ? { capabilities: {} } : undefined)
  await caps()
  let terminated = false
  handles[0].terminate = async () => { terminated = true; throw new Error('gone') }
  await manager.dispose()
  assert.equal(terminated, true)
})

test('one cancelled lookup subscriber cannot block or cancel another', async () => {
  const { caps, handles, subprocess } = service()
  const lookup = Promise.withResolvers()
  subprocess.resolveExecutable = () => lookup.promise
  const cancel = new AbortController()
  const first = assert.rejects(caps('a', cancel.signal), /abort/i)
  const next = caps('b')
  cancel.abort()
  lookup.resolve('ts')
  await Promise.all([first, next])
  assert.equal(handles.length, 1)
})

test('lookup budget expires while unrelated service remains responsive', async () => {
  const probe = await runFaultProbe(new URL('./fixtures/lsp-hang.js', import.meta.url), { timeoutMs: 2000 })
  assert.equal(probe.second, 'healthy')
  assert.ok(probe.secondBeforeResult && probe.heartbeats > 0)
  assert.match(probe.result, /timed out/)
})

const target = { displayPath: '/ws/doc.ts' }

test('release cancels the correct generation of shared diagnostic waiters', async () => {
  const { caps, manager, handles } = service({ diagnosticsWaitMs: 100 })
  await caps('b')
  const reading = assert.rejects(manager.diagnosticsFor('typescript', '/ws', target, 'a'), /closed/)
  await new Promise(resolve => setImmediate(resolve))
  await manager.releaseSession('a')
  await caps('a')
  await reading
  assert.equal(handles.length, 1)
})

test('invalid or excessive diagnostics cannot look like an empty publication', async () => {
  const start = { line: 0, character: 0 }
  const valid = { message: 'bad', range: { start, end: start } }
  for (const diagnostics of [null, Array(513).fill(valid), [{ ...valid, message: 'x'.repeat(262144) }],
    [{}], [{ ...valid, message: null }], [{ ...valid, range: { start, end: { line: -1, character: 0 } } }]]) {
    const { manager } = service({ diagnosticsWaitMs: 80 }, (msg, handle) => {
      if (msg.method === 'textDocument/didOpen') handle.stdout.write(frame({
        method: 'textDocument/publishDiagnostics', params: { uri: msg.params.textDocument.uri, diagnostics },
      }))
      return { capabilities: {} }
    })
    await assert.rejects(manager.diagnosticsFor('typescript', '/ws', target, 'a'), /diagnostic/)
  }
})

test('unconfirmed process exits consume finite capacity until done', async () => {
  const { caps, handles, manager } = service()
  for (let i = 0; i < 16; i++) {
    await caps()
    await manager.releaseSession('a')
  }
  await assert.rejects(caps(), /busy/)
  handles[0].finish()
  await new Promise(resolve => setImmediate(resolve))
  await caps()
  assert.equal(handles.length, 17)
})

test('shared startup does not admit an unlimited number of subscribers', async () => {
  const { caps } = service()
  const waiting = Promise.all(Array.from({ length: 64 }, () => caps()))
  await assert.rejects(caps(), /busy/)
  await waiting
})

test('changed registry cancels stale starts without invalidating unchanged definitions', async () => {
  const { caps, handles, manager } = service()
  const stale = assert.rejects(caps(), /closed/)
  const registry = { typescript: { command: 'new', args: [] } }
  manager.setRegistry(registry)
  await stale
  await caps()
  manager.setRegistry(structuredClone(registry))
  await caps()
  assert.deepEqual(handles.map(h => h.spec.argv[0]), ['new'])
})

test('partial deadline permanently closes an incomplete frame without EOF', async () => {
  const { client, stdout } = channel({ timeoutMs: 20 })
  stdout.write('Content-Length: 100\r\n\r\n{')
  await new Promise(resolve => setTimeout(resolve, 80))
  await assert.rejects(client.request('next'), /frame timed out/)
})

test('cancelled RPC slots are immediately reusable and late replies ignored', async () => {
  const { client, stdout } = channel({ timeoutMs: 100 })
  const abort = new AbortController()
  const pending = client.request('old', {}, { signal: abort.signal })
  abort.abort()
  stdout.write(ok)
  await assert.rejects(pending, /abort/i)
  const next = client.request('new')
  stdout.write(frame({ id: 2, result: 'new' }))
  assert.equal(await next, 'new')
})

test('bounds open documents without silently dropping a sync', async () => {
  const { manager } = service()
  const query = i => manager.requestOn('typescript', '/ws', { displayPath: `/ws/${i}.ts` }, 'a', 'query', () => ({}))
  for (let i = 0; i < 256; i++) await query(i)
  await assert.rejects(query(256), /document limit/)
  await query(1)
})

test('abandoned reads cannot pile up across cancellations', async () => {
  const { manager, fs, caps } = service()
  await caps()
  let reads = 0
  fs.readText = () => { reads++; return new Promise(() => {}) }
  for (let i = 0; i < 65; i++) {
    const abort = new AbortController()
    const waiting = assert.rejects(manager.requestOn('typescript', '/ws', target, 'a', 'query', () => ({}), abort.signal), /abort|busy/i)
    await new Promise(resolve => setImmediate(resolve))
    abort.abort()
    await waiting
  }
  assert.equal(reads, 64)
})

test('idle shutdown releases stalled pipes even if termination throws', { timeout: 1500 }, async () => {
  const { handles, caps } = service({ idleMs: 15 })
  await caps()
  const handle = handles[0]
  const stopped = Promise.withResolvers()
  handle.terminate = () => { stopped.resolve(); throw new Error('gone') }
  await stopped.promise
  for (const pipe of [handle.stdin, handle.stdout, handle.stderr]) {
    assert.equal(pipe.destroyed, true)
    pipe.emit('error', new Error('late'))
  }
})

test('later subscribers cannot extend startup indefinitely', async () => {
  const { manager, subprocess, caps } = service({ requestTimeoutMs: 30 })
  const lookup = Promise.withResolvers()
  subprocess.resolveExecutable = () => lookup.promise
  const first = assert.rejects(caps('a'), /timed out/)
  manager.setOptions({ requestTimeoutMs: 2000 })
  const second = assert.rejects(caps('b'), /timed out/)
  await new Promise(resolve => setTimeout(resolve, 80))
  lookup.resolve('too late')
  await Promise.all([first, second])
})

test('async notification rejection closes the connection locally', async () => {
  const { stdout, client } = channel({ timeoutMs: 100, onNotification: async () => { throw new Error('broken') } })
  const result = client.request('query')
  stdout.write(frame({ method: 'note' }))
  await assert.rejects(result, /notification/)
})

test('reentrant notifications cannot multiply the next turn budget', async () => {
  let seen = 0
  const note = frame({ method: 'note' })
  const { stdout } = channel({ onNotification() {
    seen++
    if (seen < 256) stdout.write(note)
  } })
  stdout.write(note)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(seen, 128)
})

test('last holder release aborts the resolver before any late launch', async () => {
  const { caps, manager, subprocess, handles } = service()
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  subprocess.resolveExecutable = (_, env, signal) => { started.resolve(signal); return gate.promise }
  const result = assert.rejects(caps(), /closed/)
  const signal = await started.promise
  await manager.releaseSession('a')
  gate.resolve('/mock/server')
  await result
  assert.equal(signal?.aborted, true)
  assert.equal(handles.length, 0)
})
