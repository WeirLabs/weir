import assert from 'node:assert/strict'
import { join } from 'node:path'
import { makeRunView } from '../../src/run-view.js'
import { makeVerdicts } from '../../src/run-verdict.js'
import { diagnose, timelineScenarios } from '../../src/timeline.js'
import { recordTimeline } from '../../src/timeline-trace.js'

const ctx = { IT_ROOT: import.meta.dirname }
const names = process.argv.slice(2)
const preset = process.env.TIMELINE_ONLY
const directory = process.env.WEIR_IT_RECORD
assert.ok(!directory || !preset, 'Cannot record single-preset diagnostics')
const verdicts = makeVerdicts()
for (const id of names.length ? names : timelineScenarios.map(s => s.id)) {
  const scenario = timelineScenarios.find(s => s.id === id)
  assert.ok(scenario, `Unknown matrix: ${id}`)
  const diagnostic = preset && diagnose(id, ctx, preset)
  const run = diagnostic ? diagnostic.run : scenario.run(ctx)
  console.log(run.trace)
  const view = makeRunView(run, { check: (label, ok, detail) => verdicts.check(id, label, ok, detail),
    skip: (label, detail) => verdicts.skip(id, label, detail) })
  view.requireTimeline = true
  if (diagnostic) diagnostic.assert(view)
  else scenario.assert(view)
  if (directory && verdicts.results.every(r => r.ok)) {
    assert.equal(directory, join(import.meta.dirname, '../../test/fixtures/traces'))
    recordTimeline(run, directory, scenario)
  }
}
process.exitCode = verdicts.summarize().exitCode
