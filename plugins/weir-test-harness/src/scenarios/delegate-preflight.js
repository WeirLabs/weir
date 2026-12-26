// Scenario: delegate-preflight — task 7.4 integration for the delegate
// load_skills batch preflight against the REAL mounted selection plugin.
// A parent with fixture-a accepted: a passing load_skills spawns normally
// (body prepended, maxDepth 1), while one-shot / background / supervised-
// group / three-item batches carrying an unselected skill each reject the
// whole batch with zero spawns — and the rejected supervision group's name
// is never sealed, so the SAME name spawns cleanly right after.
import { blockText, lastOfRole, textChunks, toolCallChunks, transcript, waitForMarker } from '../mock-kit.js'

const id = 'delegate-preflight'
const prompt = 'preflight-probe'

function* delegate(id, args) {
  for (const chunk of toolCallChunks('delegate', args)) {
    if (chunk.type === 'tool-call-delta') chunk.id = id
    if (chunk.type === 'block-end') chunk.block.id = id
    yield chunk
  }
}

function decide(options, obs) {
  const history = obs?.transcript ?? transcript(options)
  const lastTool = lastOfRole(options, 'tool')
  // Transcript-based child detection (the grouped-scenario pattern): the
  // trailing catalog/reminder messages make lastUser unreliable, and this
  // scenario spawns no fork children that would share the parent history.
  const child = marker => history.includes(marker) && !history.includes(prompt)

  // ---- child brains (only reachable when the preflight passed) ----
  if (!history.includes(prompt)) {
    if (history.includes('group member alpha done')) return textChunks('STATUS: completed\nREPORT: group member alpha done')
    if (history.includes('group member beta done')) return textChunks('STATUS: completed\nREPORT: group member beta done')
    if (child('GROUP_CHILD_A')) return textChunks('STATUS: completed\nREPORT: group member alpha done')
    if (child('GROUP_CHILD_B')) return textChunks('STATUS: completed\nREPORT: group member beta done')
    if (child('PASS_CHILD')) return textChunks(`loaded:${obs.sessionId}`)
    return textChunks('child idle turn')
  }

  const done = id => options.messages.some(m => m.role === 'tool' && m.toolCallId === id)
  if (lastTool.includes('LIFECYCLE_PROBE error')) return textChunks(`probe halted: ${lastTool.slice(0, 200)}`)
  if (!history.includes('done apply:[fixture-a]')) {
    return toolCallChunks('lifecycle_probe', { op: 'apply', skills: ['fixture-a'] })
  }
  if (!done('PASS')) {
    return delegate('PASS', { category: 'quick', prompt: 'PASS_CHILD\nTASK: confirm loading\nDELIVERABLE: the marker\nSCOPE: nothing else\nVERIFY: done\nSTOP WHEN: done', load_skills: ['fixture-a'] })
  }
  if (!done('FAIL_ONE')) {
    return delegate('FAIL_ONE', { category: 'quick', prompt: 'FAIL_ONE\nTASK: must never spawn\nDELIVERABLE: nothing\nSCOPE: nothing\nVERIFY: nothing\nSTOP WHEN: never', load_skills: ['unselected-skill'] })
  }
  if (!done('FAIL_BG')) {
    return delegate('FAIL_BG', { category: 'quick', prompt: 'FAIL_BG\nTASK: must never spawn\nDELIVERABLE: nothing\nSCOPE: nothing\nVERIFY: nothing\nSTOP WHEN: never', load_skills: ['unselected-skill'], run_in_background: true })
  }
  if (!done('FAIL_GROUP')) {
    return delegate('FAIL_GROUP', {
      group: 'preflight-g',
      tasks: [
        { category: 'quick', prompt: 'FAIL_GROUP_A\nTASK: must never spawn\nDELIVERABLE: nothing\nSCOPE: nothing\nVERIFY: nothing\nSTOP WHEN: never', load_skills: ['fixture-a'] },
        { category: 'quick', prompt: 'FAIL_GROUP_B\nTASK: must never spawn\nDELIVERABLE: nothing\nSCOPE: nothing\nVERIFY: nothing\nSTOP WHEN: never', load_skills: ['unselected-skill'] },
      ],
    })
  }
  if (!done('GROUP_CHILD_A')) {
    // The rejected batch never sealed the name: the SAME group name spawns.
    return delegate('GROUP_CHILD_A', {
      group: 'preflight-g',
      tasks: [
        { category: 'quick', prompt: 'GROUP_CHILD_A\nTASK: probe alpha\nDELIVERABLE: the marker\nSCOPE: nothing else\nVERIFY: done\nSTOP WHEN: done' },
        { category: 'quick', prompt: 'GROUP_CHILD_B\nTASK: probe beta\nDELIVERABLE: the marker\nSCOPE: nothing else\nVERIFY: done\nSTOP WHEN: done' },
      ],
    })
  }
  if (!(history.includes('group member alpha done') && history.includes('group member beta done'))) {
    // Bounded marker wait (design D1): keep the turn alive until BOTH group
    // members settle — never an unbounded hand-rolled sleep loop, and never a
    // last-role gate an interleaved snapshot could misalign.
    const verdict = waitForMarker(history, ['group member alpha done', 'group member beta done'])
    if (verdict.state === 'wait') return verdict.chunks
    return textChunks('unhandled preflight turn')
  }
  if (!done('FAIL_BATCH')) {
    return delegate('FAIL_BATCH', { tasks: [
      { category: 'quick', prompt: 'BATCH_A\nTASK: ok\nDELIVERABLE: nothing\nSCOPE: nothing\nVERIFY: nothing\nSTOP WHEN: never', load_skills: ['fixture-a'] },
      { category: 'quick', prompt: 'BATCH_B\nTASK: ok\nDELIVERABLE: nothing\nSCOPE: nothing\nVERIFY: nothing\nSTOP WHEN: never', load_skills: ['fixture-a'] },
      { category: 'quick', prompt: 'FAIL_BATCH\nTASK: must never spawn\nDELIVERABLE: nothing\nSCOPE: nothing\nVERIFY: nothing\nSTOP WHEN: never', load_skills: ['unselected-skill'] },
    ] })
  }
  return textChunks('parent observed preflight gates')
}

function observe(obs) {
  const messages = obs.messages ?? []
  const users = messages.filter(m => m.role === 'user').map(blockText).filter(text => text.startsWith('Agent lead sent a message:'))
  const results = messages.filter(m => m.role === 'tool')
  const successful = id => results.filter(m => m.toolCallId === id && !m.isError).map(blockText)
  return {
    sessionId: obs.sessionId ?? null,
    maxDepthOne: !(obs.toolNames ?? []).includes('delegate'),
    mergedAlphaSeen: users.some(text => text.includes('GROUP_CHILD_A\nTASK:')),
    mergedBetaSeen: users.some(text => text.includes('GROUP_CHILD_B\nTASK:')),
    sawPassMarker: successful('PASS').map(text => text.match(/loaded:([\w-]+)/)?.[1] ?? null),
    preflightRejection: results.filter(m => m.isError && blockText(m).includes('preflight rejected the whole batch (zero spawned): "unselected-skill" not-selected')).map(m => m.toolCallId),
    skillBodyPrepended: users.some(text => /<skill name="fixture-a">\s*CONTENT_fixture-a\s*<\/skill>\s*PASS_CHILD\nTASK:/.test(text)),
    oneShotResultSeen: users.some(text => text.includes('PASS_CHILD\nTASK:')),
  }
}

function assert(run) {
  const children = run.created.filter(r => r.origin === 'subagent')
  const root = run.inboxInserted.find(r => r.text === prompt)?.session
  const parent = run.requests.findLast(r => r.sessionId === root && r.purpose === 'main')
  const first = children.map(c => run.requests.find(r => r.sessionId === c.session && r.purpose === 'main'))
  const pass = first.find(r => r?.oneShotResultSeen)
  run.check('parent observed the preflight gates', run.stdout.includes('parent observed preflight gates'), run.stdout.slice(-400))
  run.check('three distinct depth-one children with the expected first assignments', children.length === 3 && children.every(c => c.depth === 1 && c.session && c.session !== root)
    && new Set(children.map(c => c.session)).size === 3 && first.every(r => r?.maxDepthOne && [r.oneShotResultSeen, r.mergedAlphaSeen, r.mergedBetaSeen].filter(Boolean).length === 1), JSON.stringify(children))
  run.check('passing child received the selected body before its first assignment', pass?.skillBodyPrepended === true, pass?.sessionId)
  run.check('passing delegate returned that child’s response', !!pass && parent?.sawPassMarker?.length === 1 && parent.sawPassMarker[0] === pass.sessionId, parent?.lastTool)
  for (const id of ['FAIL_ONE', 'FAIL_BG', 'FAIL_GROUP', 'FAIL_BATCH']) {
    run.check(`${id} rejected before spawn`, parent?.preflightRejection?.filter(key => key === id).length === 1, JSON.stringify(parent?.preflightRejection))
  }
  run.check('group reuse succeeded and all children completed', children.length === 3 && children.every(c => run.events.some(e => e.session === c.session && e.type === 'turn/end' && e.reason === 'completed')))
  for (const [tag, member] of [['mergedAlphaSeen', 'alpha'], ['mergedBetaSeen', 'beta']]) {
    const child = first.find(r => r?.[tag])
    run.check(`${member} delivered a completed supervision report`, !!child && run.events.some(e =>
      e.session === root && e.type === 'weir/supervision/settle' && e.data.childId === child.sessionId
      && e.data.status === 'completed' && e.data.report === `group member ${member} done`))
  }
  run.check('headless run exited cleanly', run.code === 0, `code=${run.code} stderr=${run.stderr.slice(-400)}`)
}

export default { id, prompt, decide, observe, assert, env: { WEIR_IT_LIFECYCLE: '1' } }
