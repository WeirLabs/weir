import { test } from 'node:test'
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { findProjectRoot } from '../src/capabilities/skill-inventory.js'

test('paused project helper times out, exits and leaves capacity for a fresh read', { skip: process.platform === 'win32', timeout: 4500 }, async t => {
  const launches = channel('child_process')
  let exited
  const pause = ({ process: child }) => child.once('spawn', () => {
    if (exited || !child.spawnargs.some(arg => arg.endsWith('skill-source-entry.js'))) return
    exited = once(child, 'exit')
    child.ref()
    child.kill('SIGSTOP')
  })
  launches.subscribe(pause)
  t.after(() => launches.unsubscribe(pause))
  await assert.rejects(findProjectRoot(tmpdir(), { timeoutMs: 500 }), error => error.cause.code === 'TIMEOUT')
  assert.ok(exited)
  assert.deepEqual(await exited, [null, 'SIGKILL'])
  assert.equal(await findProjectRoot(tmpdir()), tmpdir())
})
