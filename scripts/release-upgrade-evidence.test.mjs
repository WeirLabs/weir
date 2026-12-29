import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { desktopVersionFor, payloadDigest, releasePayload, requireUpgradeEvidence } from './release-upgrade-evidence.mjs'

const version = '2.7.5'
const manifest = (version) => JSON.stringify({ name: 'weir-harness', version, files: ['lib'] }, null, 2) + '\n'
const changelog = '# Changelog\n\n## [Unreleased]\n\n- Native Desktop update fix\n\n## [2.7.4] - 2026-12-10\n'
const publicPins = {
  '2.7.3': 'sha512-PfaqunGdayFR3IqeeqbHB+FovSwyEB2MRkB8h5meYK+WVfhKoOxSwsQCEXRIcydyKsKCQd8cK2Va4oae2tWARg==',
  '2.7.4': 'sha512-rZGA92+ewXiGPp1186IZ4Auc8DBAgy5u8S1EWO7hFYYFRyVJezIZlHJJznK5VH8Rftu99PWXGQoMxKIUZe9O6Q==',
}
const targetIntegrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const packedPaths = ['package.json', 'README.md', 'LICENSE', 'lib/asset.bin', 'lib/client.taste-page.js']
const fileProof = (dir) => Object.fromEntries(packedPaths.map(path => [path, sha256(readFileSync(join(dir, path)))]))

function fixture(t) {
  const prefix = fileURLToPath(new URL('../.weir-release-test-', import.meta.url))
  const root = mkdtempSync(prefix)
  t.after(() => {
    assert.equal(root.slice(0, -6), prefix)
    rmSync(root, { recursive: true })
  })
  const product = join(root, 'plugins', 'weir-harness')
  mkdirSync(join(product, 'lib'), { recursive: true })
  const bytes = Buffer.from([0, 0xff, 0x80, 1])
  writeFileSync(join(product, 'package.json'), manifest('2.7.4'))
  writeFileSync(join(product, 'README.md'), 'packed by npm outside the files whitelist\n')
  writeFileSync(join(product, 'LICENSE'), 'also packed by npm\n')
  writeFileSync(join(product, 'lib/asset.bin'), bytes)
  writeFileSync(join(product, 'lib/client.taste-page.js'), '/* target panel */\n')
  writeFileSync(join(product, 'not-packed.txt'), 'dev only\n')
  const installed = join(root, 'installed')
  mkdirSync(join(installed, 'lib'), { recursive: true })
  writeFileSync(join(installed, 'package.json'), manifest(version))
  for (const path of packedPaths.slice(1)) cpSync(join(product, path), join(installed, path))
  return { root, product, installed }
}

test('candidate digest matches the installed package by path and bytes, including binary assets and npm auto-inclusions', (t) => {
  const { product, installed } = fixture(t)
  const digest = releasePayload(product, manifest(version))
  const files = fileProof(installed)
  assert.equal(digest, payloadDigest(files))
  assert.equal(digest, payloadDigest(Object.fromEntries(Object.entries(files).reverse())))
  assert.equal(readFileSync(join(product, 'package.json'), 'utf8'), manifest('2.7.4'))
  assert.notEqual(releasePayload(product, manifest('2.7.6')), digest)
  writeFileSync(join(product, 'not-packed.txt'), 'different dev bytes\n')
  assert.equal(releasePayload(product, manifest(version)), digest)
  for (const path of ['README.md', 'LICENSE', 'lib/asset.bin']) {
    const original = readFileSync(join(product, path))
    const changed = Buffer.from(original)
    changed[0] ^= 1
    writeFileSync(join(product, path), changed)
    assert.notEqual(releasePayload(product, manifest(version)), digest, path)
    writeFileSync(join(product, path), original)
  }
  assert.notEqual(payloadDigest({ ...files, 'lib/extra.bin': sha256('') }), digest)
})

const seedPreferences = {
  settings: { ns: 'weir-settings', user: { notifyEnabled: false }, value: { notifyEnabled: false }, base: { notifyMinTurnSeconds: 10 } },
  preset: { ns: 'agent-preset-registry', user: { selectedDefault: 'minimal' }, value: { selectedDefault: 'minimal' } },
  defaults: ['minimal'],
}

const wire = (method, args, value, rpcId = method, at = 1) => ({
  request: { type: 'client-request', method, rpcId, payload: { args } },
  response: { status: 200, body: { type: 'server-response', rpcId, result: { ok: true, value } } }, at,
})
function mountedHistory(row) {
  const { sessionId, title } = row
  const commandId = `${sessionId}:command`
  const text = '{"status":"applied"}'
  const events = { cursor: 3, renameSeq: 3, commandId, commandRunSeq: 1, commandDoneSeq: 2 }
  const page = { cursor: 3, hasMore: false, records: [
    ['command/run', { commandId, name: 'capabilities', args: ' receipt', source: { kind: 'user' } }],
    ['command/done', { commandId, kind: 'success', text }],
    ['session/title', { title, source: { kind: 'user' }, messageSeqs: [] }],
  ].map(([type, data], i) => ({ type: 'event', event: { type, data, seq: i + 1, time: i + 1 } })) }
  const request = { address: { kind: 'session', sessionId }, throughSeq: 3, maxMessages: 1 }
  return {
    'candidate-seed': { ...seedPreferences, history: { sessionId, title, preset: 'weir', events } },
    'candidate-history': { ...row, events },
    'rpc-history-command': wire('commands/execute', { agentId: sessionId, line: '/capabilities receipt', submittedAttachments: [] }, { commandId, result: { kind: 'success', text } }, 'command', 10),
    'rpc-history-rename': wire('session/rename', { request: { sessionId, title } }, { title, seq: 3 }, 'rename', 20),
    'rpc-history-before': wire('session/events', { request }, page, 'before', 30),
    'rpc-history-after': wire('session/events', { request }, page, 'after', 110),
  }
}

function matrixFixture(t, version = '2.7.5', previous = '2.7.4', desktop = '0.2.2-rc.5') {
  const { root, product, installed } = fixture(t)
  const registry = 'http://127.0.0.1:50000/'
  const pkg = 'weir-harness'
  const matrix = { version, legs: [...(version === '2.7.5' ? ['mounted-73/run.json'] : []), 'mounted-74/run.json', 'idle/run.json'] }
  const matrixPath = join(root, 'matrix.json')
  writeFileSync(join(installed, 'package.json'), manifest(version))
  writeFileSync(join(product, 'package.json'), manifest(previous))
  const files = fileProof(installed)
  const put = (path, value) => writeFileSync(join(root, path), JSON.stringify(value))
  const load = path => JSON.parse(readFileSync(join(root, path), 'utf8'))
  const change = (path, mutate) => {
    const value = load(path)
    mutate(value)
    put(path, value)
  }
  put('matrix.json', matrix)
  for (const [leg, from, mode, restarted] of [
    ...(version === '2.7.5' ? [['mounted-73', '2.7.3', 'mounted', true]] : []),
    ['mounted-74', previous, 'mounted', true], ['idle', previous, 'idle', false],
  ]) {
    mkdirSync(join(root, leg))
    const profile = join(root, leg, 'profile')
    const dshHome = join(root, leg, 'dsh')
    const stamp = { host: { pid: 1000 }, main: { pid: 1001 }, targetId: 'before', document: { origin: 'dsh-app://app', timeOrigin: 1 } }
    const cold = { host: { pid: 1002 }, main: { pid: 1003 }, targetId: 'cold', document: { origin: 'dsh-app://app', timeOrigin: 2 } }
    const isolation = { profile: { path: profile, dev: 1, ino: 100 } }
    const application = restarted ? 'restart-required' : 'applied'
    const pin = (v, integrity, files) => ({ url: `${registry}${pkg}/-/${pkg}-${v}.tgz`, integrity, files })
    const source = pin(from, publicPins[from] ?? `sha512-${Buffer.alloc(64, 2).toString('base64')}`, { 'package.json': sha256(manifest(from)) })
    const target = pin(version, targetIntegrity, files)
    const checkpoint = (v, pin, identity) => ({
      ui: `weir-harness\nv${v}`,
      list: { name: pkg, version: v, installed: true, enabled: true, availability: 'profile' },
      disk: { directory: join(profile, 'node_modules', pkg), version: v, dependency: v, selected: true, package: { integrity: pin.integrity, fileCount: Object.keys(pin.files).length } },
      identity, isolation,
    })
    const row = { sessionId: 'old', preset: 'weir', agentAvailable: true, running: false, title: 'retained fixture marker' }
    const oldId = mode === 'mounted' ? 'old' : undefined
    const rpc = { status: 200, url: 'dsh-app://app/api/pluginManager/updateBundle', at: 100,
      request: { method: 'pluginManager/updateBundle', rpcId: 'wire', payload: { args: { name: pkg, version } } },
      response: { rpcId: 'wire', result: { ok: true, value: { from, to: version, step: 'install', result: {
        stage: 'enable', bundle: pkg, version, enabled: true, packageResult: { exitCode: 0 }, application, registries: [registry],
        ...(restarted && { restartReason: 'unmanaged-plugin' }),
      } } } },
    }
    for (const [name, value] of Object.entries({
      run: { mode, from, to: version, version: desktop, candidateProbe: true, profile, dshHome, registry },
      'pinned-packages': { source, target },
      'native-rpc': rpc,
      clicks: [{ label: 'stock Update confirmation', observed: { trusted: true, at: 95 } }],
      outcome: { ui: restarted ? `${version} installed; it takes effect after a restart` : `Updated to ${version}` },
      before: checkpoint(from, source, stamp),
      after: checkpoint(version, target, stamp),
      ...(restarted && {
        'restart-quit': { method: 'NSRunningApplication.terminate', owner: stamp, exit: { code: 0, signal: null }, remaining: [], cdpListeners: [], hostListeners: [], leaseSocketRemains: false },
        restarted: checkpoint(version, target, cold),
      }),
      verdict: { candidateProbe: true, mode, native: application, verdict: restarted ? 'restart-verified' : 'applied' },
      session: { mode, before: oldId ? [row] : [], created: oldId ? { created: { sessionId: oldId } } : null },
      'candidate-created': { oldId, created: { sessionId: 'fresh', agentPreset: 'weir' } },
      ...(oldId ? mountedHistory({ ...row, agentAvailable: !restarted }) : { 'candidate-seed': seedPreferences }),
      'candidate-preservation': { after: {
        ...seedPreferences, settings: { ...seedPreferences.settings, base: { notifyMinTurnSeconds: 15 } },
      } },
      'candidate-checks': { restarted, checks: { history: oldId ? 'passed' : 'not applicable: idle', preservation: 'passed', sessions: 'passed', capabilities: 'passed', panel: 'passed' } },
      'candidate-final': { identity: restarted ? cold : stamp, sessions: [...(oldId ? [{ ...row, agentAvailable: !restarted }] : []), { ...row, sessionId: 'fresh' }] },
      'candidate-capabilities': {
        sessionId: 'fresh',
        receipt: { status: 'applied', warnings: [], revision: 1, effective: {
          skillIdentities: [{ scope: 'weir-builtin', root: join(profile, 'node_modules', pkg, 'skills'), opaqueId: 'value' }], mcpServers: [],
        } },
        listing: { skills: [{ name: 'registry-qa-readback', identity: { scope: 'user', root: join(dshHome, 'skills') }, selected: false, conflict: false }] },
      },
      'candidate-panel': { content: 'Interactive Taste form' },
      'candidate-panel-network': { requestId: 'asset', finished: { requestId: 'asset' }, cached: false, response: { status: 200 }, receivedDigest: sha256('served'), expected: { servedDigest: sha256('served'), digest: files['lib/client.taste-page.js'] } },
    })) put(`${leg}/${name}.json`, value)
  }
  return { root, product, installed, matrixPath, put, load, change, check: () => requireUpgradeEvidence(matrixPath, { version, previous, product, manifest: manifest(version) }) }
}

test('accepts mounted native installs after ordinary relaunch and idle native apply on the current Host', (t) => {
  const { check } = matrixFixture(t)
  const { digest, integrity } = check()
  assert.match(digest, /^[a-f0-9]{64}$/)
  assert.equal(integrity, targetIntegrity)
})

test('later releases use the currently published predecessor plus idle control', (t) => {
  const { check } = matrixFixture(t, '2.7.8', '2.7.7')
  assert.equal(check().integrity, targetIntegrity)
})

for (const [previous, target, expected, wrongIdle] of [
  ['3.0.3', '3.1.0', '0.3.0-rc.4', '0.3.0-rc.5'],
  ['3.1.0', '3.1.1', '0.3.0-rc.4', '0.3.0-rc.5'],
  ['3.1.1', '3.1.2', '0.3.0-rc.4', '0.3.0-rc.5'],
  ['3.2.4', '3.2.5', '0.3.0-rc.5', '0.3.0-rc.4'],
]) {
  test(`${target} requires exact DSH ${expected} on both native upgrade legs`, t => {
    const { check, change } = matrixFixture(t, target, previous, expected)
    const setDesktop = (leg, version) => change(`${leg}/run.json`, run => { run.version = version })
    assert.equal(check().integrity, targetIntegrity)
    for (const [leg, wrong] of [['mounted-74', '0.3.0-rc.1'], ['idle', wrongIdle]]) {
      setDesktop(leg, wrong)
      assert.throws(check, error => error.message.startsWith(`Native Desktop leg ${leg}/run.json: Expected DSH ${expected}`))
      setDesktop(leg, expected)
    }
  })
}

test('targets adjacent to 3.2.5 retain the default DSH 0.3.0-rc.1', () => {
  assert.equal(desktopVersionFor('3.2.4'), '0.3.0-rc.1')
  assert.equal(desktopVersionFor('3.2.6'), '0.3.0-rc.1')
})

function freshFixture(t) {
  const version = '3.0.0'
  const fixture = matrixFixture(t, version, '2.7.6', '0.3.0-rc.1')
  const { root, installed, put, load } = fixture
  const dir = join(root, 'fresh')
  const dshHome = join(dir, 'dsh'), workspace = join(dir, 'workspace')
  const profile = join(dshHome, 'profiles/desktop')
  const cli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
  const cliVersion = '0.3.0-rc.1'
  const archive = join(dir, 'pinned', version)
  mkdirSync(archive, { recursive: true })
  mkdirSync(profile, { recursive: true })
  const [pack] = JSON.parse(execFileSync('npm', [
    'pack', '.', '--pack-destination', archive, '--ignore-scripts', '--json', '--offline', '--workspaces=false', '--logs-max=0', '--update-notifier=false',
  ], { cwd: installed, encoding: 'utf8' }))
  cpSync(join(archive, pack.filename), join(archive, 'weir-harness.tgz'))
  writeFileSync(join(profile, 'pnpm-lock.yaml'), `packages:\n  weir-harness@${version}:\n    resolution: {integrity: ${pack.integrity}}\n`)
  const { target } = load('idle/pinned-packages.json')
  target.integrity = pack.integrity
  const point = load('idle/after.json')
  point.disk.directory = join(profile, 'node_modules/weir-harness')
  point.disk.package.integrity = target.integrity
  point.isolation.profile.path = profile
  point.list.source = `weir-harness@${version}`
  point.identity.main.command = `Desktop --user-data-dir=${join(dir, 'userData')} --lang=en-US`
  point.identity.host.ppid = point.identity.main.pid
  point.identity.host.command = `Desktop /dsh-desktop-host/lib/index.js ${profile} runtime`
  point.identity.hostPort = 50100
  point.identity.hostListener = { pid: point.identity.host.pid, address: '127.0.0.1:50100' }
  const { created } = load('idle/candidate-created.json')
  const { sessionId } = created
  const { receipt, listing } = load('idle/candidate-capabilities.json')
  receipt.effective.skillIdentities[0].root = join(point.disk.directory, 'skills')
  listing.skills[0].identity.root = join(dshHome, 'skills')
  const base = { name: '@deepseek-ai/dsh-base', version: cliVersion, availability: 'installation', enabled: true }
  put('matrix.json', { version, legs: ['fresh/run.json'] })
  for (const [name, value] of Object.entries({
    run: { mode: 'fresh', to: version, version: cliVersion, candidateProbe: true, registry: load('idle/run.json').registry, dshHome, profile, workspace },
    'fresh-profile': { dependencies: {}, dsh: { profile: { bundles: [base.name, '@deepseek-ai/dsh-web-app'] } } },
    'cli-version': { cli, cliVersion },
    'baseline-cli': { cli, args: ['plugin', '--profile', 'desktop', 'add', point.list.source], exitCode: 0 },
    'pinned-packages': { target }, before: point,
    'rpc-bundles': wire('pluginManager/listBundles', {}, [base, point.list]),
    'rpc-created': wire('session/create', { request: { cwd: workspace, agentPreset: 'weir' } }, created),
    'rpc-receipt': wire('weirCapabilities/receipt', { sessionId }, receipt),
    'rpc-listing': wire('weirCapabilities/list', { sessionId }, listing),
    session: { mode: 'fresh', before: [], created: null },
    'candidate-created': { created }, 'candidate-capabilities': { sessionId, receipt, listing },
    'candidate-checks': { restarted: false, checks: { sessions: 'passed', capabilities: 'passed', panel: 'passed' } },
    'candidate-final': { ...load('idle/candidate-final.json'), identity: point.identity }, 'candidate-panel': load('idle/candidate-panel.json'),
    cleanup: { remaining: [], cdpListeners: [], leaseSocketRemains: false, hostListeners: [{ port: 50100, listeners: [] }] },
    'candidate-panel-network': load('idle/candidate-panel-network.json'),
    verdict: { mode: 'fresh', candidateProbe: true, verdict: 'fresh-verified' },
  })) put(`fresh/${name}.json`, value)
  return { ...fixture, integrity: pack.integrity }
}

test('only the 2.7.6 → 3.0.0 boundary accepts the RC1 fresh install, never a substitute upgrade or idle control', t => {
  const { check, matrixPath, product, integrity, installed, put } = freshFixture(t)
  assert.deepEqual(check(), { digest: payloadDigest(fileProof(installed)), integrity, fresh: true })
  const verify = (version, previous) => requireUpgradeEvidence(matrixPath, { version, previous, product, manifest: manifest(version) })
  assert.throws(() => verify('3.0.0', '2.7.5'), /Wrong source, target, or mode/)
  put('matrix.json', { version: '3.0.1', legs: ['fresh/run.json'] })
  assert.throws(() => verify('3.0.1', '3.0.0'), /Wrong target version/)
  put('matrix.json', { version: '3.0.0', legs: ['idle/run.json'] })
  assert.throws(check, /fresh installation/)
  put('matrix.json', { version: '3.0.0', legs: ['fresh/run.json', 'idle/run.json'] })
  assert.throws(check, /one native fresh installation/)
})

test('fresh install gate rejects stale packages and degraded or contradictory native evidence', t => {
  const { root, check, change, load, put } = freshFixture(t)
  for (const [file, mutate, reason] of [
    ['run', o => { o.version = '0.2.2-rc.5' }, /DSH 0.3.0-rc.1/],
    ['run', o => { o.from = '2.7.6' }, /fresh installation/],
    ['fresh-profile', o => { o.dependencies['weir-harness'] = '2.7.6' }, /empty initial/],
    ['cli-version', o => { o.cliVersion = '0.2.2' }, /native CLI version/],
    ['baseline-cli', o => { o.exitCode = 1 }, /CLI install failed/],
    ['baseline-cli', o => { o.args.pop() }, /installation target/],
    ['pinned-packages', o => { o.target.files['README.md'] = sha256('stale') }, /Stale package contents/],
    ['pinned-packages', o => { o.target.integrity = targetIntegrity }, /archive SRI/],
    ['before', o => { o.disk.package.integrity = targetIntegrity }, /Disk package integrity/],
    ['before', o => { o.list.enabled = false }, /Host list/],
    ['before', o => { o.identity.host.ppid++ }, /isolated Desktop/],
    ['cleanup', o => { o.remaining.push({ pid: 12 }) }, /Desktop cleanup/],
    ['rpc-bundles', o => { o.response.body.result.value[0].version = '0.2.2' }, /running Desktop Host/],
    ['rpc-created', o => { o.request.payload.args.request.agentPreset = 'standard' }, /session request/],
    ['candidate-final', o => { o.identity.host.pid++ }, /changed Host/],
    ['candidate-capabilities', o => { o.receipt.warnings.push('degraded') }, /degraded fresh-session/],
    ['rpc-receipt', o => { o.response.body.result.value.status = 'failed' }, /receipt readback/],
    ['rpc-listing', o => { o.request.payload.args.sessionId = 'wrong' }, /list session/],
    ['candidate-panel-network', o => { o.cached = true }, /matching served asset/],
    ['verdict', o => { o.verdict = 'applied' }, /fresh verdict/],
  ]) {
    const path = `fresh/${file}.json`
    const original = load(path)
    change(path, mutate)
    assert.throws(check, reason, path)
    put(path, original)
  }
  writeFileSync(join(root, 'fresh/dsh/profiles/desktop/pnpm-lock.yaml'), 'packages: {}')
  assert.throws(check, /pnpm lock/)
})
test('rejects corrupted, degraded, or incomplete proof with the exact leg diagnostic', (t) => {
  const { check, load, put, change, product, root } = matrixFixture(t)
  const native = object => object.response.result.value
  for (const [file, mutate, reason] of [
    ['mounted-73/native-rpc.json', o => { native(o).restore = { version: '2.7.3' } }, /restored/],
    ['mounted-73/native-rpc.json', o => { native(o).result.application = 'failed' }, /application failed/],
    ['mounted-73/native-rpc.json', o => { native(o).result.packageResult.exitCode = 1 }, /pnpm exit 0/],
    ['mounted-73/native-rpc.json', o => { native(o).from = '2.7.4' }, /wrong from\/to/],
    ['mounted-73/native-rpc.json', o => { native(o).result.version = '2.7.3' }, /enabled target/],
    ['mounted-73/after.json', o => { o.disk.version = '2.7.3' }, /Wrong version on disk/],
    ['mounted-73/after.json', o => { o.list.enabled = false }, /Host list/],
    ['mounted-73/restart-quit.json', o => { o.exit.signal = 'SIGTERM' }, /quit cleanly/],
    ['mounted-73/restarted.json', o => { o.identity.host.pid = 1000 }, /new Host/],
    ['mounted-73/restarted.json', o => { o.isolation.profile.ino++ }, /same isolated profile/],
    ['mounted-73/candidate-checks.json', o => { o.restarted = false }, /wrong restart phase/],
    ['mounted-73/candidate-capabilities.json', o => { o.receipt.warnings.push('degraded') }, /degraded fresh-session/],
    ['mounted-73/candidate-capabilities.json', o => { o.receipt.effective.skillIdentities[0].root = '/different/profile' }, /fresh-session backend/],
    ['mounted-73/candidate-panel-network.json', o => { o.receivedDigest = sha256('wrong bytes') }, /matching served asset/],
    ['mounted-73/candidate-final.json', o => { o.sessions.splice(0, 1) }, /predecessor session was not retained/],
    ['mounted-73/pinned-packages.json', o => { o.source.integrity = targetIntegrity }, /public npm artifact/],
    ['idle/candidate-final.json', o => { o.identity.host.pid++ }, /verified Host and window/],
    ['idle/native-rpc.json', o => { native(o).result.restartReason = 'unmanaged-plugin' }, /restart status/],
    ['matrix.json', o => { o.version = '2.7.6' }, /Stale evidence version/],
    ['matrix.json', o => { o.legs.splice(1, 1) }, /Missing mounted leg from 2.7.4/],
    ['matrix.json', o => { o.legs.pop() }, /Missing idle control leg/],
  ]) {
    const original = load(file)
    change(file, mutate)
    assert.throws(check, reason, file)
    put(file, original)
  }
  const proof = 'mounted-73/restarted.json'
  const original = load(proof)
  const proofPath = join(root, proof)
  assert.equal(proofPath, `${root}/mounted-73/restarted.json`)
  rmSync(proofPath)
  assert.throws(check, /restarted\.json/)
  put(proof, original)
  writeFileSync(join(product, 'lib/asset.bin'), Buffer.from([0, 0xff, 0x80, 2]))
  assert.throws(check, /Stale package contents/)
})

test('requires raw seed and preservation receipts even when the summary passes', async (t) => {
  const { check, load, put, root } = matrixFixture(t)
  for (const [leg, name] of [['idle', 'candidate-seed'], ['mounted-73', 'candidate-preservation']]) {
    const file = `${leg}/${name}.json`
    await t.test(file, () => {
      const original = load(file)
      const path = join(root, file)
      assert.equal(path, `${root}/${file}`)
      rmSync(path)
      try {
        assert.throws(check, new RegExp(`Native Desktop leg ${leg}/run\\.json: .*${name}\\.json`))
      } finally {
        put(file, original)
      }
    })
  }
})

test('rejects drift in the seeded and preserved preferences despite passing summaries', async (t) => {
  const { check, load, put, change } = matrixFixture(t)
  const seed = 'mounted-74/candidate-seed.json'
  const post = 'idle/candidate-preservation.json'
  for (const [label, file, mutate] of [
    ['seed settings namespace', seed, o => { o.settings.ns = 'other' }],
    ['seed explicit notification override', seed, o => { delete o.settings.user.notifyEnabled }],
    ['seed effective notification setting', seed, o => { o.settings.value.notifyEnabled = true }],
    ['seed Host default list', seed, o => { o.defaults = ['standard'] }],
    ['post-update snapshot', post, o => { delete o.after }],
    ['post-update explicit notification override', post, o => { o.after.settings.user.notifyEnabled = true }],
    ['post-update effective notification setting', post, o => { o.after.settings.value.notifyEnabled = true }],
    ['post-update preset namespace', post, o => { o.after.preset.ns = 'other' }],
    ['post-update explicit preset selection', post, o => { delete o.after.preset.user.selectedDefault }],
    ['post-update effective preset selection', post, o => { o.after.preset.value.selectedDefault = 'standard' }],
    ['post-update Host default list', post, o => { o.after.defaults.push('standard') }],
  ]) {
    await t.test(label, () => {
      const original = load(file)
      change(file, mutate)
      try {
        const [leg, name] = file.split('/')
        assert.throws(check, error => error.message.startsWith(`Native Desktop leg ${leg}/run.json: ${name}:`))
      } finally {
        put(file, original)
      }
    })
  }
})

test('mounted history must retain the native event records, not just the inventory title', (t) => {
  const { check, load, change, put, root } = matrixFixture(t)
  const file = 'mounted-73/rpc-history-after.json'
  const page = rpc => rpc.response.body.result.value
  const mutations = [
    [rpc => { page(rpc).records[1].event.data.text = 'changed receipt text' }, /command\/done history record changed/],
    [rpc => { page(rpc).records.splice(0, 1) }, /Missing or ambiguous durable command\/run/],
    [rpc => { page(rpc).records[2].event.data.title = 'changed title event' }, /session\/title history record changed/],
    [rpc => { rpc.request.payload.args.request.address.sessionId = 'different session' }, /Wrong predecessor history request/],
    [rpc => { rpc.at = 90 }, /did not bracket the update/],
  ]
  const original = load(file)
  for (const [mutate, diagnostic] of mutations) {
    change(file, mutate)
    assert.throws(check, diagnostic)
    put(file, original)
  }
  const proofPath = join(root, file)
  assert.equal(proofPath, `${root}/mounted-73/rpc-history-after.json`)
  rmSync(proofPath)
  assert.throws(check, /mounted-73.*rpc-history-after\.json/)
})

test('rejects differently packed target tarballs even with identical unpacked bytes', (t) => {
  const { root, installed, check, load, change } = matrixFixture(t)
  const [packed] = JSON.parse(execFileSync('npm', [
    'pack', '.', '--pack-destination', root, '--ignore-scripts', '--json', '--offline', '--workspaces=false', '--logs-max=0', '--update-notifier=false',
  ], { cwd: installed, encoding: 'utf8' }))
  const tarball = readFileSync(join(root, packed.filename))
  const tar = gunzipSync(tarball)
  const repacked = gzipSync(tar, { level: 0 })
  assert.deepEqual(gunzipSync(repacked), tar)
  const integrity = bytes => `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  const original = integrity(tarball), different = integrity(repacked)
  assert.equal(original, packed.integrity)
  assert.notEqual(different, original)
  const setPin = (leg, sri) => {
    change(`${leg}/pinned-packages.json`, o => { o.target.integrity = sri })
    change(`${leg}/after.json`, o => { o.disk.package.integrity = sri })
    if (leg !== 'idle') change(`${leg}/restarted.json`, o => { o.disk.package.integrity = sri })
  }
  for (const leg of ['mounted-73', 'mounted-74', 'idle']) setPin(leg, original)
  assert.equal(check().integrity, original)
  setPin('idle', different)
  assert.deepEqual(load('idle/pinned-packages.json').target.files, load('mounted-73/pinned-packages.json').target.files)
  assert.throws(check, /Native Desktop leg idle\/run\.json: Target tarball SRI/)
})

const gates = ['--filter weir-harness run check', '--filter weir-harness test', '--filter weir-test-harness run test:integration']

function cliFixture({ root, product }, previous, target, notes = changelog) {
  const pkg = join(product, 'package.json')
  writeFileSync(pkg, manifest(previous))
  const scripts = join(root, 'scripts')
  mkdirSync(scripts)
  for (const file of ['release.mjs', 'release-upgrade-evidence.mjs']) cpSync(new URL(file, import.meta.url), join(scripts, file))
  writeFileSync(join(root, 'CHANGELOG.md'), notes)
  const fakePnpm = join(root, 'fake-pnpm.mjs')
  writeFileSync(fakePnpm, `
    import { readFileSync } from 'node:fs'
    const args = process.argv.slice(2).join(' ')
    const { version } = JSON.parse(readFileSync('plugins/weir-harness/package.json'))
    console.log('ran', version, args)
    if (args === process.env.FAIL_GATE) process.exit(1)
  `)
  // Never inherit the caller's repository, signing, hooks or evidence settings.
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', WEIR_PNPM: fakePnpm }
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim()
  git('init', '--quiet', '--template=')
  assert.equal(git('remote'), '')
  git('config', '--local', 'user.name', 'Fixture')
  git('config', '--local', 'user.email', 'fixture@example.invalid')
  git('add', '.')
  git('commit', '--quiet', '-m', 'fixture')
  const head = git('rev-parse', 'HEAD')
  const run = (...flags) => spawnSync(process.execPath, [join(scripts, 'release.mjs'), target, ...flags], { cwd: root, env, encoding: 'utf8' })
  function unchanged(tags = '') {
    assert.equal(git('rev-parse', 'HEAD'), head)
    assert.equal(git('tag', '--list'), tags)
    assert.equal(readFileSync(pkg, 'utf8'), manifest(previous))
    assert.equal(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), notes)
  }
  return { git, run, unchanged, env, head }
}

function assertGates(stdout, version, expected = gates) {
  assert.deepEqual(stdout.match(/^ran .*$/gm) ?? [], expected.map(args => `ran ${version} ${args}`))
}

for (const [previous, target] of [['3.1.1', '3.1.2'], ['3.1.2', '3.2.0']]) {
  test(`CLI routine ${previous} → ${target} runs all gates without Desktop`, t => {
    const { git, run, unchanged, head } = cliFixture(fixture(t), previous, target)
    for (const dry of [true, false]) {
      const result = dry ? run('--dry-run') : run()
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /native Desktop .*not required/)
      assert.doesNotMatch(result.stdout, /verified/)
      assertGates(result.stdout, dry ? previous : target)
      if (dry) unchanged()
      assert.equal(git('status', '--short'), '')
    }
    assert.equal(git('rev-parse', 'HEAD^'), head)
    assert.equal(git('show', '--format=', '--name-only', 'HEAD'), 'CHANGELOG.md\nplugins/weir-harness/package.json')
    assert.equal(git('tag', '--list'), `v${target}`)
    assert.equal(git('rev-parse', `v${target}`), git('rev-parse', 'HEAD'))
  })
}

test('CLI dry run cannot skip historical evidence and never writes the version or changelog', t => {
  const matrix = matrixFixture(t)
  const { env, run, unchanged } = cliFixture(matrix, '2.7.4', version)
  const denied = run('--dry-run', '--skip-it')
  assert.equal(denied.status, 1, denied.stderr)
  assert.match(denied.stderr, /Set WEIR_UPGRADE_EVIDENCE/)
  unchanged()
  env.WEIR_UPGRADE_EVIDENCE = matrix.matrixPath
  const allowed = run('--dry-run', '--skip-it')
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.match(allowed.stdout, /native Desktop upgrade matrix verified/)
  const { digest, integrity } = matrix.check()
  assert(allowed.stdout.includes(`sha256:${digest}; tarball ${integrity}`))
  assert.match(allowed.stdout, /dry-run complete/)
  assertGates(allowed.stdout, '2.7.4', gates.slice(0, 2))
  unchanged()
})

function assertDenied(result, error) {
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, error)
  assert.doesNotMatch(result.stdout, /verified|^ran /m)
}

for (const previous of [undefined, ['3.1.1'], ' 3.1.1 ', '3.1.1-rc.1', '3.1.2']) {
  test(`CLI rejects source ${JSON.stringify(previous)} before writing`, t => {
    const { run, unchanged } = cliFixture(fixture(t), previous, '03.1.2')
    assertDenied(run(), /manifest|invalid version/)
    unchanged()
  })
}

test('CLI rejects a dirty tree, existing tag and empty notes before writing', t => {
  const { git, run, unchanged } = cliFixture(fixture(t), '3.1.1', '3.1.2', '## [Unreleased]\n')
  assertDenied(run(), /Unreleased section is empty/)
  unchanged()
  git('tag', 'v3.1.2')
  assertDenied(run(), /tag v3.1.2 already exists/)
  unchanged('v3.1.2')
  git('rm', '--cached', 'fake-pnpm.mjs')
  assertDenied(run(), /worktree is not clean/)
  unchanged('v3.1.2')
})

for (const [index, gate] of gates.entries()) {
  test(`CLI stops without commit or tag on failed ${gate}`, t => {
    const { git, run, env, head } = cliFixture(fixture(t), '3.1.1', '3.1.2')
    env.FAIL_GATE = gate
    const result = run()
    assert.equal(result.status, 1, result.stderr)
    assertGates(result.stdout, '3.1.2', gates.slice(0, index + 1))
    assert.equal(git('rev-parse', 'HEAD'), head)
    assert.equal(git('tag', '--list'), '')
  })
}

test('CLI requires proof for both historical incidents even without an explicit path', t => {
  for (const [previous, target] of [['2.7.4', '2.7.5'], ['2.7.6', '3.0.0']]) {
    const { run, unchanged } = cliFixture(fixture(t), previous, target)
    assertDenied(run('--dry-run'), /Set WEIR_UPGRADE_EVIDENCE/)
    assertDenied(run('--skip-it'), /Set WEIR_UPGRADE_EVIDENCE/)
    unchanged()
  }
})

test('CLI never falls back to routine release for invalid explicit evidence', t => {
  const { root, matrixPath, product } = matrixFixture(t)
  const { env, run, unchanged } = cliFixture({ root, product }, '3.1.1', '3.1.2')
  for (const [path, error] of [
    ['', /Set WEIR_UPGRADE_EVIDENCE/], ['  ', /Set WEIR_UPGRADE_EVIDENCE/],
    ['matrix.json', /Set WEIR_UPGRADE_EVIDENCE/], [join(root, 'missing.json'), /ENOENT/],
    [matrixPath, /Stale evidence version/],
  ]) {
    env.WEIR_UPGRADE_EVIDENCE = path
    for (const flags of [[], ['--dry-run'], ['--skip-it'], ['--dry-run', '--skip-it']]) {
      assertDenied(run(...flags), error)
      unchanged()
    }
  }
})

test('CLI verifies explicit RC4 upgrade proof in addition to all three gates', t => {
  const matrix = matrixFixture(t, '3.1.2', '3.1.1', '0.3.0-rc.4')
  const { env, run } = cliFixture(matrix, '3.1.1', '3.1.2')
  env.WEIR_UPGRADE_EVIDENCE = matrix.matrixPath
  const { digest, integrity } = matrix.check()
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /native Desktop upgrade matrix verified/)
  assert(result.stdout.includes(`sha256:${digest}; tarball ${integrity}`))
  assertGates(result.stdout, '3.1.2')
})
