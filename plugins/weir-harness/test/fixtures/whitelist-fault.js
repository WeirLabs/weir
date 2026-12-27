// Watchdog child. Interpose only on a real whitelist-entry process in this
// disposable environment; mark actual read entry before simulating a stall.
import fs from 'node:fs'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const file = join(process.env.HOME, 'probe.json')
const marker = join(process.env.HOME, 'hit')
if (process.argv[1].endsWith('whitelist-entry.js')) {
  const original = fs.readSync
  fs.readSync = function (...args) {
    const n = original(...args)
    if (args[1].subarray(0, n).toString().includes('slow-probe')) {
      fs.writeFileSync(marker, 'read')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000)
    }
    return n
  }
  syncBuiltinESMExports()
} else if (process.argv[1].endsWith("whitelist-fault.js")) {
  const fifo = process.argv[2] === 'fifo'
  const original = cp.spawn
  let exited = false
  cp.spawn = (exe, args, options) => {
    assert.ok(args[0].endsWith('whitelist-entry.js'))
    assert.equal(args.length, 1)
    assert.deepEqual(options.env, { ELECTRON_RUN_AS_NODE: '1' })
    const child = original(exe, ['--import', import.meta.url, ...args], { ...options, env: { ...options.env, HOME: process.env.HOME } })
    child.once('exit', () => { exited = true })
    return child
  }
  syncBuiltinESMExports()
  if (fifo) cp.execFileSync('mkfifo', [file], { timeout: 1000 })
  else fs.writeFileSync(file, '{"robashAllow":["slow-probe"]}')
  const { apply } = await import('../../src/settings/index.js')
  let service, warnings = 0, beats = 0
  const off = apply({
    get() {}, on() {}, logger: { warn() { warnings++ } },
    reflect: { provide(key, value) { if (key === 'weirSettings') service = value } },
  }, { robashDefaultsPath: file, todoMaxConsecutive: 7 })
  if (!fifo) {
    while (!fs.existsSync(marker)) await delay(5)
    for (let i = 0; i < 10; i++) {
      await delay(5)
      assert.equal(service.get('robash').ready, false)
      assert.equal(service.get('todoDriver').maxConsecutive, 7)
      beats++
    }
  }
  if (fifo || process.argv[2] === 'timeout') {
    while (!service.get('robash').ready) await delay(10)
    assert.equal(service.get('robash').defaultsSource.robashAllow, 'fallback')
    assert.equal(warnings, 1)
  } else assert.equal(warnings, 0)
  const stopping = off()
  assert.equal(service.get('robash').ready, false)
  await stopping
  while (!exited) await delay(5)
  process.stdout.write(JSON.stringify({ exited, beats, warnings }))
}
