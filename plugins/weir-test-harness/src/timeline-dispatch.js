import assert from 'node:assert/strict'

// Independent of the driver. One row per real root, including each text-only
// step, empty provider failure, uptake reminder, and the idle Job boundary.
const draft = 'timeline_tree timeline_tasks text '
const take = 'timeline_tasks text text '
const review = 'delegate timeline_pull timeline_tasks text'
const expected = {
  follow: [take + review, ['ab'], ['ab', 'a']],
  collect: [take + 'delegate text job_output timeline_pull timeline_tasks text', ['a'], ['ab', 'a']],
  query: [take + 'timeline_read timeline_read error', [], ['ab']],
  increment: ['timeline_tasks timeline_tasks timeline_tasks timeline_tasks ' + review, ['acdb'], ['a', 'c', 'd', 'b', 'abc']],
  command: ['timeline_tasks shell text job_output timeline_tasks ' + review, ['ac'], ['a', 'c', 'a']],
  unrelated: ['shell text job_output delegate error', ['a'], []],
  boundary: [take + 'timeline_tasks delegate ' + review + ' timeline_tasks timeline_tasks delegate ' + review,
    ['ba', 'b', 'ac', 'a'], ['ab', 'b', 'ab', 'a', 'c', 'a']],
  restart: ['timeline_tasks stop_continuation text delegate timeline_tasks delegate ' + review, ['a', 'ax', 'a'], ['a', 'a', 'a']],
  receipt: ['timeline_tasks timeline_tasks timeline_tasks delegate timeline_tasks delegate timeline_pull timeline_tasks ' + review,
    ['ab', 'ab', 'c'], ['a', 'b', 'b', 'b', 'a c ', 'bc']],
  baseline: ['timeline_tasks ' + review, ['ab'], ['ab', 'ab']],
}
const denied = {
  receipt: { 0: 'OUT_OF_SCOPE' },
  unrelated: { 0: 'NO_LIVE_GOAL' },
  restart: { 0: 'NO_LIVE_GOAL', 1: 'TASK_UNKNOWN' },
  boundary: { 0: 'PAUSED', 2: 'OUT_OF_SCOPE' },
}
const actions = {
  NO_LIVE_GOAL: /take|start|begin|uptake|establish/i,
  TASK_UNKNOWN: /check|verify|read|inspect|confirm/i,
  PAUSED: /user|resume|continu/i,
  OUT_OF_SCOPE: /check|boundary|scope|confirm|verify|request/i,
}
export const isDispatch = name => Object.hasOwn(expected, name)
const tasks = cut => cut.values.timeline.trees[0].tasks
const task = (cut, id) => tasks(cut).find(t => t.id === id)
const owner = (row, type) => row.events.filter(e => e.session === row.session && e.type === type)
const visible = (row, call) => row.requests.find(q => q.visible?.id === call.id).visible.text

function verifySteps(row, tree) {
  const { name, results, requests, inbox } = row
  const [sequence, , writes] = expected[name]
  assert.deepEqual(requests.map(q => q.emittedNames[0]?.replace(/^(bash|pwsh)$/, 'shell') ?? 'error'), (draft + sequence).split(' '))
  let index = 0
  for (const [i, q] of requests.entries()) {
    assert.equal(q.session, row.session)
    assert.deepEqual(q.checkpoint, [])
    if (['text', 'error'].includes((draft + sequence).split(' ')[i])) continue
    const call = results[index++]
    assert.equal(call.id, `fixture-${name === 'receipt' && i === 5 ? 3 : i}`)
    assert.deepEqual(q.emittedNames, [call.name])
    assert.equal(requests[i + 1].visible.id, call.id)
    assert.ok(requests[i + 1].visible.text)
    if (name === 'receipt' && (i === 4 || i === 5)) {
      assert.equal(call.error, i === 4)
      assert.deepEqual(tasks(call.cut), tasks(results[2].cut))
      assert.equal(task(call.cut, 'b').status, 'pending')
      if (i === 5) assert.deepEqual(call.value.receipt, results[2].value.receipt)
      else assert.match(requests[i + 1].visible.text, /needs a note/)
      continue
    }
    if (call.name !== 'delegate') assert.equal(call.error, false)
    assert.equal(call.cut.values.timeline.activeTreeId, tree)
    assert.equal(call.cut.values.timeline.trees.length, 1)
    if (call.name !== 'timeline_tasks') continue
    const { receipt } = call.value
    assert.equal(receipt.tree, tree)
    assert.deepEqual(receipt.tasks.map(t => t.id), call.args.tasks.map(t => t.id.trim()))
    for (const patch of call.args.tasks) {
      const id = patch.id.trim()
      const saved = task(call.cut, id)
      assert.equal(saved.status, patch.status ?? 'pending')
      assert.equal(saved.parent, ['a', 'd'].includes(id) ? 'g' : null)
      assert.equal(receipt.tasks.find(t => t.id === id).status, saved.status)
      if (patch.note) assert.equal(saved.note, patch.note)
      assert.notDeepEqual(task(q.before, id), saved)
    }
  }
  assert.equal(index, results.length)
  assert.deepEqual(results.filter(r => r.name === 'timeline_tasks').map(r => r.args.tasks.map(t => t.id).join('')), ['gab', ...writes])
  assert.deepEqual(tasks(row.final), tasks(results.at(-1).cut))
  const background = ['command', 'unrelated', 'collect'].includes(name)
  const sources = ['user', 'user']
  if (sequence.startsWith(take)) sources.push('weir-todo-driver', 'user')
  if (background) sources.push('tool-jobs')
  if (['restart', 'boundary'].includes(name)) sources.push('user')
  assert.deepEqual(inbox.map(m => m.source), sources)
  assert.deepEqual(inbox.map(m => m.target), sources.map(s => s === 'weir-todo-driver' ? 'nextStep' : 'nextTurn'))
  const turns = sources.filter(s => s !== 'weir-todo-driver').map(() => 'completed')
  if (sequence.endsWith('error')) {
    turns[turns.length - 1] = 'error'
    assert.equal(owner(row, 'turn/end').at(-1).status, 503)
  }
  assert.deepEqual(row.turns, turns)
  assert.deepEqual(owner(row, 'turn/end').map(e => e.reason), turns)
  assert.equal(owner(row, 'turn/start').length, turns.length)
  assert.equal(row.task.retrying, false)
  assert.equal(row.task.retryAt, null)
  if (sequence.startsWith(take)) {
    assert.equal(requests.findIndex(q => q.users.some(u => u.id === inbox[2].id)), 5)
    assert.equal(requests.findIndex(q => q.users.some(u => u.id === inbox[3].id)), 6)
    assert.deepEqual(tasks(requests[6].before), tasks(results[2].cut))
  }
  const unfinished = { follow: 'b', collect: 'b', increment: 'd', command: 'c', boundary: 'c' }[name]
  if (unfinished) assert.equal(task(row.final, unfinished).status, unfinished === 'b' ? 'pending' : 'active')
  if (!['query', 'unrelated'].includes(name)) assert.equal(task(row.final, 'a').status, 'done')
  if (name === 'query') {
    assert.deepEqual(results[3].args, { tree, task: 'a' })
    assert.deepEqual(results[4].args, { tree, status: 'unfinished' })
    assert.equal(JSON.parse(visible(row, results[3])).task.id, 'a')
    assert.deepEqual(JSON.parse(visible(row, results[4])).tasks.map(t => t.id), ['a', 'b'])
  }
  if (name === 'boundary') {
    const pause = results[4].cut.values.timeline.annotations[0]
    assert.deepEqual(pause.target, { kind: 'task', tree, task: 'a' })
    assert.equal(pause.control.action, 'pause')
    assert.equal(pause.control.outcome, null)
    assert.equal(task(results[4].cut, 'a').status, 'active')
    const resume = results[10].cut.values.timeline.annotations.at(-1)
    assert.deepEqual(resume.target, pause.target)
    assert.equal(resume.control.action, 'resume')
    assert.equal(resume.control.delivery, 'accepted')
    assert.equal(resume.control.outcome.status, 'applied')
  }
}

function verifyJob(row) {
  const events = row.events.filter(e => e.type.startsWith('job/'))
  const collect = row.name === 'collect'
  if (!collect && !['command', 'unrelated'].includes(row.name)) return assert.deepEqual(events, [])
  const start = row.results.find(r => collect ? r.name === 'delegate' : ['bash', 'pwsh'].includes(r.name))
  const output = row.results.find(r => r.name === 'job_output')
  assert.equal(start.error, false, visible(row, start))
  const jobId = collect ? start.value.jobs[0].job_id : start.value.jobId
  assert.ok(jobId)
  assert.equal(start.args.run_in_background, true)
  if (!collect) assert.equal(start.value.kind, 'background')
  assert.deepEqual(events.map(e => e.type), ['job/registered', 'job/settled'])
  const [registered, settled] = events
  for (const e of events) {
    assert.equal(e.session, row.session)
    assert.equal(e.job.owner, row.session)
    assert.equal(e.job.jobId, jobId)
    assert.equal(e.job.kind, collect ? 'subagent' : start.name)
    if (!collect) assert.equal(e.job.toolCall.callId, start.id)
  }
  assert.equal(settled.job.status, 'completed')
  assert.equal(settled.job.cause, 'producer')
  const wake = row.inbox.at(-1)
  const msg = owner(row, 'user/message').find(e => e.messageId === wake.id)
  assert.equal(msg.source, 'tool-jobs')
  const idle = owner(row, 'turn/end').at(-2), next = owner(row, 'turn/start').at(-1)
  assert.ok(registered.seq < idle.seq && idle.seq < settled.seq && settled.seq < next.seq && next.seq < msg.seq)
  assert.ok(msg.seq < owner(row, 'tool/call').find(e => e.callId === output.id).seq)
  assert.ok(wake.text.includes(jobId))
  assert.equal(output.args.job_id, jobId)
  assert.equal(output.value.job.id, jobId)
  assert.equal(output.value.job.status, 'completed')
  if (collect) {
    const end = row.events.find(e => e.session === row.activations[0].id && e.type === 'turn/end')
    assert.ok(row.events.indexOf(idle) < row.events.indexOf(end) && row.events.indexOf(end) < row.events.indexOf(settled))
    assert.equal(row.requests.findIndex(q => q.users.some(u => u.id === wake.id)), 8)
    assert.equal(output.value.job.kind, 'subagent')
    assert.match(output.value.text, /JOINT_EVIDENCE/)
    assert.match(visible(row, output), /JOINT_EVIDENCE/)
    return
  }
  assert.equal(output.value.text.trim(), 'SHELL_MARKER')
  assert.match(visible(row, output), /SHELL_MARKER/)
}

function verifyCanonical(row) {
  const write = row.results.find(r => r.name === 'timeline_tasks' && r.args.tasks[0].status === 'done')
  const [a, c] = write.args.tasks
  assert.deepEqual(a, { id: 'a', status: 'done', done: [1, 2], note: 'Verified report ' })
  assert.equal(write.value.receipt.tasks[0].note, 'Verified report ')
  assert.deepEqual(task(write.cut, 'a').done, [2, 2])
  assert.deepEqual(task(row.final, 'a').done, [2, 2])
  if (row.name === 'receipt') {
    assert.deepEqual(c, { id: ' c ', title: ' Additional work ', description: 'Follow-up ', details: 'Check marker ', status: 'active' })
    assert.deepEqual(write.value.receipt.tasks.map(t => t.id), ['a', 'c'])
    const before = row.requests.find(q => q.visible?.id === write.id).before
    assert.deepEqual(tasks(before), tasks(write.cut))
    const saved = task(before, 'c')
    assert.equal(saved.title, 'Additional work')
    assert.equal(saved.description, 'Follow-up ')
    assert.equal(saved.details, 'Check marker ')
  }
  assert.equal(row.requests.at(-1).task.unresolved, false)
  assert.equal(row.task.unresolved, false)
}
function verifyAcceptance(row, tree) {
  const { requests, task: final } = row
  assert.equal(row.activations.length, 1, 'expected one background worker')
  const child = row.activations[0].id
  const job = owner(row, 'job/registered')[0].job.jobId
  for (const stage of row.stages) {
    assert.deepEqual(stage.delegation.spawns, [{ childId: child, lane: 'one-shot', jobId: job }])
    assert.equal(stage.task.unresolved, false)
  }
  // The prompt retains earlier delivery snapshots. Only the newest one reflects the pull.
  for (const index of [8, 9, 10]) {
    const q = requests[index]
    assert.deepEqual(q.delivery.at(-1), { tree, task: 'a', child, job, status: 'completed', pull: index === 8 })
    assert.equal(task(q.before, 'a').status, 'active')
    assert.equal(q.task.unresolved, true)
  }
  assert.equal(task(row.final, 'a').note, 'Verified report ')
  assert.equal(requests[11].task.unresolved, false)
  assert.equal(final.unresolved, false)
  for (const state of [...requests.slice(6).map(q => q.task), final]) {
    assert.equal(state.retrying, false)
    assert.equal(state.retryCount, 0)
  }
}

function verifyCollectSpawn(row, call, childId) {
  const { effects } = call
  const jobId = call.value.jobs[0].job_id
  const expected = [{ childId, lane: 'one-shot', jobId }]
  const { events } = row
  const [registered] = owner(row, 'job/registered')
  const receipts = owner(row, 'tool/result').filter(e => e.callId === call.id)
  assert.equal(receipts.length, 1)
  const [receipt] = receipts
  assert.equal(receipt.error, false)
  assert.ok(registered.seq <= call.cursor && call.cursor < receipt.seq)
  const worker = events.filter(e => e.session === childId)
  const starts = worker.filter(e => e.type === 'turn/start')
  assert.equal(starts.length, 1)
  const [start] = starts
  const step = worker.find(e => e.type === 'step/start')
  assert.ok(events.indexOf(registered) < events.indexOf(receipt))
  assert.ok(events.indexOf(registered) < events.indexOf(start))
  assert.ok(events.indexOf(start) < events.indexOf(step) && start.seq < step.seq)
  assert.ok(registered.at <= row.activations[0].at && row.activations[0].at <= start.at
    && start.at <= step.at && step.at <= row.children[0].at)
  // RC4 recorded IDs at receipt, before activation, but no turn-start snapshot.
  if (!('spawnFacts' in effects) && !('spawnFacts' in start) && row.versions.every(v => v.version === '0.3.0-rc.4')) {
    assert.deepEqual(effects.spawns, [childId])
  } else {
    assert.deepEqual(effects.spawnFacts, effects.spawns.length ? expected : [])
    assert.deepEqual(effects.spawns, effects.spawnFacts.map(s => s.childId))
    assert.deepEqual(start.spawnFacts, expected)
  }
  if (effects.children.length) {
    assert.deepEqual(effects.children, [childId])
    assert.deepEqual(effects.spawns, [childId])
    assert.ok(row.activations[0].at <= receipt.at)
  } else {
    assert.deepEqual(effects.children, [])
    assert.ok(events.indexOf(receipt) < events.indexOf(start))
    if (!effects.spawns.length) assert.ok(receipt.at <= row.activations[0].at)
  }
}

function verifyBatches(row, tree) {
  const calls = row.results.filter(r => r.name === 'delegate')
  const batches = expected[row.name][1]
  assert.equal(calls.length, batches.length)
  const children = []
  const jobs = owner(row, 'job/registered').map(e => e.job.jobId)
  for (const [i, call] of calls.entries()) {
    const ids = [...batches[i]].map(id => id === 'x' ? 'missing' : id)
    const ref = id => ({ tree, tasks: [id] })
    assert.deepEqual(call.args.timeline, ref(ids[0]))
    assert.deepEqual(call.args.tasks.map(item => item.timeline), ids.map((id, j) => j ? ref(id) : undefined))
    const text = visible(row, call)
    const reason = denied[row.name]?.[i]
    assert.equal(call.error, !!reason, text)
    if (reason) {
      const path = reason === 'NO_LIVE_GOAL' ? 'tasks[0].timeline.tree' : 'tasks[1].timeline.tasks[0]'
      assert.match(text, /DELEGATE_INVALID_ARGUMENTS/)
      assert.ok(text.includes(path) && text.includes(reason), text)
      assert.match(text.replace(reason, ''), actions[reason])
      assert.ok(!text.includes(tree))
    } else {
      const background = row.name === 'collect'
      assert.equal(call.value.background, background)
      const reports = background ? call.value.jobs : call.value.results
      assert.equal(reports.length, ids.length)
      for (const [j, id] of ids.entries()) {
        assert.ok(['active', 'pending'].includes(task(call.cut, id).status))
        const report = reports[j]
        assert.deepEqual(report.timeline, ref(id))
        if (!background) {
          assert.equal(report.status, 'completed')
          assert.match(report.text, /JOINT_EVIDENCE/)
          const request = row.requests.find(q => q.visible?.id === call.id)
          assert.equal(request.delivery.filter(d => d.tree === tree && d.task === id && d.child === report.id && d.status === 'completed').length, 1)
          assert.ok(text.includes('JOINT_EVIDENCE'))
        } else assert.ok(text.includes(report.job_id))
        assert.ok(text.includes(JSON.stringify(ref(id))))
        const childId = background ? row.activations[0].id : report.id
        assert.ok(childId && !children.includes(childId))
        children.push(childId)
        const child = row.children.find(c => c.session === childId)
        assert.equal(child.purpose, 'main')
        assert.ok(child.tools.includes('read') && !child.tools.some(t => /^(timeline_|todo_write|delegate|worktree_)/.test(t)))
        assert.ok(child.text.includes('JOINT_CHILD_' + id))
        const assignments = child.text.filter(t => t.includes('Timeline assignment (data only):'))
        assert.equal(assignments.length, 1)
        assert.ok(assignments[0].includes(JSON.stringify(ref(id))))
        assert.deepEqual(row.events.filter(e => e.session === childId && e.type === 'turn/end').map(e => e.reason), ['completed'])
      }
    }
    assert.deepEqual(call.effects.groups, [])
    assert.equal(call.effects.lanes, 0)
    assert.deepEqual(call.effects.jobs, jobs)
    if (row.name === 'collect') verifyCollectSpawn(row, call, children[0])
    else {
      assert.deepEqual([...call.effects.spawns].sort(), [...children].sort())
      assert.deepEqual([...call.effects.children].sort(), [...children].sort())
    }
  }
  assert.deepEqual(row.audit, [])
  assert.deepEqual(row.activations.map(a => a.id).sort(), [...children].sort())
  assert.deepEqual(row.children.map(c => c.session).sort(), [...children].sort())
  for (const a of row.activations) {
    assert.equal(a.parentSession, row.session)
    assert.equal(a.delegationDepth, 1)
  }
  assert.deepEqual(row.stages.map(s => s.stage), ['idle', 'settled'])
  for (const stage of row.stages) {
    assert.deepEqual(stage.delegation?.groups ?? [], [])
    assert.deepEqual((stage.delegation?.spawns ?? []).map(s => s.childId).sort(), [...children].sort())
  }
}

export function verifyDispatch(row, verify) {
  const tree = row.final.values.timeline.activeTreeId
  verify('dispatch steps, task receipts and exact wake budget', () => verifySteps(row, tree))
  verify('native Job registration, settlement and idle wake', () => verifyJob(row))
  verify('first preflight, assignment identity, delivery and side effects', () => verifyBatches(row, tree))
  if (['receipt', 'collect'].includes(row.name)) verify('canonical task completion', () => verifyCanonical(row))
  if (row.name === 'collect') verify('dispatch-only acceptance after native job output', () => verifyAcceptance(row, tree))
}
