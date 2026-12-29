// From the repository root: node plugins/weir-harness/scripts/replay-taste-startup.js
// Diagnostic only: report stalls, never make a timeout the passing behavior.
import assert from 'node:assert/strict'
import { tasteRegistry } from '../test/helpers/taste-workspace-registry.js'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import cp from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { apply } from '../src/taste/broker-plugin.js'

export function replay(mode) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'taste-replay-')))
  try {
    const child = spawnSync(process.execPath, ['--unhandled-rejections=strict', import.meta.filename, mode], {
      cwd: home, encoding: 'utf8', killSignal: 'SIGKILL', timeout: 8500,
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
    workspaceRegistry: tasteRegistry(rows) }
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
  await seed.exportSyncOps({ writeFile: false })
  if (['uuid', 'duplicate'].includes(mode)) rows.shift()
  const removed = ['late', 'manual'].includes(mode) && rows.shift()
  const before = await seed.listWorkspaces()
  assert.equal(before.owners.length, 3)
  if (mode === 'bound') assert.deepEqual(before.owners.map(o => o.workspaceId), ['w0', 'w1', 'w2'])
  await dispose()
  const log = message => fs.writeSync(1, `${message}\n`)
  const fifo = join(rows.at(-1).path, '.git', 'config')
  if (['fifo', 'slow', 'denied', 'timeout'].includes(mode)) {
    // Leave a real candidate after the fast path lands.
    rows.shift()
    if (mode === 'fifo') {
      fs.unlinkSync(fifo)
      execFileSync('mkfifo', [fifo], { timeout: 1000, killSignal: 'SIGKILL' })
    }
  }
  let manual
  const trace = join(home, 'trace')
  fs.writeFileSync(trace, '')
  const records = () => fs.readFileSync(trace, 'utf8').trim().split('\n')
  const preload = fileURLToPath(new URL('../test/fixtures/taste-helper.js', import.meta.url))
  const spawn = cp.spawn
  cp.spawn = (bin, args, options) => spawn(bin, ['--import', preload, ...args], {
    ...options, env: { ...options.env, TASTE_TRACE: trace, TASTE_MODE: mode, TASTE_FAULT: fifo },
  })
  syncBuiltinESMExports()
  const broker = mount()
  const start = performance.now()
  const heartbeat = new Promise(resolve => setTimeout(() => resolve(Math.round(performance.now() - start)), 1))
  const create = () => events['agent/created']({ agent: { session: { id: 'root', header: { cwd: rows[0].path } } } })
  if (['bound', 'uuid', 'duplicate'].includes(mode)) {
    await broker.reconcileWorkspaces()
    await broker.reconcileWorkspaces()
    log(JSON.stringify({ scans: records().filter(r => r === 'scan').length, reads: records().filter(r => r === 'read').length }))
  }
  const prior = broker.readiness().matching.generation
  assert.equal(create(), undefined)
  const deadline = performance.now() + 6500
  const waitUntil = async predicate => {
    for (let i = 0; i < 1400 && performance.now() < deadline; ++i) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.fail('Preparation did not settle')
  }
  if (removed) {
    await waitUntil(() => records().includes('scan'))
    if (mode === 'manual') manual = broker.bindWorkspace({ ownerId: before.owners.find(o => !o.workspaceId).ownerId, workspaceId: 'w4' })
    else rows.push({ ...removed, id: 'replacement' })
  }
  const settled = () => broker.readiness().matching.generation > prior && ['ready', 'unavailable'].includes(broker.readiness().matching.state)
  await waitUntil(settled)
  if (mode === 'timeout') {
    assert.equal(broker.readiness().storage.state, 'ready')
    const { generation, state } = broker.readiness().matching
    assert.equal(state, 'unavailable')
    const saved = await broker.createEntry({ target: { scope: 'workspace', workspaceId: 'w1' },
      entry: { when: 'Drafting', prefer: 'Outline', over: 'Prose', because: 'Review' } })
    assert.equal(saved.ownerId, before.owners.find(owner => owner.workspaceId === 'w1').ownerId)
    const retry = { part: 'matching', generation }
    broker.retry(retry)
    broker.retry(retry)
    await waitUntil(settled)
    assert.equal(broker.readiness().matching.generation, generation + 1)
    assert.equal(broker.readiness().matching.state, 'unavailable')
  }
  if (mode === 'recover') {
    assert.equal(warnings, 1)
    const old = broker.readiness().matching.generation
    create()
    await waitUntil(() => broker.readiness().matching.generation > old && settled())
  }
  const scans = records().filter(r => r === 'scan').length
  const reads = records().filter(r => r === 'read').length
  if (['fifo', 'slow', 'late', 'manual', 'denied'].includes(mode)) assert.ok(scans && reads)
  if (mode === 'fifo') assert.ok(records().includes('fault') && !records().includes('opened-fifo'))
  if (mode === 'open' || mode === 'recover') assert.ok(records().includes('opening'))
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
    if (mode === 'denied') assert.ok(records().includes('denied'))
    const { owners } = await broker.listWorkspaces()
    assert.deepEqual(owners.map(o => o.workspaceId), [null, 'w1', 'w2'])
  } else if (!['slow', 'open', 'timeout'].includes(mode)) assert.deepEqual(await broker.listWorkspaces(), before)
  await dispose()
  const heartbeatMs = await heartbeat
  assert.ok(heartbeatMs < 300)
  log(JSON.stringify({ scans, reads, warnings, heartbeatMs, closed: true }))
}

if (import.meta.main) {
  if (process.env.TASTE_CHILD) await exercise(process.argv[2])
  else for (const mode of ['bound', 'open', 'slow', 'fifo', 'recover']) {
    if (mode !== 'fifo' || process.platform !== 'win32') console.log(mode, replay(mode))
  }
}
