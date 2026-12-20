import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveDshLauncher } from '../../src/launcher.js'

import { legacy } from './check.mjs'

const here = import.meta.dirname
const root = mkdtempSync(join(here, '.run-'))
console.log(root)
const home = join(root, 'home'), cwd = join(root, 'ws')
const profile = join(home, 'profiles/weir-it')
const modules = join(profile, 'node_modules')
mkdirSync(modules, { recursive: true })
mkdirSync(cwd)
const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'weir-harness']
writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-weir-it', private: true, dsh: { profile: { bundles } } }))
const patch = ['tool-subagent', 'tool-subagent-fork', 'workflow-ptc', 'tool-workflow', 'tool-subagent-control', 'tool-subagent-list-agents', 'weir-notify'].map(id => ({ id, disabled: true }))
patch.push({ id: 'agent-default-model', config: { provider: 'mock', model: 'mock-1' } },
  { id: 'agent-preset-registry', disabled: false, config: { default: 'weir' } },
  { insert: [
    { id: 'cordis-host-runner', name: '@deepseek-ai/dsh-cordis-host-runner' },
    { id: 'it-workspace', name: '@deepseek-ai/dsh-workspace' },
    { id: 'it-uploads', name: join(here, '../../src/file-uploads-stub.js') },
    { id: 'it-controller', name: '@deepseek-ai/dsh-api-session-controller' },
    { id: 'it-standard', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: [] } },
    { id: 'it-instructions', name: join(here, 'probe.mjs') },
  ] })
writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
const launcher = resolveDshLauncher()
const [cmd, ...args] = launcher.kind === 'exec' ? [launcher.path] : [process.env.WEIR_IT_NODE ?? process.execPath, launcher.path]
symlinkSync(resolve(process.argv[2] ?? join(here, '../../../weir-harness')), join(modules, 'weir-harness'), 'dir')
mkdirSync(join(root, 'other'))
const files = [join(cwd, '.weir/modes'), join(home, 'weir/profiles/weir-it/modes')]
const fixture = `---\nid: legacy\nname: Legacy\n---\n${legacy}\n`
for (const dir of files) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'legacy.md'), fixture)
}
for (const phase of ['live', 'cold']) {
  const result = spawnSync(cmd, [...args, 'weir-it', 'Run the instructions probe.'], { cwd, encoding: 'utf8', timeout: 90000, env: {
    PATH: process.env.PATH, HOME: root, TMPDIR: root, DSH_HOME: home, DSH_AGENTS_HOME: join(root, 'agents'),
    ELECTRON_RUN_AS_NODE: '1', DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'workspace-write',
    WEIR_EDITLOCKD_SOCKET: './lease.sock', WEIR_IT_ROOT: root, IT_PHASE: phase,
  } })
  assert.equal(result.status, 0, `${phase}: ${result.error ?? result.stderr.slice(-1500)}`)
  const report = JSON.parse(readFileSync(join(root, phase + '.json')))
  assert.equal(report.version, '0.3.0-rc.4')
  for (const dir of files) assert.equal(readFileSync(join(dir, 'legacy.md'), 'utf8'), fixture)
  console.log(phase, report.version, report.steps)
}
