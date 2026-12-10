import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { assertChunk, assertUsefulReceipt, classifyCandidate } from './candidate.mjs'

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
