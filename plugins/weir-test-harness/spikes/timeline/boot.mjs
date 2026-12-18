// Standalone red/green probe. Each CLI boot gets an empty home, cwd and profile.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveDshLauncher } from '../../src/launcher.js'
import { isRetry, hasTimeline, allowsTodo, notifyCase } from './script.mjs'
import { ensureWorkspaceHead } from '../../src/git-repo.js'
import { delay } from './retry.mjs'
const here = import.meta.dirname
const windows = process.platform === 'win32'
export function cliCommand(launcher, node = process.env.WEIR_IT_NODE ?? process.execPath) {
  return launcher.kind === 'exec' ? [launcher.path] : [node, launcher.path]
}
export function boot(preset, name, { launcher = resolveDshLauncher(), node, root = mkdtempSync(join(here, '.run-')), resume, joint = false, select } = {}) {
  const cwd = join(root, 'ws')
  const home = join(root, 'home')
  const profile = join(home, 'profiles', 'weir-it')
  const modules = join(profile, 'node_modules')
  if (!resume) {
    mkdirSync(modules, { recursive: true })
    mkdirSync(cwd)
    // Only the two local workspace links used by run.mjs; no install or registry.
    for (const pkg of ['weir-test-harness', 'weir-harness']) symlinkSync(join(here, '../../..', pkg), join(modules, pkg), windows ? 'junction' : 'dir')
    if (['lane', 'land'].includes(name)) ensureWorkspaceHead(cwd)
  }
  const mirror = preset === 'mirror'
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', mirror ? 'weir-test-harness' : 'weir-harness']
  if (hasTimeline(name)) bundles.push('@deepseek-ai/dsh-timeline')
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-weir-it', private: true, dsh: { profile: { bundles } } }))
  const disabled = mirror ? ['weir-it-mock-llm', 'weir-it-notify'] : [
    'tool-subagent', 'tool-subagent-fork', 'workflow-ptc', 'tool-workflow', 'tool-subagent-control', 'tool-subagent-list-agents', 'weir-notify',
  ]
  const notify = joint && !mirror && notifyCase(name)
  const patch = disabled.filter(id => !(notify && !windows && id === 'weir-notify')).map(id => ({ id, disabled: true }))
  // Desktop disables the base job listener; otherwise both it and the preset
  // publish job completion and the host leaks full output.
  if (joint && !mirror && preset !== 'plain') patch.push({ id: 'tool-jobs', disabled: true })
  const timing = { settleMs: 120, childSettleMs: 120, coalesceMs: 0 }
  if (notify && !windows) {
    assert.ok(['darwin', 'linux'].includes(process.platform), 'Notification command capture requires POSIX')
    // Stub only the last OS hop. Store the title, never the session label or body.
    const stub = `#!/bin/sh
exec "$NOTIFY_NODE" -e 'require("node:fs").appendFileSync(process.env.NOTIFY_LOG, JSON.stringify({ time: Date.now(), title: process.argv.at(-2) })+"\\n")' -- "$@"
`
    for (const command of ['osascript', 'notify-send']) writeFileSync(join(root, command), stub, { mode: 0o755 })
    patch.push({ id: 'weir-notify', config: timing })
  }
  patch.push({ id: 'agent-default-model', config: { provider: 'mock', model: 'mock-1' } })
  if (!mirror) patch.push({ id: 'agent-preset-registry', disabled: false, config: { default: preset } })
  const insert = [{ id: 'timeline-it', name: join(here, 'probe.mjs') }]
  if (notify && windows) insert.push({ id: 'timeline-notify', name: join(here, 'windows-notify.mjs'), config: timing })
  if (!mirror) insert.unshift({ id: 'cordis-host-runner', name: '@deepseek-ai/dsh-cordis-host-runner' })
  if (allowsTodo(name)) patch.push({ id: 'timeline-experimental', config: { allowTodo: true } })
  if (name === 'report') patch.push({ id: 'timeline-experimental', config: { intervalMs: 60000 } })
  if (preset === 'plain' || select === 'plain') insert.push({ id: 'preset-plain', name: '@deepseek-ai/dsh-agent-preset',
    config: { id: 'plain', plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'Ordinary assistant.' } }] } })
  if (name === 'restore' && !mirror) insert.push(
    { id: 'it-workspace', name: '@deepseek-ai/dsh-workspace' },
    { id: 'it-uploads', name: join(here, '../../src/file-uploads-stub.js') },
    { id: 'it-controller', name: '@deepseek-ai/dsh-api-session-controller' })
  if (isRetry(name) || joint) patch.push({ id: mirror ? 'weir-it-settings' : 'weir-settings', config: {
    ...(name === 'land' && { worktreeAutoApprove: 'manual' }),
    todoErrorBackoffBaseMs: delay, todoErrorBackoffCapMs: delay,
    ...(joint && { intentGateClassifier: 'regex', notifyMinTurnSeconds: 0, notifySound: false,
      supervisionInitialBackoffMs: 900, supervisionMaxBackoffMs: 900, todoErrorRetryMax: 1 }),
  } })
  patch.push({ insert })
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
  const trace = join(root, resume ? 'restore.json' : 'trace.json')
  const log = join(root, 'notifications.jsonl')
  if (notify) writeFileSync(log, '')
  const [command, ...args] = cliCommand(launcher, node)
  const out = spawnSync(command, [...args, 'weir-it', 'Run the isolated fixture.'], { cwd, timeout: 100_000, encoding: 'utf8', env: {
    // WEIR_IT_NODE may be the Desktop executable. Never start its GUI.
    ...(launcher.kind === 'node' && { ELECTRON_RUN_AS_NODE: '1' }),
    PATH: process.env.PATH, DSH_TELEMETRY_DISABLED: '1', HOME: root, DSH_HOME: home, TMPDIR: root,
    WEIR_EDITLOCKD_SOCKET: windows ? `\\\\.\\pipe\\weir-timeline-${randomUUID()}` : './lease.sock',
    ...(windows && { USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
      SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT }),
    WEIR_IT_ROOT: root, WEIR_IT_TRACE: join(root, 'events.jsonl'), TIMELINE_TRACE: trace, TIMELINE_PRESET: preset, TIMELINE_CASE: name,
    ...(select && { TIMELINE_SELECT: select }),
    ...(notify && { NOTIFY_LOG: log }),
    ...(notify && !windows && { PATH: `${root}:${process.env.PATH}`, NOTIFY_NODE: process.execPath }),
    ...(joint && { TIMELINE_JOINT: '1' }), ...(resume && { TIMELINE_RESUME: resume, WEIR_IT_BLACKBOARD_FORK: '1' }),
  } })
  if (out.status !== 0 || !out.stdout.includes('OWNER_DONE')) throw Error(`${root}: ${out.error ?? out.signal}\n${out.stdout}\n${out.stderr}`)
  const row = JSON.parse(readFileSync(trace, 'utf8'))
  Object.assign(row, { name, preset, bundles, code: out.status })
  if (notify) row.notifications = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    .filter(n => n.time <= row.closed).map(n => ({ title: n.title, at: n.time - row.startedAt }))
  if (name === 'lane') {
    const { lanes } = JSON.parse(readFileSync(join(cwd, '.weir/worktrees/lanes.json'), 'utf8'))
    row.lanes = lanes.map(({ id, ownerSession, boundChild, state }) => ({ id, ownerSession, boundChild, state }))
  }
  return { root, row }
}
