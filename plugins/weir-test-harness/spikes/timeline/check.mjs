import assert from 'node:assert/strict'

export function checkMount(row, preset) {
  const mirror = preset === 'mirror'
  assert.equal(row.composed, mirror ? null : preset)
  assert.equal(row.selected, mirror ? null : preset)
  assert.equal(row.host.includes('stop_continuation'), mirror)
  assert.ok(row.requests.length > 0)
  for (const request of row.requests) assert.ok(request.tools.includes('stop_continuation'))
}

import { scripts, hasTimeline } from './script.mjs'

export function checkSource(row) {
  const { name, requests, results, inbox, turns, final } = row
  const expected = scripts[name]
  assert.deepEqual(turns, ['completed'])
  assert.ok(requests.length >= expected.length + 1)
  const timeline = ['timeline_pull', 'timeline_read', 'timeline_reply', 'timeline_tasks', 'timeline_tree']
  for (const [i, request] of requests.entries()) {
    const todo = name === 'absent' || name === 'coexist' || (name === 'switch' && i < 2)
    const tools = ['stop_continuation', ...(hasTimeline(name) ? timeline : []), ...(todo ? ['todo_write'] : [])]
    assert.deepEqual(request.tools, tools)
    assert.deepEqual(request.scoped, tools)
  }
  for (const [i, [tool, args]] of expected.entries()) {
    const result = results[i]
    assert.equal(result.name, tool)
    assert.deepEqual(result.args, args)
    assert.equal(result.id, `fixture-${i}`)
    assert.equal(result.root, result.id)
    const masked = (name === 'switch' && i === 1) || (name === 'replace' && i === 0)
    assert.equal(result.error, masked)
    if (masked) assert.equal(result.failure.info.code, 'TIMELINE_TOOL_UNAVAILABLE')
  }
  if (hasTimeline(name)) {
    assert.equal(final.meta.timeline.stateVersion, 9)
    assert.equal(results.find(result => result.name === 'timeline_tasks').value.receipt.tree, final.values.timeline.activeTreeId)
    const pull = JSON.parse(results[expected.length - 1].value.content)
    assert.equal(pull.next, name === 'replace' ? 'work' : 'done')
    if (name !== 'replace') assert.equal(final.values.todos[0].status, 'pending')
  } else {
    assert.equal(final.meta.timeline?.registered ?? false, false)
    assert.equal(results[0].cut.values.todos[0].status, 'pending')
  }
  assert.equal(inbox[0].source, 'user')
  const resume = name === 'replace' || name === 'absent'
  assert.equal(inbox.length - 1, Number(resume), 'unexpected number of continuations')
  assert.equal(requests.length, expected.length + (resume ? 3 : 1))
  if (resume) {
    assert.match(inbox[1].text, name === 'replace' ? new RegExp(final.values.timeline.activeTreeId) : /Residual marker/)
    assert.equal(results.at(-1).error, false)
    if (name === 'absent') assert.equal(final.values.todos[0].status, 'completed')
    else assert.equal(final.values.timeline.trees[0].tasks[0].status, 'done')
  }
}

export function sourceSummary(row) {
  const { preset, name, requests, results, inbox } = row
  const catalogs = [...new Set(requests.map(r => r.tools.join(',')))]
  return { name, preset, catalogs, requests: requests.map(r => catalogs.indexOf(r.tools.join(','))),
    calls: results.map(({ id, name, error, failure, value }) => [id, name, error ? failure.info?.code ?? 'error' :
      name === 'timeline_pull' ? JSON.parse(value.content).next : value.receipt?.tasks[0]?.status ?? 'ok']),
    firstWake: inbox[1], extra: inbox.length - 1, turns: row.turns, quietMs: row.quietMs }
}

export function checkControls({ steps, turns, inbox }) {
  const s = Object.fromEntries(steps.map(step => [step.stage, step]))
  const last = stage => s[stage].calls.at(-1)
  assert.ok(turns.every(reason => reason === 'completed'))
  assert.equal(s.start.tasks.length, 0)
  assert.deepEqual(s.draft.tasks.map(t => t[1]), ['pending', 'pending'])
  assert.deepEqual(last('take').receipt, [['a', 'active', 'Taking A'], ['b', 'pending', 'Next B']])
  assert.equal(last('read').next, 'work')
  assert.equal(last('invalid').error, true)
  assert.equal(last('invalid').failure, 'TIMELINE_INVALID_ARGUMENT')
  assert.deepEqual(s.invalid.tasks, s.take.tasks)
  assert.deepEqual(last('note').receipt, [['a', 'active', 'Note only']])
  assert.equal(last('unchanged').receipt, null)
  assert.deepEqual(last('replay'), last('take'))
  assert.deepEqual(s.replay.tasks, s.note.tasks)
  assert.deepEqual(last('retake').receipt, [['a', 'active', 'Taking A again']])
  assert.deepEqual(s.saved.dispatch, [true, false])
  assert.deepEqual(s.saved.controls, [['pause', 'sending', null]])
  assert.deepEqual(s.unconfirmed.controls, [['pause', 'unknown', null]])
  assert.equal(last('unconfirmed').next, 'work')
  assert.equal(s.answered.controls[0][2], 'answered')
  assert.equal(last('paused').next, 'paused')
  assert.equal(s['resume-saved'].dispatch, true)
  assert.deepEqual(s.accepted.tasks, s.paused.tasks)
  assert.deepEqual(s.accepted.controls.at(-1), ['resume', 'accepted', null])
  assert.deepEqual(s.resume.controls.map(c => c[2]), ['superseded', 'applied', 'applied'])
  assert.deepEqual(s.resume.tasks.map(t => t[1]), ['active', 'paused'])
  assert.deepEqual(s['old-applied'].controls, s.resume.controls)
  assert.notEqual(s.other.tree, s.start.tree)
  assert.equal(s.removed.tree, s.start.tree)
  assert.equal(s.removed.removal.notified, true)
  assert.equal(s.removed.source, 'user')
  assert.equal(s.imported.result.notified, false)
  assert.equal(s.restore.restored, true)
  assert.deepEqual(s.restore.tasks, s.imported.tasks)
  assert.equal(s.restore.tree, s.imported.tree)
  for (const [index, step] of steps.entries()) {
    if (['take', 'retake', 'resume', 'other'].includes(step.stage)) continue
    const before = steps[index - 1]
    const inputs = inbox.slice(before?.inputs ?? 0, step.inputs)
    assert.deepEqual(inputs.map(i => i.source), step.calls || step.removal ? ['user'] : [], step.stage)
    assert.equal(step.requests - (before?.requests ?? 0), inputs.length + (step.calls?.length ?? 0), step.stage)
  }
  assert.equal(inbox.length, steps.at(-1).inputs)
}
