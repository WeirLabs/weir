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
  await t.waitFor(() => assert.ok(settings.get('robash').defaults?.robashAllow.includes('probe')))
  for (const accepts of [main, child()]) {
    for (const name of ['probe', 'row', 'extra', 'git status']) assert.equal(accepts(name), true, name)
    for (const name of ['ls', 'blocked', 'git log']) assert.equal(accepts(name), false, name)
    assert.equal(accepts('get-content', 'pwsh'), true)
    assert.equal(accepts('Get-Date', 'pwsh'), false)
    assert.equal(accepts('git log', 'pwsh'), false)
  }
})

test('activation, first explicit reload and path changes shut the gate until the new version arrives', async t => {
  const file = path(), other = path()
  write(file, 'old')
  write(other, 'third')
  const config = { robashDefaultsPath: file, robashAllow: '["extra"]' }
  const { main, settings, update } = mount(t, config)
  assert.equal(main('old'), false)
  assert.equal(main('extra'), false)
  assert.equal(main('git branch'), false)
  await t.waitFor(() => assert.ok(main('old')))
  write(file, 'new')
  update()
  assert.equal(main('old'), true)
  config.robashDefaultsReload = 1
  update()
  assert.equal(main('old'), false)
  assert.equal(main('new'), false)
  await t.waitFor(() => assert.ok(main('new')))
  config.robashDefaultsPath = other
  assert.equal(main('new'), false, 'changed ref invalidates even before notification')
  update()
  assert.equal(main('third'), false)
  await t.waitFor(() => assert.ok(main('third')))
  assert.equal(main('new'), false)
  assert.throws(() => settings.get('robash').defaults.robashAllow.push('forged'))
  assert.throws(() => settings.get('robash').allow.push('forged'))
  assert.equal(main('forged'), false)
})

// Interpose only at the OS process boundary, keeping the actual fixed entry,
// file I/O, scheduler, JSON transport and settings publication in play.
test('one in-flight read per version; a late helper response cannot publish after a switch', async t => {
  const cp = (await import('node:child_process')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const original = cp.spawn, reads = []
  const responses = []
  let release
  cp.spawn = function (exe, args, options) {
    const child = original(exe, args, options)
    if (!args[0].endsWith('whitelist-entry.js')) return child
    const write = child.stdin.write.bind(child.stdin)
    child.stdin.write = bytes => { reads.push(JSON.parse(bytes).path); return write(bytes) }
    const emit = child.stdout.emit.bind(child.stdout)
    child.stdout.emit = (event, ...data) => {
      if (event === 'data') {
        responses.push(JSON.parse(data[0]))
        if (responses.length === 1) {
          release = () => emit(event, ...data)
          return true
        }
      }
      return emit(event, ...data)
    }
    return child
  }
  syncBuiltinESMExports()
  t.after(() => { cp.spawn = original; syncBuiltinESMExports() })
  const first = path(), second = path()
  write(first, 'old')
  write(second, 'new')
  const config = { robashDefaultsPath: first }
  const { main, settings, update, warnings } = mount(t, config)
  await t.waitFor(() => assert.ok(release))
  assert.deepEqual(responses[0].tables.robashAllow, ['git', 'old'])
  config.robashAllow = '["later"]'
  for (let i = 0; i < 100; i++) {
    update()
    assert.equal(main('old'), false)
    assert.equal(main('later'), false)
    assert.equal(settings.get('todoDriver'), undefined)
  }
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.deepEqual(reads, [first])
  config.robashDefaultsPath = second
  update()
  await t.waitFor(() => assert.ok(main('new')))
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(reads, [first, second])
  assert.equal(main('old'), false)
  assert.equal(main('later'), true)
  assert.equal(main('new'), true)
  assert.deepEqual(warnings, [])
})

test('an invalid table falls back independently; valid empty tables remain empty', async t => {
  const file = path()
  writeFileSync(file, JSON.stringify({ robashAllow: ['partial'], robashGitAllow: 1, robashPwshAllow: [], robashPwshDeny: [42] }))
  const { main, settings, warnings } = mount(t, { robashDefaultsPath: file })
  await t.waitFor(() => assert.ok(main('partial')))
  const value = settings.get('robash')
  assert.deepEqual(value.defaultsSource, {
    robashAllow: 'file', robashGitAllow: 'fallback', robashDeny: 'fallback', robashPwshAllow: 'file', robashPwshDeny: 'fallback',
  })
  assert.deepEqual(value.defaults.robashGitAllow, FALLBACK_TABLES.robashGitAllow)
  assert.deepEqual(value.defaults.robashPwshAllow, [])
  assert.equal(main('ls'), false)
  assert.equal(main('Get-Content', 'pwsh'), false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /robashGitAllow.*robashDeny.*robashPwshDeny/)
  assert.ok(!warnings[0].includes(file))
})

test('missing, invalid UTF-8, malformed and oversized defaults never publish partial input or leak details', async t => {
  const file = path()
  const config = { robashDefaultsPath: file }
  const { main, settings, warnings, update } = mount(t, config)
  const contents = ['not JSON PRIVATE', '[]', 'null', '42', Buffer.from('{"robashAllow":["PRIVATE\xff"]}', 'binary'),
    JSON.stringify({ robashAllow: ['PRIVATE'] }) + ' '.repeat(256 * 1024)]
  for (let i = 0; i <= contents.length; i++) {
    if (i) {
      writeFileSync(file, contents[i - 1])
      config.robashDefaultsReload = i
      update()
    }
    await t.waitFor(() => assert.ok(main('ls')))
    assert.equal(main('PRIVATE'), false)
    assert.equal(main('rm'), false)
    const policy = settings.get('robash')
    assert.deepEqual(policy.defaults, FALLBACK_TABLES)
    assert.ok(Object.values(policy.defaultsSource).every(source => source === 'fallback'))
    assert.equal(warnings.length, i + 1)
    assert.ok(!warnings[i].includes(file))
    assert.doesNotMatch(warnings[i], /PRIVATE|SyntaxError|ENOENT/)
  }
})

test('live children need both launch and current authority; lost or disabled settings never admit a shell', async t => {
  const file = path()
  write(file, 'old', 'shared')
  const config = { robashDefaultsPath: file }
  const { main, child, update, dispose } = mount(t, config)
  const pending = child()
  await t.waitFor(() => assert.ok(main('old')))
  const first = child()
  assert.equal(first('old'), true)
  write(file, 'new', 'shared')
  config.robashDefaultsReload = 0
  update()
  assert.equal(first('old'), false)
  assert.equal(first('shared'), false)
  await t.waitFor(() => assert.ok(main('new')))
  assert.equal(pending('old'), false)
  assert.equal(first('old'), false)
  assert.equal(first('new'), false)
  assert.equal(first('shared'), true)
  assert.equal(first('shared | new'), false)
  const second = child()
  assert.equal(second('new'), true)
  config.robashDeny = '["shared"]'
  config.robashPwshDeny = '["get-content"]'
  update()
  assert.equal(first('shared'), false)
  assert.equal(first('GC', 'pwsh'), false)
  config.robashEnabled = false
  update()
  assert.equal(second('new'), false)
  assert.equal(main('unknown'), false)
  config.robashEnabled = true
  update()
  const last = child()
  assert.equal(last('new'), true)
  const done = dispose()
  assert.equal(main('new'), false)
  assert.equal(last('new'), false)
  update()
  await done
  assert.equal(last('new'), false)
})

test('an unavailable policy, missing mode provider or disposed guard never permits a stale call', async t => {
  const file = path()
  write(file, 'reader')
  const { settings } = mount(t, { robashDefaultsPath: file })
  await t.waitFor(() => assert.ok(settings.get('robash').ready))
  let service = settings, mode = true, guard
  const overlay = createSettingsOverlay({ settings: { get: key => service?.get(key) }, platform: 'darwin', config: {} })
  const off = attachWorktreeModeGuard({ tools: { guard(fn) { guard = fn; return () => {} } } }, {
    lanes: () => mode === undefined ? undefined : { modeOf: () => mode }, robash: overlay.robashNow,
  })
  const check = (name = 'bash') => guard({ name, arguments: { command: 'reader' }, agent: { session: { header: {} } } })
  assert.equal(check(), undefined)
  service = undefined
  assert.ok(check())
  assert.ok(check('write'))
  assert.equal(check('read'), undefined)
  service = settings
  mode = undefined
  assert.ok(check())
  assert.ok(check('write'))
  mode = false
  assert.equal(check(), undefined)
  mode = true
  off()
  assert.ok(check())
})

test('a retained policy cannot authorize a main guard after replacement or disposal', async t => {
  const file = path()
  write(file, 'old')
  const config = { robashDefaultsPath: file }
  const { main, settings, update, dispose } = mount(t, config)
  await t.waitFor(() => assert.ok(main('old')))
  const overlay = createSettingsOverlay({ settings, config: {}, platform: 'linux' })
  const saved = overlay.robashNow()
  const retained = settings.get('robash')
  const stale = createSettingsOverlay({ settings: { get: () => retained }, config: {}, platform: 'linux' })
  const cached = stale.robashNow()
  assert.equal(cached.enabled, true)
  let policy = saved
  let guard
  t.after(attachWorktreeModeGuard({ tools: { guard(fn) { guard = fn; return () => {} } } }, {
    lanes: () => ({ modeOf: () => true }), robash: () => policy,
  }))
  const check = () => guard({ name: 'bash', agent: { session: { header: {} } }, arguments: { command: 'old' } })
  assert.equal(check(), undefined)
  policy = cached
  assert.equal(check(), undefined)
  policy = saved
  config.robashDeny = '["old"]'
  update()
  assert.ok(check())
  assert.equal(stale.robashNow().enabled, false)
  policy = cached
  assert.ok(check(), 'a retained section cannot keep its previously resolved guard authorized')
  await dispose()
  assert.ok(check())
})

for (const mode of ['fifo', 'dispose', 'timeout']) {
  test(`real helper under watchdog: ${mode}`, { skip: mode === 'fifo' && process.platform === 'win32' }, async () => {
    const { spawnSync } = await import('node:child_process')
    const home = mkdtempSync(join(tmpdir(), 'weir-whitelist-fault-'))
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'fixtures', 'whitelist-fault.js'), mode], {
      encoding: 'utf8', timeout: mode === 'timeout' ? 9000 : 4000, killSignal: 'SIGKILL', cwd: home,
      env: { HOME: home, USERPROFILE: home, DSH_HOME: home, DSH_PROFILE_DIR: home, TMPDIR: home, TEMP: home, TMP: home },
    })
    assert.equal(result.status, 0, String(result.error ?? result.stderr))
    assert.deepEqual(JSON.parse(result.stdout), { exited: true, beats: mode === 'fifo' ? 0 : 10, warnings: mode === 'dispose' ? 0 : 1 })
  })
}
