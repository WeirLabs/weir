import assert from 'node:assert/strict'

export function verifyDeliveryRace(row) {
  const { name, session, results, requests, activations, children, events, task, inbox, final } = row
  const binding = { tree: final.values.timeline.activeTreeId, tasks: ['a'] }
  const call = results.find(r => r.name === 'delegate')
  assert.deepEqual(call.args.timeline, binding)
  const reports = call.value.results
  assert.equal(reports.length, name === 'partial' ? 2 : 1)
  assert.equal(activations.length, reports.length)
  assert.equal(children.length, 2)
  assert.equal(new Set(reports.map(r => r.id)).size, reports.length)
  assert.deepEqual(row.turns, ['completed'])
  for (const report of reports) {
    assert.deepEqual(report.timeline, binding)
    const origin = activations.find(a => a.id === report.id)
    assert.equal(origin.parentSession, session)
    assert.equal(origin.delegationDepth, 1)
    const admissions = children.filter(c => c.session === report.id)
    assert.equal(admissions.length, name === 'partial' ? 1 : 2)
    for (const request of admissions) {
      assert.equal(request.purpose, 'main')
      assert.ok(!request.tools.some(t => /^(timeline_|todo_write|delegate|worktree_)/.test(t)))
      assert.ok(request.text.some(line => line.includes(`Timeline assignment (data only): ${JSON.stringify(binding)}`)))
    }
    const ends = events.filter(e => e.session === report.id && e.type === 'turn/end')
    assert.deepEqual(ends.map(e => e.reason), [report.status])
  }
  assert.equal(reports[0].status, 'completed')
  assert.match(reports[0].text, /JOINT_EVIDENCE/)
  const names = results.map(r => r.name)
  const status = cut => cut.values.timeline.trees[0].tasks[0].status
  if (name === 'partial') {
    assert.deepEqual(names, ['timeline_tree', 'timeline_tasks', 'delegate', 'timeline_pull'])
    assert.equal(reports[1].status, 'error')
    const ends = events.filter(e => e.session !== session && e.type === 'turn/end')
    assert.deepEqual(ends.map(e => e.session), reports.map(r => r.id))
    assert.equal(ends[1].status, 429)
    assert.equal(requests.length, 6)
    assert.deepEqual(inbox.map(m => m.source), ['user', 'weir-todo-driver'])
    assert.equal(inbox[1].target, 'nextStep')
    assert.match(inbox[1].text, /Reconcile delivery or verification conflicts/)
    assert.equal(requests[5].users.at(-1).id, inbox[1].id)
    assert.equal(status(final), 'active')
    assert.equal(task.state, 'stalled')
    assert.equal(task.consecutive, 1)
    return
  }
  assert.deepEqual(names, ['timeline_tree', 'timeline_tasks', 'worktree_open', 'delegate', 'timeline_pull', 'worktree_land', 'timeline_pull', 'timeline_tasks'])
  assert.equal(requests.length, 9)
  assert.deepEqual(inbox.map(m => m.source), ['user'])
  const child = events.filter(e => e.session === reports[0].id)
  const commands = child.filter(e => e.type === 'tool/call')
  assert.equal(commands.length, 1)
  assert.match(commands[0].name, /^(bash|pwsh)$/)
  assert.deepEqual(child.filter(e => e.type === 'tool/result').map(e => [e.callId, e.error]), [[commands[0].callId, false]])
  const binds = row.audit.filter(e => e.type === 'worktree/bind' && e.data.outcome === 'committed')
  assert.deepEqual(binds.map(e => e.data.child), [reports[0].id])
  assert.equal(reports[0].lane.state, 'landable')
  assert.equal(reports[0].lane.id, 'joint-001')
  assert.deepEqual(row.approvals.map(a => [a.id, a.selected]), [['merge', ['Merge into main (--no-ff)']], ['cleanup', ['Keep worktree']]])
  for (const approval of row.approvals) {
    assert.equal(approval.tree, binding.tree)
    assert.equal(approval.lane.ownerSession, session)
    assert.equal(approval.lane.id, 'joint-001')
  }
  const [before, after] = row.approvals.map(a => a.lane)
  assert.equal(before.state, 'awaiting-approval')
  assert.equal(row.stages[0].stage, 'merge')
  assert.equal(row.stages[0].task.reason, 'interaction')
  assert.equal(row.stages[0].task.state, 'waiting')
  assert.equal(before.landableTree, before.revision)
  assert.deepEqual(before.files, [])
  assert.equal(after.state, 'landed')
  assert.equal(after.revision, before.revision)
  assert.ok(before.head && before.writer && before.head !== before.writer)
  assert.deepEqual(after.parents, [before.head, before.writer])
  assert.notEqual(after.head, before.head)
  assert.equal(results[5].value.merge.commit, after.head)
  assert.deepEqual(after.files, ['joint.txt'])
  for (const i of [4, 6]) {
    assert.equal(JSON.parse(results[i].value.content).next, 'work')
    assert.equal(status(results[i].cut), 'active')
    assert.equal(requests[i].task.state, 'review')
  }
  assert.equal(status(final), 'done')
  assert.equal(task.state, 'done')
  assert.equal(task.consecutive, 0)
}

export function verifyPauseDuringSummary(row) {
  assert.deepEqual(row.turns, ['completed'])
  assert.deepEqual(row.inbox.map(m => m.source), ['user'])
  assert.equal(row.requests.length, 4)
  assert.deepEqual(row.results.map(r => r.name), ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'compact_context'])
  assert.deepEqual(row.reports.map(r => r.purpose), ['compaction'])
  const events = row.events.filter(e => e.type.startsWith('compaction/') || e.type === 'plugin:timeline/annotation')
  assert.deepEqual(events.map(e => e.type), ['compaction/start', 'plugin:timeline/annotation', 'compaction/summary', 'compaction/end'])
  const audit = row.audit.filter(e => e.type === 'compaction').map(e => e.data)
  assert.deepEqual(audit.map(a => a.kind), ['requested', 'applied', 'cancelled'])
  assert.ok(audit[0].requestId && audit.every(a => a.requestId === audit[0].requestId))
  assert.equal(audit[1].summarySeq, events[2].seq)
  assert.equal(audit[2].reason, 'The summary was confirmed, but the handoff was superseded.')
  assert.equal(row.final.values.timeline.annotations.at(-1).control.action, 'pause')
  assert.equal(row.task.state, 'paused')
  assert.equal(row.task.consecutive, 0)
}
