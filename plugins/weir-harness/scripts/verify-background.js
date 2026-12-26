// Installed macOS runtime probe; uses only private, throwaway profiles.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, symlinkSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const pkg = fileURLToPath(new URL('../', import.meta.url))
const app = '/Applications/DeepSeek Harness.app/Contents'
const cli = join(app, 'Resources/runtime/cli/bin/dsh')
const electron = join(app, 'MacOS/DeepSeek Harness')
const base = realpathSync(tmpdir())
const root = mkdtempSync(join(base, 'background smoke '))
const env = { HOME: root, DSH_HOME: join(root, 'private'), TMPDIR: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }
const workspace = join(root, 'work space')
const probe = join(pkg, 'test/fixtures/background-smoke.js')
function run(bin, args, extra = {}) {
  return execFileSync(bin, args, { cwd: workspace, env: { ...env, ...extra }, timeout: 30000, killSignal: 'SIGKILL', encoding: 'utf8' })
}
try {
  mkdirSync(workspace)
  const tarball = join(root, 'candidate.tgz')
  // A disposable copy ensures prepack/build cannot mutate the source tree.
  const stage = join(root, 'package source')
  cpSync(pkg, stage, { recursive: true, filter: file => !file.endsWith('/node_modules') })
  writeFileSync(join(stage, 'pnpm-workspace.yaml'), 'packages: [.]\nautoInstallPeers: false\nignoreScripts: true\n')
  run(process.execPath, [process.argv[2], '--dir', stage, 'pack', '--out', tarball])
  for (const source of ['link', 'candidate']) {
    const home = join(root, source, 'private home')
    const profile = join(home, 'profiles/weir-bg')
    const modules = join(profile, 'node_modules')
    mkdirSync(modules, { recursive: true })
    if (source === 'link') symlinkSync(pkg, join(modules, 'weir-harness'))
    else {
      mkdirSync(join(modules, 'weir-harness'))
      run('/usr/bin/tar', ['-xf', tarball, '-C', join(modules, 'weir-harness'), '--strip-components=1'])
    }
    symlinkSync(join(pkg, '../weir-test-harness'), join(modules, 'weir-test-harness'))
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-weir-bg', private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } } }))
    writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'mock', model: 'mock-1' } },
      { insert: [{ id: 'weir-mock', name: 'weir-test-harness/mock-llm' }, { id: 'weir-bg-probe', name: probe }] },
    ]))
    for (const mode of ['node', 'electron', 'disconnect', 'headless']) {
      const marker = join(home, mode)
      const extra = { DSH_HOME: home, DSH_PROFILE_DIR: profile, WEIR_BG_MARKER: marker }
      if (mode === 'headless') run(cli, ['weir-bg', 'hello'], { ...extra, WEIR_IT_ROOT: root, WEIR_IT_TRACE: join(home, 'trace') })
      else run(mode === 'node' ? process.execPath : electron, [probe], { ...extra, ELECTRON_RUN_AS_NODE: '1', WEIR_BG_DIRECT: '1', WEIR_BG_DROP: mode === 'disconnect' ? '1' : '' })
      const { node, pids } = JSON.parse(readFileSync(marker))
      for (const pid of pids) {
        assert.ok(Number.isSafeInteger(pid) && pid > 1)
        for (let i = 0; i < 100; i++) {
          try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') break; throw error }
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        try {
          assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
        } catch (error) {
          process.kill(pid, 'SIGKILL')
          throw error
        }
      }
      console.log(source, mode, 'Node', node, 'SQLite ok, helper exited')
    }
  }
} finally {
  assert.equal(dirname(realpathSync(root)), base)
  rmSync(root, { recursive: true, force: true })
}
