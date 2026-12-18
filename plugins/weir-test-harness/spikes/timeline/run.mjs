// Standalone red/green probe. Each CLI boot gets an empty home, cwd and profile.
import assert from 'node:assert/strict'
import { checkMount, retryFailures, checkControls, checkSource, sourceSummary } from './check.mjs'
import { scripts, isRetry } from './script.mjs'
import { boot } from './boot.mjs'

function check(preset, name) {
  const { row } = boot(preset, name)
  const { bundles } = row
  assert.ok(row.versions.every(({ version, origin }) => version === '0.3.0-rc.2' && origin.startsWith('app.asar/')))
  assert.deepEqual(row.started, bundles)
  checkMount(row, preset)
  if (name === 'mount') {
    assert.deepEqual(row.turns, ['completed'])
    console.log(JSON.stringify({ preset, bundles, started: row.started, versions: row.versions, composed: row.composed,
      selected: row.selected, host: row.host, requests: row.requests.map(({ tools }) => ({ tools })), turns: row.turns }))
    return
  }
  if (isRetry(name)) {
    const failures = retryFailures(row)
    if (failures.length) process.exitCode = 1
    const { retry, inbox, requests, turns, quietMs } = row
    const ids = new Map(inbox.map((m, i) => [m.id, 'm' + i]))
    console.log(JSON.stringify({ name, preset, retry, inbox, requests: requests.map(r => r.users), turns, quietMs, failures },
      (key, value) => key === 'id' && ids.has(value) ? ids.get(value) : value))
    return
  }
  if (name === 'controls') {
    console.log(JSON.stringify({ name, preset, steps: row.steps, quietMs: row.quietMs, turns: row.turns }))
    checkControls(row)
    return
  }
  if (name === 'report') {
    const { reports, final } = row
    console.log(JSON.stringify({ ...sourceSummary(row), reports, error: final.values.timeline.error, meta: final.meta.timeline }))
    assert.equal(final.meta.timeline.error, false)
    assert.ok(final.values.timeline.error)
    assert.ok(reports.length && reports.every(r => r.purpose === 'timeline-report'))
    assert.equal(JSON.parse(row.results.at(-1).value.content).next, 'work')
    return
  }
  const summary = sourceSummary(row)
  try { checkSource(row) } catch (e) {
    summary.failure = e.message
    process.exitCode = 1
  }
  console.log(JSON.stringify(summary))
}
const presets = ['weir', 'weir-creative', 'mirror']
const only = process.env.TIMELINE_ONLY
assert.ok(!only || presets.includes(only), 'Invalid TIMELINE_ONLY preset')
for (const name of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(scripts)) {
  assert.ok(Object.hasOwn(scripts, name))
  for (const preset of only ? [only] : presets) check(preset, name)
}
