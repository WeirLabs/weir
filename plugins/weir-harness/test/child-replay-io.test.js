import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { linkSync, readFileSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createChildReplayIO } from '../src/delegate/child-replay-io.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

function setup(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'private child ')))
  const profile = { home, name: 'fixture' }
  const cwd = join(home, 'workspace')
  mkdirSync(cwd)
  const dir = join(home, 'weir/profiles/fixture/delegate-children')
  const file = join(dir, 'child.json')
  const io = createChildReplayIO(profile)
  t.after(async () => {
    await io.close()
    assert.equal(dirname(realpathSync(home)), realpathSync(tmpdir()))
    rmSync(home, { recursive: true })
  })
  return { profile, cwd, dir, file, io }
}

const receipt = {
  version: 1, parentId: 'parent', childId: 'child', lane: 'supervised', label: 'private',
  persona: 'Original role', target: { kind: 'category', name: 'quick' },
  toolFilter: { deny: ['send_message'] }, readOnly: false, worktree: null,
}

test('cold read distinguishes a missing launch from the original private v1 receipt', async t => {
  const { io, cwd, dir, file } = setup(t)
  assert.deepEqual(await io.read('child', cwd), { ok: true, value: null })
  assert.equal(existsSync(dir), false)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(receipt), { mode: 0o600 })
  assert.deepEqual(await io.read('child', cwd), { ok: true, value: receipt })
})

test('corrupt, oversized or incomplete v1 evidence never means absent or usable', async t => {
  const { io, cwd, dir, file } = setup(t)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const invalid = [
    'null', '{', Buffer.from([0xff]), JSON.stringify(receipt).replace('"version":1', '"version":2,"version":1'),
    ...[{ version: 2 }, { parentId: '' }, { childId: 'other' }, { worktree: {} }, { timeline: { tree: 't', tasks: [] } },
      { tasteSliceId: 'other' }, { shellCeiling: {} }, { toolFilter: {} }, { target: null }, { readOnly: true },
      { persona: 'x'.repeat(512 * 1024) }].map(change => JSON.stringify({ ...receipt, ...change })),
  ]
  for (const data of invalid) {
    writeFileSync(file, data, { mode: 0o600 })
    assert.deepEqual(await io.read('child', cwd), { ok: false, code: 'UNAVAILABLE' })
  }
})

test('only a private regular file outside the workspace proves a launch', { skip: process.platform === 'win32' }, async t => {
  const { io, cwd, dir, file, profile } = setup(t)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(receipt), { mode: 0o600 })
  const unavailable = { ok: false, code: 'UNAVAILABLE' }
  assert.deepEqual(await io.read('child', profile.home), unavailable)
  const alias = join(cwd, 'alias')
  symlinkSync(profile.home, alias)
  assert.deepEqual(await io.read('child', alias), unavailable)
  assert.deepEqual(await io.read('child', join(cwd, 'gone')), { ok: true, value: receipt })
  linkSync(file, join(cwd, 'linked'))
  assert.deepEqual(await io.read('child', cwd), unavailable)
  symlinkSync(join(cwd, 'missing'), join(dir, 'dangling.json'))
  assert.deepEqual(await io.read('dangling', cwd), unavailable)
  writeFileSync(join(dir, 'public.json'), JSON.stringify({ ...receipt, childId: 'public' }), { mode: 0o644 })
  assert.deepEqual(await io.read('public', cwd), unavailable)
  const other = setup(t)
  symlinkSync(cwd, join(other.profile.home, 'weir'))
  assert.deepEqual(await other.io.read('child', other.cwd), unavailable)
  assert.deepEqual(await io.read('../child', cwd), { ok: false, code: 'INVALID' })
})

const allowed = { isCurrent: () => true }

test('exclusive publication confirms exactly the reserved launch across remount', async t => {
  const { io, cwd, profile, file } = setup(t)
  const original = {
    ...receipt, readOnly: true, target: { kind: 'agent', name: 'finder' },
    toolFilter: { allow: ['read', 'bash'] }, shellCeiling: { allow: ['ls'], deny: ['rm'], gitAllow: ['log'] },
    timeline: { tree: 'original', tasks: ['leaf'] }, tasteSliceId: 'child',
    worktree: { laneId: 'a', lanePath: cwd, readOnly: true, scope: ['src/**'] },
  }
  const input = structuredClone(original)
  const saving = io.save('child', cwd, input, allowed)
  input.shellCeiling.allow.push('changed')
  assert.deepEqual(await saving, { ok: true, value: original })
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(original))
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  await io.close()
  const next = createChildReplayIO(profile)
  try {
    assert.deepEqual(await next.save('child', cwd, receipt, allowed), { ok: false, code: 'CONFLICT' })
    assert.deepEqual(await next.read('child', cwd), { ok: true, value: original })
  } finally { await next.close() }
})

test('revocation after directory preparation vetoes the irreversible handoff', async t => {
  const { io, cwd, dir, file } = setup(t)
  const save = isCurrent => io.save('child', cwd, receipt, { isCurrent })
  const denied = { ok: false, code: 'DENIED' }
  assert.deepEqual(await save(() => !existsSync(dir)), denied)
  assert.equal(existsSync(dir), true)
  assert.deepEqual(await save(undefined), denied)
  assert.deepEqual(await save(() => { throw new Error('private reason') }), denied)
  assert.deepEqual(await save(async () => true), denied)
  assert.deepEqual(await save(async () => { throw new Error('private reason') }), denied)
  assert.equal(existsSync(file), false)
  assert.deepEqual(await io.read('child', cwd), { ok: true, value: null })
})

test('abort, closure and total deadline still win inside the last authority check', async t => {
  for (const code of ['CANCELLED', 'CLOSED', 'TIMEOUT']) {
    const { io, cwd, dir, file } = setup(t)
    const controller = new AbortController()
    let prepared = false
    const result = await io.save('child', cwd, receipt, {
      signal: controller.signal, timeoutMs: 800,
      isCurrent() {
        if (existsSync(dir)) {
          prepared = true
          if (code === 'CANCELLED') controller.abort()
          if (code === 'CLOSED') void io.close()
          if (code === 'TIMEOUT') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 850)
        }
        return true
      },
    })
    assert.equal(prepared, true)
    assert.deepEqual(result, { ok: false, code })
    assert.equal(existsSync(file), false)
    assert.equal(io.close(), io.close())
    assert.deepEqual(await io.read('child', cwd), { ok: false, code: 'CLOSED' })
  }
})

async function external(t, mode) {
  const { profile: { home } } = setup(t)
  const fixture = fileURLToPath(new URL('./fixtures/child-replay-fault.js', import.meta.url))
  return promisify(execFile)(process.execPath, ['--unhandled-rejections=strict', fixture, mode], {
    cwd: home, timeout: 4500, killSignal: 'SIGKILL', maxBuffer: 16384,
    env: { HOME: home, DSH_HOME: home, DSH_PROFILE_DIR: home, TMPDIR: home,
      DSH_AGENTS_HOME: join(home, 'agents'), WEIR_EDITLOCKD_SOCKET: join(home, 'l.sock') },
  })
}

test('lost acknowledgement freezes that child across mounts until authoritative readback', async t => {
  await external(t, 'lost')
})

test('one unresponsive child read shares bounded subscriptions while another session progresses', async t => {
  const { stdout, stderr } = await external(t, 'slow')
  assert.equal(stdout + stderr, '')
})

test('bound the entire queued launch payload before touching hidden or oversized data', async t => {
  const { io, cwd, file } = setup(t)
  const invalid = { ok: false, code: 'INVALID' }
  let touched = false
  const deny = ['send_message']
  Object.defineProperty(deny, 0, { get() { touched = true; return 'write' } })
  assert.deepEqual(await io.save('child', cwd, { ...receipt, toolFilter: { deny } }, allowed), invalid)
  assert.equal(touched, false)
  assert.deepEqual(await io.save('child', cwd, { ...receipt, persona: '字'.repeat(200000) }, allowed), invalid)
  assert.deepEqual(await io.save('child', cwd, { ...receipt, toolFilter: { deny: Array(10) } }, allowed), invalid)
  assert.equal(existsSync(file), false)
  const writes = Array.from({ length: 9 }, (_, n) => {
    const childId = `child-${n}`
    return io.save(childId, cwd, { ...receipt, childId, persona: 'x'.repeat(480000) }, allowed)
  })
  assert.equal((await writes[8]).code, 'BUSY')
  await io.close()
  for (const result of await Promise.all(writes.slice(0, 8))) assert.equal(result.code, 'CLOSED')
})

test('rejects non-data child identities before serializing a private receipt', async t => {
  const { io, cwd, dir } = setup(t)
  let touched = false
  const childId = { toJSON() { touched = true; return 'child' } }
  assert.deepEqual(await io.save(childId, cwd, { ...receipt, childId }, allowed), { ok: false, code: 'INVALID' })
  assert.equal(touched, false)
  assert.equal(existsSync(dir), false)
})

test('a displaced authority cannot receive a write or turn a failed read into absence', { skip: process.platform === 'win32' }, async t => {
  const { io, cwd, profile, file } = setup(t)
  const redirect = join(profile.home, 'weir')
  symlinkSync(cwd, redirect)
  assert.deepEqual(await io.save('child', cwd, receipt, allowed), { ok: false, code: 'UNAVAILABLE' })
  assert.equal(existsSync(join(cwd, 'profiles')), false)
  assert.equal(existsSync(file), false)
  const { io: fresh, dir, cwd: elsewhere } = setup(t)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  mkdirSync(join(dir, 'child.json'))
  assert.deepEqual(await fresh.read('child', elsewhere), { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual(await fresh.save('child', elsewhere, receipt, allowed), { ok: false, code: 'UNAVAILABLE' })
})

test('queued writes lose authority before any profile preparation', async t => {
  const { io, dir, cwd } = setup(t)
  const reads = [io.read('a', cwd), io.read('b', cwd)]
  let live = true
  const queued = io.save('child', cwd, receipt, { isCurrent: () => live })
  live = false
  assert.deepEqual(await queued, { ok: false, code: 'DENIED' })
  assert.equal(existsSync(dir), false)
  for (const result of await Promise.all(reads)) assert.deepEqual(result, { ok: true, value: null })
})
