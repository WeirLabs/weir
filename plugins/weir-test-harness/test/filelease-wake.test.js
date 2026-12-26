import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'

test('filelease-wake times the request from target publication even with an already running broker', { timeout: 10000 }, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'wake-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\wake-${process.pid}` : join(root, 'broker.sock')
  const target = join(root, 'ws', 'lease-wake-target.txt')
  mkdirSync(join(root, 'ws'))
  for (const [key, value] of Object.entries({ WEIR_IT_ROOT: root, WEIR_EDITLOCKD_SOCKET: socket })) {
    const old = process.env[key]
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
    process.env[key] = value
  }
  const { default: scenario } = await import('../src/scenarios/filelease-wake.js')
  const operations = []
  let published, requested
  const server = createServer(peer => {
    createInterface({ input: peer }).on('line', line => {
      const { op, reqId, path } = JSON.parse(line)
      operations.push(op)
      if (op === 'hello') {
        peer.write(JSON.stringify({ reqId, ok: true, protocol: 1, startedAt: Date.now() }) + '\n')
        // The boot delay alone exceeds the entire in-turn request window.
        setTimeout(() => {
          published = Date.now()
          writeFileSync(target, 'wake delivery target\n')
        }, 3100)
      } else {
        assert.equal(path, target)
        requested = Date.now()
        // Only measure dispatch here; actual transfer is checked by the installed scenario.
        peer.write(JSON.stringify({ reqId, ok: false, error: { code: 'not-held' } }) + '\n')
      }
    })
  })
  server.listen(socket)
  await once(server, 'listening')
  t.after(() => server.close())
  const { trace } = await scenario.run({ IT_ROOT: root, spawnHeadless: async () => ({}), scenarioEnv: () => ({}) })
  const report = JSON.parse(readFileSync(trace, 'utf8'))
  assert.deepEqual(operations, ['hello', 'request'])
  assert.equal(report.bytesBeforeRequest, 'wake delivery target\n')
  assert.ok(requested - published >= 500)
  assert.ok(report.requestSentAfterAppearanceMs >= 500 && report.requestSentAfterAppearanceMs < 3000, JSON.stringify(report))
})
