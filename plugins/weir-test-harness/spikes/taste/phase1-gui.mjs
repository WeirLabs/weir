// Run with Node 24 on macOS. All writes and evidence live in a new lane-local root.
// No RPC mutations, personal profile, or pre-existing Desktop process is used.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { connectCdp, waitFor } from './cdp.mjs'
import { createLegacyDecisionSchema } from '../../../weir-harness/test/helpers/legacy-decision-fixture.js'

const lane = fileURLToPath(new URL('../../../..', import.meta.url))
const contents = '/Applications/DeepSeek Harness.app/Contents'
const binary = join(contents, 'MacOS', 'DeepSeek Harness')
const pnpm = join(contents, 'Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs')
const port = Number(process.env.WEIR_TASTE_GUI_PORT ?? 9471)
assert(process.platform === 'darwin', 'This acceptance runs the installed macOS Desktop')
assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Set WEIR_TASTE_GUI_PORT to a valid unprivileged port')
const scratch = join(lane, '.weir', 'taste-phase1-desktop')
mkdirSync(scratch, { recursive: true, mode: 0o700 })
assert.equal(realpathSync(scratch), scratch, 'Desktop scratch must not redirect outside this lane')
const root = mkdtempSync(join(scratch, 'desktop-'))
const home = join(root, 'home')
const profile = join(home, 'profiles', 'desktop')
const workspace = join(root, 'workspace')
const workspaceStore = join(home, 'storages/workspace.json')
// Isolate the lease socket and stay under the macOS sun_path limit.
const leaseSocket = join(lane, '.weir', `taste-${randomUUID().slice(0, 8)}.sock`)
assert(Buffer.byteLength(leaseSocket) < 104 && !existsSync(leaseSocket), 'Invalid or occupied isolated lease socket')
const userData = join(root, 'electron-data')
const legacyPath = join(home, 'weir/profiles/desktop/decisions/decision.db')
const logPath = join(root, 'desktop.log')
const description = '旧库偏好：发布说明应简明'
const principle = '旧库原则：按功能组织变更说明'
const tuple = { when: '编写验收说明时', prefer: '优先列出可复验的证据', over: '仅罗列结论', because: '读者可以独立核对结果' }
const edited = '优先列出简短且可复验的证据'
const management = 'main[data-page="weir-taste"]'
const advanced = '[data-group="tasteAdvanced"]'
const basics = '[data-group="tasteBasics"]'
const settingsNav = '[role="dialog"] nav button'
const form = `${management} form`
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const writeJson = (name, value) => writeFileSync(join(root, name), JSON.stringify(value, null, 2) + '\n')
const checks = []
let app, cdp, appError, stopSignal
const owned = new Map()

function check(name, condition, details) {
  checks.push({ name, pass: Boolean(condition), details })
  writeJson('checks.json', checks)
  assert(condition, name)
  console.log(`PASS ${name}`)
}

function prepare() {
  for (const dir of [profile, userData, workspace, dirname(workspaceStore), dirname(legacyPath)]) mkdirSync(dir, { recursive: true })
  // Pre-register a default workspace so Desktop does not select the real macOS Documents directory.
  const workspaceId = randomUUID()
  const timestamp = new Date().toISOString()
  writeFileSync(workspaceStore, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [workspaceId], defaultWorkspaceId: workspaceId },
    tables: { workspaces: { [workspaceId]: { path: workspace, title: 'Phase 1 fixture', sessionIds: [], createdAt: timestamp, updatedAt: timestamp } } },
  }))
  execFileSync('/usr/bin/git', ['init', '--quiet', workspace], { env, timeout: 5000 })
  const weir = join(lane, 'plugins/weir-harness')
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-taste-phase1', private: true, dependencies: { 'weir-harness': `link:${weir}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'weir-harness'] } },
  }, null, 2) + '\n')
  writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  execFileSync(process.execPath, [pnpm, 'install', '--offline', '--reporter', 'silent'], { cwd: profile, env, stdio: 'inherit', timeout: 30_000 })
  assert.equal(realpathSync(join(profile, 'node_modules/weir-harness')), weir)
  const db = new DatabaseSync(legacyPath)
  try {
    createLegacyDecisionSchema(db, 1)
    db.prepare(`INSERT INTO agent_profiles (agent_id, workspace_key, name, state, scope_json, user_desc_rev, chain_json, created_at, updated_at)
      VALUES ('taste-legacy', ?, 'Legacy fixture', 'enabled', '{}', 1, '[]', 0, 1)`).run(workspace)
    db.prepare("INSERT INTO agent_profile_revisions VALUES ('taste-legacy', 'user', 1, ?, 0)").run(description)
    db.prepare(`INSERT INTO memory_snapshots (snapshot_id, agent_id, version, state, principles_json, generated_description_json, created_at, updated_at)
      VALUES ('taste-snapshot', 'taste-legacy', 1, 'published', ?, '{}', 0, 1)`).run(JSON.stringify([{ principleId: 'legacy-rule', text: principle, state: 'active', scope: {}, sources: [] }]))
  } finally { db.close() }
}

// Explicit allowlist: do not inherit profile, auth, developer, storage, proxy or Node flags.
const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'zh_CN.UTF-8', HOME: home, DSH_HOME: home, DSH_AGENTS_HOME: join(root, 'agents-home'), WEIR_EDITLOCKD_SOCKET: leaseSocket }
const args = [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${userData}`, '--lang=zh-CN']

function processTable() {
  return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='], { encoding: 'utf8', timeout: 5000 })
    .split('\n').flatMap(line => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/)
      return m ? [{ pid: +m[1], ppid: +m[2], pgid: +m[3], alive: !m[4].startsWith('Z'), started: m[5], command: m[6] }] : []
    })
}

function trackOwned() {
  const rows = processTable()
  // detached spawn creates a new session/process group. Also follow owned parents
  // in case a subprocess chooses a different group. Never search by process name.
  const group = rows.filter(row => row.alive && row.pgid === app.pid)
  if (group.some(row => row.pid === app.pid && row.command.includes(`--user-data-dir=${userData}`)) ||
      group.some(row => owned.get(row.pid)?.started === row.started)) {
    for (const row of group) if (!owned.has(row.pid)) owned.set(row.pid, row)
  }
  let count
  do {
    count = owned.size
    for (const row of rows) {
      if (!row.alive || owned.has(row.pid)) continue
      const parent = owned.get(row.ppid)
      if (parent && rows.some(other => other.pid === parent.pid && other.started === parent.started && other.alive)) owned.set(row.pid, row)
    }
  } while (count !== owned.size)
  return rows.filter(row => row.alive && owned.get(row.pid)?.started === row.started)
}

function portListeners(value = port) {
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${value}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 5000 })
  if (result.error || ![0, 1].includes(result.status) || result.stderr) throw new Error(`lsof failed: ${result.error ?? result.stderr}`)
  return result.stdout.trim().split(/\s+/).filter(Boolean).map(Number)
}

async function provePortFree() {
  assert.deepEqual(portListeners(), [], `CDP port ${port} is already listening`)
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => server.close(error => error ? reject(error) : resolve()))
  })
}

async function stop() {
  cdp?.close()
  if (!app?.pid) return
  const signals = []
  const signal = (row, name) => {
    if (!processTable().some(p => p.pid === row.pid && p.started === row.started && p.alive)) return
    try { process.kill(row.pid, name); signals.push({ pid: row.pid, signal: name }) }
    catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  const runtimeLog = readFileSync(logPath, 'utf8')
  const hostPort = Number(runtimeLog.match(/dsh web: http:\/\/127\.0\.0\.1:(\d+)/)?.[1]) || null
  const initial = trackOwned()
  const main = initial.find(row => row.pid === app.pid)
  if (main) signal(main, 'SIGTERM')
  // Let Electron stop its Host and renderers first; then signal only survivors.
  for (const [timeout, fallback] of [[6000, 'SIGTERM'], [6000, null]]) {
    const until = Date.now() + timeout
    while (trackOwned().length && Date.now() < until) await delay(100)
    if (fallback) for (const row of trackOwned()) signal(row, fallback)
  }
  const remaining = trackOwned()
  const listeners = portListeners()
  const hostListeners = hostPort ? portListeners(hostPort) : []
  const shutdownLog = readFileSync(logPath, 'utf8').slice(runtimeLog.length)
  writeFileSync(join(root, 'shutdown.log'), shutdownLog)
  writeJson('cleanup.json', { mainPid: app.pid, owned: [...owned.values()], signals, remaining, port, listeners, hostPort, hostListeners,
    leaseSocket, leaseSocketRemains: existsSync(leaseSocket), exitCode: app.exitCode, signal: app.signalCode })
  await provePortFree()
  check('all exact owned PIDs exited without SIGKILL; CDP and Host ports are closed',
    remaining.length === 0 && listeners.length === 0 && hostListeners.length === 0 && !existsSync(leaseSocket) &&
    app.exitCode === 0 && !signals.some(event => event.signal === 'SIGKILL'), { signals, remaining, listeners, hostListeners })
}

const until = (label, predicate, timeout = 20_000) => waitFor(() => {
  if (stopSignal) throw new Error(`Interrupted by ${stopSignal}`)
  return predicate()
}, timeout).catch(error => { throw new Error(`${label}: ${error.message}`, { cause: error }) })
const visible = selector => cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible')`)
const hasText = (selector, text) => cdp.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).some(el => el.getClientRects().length && el.innerText?.includes(${JSON.stringify(text)}))`)

async function click(selector, label, { prefix = false } = {}) {
  const point = await until(`click ${label ?? selector}`, () => cdp.evaluate(`(() => {
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
    const label = ${JSON.stringify(label ?? null)};
    const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => {
      const name = el.matches('button.weir-taste-row') ? el.querySelector('.weir-taste-row-title')?.textContent.trim() :
        (el.getAttribute('aria-label') || el.innerText || '').trim();
      return visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && (label === null || (${prefix} ? name.startsWith(label) : name === label));
    });
    if (nodes.length !== 1) throw new Error('matching controls: ' + nodes.length);
    const el = nodes[0]; el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const rect = el.getBoundingClientRect(), x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) return null;
    return { x, y };
  })()`))
  await cdp.request('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.request('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 })
}

async function fill(selector, value) {
  await click(selector)
  await cdp.key('a', 4)
  await cdp.request('Input.insertText', { text: value })
  await until(`value of ${selector}`, () => cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`))
}

const learning = `${basics} [role="switch"][aria-label="自然学习与品味生效"]`
const auto = `${basics} [role="switch"][aria-label="新会话默认启用自动代答"]`
const checked = async (selector, value) => await visible(selector) && cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-checked') === '${value}' && !document.querySelector(${JSON.stringify(selector)})?.disabled`)
const field = key => `${advanced} [data-advanced-body] input[id$="${key}"]`

async function settings() {
  await click('button[aria-label="账号菜单"],button[aria-label="Account menu"]')
  const menuLabel = await cdp.evaluate(`Array.from(document.querySelectorAll('[role="menuitem"]')).map(el => el.innerText.trim()).find(text => /^(设置|Settings)(?:\\s|⌘|$)/.test(text))`)
  await click('[role="menuitem"],button', menuLabel ?? '设置')
  await click(settingsNav, '偏好与品味')
  await until('taste Settings groups', () => visible(basics))
  check('both taste settings switches are visible and default ON', await checked(learning, true) && await checked(auto, true))
  const fold = `${advanced} [data-advanced-toggle]`
  check('advanced settings start folded', await visible(`${fold}[aria-expanded="false"]`) && !(await visible(`${advanced} [data-advanced-body]`)))
  await click(auto)
  await until('automatic answers draft OFF', () => checked(auto, false))
  check('turning off automatic answers leaves learning ON and enabled', await checked(learning, true))
  await click(auto)
  await until('automatic answers draft restored to ON', () => checked(auto, true))
  await click(learning)
  await until('learning draft OFF', () => checked(learning, false))
  check('turning off learning leaves automatic answers ON and enabled', await checked(auto, true))
  await click(fold)
  await until('advanced settings expanded', () => visible(`${advanced} [data-advanced-body]`))
  const advancedButtons = `${advanced} button`
  await click(advancedButtons, '编辑')
  await click(advancedButtons, '添加备选')
  const modelPicker = `${advanced} button[aria-haspopup="menu"]`
  await until('sidecar model picker loaded', () => hasText(modelPicker, '选择模型'))
  const shape = await cdp.evaluate(`(() => {
    const section = document.querySelector(${JSON.stringify(advanced)});
    return { copy: section.innerText, inputs: [...section.querySelectorAll('input')].map(el => ({ id: el.id, type: el.type, value: el.value })), textareas: section.querySelectorAll('textarea').length };
  })()`)
  check('advanced settings show a visual sidecar editor, no JSON textarea, and all five budget/grace/timeout inputs',
    shape.copy.includes('侧车模型路由') && await visible(modelPicker) && shape.copy.includes('添加备选') && shape.textareas === 0 &&
    ['tasteHotMaxEntries', 'tasteHotMaxTokens', 'tasteGraceMinMs', 'tasteGraceMaxMs', 'tasteTimeoutMs'].every(key => shape.inputs.some(input => input.id.endsWith(key))), shape)
  await click(advancedButtons, '取消')
  const patch = join(profile, 'cordis.patch.yml')
  const before = digest(patch)
  await fill(field('tasteGraceMinMs'), '11000')
  await click('[data-save-bar] button', '保存')
  await until('invalid grace range rejected', () => hasText('[data-save-bar]', '部署未接受这些值，已保留供你修正。'))
  check('invalid minimum > maximum leaves the draft intact without writing config', digest(patch) === before && await visible('[data-save-bar]') &&
    await cdp.evaluate(`document.querySelector(${JSON.stringify(field('tasteGraceMinMs'))})?.value === '11000'`))
  await click('[data-save-bar] button', '放弃更改')
  await until('clean settings after discard', async () => !(await visible('[data-save-bar]')) && await checked(learning, true) && await checked(auto, true))
  check('discard restores both defaults without config changes', digest(patch) === before &&
    await cdp.evaluate(`document.querySelector(${JSON.stringify(field('tasteGraceMinMs'))})?.value === '3000'`))
  await cdp.screenshot(join(root, 'settings.png'))
  await cdp.key('Escape')
  await until('settings closed', async () => !(await visible(basics)))
}

const pageButtons = `${management} button`
const detail = `${management} .weir-ui-record-detail-pane article`
const detailButtons = `${detail} button`
const recordRows = `${management} button.weir-taste-row`
const dialog = `${management} dialog[open]`

async function ordinaryLanguage() {
  const page = await cdp.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(management)}); return { copy: el.innerText, headings: [...el.querySelectorAll('h1')].map(h => h.innerText.trim()), raw: el.querySelectorAll('pre,code').length }; })()`)
  return page.headings.length === 1 && page.headings[0] === '偏好与品味' && page.raw === 0 &&
    !/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b(?:entryId|prefer_text|legacy_source_key)\b|\{\s*"/i.test(page.copy)
}

async function manage(legacyDigest) {
  await click('button,[role="button"]', '偏好与品味')
  await until('taste management page', () => visible(management))
  await until('legacy banner', () => hasText(management, '从旧决策助手导入'))
  check('management has one h1, ordinary copy, and a legacy import banner', await ordinaryLanguage())
  await click(pageButtons, '查看导入选项')
  await until('native sync modal', () => visible(`${dialog}.weir-taste-sync-dialog`))
  await click(`${dialog}.weir-taste-sync-dialog button`, '从旧决策助手导入')
  await until('native import confirmation', () => visible(dialog))
  assert.equal(digest(legacyPath), legacyDigest)
  await click(`${dialog} button`, '开始导入')
  await until('both imported entries in the active list', async () => await hasText(recordRows, description) && await hasText(recordRows, principle))
  check('native dialog imports both legacy entries without changing the original DB SHA-256', digest(legacyPath) === legacyDigest && await ordinaryLanguage(), { sha256: legacyDigest })
  await cdp.key('Escape')
  await until('sync modal closed', async () => !(await visible(dialog)))
  await click(pageButtons, '+ 新建偏好')
  for (const [key, value] of Object.entries(tuple)) await fill(`${form} textarea[id$="-${key}"]`, value)
  await click(`${form} button[type="submit"]`, '保存')
  await until('new preference and all tuple fields', async () => await hasText(recordRows, tuple.prefer) &&
    (await Promise.all(Object.values(tuple).map(text => hasText(detail, text)))).every(Boolean))
  check('create and read full preference in the active list', await visible(`${management} nav button[aria-pressed="true"]`) && await hasText(`${management} nav button[aria-pressed="true"]`, '生效中'))
  const rowEdit = `${management} [data-taste-action="edit-row"][aria-label="编辑：${tuple.prefer}"]`
  await click(rowEdit)
  check('editor starts with placement collapsed', await visible(`${form} [data-taste-action="settings"][aria-expanded="false"]`) && !(await visible(`${form} [role="radio"]`)))
  await fill(`${form} textarea[id$="-prefer"]`, edited)
  await click(`${form} button`, '取消')
  await click(`${dialog} button`, '取消')
  check('declining discard keeps the draft', await cdp.evaluate(`document.querySelector('${form} textarea[id$="-prefer"]').value === ${JSON.stringify(edited)}`))
  await click(`${form} button`, '取消')
  await click(`${dialog} button`, '放弃更改')
  await until('discard returns to the row edit button', () => cdp.evaluate(`document.activeElement.matches(${JSON.stringify(rowEdit)})`))
  await click(recordRows, tuple.prefer)
  await click(detailButtons, '编辑')
  await fill(`${form} textarea[id$="-prefer"]`, edited)
  await click(`${form} button[type="submit"]`, '保存')
  await until('edited preference in active list', () => hasText(recordRows, edited))
  check('editing replaces the visible preference', !(await hasText(recordRows, tuple.prefer)))
  const tier = `${detail} [role="radiogroup"][aria-label="调度层级"]`
  await until('automatic tier selected', () => visible(`${tier} [data-value="auto"][aria-checked="true"]`))
  await click(`${tier} [role="radio"][data-value="hot"]`)
  await until('pinned Tier 1 radio', () => visible(`${tier} [data-value="hot"][aria-checked="true"]`))
  check('Tier 1 pin is reflected in the detail and live capacity', await visible(`${recordRows}[data-tier="hot"][aria-pressed="true"]`) &&
    await cdp.evaluate(`document.querySelector(${JSON.stringify(`${management} [role="meter"]`)})?.getAttribute('aria-valuetext').includes('手动置顶 1 条')`))
  const more = `${detail} [data-taste-action="more"]`
  await click(more, '更多')
  await click('[role="menuitem"][data-menu-value="disable"]', '停用')
  await until('disabled preference leaves active list', async () => !(await hasText(recordRows, edited)))
  await click(`${management} nav button`, '已停用与抑制', { prefix: true })
  await until('disabled preference shown in its view', () => hasText(`${management} article`, edited))
  await click(`${management} article button`, '重新启用')
  await until('re-enabled preference leaves inactive view', async () => !(await hasText(`${management} article`, edited)))
  await click(`${management} nav button`, '生效中', { prefix: true })
  await click(recordRows, edited)
  check('disable and re-enable move the same preference between views', await hasText(detail, edited))
  await click(detailButtons, '修订历史 (v', { prefix: true })
  await until('revision history includes the original tuple', () => hasText(`${detail} ol`, tuple.prefer))
  check('revision history shows the original and later versions', await hasText(`${detail} ol`, '第 1 版') && await hasText(`${detail} ol`, '第 2 版'))
  await cdp.screenshot(join(root, 'management.png'))
  await click(`${detail} ol li:last-child button`, '恢复到此版本')
  await until('restore first version', () => hasText(dialog, '第 1 版'))
  await click(`${dialog} button`, '确认恢复')
  await until('original wording restored', () => hasText(`${detail} h3.weir-taste-prefer-heading`, tuple.prefer))
  const requestDelete = async () => {
    await click(more, '更多')
    await click('[role="menuitem"][data-menu-value="delete"]', '永久删除')
  }
  await requestDelete()
  await click(`${dialog} button`, '取消')
  await until('cancel returns to More', () => cdp.evaluate(`document.activeElement.matches(${JSON.stringify(more)})`))
  check('cancel keeps the restored preference', await hasText(recordRows, tuple.prefer))
  await requestDelete()
  await until('native delete confirmation', () => visible(dialog))
  assert(await hasText(dialog, '确认永久删除这条偏好？'))
  await click(`${dialog} button`, '永久删除')
  await until('deleted preference no longer in the active list', async () => !(await hasText(recordRows, tuple.prefer)))
  check('permanent deletion removes only the confirmed preference from the rendered list', await hasText(recordRows, description) && await hasText(recordRows, principle) && digest(legacyPath) === legacyDigest)
}

function verifyStore(legacyDigest) {
  const db = new DatabaseSync(join(home, 'weir/profiles/desktop/taste/taste.db'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT prefer_text, status, user_locked FROM taste_entries ORDER BY prefer_text').all()
    check('both imports are active and locked; the deleted preference has no entry or revision rows',
      rows.length === 2 && rows.every(row => [description, principle].includes(row.prefer_text) && row.status === 'active' && row.user_locked === 1) &&
      db.prepare('SELECT count(*) AS n FROM taste_revisions').get().n === 2 && digest(legacyPath) === legacyDigest)
  } finally { db.close() }
}

async function auditRuntime() {
  const events = cdp.events.filter(event => /slot entry crashed|failed to import/i.test(JSON.stringify(event)) || event.method === 'Runtime.exceptionThrown' ||
    (event.method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(event.params.type)) ||
    (event.method === 'Log.entryAdded' && event.params.entry.level === 'error'))
  const logErrors = readFileSync(logPath, 'utf8').split('\n').filter(line =>
    /slot entry crashed|failed to import|import failed|uncaught(?: exception| error)|unhandled(?: promise)? rejection|\berror\b|\b\w+Error:/i.test(line))
  const pageError = await cdp.evaluate(`document.querySelector(${JSON.stringify(management)})?.querySelector('[role="alert"]')?.innerText ?? null`)
  writeJson('runtime-errors.json', { events, logErrors, pageError })
  check('zero renderer console errors, uncaught exceptions, Slot crashes, import or Host runtime errors',
    events.length === 0 && logErrors.length === 0 && pageError === null, { events, logErrors, pageError })
}

let failure
const onInterrupt = signal => { stopSignal = signal }
process.on('SIGINT', onInterrupt)
process.on('SIGTERM', onInterrupt)
console.log(`Desktop evidence: ${root}`)
try {
  await provePortFree()
  prepare()
  const legacyDigest = digest(legacyPath)
  const fd = openSync(logPath, 'w')
  try {
    app = spawn(binary, args, { cwd: root, env, detached: true, stdio: ['ignore', fd, fd] })
    app.on('error', error => { appError = error })
  } finally { closeSync(fd) }
  await until('owned Electron CDP listener', () => {
    if (appError || app.exitCode !== null || app.signalCode !== null) throw appError ?? new Error('Electron exited before startup')
    trackOwned()
    const listeners = portListeners()
    if (!listeners.length) return false
    assert.deepEqual(listeners, [app.pid], 'Refusing CDP connection not owned by this Electron')
    return true
  }, 60_000)
  cdp = await until('Desktop renderer CDP', () => connectCdp(port), 30_000)
  await cdp.request('Log.enable')
  await cdp.setViewport(1440, 900)
  await until('renderer UI ready', () => visible('[data-desktop-onboarding],button[aria-label="账号菜单"],button[aria-label="Account menu"]'), 60_000)
  if (await visible('[data-desktop-onboarding="credit"]')) {
    await click('[data-desktop-onboarding="credit"] button', '跳过')
    await click('button', '我知道了')
  }
  assert(!(await visible('[data-desktop-onboarding]')), 'Refusing onboarding that could select a non-fixture workspace')
  const { workspaces, environments } = JSON.parse(readFileSync(workspaceStore, 'utf8')).tables
  assert.deepEqual(Object.values(workspaces).map(row => environments[row.defaultEnvironmentId].resources[0].path), [workspace])
  const processes = trackOwned()
  writeJson('startup.json', { pid: app.pid, port, home, profile, userData, workspace, legacyPath, legacyDigest, args, target: cdp.target, processes })
  check('Desktop uses fresh HOME/DSH_HOME, lane-linked profile and owned CDP port', processes.some(p => p.pid === app.pid && p.command.includes(`--user-data-dir=${userData}`)) &&
    processes.some(p => p.ppid === app.pid && p.command.includes('dsh-desktop-host/lib/index.js') && p.command.includes(profile)))
  await settings()
  await manage(legacyDigest)
  verifyStore(legacyDigest)
} catch (error) {
  failure = error
  if (cdp) {
    try {
      await cdp.screenshot(join(root, 'failure.png'))
      writeJson('failure-dom.json', await cdp.evaluate(`({ text: document.body.innerText, buttons: Array.from(document.querySelectorAll('button')).filter(e=>e.getClientRects().length).map(e=>({text:e.innerText, label:e.getAttribute('aria-label')})) })`))
    } catch { /* Preserve the primary failure. */ }
  }
} finally {
  if (cdp) {
    try { await auditRuntime() } catch (error) { failure ??= error }
  }
  try { await stop() } catch (error) { failure = failure ? new AggregateError([failure, error]) : error }
}
if (failure) throw failure
console.log(`${checks.length}/${checks.length} Desktop checks passed`)
