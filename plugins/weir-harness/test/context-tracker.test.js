import assert from 'node:assert/strict'
import test from 'node:test'
import { contextTrackerProjection } from '../src/context-guard/tracker.js'

const { init, apply, stateSchema } = contextTrackerProjection
const header = { id: 'session-tracker', version: 4, createdAt: 0, isSeeded: false, cwd: '/repo' }
const text = text => ({ type: 'text', text })

// The tool pipeline appends the raw argument string on call and cites the
// call seq on result; the result's identity lives on its nested message.
function log() {
  const events = []
  function add(type, data, surface) {
    const event = { type, seq: events.length, time: events.length, data, ...surface }
    events.push(event)
    return event
  }
  function call(name, args, { turn = 1, step = 1, callId = `call-${events.length}` } = {}) {
    return add('tool/call', { callId, name, turn, step, arguments: JSON.stringify(args) })
  }
  function settle(callEvent, { content = [text('result')], meta, error, isError } = {}) {
    const { callId, turn, step } = callEvent.data
    const message = { id: `result-${events.length}`, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content }
    if (isError) message.isError = true
    return add('tool/result', { turn, step, message, ...(meta && { meta }), ...(error && { error }) }, {
      surfaceOp: 'append', sourceEventSeqs: [callEvent.seq],
    })
  }
  return { add, call, settle, events }
}

function fold(events, state = init(header, 0)) {
  for (const event of events) state = apply(state, event)
  return state
}

test('the tracker correlates committed calls and results without caching content or arguments', () => {
  const { add, call, settle, events } = log()
  const user = add('user/message', { id: 'user-0', role: 'user', source: { kind: 'user' }, content: [text('secret-user')] }, { surfaceOp: 'append' })
  const read = call('read', { file_path: 'old-name.js', offset: 3 }, { callId: '__proto__' })
  const shell = call('bash', { command: 'secret-command', description: 'secret-description', workdir: '/repo' })
  const shellResult = settle(shell, { content: [text('secret-stdout\n[exit code: 2]')], meta: { cwd: '/repo' } })
  const result = settle(read, { content: [text('🪐ok'), text('!')], meta: { path: '/repo/actual.js', offset: 3, lines: [{ number: 3, text: 'secret-file' }], totalLines: 3 } })

  assert.equal(contextTrackerProjection.key, 'weirContextTrackerV3')
  assert.equal(contextTrackerProjection.stateVersion, 3)
  assert.deepEqual(Object.keys(contextTrackerProjection.wire.view(init(header, 0))), ['batches', 'rereadSeqs', 'summary'])
  const empty = init(header, 0)
  assert.strictEqual(apply(empty, user), empty)
  const pending = fold(events.slice(0, 3))
  assert.deepEqual(pending.readPaths, [])
  assert.doesNotMatch(JSON.stringify(pending), /secret-/)
  const finished = fold(events.slice(3), pending)
  assert.deepEqual(finished.readPaths, ['/repo/actual.js'])
  assert.deepEqual(finished.modifiedPaths, [])
  assert.deepEqual(finished.surfaceResults[result.seq], {
    seq: result.seq, originalSeq: result.seq, callId: '__proto__', toolName: 'read',
    targetPath: '/repo/actual.js', argsPreview: null, anchorPaths: ['/repo/actual.js'], anchorPathsComplete: true,
    turn: 1, step: 1, absoluteStep: 0, mutation: false, isError: false, charCount: 4, originalCharCount: 4, supersededByEdit: false, masked: false,
  })
  assert.equal(finished.surfaceResults[shellResult.seq].toolName, 'bash')
  assert.equal(finished.surfaceResults[shellResult.seq].isError, true)
  assert.equal(finished.surfaceResults[shellResult.seq].argsPreview, null)
  assert.doesNotMatch(JSON.stringify(finished), /secret-|🪐ok/)
  assert.deepEqual(pending.surfaceResults, {})
  assert.deepEqual(stateSchema.parse(JSON.parse(JSON.stringify(finished))), finished)
})

test('successful edits supersede older anchors per path, without disarming other grep matches or later reads', () => {
  const { add, call, settle, events } = log()
  const a = settle(call('read', { file_path: 'a.js' }), { meta: { path: '/repo/a.js' } })
  add('working-directory/change', { cwd: '/repo/sub' })
  const grep = settle(call('grep', { pattern: 'secret-pattern', path: '..' }), {
    meta: { shape: 'matches', total: 2, truncated: false, files: [
      { path: '../a.js', matches: [{ lineNumber: 1, line: 'secret-grep-a' }] },
      { path: './b.js', matches: [{ lineNumber: 1, line: 'secret-grep-b' }] },
    ] },
  })
  settle(call('hash_edit', { file_path: 'a.js', edits: [{ text: 'secret-edit' }] }), { meta: { diffs: [] } })
  settle(call('hash_edit', { file_path: 'a.js', edits: [{ text: 'secret-edit' }] }), { isError: true })
  const before = fold(events)
  assert.deepEqual(before.modifiedPaths, [])
  assert.deepEqual(before.surfaceResults[grep.seq].anchorPaths, ['/repo/a.js', '/repo/sub/b.js'])
  assert.equal(before.surfaceResults[grep.seq].targetPath, '/repo')

  settle(call('hash_edit', { file_path: 'a.js', edits: [{ text: 'secret-edit' }] }), {
    meta: { diffs: [{ path: '/repo/a.js', oldText: 'secret-old', newText: 'secret-new' }] },
  })
  const afterFirstEdit = fold(events)
  assert.deepEqual(afterFirstEdit.modifiedPaths, ['/repo/a.js'])
  assert.equal(afterFirstEdit.surfaceResults[a.seq].supersededByEdit, true)
  assert.deepEqual(afterFirstEdit.surfaceResults[grep.seq].anchorPaths, ['/repo/sub/b.js'])
  assert.equal(afterFirstEdit.surfaceResults[grep.seq].supersededByEdit, false)

  settle(call('write', { file_path: 'b.js', content: 'secret-body' }), { meta: { operation: 'update', path: '/repo/sub/b.js', diffs: [] } })
  const fresh = settle(call('read', { file_path: './b.js' }))
  const last = fold(events)
  assert.deepEqual(last.modifiedPaths, ['/repo/sub/b.js', '/repo/a.js'])
  assert.deepEqual(last.readPaths, ['/repo/sub/b.js', '/repo/a.js'])
  assert.equal(last.surfaceResults[grep.seq].supersededByEdit, true)
  assert.deepEqual(last.surfaceResults[fresh.seq].anchorPaths, ['/repo/sub/b.js'])
  assert.equal(last.surfaceResults[fresh.seq].supersededByEdit, false)
  assert.doesNotMatch(JSON.stringify(last), /secret-/)
})

function user(add, content, source = { kind: 'user' }, surface = { surfaceOp: 'append' }) {
  return add('user/message', { id: `user-${content}`, role: 'user', source, content: [text(content)] }, surface)
}

function prune(add, result, replacement) {
  const { seq } = result
  add('compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount: 20 })
  return add('tool/result', { ...result.data, message: { ...result.data.message, content: [text(replacement)] } }, {
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
  })
}

function compactLog(add, { id, turn = null, startSeq, endSeq, shadowedSeqs }) {
  const lifecycle = { compactionId: id, turn }
  const start = add('compaction/start', lifecycle)
  const summary = add('compaction/summary', {
    compactionId: id, summary: [text('secret-summary')], shadowedRange: { start: startSeq, end: endSeq },
    shadowedSeqs, shadowedTokenCount: 20, provider: 'test', model: 'model',
  })
  const checkpoint = (checkpointId = id, sources = [start.seq, summary.seq, ...shadowedSeqs]) =>
    user(add, 'secret-checkpoint', { kind: 'compact-checkpoint', compactionId: checkpointId }, {
      surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: sources,
    })
  const end = error => add('compaction/end', { ...lifecycle, ...(error && { error }) })
  return { start, summary, checkpoint, end }
}

test('pruned results retain their observation age and replacement targets follow surface order', () => {
  const { add, call, settle, events } = log()
  const first = settle(call('read', { file_path: 'a.js' }), { content: [text('original body')] })
  const second = settle(call('read', { file_path: 'b.js' }))
  const tail = settle(call('read', { file_path: 'c.js' }))
  const rewritten = prune(add, first, 'short')
  const before = fold(events.slice(0, rewritten.seq - 1))
  assert.strictEqual(apply(before, events[rewritten.seq - 1]).surfaceResults, before.surfaceResults, 'prune price alone does not edit the surface')
  const after = fold(events.slice(rewritten.seq - 1), before)
  assert.equal(after.surfaceResults[first.seq], undefined)
  assert.deepEqual(after.surfaceResults[rewritten.seq], {
    ...before.surfaceResults[first.seq], seq: rewritten.seq, charCount: 5, masked: false,
  })
  assert.strictEqual(after.readPaths, before.readPaths)

  // Replacements take the old position. Include an extra citation to c.js;
  // native replay allows provenance outside the actual shadowed span.
  const replace = user(add, 'secret-replacement', undefined, {
    surfaceOp: { op: 'replace', startSeq: rewritten.seq, endSeq: second.seq },
    sourceEventSeqs: [rewritten.seq, second.seq, tail.seq],
  })
  const replaced = apply(after, replace)
  assert.deepEqual(Object.keys(replaced.surfaceResults), [String(tail.seq)])
  assert.deepEqual(replaced.readPaths, ['/repo/c.js', '/repo/b.js', '/repo/a.js'])
})

test('native completion requires a matching summary and installed checkpoint, including on cold replay', () => {
  for (const failure of ['end-only', 'summary-only', 'wrong-id', 'uncited-summary', 'checkpoint-replaced', 'error', null]) {
    const { add, call, settle, events } = log()
    const first = user(add, 'secret-old-user')
    const read = settle(call('read', { file_path: 'a.js' }))
    const tx = compactLog(add, { id: 'native-1', startSeq: first.seq, endSeq: read.seq, shadowedSeqs: [first.seq, read.seq] })
    if (failure === 'end-only') events.length = tx.start.seq + 1
    if (!['end-only', 'summary-only'].includes(failure)) {
      const checkpoint = tx.checkpoint(failure === 'wrong-id' ? 'other-native-id' : undefined,
        failure === 'uncited-summary' ? [tx.start.seq, first.seq, read.seq] : undefined)
      if (failure === 'checkpoint-replaced') user(add, 'secret-other-replacement', undefined, {
        surfaceOp: { op: 'replace', startSeq: checkpoint.seq, endSeq: checkpoint.seq }, sourceEventSeqs: [checkpoint.seq],
      })
    }
    const end = tx.end(failure === 'error' ? ['secret-commit-failure'] : undefined)
    const live = fold(events)
    assert.equal(live.lastNativeCompactionEndSeq, failure === null ? end.seq : -1, failure ?? 'confirmed')
    assert.equal(fold(events.slice(0, -1)).lastNativeCompactionEndSeq, -1, 'no watermark before end')
    assert.doesNotMatch(JSON.stringify(live), /secret-/)
    for (let cut = 0; cut < events.length; cut++) {
      const checkpoint = stateSchema.parse(JSON.parse(JSON.stringify(fold(events.slice(0, cut)))))
      assert.deepEqual(fold(JSON.parse(JSON.stringify(events.slice(cut))), checkpoint), live)
    }
  }
})

test('path histories evict least-recent entries without expiring active anchors', () => {
  const { call, settle, events } = log()
  const a = settle(call('read', { file_path: 'a.js' }))
  settle(call('write', { file_path: 'touched.js', content: 'new' }))
  for (let i = 0; i < 31; i++) {
    settle(call('read', { file_path: `read-${i}.js` }))
    settle(call('write', { file_path: `write-${i}.js`, content: 'new' }))
  }
  settle(call('read', { file_path: './read-0.js' }))
  settle(call('write', { file_path: './write-0.js', content: 'new' }))
  settle(call('read', { file_path: 'read-31.js' }))
  settle(call('write', { file_path: 'write-31.js', content: 'new' }))
  const state = fold(events)
  assert.equal(state.readPaths.length, 32)
  assert.equal(state.modifiedPaths.length, 32)
  assert.deepEqual(state.readPaths.slice(0, 3), ['/repo/read-31.js', '/repo/read-0.js', '/repo/read-30.js'])
  assert.deepEqual(state.modifiedPaths.slice(0, 3), ['/repo/write-31.js', '/repo/write-0.js', '/repo/write-30.js'])
  assert.ok(!state.readPaths.includes('/repo/a.js'))
  assert.ok(!state.modifiedPaths.includes('/repo/touched.js'))
  assert.deepEqual(state.surfaceResults[a.seq].anchorPaths, ['/repo/a.js'])
})

test('truncated grep metadata does not prove that all of its file anchors were superseded', () => {
  const { call, settle, events } = log()
  const grep = settle(call('grep', { pattern: 'needle', path: 'src' }), {
    meta: { shape: 'matches', files: [{ path: 'src/a.js', matches: [{ lineNumber: 1, line: 'a' }] }], total: 30, truncated: true },
  })
  settle(call('write', { file_path: 'src/a.js', content: 'changed' }))
  const result = fold(events).surfaceResults[grep.seq]
  assert.deepEqual(result.anchorPaths, [])
  assert.equal(result.anchorPathsComplete, false)
  assert.equal(result.supersededByEdit, false)
})

test('checkpoint schema rejects malformed state rather than feeding it to the reducer', () => {
  const initial = init(header, 0)
  const { call, settle, events } = log()
  const result = settle(call('read', { file_path: 'a.js' }))
  const completed = fold(events)
  assert.throws(() => stateSchema.parse({ ...initial, replacementPositions: [] }), /Invalid context tracker checkpoint/)
  assert.throws(() => stateSchema.parse({ ...initial, lastNativeCompactionEndSeq: '2' }), /Invalid context tracker checkpoint/)
  assert.throws(() => stateSchema.parse({ ...completed, surfaceResults: { [result.seq]: { ...completed.surfaceResults[result.seq], charCount: -1 } } }), /Invalid context tracker checkpoint/)
})

test('replay counts absolute steps across turns and distinguishes native trim from a Weir mask', () => {
  const { add, call, settle, events } = log()
  add('step/start', { turn: 1, step: 1 })
  const first = settle(call('bash', { command: 'ls' }), { content: [text('recorded observation')] })
  const mutation = settle(call('bash', { command: 'echo secret-command > saved' }))
  add('step/end', { turn: 1, step: 1 })
  add('step/start', { turn: 2, step: 1 })
  const later = settle(call('glob', { pattern: '*.js' }, { turn: 2, step: 1 }))
  add('step/end', { turn: 2, step: 1 })
  const trimmed = prune(add, first, 'native trim')
  const pointer = prune(add, trimmed, '[Weir masked observation] bash: recorded output')
  const state = fold(events)
  assert.equal(state.absoluteStep, 2)
  assert.equal(state.surfaceResults[later.seq].absoluteStep, 2)
  assert.equal(state.surfaceResults[mutation.seq].mutation, true)
  assert.equal(state.surfaceResults[pointer.seq].mutation, false)
  assert.equal(state.surfaceResults[pointer.seq].absoluteStep, 1)
  assert.equal(state.surfaceResults[pointer.seq].originalSeq, first.seq)
  assert.equal(state.surfaceResults[pointer.seq].originalCharCount, 20)
  assert.equal(state.surfaceResults[pointer.seq].masked, true)
  assert.doesNotMatch(JSON.stringify(state), /secret-command|recorded observation/)
  assert.deepEqual(fold(JSON.parse(JSON.stringify(events))), state)
})

const mask = '[Weir masked observation] '

test('native masking pairs coalesce only while contiguous and use the matched prune price', () => {
  const { add, call, settle, events } = log()
  const a = settle(call('read', { file_path: 'a.js' }), { content: [text('a'.repeat(160))] })
  const b = settle(call('bash', { command: 'ls' }), { content: [text('b'.repeat(240))] })
  const c = settle(call('glob', { path: '.' }), { content: [text('c'.repeat(320))] })
  settle(call('write', { file_path: 'a.js', content: 'secret-write' }))
  add('step/start', { turn: 1, step: 1 })
  const head = prune(add, a, mask + 'read')
  const tail = prune(add, b, mask + 'bash')
  add('step/end', { turn: 1, step: 1 })
  // An immediately preceding prune for another target must not price this item.
  add('compaction/prune', { shadowedSeqs: [tail.seq], shadowedTokenCount: 999 })
  const last = add('tool/result', { ...c.data, message: { ...c.data.message, content: [text(mask + 'glob')] } }, {
    surfaceOp: { op: 'replace', startSeq: c.seq, endSeq: c.seq }, sourceEventSeqs: [c.seq],
  })
  const view = contextTrackerProjection.wire.view(fold(events))
  assert.deepEqual(view.batches.map(batch => [batch.id, batch.startSeq, batch.firstItemSeq, batch.endSeq, batch.time, batch.absoluteStep]), [
    [String(head.seq), head.seq - 1, head.seq, tail.seq, head.time, 1],
    [String(last.seq), last.seq, last.seq, last.seq, last.time, 1],
  ])
  assert.deepEqual(view.batches[0].items[0], { seq: head.seq, pruneSeq: head.seq - 1, originalSeq: a.seq,
    callId: a.data.message.toolCallId, toolName: 'read', targetPath: '/repo/a.js', originalCharCount: 160,
    pointerCharCount: 30, shadowedTokens: 20, reclaimedTokens: 12, supersededByEdit: true })
  assert.equal(view.batches[0].totalOriginalChars, 400)
  assert.equal(view.batches[1].items[0].pruneSeq, null)
  assert.equal(view.batches[1].items[0].shadowedTokens, 80)
  assert.deepEqual(view.summary, { batchCount: 2, maskedCount: 3, activeMaskedCount: 3, totalShadowedTokens: 120, totalReclaimedTokens: 96 })

  // The masking history survives later native compaction of the live surface.
  add('step/start', { turn: 1, step: 2 })
  user(add, 'checkpoint', undefined, { surfaceOp: { op: 'replace', startSeq: head.seq, endSeq: tail.seq }, sourceEventSeqs: [head.seq, tail.seq] })
  assert.deepEqual(contextTrackerProjection.wire.view(fold(events)).summary, { ...view.summary, activeMaskedCount: 1 })
})

test('successful rereads are unique and replay through checkpoints without exposing tracker internals', () => {
  const { add, call, settle, events } = log()
  const result = settle(call('read', { file_path: 'a.js' }), { content: [text('secret-original')] })
  prune(add, result, mask + 'read')
  settle(call('reread_observation', { seq: result.seq + 10 }), { isError: true })
  settle(call('reread_observation', { seq: result.seq + 20 }), { error: { code: 'ERR' } })
  settle(call('reread_observation', { seq: '1' }))
  settle(call('reread_observation', { seq: result.seq }), { content: [text('secret-restored')] })
  settle(call('reread_observation', { seq: result.seq }))
  const { view, viewSchema } = contextTrackerProjection.wire
  const state = fold(events)
  const wire = view(state)
  assert.deepEqual(wire.rereadSeqs, [result.seq])
  assert.deepEqual(viewSchema.parse(JSON.parse(JSON.stringify(wire))), wire)
  assert.doesNotMatch(JSON.stringify(wire), /secret-|surfaceResults|pendingCalls|pendingPrune|replacementPositions|readPaths|modifiedPaths|anchorPaths/)
  assert.throws(() => viewSchema.parse({ ...wire, readPaths: ['/repo/a.js'] }), /Invalid context tracker view/)
  assert.throws(() => viewSchema.parse({ ...wire, rereadSeqs: [result.seq, result.seq] }), /Invalid context tracker view/)
  const bad = structuredClone(wire)
  bad.batches[0].items[0].reclaimedTokens = -1
  assert.throws(() => viewSchema.parse(bad), /Invalid context tracker view/)
  for (let cut = 0; cut <= events.length; cut++) {
    const checkpoint = stateSchema.parse(JSON.parse(JSON.stringify(fold(events.slice(0, cut)))))
    assert.deepEqual(view(fold(events.slice(cut), checkpoint)), wire, `checkpoint at ${cut}`)
  }
})

test('bounded detail history preserves lifetime totals; non-masking events retain the wire reference', () => {
  const { add, call, settle, events } = log()
  for (let i = 0; i < 129; i++) {
    const result = settle(call('bash', { command: 'ls' }), { content: [text('x'.repeat(100))] })
    prune(add, result, mask + 'bash')
  }
  for (let seq = 0; seq <= 256; seq++) settle(call('reread_observation', { seq }))
  const last = add('step/end', { turn: 1, step: 1 })
  const state = fold(events.slice(0, -1))
  const { view, viewSchema } = contextTrackerProjection.wire
  const wire = viewSchema.parse(view(state))
  assert.equal(wire.batches.length, 128)
  assert.equal(wire.batches[0].firstItemSeq, events[7].seq)
  assert.equal(wire.rereadSeqs.length, 256)
  assert.deepEqual([wire.rereadSeqs[0], wire.rereadSeqs.at(-1)], [1, 256])
  assert.deepEqual(wire.summary, { batchCount: 129, maskedCount: 129, activeMaskedCount: 129, totalShadowedTokens: 2580, totalReclaimedTokens: 1548 })
  assert.equal(view(apply(state, last)), wire)
})
