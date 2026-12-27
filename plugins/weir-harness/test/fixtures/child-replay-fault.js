// Independent Host under an external watchdog. Interrupt the real private
// channel without inspecting its protocol or injecting a storage collaborator.
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createChildReplayIO } from '../../src/delegate/child-replay-io.js'

const profile = { home: process.env.DSH_HOME, name: 'test' }
const cwd = join(profile.home, 'workspace')
mkdirSync(cwd, { recursive: true })
const dir = join(profile.home, 'weir/profiles/test/delegate-children')
const file = join(dir, 'worker.json')
const receipt = {
  version: 1, parentId: 'root', childId: 'worker', lane: 'one-shot', label: 'label',
  persona: 'Private launch', target: { kind: 'category', name: 'quick' },
  toolFilter: { deny: [] }, readOnly: false, worktree: null,
}
const allowed = { isCurrent: () => true }
const children = []
const onChild = ({ process }) => children.push(process)
const io = createChildReplayIO(profile)
channel('child_process').subscribe(onChild)
try {
  if (process.argv[2] === 'slow') await slowRead()
  else await lostWrite()
  for (const child of children) {
    assert.ok(!child.spawnargs.join(' ').includes(profile.home))
    assert.ok(!child.spawnargs.join(' ').includes(receipt.persona))
  }
} finally {
  channel('child_process').unsubscribe(onChild)
  await io.close()
}

async function lostWrite() {
  const result = await io.save('worker', cwd, receipt, {
    timeoutMs: 1000,
    isCurrent() {
      if (existsSync(dir)) children[0].stdout.pause()
      return true
    },
  })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).childId, 'worker')
  assert.deepEqual(result, { ok: false, code: 'UNKNOWN' })
  await io.close()
  const next = createChildReplayIO(profile)
  try {
    assert.deepEqual(await next.save('worker', cwd, receipt, allowed), { ok: false, code: 'PENDING' })
    assert.deepEqual(await next.read('other', cwd), { ok: true, value: null })
    assert.deepEqual(await next.save('worker', cwd, receipt, allowed), { ok: false, code: 'PENDING' })
    assert.deepEqual(await next.read('worker', cwd), { ok: true, value: receipt })
    assert.deepEqual(await next.save('worker', cwd, receipt, allowed), { ok: false, code: 'CONFLICT' })
  } finally { await next.close() }
}

async function slowRead() {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const controller = new AbortController()
  const first = io.read('slow', cwd, { signal: controller.signal, timeoutMs: 1200 })
  const [child] = children
  await once(child, 'spawn')
  child.stdout.pause()
  let beats = 0
  const timer = setInterval(() => beats++, 5)
  try {
    const more = Array.from({ length: 31 }, () => io.read('slow', cwd, { timeoutMs: 1200 }))
    assert.deepEqual(await io.read('slow', cwd), { ok: false, code: 'BUSY' })
    controller.abort()
    assert.deepEqual(await first, { ok: false, code: 'CANCELLED' })
    assert.deepEqual(await io.save('worker', cwd, receipt, allowed), { ok: true, value: receipt })
    assert.deepEqual(await io.read('worker', cwd), { ok: true, value: receipt })
    assert.ok(beats > 0)
    assert.equal(child.stdout.isPaused(), true)
    assert.equal(child.killed, false)
    assert.equal(children.length, 2)
    for (const result of await Promise.all(more)) assert.deepEqual(result, { ok: false, code: 'TIMEOUT' })
    assert.equal(child.killed, true)
    assert.deepEqual(await io.read('slow', cwd), { ok: true, value: null })
  } finally { clearInterval(timer) }
  if (process.platform !== 'win32') {
    channel('child_process').unsubscribe(onChild)
    execFileSync('/usr/bin/mkfifo', [join(dir, 'fifo.json')], { timeout: 500 })
    assert.deepEqual(await io.read('fifo', cwd), { ok: false, code: 'UNAVAILABLE' })
  }
}
