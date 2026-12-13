import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// A restore is never an upgrade, even if the restoration itself requests restart.
export function classifyCandidate(update, { from, to, registry }, ui, installed) {
  assert.equal(update.restore, undefined, 'Native update restored the predecessor')
  const result = update.result
  const application = result?.application
  assert(application === 'applied' || application === 'restart-required', `Unexpected native activation ${application ?? 'result'}: ${result?.error?.diagnostic ?? ''}`)
  assert.equal(update.from, from)
  assert.equal(update.to, to)
  assert.equal(update.step, 'install')
  assert.equal(result.stage, 'enable')
  assert.equal(result.packageResult?.exitCode, 0, 'Native package install did not succeed')
  assert.equal(result.bundle, 'weir-harness')
  assert.equal(result.version, to)
  assert.equal(result.enabled, true)
  assert.equal(result.error, undefined)
  assert.deepEqual(result.registries, [registry === 'https://registry.npmjs.org/' ? null : registry], 'Unexpected native update registry')
  assert.equal(installed, to, 'Expected the target only on disk')
  const [title] = ui.split('\n')
  if (application === 'restart-required') {
    assert(result.restartReason, 'Missing native restart reason')
    assert([`${to} installed; it takes effect after a restart`, `已安装 ${to}，重启后生效`].includes(title), 'Missing exact native restart notice')
  } else {
    assert.equal(result.restartReason, undefined)
    assert([`Updated to ${to}`, `已更新到 ${to}`].includes(title), 'Missing exact native applied notice')
  }
  return application
}

const marker = 'registry-qa-readback'
const receiptCommand = '/capabilities receipt'

export function prepareCandidate(dshHome) {
  const dir = join(dshHome, 'skills', marker)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${marker}\ndescription: Inert registry update QA marker.\n---\nRegistry upgrade probe only.\n`, { flag: 'wx' })
}

async function preferences(rpc) {
  const { namespaces } = await rpc('settings/describe', {})
  const { presets } = await rpc('agentPresets/list', {})
  const settings = namespaces.find(({ ns }) => ns === 'weir-settings')
  const preset = namespaces.find(({ ns }) => ns === 'agent-preset-registry')
  const defaults = presets.filter(({ isDefault }) => isDefault).map(({ id }) => id)
  assert(settings && preset && defaults.length === 1, 'Missing Weir settings or Host default preset')
  return { settings, preset, defaults }
}

export async function seedCandidate(rpc, save, sessionFacts, oldId) {
  const before = await preferences(rpc)
  assert.equal(before.settings.user?.notifyEnabled, undefined)
  assert.equal(before.preset.user?.selectedDefault, undefined)
  assert.equal(before.settings.value.notifyEnabled, true, 'Expected the stock setting before seeding')
  const selectedDefault = 'minimal' // Non-Weir so the idle control stays idle.
  assert.notEqual(selectedDefault, before.defaults[0])
  await rpc('settings/update', { ns: before.settings.ns, patch: { notifyEnabled: false }, expectedRevision: before.settings.revision })
  await rpc('settings/update', { ns: before.preset.ns, patch: { selectedDefault }, expectedRevision: before.preset.revision })
  const seeded = await preferences(rpc)
  assert.equal(seeded.settings.user.notifyEnabled, false)
  assert.equal(seeded.settings.value.notifyEnabled, false)
  assert.equal(seeded.preset.user.selectedDefault, selectedDefault)
  assert.deepEqual(seeded.defaults, [selectedDefault])
  let history, historyRecords
  if (oldId) {
    const executed = await rpc('commands/execute', { agentId: oldId, line: receiptCommand, submittedAttachments: [] }, 'rpc-history-command.json')
    assert(executed?.commandId && executed.result?.kind === 'success' && executed.result.text, 'Predecessor capability command did not return a receipt')
    const title = `Registry QA retained Weir ${randomUUID()}`
    const renamed = await rpc('session/rename', { request: { sessionId: oldId, title } }, 'rpc-history-rename.json')
    assert.equal(renamed.title, title)
    assert(Number.isSafeInteger(renamed.seq) && renamed.seq > 0, 'Rename did not add a durable session event')
    history = { sessionId: oldId, preset: 'weir', title }
    assertHistory(await sessionFacts(), history)
    historyRecords = await readHistory(rpc, 'before', history, renamed.seq, executed.commandId)
    assert(historyRecords.done.event.data.text === executed.result.text, 'Native command/done text differs from the executed receipt')
    history.events = historyIndex(historyRecords)
  }
  const seed = { ...seeded, history }
  save('candidate-seed.json', seed)
  return { ...seed, historyRecords }
}

function assertHistory(sessions, history) {
  const row = sessions.find(item => item.sessionId === history.sessionId)
  assert(row, 'Missing retained Weir session record')
  assert.equal(row.title, history.title, 'Persisted session title changed')
  assert.equal(row.preset, history.preset, 'Persisted session preset changed')
  return row
}

// In rc.5, rename appends session/title. Pin its inclusive cut so the same
// passive page covers the command and rename without replaying either action.
async function readHistory(rpc, phase, { sessionId, title }, throughSeq, commandId) {
  const page = await rpc('session/events', { request: { address: { kind: 'session', sessionId }, throughSeq, maxMessages: 1 } }, `rpc-history-${phase}.json`)
  assert.equal(page.cursor, throughSeq, 'Unexpected native history cut')
  assert.equal(page.hasMore, false, 'Unexpected pagination in the predecessor history')
  const record = (type, match) => {
    const matches = page.records.filter(({ type: kind, event }) => kind === 'event' && event.type === type && match(event))
    assert.equal(matches.length, 1, `Missing or ambiguous native ${type} record`)
    return matches[0]
  }
  const rename = record('session/title', ({ seq, data }) => seq === throughSeq && data.title === title && data.source?.kind === 'user')
  const run = record('command/run', ({ data }) => data.commandId === commandId && data.name === 'capabilities' &&
    data.args === ' receipt' && data.source?.kind === 'user')
  const done = record('command/done', ({ data }) => data.commandId === commandId && data.kind === 'success')
  assert(run.event.seq < done.event.seq && done.event.seq < rename.event.seq, 'Unexpected native history record order')
  return { rename, run, done }
}

function historyIndex({ rename, run, done }) {
  return { cursor: rename.event.seq, renameSeq: rename.event.seq, commandId: run.event.data.commandId,
    commandRunSeq: run.event.seq, commandDoneSeq: done.event.seq }
}

export async function verifyCandidateHistory({ rpc, save, sessionFacts, seed, restarted }) {
  if (!seed.history) return 'not applicable: idle (no predecessor Weir session)'
  const row = assertHistory(await sessionFacts(), seed.history)
  const { cursor, commandId } = seed.history.events
  const records = await readHistory(rpc, 'after', seed.history, cursor, commandId)
  for (const [key, record] of Object.entries(records)) {
    assert.deepEqual(record, seed.historyRecords[key], `Retained native ${record.event.type} record changed`)
  }
  save('candidate-history.json', { ...row, events: historyIndex(records) })
  if (!restarted) assert(row.agentAvailable && !row.running, 'The original mounted session was lost')
}

export function assertUsefulReceipt(value) {
  assert.equal(value?.status, 'applied', 'No applied capability receipt for fresh Weir session')
  assert.deepEqual(value.warnings, [], 'Degraded capability receipt')
  assert(Number.isInteger(value.revision) && value.revision >= 0, 'Missing receipt revision')
  assert(value.effective.skillIdentities.some(skill => skill.scope === 'weir-builtin' && skill.opaqueId), 'No effective Weir builtin skill identity')
  assert(Array.isArray(value.effective.mcpServers), 'No effective MCP snapshot')
}

const chunk = 'client.taste-page.js'
const chunkPath = `/plugins/weir-harness/${chunk}`
const isChunk = url => url === `dsh-app://app${chunkPath}` || url.startsWith(`dsh-app://app${chunkPath}?`)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// DSH Desktop 0.2.2-rc.5 dsh-client-modules artifactRevision (S49).
export function candidateSnapshot(installed) {
  const entry = join(installed, 'lib/client.js')
  const { mtimeMs, ctimeMs, size } = statSync(entry)
  const hash = createHash('sha1').update('plugin-artifact\0')
  for (const part of [mtimeMs, ctimeMs, size].map(String)) hash.update(`${Buffer.byteLength(part)}:${part}`)
  const revision = hash.digest('hex').slice(0, 12)
  const bytes = readFileSync(join(installed, 'lib', chunk))
  const digest = sha256(bytes)
  const prefix = '// Weir client chunks: '
  const firstLine = readFileSync(entry, 'utf8').split('\n', 1)[0]
  assert(firstLine.startsWith(prefix), 'Missing Weir entry digest manifest')
  const manifest = firstLine.slice(prefix.length)
  assert.equal(JSON.parse(manifest)[chunk], digest, 'Installed chunk does not match installed entry digest manifest')
  // The pinned Host wraps the file in a one-chunk combo with a source-map trailer.
  let source = bytes.toString('utf8').replace(/(?:\r?\n)?\/\/# sourceURL=[^\r\n]+(?:\r?\n)?$/, '')
    .replace(/(?:\r?\n)?\/\/# sourceMappingURL=[^\r\n]*(?:\r?\n)?$/, '')
  if (!source.endsWith('\n')) source += '\n'
  const servedDigest = sha256(`${source};\n//# sourceMappingURL=${chunk}.map?rev=${revision}\n`)
  return { revision, digest, servedDigest }
}

const eventRequests = events => events.filter(({ method, params }) => method === 'Network.requestWillBeSent' && isChunk(params.request.url))
const getEvent = (events, method, id) => events.find(event => event.method === method && event.params.requestId === id)?.params
export function assertChunk({ sent, response, cached, finished, bytes }, installed, oldRevision, openedAt) {
  assert(sent.wallTime * 1000 >= openedAt - 50 && sent.request.method === 'GET' && isChunk(sent.request.url), 'Expected a GET after the trusted panel click')
  assert(finished && !cached && response?.status === 200 && !response.fromDiskCache && !response.fromServiceWorker && !response.fromPrefetchCache, 'Expected a completed, uncached chunk response')
  const revision = new URL(sent.request.url).searchParams.get('rev')
  assert.equal(response.url, sent.request.url, 'Resource redirected')
  assert(revision === installed.revision && revision !== oldRevision, 'Chunk revision does not match the upgraded client entry')
  assert.equal(sha256(bytes), installed.servedDigest, 'Served chunk bytes differ from the Host-wrapped installed chunk')
}

async function verifyPanel({ evaluate, until, click, buttons, save, screenshot, request, events, installed, preUpdateRevision, preUpdateResources }) {
  const prior = [...new Set([...preUpdateResources.filter(isChunk), ...eventRequests(events).map(({ params }) => params.request.url)])]
  save('candidate-panel-network.json', { prior })
  assert.deepEqual(prior, [], 'Taste page chunk already requested before opening the panel')
  const opened = await click('open previously unvisited Weir Preferences & Taste', buttons, ['Preferences & Taste', '偏好与品味'])
  try {
    const { params: sent } = await until('Taste page chunk network request', () => eventRequests(events)[0])
    const id = sent.requestId
    await until('Taste page chunk completion', () => getEvent(events, 'Network.loadingFinished', id) || getEvent(events, 'Network.loadingFailed', id))
    const response = getEvent(events, 'Network.responseReceived', id)?.response
    const finished = getEvent(events, 'Network.loadingFinished', id)
    const cached = Boolean(getEvent(events, 'Network.requestServedFromCache', id))
    const network = { url: sent.request.url, requestId: id, initiator: sent.initiator.type, wallTime: sent.wallTime, openedAt: opened.at,
      response, finished, cached, failed: getEvent(events, 'Network.loadingFailed', id) }
    save('candidate-panel-network.json', network)
    assert(finished, 'Taste page chunk load failed')
    const body = await request('Network.getResponseBody', { requestId: id })
    const bytes = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8')
    const asset = candidateSnapshot(installed)
    save('candidate-panel-network.json', { ...network, expected: asset, preUpdateRevision, receivedDigest: sha256(bytes) })
    assertChunk({ sent, response, cached, finished, bytes }, asset, preUpdateRevision, opened.at)
    const page = 'main[data-page="weir-taste"]'
    await click('open new preference form without saving', `${page} button`, ['+ New preference', '+ 新建偏好'])
    const content = await until('interactive preference form', () => evaluate(`(() => {
      const form = [...document.querySelectorAll(${JSON.stringify(`${page} textarea`)})].find(el => el.getClientRects().length && !el.disabled && !el.readOnly);
      return form && { placeholder: form.placeholder, content: document.querySelector(${JSON.stringify(page)}).innerText };
    })()`))
    save('candidate-panel.json', content)
    await screenshot('candidate-panel')
  } finally {
    save('candidate-panel-requests.json', eventRequests(events).map(({ params }) => ({ requestId: params.requestId, url: params.request.url, at: params.wallTime })))
  }
}

export async function probeCandidate(options) {
  const { rpc, save, workspace, dshHome, seed, assertIdentity, restarted, sessionFacts, fresh } = options
  const oldId = fresh ? undefined : seed.history?.sessionId
  let freshId
  const failures = []
  const checks = {}
  const upgradeChecks = [
    ['history', () => verifyCandidateHistory(options)],
    ['preservation', async () => {
      const after = await preferences(rpc)
      save('candidate-preservation.json', { after })
      // Compare explicit user overrides, not version-specific package defaults.
      assert.equal(after.settings.user.notifyEnabled, seed.settings.user.notifyEnabled)
      assert.equal(after.settings.value.notifyEnabled, seed.settings.value.notifyEnabled)
      assert.equal(after.preset.user.selectedDefault, seed.preset.user.selectedDefault)
      assert.deepEqual(after.defaults, seed.defaults)
    }],
  ]
  for (const [name, run] of [
    ...(fresh ? [] : upgradeChecks),
    ['sessions', async () => {
      const created = await rpc('session/create', { request: { cwd: workspace, agentPreset: 'weir' } }, 'rpc-created.json')
      save('candidate-created.json', { oldId, created })
      assert(created.sessionId && created.sessionId !== oldId && created.agentPreset === 'weir')
      freshId = created.sessionId
    }],
    ['capabilities', async () => {
      assert(freshId, 'Not covered: no fresh Weir session')
      const receipt = await rpc('weirCapabilities/receipt', { sessionId: freshId }, 'rpc-receipt.json')
      const listing = await rpc('weirCapabilities/list', { sessionId: freshId }, 'rpc-listing.json')
      save('candidate-capabilities.json', { sessionId: freshId, receipt, listing })
      assertUsefulReceipt(receipt)
      const [row] = listing.skills.filter(item => item.name === marker)
      assert(row?.identity?.scope === 'user' && row.identity.root === join(dshHome, 'skills') && !row.selected && !row.conflict,
        'Fresh capability listing did not see this profile’s inert marker')
    }],
    ['panel', () => verifyPanel(options)],
  ]) {
    await assertIdentity()
    try { checks[name] = (await run()) ?? 'passed' }
    catch (error) { failures.push(error); checks[name] = { error: error.message } }
    save('candidate-checks.json', { restarted, checks })
  }
  const identity = await assertIdentity()
  const sessions = await sessionFacts()
  save('candidate-final.json', { identity, sessions })
  assert(sessions.every(item => !item.running), 'The probe must not run a model turn')
  if (freshId) assert(sessions.some(item => item.sessionId === freshId && item.agentAvailable && item.preset === 'weir'), 'Fresh Weir session lost')
  if (!fresh && seed.history) {
    const retained = assertHistory(sessions, seed.history)
    if (!restarted) assert(retained.agentAvailable, 'The original mounted session was lost')
  }
  if (failures.length) throw new AggregateError(failures, 'Candidate checks failed; see candidate-checks.json')
}
