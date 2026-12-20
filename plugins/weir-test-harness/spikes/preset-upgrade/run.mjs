import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, realpathSync, renameSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveDshLauncher } from '../../src/launcher.js'

const here = import.meta.dirname
const old = resolve(process.argv[2])
assert.equal(createHash('sha256').update(readFileSync(old)).digest('hex'), 'bdcddafc7ac77d26a879ae37e1abb8a345a469fcb412a36381a279be3c06bc5c')
const root = mkdtempSync(join(here, '.run-'))
console.log(root)
const home = join(root, 'home'), cwd = join(root, 'ws')
const profile = join(home, 'profiles/weir-it')
const modules = join(profile, 'node_modules')
mkdirSync(modules, { recursive: true })
mkdirSync(cwd)
execFileSync('tar', ['-xzf', old, '-C', root])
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
    { id: 'it-upgrade', name: join(here, 'probe.mjs') },
  ] })
writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
const launcher = resolveDshLauncher()
const [cmd, ...args] = launcher.kind === 'exec' ? [launcher.path] : [process.env.WEIR_IT_NODE ?? process.execPath, launcher.path]
function boot(phase) {
  const result = spawnSync(cmd, [...args, 'weir-it', 'Run the upgrade probe.'], { cwd, encoding: 'utf8', timeout: 90000, env: {
    PATH: process.env.PATH, HOME: root, TMPDIR: root, DSH_HOME: home, DSH_AGENTS_HOME: join(root, 'agents'),
    ELECTRON_RUN_AS_NODE: '1', DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'workspace-write',
    WEIR_EDITLOCKD_SOCKET: './lease.sock', WEIR_IT_ROOT: root, UPGRADE_PHASE: phase,
  } })
  const report = join(root, phase + '.json')
  assert.equal(result.status, phase === 'seed' ? 76 : 0, `${result.error}\n${result.stdout}\n${result.stderr}`)
  const data = JSON.parse(readFileSync(report, 'utf8'))
  assert.equal(data.version, '0.3.0-rc.4')
  assert.equal(Object.keys(data.cases).length, 6)
  console.log(phase, data.version, Object.keys(data.cases))
}
symlinkSync(join(root, 'package'), join(modules, 'weir-harness'), 'dir')
boot('seed')
if (process.argv[3] !== '--seed') {
  // Keep the bundle path stable: Skill identity includes the absolute root.
  const dir = join(root, 'package')
  assert.equal(realpathSync(dir), dir)
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'))).version, '3.1.2')
  renameSync(dir, join(root, 'baseline'))
  cpSync(resolve(process.argv[3] ?? join(here, '../../../weir-harness')), dir, {
    recursive: true, filter: path => !path.endsWith('/node_modules'),
  })
  boot('upgrade')
  boot('restart')
}
