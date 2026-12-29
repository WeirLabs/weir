// Run with Node 24 on macOS against the installed Desktop. No personal profile or RPC mutations.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { connectCdp, waitFor } from './cdp.mjs'
import { isDeepStrictEqual } from 'node:util'
import { phases, preference, proposal, manual, rationale, promptFor, receipt } from '../../src/scenarios/taste-auto-answer.js'
import { TasteBroker } from '../../../weir-harness/src/taste/broker.js'

const lane = fileURLToPath(new URL('../../../..', import.meta.url))
const contents = '/Applications/DeepSeek Harness.app/Contents'
const binary = join(contents, 'MacOS', 'DeepSeek Harness')
const pnpm = join(contents, 'Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs')
const port = Number(process.env.WEIR_TASTE_GUI_PORT ?? 9474)
assert.equal(process.platform, 'darwin', 'This acceptance uses the installed macOS Desktop')
assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'WEIR_TASTE_GUI_PORT must be a valid unprivileged port')
const scratch = join(lane, '.weir/taste-phase3-desktop')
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
const leaseSocket = join(lane, '.weir', `taste-${randomUUID().slice(0, 8)}.sock`)
assert(Buffer.byteLength(leaseSocket) < 104 && !existsSync(leaseSocket), 'Invalid or occupied isolated lease socket')
const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'zh_CN.UTF-8', HOME: home, DSH_HOME: home,
  DSH_AGENTS_HOME: join(root, 'agents-home'), WEIR_EDITLOCKD_SOCKET: leaseSocket,
  WEIR_IT_SCENARIO: 'taste-auto-answer', WEIR_IT_ROOT: root, WEIR_IT_TRACE: join(root, 'mock-trace.jsonl') }
const args = [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${userData}`, '--lang=zh-CN']
const checks = []
const owned = new Map()
let app, cdp, interrupted, appError
const page = 'main[data-page="weir-taste"]'
const toggle = '[data-weir-taste-toggle="weir-taste-auto-answer"]'
const editor = '[data-composer-input][contenteditable="true"]'
const questionPanel = '[data-question-key]'
const card = '[data-weir-taste-card]'
const heldForm = '[data-taste-held-form="true"]'
const dbPath = join(home, 'weir/profiles/desktop/taste/taste.db')
let seeded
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
    tables: { workspaces: { [workspaceId]: { path: workspace, title: 'Phase 3 fixture', sessionIds: [], createdAt: timestamp, updatedAt: timestamp } } },
  }))
  execFileSync('/usr/bin/git', ['init', '--quiet', workspace], { env, timeout: 5000 })
  const bundle = join(lane, 'plugins/weir-harness')
  const mocks = join(lane, 'plugins/weir-test-harness')
  // Resolve the mock export without adding the test harness bundle to the
  // profile's active bundles. The real Weir preset and its Hook stay intact.
  report('home/profiles/desktop/package.json', { name: 'dsh-profile-taste-phase3', private: true,
    dependencies: { 'weir-harness': `link:${bundle}`, 'weir-test-harness': `link:${mocks}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'weir-harness'] } },
  })
  report('home/profiles/desktop/cordis.patch.yml', [
    { id: 'agent-default-model', config: { provider: 'mock', model: 'mock-1' } },
    { id: 'agent-preset-registry', config: { default: 'weir' } },
    // Use the supported 10-second ceiling for this timed GUI fixture, leaving
    // headroom for CDP and window animation without changing the product defaults.
    { id: 'weir-settings', config: { tasteGraceMinMs: 10_000, tasteGraceMaxMs: 10_000 } },
    { insert: [{ id: 'taste-gui-mock-llm', name: 'weir-test-harness/mock-llm' }] },
  ])
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  execFileSync(process.execPath, [pnpm, 'install', '--dir', profile, '--offline', '--reporter', 'silent'], { cwd: lane, env, stdio: 'inherit', timeout: 30_000 })
  assert.equal(realpathSync(join(profile, 'node_modules/weir-harness')), bundle)
  assert.equal(realpathSync(join(profile, 'node_modules/weir-test-harness')), mocks)
  const broker = new TasteBroker({ profileContext: { name: 'desktop', home } })
  try { seeded = await broker.createEntry(preference) } finally { await broker.close() }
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
  const receipt = { mainPid: app.pid, owned: [...owned.values()], actions, remaining: trackOwned(), port, listeners: portListeners(),
    hostPort, hostListeners: hostPort ? portListeners(hostPort) : [], leaseSocket, leaseSocketRemains: existsSync(leaseSocket),
    groupRemaining: processTable().filter(row => row.pgid === app.pid), signalCode: app.signalCode, exitCode: app.exitCode }
  report('cleanup.json', receipt)
  writeFileSync(join(root, 'shutdown.log'), readFileSync(logPath, 'utf8').slice(runtimeLog.length))
  await provePortFree()
  check('exact owned PIDs exited cleanly; both ports and the lease socket closed', receipt.remaining.length === 0 && receipt.listeners.length === 0 &&
    hostPort && receipt.hostListeners.length === 0 && !receipt.leaseSocketRemains && receipt.exitCode === 0 && receipt.groupRemaining.length === 0, receipt)
}

const until = (name, predicate, timeout = 20_000) => waitFor(() => {
  if (interrupted) throw new Error(`Interrupted by ${interrupted}`)
  return predicate()
}, timeout).catch(error => { throw new Error(`${name}: ${error.message}`, { cause: error }) })
const visible = (selector, text = '') => cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible' && el.innerText.includes(${JSON.stringify(text)}))`)
async function click(selector, text = null, { prefix = false, timeout = 6000 } = {}) {
  const xy = await until(`click ${text ?? selector}`, () => cdp.evaluate(`(() => {
    const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => {
      const name = (el.getAttribute('aria-label') || el.innerText || '').trim();
      return el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
        (${text === null} || (${prefix} ? name.startsWith(${JSON.stringify(text)}) : name === ${JSON.stringify(text)}));
    });
    if (nodes.length !== 1) return null;
    const el = nodes[0]; el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`), timeout)
  await cdp.request('Input.dispatchMouseEvent', { type: 'mousePressed', ...xy, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.request('Input.dispatchMouseEvent', { type: 'mouseReleased', ...xy, button: 'left', buttons: 0, clickCount: 1 })
}
const readStore = fn => {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return fn(db) } finally { db.close() }
}
const setting = id => readStore(db => db.prepare('SELECT enabled, source FROM session_auto_answer WHERE root_session_id = ?').get(id))
const cases = id => readStore(db => db.prepare('SELECT * FROM auto_answer_cases WHERE root_session_id = ? ORDER BY created_at DESC').all(id))
const toggleAt = enabled => `${toggle}[aria-checked="${enabled}"]`
const cardAt = (state, caseId) => `${caseId ? `[data-weir-taste-card="${caseId}"]` : card}[data-taste-card-state="${state}"]`
const action = (selector, name) => `${selector} button[data-action="${name}"]`
const composer = '[data-row-key^="session:"][aria-selected="true"]'
const currentSession = () => cdp.evaluate(`document.querySelector(${JSON.stringify(composer)})?.getAttribute('data-row-key').slice(8) ?? null`)
const screenshot = name => cdp.screenshot(join(root, `${name}.png`))
let sessionA, sessionB

async function newSession(previous = null) {
  await click('button[aria-label="新建会话"]')
  await until('fresh Desktop draft', async () => (!previous || await currentSession() !== previous) && !(await visible('body', 'TASTE_FIXTURE_READY')) &&
    await cdp.evaluate(`!!document.querySelector(${JSON.stringify(editor)})?.getClientRects().length`))
  const marker = `Initialize isolated Taste Session ${previous ? 'B' : 'A'}.`
  await cdp.submit(marker)
  await until('agent finished this setup turn', async () => await visible('body', marker) && await visible('body', 'TASTE_FIXTURE_READY'))
  return until('new session selected', async () => {
    const id = await currentSession()
    return id && id !== previous && id
  })
}

const receiptText = (phase, selected) => `${receipt} ${JSON.stringify([{ id: phases[phase][0].id, selected: [selected] }])}`
const waitForReceipt = (phase, choice) => until(`agent received ${phase}: ${choice}`, () => visible('body', receiptText(phase, choice)))

async function ensureCountdown(phase) {
  await cdp.submit(promptFor(phase))
  const state = await until(`${phase} countdown UI`, () => cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(cardAt('grace_countdown'))});
    return el?.getClientRects().length && { caseId: el.dataset.weirTasteCard, text: el.innerText };
  })()`))
  assert(state.text.includes(phases[phase][0].question))
  return state.caseId
}

async function review() {
  sessionA = await newSession()
  await until('Session A default switch', () => visible(toggleAt(true), '自动代答：开'))
  const placement = await cdp.evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(toggle)});
    const input = [...document.querySelectorAll(${JSON.stringify(editor)})].find(el => el.getClientRects().length);
    if (!input) return null;
    const dock = target.getBoundingClientRect(), composer = input.getBoundingClientRect();
    return { gap: dock.top - composer.bottom, xOverlaps: dock.right > composer.left && dock.left < composer.right };
  })()`)
  check('Session A default On switch is visible immediately below the composer', placement?.gap >= 0 && placement.gap < 110 && placement.xOverlaps, placement)
  await click(toggleAt(true))
  check('Session A switches Off and persists the override in SQLite', await until('settled Off', async () =>
    await visible(toggleAt(false), '自动代答：关') && setting(sessionA)?.enabled === 0 && setting(sessionA)?.source === 'user'))

  sessionB = await newSession(sessionA)
  check('new Session B independently starts On', await until('Session B default On', () => visible(toggleAt(true), '自动代答：开')))
  await click(`[data-row-key="session:${sessionA}"]`)
  check('returning to Session A still shows Off', await until('Session A retained Off', async () => await currentSession() === sessionA && await visible(toggleAt(false), '自动代答：关')))

  await cdp.submit(promptFor('gui-native'))
  check('Off leaves the native question active and renders zero Taste cards', await until('native question panel', () => visible(questionPanel, phases['gui-native'][0].question)) &&
    await cdp.evaluate(`document.querySelectorAll(${JSON.stringify(card)}).length === 0`))
  await screenshot('native-question')
  await click(`${questionPanel} button[role="radio"]`, manual)
  await until('native choice checked', () => cdp.evaluate(`document.querySelector(${JSON.stringify(`${questionPanel} [role="radio"][aria-label="${manual}"]`)})?.getAttribute('aria-checked') === 'true'`))
  await click(`${questionPanel} footer button`, '提交')
  check('native radio selection submits to the agent without a Taste receipt', await waitForReceipt('gui-native', manual) &&
    !(await visible(questionPanel)) && cases(sessionA).length === 0 && await cdp.evaluate(`document.querySelectorAll(${JSON.stringify(card)}).length === 0`))

  await click(`[data-row-key="session:${sessionB}"]`)
  await until('Session B resumed', async () => await currentSession() === sessionB && await visible(toggleAt(true), '自动代答：开'))
  const heldId = await ensureCountdown('gui-held')
  const countdown = cardAt('grace_countdown', heldId)
  const markup = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(countdown)});
    const progress = el.querySelector('[role="progressbar"]');
    const buttons = Object.fromEntries(['apply-now', 'hold'].map(action => {
      const button = el.querySelector('button[data-action="' + action + '"]');
      const r = button.getBoundingClientRect(), points = [[r.left + r.width / 2, r.top + r.height / 2],
        [r.left + 3, r.top + r.height / 2], [r.right - 3, r.top + r.height / 2], [r.left + r.width / 2, r.top + 3], [r.left + r.width / 2, r.bottom - 3]];
      return [action, { name: button.innerText, height: r.height, hit: points.every(([x,y]) => button.contains(document.elementFromPoint(x,y))),
        fullyInViewport: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }];
    }));
    return { progress: !!progress?.getClientRects().length, buttons };
  })()`)
  check('grace card has a visible progressbar and two unclipped, prominent hit targets ≥36px', markup.progress &&
    Object.values(markup.buttons).every(item => item.height >= 36 && item.hit && item.fullyInViewport) &&
    markup.buttons['apply-now'].name.startsWith('立即应用') && markup.buttons.hold.name === '停下，由我决定' && !(await visible(questionPanel)), markup)
  await screenshot('grace-countdown')
  await click(action(countdown, 'hold'))
  const held = cardAt('held', heldId)
  await until('held form', () => visible(`${held} ${heldForm}`))
  const radio = (selection, suffix = '') => `${held} ${heldForm} input[type="radio"][value="${selection}"]${suffix}`
  check('held form has the proposed radio prefilled and no countdown progressbar', await cdp.evaluate(`!!document.querySelector(${JSON.stringify(radio(proposal, ':checked'))}) && !document.querySelector(${JSON.stringify(`${held} [role="progressbar"]`)})`))
  await screenshot('held')
  await delay(1500)
  check('held stays unanswered after 1.5 seconds with no Host deadline', await visible(`${held} ${heldForm}`) && cases(sessionB).some(item =>
    item.case_id === heldId && item.state === 'held' && item.grace_deadline_at === null) && !(await visible('body', receiptText('gui-held', proposal))))
  await click(radio(manual))
  await click(action(held, 'submit-held'))
  check('manual submit completes the turn and leaves an applied receipt with the edited answer', await waitForReceipt('gui-held', manual) &&
    await until('applied override', () => visible(cardAt('applied', heldId), manual)))
  await cdp.evaluate(`document.querySelector(${JSON.stringify(cardAt('applied', heldId))}).scrollIntoView({ block: 'center' })`)
  await screenshot('held-and-applied')

  const applyId = await ensureCountdown('gui-apply')
  const applyState = cardAt('grace_countdown', applyId)
  const applyRow = cases(sessionB).find(row => row.case_id === applyId)
  await click(action(applyState, 'apply-now'))
  check('apply-now ends the second countdown before its deadline and delivers the proposal', await waitForReceipt('gui-apply', proposal) &&
    await until('applied proposal', () => visible(cardAt('applied', applyId), proposal)) &&
    applyRow?.grace_deadline_at != null && cases(sessionB).find(row => row.case_id === applyId)?.updated_at < applyRow.grace_deadline_at)

  const disclosure = 'button[data-turn-process="3"]'
  const cardLayout = () => cdp.evaluate(`(() => {
    const cards = [...document.querySelectorAll(${JSON.stringify(card)})];
    return { expanded: document.querySelector(${JSON.stringify(disclosure)})?.getAttribute('aria-expanded'),
      cards: cards.map(el => ({ caseId: el.dataset.weirTasteCard, visible: el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible' })) };
  })()`)
  const unique = value => value.cards.length === 2 && value.cards.every(item => item.visible) &&
    isDeepStrictEqual(value.cards.map(item => item.caseId).sort(), [heldId, applyId].sort())
  const folded = await until('standard/compact turn folded by default', async () => {
    const value = await cardLayout()
    return value.expanded === 'false' && value
  })
  // The receipt can appear before the turn finishes folding. Click only after
  // the final layout is committed so the card cannot move under the pointer.
  await click(action(cardAt('applied', applyId), 'acknowledge'))
  check('acknowledging the applied card updates its feedback badge', await until('acknowledged feedback', () => visible(cardAt('applied', applyId), '已认可')))
  check('both receipts remain visible and unique while the completed turn is folded', unique(folded), folded)
  await click(disclosure)
  const open = await until('turn process expanded', async () => {
    const value = await cardLayout()
    return value.expanded === 'true' && value
  })
  await click(disclosure)
  const closed = await until('turn process refolded', async () => {
    const value = await cardLayout()
    return value.expanded === 'false' && value
  })
  check('expanding and collapsing Turn process never duplicates or hides Taste cards', unique(open) && unique(closed), { open, closed })

  await click('button,[role="button"]', '偏好与品味')
  await click(`${page} nav button`, '代答记录', { prefix: true })
  const record = '[data-taste-history] article'
  const why = '.weir-ui-disclosure-trigger[aria-expanded="false"]'
  await until('two collapsed rationales', () => cdp.evaluate(`document.querySelectorAll('${record} ${why}').length === 2`))
  check('history initially hides both rationales', !(await visible(record, rationale)))
  for (const position of ['first', 'last']) await click(`${record}:${position}-of-type ${why}`, '依据')
  const history = await until('rendered history entries', () => cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-taste-history] article')];
    if (rows.length !== 2) return null;
    return rows.map(row => ({ state: row.dataset.historyState, time: row.querySelector('time')?.dateTime,
      title: row.querySelector('h2')?.innerText, text: row.innerText,
      answers: [...row.querySelectorAll('.weir-taste-history-answer[data-applied="true"] .weir-taste-history-answer-value')].map(el => el.innerText),
      chips: [...row.querySelectorAll('.weir-taste-cited-chips button')].map(el => el.innerText) }));
  })()`))
  check('fourth tab shows newest-first cases, applied states, answers, rationale and cited preference chips',
    history[0].time > history[1].time && history[0].title === phases['gui-apply'][0].question && history[1].title === phases['gui-held'][0].question &&
    history.every((row, index) => row.state === 'applied' && row.text.includes(rationale) && row.chips.includes(preference.prefer) &&
      row.text.split(row.title).length === 2 && row.text.includes('已应用回答') && isDeepStrictEqual(row.answers, [index ? manual : proposal])), history)
  await screenshot('history-tab')
  report('session-evidence.json', { sessionA, sessionB, heldId, applyId, folded, open, closed, history })
}

function verifyPersisted() {
  const rows = cases(sessionB)
  const stored = { sessionA, sessionB, toggleA: setting(sessionA), toggleB: setting(sessionB), casesA: cases(sessionA), casesB: rows }
  report('sqlite.json', stored)
  check('cold SQLite confirms two independent overrides/defaults and only the two real Session B cards',
    stored.toggleA?.enabled === 0 && stored.toggleA.source === 'user' && stored.toggleB?.enabled === 1 && stored.toggleB.source === 'default' &&
    !stored.casesA.length && rows.length === 2 && rows[0].feedback_state === 'acknowledged' && rows[1].feedback_state === 'overridden' &&
    rows[0].call_id === 'taste-gui-apply' && rows[1].call_id === 'taste-gui-held' &&
    rows.every(item => item.state === 'applied' && isDeepStrictEqual(JSON.parse(item.cited_entry_ids_json), [seeded.entryId])), stored)
  check('the required screenshots were captured from the real Desktop', ['grace-countdown', 'held-and-applied', 'history-tab']
    .every(name => readFileSync(join(root, `${name}.png`)).subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))))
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
process.on('SIGINT', () => { interrupted = 'SIGINT' })
process.on('SIGTERM', () => { interrupted = 'SIGTERM' })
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
    await click('[data-desktop-onboarding="credit"] button', '跳过')
    await click('button', '我知道了')
  }
  assert(!(await visible('[data-desktop-onboarding]')), 'Refusing onboarding that could select a non-fixture workspace')
  const { workspaces, environments } = JSON.parse(readFileSync(workspaceStore, 'utf8')).tables
  assert.deepEqual(Object.values(workspaces).map(row => environments[row.defaultEnvironmentId].resources[0].path), [workspace])
  const processes = trackOwned()
  report('startup.json', { pid: app.pid, target: cdp.target, port, profile, home, userData, workspace, args, leaseSocket, processes })
  check('Desktop is bound to the isolated profile, pre-registered lane workspace and owned CDP listener',
    processes.some(p => p.pid === app.pid && p.command.includes(`--user-data-dir=${userData}`)) &&
    processes.some(p => p.ppid === app.pid && p.command.includes('dsh-desktop-host/lib/index.js') && p.command.includes(profile)))
  await review()
} catch (error) {
  failure = error
  if (cdp) {
    try {
      await cdp.screenshot(join(root, 'failure.png'))
      report('failure-dom.json', await cdp.evaluate(`({ text: document.body.innerText, editors: [...document.querySelectorAll('[data-composer-input]')].map(e => e.outerHTML.slice(0,700)), rows: [...document.querySelectorAll('[data-row-key]')].map(e => [e.getAttribute('data-row-key'),e.getAttribute('aria-selected')]), buttons: [...document.querySelectorAll('button')].filter(e => e.getClientRects().length).map(e => ({text: e.innerText, label: e.getAttribute('aria-label'), attr: [...e.attributes].map(a => [a.name, a.value])})) })`))
    } catch { /* Preserve the primary failure. */ }
  }
} finally {
  if (cdp) {
    try { await auditRuntime() } catch (error) { failure = failure ? new AggregateError([failure, error]) : error }
  }
  try { await stop() } catch (error) { failure = failure ? new AggregateError([failure, error]) : error }
  if (!failure) {
    try { verifyPersisted() } catch (error) { failure = error }
  }
}
if (failure) throw failure
console.log(`${checks.length}/${checks.length} Desktop Phase 3 checks passed`)
