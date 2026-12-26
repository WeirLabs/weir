import assert from 'node:assert/strict'
import test from 'node:test'
import { runFaultProbe } from './helpers/fault-probe.js'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { extraBinDirectories } from '../src/process/index.js'

test('a stalled nvm directory cannot stall another command or launch a late Git', async () => {
  const info = await runFaultProbe(new URL('./fixtures/process-slow-path.js', import.meta.url), { timeoutMs: 4000 })
  console.log({ heartbeats: info.heartbeats, second: info.second, ...info.result })
  assert.ok(info.secondBeforeResult && info.heartbeats > 0 && info.second.ok)
  assert.ok(info.result.maxGap < 750)
  assert.equal(info.result.helpers, 2)
  assert.equal(info.result.leaked, false)
  assert.equal(info.result.spawns, 0)
  assert.equal(info.result.timedOut, true)
  assert.equal(info.result.reaped, true)
})

test('path helpers reject unexpected fields, retain stopping slots and never signal after exit', async t => {
  const children = []
  const signals = []
  const original = cp.spawn
  t.after(() => { cp.spawn = original; syncBuiltinESMExports() })
  cp.spawn = () => {
    const pipe = () => Object.assign(new PassThrough(), { unref() {} })
    const stdin = pipe(), stdout = pipe()
    const child = Object.assign(new EventEmitter(), {
      pid: children.length + 1, stdin, stdout, stdio: [stdin, stdout, null, pipe()],
      unref() {}, kill() { signals.push(child.pid); return true },
    })
    children.push(child)
    stdin.once('data', bytes => {
      const { id } = JSON.parse(bytes)
      if (child.pid === 3) return setImmediate(() => child.emit('exit', 1))
      stdout.write(JSON.stringify({ id, ok: true, value: ['v8.9.2'], extra: true }) + '\n')
    })
    return child
  }
  syncBuiltinESMExports()
  const probe = home => extraBinDirectories({ HOME: home }, 'darwin', { timeoutMs: 1000 })
  await assert.rejects(probe('/first'), /unavailable/)
  await assert.rejects(probe('/second'), /unavailable/)
  const pending = assert.rejects(probe('/third'), /unavailable/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(children.length, 2)
  children[0].emit('exit', 1)
  await pending
  children[1].emit('exit', 1)
  assert.equal(children.length, 3)
  assert.deepEqual(signals, [1, 2])
})
