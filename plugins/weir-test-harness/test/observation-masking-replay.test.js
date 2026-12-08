import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import scenario from '../src/scenarios/observation-masking.js'
import { makeRunView } from '../src/run-view.js'

const fixture = name => fileURLToPath(new URL(`./fixtures/traces/observation-masking/${name}`, import.meta.url))
const controls = [
  ['reader leaks into default-off catalog', 'default-off at eligible pressure preserves results and advertises no reader', view => {
    view.requests.find(r => r.purpose === 'main').tools.push('reread_observation')
  }],
  ['a callback sees only part of the batch', 'two native prune/replace pairs publish one fully committed batch', view => {
    const first = view.records.find(r => r.kind === 'masking-event' && r.type === 'compaction/prune')
    first.tail = first.seq + 1
  }],
  ['readback after disable changes one text block', 'readback text blocks are byte-exact; only one source execution', view => {
    const calls = view.records.filter(r => r.kind === 'masking-event' && r.name === 'reread_observation')
    const result = view.records.find(r => r.kind === 'masking-event' && r.type === 'tool/result' && r.callId === calls[1].callId)
    result.contentHash = 'changed'
  }],
  ['source is dispatched again outside the model call list', 'readback text blocks are byte-exact; only one source execution', view => {
    view.records.push(structuredClone(view.records.find(r => r.kind === 'masking-source-execution')))
  }],
  ['active anchor edit does not land', 'old active anchor, latest shell failure and recent observation remain intact', view => {
    view.records.find(r => r.kind === 'masking-files').activeFirstLine = 'active first line'
  }],
  ['cold surface silently restores the original', 'fresh process cold-reopens the same canonical bytes and active pointers', view => {
    const replacement = view.records.find(r => r.kind === 'masking-event' && r.callId === 'masking-call-3' && r.surfaceOp?.op === 'replace')
    const cold = view.records2.find(r => r.kind === 'masking-cold')
    cold.surface = cold.surface.map(seq => seq === replacement.seq ? replacement.surfaceOp.startSeq : seq)
  }],
]

for (const [fault, expected, mutate] of controls) {
  test(`observation masking replay fails independently when ${fault}`, () => {
    const meta = JSON.parse(readFileSync(fixture('run.json'), 'utf8'))
    const failures = []
    const view = makeRunView({ ...meta, trace: fixture('trace.jsonl'), trace2: fixture('trace2.jsonl') }, {
      ws: fixture('ws'), check: (label, ok) => { if (!ok) failures.push(label) },
    })
    scenario.assert(view)
    assert.deepEqual(failures, [], 'unmodified capture must pass')
    mutate(view)
    scenario.assert(view)
    assert.deepEqual(failures, [expected])
  })
}
