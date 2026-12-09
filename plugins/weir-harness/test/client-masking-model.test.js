import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { formatObservationPointer, isObservationPointer } from '../src/context-guard/observation-masking.js'

const { exports: model } = await loadClientChunk('lib/client.masking-model.js')

const original = { originalSeq: 37, toolName: 'read', targetPath: '/repo/a "b".js', originalCharCount: 8000, absoluteStep: 3 }
const pointer = formatObservationPointer(original, 10)
const item = { ...original, seq: 81, reclaimedTokens: 1900 }
const batch = { firstItemSeq: 81, items: [item, { ...item, seq: 83, originalSeq: 42 }] }
const projection = { batches: [batch], rereadSeqs: [37] }

test('client pointer recognition agrees with the host and parses the canonical fallback format', () => {
  const block = text => ({ type: 'text', text })
  for (const content of [[], [block(pointer)], [block(pointer), block('extra')], [block('normal')], [{ type: 'image' }]]) {
    assert.equal(model.isObservationPointerContent(content), isObservationPointer(content))
  }
  assert.equal(model.isObservationPointerContent(null), false)
  assert.deepEqual(model.parseObservationPointer(pointer), {
    toolName: 'read', targetPath: '/repo/a "b".js', originalCharCount: 8000, originalSeq: 37,
  })
  assert.equal(model.parseObservationPointer(pointer.replace('"seq":37', '"seq":-1')), null)
  assert.equal(model.parseObservationPointer('ordinary output'), null)
})

test('only a projected batch head renders; unavailable metadata falls back to one parsed item', () => {
  const head = model.resolveBatchForNode(projection, { seq: 81, text: pointer })
  assert.equal(head.kind, 'batch')
  assert.equal(head.batch, batch)
  assert.deepEqual(head.rereadSet, new Set([37]))
  assert.deepEqual(model.resolveBatchForNode(projection, { seq: 83, text: pointer }), { kind: 'hidden' })
  const fallback = model.resolveBatchForNode(undefined, { seq: 81, time: 99, text: pointer })
  assert.equal(fallback.kind, 'batch')
  assert.equal(fallback.batch.time, 99)
  assert.equal(fallback.batch.items[0].targetPath, original.targetPath)
  assert.equal(fallback.batch.items[0].originalSeq, 37)
  assert.equal(fallback.batch.totalShadowedTokens, 2000)
  assert.ok(fallback.batch.totalReclaimedTokens < 2000)
  assert.deepEqual(model.resolveBatchForNode(undefined, { seq: 81, text: 'not a pointer' }), { kind: 'hidden' })
})

test('reread model uses native start and result blocks, counts Unicode, and keeps failure distinct', () => {
  const call = { argsRaw: '{"seq":37}' }
  const content = [{ type: 'text', text: 'a🌒' }, { type: 'text', text: 'z' }]
  assert.deepEqual(model.resolveRereadToolModel(projection, { phase: 'result', block: { kind: 'result', call, content } }), {
    seq: 37, item, restoredCharCount: 3, text: 'a🌒\nz', error: false, pending: false,
  })
  assert.deepEqual(model.resolveRereadToolModel(projection, { phase: 'start', block: call }), {
    seq: 37, item, restoredCharCount: null, text: null, error: false, pending: true,
  })
  assert.deepEqual(model.resolveRereadToolModel(undefined, { phase: 'result', block: { kind: 'result', call, isError: true, content } }), {
    seq: 37, item: null, restoredCharCount: null, text: 'a🌒\nz', error: true, pending: false,
  })
  assert.equal(model.resolveRereadToolModel(undefined, { phase: 'preparing', block: { args: { get: () => 0 } } }).seq, 0)
})

test('formats metrics and shortens paths only at cwd boundaries', () => {
  assert.equal(model.formatTokenCount(14200), '14.2k')
  assert.equal(model.formatTokenCount(500), '500')
  assert.equal(model.formatTokenCount(1250000), '1.3m')
  assert.equal(model.formatCharCount(14020), '14,020')
  assert.equal(model.displayPath('/repo/a.js', '/repo/'), 'a.js')
  assert.equal(model.displayPath('/repo-other/a.js', '/repo'), '/repo-other/a.js')
  assert.equal(model.displayPath('C:\\repo\\src\\a.js', 'C:\\repo'), 'src/a.js')
  assert.equal(model.displayPath('/repo/', '/repo'), '.')
  assert.deepEqual(Object.keys(model.dictionaries.en), Object.keys(model.dictionaries.zh))
})
