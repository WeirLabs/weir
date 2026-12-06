// Desktop rc.5 fixture, adapted from phase3-gui.mjs. Its wrapper cannot be reused as-is:
// it creates a Git repo, fixes the product link to this lane, and discards the profile on restart.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { connectCdp, waitFor } from './cdp.mjs'
import { blockText, textChunks } from '../../src/mock-kit.js'

// Only the response is scripted. The real Desktop Host assembles this request.
export const name = 'taste-portable-request-probe'
export const inject = ['llm']
export function apply(ctx) {
  const provider = 'taste-portable-probe'
  const model = { provider, id: 'probe', name: 'Taste Request Probe', inputModalities: ['text'], context: { contextWindow: 128000 } }
  const stream = async function* (options) {
    if (options.purpose === 'session-title') return yield* textChunks('Portable Taste probe')
    const marker = blockText(options.messages.findLast(m => m.source?.kind === 'user' && m.role === 'user'))
    if (options.system?.includes('You classify a user prompt')) return yield* textChunks('none')
    if (options.system?.startsWith('Taste extraction contract')) return yield* textChunks('{"actions":[{"action":"noop"}]}')
    if (!/^PORTABLE_TASTE [A-Za-z0-9 -]+$/.test(marker)) throw new Error('Unexpected portable Taste probe request')
    const system = [options.system, ...options.messages.filter(m => m.role === 'system').map(blockText)].filter(Boolean).join('\n')
    appendFileSync(process.env.WEIR_IT_TRACE, JSON.stringify({ marker, sessionId: options.sessionId, purpose: options.purpose ?? 'main', system }) + '\n', { mode: 0o600 })
    yield* textChunks(`Observed request: ${marker}`)
  }
  ctx.llm.registerAdapter([provider], {
    providerInfo: id => ({ id, name: model.name }),
    listModels: async () => [model], resolveModel: async () => model,
    providerRetryPolicy: () => undefined, imageRequestPricing: () => undefined,
    prepareCall: async () => ({ config: { provider, model: model.id }, model,
      retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, jitterRatio: 0 }, adapterDefaults: {}, stream }), stream,
  })
}

export const lane = realpathSync(fileURLToPath(new URL('../../../..', import.meta.url)))
const contents = '/Applications/DeepSeek Harness.app/Contents'
const binary = join(contents, 'MacOS/DeepSeek Harness')
const pnpm = join(contents, 'Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs')
const sandbox = '/usr/bin/sandbox-exec'
export const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
export const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

export function newRun() {
  assert.equal(process.platform, 'darwin', 'Use the installed macOS Desktop and bundled Node 24')
  const weir = join(lane, '.weir')
  mkdirSync(weir, { mode: 0o700, recursive: true })
  assert.equal(realpathSync(weir), weir, 'Scratch must be lane-local')
  const scratch = join(weir, 'taste-portable-desktop')
  mkdirSync(scratch, { mode: 0o700, recursive: true })
  assert.equal(realpathSync(scratch), scratch, 'Scratch must not redirect outside the lane')
  return mkdtempSync(join(scratch, 'run-'))
}

export function product(checkout) {
  const root = realpathSync(checkout)
  const bundle = realpathSync(join(root, 'plugins/weir-harness'))
  assert.equal(bundle, join(root, 'plugins/weir-harness'), 'Product link must come from the supplied checkout')
  assert.equal(readJson(join(bundle, 'package.json')).name, 'weir-harness')
  // git archive writes the source commit into its pax header, but that header
  // is not extracted. Accept the explicit archive label written by the setup command.
  const archive = join(root, '.taste-archive-commit');
  const git = args => execFileSync('/usr/bin/git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8' }).trim();
  if (existsSync(archive)) {
    const commit = readFileSync(archive, 'utf8').trim();
    assert(/^[0-9a-f]{40}$/.test(commit) && !existsSync(join(root, '.git')), 'Invalid archived fixture checkout');
    return { root, bundle, commit, status: 'archived fixture' };
  }
  assert.equal(git(['rev-parse', '--show-toplevel']), root, 'Checkout must be a Git root or labeled archive');
  return { root, bundle, commit: git(['rev-parse', 'HEAD']), status: git(['status', '--porcelain', '--', 'plugins/weir-harness']) };
}

export function prepareProfile(run, name, titles, build, locale) {
  const root = join(run, name)
  const home = join(root, 'home')
  const profile = join(home, 'profiles/desktop')
  const userData = join(root, 'electron-data')
  const workspaceStore = join(home, 'storages/workspace.json')
  const trace = join(root, 'model-requests.jsonl')
  const db = join(home, 'weir/profiles/desktop/taste/taste.db')
  const downloads = join(root, 'downloads')
  const workspaces = titles.map(title => ({ id: randomUUID(), title, path: join(root, 'folders', title) }))
  for (const dir of [profile, userData, dirname(workspaceStore), downloads, join(root, 'tmp'), ...workspaces.map(w => w.path)]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const stamp = new Date().toISOString()
  writeJson(workspaceStore, { unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: workspaces.map(w => w.id), defaultWorkspaceId: workspaces[0].id },
    tables: { workspaces: Object.fromEntries(workspaces.map(({ id, ...w }) => [id, { ...w, sessionIds: [], createdAt: stamp, updatedAt: stamp }])) } })

  writeFileSync(join(profile, 'request-probe.mjs'), `export { name, inject, apply } from ${JSON.stringify(import.meta.url)}\n`)
  writeJson(join(profile, 'package.json'), { name: 'dsh-profile-taste-portable', private: true,
    dependencies: { 'weir-harness': `link:${build.bundle}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'weir-harness'] } } })
  // Only the provider response is scripted; the trace observes the real Host's rendered request.
  writeJson(join(profile, 'cordis.patch.yml'), [
    { id: 'locale', config: { preference: locale } },
    { id: 'agent-default-model', config: { provider: 'taste-portable-probe', model: 'probe' } },
    { id: 'agent-preset-registry', config: { default: 'weir' } },
    { insert: [{ id: 'taste-portable-request-probe', name: './request-probe.mjs' }] },
  ])
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: locale === 'en' ? 'en_US.UTF-8' : 'zh_CN.UTF-8',
    HOME: home, DSH_HOME: home, DSH_AGENTS_HOME: join(root, 'agents-home'), TMPDIR: join(root, 'tmp'),
    WEIR_IT_TRACE: trace }
  execFileSync(process.execPath, [pnpm, 'install', '--dir', profile, '--offline', '--ignore-scripts', '--reporter', 'silent'],
    { cwd: lane, env, timeout: 30_000, stdio: 'inherit' })
  assert.equal(realpathSync(join(profile, 'node_modules/weir-harness')), build.bundle)

  // The allowed scratch itself is inside the parent Git repo *and* a worktree.
  // GIT_CEILING_DIRECTORIES alone would not stop Taste v3's own ancestor stat walk.
  const dotGits = []
  for (let at = dirname(workspaces[0].path); ; at = dirname(at)) {
    const path = join(at, '.git')
    if (existsSync(path)) dotGits.push(path)
    if (dirname(at) === at) break
  }
  const policy = `(version 1) (allow default) ${dotGits.length ? `(deny file-read* ${dotGits.map(path => `(subpath ${JSON.stringify(path)})`).join(' ')} (with errno ENOENT))` : ''}`
  // EPERM is not equivalent to an ordinary directory: DSH realpath treats it
  // as a fatal discovery error. Prove absence with the same sandbox as Desktop.
  execFileSync(sandbox, ['-p', policy, process.execPath, '-e', `for(const p of process.argv.slice(1)) {
    try { require('node:fs').realpathSync(p) } catch(e) { if (e.code === 'ENOENT') continue; throw e }
    throw new Error('Git metadata visible: ' + p)
  }`, ...dotGits], { cwd: lane, env, timeout: 5000 })
  for (const workspace of workspaces) {
    const probe = spawnSync(sandbox, ['-p', policy, '/usr/bin/git', 'rev-parse', '--show-toplevel'],
      { cwd: workspace.path, env, encoding: 'utf8', timeout: 5000 })
    assert(!probe.error && probe.status === 128 && /not a git repository/.test(probe.stderr), `Not a plain-folder fixture: ${probe.stderr}`)
  }
  writeJson(join(root, 'profile-fixture.json'), { build, env, profile, userData, workspaceStore, workspaces, dotGits, policy })
  return { root, env, workspaces, workspaceStore, profile, userData, trace, db, downloads, policy, locale }
}

function processes() {
  return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='], { encoding: 'utf8', timeout: 5000 }).split('\n').flatMap(line => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/)
    return m && !m[4].startsWith('Z') ? [{ pid: +m[1], ppid: +m[2], pgid: +m[3], started: m[5], command: m[6] }] : []
  })
}
const sameProcess = (a, b) => a?.pid === b.pid && a?.started === b.started

export function lsof(args) {
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-t', ...args], { encoding: 'utf8', timeout: 5000 })
  assert(!result.error && [0, 1].includes(result.status) && !result.stderr, `lsof failed: ${result.error ?? result.stderr}`)
  return result.stdout.trim().split(/\s+/).filter(Boolean).map(Number)
}
const listeners = port => lsof([`-iTCP:${port}`, '-sTCP:LISTEN'])
async function provePortFree(port) {
  assert.deepEqual(listeners(port), [], `CDP port ${port} is already listening`)
  await new Promise((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(port, '127.0.0.1', () => server.close(error => error ? reject(error) : resolve()))
  })
}

export async function runDesktop(fixture, boot, port, exercise) {
  const { root, profile, userData, workspaceStore, locale, policy } = fixture
  assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Set an unprivileged CDP port')
  await provePortFree(port)
  const evidence = join(root, boot)
  mkdirSync(evidence, { mode: 0o700 })
  const report = (name, value) => writeJson(join(evidence, name), value)
  const log = join(evidence, 'desktop.log')
  const socket = join(lane, '.weir', `${randomUUID().slice(0, 8)}.sock`)
  assert(Buffer.byteLength(socket) < 104 && !existsSync(socket), 'Unsafe lease socket')
  // Chromium's child sandbox cannot nest under sandbox-exec on macOS. The
  // outer sandbox remains in force for the test-only Electron and Host tree.
  const args = ['--no-sandbox', `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${userData}`, `--lang=${locale === 'en' ? 'en-US' : 'zh-CN'}`]
  const env = { ...fixture.env, WEIR_EDITLOCKD_SOCKET: socket }
  const owned = new Map()
  let app, cdp, launchError, interrupted, failure
  const abort = new AbortController()
  const interrupt = signal => { interrupted = signal; abort.abort(new Error(signal)) }
  const onTerm = () => interrupt('SIGTERM')
  const onInt = () => interrupt('SIGINT')
  const track = () => {
    const table = processes()
    const leader = table.find(row => row.pid === app.pid && row.command.includes(`--user-data-dir=${userData}`))
    if ((!owned.has(app.pid) && leader) || table.some(row => row.pgid === app.pid && sameProcess(owned.get(row.pid), row))) {
      for (const row of table) if (row.pgid === app.pid && !owned.has(row.pid)) owned.set(row.pid, row)
    }
    let count
    do {
      count = owned.size
      for (const row of table) if (!owned.has(row.pid) && table.some(p => p.pid === row.ppid && sameProcess(owned.get(p.pid), p))) owned.set(row.pid, row)
    } while (owned.size !== count)
    return table.filter(row => sameProcess(owned.get(row.pid), row))
  }
  const until = async (label, test, timeout = 15_000) => {
    let timer
    const result = await Promise.race([waitFor(() => interrupted || launchError || app?.exitCode != null || app?.signalCode || test(), timeout),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Desktop probe timed out')), timeout + 1000) })])
      .catch(error => { throw new Error(`${label}: ${error.message}`, { cause: error }) }).finally(() => clearTimeout(timer))
    assert(!interrupted && !launchError && app?.exitCode == null && !app?.signalCode,
      `${label}: ${interrupted ?? launchError ?? `Desktop exited (${app?.exitCode ?? app?.signalCode})`}`)
    return result
  }
  const screenshot = file => cdp.screenshot(join(evidence, `${file}.png`))
  const visible = (selector, text = '') => cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible' && (e.innerText ?? '').includes(${JSON.stringify(text)}))`)
  async function click(selector, label = null) {
    const point = await until(`click ${label ?? selector}`, () => cdp.evaluate(`(() => {
      const label = ${JSON.stringify(label)};
      const matches = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => {
        const name = (e.getAttribute('aria-label') || e.innerText || '').trim();
        return e.getClientRects().length && !e.disabled && e.ariaDisabled !== 'true' &&
          (label === null || name === label);
      });
      if (matches.length !== 1) return null;
      const e = matches[0]; e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      return e.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`))
    for (const [type, buttons] of [['mousePressed', 1], ['mouseReleased', 0]]) {
      await cdp.request('Input.dispatchMouseEvent', { ...point, type, button: 'left', buttons, clickCount: 1 })
    }
  }
  let result
  process.on('SIGTERM', onTerm)
  process.on('SIGINT', onInt)
  try {
    const fd = openSync(log, 'wx', 0o600)
    try {
      app = spawn(sandbox, ['-p', policy, binary, ...args], { cwd: root, env, detached: true, stdio: ['ignore', fd, fd] })
      app.on('error', error => { launchError = error })
    } finally { closeSync(fd) }
    await until('owned Electron listener', () => {
      track()
      const pids = listeners(port)
      return pids.length === 1 && pids[0] === app.pid && owned.has(app.pid)
    }, 45_000)
    cdp = await until('Desktop renderer target', () => connectCdp(port), 30_000)
    await cdp.request('Log.enable')
    await cdp.setViewport(1440, 960)
    const account = 'button[aria-label="Account menu"],button[aria-label="账号菜单"]'
    await until('renderer ready', () => visible(`${account},[data-desktop-onboarding]`), 60_000)
    if (await visible('[data-desktop-onboarding="credit"]')) {
      await click('[data-desktop-onboarding="credit"] button', locale === 'en' ? 'Skip' : '跳过')
      const ack = await until('credit acknowledgment', () => cdp.evaluate(`[...document.querySelectorAll('button')].find(e => e.getClientRects().length && /^(Got it|OK|I understand|我知道了)$/.test(e.innerText.trim()))?.innerText.trim()`))
      await click('button', ack)
      await until('credit welcome closes', () => visible(account))
    }
    assert(!(await visible('[data-desktop-onboarding]')), 'Refusing onboarding that can select a real workspace')
    const table = readJson(workspaceStore).tables.workspaces
    assert.deepEqual(Object.keys(table).sort(), fixture.workspaces.map(w => w.id).sort())
    for (const { id, path, title } of fixture.workspaces) assert.deepEqual([table[id].path, table[id].title], [path, title])
    const observed = track()
    report('startup.json', { args, env, profile, registered: table, target: cdp.target, processes: observed })
    assert(observed.some(row => row.ppid === app.pid && row.command.includes('dsh-desktop-host/lib/index.js') && row.command.includes(profile)),
      'Host must run the isolated profile')
    for (const workspace of fixture.workspaces) {
      const row = `[data-row-key="workspace:${workspace.id}"]`
      await until(`fixture workspace row ${workspace.title}`, () => visible(row, workspace.title))
    }
    result = await exercise({ cdp, until, visible, click, screenshot, report, signal: abort.signal })
    assert(!interrupted, `Interrupted by ${interrupted}`)
  } catch (error) {
    failure = error
    if (cdp) {
      try {
        await until('failure screenshot', async () => { await screenshot('failure'); return true }, 2000)
        const dom = await until('failure DOM', () => cdp.evaluate(`({ text: document.body.innerText, controls: [...document.querySelectorAll('button,input,select,[role="button"]')].filter(e=>e.getClientRects().length).map(e=>({tag:e.tagName,text:e.innerText,label:e.ariaLabel,title:e.title,data:[...e.attributes].filter(a=>a.name.startsWith('data-')).map(a=>[a.name,a.value])})) })`), 2000)
        report('failure-dom.json', dom)
      } catch { /* Keep the original error. */ }
    }
  } finally {
    try {
      const runtime = readFileSync(log, 'utf8')
      const events = cdp?.events.filter(e => e.method === 'Runtime.exceptionThrown' ||
        (e.method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(e.params.type)) ||
        (e.method === 'Log.entryAdded' && e.params.entry.level === 'error')) ?? []
      const errors = runtime.split('\n').filter(line => /slot entry crashed|failed to import|uncaught|unhandled rejection|\blevel=error\b/i.test(line))
      report('runtime-errors.json', { events, errors })
      cdp?.close()
      if (app?.pid) {
        const actions = []
        const signal = row => {
          if (!processes().some(p => sameProcess(row, p))) return
          try { process.kill(row.pid, 'SIGTERM'); actions.push({ pid: row.pid, signal: 'SIGTERM' }) }
          catch (error) { if (error.code !== 'ESRCH') throw error }
        }
        const main = track().find(row => row.pid === app.pid)
        if (main) signal(main)
        for (const fallback of [true, false]) {
          const deadline = Date.now() + 6000
          while (track().length && Date.now() < deadline) await delay(100)
          if (fallback) for (const row of track()) signal(row)
        }
        const hostPort = Number(runtime.match(/dsh web: http:\/\/127\.0\.0\.1:(\d+)/)?.[1]) || null
        const receipt = { mainPid: app.pid, owned: [...owned.values()], actions, remaining: track(),
          groupRemaining: processes().filter(p => p.pgid === app.pid), port, listeners: listeners(port), hostPort,
          hostListeners: hostPort ? listeners(hostPort) : [], socket, socketRemains: existsSync(socket), exitCode: app.exitCode, signal: app.signalCode }
        report('cleanup.json', receipt)
        writeFileSync(join(evidence, 'shutdown.log'), readFileSync(log, 'utf8').slice(runtime.length))
        await provePortFree(port)
        assert(receipt.exitCode === 0 && receipt.hostPort && !receipt.socketRemains && !receipt.remaining.length &&
          !receipt.groupRemaining.length && !receipt.listeners.length && !receipt.hostListeners.length, 'Desktop teardown was not proven; see cleanup.json')
      }
      assert(!events.length && !errors.length, 'Desktop runtime errors; see runtime-errors.json')
    } catch (error) { failure = failure ? new AggregateError([failure, error]) : error }
    finally { process.off('SIGTERM', onTerm); process.off('SIGINT', onInt) }
  }
  if (failure) throw failure
  return result
}
