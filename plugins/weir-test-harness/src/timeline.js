import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { boot } from '../spikes/timeline/boot.mjs'
import { hasTimeline } from '../spikes/timeline/script.mjs'
import { toolCallChunks } from './mock-kit.js'
import { resolveDshLauncher } from './launcher.js'
import { decode, recordsFor, lines, recordTimeline } from './timeline-trace.js'
import { verifyRoot } from './timeline-check.js'
import { dispatchCases } from '../spikes/timeline/dispatch.mjs'

const groups = {
  'timeline-plain': ['plain'],
  'timeline-sources': ['absent', 'replace', 'coexist', 'switch', 'blocked', 'stop'],
  'timeline-controls': ['controls', 'seed', 'restore'],
  'timeline-retries': ['retry', 'native', 'queued', 'cancel', 'tree429', 'pause429', 'swap', 'exhaust'],
  'timeline-coordination': ['foreground', 'background', 'continuable', 'supervised', 'lane', 'handoff', 'race', 'pauseCompact', 'partial', 'land'],
  'timeline-dispatch': dispatchCases,
}
const presets = id => id === 'timeline-plain' ? ['plain'] : ['weir', 'weir-creative', 'mirror']
// Keep expected cases independent of the scripts and boot loop.
const expectedCases = {
  'timeline-plain': 'plain',
  'timeline-sources': 'absent replace coexist switch blocked stop',
  'timeline-controls': 'controls seed restore',
  'timeline-retries': 'retry native queued cancel tree429 pause429 swap exhaust',
  'timeline-coordination': 'foreground background continuable supervised lane handoff race pauseCompact partial land',
  'timeline-dispatch': 'follow query increment command unrelated boundary restart baseline receipt',
}
function keys(id) {
  const roots = id === 'timeline-plain' ? ['plain'] : ['weir', 'weir-creative', 'mirror']
  return roots.flatMap(preset => expectedCases[id].split(' ').map(name => `${preset}/${name}`))
}

function launch(id, { IT_ROOT, node, launcher = resolveDshLauncher() }, filter) {
  const dir = mkdtempSync(resolve(IT_ROOT, `.run-${id}-`))
  const trace = join(dir, 'trace.jsonl')
  const rows = []
  const options = { launcher, node, joint: true }
  // Resolve from the installed CLI anchor, not this checkout. A broken plugin
  // boot or an incomplete positive trace is never an absence signal.
  const { versions, code } = boot('weir', 'mount', { ...options, root: join(dir, 'discovery') }).row
  const missing = versions[1].absent === 'MODULE_NOT_FOUND'
  for (const preset of presets(id)) {
    if (filter && filter !== preset) continue
    let seed
    for (const name of groups[id]) {
      if (missing && hasTimeline(name)) continue
      const root = join(dir, `${preset}-${name}`)
      const capture = boot(preset, name, name === 'restore' ? { ...options, root: seed.root, resume: seed.row.session } : { ...options, root })
      if (name === 'seed') seed = capture
      rows.push(capture.row)
    }
  }
  const records = recordsFor(id, rows)
  if (missing) records.push({ kind: 'missing-timeline', versions })
  writeFileSync(trace, lines(records))
  return { scenario: id, trace, code, stdout: '', stderr: '' }
}

export function assertMatrix(id, view, filter) {
  const { check, records } = view
  const missing = records.at(-1)?.kind === 'missing-timeline' && view.skip
  let expected = keys(id).filter(key => !filter || key.startsWith(filter + '/'))
  if (missing) {
    const [host, plugin] = records.at(-1).versions
    assert.equal(host.name, '@deepseek-ai/dsh')
    assert.deepEqual(plugin, { name: '@deepseek-ai/dsh-timeline', absent: 'MODULE_NOT_FOUND' })
    for (const key of expected) if (hasTimeline(key.split('/')[1])) view.skip(key, `${host.origin} ${host.version}: ${plugin.name} ${plugin.absent}`)
    expected = expected.filter(key => !hasTimeline(key.split('/')[1]))
    // Optional capability for the generic suite. Strict joint acceptance and
    // recording reject SKIP; replay has no skip callback at all.
    if (view.requireTimeline) check('official Timeline required for joint acceptance', false, 'No enhanced run; do not record')
  }
  let rows
  try {
    rows = decode(id, missing ? records.slice(0, -1) : records)
    assert.equal(view.code, 0)
    assert.deepEqual(rows.map(r => `${r.preset}/${r.name}`), expected)
    if (id === 'timeline-dispatch') assert.equal(new Set(rows.map(r => r.session)).size, rows.length)
  } catch (error) {
    check('complete isolated root matrix and paired requests', false, error.message)
    return
  }
  for (const [i, row] of rows.entries()) {
    const verify = (label, fn) => {
      const title = `${row.preset}/${row.name}: ${label}`
      let failure
      try { fn() } catch (error) { failure = error }
      check(title, !failure, failure?.message.slice(0, 600))
    }
    if (view.requireTimeline || !view.skip || id === 'timeline-dispatch') {
      const historical = !view.requireTimeline && id !== 'timeline-dispatch'
      const version = historical ? '0.3.0-rc.2' : '0.3.0-rc.4'
      verify(`${historical ? 'historical replay' : 'Desktop target'} ${version}`, () => {
        assert.deepEqual(row.versions, ['@deepseek-ai/dsh', '@deepseek-ai/dsh-timeline'].map(name => ({
          name, version, origin: `app.asar/dsh/node_modules/${name}/package.json`,
        })))
      })
    }
    verifyRoot(row, rows[i - 1], verify)
  }
}

export const timelineScenarios = Object.keys(groups).map(id => ({
  id, prompt: 'Run the isolated fixture.',
  decide: () => toolCallChunks('run_timeline_probe', {}),
  observe: obs => ({ sessionId: obs.sessionId }),
  run: ctx => launch(id, ctx),
  record(run, directory) { recordTimeline(run, directory, this) },
  assert: view => assertMatrix(id, view),
}))

// Single-preset diagnostics never participate in regular acceptance or recording.
export function diagnose(id, ctx, preset) {
  assert.ok(presets(id).includes(preset))
  return { run: launch(id, ctx, preset), assert: view => assertMatrix(id, view, preset) }
}
