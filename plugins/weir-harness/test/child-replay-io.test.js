import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { linkSync, readFileSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createChildReplayIO } from '../src/delegate/child-replay-io.js'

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
