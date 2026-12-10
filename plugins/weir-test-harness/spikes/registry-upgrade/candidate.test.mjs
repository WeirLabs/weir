import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { assertChunk, assertUsefulReceipt, classifyCandidate, seedCandidate, verifyCandidateHistory } from './candidate.mjs'

const target = { from: '2.7.3', to: '2.7.5', registry: 'http://127.0.0.1:50494/' }
const nativeUpdate = (application, extra = {}) => ({ from: target.from, to: target.to, step: 'install', result: {
  application, stage: 'enable', enabled: true, version: target.to, bundle: 'weir-harness', packageResult: { exitCode: 0 }, registries: [target.registry], ...extra,
} })

test('only the matching native result, target disk version and UI authorize restart or immediate verification', () => {
  const restart = nativeUpdate('restart-required', { restartReason: 'unmanaged-plugin' })
  const prompt = '2.7.5 installed; it takes effect after a restart\nRestart DSH to apply the change.'
  assert.equal(classifyCandidate(restart, target, prompt, '2.7.5'), 'restart-required')
  assert.equal(classifyCandidate(nativeUpdate('applied'), target, 'Updated to 2.7.5\nThe new version is running.', '2.7.5'), 'applied')
  assert.throws(() => classifyCandidate(restart, target, 'Updated to 2.7.5', '2.7.5'), /restart notice/)
  assert.throws(() => classifyCandidate(restart, target, prompt, '2.7.3'), /target only/)
  assert.throws(() => classifyCandidate(nativeUpdate('restart-required'), target, prompt, '2.7.5'), /restart reason/)
  assert.throws(() => classifyCandidate(nativeUpdate('restart-required', { restartReason: 'unmanaged-plugin', registries: [null] }), target, prompt, '2.7.5'), /registry/)
})

test('a native failure or restore cannot authorize restart even when the restore requests one', () => {
  const restore = { version: '2.7.3', application: 'restart-required', restartReason: 'unmanaged-plugin' }
  const prompt = '已安装 2.7.5，重启后生效'
  assert.throws(() => classifyCandidate({ ...nativeUpdate('failed'), restore }, target, prompt, '2.7.3'), /restored/)
  assert.throws(() => classifyCandidate({ ...nativeUpdate('restart-required', { restartReason: 'unmanaged-plugin' }), restore }, target, prompt, '2.7.5'), /restored/)
  assert.throws(() => classifyCandidate(nativeUpdate('failed'), target, prompt, '2.7.5'), /activation failed/)
})

test('a retained inventory title is insufficient without the same native history at the pre-update cut', async () => {
  const sessionId = 'predecessor'
  const receiptText = '{"status":"applied"}'
  const commandId = 'native:1'
  const records = [
    { type: 'event', event: { type: 'command/run', seq: 1, time: 10,
      data: { commandId, name: 'capabilities', args: ' receipt', source: { kind: 'user' } } } },
    { type: 'event', event: { type: 'command/done', seq: 2, time: 11, data: { commandId, kind: 'success', text: receiptText } } },
    { type: 'event', event: { type: 'session/title', seq: 3, time: 12, data: { title: '', source: { kind: 'user' }, messageSeqs: [] } } },
  ]
  let page = { cursor: 3, hasMore: false, records }
  let row = { sessionId, preset: 'weir', agentAvailable: true, running: false }
  let calls = []
  const files = new Map()
  const save = (name, value) => files.set(name, value)
  const sessionFacts = async () => [row]
  const overrides = {}
  const rpc = async (method, args, file) => {
    calls.push({ method, args, file })
    switch (method) {
      case 'settings/describe': return { namespaces: [
        { ns: 'weir-settings', user: { notifyEnabled: overrides.notifyEnabled }, value: { notifyEnabled: overrides.notifyEnabled ?? true } },
        { ns: 'agent-preset-registry', user: { selectedDefault: overrides.selectedDefault } },
      ] }
      case 'agentPresets/list': return { presets: [{ id: overrides.selectedDefault ?? 'standard', isDefault: true }] }
      case 'settings/update': return Object.assign(overrides, args.patch)
      case 'commands/execute':
        assert.deepEqual(args, { agentId: sessionId, line: '/capabilities receipt', submittedAttachments: [] })
        return { commandId, result: { kind: 'success', text: receiptText } }
      case 'session/rename':
        assert.equal(args.request.sessionId, sessionId)
        row.title = records[2].event.data.title = args.request.title
        return { title: row.title, seq: 3 }
      case 'session/events': return structuredClone(page)
      default: assert.fail(`Unexpected RPC: ${method}`)
    }
  }
  const seed = await seedCandidate(rpc, save, sessionFacts, sessionId)
  const before = files.get('candidate-seed.json').history
  const index = { cursor: 3, renameSeq: 3, commandId, commandRunSeq: 1, commandDoneSeq: 2 }
  assert.deepEqual(before, { sessionId, preset: 'weir', title: row.title, events: index })
  const historyArgs = { request: { address: { kind: 'session', sessionId }, throughSeq: 3, maxMessages: 1 } }
  assert.deepEqual(calls.at(-1), { method: 'session/events', args: historyArgs, file: 'rpc-history-before.json' })

  // Relaunched Host retains the inventory row but no longer has its Agent.
  row = { ...row, agentAvailable: false }
  calls = []
  await verifyCandidateHistory({ rpc, save, sessionFacts, seed, restarted: true })
  assert.deepEqual(calls, [{ method: 'session/events', args: historyArgs, file: 'rpc-history-after.json' }])
  assert.deepEqual(files.get('candidate-history.json'), { ...row, events: index })

  const changed = (at, key, value) => records.map((record, i) => i === at
    ? { ...record, event: { ...record.event, [key]: value } } : record)
  for (const [badRecords, message] of [
    [records.slice(0, 2), /session\/title/],
    [changed(2, 'seq', 4), /session\/title/],
    [changed(2, 'data', { ...records[2].event.data, title: 'Different stored title' }), /session\/title/],
    [records.slice(1), /command\/run/],
    [changed(1, 'data', { ...records[1].event.data, text: 'Different stored receipt' }), /command\/done/],
  ]) {
    page = { ...page, records: badRecords }
    await assert.rejects(verifyCandidateHistory({ rpc, save, sessionFacts, seed, restarted: true }), message)
  }
})

test('a useful receipt proves actual Weir capabilities, not a running session with an empty feed', () => {
  const value = { status: 'applied', revision: 0, warnings: [], effective: { skillIdentities: [{ scope: 'weir-builtin', opaqueId: 'd' }], mcpServers: [] } }
  assert.doesNotThrow(() => assertUsefulReceipt(value))
  for (const invalid of [null, { status: 'not-found' }, { ...value, warnings: ['degraded'] }, { ...value, effective: { skillIdentities: [], mcpServers: [] } }]) {
    assert.throws(() => assertUsefulReceipt(invalid))
  }
})
test('lazy evidence rejects pre-click, cache, stale revision, and mismatched bytes', () => {
  const url = 'dsh-app://app/plugins/weir-harness/client.taste-page.js?rev=new'
  const bytes = Buffer.from('chunk')
  const installed = { revision: 'new', servedDigest: createHash('sha256').update(bytes).digest('hex') }
  const completed = {
    sent: { wallTime: 10, request: { url, method: 'GET' } },
    response: { url, status: 200 },
    finished: {}, cached: false, bytes,
  }
  assert.doesNotThrow(() => assertChunk(completed, installed, 'old', 9_000))
  assert.throws(() => assertChunk(completed, installed, 'old', 11_000), /after the trusted/)
  assert.throws(() => assertChunk({ ...completed, cached: true }, installed, 'old', 9_000), /uncached/)
  assert.throws(() => assertChunk(completed, installed, 'new', 9_000), /revision/)
  assert.throws(() => assertChunk({ ...completed, bytes: Buffer.from('other') }, installed, 'old', 9_000), /bytes/)
})
