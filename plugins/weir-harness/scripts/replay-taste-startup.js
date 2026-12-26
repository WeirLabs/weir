// From the repository root: node plugins/weir-harness/scripts/replay-taste-startup.js
// Diagnostic only: report stalls, never make a timeout the passing behavior.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sqlite from 'node:sqlite'
import { apply } from '../src/taste/broker-plugin.js'

export function replay(mode) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'taste-replay-')))
  try {
    const child = spawnSync(process.execPath, ['--unhandled-rejections=strict', import.meta.filename, mode], {
      cwd: home, encoding: 'utf8', killSignal: 'SIGKILL', timeout: 2500,
      env: { HOME: home, DSH_HOME: join(home, 'dsh'), PATH: process.env.PATH, TASTE_CHILD: home },
    })
    if (child.error?.code === 'ETIMEDOUT') return { timeout: true, trace: child.stdout.trim() }
    if (child.error) throw child.error
    assert.equal(child.status, 0, child.stderr)
    return child.stdout.trim()
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

async function exercise(mode) {
  const home = process.env.TASTE_CHILD
  assert.equal(process.cwd(), home)
  assert.equal(process.env.DSH_HOME, join(home, 'dsh'))
  const rows = Array.from({ length: 10 }, (_, i) => {
    const path = join(home, `repo-${i}`)
    if (mode === 'uuid' && i === 0) fs.mkdirSync(path)
    else {
      fs.mkdirSync(join(path, '.git'), { recursive: true })
      const clone = (mode === 'duplicate' && i === 1) || (['late', 'manual', 'fifo', 'denied'].includes(mode) && i === 3)
      fs.writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\n url = https://example.test/team/${clone ? 0 : i}.git\n`)
    }
    return { path, title: `Test ${i}`, id: `w${i}`, sessionIds: [] }
  })
  const services = { profileContext: { home: process.env.DSH_HOME, name: 'replay' },
    workspaceRegistry: { list: () => rows, get: id => rows.find(r => r.id === id) } }
  const events = {}
  let dispose, warnings = 0
  const mount = () => apply({ get: key => services[key], reflect: { provide() {} },
    on: (key, fn) => { events[key] = fn }, effect: setup => { dispose = setup() }, logger: { warn(...args) {
      assert.doesNotMatch(JSON.stringify(args), /private-token|example\.test|repo-9/)
      warnings++
    } } })
  const seed = mount()
  for (const row of rows.slice(0, 3)) await seed.createEntry({ target: { scope: 'workspace', workspaceId: row.id },
    entry: { when: 'Drafting', prefer: 'Plain', over: 'Jargon', because: 'Clarity', tier: 'hot' } })
  if (['uuid', 'duplicate'].includes(mode)) rows.shift()
  const removed = ['late', 'manual'].includes(mode) && rows.shift()
  const before = await seed.listWorkspaces()
  assert.equal(before.owners.length, 3)
  if (mode === 'bound') assert.deepEqual(before.owners.map(o => o.workspaceId), ['w0', 'w1', 'w2'])
  await dispose()
  const log = message => fs.writeSync(1, `${message}\n`)
  const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  if (mode === 'open' || mode === 'recover') {
    // First SQLite operation in the open path (schema version check).
    const proto = sqlite.DatabaseSync.prototype
    const original = proto.prepare
    proto.prepare = function () {
      proto.prepare = original
      log('opening')
      if (mode === 'open') wait(Infinity)
      throw new Error('simulated open failure')
    }
  }
  const fifo = join(rows.at(-1).path, '.git', 'config')
  if (['fifo', 'slow', 'denied'].includes(mode)) {
    // Leave a real candidate after the fast path lands.
    rows.shift()
    if (mode === 'fifo') {
      fs.unlinkSync(fifo)
      execFileSync('mkfifo', [fifo], { timeout: 1000, killSignal: 'SIGKILL' })
    }
  }
  let manual
  let scans = 0, reads = 0
  const { lstatSync, openSync } = fs
  let visitedFault = false, denied = false
  fs.lstatSync = (path, ...rest) => {
    if (path === fifo) visitedFault = true
    if (rows.some(r => path === join(r.path, '.git'))) {
      scans++
      if (mode === 'manual' && scans === 1) {
        manual = broker.bindWorkspace({ ownerId: before.owners.find(o => !o.workspaceId).ownerId, workspaceId: 'w4' })
      } else if (removed && scans === 1) rows.push({ ...removed, id: 'replacement' })
      if (mode === 'slow' && scans === 1) { log('slow stat'); wait(400) }
    }
    return lstatSync(path, ...rest)
  }
  fs.openSync = (path, ...rest) => {
    if (rows.some(r => String(path).startsWith(join(r.path, '.git')))) reads++
    if (path === fifo && mode === 'fifo') log('reading FIFO')
    if (path === fifo && mode === 'denied') {
      denied = true
      throw Object.assign(new Error(`private-token ${path}`), { code: 'EPERM' })
    }
    return openSync(path, ...rest)
  }
  syncBuiltinESMExports()
  const broker = mount()
  const start = performance.now()
  const heartbeat = new Promise(resolve => setTimeout(() => resolve(Math.round(performance.now() - start)), 1))
  const create = () => events['agent/created']({ agent: { session: { id: 'root', header: { cwd: rows[0].path } } } })
  if (['bound', 'uuid', 'duplicate'].includes(mode)) {
    await broker.reconcileWorkspaces()
    await broker.reconcileWorkspaces()
    log(JSON.stringify({ scans, reads }))
  }
  await create()
  if (['fifo', 'slow', 'late', 'manual', 'denied'].includes(mode)) assert.ok(visitedFault && scans && reads)
  if (mode === 'recover') await create()
  if (mode === 'manual') {
    await manual
    const { workspaces } = await broker.listWorkspaces()
    assert.equal(workspaces.find(w => w.workspaceId === 'w4').ownerId, before.owners.find(o => !o.workspaceId).ownerId)
    assert.equal(workspaces.find(w => w.workspaceId === 'w3').ownerId, null)
  } else if (mode === 'late') {
    const { workspaces } = await broker.listWorkspaces()
    assert.equal(workspaces.length, 10)
    assert.equal(workspaces.find(w => w.workspaceId === 'w3').ownerId, null)
  } else if (mode === 'fifo' || mode === 'denied') {
    if (mode === 'denied') assert.ok(denied)
    const { owners } = await broker.listWorkspaces()
    assert.deepEqual(owners.map(o => o.workspaceId), [null, 'w1', 'w2'])
  } else if (mode !== 'slow') assert.deepEqual(await broker.listWorkspaces(), before)
  await dispose()
  log(JSON.stringify({ scans, reads, warnings, heartbeatMs: await heartbeat, closed: true }))
}

if (import.meta.main) {
  if (process.env.TASTE_CHILD) await exercise(process.argv[2])
  else for (const mode of ['bound', 'open', 'slow', 'fifo', 'recover']) {
    if (mode !== 'fifo' || process.platform !== 'win32') console.log(mode, replay(mode))
  }
}
