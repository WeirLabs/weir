import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/settings/index.js'
import { createSettingsOverlay } from '../src/delegate/settings-overlay.js'
import { FALLBACK_TABLES } from '../src/delegate/whitelist-defaults.js'
import { attachWorktreeModeGuard } from '../src/delegate/worktree-mode.js'
import { attachReadOnlyBashGuard } from '../src/delegate/robash-guard.js'

const path = () => join(mkdtempSync(join(tmpdir(), 'weir-whitelist-')), 'policy.json')
const write = (file, ...allow) => writeFileSync(file, JSON.stringify({
  robashAllow: ['git', ...allow], robashGitAllow: ['status'], robashDeny: ['blocked'],
  robashPwshAllow: ['Get-Content', 'git'], robashPwshDeny: ['iex'],
}))

// Only ask the installed callbacks to decide; never execute commands.
function mount(t, config, row = {}) {
  const handlers = {}, warnings = []
  let settings
  const logger = { warn: message => warnings.push(message) }
  const dispose = apply({
    get() {}, logger,
    reflect: { provide(name, service) { if (name === 'weirSettings') settings = service } },
    on(name, fn) { handlers[name] = fn },
  }, config)
  t.after(dispose)
  const overlay = createSettingsOverlay({ settings, config: row, platform: 'win32', logger, fallbackTables: FALLBACK_TABLES })
  const agent = { session: { header: { delegationDepth: 0 } } }
  function register(attach) {
    let decide
    const off = attach({ tools: { guard(fn) { decide = fn; return () => {} } } })
    t.after(off)
    return (command, name = 'bash') => decide({ agent, name, arguments: { command } }) === undefined
  }
  const main = register(ctx => attachWorktreeModeGuard(ctx, { lanes: () => ({ modeOf: () => true }), robash: overlay.robashNow }))
  const child = () => register(ctx => attachReadOnlyBashGuard({ ctx }, overlay.robashNow().lists))
  return { main, child, settings, warnings, dispose, update: () => handlers['loader/volatile-update']([]) }
}

test('a takeover replaces all five defaults; only explicit additions survive in both guards', async t => {
  const file = path()
  write(file, 'probe', 'blocked')
  const { main, child, settings } = mount(t, { robashDefaultsPath: file, robashAllow: '["extra"]' }, { readOnlyBash: { allow: ['row'] } })
  await t.waitFor(() => settings.get('robash').defaults?.robashAllow.includes('probe'))
  for (const accepts of [main, child()]) {
    for (const name of ['probe', 'row', 'extra', 'git status']) assert.equal(accepts(name), true, name)
    for (const name of ['ls', 'blocked', 'git log']) assert.equal(accepts(name), false, name)
    assert.equal(accepts('get-content', 'pwsh'), true)
    assert.equal(accepts('Get-Date', 'pwsh'), false)
    assert.equal(accepts('git log', 'pwsh'), false)
  }
})
