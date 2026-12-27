import test from 'node:test'
import assert from 'node:assert/strict'
import { scanHost } from '../scripts/check-host-blocking.js'

function scan(source, modules = {}) {
  const files = { 'src/main.js': source, ...modules }
  return scanHost(['src/main.js'], file => files[file])
}

test('session callbacks cannot defer synchronous disk reads behind an alias', () => {
  const hits = scan(`import { readFileSync as load } from 'node:fs'
    ctx.on('session/create', () => Promise.resolve().then(() => load(path)))`)
  assert.deepEqual(hits.map(h => h.operation), ['fs.readFileSync'])
  assert.equal(hits[0].line, 2)
})

test('startup follows reexports and literal imports, not child argv or test fixtures', () => {
  const modules = {
    'src/barrel.js': `export * from './shared.js'`,
    'src/shared.js': `import * as sql from 'node:sqlite'; export function open() { new sql.DatabaseSync(path) }`,
    'src/entry.js': `Atomics.wait(flag,0,0)`,
    'test/stall.js': `Atomics.wait(flag,0,0)`,
  }
  const start = `import { spawn } from 'node:child_process'; spawn(process.execPath, ['./entry.js']); await import('./barrel.js')`
  assert.deepEqual(scan(start, modules).map(h => h.operation), ['sqlite.DatabaseSync'])
  assert.equal(scan(start + `; import './entry.js'`, modules).length, 2)
})

test('prompt and guard reject decompression, synchronous commands and wait callbacks', () => {
  const hits = scan(`import zip from 'node:zlib'
    import {execFileSync as run} from 'child_process'
    const {wait: block} = Atomics
    const { spawnSync: start } = require('node:child_process')
    ctx.systemPrompt.add(() => zip['gunzipSync'](bytes))
    ctx.tools.guard(() => { run(cmd); start(cmd); queueMicrotask(block) })`)
  assert.deepEqual(hits.map(h => h.operation), ['zlib.gunzipSync', 'child_process.execFileSync', 'child_process.spawnSync', 'Atomics.wait'])
  assert.deepEqual(scan(`import fs from 'node:fs/promises'; fs.readFile(path); Atomics.waitAsync(flag,0,0); // while(true)
    const text = 'readFileSync()'`), [])
})

test('a catch bypassing the deadline and unconditional retries require review', () => {
  const hits = scan(`for (;;) { try { lock() } catch { continue } if (expired()) break }
    while (true) await connect(); do { retry() } while (1);
    while (Date.now() < end) {}`)
  assert.deepEqual(hits.map(h => h.operation), ['open-loop', 'open-loop', 'open-loop', 'busy-wait'])
  assert.deepEqual(scan(`for (let n=0; n<4; n++) await attempt()`), [])
})

test('injected sync adapters and sqlite statements still execute in the host', () => {
  const hits = scan(`import {statSync as stat} from 'node:fs'
    function inspect(db, probe = stat) { probe(path); storage.readFileSync(path); db.prepare(sql); db.exec(sql) }
    while (!ready) await retry()`)
  assert.deepEqual(hits.map(h => h.operation), ['fs.statSync', 'fs.readFileSync', 'sqlite.prepare', 'sqlite.exec', 'open-loop'])
})

test('baseline consumes a specific operation once, ignores formatting, rejects unused debt', () => {
  const check = body => scanHost(['src/shared/main.js'], () => `import fs from 'fs'; function load() { ${body} }`, { 'shared.json': debt })
  const debt = ['src/shared/main.js load fs.readFileSync fs . readFileSync ( old )']
  assert.deepEqual(check('\n fs.readFileSync( old )'), [])
  assert.equal(check('fs.readFileSync(old); fs.readFileSync(old)').length, 1)
  assert.equal(check('fs.readFileSync(other)').length, 2)
  assert.equal(check('')[0].operation, 'stale')
})

test('a baseline file can only cover its own src directory', () => {
  const file = 'src/shared/io.js'
  const read = () => 'fs.readFileSync(path);'
  const keys = ['src/shared/io.js <module> fs.readFileSync fs . readFileSync ( path )']
  assert.throws(() => scanHost([file], read, { 'taste.json': keys }), /taste.json.*src\/shared/)
  assert.deepEqual(scanHost([file], read, { 'shared.json': keys }), [])
})

test('a bare flag does not bound retries or spinning, even without a catch', () => {
  const hits = scan(`while (running) await retry(); while (pending) { spin() }`)
  assert.deepEqual(hits.map(h => h.operation), ['open-loop', 'open-loop'])
  assert.deepEqual(scan(`while (cursor) { cursor = cursor.parent }`), [])
})

test('only unconditional countdowns advance a bare cursor during backtracking', () => {
  for (const body of [
    'if (ready) emit(a[--x])', 'emit(ready && a[--x])', 'emit(ready ? a[--x] : null)',
    'emit?.(a[--x])', 'emit(a?.[--x])', 'later(() => emit(a[--x]))', 'emit(a[--y])',
    '{ if (!ready) continue; emit(a[--x]) }', 'emit(a[--x], x++)',
  ]) {
    assert.deepEqual(scan(`while (x) ${body}`).map(h => h.operation), ['open-loop'], body)
  }
  assert.deepEqual(scan(`while (x) ops.push({ tag: ' ', line: a[--x] })`), [])
})

test('a local facade cannot hide an aliased builtin; unresolved imports fail closed', () => {
  const hits = scan(`import {fetch as load} from './facade.js'; load(path); require('./other.js'); import(target)`, {
    'src/facade.js': `export {readFileSync as fetch} from 'node:fs'`,
    'src/other.js': `require('child_process').execSync(cmd)`,
  })
  assert.deepEqual(hits.map(h => h.operation).sort(), ['child_process.execSync', 'dynamic-import', 'fs.readFileSync'])
})

test('production host graph has neither new nor obsolete exceptions', async () => {
  const { spawnSync } = await import('node:child_process')
  const result = spawnSync(process.execPath, ['scripts/check-host-blocking.js'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /host guard: \d+ reviewed/)
})

test('condition-only retries and synchronous waits need review even with nonempty bodies', () => {
  const hits = scan(`while (running) { try { await dial() } catch { continue } }
    while (performance.now() < end) { poll() }
    globalThis.Atomics.wait(buf, 0, 0)`)
  assert.deepEqual(hits.map(h => h.operation), ['open-loop', 'busy-wait', 'Atomics.wait'])
})

function scanPaths(body) {
  return scan(`import { realpathSync as canonical } from 'node:fs'
    import * as io from 'node:fs'
    import * as remote from 'node:fs/promises'
    function load(path, deps) { ${body} }`).map(hit => hit.operation)
}

test('native realpath calls and callbacks require the synchronous fs origin', () => {
  for (const body of [
    'canonical.native(path)', 'const read = canonical.native; read(path)',
    "canonical['native'](path)", 'io.realpathSync.native(path)', 'queueMicrotask(canonical.native)',
  ]) assert.deepEqual(scanPaths(body), ['fs.realpathSync.native'], body)
  assert.deepEqual(scanPaths('deps.native(path); deps.realpath?.(path); remote.realpath(path)'), [])
})

test('realpath fallback is checked once at invocation or callback handoff', () => {
  for (const body of [
    '(deps.realpath ?? canonical)(path)', '(deps.realpath || canonical)(path)',
    'const read = deps.realpath ?? canonical; read(path)', 'invoke(deps.resolve ?? canonical)',
    '(canonical ?? canonical)(path)',
  ]) assert.deepEqual(scanPaths(body), ['fs.realpathSync'], body)
  assert.deepEqual(scanPaths('const read = deps.realpath ?? canonical.native; read(path)'), ['fs.realpathSync.native'])
  assert.deepEqual(scanPaths('const read = deps.realpath ?? remote.realpath; read(path); (deps.alt || deps.native)(path)'), [])
})

test('realpath call and apply preserve the primitive at the execution site', () => {
  assert.deepEqual(scanPaths('canonical(path); canonical.call(null, path); canonical.apply(null, [path])'),
    ['fs.realpathSync', 'fs.realpathSync', 'fs.realpathSync'])
  assert.deepEqual(scanPaths("invoke(io.realpathSync.native['call'](null, path))"), ['fs.realpathSync.native'])
  assert.deepEqual(scanPaths('deps.native.call(null, path); remote.realpath.apply(null, [path])'), [])
})

test('realpath binding alone is inert; execution or forwarding the bound callback counts once', () => {
  assert.deepEqual(scanPaths('const read = canonical.bind(null); read(path)'), ['fs.realpathSync'])
  assert.deepEqual(scanPaths('canonical.native.bind(null)(path)'), ['fs.realpathSync.native'])
  assert.deepEqual(scanPaths('invoke((deps.read ?? canonical).bind(null))'), ['fs.realpathSync'])
  assert.deepEqual(scanPaths('const read = canonical.bind(null); remote.realpath.bind(null)(path)'), [])
})
