import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function classifyCandidate(update) {
  return update.result?.application === 'restart-required' ? 'diagnostic: restart-required' : update.result?.application
}

const createSession = (rpc, cwd) => rpc('session/create', { request: { cwd, agentPreset: 'weir' } })
const receipt = (rpc, sessionId) => rpc('weirCapabilities/receipt', { sessionId })

export async function restartDiagnostics({ rpc, save, inventory, diskVersion, sessionFacts, workspace, oldId, restartReason }) {
  const evidence = { restartReason, oldId, uncovered: ['session mutations', 'unopened panel', 'runtime revision ownership'] }
  async function capture(key, fn) {
    try { evidence[key] = { value: await fn() } }
    catch (error) { evidence[key] = { error: error.message } }
    save('candidate-restart.json', evidence)
    return evidence[key].value
  }
  await capture('disk', diskVersion)
  await capture('list', inventory)
  // The old creation/initial receipt are already in session.json. Never recreate it.
  if (oldId) await capture('oldReceipt', () => receipt(rpc, oldId))
  const fresh = await capture('newCreate', () => createSession(rpc, workspace))
  if (fresh?.sessionId) await capture('newReceipt', () => receipt(rpc, fresh.sessionId))
  else evidence.newReceipt = { uncovered: 'session/create did not return a new ID' }
  await capture('sessions', sessionFacts)
}

const markers = ['registry-qa-old', 'registry-qa-new']
export function prepareCandidate(dshHome) {
  for (const name of markers) {
    const dir = join(dshHome, 'skills', name)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Inert registry update QA marker.\n---\nRegistry upgrade probe only.\n`, { flag: 'wx' })
  }
}

async function command(rpc, sessionId, verb, body) {
  const { result } = await rpc('commands/execute', { agentId: sessionId, line: `/capabilities ${verb} ${JSON.stringify(body)}`, submittedAttachments: [] })
  assert.equal(result.kind, 'success', result.text)
  return JSON.parse(result.text)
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

const workspaceDefault = (rpc, sessionId) => rpc('weirCapabilities/defaultGet', { sessionId })

export async function seedCandidate(rpc, save, oldId) {
  // Only the fresh profile. Save through the same settings API used by Desktop.
  const before = await preferences(rpc)
  assert.equal(before.settings.user?.notifyEnabled, undefined)
  assert.equal(before.preset.user?.selectedDefault, undefined)
  await rpc('settings/update', { ns: before.settings.ns, patch: { notifyEnabled: false }, expectedRevision: before.settings.revision })
  await rpc('settings/update', { ns: before.preset.ns, patch: { selectedDefault: before.defaults[0] }, expectedRevision: before.preset.revision })
  const seeded = await preferences(rpc)
  assert.equal(seeded.settings.user.notifyEnabled, false)
  assert.equal(seeded.settings.value.notifyEnabled, false)
  assert.equal(seeded.preset.user.selectedDefault, before.defaults[0])
  assert.deepEqual(seeded.defaults, before.defaults)
  let defaults, oldReceipt
  if (oldId) {
    assert.equal((await workspaceDefault(rpc, oldId)).status, 'absent')
    const saved = await command(rpc, oldId, 'default-save', { from: 'applied', expectedRevision: 0 })
    assert.equal(saved.status, 'saved', JSON.stringify(saved))
    defaults = await workspaceDefault(rpc, oldId)
    assert(defaults.status === 'ok' && !defaults.cleared)
    oldReceipt = await receipt(rpc, oldId)
  }
  const seed = { ...seeded, defaultsCapability: defaults, oldReceipt }
  save('candidate-seed.json', seed)
  return seed
}

function selection(value) {
  assert.equal(value.status, 'applied')
  assert.deepEqual(value.warnings, [], 'Degraded capability receipt')
  const { skillIdentities, mcpServers } = value.effective
  return { revision: value.revision, skills: [...skillIdentities].sort((a, b) => a.opaqueId.localeCompare(b.opaqueId)), mcpServers: [...mcpServers].sort() }
}

export function assertMutation(before, after, marker) {
  const expected = selection(before)
  expected.revision++
  expected.skills.push(marker)
  expected.skills.sort((a, b) => a.opaqueId.localeCompare(b.opaqueId))
  assert.deepEqual(selection(after), expected, 'Expected the marker and no other change in the receiving session')
}

export async function verifySelections(rpc, save, assertIdentity, ids, skillRoot, seed) {
  const readAll = async () => new Map(await Promise.all(ids.map(async id => [id, await receipt(rpc, id)])))
  const listings = new Map(await Promise.all(ids.map(async id => {
    const result = await rpc('weirCapabilities/list', { sessionId: id }).catch(error => ({ error: error.message }))
    return [id, result]
  })))
  save('candidate-listings.json', Object.fromEntries(listings))
  const before = await readAll()
  if (ids.length === 2) assert.deepEqual(selection(before.get(ids[0])), selection(seed.oldReceipt), 'Old session selection changed during update')
  assert([...listings.values()].every(value => Array.isArray(value.skills)), 'Missing session listing; no mutation attempted')
  const history = []
  for (const [index, id] of ids.entries()) {
    const mark = markers[ids.length === 1 ? 1 : index]
    const { skills } = listings.get(id)
    const rows = skills.filter(item => item.name === mark)
    assert.equal(rows.length, 1, `Expected a unique ${mark} marker`)
    const row = rows[0]
    const markerRoot = row.identity?.root
    assert(!row.selected && !row.conflict && row.identity?.scope === 'user' && markerRoot === skillRoot, 'Not an unselected local QA marker')
    const original = selection(before.get(id))
    assert(!original.skills.some(skill => skill.name === mark))
    await assertIdentity()
    const { revision, skills: selected, mcpServers } = original
    const changed = await command(rpc, id, 'apply', { requestId: randomUUID(), expectedRevision: revision, skills: [...selected, row.identity], mcpServers })
    const after = await readAll()
    history.push({ id, marker: row.identity, changed, before: Object.fromEntries(before), after: Object.fromEntries(after) })
    save('candidate-selections.json', history)
    assert(changed.status === 'applied' && changed.revision === revision + 1 && !changed.skipped?.length && !changed.warnings?.length, JSON.stringify(changed))
    for (const [other, readback] of after) {
      if (other === id) assertMutation(before.get(id), readback, row.identity)
      else assert.deepEqual(selection(readback), selection(before.get(other)), 'Wrong session also changed')
    }
    before.set(id, after.get(id))
  }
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
  const { rpc, save, workspace, dshHome, oldId, seed, assertIdentity } = options
  let ids
  const failures = []
  const checks = {}
  for (const [name, run] of [
    ['sessions', async () => {
      const created = await createSession(rpc, workspace)
      save('candidate-created.json', { oldId, created })
      assert(created.sessionId && created.sessionId !== oldId && created.agentPreset === 'weir')
      const wanted = oldId ? [oldId, created.sessionId] : [created.sessionId]
      const live = await options.sessionFacts()
      assert(wanted.every(id => live.some(item => item.sessionId === id && item.agentAvailable && !item.running && item.preset === 'weir')), 'Missing live, idle Weir session')
      ids = wanted
    }],
    ['selections', () => {
      assert(ids, 'Not covered: no new Weir session')
      return verifySelections(rpc, save, assertIdentity, ids, join(dshHome, 'skills'), seed)
    }],
    ['preservation', async () => {
      const after = await preferences(rpc)
      save('candidate-preservation.json', { after })
      // This Host's user view also includes package defaults such as statusBarDock
      // (removed in 2.7.4). Compare the explicit user override, not that base layer.
      assert.equal(after.settings.user.notifyEnabled, seed.settings.user.notifyEnabled)
      assert.equal(after.settings.value.notifyEnabled, seed.settings.value.notifyEnabled)
      assert.deepEqual(after.preset.user, seed.preset.user)
      assert.deepEqual(after.defaults, seed.defaults)
    }],
    ['workspaceDefault', async () => {
      assert(ids, 'Not covered: no new Weir session to inspect capability default')
      const defaults = await Promise.all(ids.map(id => workspaceDefault(rpc, id)))
      save('candidate-workspace-default.json', { defaults })
      for (const value of defaults) {
        if (oldId) assert.deepEqual(value, seed.defaultsCapability)
        else assert.equal(value.status, 'absent')
      }
    }],
    ['panel', () => verifyPanel(options)],
  ]) {
    await assertIdentity()
    try { await run(); checks[name] = 'passed' }
    catch (error) { failures.push(error); checks[name] = { error: error.message } }
    save('candidate-checks.json', { checks, uncovered: [
      ...(!oldId ? ['retained session and seeded workspace capability default'] : []),
      'independent server revision attestation', 'nonempty history and other feature/resource surfaces',
    ] })
  }
  const identity = await assertIdentity()
  const sessions = await options.sessionFacts()
  save('candidate-final.json', { identity, sessions })
  assert(sessions.every(item => !item.running), 'The probe must not run a model turn')
  if (ids) assert(ids.every(id => sessions.some(item => item.sessionId === id && item.agentAvailable && item.preset === 'weir')), 'Original or new live Weir session lost')
  if (failures.length) throw new AggregateError(failures, 'Candidate checks failed; see candidate-checks.json')
}
