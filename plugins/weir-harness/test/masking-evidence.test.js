import assert from 'node:assert/strict'
import test from 'node:test'
import { cacheState, createMaskEvidence, foldMaskEvidence, maskingInterval, reuseSteps, sampleGrowth, verifyMaskCooldown } from '../src/context-guard/masking-evidence.js'

const a = { provider: 'mock', model: 'a' }
const b = { ...a, model: 'b' }
const zero = { inputTokens: 100, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 102 }
const warm = { ...zero, cacheReadTokens: 1000, totalTokens: 1102 }
const header = (config, reason = 'change', extra) => ['request/header', { header: { config }, reason, ...extra }]
const context = route => ['request/context', route]
const start = turn => ['step/start', { turn, step: 1 }]
const end = turn => ['step/end', { turn, step: 1 }]
const message = (turn, usage, route = a, interrupted) => ['assistant/message', {
  turn, step: 1, usage, message: { source: { kind: 'model', ...route } }, interrupted,
}, 'append']
const attempt = turn => ['assistant/attempt', { turn, step: 1 }]
const step = (turn, usage, route) => [start(turn), message(turn, usage, route), end(turn)]
const replace = ['tool/result', {}, { op: 'replace' }]

function stream(initial = createMaskEvidence()) {
  let state = initial
  const events = []
  return {
    events,
    get state() { return state },
    get cache() { return cacheState(state, a) },
    add(...inputs) {
      for (const [type, data, surfaceOp] of inputs) {
        const event = { type, data, surfaceOp, seq: events.length }
        events.push(event)
        state = foldMaskEvidence(state, event)
      }
    },
    sample(tokens) { state = sampleGrowth(state, tokens, a) },
    reuse(tokens, window = 100_000) { return reuseSteps(state, tokens, window, 0.72) },
  }
}

function coldStream() {
  const f = stream()
  f.add(start(1), header(a, 'initial', { startsSeries: true }), context(a), message(1, zero), end(1))
  assert.equal(f.cache, 'unknown')
  f.add(...step(2, zero)) // No new header for an unchanged request.
  assert.equal(f.cache, 'unknown')
  f.add(...step(3, zero))
  assert.equal(f.cache, 'suspected-cold')
  return f
}

test('initial series opens inside the step, unchanged headers persist, and the third dual zero settles only at step/end', () => {
  const f = coldStream()
  f.add(...step(4, warm))
  assert.equal(f.cache, 'warm')
  f.add(...step(5, zero), ...step(6, zero), start(7), message(7, zero), ['tool/result', { error: { code: 'EXIT_2' } }, 'append'])
  assert.equal(f.cache, 'unknown')
  f.add(end(7))
  assert.equal(f.cache, 'suspected-cold')
  assert.equal(cacheState(f.state, b), 'unknown')
  assert.equal(cacheState(createMaskEvidence(a, a), a), 'unknown', 'retained metadata is not replayed usage')
})

test('failed attempts break the streak; a real retry counts once and interrupted or orphaned boundaries never count', () => {
  const f = coldStream()
  f.add(start(4), attempt(4))
  assert.equal(f.cache, 'unknown')
  f.add(message(4, zero), end(4), end(4), ...step(4, zero), end(5), ...step(6, zero))
  assert.equal(f.cache, 'unknown')
  f.add(...step(7, zero))
  assert.equal(f.cache, 'suspected-cold')
  f.add(start(8), message(8, zero, a, true), end(8))
  assert.equal(f.cache, 'unknown')
  f.add(...step(9, zero), start(10), attempt(10), end(10), ...step(11, zero), ...step(12, zero))
  assert.equal(f.cache, 'unknown')
  f.add(...step(13, zero))
  assert.equal(f.cache, 'suspected-cold')
  f.add(start(14), end(14))
  assert.equal(f.cache, 'unknown')
})

test('missing buckets, invalid totals or counters, write-only and one miss cannot waive the penalty', () => {
  for (const usage of [undefined, { ...zero, cacheWriteTokens: undefined }, { ...zero, cacheReadTokens: undefined },
    { ...zero, inputTokens: 0 }, { ...zero, outputTokens: -1 }, { ...zero, cacheWriteTokens: 2, totalTokens: 104 },
    { ...zero, totalTokens: 103 }, { ...zero, totalTokens: Infinity }, { ...warm, inputTokens: Number.MAX_SAFE_INTEGER + 1 }]) {
    const f = coldStream()
    f.add(...step(4, usage), ...step(5, zero), ...step(6, zero))
    assert.equal(f.cache, 'unknown', JSON.stringify(usage))
    f.add(...step(7, zero))
    assert.equal(f.cache, 'suspected-cold')
  }
  const f = stream(createMaskEvidence(a, a))
  f.add(...step(1, { inputTokens: 10, outputTokens: 2, cacheReadTokens: 25 }))
  assert.equal(f.cache, 'warm')
  f.add(['working-directory/change', {}])
  assert.equal(f.cache, 'warm', 'no time-based expiry or waiver')
  f.add(...step(2, zero))
  assert.equal(f.cache, 'unknown')
})

test('route ABA, resume/series, replacement, compaction and inheritance clear evidence without joining in-flight calls', () => {
  for (const resets of [[header(b), context(b), header(a), context(a)], [context(b), context(a)],
    [header(a, 'resume')], [header(a, 'series')], [header(a, 'change', { startsSeries: true })],
    [replace], [['compaction/start', {}]], [['compaction/end', {}]], [['session/end-seed', {}]]]) {
    const f = coldStream()
    f.add(start(4), message(4, zero), ...resets, end(4))
    assert.equal(f.cache, 'unknown')
    f.add(...step(5, zero), ...step(6, zero))
    assert.equal(f.cache, 'unknown')
    f.add(...step(7, zero))
    assert.equal(f.cache, 'suspected-cold')
  }
  const f = coldStream()
  f.add(...step(4, zero, b))
  assert.equal(f.cache, 'unknown', 'source must agree with active request header and context')
})

test('growth uses a bounded sequence of first readings, clamps negatives and gaps, and shares the pre-cut room', () => {
  const f = stream(createMaskEvidence(a, a))
  assert.equal(f.reuse(50_000, 1_000_000), 30)
  assert.equal(f.reuse(65_000), 0)
  f.add(...step(1, zero)); f.sample(40_000); f.sample(20_000)
  f.add(...step(2, zero)); f.sample(48_000)
  assert.equal(f.reuse(56_000), 2)
  f.add(...step(3, zero)); f.sample(46_000)
  assert.equal(f.reuse(56_000), 4, 'negative growth contributes zero, not -2000')
  f.add(...step(4, zero)); f.sample(70_000)
  assert.equal(f.reuse(56_000), 1, 'spike affects available reuse')
  f.add(...step(5, zero), ...step(6, zero)); f.sample(56_000)
  assert.equal(f.reuse(56_000), 1, 'missing boundary establishes a new baseline with 8192 fallback')
  for (let turn = 7; turn <= 13; turn++) {
    f.add(...step(turn, zero)); f.sample(turn === 7 ? 60_000 : 60_001)
  }
  assert.equal(f.reuse(56_000), 15, 'latest six readings exclude the older spike and reach the 1024 floor')
  f.add(replace); f.sample(10_000)
  assert.equal(f.reuse(56_000), 1, 'replacement clears growth; a pressure-only remeasurement cannot seed it')
})

test('cooldown requires six distinct completed calls strictly after the batch tail, independent of routing and age settings', () => {
  const f = stream()
  f.add(start(1), message(1, zero), end(1), replace)
  const batch = { endSeq: 3 }
  const state = { maskingBatches: [batch], lastNativeCompactionEndSeq: -1, maskKeepRecentSteps: 0 }
  f.add(message(1, zero), end(1), ...step(2, zero), ...step(2, zero), start(3), attempt(3), end(3),
    start(4), message(4, zero, a, true), end(4), ...step(5, zero), header(b), context(b), replace,
    ['compaction/start', {}], ['compaction/end', { error: {} }], ...step(6, zero), ...step(7, zero), ...step(8, zero))
  assert.equal(verifyMaskCooldown(state, f.events, f.events.length), false)
  assert.equal(verifyMaskCooldown({ ...state, maskKeepRecentSteps: 1000 }, f.events, f.events.length), false)
  f.add(start(9), attempt(9), message(9, zero), end(9))
  assert.equal(verifyMaskCooldown(state, f.events, f.events.length), true, 'same raw events after restart')
  const missing = [...f.events]; delete missing[batch.endSeq + 1]
  assert.equal(verifyMaskCooldown(state, missing, missing.length), false)
  const skewed = [...f.events]; [skewed[4], skewed[5]] = [skewed[5], skewed[4]]
  assert.equal(verifyMaskCooldown(state, skewed, skewed.length), false)
  assert.equal(verifyMaskCooldown({ ...state, lastNativeCompactionEndSeq: batch.endSeq + 1 }, [], f.events.length), true)
  assert.equal(verifyMaskCooldown({ ...state, maskingBatches: [] }, [], f.events.length), true)
})

test('masking interval has an inclusive first watermark and exclusive yield/high-context boundaries', () => {
  const options = { maskTriggerThreshold: 0.55, softThreshold: 0.72 }
  for (const [tokens, window, cache, expected, overrides] of [
    [5499, 10_000, 'unknown', false], [5500, 10_000, 'unknown', true], [5999, 10_000, 'warm', true],
    [6000, 10_000, 'suspected-cold', false], [5726, 9000, 'unknown', false],
    [31_999, 1_000_000, 'unknown', false], [32_000, 1_000_000, 'unknown', true],
    [199_999, 1_000_000, 'warm', true], [200_000, 1_000_000, 'warm', false],
    [200_000, 1_000_000, 'unknown', false], [200_000, 1_000_000, 'suspected-cold', true],
    [450_000, 1_000_000, 'warm', false], [450_000, 1_000_000, 'unknown', false],
    [450_000, 1_000_000, 'suspected-cold', true], [600_000, 1_000_000, 'suspected-cold', false],
    [4500, 10_000, 'unknown', false, { softThreshold: 0.57 }], [5500, 10_000, 'unknown', false, { softThreshold: 0.57 }],
    [32_000, 0, 'unknown', false], [32_000, Infinity, 'unknown', false], [32_000, 100_000.1, 'unknown', false],
    [32_000.1, 100_000, 'unknown', false], [-1, 100_000, 'unknown', false],
  ]) assert.equal(maskingInterval(tokens, window, { ...options, ...overrides }, cache), expected, `${tokens}, ${window}, ${cache}`)
})
