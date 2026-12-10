// Manual macOS Desktop QA. The stock confirmation button is the only update trigger.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectCdp, waitFor } from '../taste/cdp.mjs'
import { cli, contents, launchDesktop, redact, reservePort } from './desktop.mjs'
import { candidateSnapshot, classifyCandidate, prepareCandidate, probeCandidate, restartDiagnostics, seedCandidate } from './candidate.mjs'

const mode = process.argv[2]
const probe = process.argv[3] === '--candidate-probe'
assert(process.argv.length === (probe ? 4 : 3) && ['mounted', 'idle'].includes(mode), 'Usage: node run.mjs mounted|idle [--candidate-probe]')
assert.equal(process.platform, 'darwin')
const from = process.env.WEIR_QA_FROM ?? '2.7.3'
const to = process.env.WEIR_QA_TO ?? '2.7.4'
const expect = process.env.WEIR_QA_EXPECT ?? (probe || mode === 'idle' ? 'applied' : 'rollback')
assert(!probe || expect === 'applied', 'Candidate probe requires applied; restart-required is diagnostic only')
assert([from, to].every(version => /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i.test(version)) && from !== to, 'Use distinct exact versions')
assert(['rollback', 'applied'].includes(expect), 'Expected result must be rollback or applied')
const registry = new URL(process.env.WEIR_QA_REGISTRY ?? 'https://registry.npmjs.org/')
assert(registry.href === 'https://registry.npmjs.org/' || (registry.protocol === 'http:' && registry.hostname === '127.0.0.1' &&
  registry.port && registry.port !== '59720' && registry.href === registry.origin + '/'), 'Use public npm or a private loopback registry origin')

const version = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleShortVersionString', join(contents, 'Info.plist')], { encoding: 'utf8' }).trim()
assert.equal(version, '0.2.2-rc.5', 'Wrong installed Desktop version')
const base = join(import.meta.dirname, '.qa')
mkdirSync(base, { mode: 0o700, recursive: true })
assert.equal(realpathSync(base), base, 'Evidence path must stay inside fixture')
const root = mkdtempSync(join(base, `${mode}-`))
const [home, dshHome, userData, workspace, tmp] = ['home', 'dsh', 'userData', 'workspace', 'tmp'].map(name => join(root, name))
const profile = join(dshHome, 'profiles/desktop')
const store = join(dshHome, 'storages')
// Darwin sockaddr_un is short. Both the Desktop Host (spawn cwd) and its
// lease daemon (inherited cwd) resolve this basename inside the private profile.
const socketName = `qa-${randomUUID()}.sock`
const leaseSocket = join(profile, socketName)
const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', HOME: home, CFFIXED_USER_HOME: home, ZDOTDIR: home,
  DSH_HOME: dshHome, DSH_AGENTS_HOME: join(root, 'agents'), TMPDIR: tmp, WEIR_EDITLOCKD_SOCKET: socketName,
  npm_config_registry: registry.href }
const pkg = 'weir-harness'
const card = `[data-plugin-package="${pkg}"]`
const detail = `[data-plugin-detail="${pkg}"]`
const save = (name, data) => writeFileSync(join(root, name), redact(`${JSON.stringify(data, null, 2)}\n`))
const json = path => JSON.parse(readFileSync(path, 'utf8'))
let desktop, cdp, interrupted
let candidateResult, restartReason
const deadline = async (operation, label, ms = 12_000) => {
  let timer
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`CDP deadline: ${label}`)), ms)
    })])
  } finally { clearTimeout(timer) }
}
const evaluate = expression => deadline(cdp.evaluate(expression), 'renderer evaluation')
const request = (method, params) => deadline(cdp.request(method, params), method)
const onInterrupt = signal => { interrupted = signal }
process.on('SIGINT', onInterrupt)
process.on('SIGTERM', onInterrupt)
const until = (label, fn, ms = 25_000) => waitFor(() => interrupted ? false : fn(), ms).catch(error => {
  throw new Error(`${label}: ${interrupted ?? error.message}`, { cause: error })
})
const screenshot = name => deadline(cdp.screenshot(join(root, name + '.png')), 'screenshot ' + name)
const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`)

function prepare() {
  for (const dir of [home, userData, workspace, tmp, profile, store]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (probe) prepareCandidate(dshHome)
  const timestamp = new Date().toISOString()
  const workspaceId = randomUUID()
  save('dsh/storages/workspace.json', { unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [workspaceId], defaultWorkspaceId: workspaceId },
    tables: { workspaces: { [workspaceId]: { path: workspace, title: 'Registry update QA', sessionIds: [], createdAt: timestamp, updatedAt: timestamp } } },
  })
  // Equivalent to DesktopProjectManager's empty Desktop profile; nothing copied
  // from a user's profile, linked from this repo, or supplied by a test bundle.
  save('dsh/profiles/desktop/package.json', { name: 'dsh-profile-desktop', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } })
  save('dsh/profiles/desktop/cordis.patch.yml', registry.hostname === '127.0.0.1' ? [{ id: 'plugin-manager', config: { registry: registry.href, fallbackRegistries: [] } }] : [])
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  writeFileSync(join(profile, '.npmrc'), `registry=${registry.href}\n`)
  const args = ['plugin', '--profile', 'desktop', 'add', `${pkg}@${from}`]
  const result = spawnSync(cli, args, { cwd: workspace, env, encoding: 'utf8', timeout: 90_000 })
  save('baseline-cli.json', { cli, args, exitCode: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error?.message })
  assert.equal(result.status, 0, 'Baseline CLI install failed; see baseline-cli.json')
  diskVersion(from)
}

function diskVersion(expected) {
  const dir = realpathSync(join(profile, 'node_modules', pkg))
  assert(dir.startsWith(join(profile, 'node_modules') + '/'), 'Weir resolves outside the isolated registry profile')
  const installed = json(join(dir, 'package.json'))
  const manifest = json(join(profile, 'package.json'))
  assert.equal(installed.name, pkg)
  if (expected !== undefined) assert.equal(installed.version, expected)
  assert.equal(manifest.dependencies[pkg], installed.version, 'Expected the exact installed dependency, not a link or range')
  assert(manifest.dsh.profile.bundles.includes(pkg), 'Weir is not selected in Desktop profile')
  assert(!Object.hasOwn(manifest.dependencies, 'weir-test-harness'), 'No development test bundle permitted')
  return { directory: dir, version: installed.version, dependency: manifest.dependencies[pkg], selected: true }
}

// Only preparation/verification RPCs. The Electron scheme supplies the QA
// Host's own authentication; no cookie, token, or personal Host is accessed.
async function rpc(method, args) {
  assert(['pluginManager/listBundles', 'session/create', 'session/list', 'weirCapabilities/receipt'].includes(method) ||
    probe && ['weirCapabilities/list', 'weirCapabilities/defaultGet', 'commands/execute', 'settings/describe', 'settings/update', 'agentPresets/list'].includes(method))
  const request = { type: 'client-request', rpcId: randomUUID(), method, payload: { args } }
  const response = await evaluate(`(async () => {
    if (location.origin !== 'dsh-app://app') throw Error('Not Desktop product renderer');
    const res = await fetch(${JSON.stringify('/api/' + method)}, { method: 'POST', headers: {'content-type': 'application/json'},
      body: ${JSON.stringify(JSON.stringify(request))}, signal: AbortSignal.timeout(10000) });
    return { status: res.status, body: await res.json() };
  })()`)
  if (probe) {
    const name = `rpc-${request.rpcId}.json`
    // Don't save unrelated settings namespaces (even in the fresh profile).
    if (method === 'settings/describe' && response.body?.result?.value?.namespaces) {
      response.body.result.value.namespaces = response.body.result.value.namespaces.filter(ns => ['weir-settings', 'agent-preset-registry'].includes(ns.ns))
    }
    save(name, { request, response })
  }
  assert.equal(response.status, 200, `${method}: ${JSON.stringify(response.body)}`)
  const result = unwrap(response.body)
  assert.equal(result.ok, true, `${method}: ${JSON.stringify(result)}`)
  return result.value
}
const unwrap = body => body.type === 'server-response' ? body.result : body
async function inventory() {
  const bundles = (await rpc('pluginManager/listBundles', {})).filter(bundle => bundle.name === pkg)
  assert.equal(bundles.length, 1)
  return bundles[0]
}
function checkBundle(bundle, expected) {
  assert.equal(bundle.version, expected)
  assert.equal(bundle.installed, true)
  assert.equal(bundle.enabled, true)
  assert.equal(bundle.availability, 'profile')
}

async function sessionFacts() {
  const { items, nextCursor } = await rpc('session/list', { _request: {} })
  assert(!nextCursor, 'Unexpected pagination in the fresh QA workspace')
  return items.map(({ sessionId, agentAvailable, running, projections }) => ({
    sessionId, agentAvailable, running, preset: projections.values.agentPreset,
  }))
}

const buttons = 'button,[role="button"],[role="menuitem"]'
const clicks = []
async function click(label, selector, names = [], closesTarget = false) {
  const hit = await until(label, () => evaluate(`(() => {
    const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => {
      const names = ${JSON.stringify(names)};
      return el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
        (!names.length || [el.getAttribute('aria-label'), el.innerText.trim()].some(name => names.includes(name)));
    });
    if (nodes.length !== 1) return null;
    const el = nodes[0];
    el.scrollIntoView({block:'center', inline:'nearest'});
    const {left, top, width, height} = el.getBoundingClientRect(), x = left + width/2, y = top + height/2;
    return el.contains(document.elementFromPoint(x,y)) ? {x,y,text:el.innerText.trim(),aria:el.getAttribute('aria-label'),tag:el.tagName} : null;
  })()`))
  // Observe the actual input's trust and hit target, without modifying its
  // handlers/default behavior. The CDP helper retains the exact input packets.
  const marker = `weir-qa-click:${randomUUID()}`
  await evaluate(`document.addEventListener('click', event => {
    const el = event.target.closest(${JSON.stringify(buttons)});
    console.debug(${JSON.stringify(marker)}, JSON.stringify({ trusted:event.isTrusted, x:event.clientX, y:event.clientY,
      text:el?.innerText.trim(), aria:el?.getAttribute('aria-label'), at:Date.now() }));
  }, {capture:true, once:true})`)
  const { x, y } = hit
  const index = cdp.inputPackets.length
  for (const [type, buttons] of [['mouseMoved', 0], ['mousePressed', 1], ['mouseReleased', 0]]) {
    const input = { type, x, y, buttons, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) }
    // The welcome window can be destroyed before the release is acknowledged.
    if (closesTarget && type === 'mouseReleased') void cdp.request('Input.dispatchMouseEvent', input).catch(() => {})
    else await request('Input.dispatchMouseEvent', input)
  }
  const observed = await until(`trusted ${label} click`, () => {
    const event = cdp.events.find(item => item.method === 'Runtime.consoleAPICalled' && item.params.args[0]?.value === marker)
    return event && JSON.parse(event.params.args[1].value)
  }, 5000)
  clicks.push({ label, selector, hit, observed, packets: cdp.inputPackets.slice(index) })
  save('clicks.json', clicks)
  assert(observed?.trusted && observed.text === hit.text && observed.aria === hit.aria, `Missing trusted click on ${label}`)
  return observed
}

const updateMethod = 'pluginManager/updateBundle'
const pageUrl = 'dsh-app://app/'
const updateUrl = pageUrl + 'api/' + updateMethod
async function updateResponse(events, confirmed) {
  // Observe only the matched stock HTTP request and response; no interception or replay.
  const rpc = await until('stock update request and response (CDP Network)', async () => {
    const matches = events.filter(event => event.method === 'Network.requestWillBeSent' && event.params.request.method === 'POST' &&
      event.params.request.url === updateUrl)
    assert(matches.length <= 1, 'Duplicate native update requests')
    if (!matches.length) return null
    const { requestId, request: sent, wallTime } = matches[0].params
    if (!events.some(event => event.method === 'Network.loadingFinished' && event.params.requestId === requestId)) return null
    const received = events.find(event => event.method === 'Network.responseReceived' && event.params.requestId === requestId)
    const { body, base64Encoded } = await request('Network.getResponseBody', { requestId })
    const data = sent.postData ?? (await request('Network.getRequestPostData', { requestId })).postData
    return { transport: 'HTTP', requestId, at: wallTime * 1000, url: sent.url, status: received?.params.response.status,
      request: JSON.parse(data), response: JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString() : body) }
  }, 100_000)
  save('native-rpc.json', rpc)
  assert.equal(rpc.status, 200)
  assert(rpc.at >= confirmed.at - 50, 'Update request preceded trusted confirm click')
  assert.equal(rpc.request.method, updateMethod)
  assert.equal(rpc.request.rpcId, rpc.response.rpcId)
  assert.equal(rpc.request.payload.args.name, pkg)
  assert.equal(rpc.request.payload.args.version, to)
  const answer = unwrap(rpc.response)
  assert.equal(answer.ok, true)
  save('update-result.json', answer.value)
  return answer.value
}

async function run() {
  const port = await reservePort()
  save('run.json', { mode, from, to, expect, registry: registry.href, version, home, dshHome, userData, profile, workspace, leaseSocket, port, ...(probe && { candidateProbe: true }) })
  prepare()
  desktop = launchDesktop({ root, profile, userData, leaseSocket, env, port, save })
  await until('owned Desktop CDP and child Host listeners', () => desktop.identity(), 45_000)
  const connect = allowed => until('owned Desktop renderer connection', async () => {
    assert(desktop.identity(), 'Desktop/Host ownership lost')
    const connection = await deadline(connectCdp(port), 'connect to owned renderer')
    const { url } = connection.target
    if (allowed(url)) return connection
    connection.close()
    throw new Error(`Unexpected CDP page: ${url}`)
  })
  const welcome = url => url === 'file:///Applications/DeepSeek%20Harness.app/Contents/Resources/app.asar/renderer/welcome.html'
  cdp = await connect(url => url.startsWith(pageUrl) || welcome(url))
  if (welcome(cdp.target.url)) {
    // The stock Later button is nested under Add API Key. No key is entered.
    await click('open stock Add API Key screen', 'button#api-key')
    await click('skip credential setup', 'button#skip-key', [], true)
    cdp.close()
    cdp = await connect(url => url.startsWith(pageUrl))
  }
  if (probe) await request('Network.enable')
  await deadline(cdp.setViewport(1250, 850), 'set viewport')
  await until('Desktop application document', () => evaluate(`location.origin === 'dsh-app://app'`))
  if (await evaluate(`Boolean(document.querySelector('[data-desktop-onboarding="credit"]'))`)) {
    await click('skip onboarding credit', '[data-desktop-onboarding="credit"] button', ['Skip', '跳过'])
    await click('dismiss credit notice', buttons, ['Got it', '我知道了'])
  }
  const beforeList = await inventory()
  checkBundle(beforeList, from)
  const beforeDisk = diskVersion(from)
  let session = null
  if (mode === 'mounted') {
    const created = await rpc('session/create', { request: { cwd: workspace, agentPreset: 'weir' } })
    assert(created.sessionId, 'Session creation did not return a session ID')
    const receipt = await rpc('weirCapabilities/receipt', { sessionId: created.sessionId })
    assert(receipt, 'Weir did not mount for this old session')
    session = { created, receipt }
  }
  const sessionsBefore = await sessionFacts()
  save('session.json', { mode, created: session, before: sessionsBefore })
  assert(sessionsBefore.every(item => !item.running), 'No model turn may run in either fixture')
  const mounted = sessionsBefore.filter(item => item.agentAvailable && /^weir(?:$|-)/.test(item.preset ?? ''))
  assert.deepEqual(mounted.map(item => item.sessionId), session ? [session.created.sessionId] : [], 'Expected exactly the chosen mounted Weir session (or none)')
  if (session) assert.equal(mounted[0].preset, 'weir')
  const seed = probe && await seedCandidate(rpc, save, session?.created.sessionId)
  const preUpdateRevision = probe && candidateSnapshot(beforeDisk.directory).revision
  await click('stock Plugins panel', buttons, ['Plugins', '插件'])
  await click('installed Weir card', `${card} button[aria-describedby]`)
  await click('expand available versions', `${detail} [data-plugin-versions] button[aria-expanded="false"]`)
  const beforeText = await text(detail)
  assert.match(await text(`${detail} [data-plugin-version="${from}"]`), /Installed|已安装/)
  await screenshot('before')
  const identity = async () => {
    const owner = desktop.identity()
    assert(owner, 'Owned Host no longer serving Desktop')
    const { targetInfo } = await request('Target.getTargetInfo')
    // In this Electron build the page target is the primary BrowserWindow's
    // webContents; its target ID plus root frame/loader pin window and document.
    const { frame } = (await request('Page.getFrameTree')).frameTree
    assert.equal(targetInfo.targetId, cdp.target.id)
    return { ...owner, targetId: targetInfo.targetId, frameId: frame.id, loaderId: frame.loaderId,
      document: await evaluate('({ origin: location.origin, timeOrigin: performance.timeOrigin })') }
  }
  const before = await identity()
  save('before.json', { ui: beforeText, list: beforeList, disk: beforeDisk, identity: before })
  if (!probe) await request('Network.enable')
  const preUpdateResources = probe && await evaluate('performance.getEntriesByType("resource").map(entry => entry.name)')
  const updateEventsAt = cdp.events.length
  await click('stock exact-version Update', `${detail} [data-plugin-version="${to}"] button`, ['Update', '更新', `Update to ${to}`, `更新到 ${to}`])
  const confirmSelector = '[data-plugin-update="confirm"]'
  const confirm = await until('native confirmation', () => text(confirmSelector))
  assert(confirm.includes(from) && confirm.includes(to))
  await screenshot('confirm')
  save('confirm.json', { ui: confirm })
  assert(!cdp.events.slice(updateEventsAt).some(event => event.method === 'Network.requestWillBeSent' && event.params.request.url === updateUrl),
    'The stock update should not start before confirmation')
  const confirmed = await click('stock Update confirmation', '[role="dialog"] button', ['Update', '更新'])
  const result = await updateResponse(cdp.events, confirmed)
  if (probe) {
    candidateResult = classifyCandidate(result)
    if (candidateResult === 'diagnostic: restart-required') {
      restartReason = result.result.restartReason
      assert.deepEqual(await identity(), before, 'Original window/document or live Host changed')
      await restartDiagnostics({ rpc, save, inventory, diskVersion, sessionFacts, workspace, oldId: session?.created.sessionId, restartReason })
    }
  }
  const done = await until('native result dialog', () => text('[data-plugin-update="done"]'), 15_000)
  save('outcome.json', { ui: done })
  await screenshot('outcome')
  await click('dismiss native result', '[role="dialog"] button', ['Done', '完成'])
  const afterList = await inventory()
  const expectedVersion = candidateResult === 'diagnostic: restart-required' ? diskVersion().version : expect === 'rollback' ? from : to
  const after = await identity()
  const afterText = await until('stock panel reflects installed version', async () => {
    return evaluate(`(() => {
      const panel = document.querySelector(${JSON.stringify(detail)});
      return panel?.innerText.split('\\n').includes(${JSON.stringify('v' + expectedVersion)}) && panel.innerText;
    })()`)
  })
  await screenshot('after')
  save('after.json', { ui: afterText, list: afterList, disk: diskVersion(expectedVersion), identity: after })
  assert.deepEqual(after, before, 'Original window/document or live Host changed')
  checkBundle(afterList, expectedVersion)
  const sessionsAfter = await sessionFacts()
  save('session.json', { mode, created: session, before: sessionsBefore, after: sessionsAfter })
  if (candidateResult === 'diagnostic: restart-required') {
    assert.equal(result.from, from)
    assert.equal(result.to, to)
    assert(restartReason, 'Missing native restart reason')
    assert(!done.includes(`Updated to ${to}`) && !done.includes(`已更新到 ${to}`), 'Restart UI claimed success')
    return
  }
  if (session) assert(sessionsAfter.some(item => item.sessionId === session.created.sessionId && item.agentAvailable && item.preset === 'weir'), 'The original mounted session was lost')
  assert.equal(result.from, from)
  assert.equal(result.to, to)
  assert.equal(result.step, 'install')
  assert.equal(result.result.stage, 'enable')
  assert.equal(result.result.packageResult.exitCode, 0, 'This is a package/install failure, not the expected regression')
  if (expect === 'rollback') {
    assert.equal(mode, 'mounted', 'Only the mounted regression may count as red')
    assert.equal(result.result.application, 'failed')
    assert.match(result.result.error.diagnostic, /renderTasteDelta/)
    assert.equal(result.restore?.version, from)
    assert.equal(result.restore?.enabled, true)
    assert.equal(result.restore?.packageResult.exitCode, 0)
    assert(!['failed', 'cancelled'].includes(result.restore?.application))
    assert(done.includes(`restored ${from}`) || done.includes(`已恢复到 ${from}`))
  } else {
    assert.equal(result.result.application, 'applied')
    assert.equal(result.result.restartReason, undefined)
    assert.equal(result.restore, undefined)
    assert(done.includes(`Updated to ${to}`) || done.includes(`已更新到 ${to}`))
  }
  if (probe) {
    const assertIdentity = async () => {
      const current = await identity()
      assert.deepEqual(current, before, 'Original window/document or live Host changed')
      return current
    }
    await probeCandidate({ rpc, save, until, evaluate, request, screenshot, click, buttons, assertIdentity,
      dshHome, sessionFacts,
      events: cdp.events, seed, oldId: session?.created.sessionId, workspace, installed: diskVersion(to).directory,
      preUpdateRevision, preUpdateResources })
  }
}

console.log(`Evidence: ${root}`)
let failure
try { await run() } catch (error) {
  failure = error
  if (cdp) {
    try {
      await screenshot('failure')
      save('failure-ui.json', await evaluate(`({ url: location.href, text: document.body.innerText,
        buttons: [...document.querySelectorAll('button,[role="button"]')].filter(el => el.getClientRects().length).map(el => [el.innerText, el.getAttribute('aria-label')]) })`))
    } catch { /* Keep the primary error. */ }
  }
} finally {
  cdp?.close()
  try { await desktop?.stop() } catch (error) { failure = failure ? new AggregateError([failure, error]) : error }
}
if (failure) {
  save('verdict.json', { mode, verdict: 'fixture-or-unexpected-result', ...(probe && { native: candidateResult, restartReason }), error: redact(failure.stack), causes: failure.errors?.map(error => redact(error.stack)) })
  console.error(redact(failure.stack))
  process.exitCode = 2
} else if (probe && candidateResult === 'diagnostic: restart-required') {
  save('verdict.json', { mode, verdict: candidateResult, restartReason })
  console.log(`${mode}: ${candidateResult}`)
  process.exitCode = 2
} else if (probe) {
  const verdict = mode === 'mounted' ? 'applied' : 'applied control: no mounted predecessor'
  save('verdict.json', { mode, verdict, candidateProbe: true })
  console.log(`${mode}: ${verdict}`)
} else {
  const verdict = expect === 'rollback' ? 'product-rollback-reproduced' : 'applied'
  save('verdict.json', { mode, verdict })
  console.log(`${mode}: ${verdict}`)
}
