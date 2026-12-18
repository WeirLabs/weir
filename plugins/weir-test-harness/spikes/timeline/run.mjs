// Standalone red/green probe. Each CLI boot gets an empty home, cwd and profile.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkMount, retryFailures, checkControls, checkSource, sourceSummary } from './check.mjs'

import { scripts, isRetry, hasTimeline, allowsTodo } from './script.mjs'
import { delay } from './retry.mjs'
const here = import.meta.dirname
const launcher = process.env.WEIR_IT_DSH_EXEC
assert.ok(launcher, 'Set WEIR_IT_DSH_EXEC to the installed desktop CLI')
function boot(preset, name) {
  const root = mkdtempSync(join(here, '.run-'))
  const cwd = join(root, 'ws')
  const home = join(root, 'home')
  const profile = join(home, 'profiles', 'weir-it')
  const modules = join(profile, 'node_modules')
  mkdirSync(modules, { recursive: true })
  mkdirSync(cwd)
  // Only the two local workspace links used by run.mjs; no install or registry.
  for (const pkg of ['weir-test-harness', 'weir-harness']) symlinkSync(join(here, '../../..', pkg), join(modules, pkg), 'dir')
  const mirror = preset === 'mirror'
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', mirror ? 'weir-test-harness' : 'weir-harness']
  if (hasTimeline(name)) bundles.push('@deepseek-ai/dsh-timeline')
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-weir-it', private: true, dsh: { profile: { bundles } } }))
  const disabled = mirror ? ['weir-it-mock-llm', 'weir-it-notify'] : [
    'tool-subagent', 'tool-subagent-fork', 'workflow-ptc', 'tool-workflow', 'tool-subagent-control', 'tool-subagent-list-agents', 'weir-notify',
  ]
  const patch = disabled.map(id => ({ id, disabled: true }))
  patch.push({ id: 'agent-default-model', config: { provider: 'mock', model: 'mock-1' } })
  if (!mirror) patch.push({ id: 'agent-preset-registry', disabled: false, config: { default: preset } })
  const insert = [{ id: 'timeline-it', name: join(here, 'probe.mjs') }]
  if (!mirror) insert.unshift({ id: 'cordis-host-runner', name: '@deepseek-ai/dsh-cordis-host-runner' })
  if (allowsTodo(name)) patch.push({ id: 'timeline-experimental', config: { allowTodo: true } })
  if (name === 'report') patch.push({ id: 'timeline-experimental', config: { intervalMs: 60000 } })
  if (isRetry(name)) patch.push({ id: mirror ? 'weir-it-settings' : 'weir-settings', config: { todoErrorBackoffBaseMs: delay, todoErrorBackoffCapMs: delay } })
  patch.push({ insert })
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
  const trace = join(root, 'trace.json')
  const out = spawnSync(launcher, ['weir-it', 'Run the isolated fixture.'], { cwd, timeout: 100_000, encoding: 'utf8', env: {
    PATH: process.env.PATH, DSH_TELEMETRY_DISABLED: '1', HOME: root, DSH_HOME: home, TMPDIR: root, WEIR_EDITLOCKD_SOCKET: './lease.sock',
    WEIR_IT_ROOT: root, WEIR_IT_TRACE: join(root, 'events.jsonl'), TIMELINE_TRACE: trace, TIMELINE_PRESET: preset, TIMELINE_CASE: name,
  } })
  if (out.status !== 0 || !out.stdout.includes('OWNER_DONE')) throw Error(`${root}: ${out.error ?? out.signal}\n${out.stdout}\n${out.stderr}`)
  const row = JSON.parse(readFileSync(trace, 'utf8'))
  Object.assign(row, { name, preset, bundles })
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
  for (const preset of only ? [only] : presets) boot(preset, name)
}
