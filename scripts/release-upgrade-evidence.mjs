import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const PACKAGE = 'weir-harness'
const PUBLIC_PINS = {
  '2.7.3': 'sha512-PfaqunGdayFR3IqeeqbHB+FovSwyEB2MRkB8h5meYK+WVfhKoOxSwsQCEXRIcydyKsKCQd8cK2Va4oae2tWARg==',
  '2.7.4': 'sha512-rZGA92+ewXiGPp1186IZ4Auc8DBAgy5u8S1EWO7hFYYFRyVJezIZlHJJznK5VH8Rftu99PWXGQoMxKIUZe9O6Q==',
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const text = value => typeof value === 'string' && value.trim().length > 0

export function desktopVersionFor(target) {
  if (target === '3.2.5') return '0.3.0-rc.5'
  if (target === '3.1.0' || target === '3.1.1' || target === '3.1.2') return '0.3.0-rc.4'
  return Number(target.split('.')[0]) >= 3 ? '0.3.0-rc.1' : '0.2.2-rc.5'
}

// The raw fixture pins extracted tarballs and checks every installed file against
// this kind of map. Sort paths lexically, not according to the machine's locale.
export function payloadDigest(files) {
  const paths = Object.keys(files).sort()
  assert(paths.includes('package.json'), 'Package proof is missing package.json')
  return sha256(JSON.stringify(paths.map(path => {
    assert(hex(files[path]), `Missing SHA-256 for ${path}`)
    return [path, files[path]]
  })))
}

export function releasePayload(dir, versionedManifest) {
  const [inventory] = JSON.parse(execFileSync('npm', [
    'pack', '.', '--dry-run', '--ignore-scripts', '--json', '--offline', '--workspaces=false', '--logs-max=0', '--update-notifier=false',
  ], { cwd: dir, encoding: 'utf8' }))
  assert.equal(inventory.name, PACKAGE, 'Unexpected npm pack inventory')
  return payloadDigest(Object.fromEntries(inventory.files.map(({ path }) => {
    const file = join(dir, path)
    assert(lstatSync(file).isFile(), `Expected regular packed file ${path}`)
    return [path, sha256(path === 'package.json' ? versionedManifest : readFileSync(file))]
  })))
}

function json(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch (error) { throw new Error(`Cannot read evidence ${path}: ${error.message}`, { cause: error }) }
}

function requireBelow(root, path) {
  const rel = relative(root, path)
  assert(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), `Evidence path must stay under ${root}: ${path}`)
  return path
}

function checkDisk(disk, version, pin, profile) {
  assert.equal(disk.version, version, 'Wrong version on disk')
  assert.equal(disk.dependency, version, 'Expected an exact registry dependency')
  assert.equal(disk.selected, true, 'Bundle is not selected on disk')
  assert.equal(disk.directory, join(profile, 'node_modules', PACKAGE), 'Disk proof is outside the isolated profile')
  assert.equal(disk.package?.integrity, pin.integrity, 'Disk package integrity does not match pinned tarball')
  assert.equal(disk.package?.fileCount, Object.keys(pin.files).length, 'Disk package file count does not match pinned tarball')
}

function checkCheckpoint(point, version, pin, { profile }) {
  checkDisk(point.disk, version, pin, profile)
  const { list, identity, isolation } = point
  assert(list?.name === PACKAGE && list.version === version && list.installed === true && list.enabled === true && list.availability === 'profile', 'Host list did not verify the enabled profile bundle')
  assert(point.ui?.split('\n').includes(`v${version}`), 'Desktop UI did not show the installed version')
  assert(isolation?.profile?.path === profile && Number.isInteger(isolation.profile.dev) && Number.isInteger(isolation.profile.ino), 'Missing isolated profile identity')
  assert([identity?.host?.pid, identity?.main?.pid].every(pid => Number.isInteger(pid) && pid > 0) && text(identity.targetId) && identity.document?.origin === 'dsh-app://app', 'Missing Desktop/Host identity')
}

function nativeRpc(read, suffix, method) {
  const { request, response, at } = read(`rpc-${suffix}.json`)
  const body = response?.body
  assert(request?.type === 'client-request' && request.method === method && text(request.rpcId) &&
    response?.status === 200 && body?.type === 'server-response' && body.rpcId === request.rpcId &&
    body.result?.ok === true && Number.isFinite(at), `Missing successful native ${method} RPC (${suffix})`)
  return { args: request.payload?.args, value: body.result.value, at, rpcId: request.rpcId }
}

function checkHistory(read, history, updateAt) {
  const { sessionId, title, events } = history
  const command = nativeRpc(read, 'history-command', 'commands/execute')
  const rename = nativeRpc(read, 'history-rename', 'session/rename')
  const before = nativeRpc(read, 'history-before', 'session/events')
  const after = nativeRpc(read, 'history-after', 'session/events')
  const commandId = command.value?.commandId
  const result = command.value?.result
  const renameSeq = rename.value?.seq
  assert.deepEqual(command.args, { agentId: sessionId, line: '/capabilities receipt', submittedAttachments: [] }, 'Wrong predecessor history command')
  assert(text(commandId) && result?.kind === 'success' && text(result.text), 'Missing predecessor command receipt')
  assert.deepEqual(rename.args, { request: { sessionId, title } }, 'Wrong predecessor history rename')
  assert(rename.value?.title === title && Number.isSafeInteger(renameSeq) && renameSeq > 0, 'Missing predecessor rename receipt')
  assert(command.at <= rename.at && rename.at <= before.at && before.at <= updateAt && updateAt <= after.at &&
    new Set([command.rpcId, rename.rpcId, before.rpcId, after.rpcId]).size === 4, 'Native history RPCs did not bracket the update')

  for (const { args, value } of [before, after]) {
    assert.deepEqual(args, { request: { address: { kind: 'session', sessionId }, throughSeq: renameSeq, maxMessages: 1 } }, 'Wrong predecessor history request or cut')
    assert(value?.cursor === renameSeq && value.hasMore === false && Array.isArray(value.records), 'Missing native history page at the predecessor cut')
  }
  const record = (page, type, match) => {
    const matches = page.records.filter(row => row?.type === 'event' && row.event?.type === type && match(row.event))
    assert.equal(matches.length, 1, `Missing or ambiguous durable ${type} history record`)
    return matches[0]
  }
  const run = record(before.value, 'command/run', ({ data }) => data?.commandId === commandId)
  const done = record(before.value, 'command/done', ({ data }) => data?.commandId === commandId)
  const renamed = record(before.value, 'session/title', ({ seq }) => seq === renameSeq)
  const commandRunSeq = run.event.seq, commandDoneSeq = done.event.seq
  assert([commandRunSeq, commandDoneSeq].every(seq => Number.isSafeInteger(seq) && seq > 0) &&
    commandRunSeq < commandDoneSeq && commandDoneSeq < renameSeq, 'Wrong durable history record order')
  assert(run.event.data.name === 'capabilities' && run.event.data.args === ' receipt' && run.event.data.source?.kind === 'user' &&
    done.event.data.kind === 'success' && done.event.data.text === result.text &&
    renamed.event.data?.title === title && renamed.event.data.source?.kind === 'user', 'Durable history does not match the seeded command and rename')
  for (const row of [run, done, renamed]) {
    const { type, seq, time } = row.event
    assert(Number.isFinite(time), `Missing durable ${type} event time`)
    assert.deepEqual(record(after.value, type, event => event.seq === seq), row, `Durable ${type} history record changed`)
  }
  const index = { cursor: renameSeq, renameSeq, commandId, commandRunSeq, commandDoneSeq }
  assert.deepEqual(events, index, 'Seed history index does not match the native records')
  const retained = read('candidate-history.json')
  assert(retained.sessionId === sessionId && retained.preset === 'weir' && retained.title === title, 'Wrong retained history session')
  assert.deepEqual(retained.events, index, 'Retained history index does not match the native records')
}

function checkPreservation(read, seed) {
  // Both snapshots must show the probe's explicit overrides and their effective values,
  // not a matching pair of stock settings. Ignore unrelated defaults and schema metadata.
  for (const [file, snapshot] of [
    ['candidate-seed.json', seed],
    ['candidate-preservation.json', read('candidate-preservation.json')?.after],
  ]) {
    const { settings, preset, defaults } = snapshot ?? {}
    assert(settings?.ns === 'weir-settings' && preset?.ns === 'agent-preset-registry', `${file}: Missing or wrong settings namespaces`)
    assert(settings.user?.notifyEnabled === false && settings.value?.notifyEnabled === false, `${file}: Expected explicit and effective notifyEnabled=false`)
    assert(preset.user?.selectedDefault === 'minimal' && preset.value?.selectedDefault === 'minimal', `${file}: Expected explicit and effective selectedDefault=minimal`)
    assert.deepEqual(defaults, ['minimal'], `${file}: Expected minimal as the only Host default preset`)
  }
}

function checkTarget(target, run, digest) {
  assert(target?.url === `${run.registry}${PACKAGE}/-/${PACKAGE}-${run.to}.tgz` && /^sha512-[A-Za-z0-9+/]{86}==$/.test(target.integrity), 'Missing pinned target tarball')
  assert.equal(payloadDigest(target.files), digest, 'Stale package contents: installed tarball does not match the release payload')
}

function checkFreshInstall(read, file, run, digest) {
  const { mode, to, profile, version, workspace } = run
  const root = dirname(file('run.json'))
  assert(mode === 'fresh' && run.from === undefined, 'Expected a fresh installation')
  assert(run.dshHome === join(root, 'dsh') && profile === join(root, 'dsh/profiles/desktop') && workspace === join(root, 'workspace'), 'Wrong isolated fresh profile')
  const empty = read('fresh-profile.json')
  assert.deepEqual(empty.dependencies, {}, 'Expected empty initial dependencies')
  assert.deepEqual(empty.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'], 'Expected a clean Desktop profile')
  const install = read('baseline-cli.json')
  const cli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
  assert.deepEqual(read('cli-version.json'), { cli, cliVersion: version }, 'Wrong native CLI version')
  assert(install.cli === cli && install.exitCode === 0 && install.error === undefined, 'Native CLI install failed')
  assert.deepEqual(install.args, ['plugin', '--profile', 'desktop', 'add', `${PACKAGE}@${to}`], 'Wrong native CLI installation target')
  const { source, target } = read('pinned-packages.json')
  assert.equal(source, undefined, 'Unexpected predecessor in fresh proof')
  checkTarget(target, run, digest)
  const archive = readFileSync(file(`pinned/${to}/${PACKAGE}.tgz`))
  assert.equal(`sha512-${createHash('sha512').update(archive).digest('base64')}`, target.integrity, 'Pinned candidate archive SRI mismatch')
  const lock = readFileSync(file('dsh/profiles/desktop/pnpm-lock.yaml'), 'utf8')
  assert(lock.includes(`\n  ${PACKAGE}@${to}:\n    resolution: {integrity: ${target.integrity}}\n`), 'Installed pnpm lock does not match candidate SRI')
  const point = read('before.json')
  checkCheckpoint(point, to, target, run)
  const { main, host, hostListener, hostPort } = point.identity
  assert(host.ppid === main.pid && host.command.includes(`/dsh-desktop-host/lib/index.js `) && host.command.includes(` ${profile} `) &&
    main.command.includes(`--user-data-dir=${join(root, 'userData')} `) && hostListener.pid === host.pid && hostListener.address === `127.0.0.1:${hostPort}`,
  'Host does not belong to the isolated Desktop')
  const cleanup = read('cleanup.json')
  assert(cleanup.remaining.length === 0 && cleanup.cdpListeners.length === 0 && cleanup.leaseSocketRemains === false &&
    cleanup.hostListeners.some(row => row.port === hostPort) && cleanup.hostListeners.every(row => row.listeners.length === 0), 'Incomplete isolated Desktop cleanup')
  const inventory = nativeRpc(read, 'bundles', 'pluginManager/listBundles')
  assert.deepEqual(inventory.args, {})
  assert(inventory.value.some(row => row.name === '@deepseek-ai/dsh-base' && row.version === version && row.enabled === true && row.availability === 'installation'), 'Wrong running Desktop Host version')
  assert.equal(point.list.source, `${PACKAGE}@${to}`, 'Expected exact registry selection')
  assert.deepEqual(inventory.value.filter(row => row.name === PACKAGE), [point.list], 'Host inventory differs from installed checkpoint')
  const verdict = read('verdict.json')
  assert(verdict.mode === mode && verdict.candidateProbe === true && verdict.verdict === 'fresh-verified', 'Missing successful fresh verdict')
  const sessions = read('session.json')
  assert(sessions.mode === mode && sessions.created === null && sessions.before.every(row => row.running === false && !/^weir(?:$|-)/.test(row.preset)), 'Unexpected predecessor session')
  const { created, oldId } = read('candidate-created.json')
  const create = nativeRpc(read, 'created', 'session/create')
  assert.deepEqual(create.args, { request: { cwd: workspace, agentPreset: 'weir' } }, 'Wrong fresh session request')
  assert.deepEqual(create.value, created, 'Wrong fresh session response')
  assert(oldId === undefined && !sessions.before.some(row => row.sessionId === created.sessionId), 'Reused predecessor session')
  const final = read('candidate-final.json')
  assert.deepEqual(final.identity, point.identity, 'Fresh readback changed Host or window')
  assert(final.sessions.every(row => row.running === false), 'Unexpected running session')
  const { checks, restarted } = read('candidate-checks.json')
  assert(restarted === false && ['sessions', 'capabilities', 'panel'].every(key => checks?.[key] === 'passed'), 'Incomplete fresh readback checks')
  checkReadback(read, run, point, target, created, oldId, final)
  const capabilities = read('candidate-capabilities.json')
  for (const [key, method] of [['receipt', 'weirCapabilities/receipt'], ['listing', 'weirCapabilities/list']]) {
    const rpc = nativeRpc(read, key, method)
    assert.deepEqual(rpc.args, { sessionId: created.sessionId }, `Wrong ${method} session`)
    assert.deepEqual(rpc.value, capabilities[key], `Wrong ${method} readback`)
  }
  return { mode, integrity: target.integrity }
}
function checkLeg(read, file, { version, digest, sources, fresh }) {
  const run = read('run.json')
  const { mode, from, to } = run
  assert.equal(to, version, 'Wrong target version')
  assert(run.candidateProbe === true && text(run.version) && isAbsolute(run.profile), 'Expected a stock Desktop candidate probe in an isolated profile')
  assert(/^http:\/\/127\.0\.0\.1:\d+\/$/.test(run.registry), 'Candidate registry must be on loopback')
  const expected = desktopVersionFor(to)
  assert.equal(run.version, expected, `Expected DSH ${expected} for Weir ${to}`)
  if (fresh) return checkFreshInstall(read, file, run, digest)
  assert(['mounted', 'idle'].includes(mode) && sources.includes(from), 'Wrong source, target, or mode')
  const rpc = read('native-rpc.json')
  const args = rpc.request?.payload?.args
  const answer = rpc.response?.result
  assert(rpc.status === 200 && rpc.url === 'dsh-app://app/api/pluginManager/updateBundle' && rpc.request?.method === 'pluginManager/updateBundle' && text(rpc.request.rpcId) && rpc.request.rpcId === rpc.response.rpcId && args?.name === PACKAGE && args.version === to && answer?.ok === true, 'Missing successful native Desktop update RPC')
  const confirm = read('clicks.json').find(click => click.label === 'stock Update confirmation')?.observed
  assert(confirm?.trusted === true && Number.isFinite(confirm.at) && rpc.at >= confirm.at - 50, 'Missing trusted Desktop Update confirmation')
  const native = answer.value
  const result = native?.result
  assert(native?.from === from && native.to === to && native.step === 'install', 'Native receipt has the wrong from/to or did not reach install')
  assert.equal(native.restore, undefined, 'Native update restored the predecessor')
  assert(result?.stage === 'enable' && result.bundle === PACKAGE && result.version === to && result.enabled === true && result.packageResult?.exitCode === 0 && result.error === undefined, 'Native install did not return the enabled target with pnpm exit 0')
  assert.deepEqual(result.registries, [run.registry], 'Wrong native update registry')
  const restarted = result.application === 'restart-required'
  assert(restarted || result.application === 'applied', `Native application failed: ${result.application}`)
  assert(restarted ? text(result.restartReason) : result.restartReason === undefined, 'Inconsistent native restart status')
  const title = read('outcome.json').ui?.split('\n')[0]
  assert((restarted ? [`${to} installed; it takes effect after a restart`, `已安装 ${to}，重启后生效`] : [`Updated to ${to}`, `已更新到 ${to}`]).includes(title), 'Native UI outcome does not match the install result')

  const { source, target } = read('pinned-packages.json')
  assert(source?.url === `${run.registry}${PACKAGE}/-/${PACKAGE}-${from}.tgz` && /^sha512-[A-Za-z0-9+/]{86}==$/.test(source.integrity), 'Missing pinned published source tarball')
  if (Object.hasOwn(PUBLIC_PINS, from)) assert.equal(source.integrity, PUBLIC_PINS[from], 'Source is not the public npm artifact')
  checkTarget(target, run, digest)
  const before = read('before.json')
  const after = read('after.json')
  checkCheckpoint(before, from, source, run)
  checkCheckpoint(after, to, target, run)
  assert.deepEqual(after.isolation, before.isolation, 'Isolated profile changed during native update')
  assert.deepEqual(after.identity, before.identity, 'Host or window changed during native update')

  let verified = after
  if (restarted) {
    const quit = read('restart-quit.json')
    assert.equal(quit.method, 'NSRunningApplication.terminate', 'Missing ordinary Desktop quit proof')
    assert.deepEqual(quit.exit, { code: 0, signal: null }, 'Desktop did not quit cleanly')
    assert.deepEqual(quit.owner?.host, before.identity.host, 'Quit did not target the original Host')
    assert.deepEqual(quit.owner?.main, before.identity.main, 'Quit did not target the original Desktop')
    assert(quit.remaining?.length === 0 && quit.cdpListeners?.length === 0 && Array.isArray(quit.hostListeners) && quit.hostListeners.every(row => row.listeners?.length === 0) && quit.leaseSocketRemains === false, 'Old Desktop did not fully exit')
    verified = read('restarted.json')
    checkCheckpoint(verified, to, target, run)
    assert.deepEqual(verified.isolation, before.isolation, 'Relaunch did not use the same isolated profile')
    assert(verified.identity.host.pid !== before.identity.host.pid && verified.identity.main.pid !== before.identity.main.pid && verified.identity.targetId !== before.identity.targetId, 'Relaunch did not create a new Host and Desktop window')
  }

  const verdict = read('verdict.json')
  assert(verdict.candidateProbe === true && verdict.mode === mode && verdict.native === result.application && verdict.verdict === (restarted ? 'restart-verified' : 'applied'), 'Fixture did not pass native verification')
  const { checks, restarted: probedAfterRestart } = read('candidate-checks.json')
  assert.equal(probedAfterRestart, restarted, 'Readback ran in the wrong restart phase')
  assert(['preservation', 'sessions', 'capabilities', 'panel'].every(key => checks?.[key] === 'passed'), 'Missing or degraded Desktop readback checks')
  const seed = read('candidate-seed.json')
  checkPreservation(read, seed)
  const final = read('candidate-final.json')
  assert.deepEqual(final.identity, verified.identity, 'Readback did not run on the verified Host and window')
  const sessions = read('session.json')
  const { oldId, created } = read('candidate-created.json')
  assert(sessions.mode === mode && Array.isArray(sessions.before) && sessions.before.every(item => item.running === false), 'Missing baseline session readback')
  const mounted = sessions.before.filter(item => item.agentAvailable === true && /^weir(?:$|-)/.test(item.preset))
  if (mode === 'mounted') {
    assert(mounted.length === 1 && mounted[0].preset === 'weir' && text(oldId) && mounted[0].sessionId === oldId && oldId === sessions.created?.created?.sessionId && checks.history === 'passed', 'Missing mounted predecessor session')
    const { history } = seed
    const retained = final.sessions.find(row => row.sessionId === oldId)
    assert(history?.sessionId === oldId && text(history.title) && retained?.title === history.title && retained.preset === 'weir' && (restarted || retained.agentAvailable === true), 'Persisted predecessor session was not retained')
    checkHistory(read, history, rpc.at)
  } else {
    assert(mounted.length === 0 && !oldId && sessions.created === null, 'Idle control had a mounted Weir session')
  }
  checkReadback(read, run, verified, target, created, oldId, final)
  return { mode, from, integrity: target.integrity }
}

function checkReadback(read, run, verified, target, created, oldId, final) {
  assert(text(created?.sessionId) && created.sessionId !== oldId && created.agentPreset === 'weir' && final.sessions.some(row => row.sessionId === created.sessionId && row.agentAvailable === true && row.preset === 'weir'), 'Missing fresh Weir session on verified Host')
  const { sessionId, receipt, listing } = read('candidate-capabilities.json')
  const skillRoot = join(verified.disk.directory, 'skills')
  const builtin = receipt?.effective?.skillIdentities?.some(skill =>
    skill.scope === 'weir-builtin' && skill.root === skillRoot && text(skill.opaqueId))
  const marker = listing?.skills?.find(item => item.name === 'registry-qa-readback')
  assert(sessionId === created.sessionId && receipt?.status === 'applied' &&
    Array.isArray(receipt.warnings) && receipt.warnings.length === 0 &&
    Number.isInteger(receipt.revision) && receipt.revision >= 0 && builtin && Array.isArray(receipt.effective.mcpServers) &&
    marker?.identity?.scope === 'user' && marker.identity.root === join(run.dshHome, 'skills') &&
    marker.selected === false && marker.conflict === false, 'Missing or degraded fresh-session backend receipt')
  const panel = read('candidate-panel.json')
  const network = read('candidate-panel-network.json')
  const { response, receivedDigest, expected } = network
  assert(text(panel.content) && response?.status === 200 && network.cached === false &&
    !response.fromDiskCache && !response.fromServiceWorker && !response.fromPrefetchCache &&
    network.finished?.requestId === network.requestId && text(network.requestId) && !network.failed &&
    hex(receivedDigest) && receivedDigest === expected?.servedDigest && expected.digest === target.files['lib/client.taste-page.js'],
  'Missing target UI panel or matching served asset readback')
}

export function requireUpgradeEvidence(matrixPath, { version, previous, product, manifest }) {
  assert(matrixPath && isAbsolute(matrixPath), 'Set WEIR_UPGRADE_EVIDENCE to the absolute path of the native Desktop matrix.json (see docs/contributing/releasing.md)')
  const matrix = json(matrixPath)
  assert.equal(matrix?.version, version, 'Stale evidence version: matrix must name the requested release')
  assert(Array.isArray(matrix.legs) && matrix.legs.length > 0, 'Missing native Desktop legs')
  const root = realpathSync(dirname(matrixPath))
  // Only this release crosses the incompatible DSH baseline. Never select
  // fresh acceptance from an environment flag or a mode supplied by evidence.
  const fresh = version === '3.0.0' && previous === '2.7.6'
  if (fresh) assert.equal(matrix.legs.length, 1, 'Expected one native fresh installation leg')
  const sources = version === '2.7.5' ? ['2.7.3', '2.7.4'] : [previous]
  assert(sources.every(from => from !== version && /^\d+\.\d+\.\d+$/.test(from)), 'Expected a distinct published predecessor in the current release manifest')
  const digest = releasePayload(product, manifest)
  let integrity
  const legs = matrix.legs.map(path => {
    assert(text(path) && !isAbsolute(path), 'Use relative run.json paths in the native Desktop matrix')
    const leg = realpathSync(requireBelow(root, resolve(root, path)))
    requireBelow(root, leg)
    assert.equal(leg, join(dirname(leg), 'run.json'), 'Matrix legs must point to raw run.json receipts')
    try {
      const file = name => requireBelow(dirname(leg), realpathSync(join(dirname(leg), name)))
      const proof = checkLeg(name => json(file(name)), file, { version, digest, sources, fresh })
      integrity ??= proof.integrity
      assert.equal(proof.integrity, integrity, 'Target tarball SRI does not match the other matrix legs')
      return proof
    } catch (error) {
      throw new Error(`Native Desktop leg ${path}: ${error.message}`, { cause: error })
    }
  })
  if (fresh) return { digest, integrity, fresh: true }
  for (const from of sources) assert(legs.some(leg => leg.mode === 'mounted' && leg.from === from), `Missing mounted leg from ${from}`)
  assert(legs.some(leg => leg.mode === 'idle'), 'Missing idle control leg')
  return { digest, integrity }
}
