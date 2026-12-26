import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import scenario from '../src/scenarios/notify-worktree.js'

test('worktree notification replay rejects duplicate deliveries even with correct title and body', { skip: process.platform === 'win32' }, () => {
  const ws = mkdtempSync(join(tmpdir(), 'notify-replay-'))
  const argv = readFileSync(new URL('./fixtures/traces/notify-worktree/ws/notify-delivery.log', import.meta.url), 'utf8')
  function failures(count) {
    writeFileSync(join(ws, 'notify-delivery.log'), argv.repeat(count))
    const failed = []
    scenario.assert({ ws, records: [], requests: [], stdout: '', stderr: '', code: 0,
      check(label, ok) { if (!ok) failed.push(label) },
    })
    return failed
  }
  const control = failures(1)
  assert.ok(failures(2).some(label => !control.includes(label)))
})
