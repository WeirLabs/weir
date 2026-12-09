import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClientChunk } from './helpers/load-client-chunk.js'
import { formatObservationPointer, isObservationPointer } from '../src/context-guard/observation-masking.js'

const { exports: model } = await loadClientChunk('lib/client.masking-model.js')

const original = { originalSeq: 37, toolName: 'read', targetPath: '/repo/a "b".js', originalCharCount: 8000, absoluteStep: 3 }
const pointer = formatObservationPointer(original, 10)
const item = { ...original, seq: 81, reclaimedTokens: 1900 }
const batch = { id: '81', firstItemSeq: 81, items: [item, { ...item, seq: 83, originalSeq: 42 }],
  totalShadowedTokens: 4000, totalReclaimedTokens: 3800, totalOriginalChars: 16000 }
const second = { id: '91', firstItemSeq: 91, items: [{ ...item, seq: 91, originalSeq: 45 }],
  totalShadowedTokens: 2000, totalReclaimedTokens: 1900, totalOriginalChars: 8000 }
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

test('partitioning shares run arrays across ignored entries but not across visible barriers', () => {
  const masking = key => ({ kind: 'masking', key })
  const ignored = { kind: 'ignored' }, barrier = { kind: 'barrier' }
  const runs = model.partitionMaskingRuns([ignored, masking('a'), ignored, masking('b'), barrier,
    ignored, masking('c'), masking('d'), barrier, barrier, masking('e'), ignored])
  assert.deepEqual([...runs], [['a', ['a', 'b']], ['b', ['a', 'b']], ['c', ['c', 'd']], ['d', ['c', 'd']], ['e', ['e']]])
  assert.equal(runs.get('a'), runs.get('b'))
  assert.equal(runs.get('c'), runs.get('d'))
  assert.equal(model.partitionMaskingRuns([ignored, barrier]).size, 0)
})

test('one projected batch renders only at its head, even before flow attachment', () => {
  const head = { seq: 81, text: pointer }, follower = { seq: 83, text: pointer }
  assert.deepEqual(model.resolveMaskingNode(projection, head), { kind: 'batch', batch, rereadSet: new Set([37]) })
  assert.equal(model.resolveMaskingNode(projection, head, [head, follower]).batch, batch)
  assert.deepEqual(model.resolveMaskingNode(projection, follower, [head, follower]), { kind: 'hidden' })
  assert.deepEqual(model.resolveMaskingNode(projection, follower), { kind: 'hidden' })
  assert.deepEqual(model.resolveMaskingNode(projection, undefined), { kind: 'hidden' })
  assert.deepEqual(model.resolveMaskingNode(projection, { seq: -1 }, [head]), { kind: 'hidden' })
})

test('distinct projected passes render a group with aggregate counts at the first batch only', () => {
  const run = [{ seq: 80 }, { seq: 81 }, { seq: 83 }, { seq: 91 }]
  const view = { batches: [second, batch], rereadSeqs: [37, 45] }
  const resolved = model.resolveMaskingNode(view, run[1], run)
  assert.deepEqual(resolved, { kind: 'group', batches: [batch, second], rereadSet: new Set([37, 45]),
    totalMaskedCount: 3, totalShadowedTokens: 6000, totalReclaimedTokens: 5700, totalOriginalChars: 24000 })
  for (const node of [run[0], ...run.slice(2)]) assert.deepEqual(model.resolveMaskingNode(view, node, run), { kind: 'hidden' })
})

test('a paged multi-node run represents an absent projected head at its first member', () => {
  const follower = { seq: 83, text: pointer }, nextPass = { seq: 91 }
  const run = [follower, { seq: 85 }, nextPass]
  const view = { batches: [{ ...batch, items: [...batch.items, { ...item, seq: 85 }] }, second] }
  const resolved = model.resolveMaskingNode(view, follower, run)
  assert.equal(resolved.kind, 'group')
  assert.deepEqual(resolved.batches, view.batches)
  for (const node of run.slice(1)) assert.deepEqual(model.resolveMaskingNode(view, node, run), { kind: 'hidden' })
  assert.deepEqual(model.resolveMaskingNode(view, follower, [follower]), { kind: 'hidden' })
})

test('fallback parses pointers and only coalesces contiguous items from the same atomic pass', () => {
  const run = [{ seq: 81, time: 99, text: pointer }, { seq: 83, text: pointer }, { seq: 87, text: pointer }]
  const fallback = model.resolveMaskingNode(undefined, run[0])
  assert.equal(fallback.kind, 'batch')
  assert.equal(fallback.batch.time, 99)
  assert.equal(fallback.batch.items[0].targetPath, original.targetPath)
  assert.equal(fallback.batch.items[0].originalSeq, 37)
  assert.equal(fallback.batch.totalShadowedTokens, 2000)
  assert.ok(fallback.batch.totalReclaimedTokens < 2000)
  const pass = model.resolveMaskingNode(undefined, run[0], run.slice(0, 2))
  assert.deepEqual(pass, { kind: 'batch', rereadSet: new Set(), batch: {
    ...fallback.batch, endSeq: 83, totalOriginalChars: 16000, totalShadowedTokens: 4000,
    totalReclaimedTokens: fallback.batch.totalReclaimedTokens * 2,
    items: [fallback.batch.items[0], { ...fallback.batch.items[0], seq: 83 }],
  } })
  const group = model.resolveMaskingNode(undefined, run[0], run)
  assert.equal(group.kind, 'group')
  assert.deepEqual(group.batches.map(batch => batch.items.map(item => item.seq)), [[81, 83], [87]])
  assert.equal(group.totalOriginalChars, 24000)
  assert.equal(group.totalReclaimedTokens, fallback.batch.totalReclaimedTokens * 3)
  for (const node of run.slice(1)) assert.deepEqual(model.resolveMaskingNode(undefined, node, run), { kind: 'hidden' })
  assert.deepEqual(model.resolveMaskingNode(undefined, { seq: 81, text: 'not a pointer' }), { kind: 'hidden' })
})

test('projected items are not folded into fallback batches even at adjacent sequences', () => {
  const run = [{ seq: 79, text: pointer }, { seq: 81, text: pointer }, { seq: 83, text: pointer }, { seq: 85, text: pointer }]
  const resolved = model.resolveMaskingNode(projection, run[0], run)
  assert.equal(resolved.kind, 'group')
  assert.deepEqual(resolved.batches.map(entry => entry.id), ['79', '81', '85'])
  assert.equal(resolved.batches[1], batch)
  assert.deepEqual(resolved.rereadSet, new Set([37]))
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
  assert.equal(model.dictionaries.en.passesMany, '{count} passes')
  assert.equal(model.dictionaries.zh.passesMany, '{count} 次遮蔽')
  assert.equal(model.dictionaries.en.passLabel, 'Pass {index}')
  assert.equal(model.dictionaries.zh.passLabel, '第 {index} 次')
})
