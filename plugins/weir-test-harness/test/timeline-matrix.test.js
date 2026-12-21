import test from 'node:test'
import assert from 'node:assert/strict'
import { timelineScenarios, assertMatrix } from '../src/timeline.js'
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redact } from '../src/timeline-trace.js'

// Independent of the launcher and model scripts. A case removed from the live
// loop must not shrink the replay oracle with it.
test('an empty recording cannot satisfy any Timeline matrix', () => {
  assert.deepEqual(timelineScenarios.map(s => s.id), ['timeline-plain', 'timeline-sources', 'timeline-controls', 'timeline-retries', 'timeline-coordination', 'timeline-dispatch'])
  for (const scenario of timelineScenarios) {
    const failures = []
    assertMatrix(scenario.id, { records: [], code: 0, check: (label, ok) => { if (!ok) failures.push(label) } })
    assert.ok(failures.length > 0)
  }
})

const plain = new URL('./fixtures/traces/timeline-plain/trace.jsonl', import.meta.url)
test('Timeline owns recording and never replaces a fixture on failure or skip', t => {
  const temp = mkdtempDisposableSync(fileURLToPath(new URL('../spikes/timeline/.run-record-', import.meta.url)))
  t.after(() => temp.remove())
  const scenario = timelineScenarios.find(s => s.id === 'timeline-plain')
  const run = { scenario: scenario.id, trace: fileURLToPath(plain), code: 0 }
  const output = join(temp.path, scenario.id)
  assert.throws(() => scenario.record({ ...run, code: 1 }, temp.path), assert.AssertionError)
  assert.ok(!existsSync(output))
  scenario.record(run, temp.path)
  const trace = join(output, 'trace.jsonl')
  const saved = readFileSync(trace, 'utf8')
  const missing = join(temp.path, 'missing.jsonl')
  writeFileSync(missing, JSON.stringify({ kind: 'missing-timeline', versions: [{ name: '@deepseek-ai/dsh' },
    { name: '@deepseek-ai/dsh-timeline', absent: 'MODULE_NOT_FOUND' }] }))
  assert.throws(() => scenario.record({ ...run, trace: missing }, temp.path), assert.AssertionError)
  assert.equal(readFileSync(trace, 'utf8'), saved)
})
function replay(mutate) {
  const records = readFileSync(plain, 'utf8').trim().split('\n').map(JSON.parse)
  const failures = []
  mutate(records[0], records)
  assertMatrix('timeline-plain', { records, code: 0, check: (label, ok) => { if (!ok) failures.push(label) } })
  return failures
}

test('standalone non-Weir recording rejects missing calls, forged evidence and extra traffic', () => {
  assert.deepEqual(replay(() => {}), [])
  for (const mutate of [
    row => { row.composed = 'weir' },
    row => { row.results[1].error = true },
    row => { row.results[1].value.receipt.tree = 'wrong' },
    row => { row.results[1].cut.meta.timeline.seq-- },
    row => { row.events.find(e => e.type === 'tool/result').callId = 'wrong' },
    row => { row.events.push({ type: 'weir/forbidden' }) },
    row => { row.inbox[0].id = 'rewritten' },
    row => { row.quietMs = 0 },
    row => { row.notifications.push(row.notifications[0]) },
    row => { row.reports.push({ purpose: 'judge' }) },
    (_, records) => { records[1].tools.push('stop_continuation') },
    (_, records) => { records.splice(1, 2) },
  ]) assert.ok(replay(mutate).length > 0, String(mutate))
})

test('missing official package is evidenced and live-only, never a green replay', () => {
  const missing = { kind: 'missing-timeline', versions: [{ name: '@deepseek-ai/dsh', origin: 'app.asar', version: '0.3.0-rc.2' },
    { name: '@deepseek-ai/dsh-timeline', absent: 'MODULE_NOT_FOUND' }] }
  const skips = [], failures = []
  const view = { records: [missing], code: 0, check: (label, ok) => { if (!ok) failures.push(label) } }
  assertMatrix('timeline-sources', { ...view, requireTimeline: true, skip: label => skips.push(label) })
  assert.equal(skips.length, 15)
  assert.ok(!skips.some(label => label.includes('absent')))
  assert.equal(failures.length, 2) // incomplete enhanced acceptance + absent controls not run
  assertMatrix('timeline-plain', view)
  assert.equal(failures.length, 3)
})

test('redaction preserves identity joins and rejects path leakage', () => {
  const id = '4e50c700-3749-4b78-8575-24de62129b00'
  const [row] = redact([{ session: id, parent: id, text: `child of ${id}`, other: 'tree-abcdef1234567890' }])
  assert.notEqual(row.session, id)
  assert.equal(row.session, row.parent)
  assert.equal(row.text, `child of ${row.session}`)
  assert.notEqual(row.session, row.other)
  assert.throws(() => redact([{ text: '/Users/fixture/private' }]))
})

import { boot, cliCommand } from '../spikes/timeline/boot.mjs'
import { captureDelivery } from '../spikes/timeline/windows-notify.mjs'

test('Node CLI receives headless mode and isolated directories, not parent secrets', t => {
  const temp = mkdtempDisposableSync(fileURLToPath(new URL('../spikes/timeline/.run-node-', import.meta.url)))
  t.after(() => temp.remove())
  const root = temp.path
  const path = join(root, 'mock cli.cjs')
  writeFileSync(path, `
    const env = process.env
    const dirs = ['HOME', 'TMPDIR', 'WEIR_IT_ROOT']
    if (process.platform === 'win32') dirs.push('USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP')
    require('node:fs').writeFileSync(env.TIMELINE_TRACE, JSON.stringify({
      mode: env.ELECTRON_RUN_AS_NODE, leaked: 'WEIR_TEST_PRIVATE' in env, profile: process.argv[2],
      isolated: dirs.every(key => env[key] === env.WEIR_IT_ROOT), home: env.DSH_HOME,
    }))
    console.log('OWNER_DONE')
  `)
  process.env.WEIR_TEST_PRIVATE = 'sentinel'
  t.after(() => { delete process.env.WEIR_TEST_PRIVATE })
  const { row } = boot('plain', 'plain', { root, launcher: { kind: 'node', path }, node: process.execPath })
  assert.equal(row.mode, '1')
  assert.equal(row.leaked, false)
  assert.equal(row.profile, 'weir-it')
  assert.ok(row.isolated)
  assert.equal(row.home, join(root, 'home'))
})
test('Timeline CLI preserves launcher kind and explicit node path', () => {
  assert.deepEqual(cliCommand({ kind: 'node', path: 'C:/DSH/lib/bin.js' }, 'C:/Node/node.exe'), ['C:/Node/node.exe', 'C:/DSH/lib/bin.js'])
  assert.deepEqual(cliCommand({ kind: 'exec', path: '/Desktop CLI/bin/dsh' }), ['/Desktop CLI/bin/dsh'])
})

test('Windows captures the OS delivery command without invoking PowerShell', () => {
  const records = []
  captureDelivery(row => records.push(row)).send({ title: 'Task finished', body: 'private' }, { sound: false })
  assert.equal(records.length, 1)
  assert.equal(records[0].file, 'powershell.exe')
  assert.equal(records[0].title, 'Task finished')
  assert.ok(!JSON.stringify(records).includes('private'))
})

test('strict live requires both Desktop RC4 manifests; historical replay remains pinned to RC2', () => {
  const records = readFileSync(plain, 'utf8').trim().split('\n').map(JSON.parse)
  const failures = requireTimeline => {
    const failed = []
    assertMatrix('timeline-plain', { records, code: 0, requireTimeline, check: (label, ok) => { if (!ok) failed.push(label) } })
    return failed
  }
  assert.deepEqual(failures(false), [])
  assert.equal(failures(true).length, 1)
  for (const pkg of records[0].versions) pkg.version = '0.3.0-rc.4'
  assert.deepEqual(failures(true), [])
  assert.equal(failures(false).length, 1)
  records[0].versions[1].origin = 'node_modules/@deepseek-ai/dsh-timeline/package.json'
  assert.ok(failures(true).length)
  records[0].versions.pop()
  assert.ok(failures(true).length)
})
