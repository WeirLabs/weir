import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { byId } from '../src/scenarios/index.js'
import { makeRunView } from '../src/run-view.js'

const LOW = 'observation-masking'
const HIGH = 'observation-masking-high'
const fixture = (id, name) => fileURLToPath(new URL(`./fixtures/traces/${id}/${name}`, import.meta.url))
const fact = (view, kind) => view.records.find(r => r.kind === `masking-${kind}`)
const event = (rows, type, fields = {}) => rows.find(r => r.kind === 'masking-event' && r.type === type &&
  Object.entries(fields).every(([key, value]) => r[key] === value))
const nextInput = view => view.records.slice(view.records.indexOf(fact(view, 'boundary')) + 1).find(r => r.kind === 'masking-input')

function replay(id) {
  const meta = JSON.parse(readFileSync(fixture(id, 'run.json'), 'utf8'))
  const failures = []
  const view = makeRunView({ ...meta, trace: fixture(id, 'trace.jsonl'), trace2: id === LOW ? fixture(id, 'trace2.jsonl') : undefined }, {
    ws: fixture(id, 'ws'), check: (label, ok) => { if (!ok) failures.push(label) },
  })
  const scenario = byId(id)
  scenario.assert(view)
  assert.deepEqual(failures, [], 'unmodified installed capture must pass')
  return { scenario, view, failures }
}

const controls = [
  [LOW, 'reader leaks into the default-off catalog', 'fresh default-off has real pressure, zero Weir rewrites, and no model reader', view => {
    view.requests.find(r => r.purpose === 'main').tools.push('reread_observation')
  }],
  [LOW, 'the early eligible cut is claimed to be profitable', 'three eligible quotes make the early cut uneconomic and the two-result suffix profitable', view => {
    const decision = fact(view, 'decision')
    const earlyOnly = decision.nodes.find(n => n.seq === event(view.records, 'tool/result', { callId: 'masking-ballast-a' }).seq)
    decision.surfaceTokens -= earlyOnly.tokens
    earlyOnly.tokens = earlyOnly.heuristicTokens = 0
    const second = decision.nodes.find(n => n.seq === event(view.records, 'tool/result', { callId: 'masking-ballast-b' }).seq)
    decision.surfaceTokens -= second.tokens
    second.tokens = second.heuristicTokens = 0
  }],
  [LOW, 'only part of the batch was visible at first publication', 'two native prune/replace pairs publish one fully committed batch', view => {
    const first = event(view.records, 'compaction/prune')
    first.tail = first.seq + 1
  }],
  [LOW, 'an audit misstates the suffix charge', 'real TokenMeter falls immediately and the single subsequent audit matches the independent quote', view => {
    view.events.find(r => r.type === 'weir/observation-masking').data.estimatedInvalidatedTokens++
  }],
  [LOW, 'the chosen cut overwrites the earlier result in the actual request', 'next model input changes only the two winners and preserves the early result and protected content', view => {
    nextInput(view).toolContent.find(([id]) => id === 'masking-early')[1] = 'masked-earlier-output'
  }],
  [HIGH, 'the committed warm cache bucket was omitted', 'latest committed model step has explicit positive same-route cache reads', view => {
    const end = event(view.records, 'step/end', { seq: fact(view, 'decision').cursor })
    delete event(view.records, 'assistant/message', { turn: end.turn, step: end.step }).usage.cacheReadTokens
  }],
  [HIGH, 'the high warm request shows a rewritten result', 'high warm next request keeps originals without any Weir pointer, batch, or success audit', view => {
    const low = replay(LOW).view
    nextInput(view).toolContent.find(([id]) => id === 'masking-source')[1] = nextInput(low).toolContent.find(([id]) => id === 'masking-source')[1]
  }],
  [HIGH, 'the high warm leg emits a success audit', 'high warm next request keeps originals without any Weir pointer, batch, or success audit', view => {
    const audit = replay(LOW).view.events.find(r => r.type === 'weir/observation-masking')
    view.records.push({ ...audit, session: view.sessionId })
  }],
  ...['on', 'off'].map(tag => [LOW, `readback ${tag} changes a text block`, 'both live readbacks match original text blocks byte for byte with no source re-execution', view => {
    event(view.records, 'tool/result', { callId: `masking-${tag}` }).contentHash = 'changed'
  }]),
  [LOW, 'the source was dispatched again outside the model call list', 'both live readbacks match original text blocks byte for byte with no source re-execution', view => {
    view.records.push(structuredClone(fact(view, 'source-execution')))
  }],
  [LOW, 'the active anchor edit does not land', 'next model input changes only the two winners and preserves the early result and protected content', view => {
    fact(view, 'files').activeFirstLine = 'active first line'
  }],
  [LOW, 'cold replay restores the shadowed surface instead of the pointer', 'fresh process reopens the same persisted cut and retrieves original bytes with masking off', view => {
    const replacement = view.records.find(r => r.callId === 'masking-source' && r.surfaceOp?.op === 'replace')
    const cold = view.records2.find(r => r.kind === 'masking-cold')
    cold.surface = cold.surface.map(seq => seq === replacement.seq ? replacement.surfaceOp.startSeq : seq)
  }],
  [LOW, 'the cold process rereads different bytes', 'fresh process reopens the same persisted cut and retrieves original bytes with masking off', view => {
    event(view.records2, 'tool/result', { callId: 'masking-cold' }).contentHash = 'changed'
  }],
]

test('low and high captures replay independently in distinct sessions with the same candidate tools and ages', () => {
  const low = replay(LOW).view
  const high = replay(HIGH).view
  assert.notEqual(low.sessionId, high.sessionId)
  const candidates = view => fact(view, 'decision').quotes.map(({ seq, age }) => {
    const output = event(view.records, 'tool/result', { seq })
    return [output.callId, age, event(view.records, 'tool/call', { callId: output.callId }).name]
  })
  assert.deepEqual(candidates(low), candidates(high))
})

for (const [id, fault, expected, mutate] of controls) {
  test(`${id}: replay rejects when ${fault}`, () => {
    const { scenario, view, failures } = replay(id)
    mutate(view)
    scenario.assert(view)
    assert.deepEqual(failures, [expected])
  })
}
