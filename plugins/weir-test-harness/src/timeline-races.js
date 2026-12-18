import assert from 'node:assert/strict'
import { checkControls, retryFailures } from '../spikes/timeline/check.mjs'

const driver = 'weir-todo-driver'
const names = row => row.results.map(r => r.name)
const sources = row => row.inbox.map(m => m.source)
const tree = cut => cut.values.timeline.activeTreeId
const status = cut => cut.values.timeline.trees.find(t => t.id === tree(cut)).tasks.find(t => t.id === 'a').status
const pull = result => JSON.parse(result.value.content).next
const start = ['timeline_tree', 'timeline_tasks']
const ends = (row, session = row.session) => row.events.filter(e => e.session === session && e.type === 'turn/end')

export function verifyControls(row) {
  checkControls(row)
  assert.equal(row.turns.length, 17)
  assert.equal(row.requests.length, 41)
  assert.equal(row.results.length, 20)
  assert.equal(row.results.filter(r => r.error).length, 1)
  const stages = row.steps.filter(step => ['take', 'retake', 'resume', 'other'].includes(step.stage))
  assert.equal(stages.length, 4)
  for (const step of stages) {
    const before = row.steps[row.steps.indexOf(step) - 1]
    const inputs = row.inbox.slice(before.inputs, step.inputs)
    assert.deepEqual(inputs.map(i => i.source), ['user', driver], step.stage)
    assert.equal(inputs[1].target, 'nextStep')
    assert.ok(inputs[1].text.includes(step.tree))
    assert.equal(step.requests - before.requests, step.calls.length + 2)
    assert.equal(row.requests[step.requests - 1].users.at(-1).id, inputs[1].id)
  }
  const replay = row.results.filter(r => r.id === stages[0].calls[0].id)
  assert.equal(replay.length, 2)
  assert.notDeepEqual(replay[0].args, replay[1].args)
  assert.deepEqual(replay[0].value, replay[1].value)
  assert.equal(replay[1].cut.values.timeline.trees[0].tasks[0].note, 'Note only')
}

export function verifyFork(row, seed) {
  const [cold, read, fork, query, resume] = row.stages
  assert.equal(seed.name, 'seed')
  assert.ok(seed.pid && row.pid && seed.pid !== row.pid)
  assert.equal(seed.session, cold.session)
  assert.notEqual(fork.session, cold.session)
  assert.equal(row.session, fork.session)
  assert.equal(row.seeded, true)
  assert.deepEqual([cold, read, fork, query, resume].map(s => [s.stage, s.requests, s.inputs]), [
    ['reopened', 0, 0], ['cold-read', 2, 1], ['forked', 2, 1], ['fork-read', 4, 2], ['continue-a', 9, 4],
  ])
  assert.equal(status(seed.final), 'active')
  for (const stage of row.stages) assert.equal(stage.tree, tree(seed.final))
  assert.deepEqual(names(row), ['timeline_pull', 'timeline_pull', 'timeline_tasks', 'timeline_pull', 'timeline_tasks'])
  assert.deepEqual(row.results.filter(r => r.name === 'timeline_pull').map(pull), ['work', 'work', 'work'])
  assert.equal(row.results[2].args.tasks[0].note, 'New execution on fork')
  assert.deepEqual(sources(row), ['user', 'user', 'user', driver])
  assert.equal(row.inbox[3].session, fork.session)
  assert.equal(row.inbox[3].target, 'nextStep')
  assert.ok(row.inbox[3].text.includes(fork.tree))
  assert.deepEqual(ends(row, seed.session).map(e => e.reason), ['completed'])
  assert.deepEqual(ends(row).map(e => e.reason), ['completed', 'completed'])
  assert.equal(status(row.final), 'done')
}

export function verifyRetry(row) {
  const { name, retry, inbox, requests } = row
  const stage = key => retry.snapshots.find(point => point.stage === key)
  const idle = stage('idle'), deadline = stage('deadline')
  const deliver = ['retry', 'native', 'tree429', 'exhaust'].includes(name)
  const queued = name === 'queued'
  assert.equal(retry.delay, 450)
  assert.equal(ends(row)[0].status, 429)
  assert.deepEqual(retry.faults, [])
  assert.equal(idle.budget, 0)
  assert.equal(idle.pending, !queued)
  if (!queued) assert.ok(idle.due >= retry.ends[0].at + 420 && idle.due <= idle.at + 480)
  assert.equal(deadline.pending, false)
  assert.equal(deadline.budget, Number(deliver))
  assert.ok(deadline.at - idle.at >= 650)
  assert.deepEqual(retry.quiet, { requests: 0, inbox: 0 })
  assert.deepEqual(retry.ends.map(e => e.reason.kind), row.turns)
  for (const type of ['llm/retry', 'llm/retry-started']) assert.equal(retry.events.filter(e => e === type).length, Number(name === 'native'))
  if (['retry', 'native', 'queued', 'cancel', 'pause429'].includes(name)) {
    // A provider retry has the same request, but not the same local trace seq
    // or session cursor: llm/retry and assistant/attempt were appended between.
    const admitted = requests.map(({ users, tools, scoped, session, purpose }) => ({ users, tools, scoped, session, purpose }))
    assert.deepEqual(retryFailures({ ...row, requests: admitted }), [])
  } else {
    assert.deepEqual(names(row), name === 'tree429' ? [...start, 'timeline_tasks'] : start)
    assert.equal(idle.count, 3)
    assert.equal(requests.length, { swap: 3, exhaust: 4, tree429: 5 }[name])
    assert.deepEqual(row.turns, { swap: ['error'], exhaust: ['error', 'error'], tree429: ['error', 'completed'] }[name])
    assert.equal(status(row.final), name === 'tree429' ? 'done' : 'active')
    assert.equal(retry.ends[0].reason.error.code, 'RATE_LIMIT')
    if (name === 'exhaust') assert.equal(ends(row)[1].status, 503)
  }
  if (name === 'pause429') {
    assert.ok(stage('pause').at < idle.due)
    assert.equal(row.final.values.timeline.annotations.at(-1).control.action, 'pause')
  }
  if (name === 'swap') {
    const swap = stage('swapped')
    assert.equal(swap.replaced, true)
    assert.equal(swap.old, row.session)
    assert.equal(swap.current, swap.old)
    assert.equal(swap.tree, tree(row.final))
    assert.ok(swap.at < idle.due)
    assert.deepEqual(sources(row), ['user'])
  }
  if (deliver) {
    assert.deepEqual(sources(row), ['user', driver])
    const insertion = retry.insertions[1]
    assert.ok(insertion.at >= idle.due - 5)
    assert.deepEqual(insertion.nextTurn, [inbox[1]])
    assert.deepEqual(insertion.nextStep, [])
    assert.deepEqual(requests[idle.count].users, inbox)
    if (['tree429', 'exhaust'].includes(name)) assert.ok(inbox[1].text.includes(tree(row.final)))
  }
}

export function verifyHandoff(row) {
  const race = row.name === 'race'
  assert.deepEqual(row.turns, ['completed', 'completed'])
  const audit = row.audit.filter(e => e.type === 'compaction').map(e => e.data)
  assert.deepEqual(audit.map(a => a.kind), ['requested', race ? 'cancelled' : 'applied'])
  assert.ok(audit[0].requestId && audit[1].requestId === audit[0].requestId)
  const compaction = row.events.filter(e => e.type.startsWith('compaction/'))
  const checkpoints = row.events.filter(e => e.source === 'compact-checkpoint')
  if (race) {
    assert.equal(audit[1].reason, 'Genuine user input superseded continuation.')
    assert.deepEqual(row.inbox.map(m => m.target), ['nextTurn', 'nextTurn'])
    assert.equal(row.requests.at(-1).users.at(-1).id, row.inbox[1].id)
    assert.deepEqual(names(row), [...start, 'timeline_pull', 'compact_context'])
    assert.deepEqual(sources(row), ['user', 'user'])
    assert.equal(row.requests.length, 5)
    assert.equal(row.inbox[1].text, 'A new request.')
    assert.deepEqual(compaction, [])
    assert.deepEqual(checkpoints, [])
    assert.equal(status(row.final), 'active')
    return
  }
  assert.deepEqual(names(row), ['todo_write', ...start, 'timeline_pull', 'compact_context', 'timeline_tasks'])
  assert.deepEqual(sources(row), ['user', 'weir-context-guard'])
  assert.deepEqual(compaction.map(e => e.type), ['compaction/start', 'compaction/summary', 'compaction/end'])
  assert.equal(compaction[1].seq, audit[1].summarySeq)
  assert.deepEqual(row.reports.map(r => r.purpose), ['compaction'])
  assert.equal(row.requests.length, 7)
  assert.equal(checkpoints.length, 1)
  assert.deepEqual(row.requests[5].checkpoint, [checkpoints[0].messageId])
  const card = row.inbox[1]
  assert.equal(card.target, 'nextTurn')
  assert.equal(row.requests[5].users.at(-1).id, card.id)
  assert.ok(ends(row)[0].seq < compaction[0].seq && compaction.at(-1).seq < row.events.find(e => e.messageId === card.id).seq)
  assert.match(card.text, /^Structured Handoff Card\n/)
  assert.match(card.text, /Verify checkpoint/)
  assert.doesNotMatch(card.text, /Residual marker|\nTodos:/)
  assert.ok(card.text.includes(tree(row.final)) && card.text.length <= 6000)
  assert.equal(status(row.final), 'done')
}

export function verifyAssignment(row) {
  const { name, activations, children, results, stages } = row
  const call = results.find(r => r.name === 'delegate')
  const child = children[0]
  assert.deepEqual(call.args.timeline, { tree: tree(row.final), tasks: ['a'] })
  assert.equal(status(call.cut), 'active')
  assert.equal(activations.length, 1)
  assert.equal(children.length, 1)
  assert.equal(activations[0].id, child.session)
  assert.equal(activations[0].parentSession, row.session)
  assert.equal(activations[0].delegationDepth, 1)
  assert.equal(child.purpose, 'main')
  assert.ok(child.tools.includes('read'))
  assert.ok(!child.tools.some(tool => /^(timeline_|todo_write|delegate|worktree_)/.test(tool)))
  const binding = stages.at(-1).delegation.spawns.find(s => s.childId === child.session)
  assert.ok(binding)
  if (name === 'background') assert.equal(binding.jobId, call.value.jobs[0].job_id)
  if (name === 'foreground') assert.equal(call.value.results[0].id, child.session)
  if (name === 'continuable') assert.equal(call.value.children[0].childId, child.session)
  // The official 'current tree' reminder is not a Weir assignment.
  const assignment = child.text.filter(line => !line.includes('These are references, not assignments.')).join('\n')
  assert.match(assignment, /JOINT_CHILD/)
  assert.ok(assignment.includes(tree(row.final)))
  assert.match(assignment, /tasks?[^\n]{0,32}\ba\b/i)
}

export function verifySettlement(row) {
  const { name, results, stages, requests, inbox } = row
  const child = row.children[0].session
  const childEnds = ends(row, child)
  const background = name === 'background'
  const foreground = name === 'foreground'
  assert.ok(row.turns.every(reason => reason === 'completed'))
  if (['supervised', 'lane'].includes(name)) {
    const lane = name === 'lane'
    const group = lane ? 'lane:joint-001' : 'joint'
    assert.deepEqual(names(row), [...start, ...(lane ? ['worktree_open'] : []), 'delegate'])
    assert.equal(results.at(-1).value.members[0].id, child)
    assert.equal(childEnds[0].status, 429)
    const member = stage => stages.find(s => s.stage === stage).delegation.children.find(c => c.id === child)
    assert.equal(member('backoff').status, 'running')
    assert.equal(member('backoff').retries, 1)
    assert.equal(member('settled').status, 'blocked')
    assert.equal(member('settled').report, 'Timeline assignment paused')
    assert.equal(member('settled').retries, 0)
    assert.equal(row.task.state, 'paused')
    assert.equal(childEnds.length, 1)
    assert.equal(row.final.values.timeline.annotations.at(-1).control.action, 'pause')
    assert.equal(status(row.final), 'active')
    assert.deepEqual(stages.at(-1).delegation.groups, [{ name: group, memberIds: [child], sealed: true, settled: false }])
    assert.equal(row.audit.filter(e => e.type === 'supervision/group-settled').length, 0)
    assert.deepEqual(sources(row), ['user', 'subagent-settled'])
    assert.match(inbox[1].text, /RATE_LIMIT/)
    assert.equal(requests.length, results.length + 2)
    assert.equal(row.turns.length, 2)
    assert.ok(stages.at(-1).at - childEnds[0].at > 1200)
    if (lane) {
      const committed = row.audit.filter(e => e.type === 'worktree/bind' && e.data.outcome === 'committed')
      assert.equal(committed.length, 1)
      assert.equal(committed[0].data.child, child)
      assert.deepEqual(row.lanes, [{ id: 'joint-001', ownerSession: row.session, boundChild: child, state: 'working' }])
    }
    return
  }
  assert.deepEqual(names(row), [...start, 'delegate', ...(background ? ['job_output'] : []), 'timeline_pull', 'timeline_tasks'])
  assert.equal(requests.length, results.length + (foreground ? 1 : 2))
  assert.deepEqual(childEnds.map(e => e.reason), ['completed'])
  assert.deepEqual(sources(row), foreground ? ['user'] : ['user', background ? 'tool-jobs' : 'subagent-settled'])
  if (!foreground) {
    assert.equal(stages[0].requests, 4)
    assert.equal(stages[0].inputs, 1)
    assert.ok(ends(row)[0].at < childEnds[0].at)
  }
  if (background) {
    const job = results[2].value.jobs[0].job_id
    assert.ok(inbox[1].text.includes(job))
    assert.doesNotMatch(inbox[1].text, /JOINT_EVIDENCE/)
    assert.equal(results[3].args.job_id, job)
    assert.equal(results[3].value.job.id, job)
    assert.match(results[3].value.text, /JOINT_EVIDENCE/)
  } else assert.match(foreground ? results[2].value.results[0].text : inbox[1].text, /JOINT_EVIDENCE/)
  assert.equal(pull(results.at(-2)), 'work')
  assert.equal(status(results.at(-2).cut), 'active')
  assert.equal(status(row.final), 'done')
}
