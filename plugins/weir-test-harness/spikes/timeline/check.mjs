import assert from 'node:assert/strict'
import { scripts, hasTimeline } from './script.mjs'

export function checkMount(row, preset) {
  const mirror = preset === 'mirror'
  assert.equal(row.composed, mirror ? null : preset)
  assert.equal(row.selected, mirror ? null : preset)
  assert.equal(row.host.includes('stop_continuation'), mirror)
  assert.ok(row.requests.length > 0)
  for (const request of row.requests) assert.ok(request.tools.includes('stop_continuation'))
}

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
  assert.equal(inbox[0].target, 'nextTurn')
  const resume = name === 'replace' || name === 'absent'
  assert.equal(inbox.length - 1, Number(resume), 'unexpected number of continuations')
  assert.equal(requests.length, expected.length + (resume ? 3 : 1))
  if (resume) {
    assert.equal(inbox[1].target, 'nextStep')
    assert.equal(inbox[1].source, 'weir-todo-driver')
    assert.ok(requests[expected.length + 1].users.some(m => m.id === inbox[1].id))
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
    firstWake: inbox[1] && { source: inbox[1].source, target: inbox[1].target, text: inbox[1].text }, extra: inbox.length - 1, turns: row.turns, quietMs: row.quietMs }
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

// Evaluate each axis independently: a swallowed exception must not hide a
// missing delivery, and a request-level retry is not evidence of a new turn.
export function retryFailures(row) {
  const { name, retry, requests, inbox, turns, quietMs } = row
  const { snapshots, events, faults, ends, delay } = retry
  const stage = key => snapshots.find(s => s.stage === key)
  const idle = stage('idle'), deadline = stage('deadline')
  const failures = []
  const check = (label, fn) => {
    try { fn() } catch (e) {
      if (!(e instanceof assert.AssertionError)) throw e
      failures.push(label)
    }
  }
  const timer = name.startsWith('timer')
  const fault = name === 'fault'
  const queued = name === 'queued'
  const reserve = !queued && !timer && !fault
  const deliver = reserve && name !== 'cancel' && name !== 'pause429'
  check('listener', () => assert.deepEqual(faults, fault ? ['session/event listener threw: Error: Timeline listener sentinel'] : []))
  check('durable 429', () => {
    assert.equal(ends[0].reason.kind, 'error')
    assert.equal(ends[0].reason.error.status, 429)
    assert.equal(ends[0].reason.error.code, 'RATE_LIMIT')
    assert.equal(ends.length, turns.length)
    assert.equal(events.filter(e => e === 'turn/start').length, turns.length)
    assert.equal(idle.count, scripts[name].length)
    assert.ok(row.results.every(r => r.error === false))
    assert.equal(row.results.length, scripts[name].filter(Array.isArray).length)
    if (['tree429', 'pause429'].includes(name)) assert.equal(row.results.at(-1).value.receipt.tasks[0].status, 'active')
    else if (!timer && !fault) assert.equal(row.results[0].cut.values.todos[0].status, 'pending')
  })
  check('native attempts', () => {
    const count = Number(name === 'native')
    for (const type of ['llm/retry', 'llm/retry-started']) assert.equal(events.filter(e => e === type).length, count)
    assert.equal(events.filter(e => e === 'assistant/attempt').length, count + 1)
    if (count) assert.deepEqual(requests[1], requests[2])
  })
  check('reservation', () => {
    assert.equal(idle.pending, reserve)
    if (reserve) assert.ok(idle.due >= ends[0].at + delay - 30 && idle.due <= idle.at + delay + 30)
    assert.equal(deadline.pending, false)
  })
  check('budget before delivery', () => assert.equal(idle.budget, 0))
  check('quiet window', () => {
    assert.ok(deadline.at - idle.at >= delay + 200 && quietMs >= 200)
    assert.deepEqual(retry.quiet, { requests: 0, inbox: 0 })
  })
  if (timer) check('host timer', () => {
    assert.equal(retry.cancellable, true)
    assert.ok(retry.due >= ends[0].at + delay)
    if (name === 'timer') assert.ok(retry.fired >= retry.due - 5)
    else assert.equal(retry.fired, null)
  })
  if (queued) {
    check('queue order and IDs', () => {
      const [seed, t1, s1, t2, release] = inbox
      assert.deepEqual(inbox.map(i => i.text), ['Exercise the current task.', 'turn1', 'step1', 'turn2', 'release'])
      assert.ok(inbox.every(i => i.source === 'user'))
      assert.equal(new Set(inbox.map(i => i.id)).size, 5)
      for (const point of [stage('queued'), stage('end'), idle, deadline]) {
        assert.deepEqual(point.nextStep, [s1])
        assert.deepEqual(point.nextTurn, [t1, t2])
        assert.equal(point.count, 2)
      }
      assert.deepEqual(requests.slice(2).map(r => r.users), [[seed, s1, t1], [seed, s1, t1, t2], [seed, s1, t1, t2, release]])
      assert.deepEqual(stage('released').nextStep, [])
      assert.deepEqual(stage('released').nextTurn, [])
      assert.deepEqual(turns, ['error', 'completed', 'completed', 'completed'])
    })
  } else {
    check('delivery', () => {
      const extra = deliver || name === 'timer' || name === 'cancel'
      assert.equal(inbox.length, 1 + Number(extra))
      assert.equal(requests.length, idle.count + Number(extra))
      assert.deepEqual(turns, extra ? ['error', 'completed'] : ['error'])
      if (extra) {
        assert.equal(inbox[1].source, deliver ? 'weir-todo-driver' : name === 'timer' ? 'fixture-timer' : 'user')
        assert.deepEqual(requests.at(-1).users, inbox)
        assert.deepEqual(retry.insertions[1].nextTurn, [inbox[1]])
        assert.deepEqual(retry.insertions[1].nextStep, [])
        if (deliver) assert.ok(retry.insertions[1].at >= idle.due - 5)
      }
      assert.deepEqual(deadline.nextStep, [])
      assert.deepEqual(deadline.nextTurn, [])
    })
  }
  if (name === 'pause429') check('pending pause', () => assert.deepEqual(stage('pause').control, { action: 'pause', delivery: 'sending', outcome: null }))
  return failures
}
