import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync as frame } from 'node:zlib'
import { createBlackboardStorage } from '../../src/blackboard/storage.js'

async function fixture(t, compressed) {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'board-')))
  const dir = join(home, 'sessions', 'slug', 'root')
  await fs.mkdir(dir, { recursive: true })
  const log = join(dir, 'session.v4.jsonl' + (compressed ? '.zstd' : ''))
  const storage = createBlackboardStorage({ home })
  t.after(async () => {
    await storage.close()
    assert.equal(await fs.realpath(home), home)
    await fs.rm(home, { recursive: true })
  })
  const header = { type: 'session', id: 'root', version: 4, cwd: home }
  return { home, log, dir, storage, header }
}

for (const compressed of [false, true]) test(`read a split UTF-8 header, not the body (zstd: ${compressed})`, async t => {
  const { home, log, dir, storage, header } = await fixture(t, compressed)
  const head = Buffer.from(JSON.stringify({ ...header, private: '中'.repeat(5000) }) + '\n')
  const body = Buffer.alloc(32768, 65)
  const block = compressed ? frame(body) : body
  const data = compressed ? Buffer.concat([frame(head.subarray(0, 1001)), frame(head.subarray(1001))]) : head
  await fs.writeFile(log, Buffer.concat([data, ...Array(512).fill(block)]))
  const where = await storage.locate('root', home)
  assert.equal(where.header.id, 'root')
  assert.equal(Object.hasOwn(where.header, 'private'), false)
  assert.equal(where.bytesRead, compressed ? 4096 : 16384)
  assert.ok(where.outputBytes >= head.length && where.outputBytes < head.length + 4096)
  assert.deepEqual(await fs.readdir(dir), [log.split('/').at(-1)])
})

test('status inspects existing generations without writer, migration or empty materialization', async t => {
  const { home, dir, log, storage, header } = await fixture(t, true)
  await fs.writeFile(log, frame(JSON.stringify(header) + '\n'))
  assert.equal(await storage.count('root', home), 0)
  const old = join(dir, 'session.v3.jsonl_bb')
  await fs.writeFile(old, JSON.stringify({ schemaVersion: 1, revision: 2, rootSessionId: 'root', entries: [{
    key: 'k', entryType: 'why', summary: 'why', content: 'secret', createdAt: 1, updatedAt: 2, readCount: 1, subscribeCount: 0, revision: 1,
  }] }))
  const before = await fs.readFile(old)
  assert.equal(await storage.count('root', home), 1)
  assert.deepEqual(await fs.readFile(old), before)
  assert.deepEqual((await fs.readdir(dir)).sort(), ['session.v3.jsonl_bb', 'session.v4.jsonl.zstd'])
  await fs.writeFile(old, '{')
  await assert.rejects(storage.count('root', home))
})

test('unrelated non-directory metadata in sessions does not break healthy roots', async t => {
  const { home, log, storage, header } = await fixture(t, false)
  await fs.writeFile(log, JSON.stringify(header) + '\n')
  await fs.writeFile(join(home, 'sessions', '.DS_Store'), '')
  assert.equal((await storage.locate('root', home)).log, log)
})

for (const compressed of [false, true]) test(`reject malformed, incomplete and oversized identities without replacing a sidecar (zstd: ${compressed})`, async t => {
  const { home, log, storage, header } = await fixture(t, compressed)
  const encode = bytes => compressed ? frame(bytes) : bytes
  const valid = JSON.stringify(header)
  const side = log + '_bb'
  const original = JSON.stringify({ schemaVersion: 1, rootSessionId: 'root', revision: 8, entries: [] })
  await fs.writeFile(side, original)
  for (const bytes of [encode(valid), encode(valid + ' '.repeat(300000) + '\n'), encode('{\n' + valid + '\n'),
    encode(JSON.stringify({ ...header, version: 5 }) + '\n'), encode(JSON.stringify({ ...header, delegationDepth: null }) + '\n'),
    encode(Buffer.concat([Buffer.from('{"private":"'), Buffer.from([0xff]), Buffer.from('",' + valid.slice(1) + '\n')]))]) {
    await fs.writeFile(log, bytes)
    await assert.rejects(storage.locate('root', home))
    assert.equal(await fs.readFile(side, 'utf8'), original)
  }
})

test('a hard-linked lock is not proof of a reclaimable owner', async t => {
  const { home, dir, log, storage, header } = await fixture(t, false)
  const { hostname } = await import('node:os')
  await fs.writeFile(log, JSON.stringify(header) + '\n')
  const lock = join(dir, 'weir-blackboard.lock')
  const bytes = JSON.stringify({ schemaVersion: 1, host: hostname(), pid: 2147483647, token: 'stale' })
  await fs.writeFile(lock, bytes)
  await fs.link(lock, join(home, 'alias'))
  await assert.rejects(storage.transact('root', home, entries => ({ entries, publish: () => true })))
  assert.equal(await fs.readFile(lock, 'utf8'), bytes)
  await assert.rejects(fs.stat(log + '_bb'), { code: 'ENOENT' })
})

test('zstd input cap rejects a header after a large skippable frame', async t => {
  const { home, log, storage, header } = await fixture(t, true)
  const data = frame(JSON.stringify(header) + '\n')
  for (const size of [8192, 512 * 1024]) {
    const skip = Buffer.alloc(8 + size)
    skip.writeUInt32LE(0x184d2a50, 0)
    skip.writeUInt32LE(size, 4)
    await fs.writeFile(log, Buffer.concat([skip, data]))
    const reading = storage.locate('root', home)
    if (size === 8192) assert.equal((await reading).bytesRead, data.length + 8200)
    else await assert.rejects(reading)
  }
})
