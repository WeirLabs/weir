import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { startCommand } from '../src/notify/command-budget.js'

// A short-lived Node child passes stdout to another bounded fixture. No
// platform command or real kill is used, even if the assertion fails.
test('execFile overflow from an inherited pipe after exit never targets the exited child', { timeout: 5000 }, async () => {
  const writer = `setTimeout(() => process.stdout.write('x'.repeat(20000)), 200)`
  const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], { stdio: ['ignore', 1, 'ignore'] }).unref()`
  const events = []
  const released = Promise.withResolvers()
  function launch(...args) {
    const child = execFile(...args)
    child.kill = () => { events.push('kill'); return false }
    child.once('exit', code => events.push(`exit:${code}`))
    child.once('close', () => events.push('close'))
    return child
  }
  const keepAlive = setTimeout(() => released.reject(Error('missing close')), 4000)
  try {
    startCommand('delivery', launch, { file: process.execPath, args: ['-e', parent], timeout: 3000 }, undefined,
      error => events.push(error?.code), released.resolve)
    await released.promise
    assert.deepEqual(events, ['exit:0', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'close'])
  } finally {
    clearTimeout(keepAlive)
  }
})
