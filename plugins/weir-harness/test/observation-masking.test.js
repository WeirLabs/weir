import assert from 'node:assert/strict'
import test from 'node:test'
import * as masking from '../src/context-guard/observation-masking.js'

const options = { maskKeepRecentSteps: 6, maskMinResultChars: 1500, maskMinReclaimTokens: 12000 }
const result = (seq, fields = {}) => ({ seq, originalSeq: seq, absoluteStep: 1, toolName: 'bash',
  anchorPaths: [], anchorPathsComplete: true, charCount: 2500, originalCharCount: 2500,
  supersededByEdit: false, mutation: false, masked: false, isError: false,
  ...fields })
const quote = (entry) => ({ pointer: masking.formatObservationPointer(entry, 10), shadowedTokens: 6155, reclaimedTokens: 6000 })

test('selects one priced batch at the inclusive floor and prioritizes superseded observations', () => {
  const ordinary = result(1)
  const superseded = result(2, { toolName: 'read', supersededByEdit: true, targetPath: '/src/a.js' })
  const results = [ordinary, superseded]
  const batch = masking.selectObservationMasks(results, 10, options, quote)
  assert.deepEqual(batch.entries.map(entry => entry.seq), [2, 1])
  assert.equal(batch.reclaimedTokens, 12000)
  assert.match(batch.entries[0].pointer, /read.*\/src\/a\.js.*2500 characters.*9 steps ago/s)
  assert.match(batch.entries[0].pointer, /reread_observation\(\{"seq":2\}\)/)
  assert.equal(masking.selectObservationMasks(results, 10, { ...options, maskMinReclaimTokens: 12001 }, quote), null)
})

test('keeps recent, failed, short, ambiguous and mutating results out before quoting', () => {
  const observations = [
    result(1, { isError: true }),
    result(2, { seq: 32, toolName: 'read', anchorPaths: ['/a', '/b'] }),
    result(3, { toolName: 'grep', anchorPaths: ['/a'] }),
    result(4, { toolName: 'grep', anchorPathsComplete: false }),
    result(5, { absoluteStep: 5 }),
    result(6, { absoluteStep: 4, charCount: 1500 }),
    result(7, { charCount: 1499 }),
    result(8, { toolName: 'lsp_rename' }),
    result(9, { mutation: true }),
    result(10, { toolName: 'hash_edit' }),
    result(11, { toolName: 'lsp_symbols', masked: true }),
    result(12, { isError: true, toolName: 'delegate' }),
    result(13, { absoluteStep: 0 }),
    result(14, { toolName: 'lsp_unknown' }),
  ]
  const lookedUp = []
  const batch = masking.selectObservationMasks(observations, 10, options, entry => { lookedUp.push(entry.seq); return quote(entry) })
  assert.deepEqual(lookedUp, [1, 6])
  assert.deepEqual(batch.entries.map(entry => entry.seq), [1, 6])
  const noOriginal = masking.selectObservationMasks(observations, 10, options, entry => entry.seq === 1 ? null : quote(entry))
  assert.equal(noOriginal, null)
})

test('uses the origin of a native trim and never formats command text as a recovery hint', () => {
  const entry = result(50, { originalSeq: 2, argsPreview: 'secret token', targetPath: 'secret command' })
  const pointer = masking.formatObservationPointer(entry, 10)
  assert.match(pointer, /bash: 2500 characters, 9 steps ago/)
  assert.match(pointer, /reread_observation\(\{"seq":2\}\)/)
  assert.doesNotMatch(pointer, /secret|rerun/)
})
