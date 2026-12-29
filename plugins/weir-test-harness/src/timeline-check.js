import assert from 'node:assert/strict'
import { verifyControls, verifyFork, verifyRetry, verifyHandoff, verifyAssignment, verifySettlement } from './timeline-races.js'
import { verifyDeliveryRace, verifyPauseDuringSummary } from './timeline-delivery.js'
import { isDispatch, verifyDispatch } from './timeline-dispatch.js'
import { checkSource } from '../spikes/timeline/check.mjs'

const driver = 'weir-todo-driver'
const taskTools = ['timeline_pull', 'timeline_read', 'timeline_reply', 'timeline_tasks', 'timeline_tree']
const native = new Set(`agent/inbox/spliced turn/start turn/end step/start step/end request/header request/context
  system/message user/message developer/message assistant/message assistant/attempt tool/call tool/result
  session/title session/title-llm-request session/end-seed environment/change todo/write llm/retry llm/retry-started
  compaction/start compaction/end compaction/summary compaction/prune subagent/catalog job/registered job/settled
  plugin:timeline/tree plugin:timeline/annotation plugin:timeline/reply plugin:timeline/delivery
  plugin:timeline/remove plugin:timeline/import plugin:timeline/import-ready`.split(/\s+/))
const names = row => row.results.map(r => r.name)
const sources = row => row.inbox.map(m => m.source)
const tree = cut => cut.values.timeline.activeTreeId
const leaf = cut => cut.values.timeline.trees.find(t => t.id === tree(cut)).tasks.find(t => t.id === 'a')
const pull = result => JSON.parse(result.value.content).next
const start = ['timeline_tree', 'timeline_tasks']
const noTree = new Set(['absent', 'retry', 'native', 'queued', 'cancel'])
const delegation = new Set(['foreground', 'background', 'continuable', 'supervised', 'lane'])
const notices = { plain: 'Task finished', replace: 'Task finished', tree429: 'Task finished', background: 'Task finished',
  exhaust: 'Task failed', seed: 'Task stopped', stop: null, pause429: null, supervised: null }

function verifyMount(row) {
  const { name, preset, started, versions, requests } = row
  const mirror = preset === 'mirror'
  const timeline = !noTree.has(name)
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', mirror ? 'weir-test-harness' : 'weir-harness']
  if (timeline) bundles.push('@deepseek-ai/dsh-timeline')
  assert.equal(row.code, 0)
  assert.deepEqual(started, bundles)
  for (const [i, pkg] of ['@deepseek-ai/dsh', '@deepseek-ai/dsh-timeline'].entries()) {
    if (i && !timeline && versions[i].absent === 'MODULE_NOT_FOUND') continue
    const { name: pkgName, origin, version } = versions[i]
    assert.equal(pkgName, pkg)
    assert.ok([`app.asar/dsh/node_modules/${pkg}/package.json`, `node_modules/${pkg}/package.json`].includes(origin))
    assert.match(version, /^\d+\.\d+\.\d+(?:-.*)?$/)
    if (timeline) assert.equal(version, versions[0].version)
  }
  // The harness fork controller selects its own empty placeholder (not a
  // production preset). Host registration and startedBundles distinguish it.
  const selected = mirror ? (name === 'restore' ? 'weir' : null) : preset
  assert.equal(row.composed, selected)
  assert.equal(row.selected, selected)
  assert.equal(row.host.includes('stop_continuation'), mirror)
  assert.ok(requests.length)
  for (const [i, request] of requests.entries()) {
    const todo = !timeline || ['coexist', 'handoff'].includes(name) || (name === 'switch' && i < 2)
    const tools = [...(preset === 'plain' ? [] : ['stop_continuation']), ...(timeline ? taskTools : []), ...(todo ? ['todo_write'] : [])]
    assert.equal(request.purpose, 'main')
    assert.deepEqual(request.tools, tools)
    assert.deepEqual(request.scoped, tools)
  }
}

function verifyCalls(row) {
  const parent = row.name === 'land' ? row.events.filter(e => e.session === row.session) : row.events
  const calls = parent.filter(e => e.type === 'tool/call')
  const results = parent.filter(e => e.type === 'tool/result')
  assert.deepEqual(calls.map(c => c.name), names(row))
  assert.equal(results.length, calls.length)
  assert.deepEqual(row.requests.flatMap(q => q.emittedNames).filter(name => name !== 'text'), names(row))
  const admitted = row.requests.filter(q => q.emitted.includes('tool-call'))
  for (const [i, result] of row.results.entries()) {
    assert.ok(result.id)
    assert.equal(result.id, result.root)
    assert.equal(calls[i].callId, result.id)
    assert.equal(results[i].callId, result.id)
    assert.equal(results[i].error, result.error)
    assert.equal(calls[i].session, result.session)
    assert.equal(results[i].session, result.session)
    assert.equal(admitted[i].session, result.session)
    assert.ok(calls[i].seq <= result.cursor && result.cursor < results[i].seq)
    assert.equal(result.cursor, result.cut.asOfSeq)
    if (result.error) {
      assert.ok(isDispatch(row.name) || ['replace', 'switch', 'controls'].includes(row.name))
      continue
    }
    if (result.name === 'todo_write') {
      assert.deepEqual(result.value.todos, result.args.todos)
      assert.deepEqual(result.cut.values.todos, result.args.todos)
    }
    if (result.name === 'timeline_tree') {
      assert.equal(result.args.action, 'start')
      assert.equal(JSON.parse(result.value.content).activeTree, tree(result.cut))
      assert.ok(tree(result.cut))
      assert.notEqual(tree(admitted[i].before), tree(result.cut))
    }
    if (result.name === 'timeline_tasks' && row.name !== 'controls' && !isDispatch(row.name)) {
      const task = result.args.tasks[0]
      const receipt = result.value.receipt
      assert.equal(receipt.tree, tree(result.cut))
      assert.equal(tree(admitted[i].before), receipt.tree)
      assert.equal(task.id, 'a')
      assert.equal(receipt.tasks[0].id, task.id)
      assert.equal(receipt.tasks[0].status, task.status)
      assert.equal(leaf(result.cut).status, task.status)
      assert.notDeepEqual(leaf(admitted[i].before), leaf(result.cut))
    }
    if (result.name === 'timeline_pull') assert.equal(JSON.parse(result.value.content).tree.id, tree(result.cut))
  }
  for (const cut of [row.final, ...row.requests.map(q => q.before), ...row.results.map(r => r.cut)]) {
    for (const [key, version] of [['plan', 5], ['todos', 2], ['timeline', 9]]) {
      if (key === 'timeline' && noTree.has(row.name)) assert.ok(!cut.meta.timeline?.registered)
      else assert.deepEqual(cut.meta[key], { seq: cut.asOfSeq, registered: true, error: false, stateVersion: version })
    }
  }
}

function verifyDelivery(row) {
  assert.equal(new Set(row.inbox.map(m => m.id)).size, row.inbox.length)
  assert.equal(row.inbox[0].source, 'user')
  for (const { id, source, text, session = row.session } of row.inbox) {
    assert.ok(id && text)
    const events = row.events.filter(e => e.type === 'user/message' && e.messageId === id)
    assert.equal(events.length, 1)
    assert.equal(events[0].session, session)
    assert.equal(events[0].source, source)
    assert.ok(row.requests.some(q => q.session === session && q.users.some(m => m.id === id && m.text === text && m.source === source)))
  }
  for (const e of row.events) assert.ok(native.has(e.type), `Unexpected Session event: ${e.type}`)
  if (!isDispatch(row.name) && !delegation.has(row.name) && !['land', 'partial'].includes(row.name)) {
    assert.deepEqual(row.children, [])
    assert.deepEqual(row.activations, [])
  }
  if (!['handoff', 'pauseCompact'].includes(row.name)) assert.deepEqual(row.reports, [])
  if (!noTree.has(row.name)) for (const reminder of row.inbox.filter(m => m.source === driver)) {
    assert.doesNotMatch(reminder.text, /Residual marker/)
    assert.match(reminder.text, /timeline_pull/)
    const scope = JSON.parse(reminder.text.match(/\{"tree":.*\}/)?.[0] ?? 'null')
    const request = row.requests.find(q => q.users.some(u => u.id === reminder.id))
    assert.equal(scope.tree, tree(request.before))
    const expected = isDispatch(row.name) || row.name === 'controls' && row.steps.find(s => s.inputs > row.inbox.indexOf(reminder)).stage === 'take' ? ['a', 'b'] : ['a']
    assert.deepEqual(scope.tasks, expected)
  }
}

function verifyNotice(row) {
  const expected = notices[row.name]
  assert.ok(row.quietMs >= 1400)
  const titles = row.notifications.map(n => n.title)
  assert.deepEqual(titles, expected ? [expected] : [])
  const last = row.events.filter(e => e.session === row.session && e.type === 'turn/end').at(-1)
  for (const n of row.notifications) assert.ok(n.at >= last.at + 100, 'premature notification')
}

function verifySource(row) {
  const { name, results, requests, turns, inbox } = row
  if (['absent', 'replace', 'coexist', 'switch'].includes(name)) {
    checkSource(row)
    assert.deepEqual(names(row), {
      absent: ['todo_write', 'todo_write'], replace: ['todo_write', ...start, 'timeline_pull', 'timeline_tasks'],
      coexist: ['todo_write', ...start, 'timeline_tasks', 'todo_write', 'timeline_pull'],
      switch: ['todo_write', 'todo_write', ...start, 'timeline_tasks', 'timeline_pull'],
    }[name])
    if (name === 'replace') assert.match(inbox[1].text, /timeline_pull/)
    return
  }
  assert.deepEqual(turns, ['completed'])
  if (name === 'seed') {
    assert.deepEqual(sources(row), ['user', driver])
    assert.equal(inbox[1].target, 'nextStep')
    assert.ok(inbox[1].text.includes(tree(row.final)))
    assert.equal(requests.length, 5)
  } else {
    assert.deepEqual(sources(row), ['user'])
    assert.equal(requests.length, results.length + 1)
  }
  if (name === 'stop') {
    assert.deepEqual(names(row), [...start, 'stop_continuation'])
    assert.equal(row.task.armed, false)
  } else {
    assert.deepEqual(names(row), [...start, ...(name === 'blocked' ? ['timeline_tasks'] : []), 'timeline_pull'])
    assert.equal(pull(results.at(-1)), name === 'blocked' ? 'recheck-blocked' : 'work')
  }
  assert.equal(leaf(row.final).status, name === 'blocked' ? 'blocked' : 'active')
}

export function verifyRoot(row, previous, verify) {
  const { name } = row
  verify('installed packages, composition and every request catalog', () => verifyMount(row))
  verify('admitted calls, final receipts and matching projection watermarks', () => verifyCalls(row))
  verify('inbox identities committed and consumed; only expected request channels', () => verifyDelivery(row))
  verify('no swallowed exception or late wake', () => {
    assert.deepEqual(row.faults, [])
    assert.deepEqual(row.queued, [])
    assert.ok(row.quietMs >= 500)
    assert.deepEqual(row.quiet.before, row.quiet.after)
    assert.deepEqual(row.quiet.after, { requests: row.requests.length, inbox: row.inbox.length })
  })
  if (isDispatch(name)) return verifyDispatch(row, verify)
  if (Object.hasOwn(notices, name) && row.preset !== 'mirror') verify('OS delivery count and timing', () => verifyNotice(row))
  if (name === 'plain') verify('ordinary conversation remains independent of active tree', () => verifySource(row))
  else verify('effective task source after successful uptake', () => {
    const uptake = row.requests.find(q => q.before.values.timeline?.trees.some(t => t.tasks.some(a => a.status === 'active')) || q.before.values.todos?.length)
    assert.equal(uptake.task.source, noTree.has(name) || ['coexist', 'switch', 'handoff'].includes(name) ? 'todo' : 'timeline')
    if (!noTree.has(name)) {
      const owned = row.requests.find(q => q.before.values.timeline?.trees.some(t => t.tasks.some(a => a.status === 'active')))
      assert.equal(owned.task.source, 'timeline')
      assert.equal(owned.task.todos, null)
      if (['switch', 'coexist'].includes(name)) {
        assert.equal(row.task.source, 'timeline')
        assert.equal(row.task.todos, null)
      }
    }
  })
  if (['absent', 'replace', 'coexist', 'switch', 'blocked', 'stop', 'seed'].includes(name)) verify('exclusive closeout and final status', () => verifySource(row))
  const outcome = { absent: 'done', replace: 'done', switch: 'done', coexist: 'done', seed: 'stalled',
    blocked: 'blocked', stop: 'stopped', restore: 'done', tree429: 'done', exhaust: 'failed', pause429: 'paused', swap: 'idle' }[name]
  if (outcome) verify('settled state and no live ticket', () => {
    assert.equal(row.task.state, outcome)
    assert.equal(row.task.retrying, false)
    assert.equal(row.task.retryAt, null)
  })
  if (name === 'controls') verify('control application and replay rejection', () => verifyControls(row))
  if (name === 'restore') verify('same cold ID, native fork and explicit re-uptake', () => verifyFork(row, previous))
  if (['queued', 'retry', 'native', 'cancel', 'pause429', 'tree429', 'exhaust', 'swap'].includes(name)) {
    verify('durable retry, deadline, budget and queue order', () => verifyRetry(row))
  }
  if (delegation.has(name)) {
    verify('published assignment and child isolation', () => verifyAssignment(row))
    verify('worker settlement, supervision and parent acceptance', () => verifySettlement(row))
  }
  if (['land', 'partial'].includes(name)) verify('delivery evidence and task acceptance', () => verifyDeliveryRace(row))
  if (name === 'pauseCompact') verify('pending pause supersedes the confirmed summary wake', () => verifyPauseDuringSummary(row))
  if (['race', 'handoff'].includes(name)) verify('compaction ownership, checkpoint and card', () => verifyHandoff(row))
}
