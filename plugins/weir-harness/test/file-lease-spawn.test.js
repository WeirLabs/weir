import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import { spawnDaemon } from '../src/file-lease/spawn.js'

test('daemon startup failures stay local, including errors after detach and repeated close', async (t) => {
  const child = new EventEmitter()
  let detached = false
  child.unref = () => { detached = true }
  const spawn = t.mock.method(childProcess, 'spawn', () => { throw new Error('EACCES') })
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })
  syncBuiltinESMExports()
  assert.equal(spawnDaemon(), null)
  spawn.mock.mockImplementation(() => child)
  assert.equal(spawnDaemon(), child)
  const options = spawn.mock.calls.at(-1).arguments[2]
  assert.equal(options.detached, true)
  assert.equal(options.stdio, 'ignore')
  assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(detached, true)
  await Promise.resolve()
  child.emit('error', new Error('EAGAIN'))
  child.emit('close', -1)
  child.emit('close', -1)
  child.emit('error', new Error('late failure'))
})
