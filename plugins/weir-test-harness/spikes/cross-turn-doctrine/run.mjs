import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, realpathSync, unlinkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveDshLauncher } from '../../src/launcher.js'

const here = import.meta.dirname
const [target, old] = process.argv.slice(2)
const baseline = target === '--baseline'
const bundle = resolve((baseline ? old : target) ?? join(here, '../../../weir-harness'))
const launcher = resolveDshLauncher()
const [cmd, ...args] = launcher.kind === 'exec' ? [launcher.path] : [process.env.WEIR_IT_NODE ?? process.execPath, launcher.path]
const scratch = join(here, '.weir')
mkdirSync(scratch, { recursive: true })
const root = mkdtempSync(join(scratch, 'run-'))
console.log(root)

function boot(mode, phase, source) {
  const dir = join(root, mode), cwd = join(dir, 'ws'), home = join(dir, 'home')
  const profile = join(home, 'profiles/weir-it'), modules = join(profile, 'node_modules')
  mkdirSync(modules, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const link = join(modules, 'weir-harness')
  if (phase === 'upgrade') {
    assert.equal(realpathSync(link), realpathSync(old))
    assert.ok(lstatSync(link).isSymbolicLink())
    unlinkSync(link)
  }
  if (phase !== 'restart') symlinkSync(source, link, 'dir')
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'weir-harness']
  if (mode !== 'todo') bundles.push('@deepseek-ai/dsh-timeline')
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-weir-it', private: true, dsh: { profile: { bundles } } }))
  const patch = ['tool-subagent', 'tool-subagent-fork', 'workflow-ptc', 'tool-workflow', 'tool-subagent-control',
    'tool-subagent-list-agents', 'weir-notify'].map(id => ({ id, disabled: true }))
  if (mode === 'dual') patch.push({ id: 'timeline-experimental', config: { allowTodo: true } })
  patch.push({ id: 'agent-default-model', config: { provider: 'mock', model: 'mock-1' } },
    { id: 'agent-preset-registry', disabled: false, config: { default: 'weir' } },
    { insert: [
      { id: 'cordis-host-runner', name: '@deepseek-ai/dsh-cordis-host-runner' },
      { id: 'it-workspace', name: '@deepseek-ai/dsh-workspace' },
      { id: 'it-uploads', name: join(here, '../../src/file-uploads-stub.js') },
      { id: 'it-controller', name: '@deepseek-ai/dsh-api-session-controller' },
      { id: 'preset-plain', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'plain', plugins: [
        { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'Ordinary assistant.' } }] } },
      { id: 'it-cross-turn', name: join(here, 'probe.mjs') },
    ] })
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
  const result = spawnSync(cmd, [...args, 'weir-it', 'Run the isolated probe.'], { cwd, encoding: 'utf8', timeout: 90000, env: {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, DSH_HOME: home, DSH_AGENTS_HOME: join(dir, 'agents'),
    ELECTRON_RUN_AS_NODE: '1', DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'workspace-write',
    WEIR_EDITLOCKD_SOCKET: './lease.sock', WEIR_IT_ROOT: dir, MODE: mode, PHASE: phase, BASELINE: String(baseline), REQUIRE_CUSTOM: process.env.REQUIRE_CUSTOM,
  } })
  assert.equal(result.status, 0, `${result.error}\n${result.stdout}\n${result.stderr}`)
  const report = JSON.parse(readFileSync(join(dir, phase + '.json')))
  assert.equal(report.version, '0.3.0-rc.4')
  if (report.custom) console.log('custom:', report.custom)
  for (const preset of ['weir', 'weir-creative']) {
    const rows = report.cases[preset]
    assert.ok(rows.length >= 2)
    console.log(phase, mode, preset, rows.map(r => r.length))
    if (mode !== 'migration') {
      assert.ok(rows[0].cost)
      console.log('first request:', JSON.stringify(rows[0].cost))
    }
    if (mode === 'timeline') console.log('timeline_read:', rows.filter(r => r.read).map(r => r.read))
  }
}
for (const mode of ['timeline', 'todo', 'dual']) boot(mode, baseline ? 'baseline' : 'accept', bundle)
if (!baseline) assert.ok(old, 'Supply the old bundle directory for migration')
boot('migration', 'seed', baseline ? bundle : resolve(old))
if (baseline) boot('migration', 'restart', bundle)
else {
  boot('migration', 'upgrade', bundle)
  boot('migration', 'restart', bundle)
}
