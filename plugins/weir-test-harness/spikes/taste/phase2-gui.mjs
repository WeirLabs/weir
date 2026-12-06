// Run with Node 24 on macOS against the installed Desktop. No personal profile or RPC mutations.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { connectCdp, waitFor } from './cdp.mjs'
import { TasteBroker } from '../../../weir-harness/src/taste/broker.js'

const lane = fileURLToPath(new URL('../../../..', import.meta.url))
const contents = '/Applications/DeepSeek Harness.app/Contents'
const binary = join(contents, 'MacOS', 'DeepSeek Harness')
const pnpm = join(contents, 'Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs')
export async function runIsolatedDesktop({ locale = 'zh-CN', seed, exercise } = {}) {
  const port = Number(process.env.WEIR_TASTE_GUI_PORT ?? 9472)
  assert.equal(process.platform, 'darwin', 'This acceptance uses the installed macOS Desktop')
  assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'WEIR_TASTE_GUI_PORT must be a valid unprivileged port')
  const scratch = join(lane, '.weir', exercise ? 'taste-panel-uiux-desktop' : 'taste-phase2-desktop')
  mkdirSync(scratch, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync(scratch), scratch, 'Desktop scratch must stay within this lane')
  const root = mkdtempSync(join(scratch, 'desktop-'))
  const home = join(root, 'home')
  const profile = join(home, 'profiles/desktop')
  const workspace = join(root, 'workspace')
  const workspaceStore = join(home, 'storages/workspace.json')
  const userData = join(root, 'electron-data')
  const logPath = join(root, 'desktop.log')
  // A short per-run socket prevents attachment to the account's real lease daemon.
  const leaseSocket = join(lane, '.weir', `${randomUUID().slice(0, 8)}.sock`)
  assert(Buffer.byteLength(leaseSocket) < 104 && !existsSync(leaseSocket), 'Invalid or occupied isolated lease socket')
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: locale === 'en-US' ? 'en_US.UTF-8' : 'zh_CN.UTF-8', HOME: home, DSH_HOME: home,
    DSH_AGENTS_HOME: join(root, 'agents-home'), WEIR_EDITLOCKD_SOCKET: leaseSocket }
  env.WEIR_IT_TRACE = join(root, 'phase2-model-requests.jsonl')
  const args = [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${userData}`, `--lang=${locale}`]
  const checks = []
  const owned = new Map()
  let app, cdp, interrupted, appError
  const page = 'main[data-page="weir-taste"]'
  const badge = '[data-weir-taste-bubble]'
  const trialItems = `${page} .weir-taste-trial-list article`
  const detail = `${page} .weir-ui-record-detail-pane article`
  const rows = `${page} button.weir-taste-row`
  const dialog = `${page} dialog[open]`
  const trial = { prefer: '在变更摘要中列出复验命令', excerpt: '报告验收结果时，请列出能复验的命令。' }
  const withdraw = { prefer: '按功能归类每项界面变更', excerpt: '写交接时，我倾向按功能归类变更。' }
  const candidate = { prefer: '在交接时先列出开放问题', excerpt: '这个交接先列出开放问题，然后列改动清单。' }
  const locked = { prefer: '保留用户撰写的措辞', excerpt: '对外发布的文字例外，请沿用官方术语。', exception: '对外发布时采用官方术语。' }
  const suggestion = { title: '记录仓库的验收约定', targetDoc: 'docs/spikes.md', content: '## 验收约定\n\n- 回归用例必须覆盖空工作区。' }
  const report = (file, data) => writeFileSync(join(root, file), `${JSON.stringify(data, null, 2)}\n`)
  function check(name, pass, details) {
    checks.push({ name, pass: Boolean(pass), details })
    report('checks.json', checks)
    assert(pass, name)
    console.log(`PASS ${name}`)
  }

  async function prepare() {
    for (const dir of [profile, userData, workspace, dirname(workspaceStore)]) mkdirSync(dir, { recursive: true })
    const workspaceId = randomUUID()
    const timestamp = new Date().toISOString()
    writeFileSync(workspaceStore, JSON.stringify({ unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [workspaceId], defaultWorkspaceId: workspaceId },
      tables: { workspaces: { [workspaceId]: { path: workspace, title: 'Phase 2 fixture', sessionIds: [], createdAt: timestamp, updatedAt: timestamp } } },
    }))
    execFileSync('/usr/bin/git', ['init', '--quiet', workspace], { env, timeout: 5000 })
    const bundle = join(lane, 'plugins/weir-harness')
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-taste-phase2', private: true,
      dependencies: { 'weir-harness': `link:${bundle}` }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'weir-harness'] } },
    }))
    // Desktop startup derives its UI language from the Host locale preference,
    // not Chromium's --lang alone on macOS.
    const patch = [{ id: 'locale', config: { preference: locale === 'en-US' ? 'en' : 'zh' } }]
    if (!seed) {
      const probe = new URL('./portable-workspace-fixture.mjs', import.meta.url).href
      writeFileSync(join(profile, 'request-probe.mjs'), `export { name, inject, apply } from ${JSON.stringify(probe)}\n`)
      patch.push({ id: 'agent-default-model', config: { provider: 'taste-portable-probe', model: 'probe' } },
        { id: 'agent-preset-registry', config: { default: 'weir' } },
        { id: 'weir-settings', config: { tasteCaptureEnabled: false } }, // Fixture cards are already seeded.
        { insert: [{ id: 'taste-portable-request-probe', name: './request-probe.mjs' }] })
    }
    writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch))
    writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
    execFileSync(process.execPath, [pnpm, 'install', '--dir', profile, '--offline', '--reporter', 'silent'], { cwd: lane, env, stdio: 'inherit', timeout: 30_000 })
    assert.equal(realpathSync(join(profile, 'node_modules/weir-harness')), bundle)
    const registered = { id: workspaceId, path: workspace, title: 'Phase 2 fixture', sessionIds: [] }
    const broker = new TasteBroker({ profileContext: { name: 'desktop', home },
      workspaceRegistry: { list: () => [registered], get: id => id === workspaceId ? registered : undefined } })
    try {
      if (seed) return await seed({ broker, workspaceId })
      const scope = { scope: 'workspace', workspaceId }
      const target = broker.workspaces.selection(scope)
      const ownerId = await broker.entries.database.write(db => broker.workspaces.saveTarget(db, target).ownerId)
      for (const [fixture, status] of [[trial, 'trial'], [withdraw, 'trial'], [candidate, 'candidate'], [locked, 'active']]) {
        const entry = await broker.entries.create({ when: '编写项目验收和交接说明时', prefer: fixture.prefer,
          over: '按事项出现的时间顺序摘要', because: '便于团队独立复核结果', status, categories: ['writing'],
          actor: fixture === locked ? 'user' : 'auto_extract', reinforcements: 1 })
        if (fixture === locked) await broker.entries.update(entry.entryId, { addExceptions: [locked.exception] }, { actor: 'auto_refine' })
        await broker.entries.addEvidence({ entryId: entry.entryId, sessionId: randomUUID(), seqStart: 4, seqEnd: 7,
          excerpt: fixture.excerpt, triggerKind: fixture === candidate ? 'question_answer' : 'explicit_preference' })
      }
      // Local-only fixture; no project file is created to stand in for a review suggestion.
      await broker.entries.addDocSuggestion({ ...suggestion, ownerId, sessionId: randomUUID() })
    } finally { await broker.close() }
  }

  function processTable() {
    return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='], { encoding: 'utf8', timeout: 5000 }).split('\n').flatMap(line => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/)
      return m && !m[4].startsWith('Z') ? [{ pid: +m[1], ppid: +m[2], pgid: +m[3], started: m[5], command: m[6] }] : []
    })
  }
  const alive = (row, rows) => rows.some(other => other.pid === row.pid && other.started === row.started)
  function trackOwned() {
    const table = processTable()
    const groupOwner = table.find(row => row.pid === app.pid && row.command.includes(`--user-data-dir=${userData}`))
    // An unrelated process could eventually reuse the group's ID. Trust new group
    // members only while its original leader or an already-owned member lives.
    if (groupOwner || [...owned.values()].some(row => row.pgid === app.pid && alive(row, table))) {
      for (const row of table) if (row.pgid === app.pid && !owned.has(row.pid)) owned.set(row.pid, row)
    }
    let size
    do {
      size = owned.size
      for (const row of table) if (!owned.has(row.pid) && owned.has(row.ppid) && alive(owned.get(row.ppid), table)) owned.set(row.pid, row)
    } while (size !== owned.size)
    return [...owned.values()].filter(row => alive(row, table))
  }
  function portListeners(value = port) {
    const result = spawnSync('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${value}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 5000 })
    assert(!result.error && [0, 1].includes(result.status) && !result.stderr, `lsof failed: ${result.error ?? result.stderr}`)
    return result.stdout.trim().split(/\s+/).filter(Boolean).map(Number)
  }
  async function provePortFree() {
    assert.deepEqual(portListeners(), [], `CDP port ${port} is already listening`)
    await new Promise((resolve, reject) => {
      const server = createServer().once('error', reject)
      server.listen(port, '127.0.0.1', () => server.close(error => error ? reject(error) : resolve()))
    })
  }
  async function stop() {
    cdp?.close()
    if (!app?.pid) return
    const actions = []
    const signal = (row, name) => {
      if (!alive(row, processTable())) return
      try { process.kill(row.pid, name); actions.push({ pid: row.pid, signal: name }) }
      catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    const runtimeLog = readFileSync(logPath, 'utf8')
    const hostPort = Number(runtimeLog.match(/dsh web: http:\/\/127\.0\.0\.1:(\d+)/)?.[1]) || null
    const main = trackOwned().find(row => row.pid === app.pid)
    if (main) signal(main, 'SIGTERM')
    for (const [timeout, fallback] of [[6000, 'SIGTERM'], [6000, null]]) {
      const until = Date.now() + timeout
      while (trackOwned().length && Date.now() < until) await delay(100)
      if (fallback) for (const row of trackOwned()) signal(row, fallback)
    }
    // The ps snapshot can see zero processes before Node dispatches ChildProcess exit.
    if (app.exitCode === null && app.signalCode === null) {
      await waitFor(() => app.exitCode !== null || app.signalCode !== null, 2000).catch(() => {})
    }
    const receipt = { mainPid: app.pid, owned: [...owned.values()], actions, remaining: trackOwned(), port, listeners: portListeners(),
      hostPort, hostListeners: hostPort ? portListeners(hostPort) : [], leaseSocket, leaseSocketRemains: existsSync(leaseSocket), exitCode: app.exitCode, signal: app.signalCode }
    report('cleanup.json', receipt)
    writeFileSync(join(root, 'shutdown.log'), readFileSync(logPath, 'utf8').slice(runtimeLog.length))
    await provePortFree()
    check('exact owned PIDs exited cleanly; both ports and the lease socket closed', receipt.remaining.length === 0 && receipt.listeners.length === 0 &&
      hostPort && receipt.hostListeners.length === 0 && !receipt.leaseSocketRemains && receipt.exitCode === 0 && !actions.some(item => item.signal === 'SIGKILL'), receipt)
  }

  const until = (name, predicate, timeout = 20_000) => waitFor(() => {
    if (interrupted) throw new Error(`Interrupted by ${interrupted}`)
    return predicate()
  }, timeout).catch(error => { throw new Error(`${name}: ${error.message}`, { cause: error }) })
  const visible = (selector, text = '') => cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible' && el.innerText.includes(${JSON.stringify(text)}))`)
  const badgeIs = count => cdp.evaluate(`(() => {const el = document.querySelector(${JSON.stringify(badge)}); return ${count} ? el?.innerText.trim() === ${JSON.stringify(String(count))} : !el;})()`)
  async function click(selector, text, { prefix = false, within = '' } = {}) {
    const xy = await until(`click ${text}`, () => cdp.evaluate(`(() => {
      const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => {
        const name = (el.getAttribute('aria-label') || el.innerText || '').trim();
        const parent = ${JSON.stringify(within)};
        return el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
          (!parent || el.closest('article')?.innerText.includes(parent)) &&
          (${prefix} ? name.startsWith(${JSON.stringify(text)}) : name === ${JSON.stringify(text)});
      });
      if (nodes.length !== 1) throw new Error('matching controls: ' + nodes.length);
      const el = nodes[0]; el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`))
    await cdp.request('Input.dispatchMouseEvent', { type: 'mousePressed', ...xy, button: 'left', buttons: 1, clickCount: 1 })
    await cdp.request('Input.dispatchMouseEvent', { type: 'mouseReleased', ...xy, button: 'left', buttons: 0, clickCount: 1 })
  }
  async function changeTab(text) { await click(`${page} nav button`, text, { prefix: true }) }

  async function review() {
    await until('isolated composer', () => visible('[data-composer-input][contenteditable="true"]'))
    await cdp.submit('PORTABLE_TASTE phase2-review')
    await until('workspace-backed session ready', () => visible('body', 'Observed request: PORTABLE_TASTE phase2-review'))
    check('sidebar starts at exactly 5: two trials, a candidate, a locked suggestion and a repo-doc suggestion', await until('badge 5', () => badgeIs(5)))
    await click('button,[role="button"]', '偏好与品味')
    await until('second trial visible', () => visible(trialItems, withdraw.prefer))
    check('active tab highlights trials at top with all three review actions', await visible(`${page} .weir-taste-trial-strip`, '试运行中的新偏好') &&
      await cdp.evaluate(`(() => {const article = document.querySelector(${JSON.stringify(trialItems)}); return article &&
        article.closest('.weir-taste-trial-strip') && !article.closest('.weir-ui-record-list') && ['保留转正','编辑','撤回并抑制'].every(s => article.innerText.includes(s));})()`))
    await click(`${trialItems} button`, trial.prefer)
    check('trial detail shows the source excerpt', await until('trial source', async () => await visible(detail, '来源摘录') && await visible(detail, trial.excerpt)))
    await cdp.screenshot(join(root, 'trial.png'))
    await click(`${trialItems} button`, '保留转正', { within: trial.prefer })
    check('a single keep click moves the trial to active and badge 5 → 4', await until('promoted and badge 4', async () => await visible(rows, trial.prefer) && await badgeIs(4) && !(await visible(trialItems, trial.prefer))))
    await changeTab('待确认')
    check('Pending shows the candidate, its source, and the locked exception', await until('pending sources', async () =>
      await visible(`${page} article`, candidate.prefer) && await visible(`${page} article`, candidate.excerpt) && await visible(`${page} article`, locked.exception) && await visible(`${page} article`, locked.excerpt)))
    check('repo-doc suggestion shows its target and verbatim Markdown', await visible(`${page} article`, suggestion.title) &&
      await visible(`${page} article`, suggestion.targetDoc) && await cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${page} article pre.weir-taste-snippet`)})].some(el => el.textContent === ${JSON.stringify(suggestion.content)})`))
    await cdp.screenshot(join(root, 'pending.png'))
    await cdp.evaluate(`document.querySelector(${JSON.stringify(`${page} article pre.weir-taste-snippet`)})?.scrollIntoView({ block: 'center' })`)
    await cdp.screenshot(join(root, 'repo-doc.png'))
    await click(`${page} article button`, '合并建议', { within: locked.prefer })
    check('merging the exception clears only its pending item and badge 4 → 3', await until('merged and badge 3', async () =>
      !(await visible(`${page} article`, locked.exception)) && await visible(`${page} article`, candidate.prefer) && await badgeIs(3)))
    await click(`${page} article button`, '已处理', { prefix: true, within: suggestion.title })
    check('marking the repo-doc suggestion handled changes badge 3 → 2 without writing a repo file', await until('repo-doc dismissed and badge 2', async () =>
      !(await visible(`${page} article`, suggestion.title)) && await badgeIs(2)) && readdirSync(workspace).every(name => name === '.git' || name === '.weir'))
    await changeTab('生效中')
    await click(rows, locked.prefer, { prefix: true })
    check('merged exception appears with the original locked preference prose', await until('locked detail', async () => await visible(detail, locked.prefer) && await visible(detail, locked.exception)))
    await click(`${trialItems} button`, '撤回并抑制', { within: withdraw.prefer })
    await until('withdrawal confirmation', () => visible(dialog))
    await click(`${dialog} button`, '撤回并抑制')
    await until('withdrawn and badge 1', async () => !(await visible(trialItems, withdraw.prefer)) && await badgeIs(1))
    await changeTab('已停用与抑制')
    check('withdrawal persists as a visible suppression, with only the candidate remaining on the badge', await until('suppression visible', () => visible(`${page} article`, withdraw.prefer)))
    await cdp.screenshot(join(root, 'suppressed.png'))
  }

  async function verifyPersistedReview() {
    const broker = new TasteBroker({ profileContext: { name: 'desktop', home } })
    try {
      const entries = new Map(broker.entries.list().map(entry => [entry.prefer, entry]))
      const suppressed = broker.entries.listSuppressions()
      const kept = entries.get(trial.prefer)
      const rejected = entries.get(withdraw.prefer)
      const merged = entries.get(locked.prefer)
      check('the reviewed statuses, suppression and locked exception survive reopening SQLite',
        kept?.status === 'active' && rejected?.status === 'rejected' && suppressed.some(item => item.entryId === rejected.entryId) &&
        merged?.userLocked && merged.exceptions.includes(locked.exception) && merged.pendingSuggestions.length === 0 &&
        entries.get(candidate.prefer)?.status === 'candidate' && (await broker.listDocSuggestions({})).length === 0)
    } finally { await broker.close() }
  }

  async function auditRuntime() {
    const events = cdp.events.filter(event => /slot entry crashed|failed to import/i.test(JSON.stringify(event)) || event.method === 'Runtime.exceptionThrown' ||
      event.method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(event.params.type) ||
      event.method === 'Log.entryAdded' && event.params.entry.level === 'error')
    const logErrors = readFileSync(logPath, 'utf8').split('\n').filter(line =>
      /slot entry crashed|failed to import|import failed|uncaught(?: exception| error)|unhandled(?: promise)? rejection|\berror\b|\b\w+Error:/i.test(line))
    const pageError = await cdp.evaluate(`document.querySelector(${JSON.stringify(page)})?.querySelector('[role="alert"]')?.innerText ?? null`)
    report('runtime-errors.json', { events, logErrors, pageError })
    check('zero console, runtime, Slot and import errors', !events.length && !logErrors.length && pageError === null, { events, logErrors, pageError })
  }

  let failure
  const onInterrupt = signal => { interrupted = signal }
  process.on('SIGINT', onInterrupt)
  process.on('SIGTERM', onInterrupt)
  console.log(`Desktop evidence: ${root}`)
  try {
    await provePortFree()
    await prepare()
    const fd = openSync(logPath, 'w')
    try {
      app = spawn(binary, args, { cwd: root, env, detached: true, stdio: ['ignore', fd, fd] })
      app.on('error', error => { appError = error })
    } finally { closeSync(fd) }
    await until('isolated Electron CDP listener', () => {
      if (appError || app.exitCode !== null || app.signalCode !== null) throw appError ?? new Error('Electron exited before startup')
      trackOwned()
      const listeners = portListeners()
      if (!listeners.length) return false
      assert.deepEqual(listeners, [app.pid], 'Refusing a CDP connection to a non-owned process')
      return true
    }, 60_000)
    cdp = await until('Desktop renderer connection', () => connectCdp(port), 30_000)
    await cdp.request('Log.enable')
    await cdp.setViewport(1440, 900)
    await until('renderer UI ready', () => visible('[data-desktop-onboarding],button[aria-label="账号菜单"],button[aria-label="Account menu"]'), 60_000)
    if (await visible('[data-desktop-onboarding="credit"]')) {
      await click('[data-desktop-onboarding="credit"] button', locale === 'en-US' ? 'Skip' : '跳过')
      const acknowledge = await cdp.evaluate(`Array.from(document.querySelectorAll('button')).find(e => e.getClientRects().length && /^(我知道了|Got it|OK|I understand)$/.test(e.innerText.trim()))?.innerText.trim()` )
      assert(acknowledge, 'Cannot identify the optional credit acknowledgment')
      await click('button', acknowledge)
    }
    assert(!(await visible('[data-desktop-onboarding]')), 'Refusing onboarding that could select a non-fixture workspace')
    assert.deepEqual(Object.values(JSON.parse(readFileSync(workspaceStore, 'utf8')).tables.workspaces).map(row => row.path), [workspace])
    const processes = trackOwned()
    report('startup.json', { pid: app.pid, target: cdp.target, port, profile, home, userData, workspace, args, leaseSocket, processes })
    check('Desktop is bound to the isolated profile, pre-registered lane workspace and owned CDP listener',
      processes.some(p => p.pid === app.pid && p.command.includes(`--user-data-dir=${userData}`)) &&
      processes.some(p => p.ppid === app.pid && p.command.includes('dsh-desktop-host/lib/index.js') && p.command.includes(profile)))
    if (exercise) await exercise({ cdp, root, workspace, report, check, until, visible, click })
    else await review()
  } catch (error) {
    failure = error
    if (cdp) {
      try {
        await cdp.screenshot(join(root, 'failure.png'))
        report('failure-dom.json', await cdp.evaluate(`({ text: document.body.innerText, buttons: [...document.querySelectorAll('button')].filter(e => e.getClientRects().length).map(e => ({text: e.innerText, label: e.getAttribute('aria-label')})) })`))
      } catch { /* Preserve the primary failure. */ }
    }
  } finally {
    if (cdp) {
      try { await auditRuntime() } catch (error) { failure = failure ? new AggregateError([failure, error]) : error }
    }
    try { await stop() } catch (error) { failure = failure ? new AggregateError([failure, error]) : error }
    if (!failure && !exercise) {
      try { await verifyPersistedReview() } catch (error) { failure = error }
    }
    process.off('SIGINT', onInterrupt)
    process.off('SIGTERM', onInterrupt)
  }
  if (failure) throw failure
  console.log(`${checks.length}/${checks.length} Desktop ${exercise ? 'visual matrix' : 'Phase 2'} checks passed`)
  return { root, checks }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await runIsolatedDesktop()
