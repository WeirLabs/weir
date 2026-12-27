import assert from 'node:assert/strict'
import test from 'node:test'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createLedger, emptyLedger } from '../src/worktree/ledger.js'

test('a ledger read never grants commit or accepts malformed replies, and never kills after exit', async t => {
  const original = cp.spawn
  t.after(() => { cp.spawn = original; syncBuiltinESMExports() })
  let reply, commits = 0, lateKills = 0
  cp.spawn = () => {
    const pipe = () => Object.assign(new PassThrough(), { unref() {} })
    const stdin = pipe(), stdout = pipe()
    let exited = false
    const child = Object.assign(new EventEmitter(), {
      stdin, stdout, stdio: [stdin, stdout, null, pipe()], pid: 100,
      kill() { if (exited) lateKills++ }, unref() {},
    })
    stdin.on('data', frame => {
      const request = JSON.parse(frame)
      if (request.commit) { commits++; return }
      setImmediate(() => {
        const result = reply(request.id)
        if (result) stdout.write(JSON.stringify(result) + '\n')
        exited = true
        child.emit('exit', 0)
        stdout.emit('error', new Error('late'))
      })
    })
    return child
  }
  syncBuiltinESMExports()
  const ledger = createLedger(process.cwd())
  const valid = id => ({ id, ok: true, value: { value: emptyLedger(), version: null } })
  reply = valid
  assert.deepEqual(await ledger.read(), emptyLedger())
  for (reply of [() => null, id => ({ id, ready: true }), id => ({ ...valid(id), extra: true }),
    id => ({ id, ok: true, value: { value: { schemaVersion: 7 }, version: null } }),
    id => ({ id, ok: false, code: 'private' })]) {
    await assert.rejects(ledger.read(), error => !error.message.includes('private'))
  }
  assert.equal(commits, 0)
  assert.equal(lateKills, 0)
})
