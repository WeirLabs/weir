import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { byId } from '../src/scenarios/index.js'

// Mutate measured green evidence, not verdict bits. Each mutation has to
// invalidate its own oracle, not just some unrelated fixture shape check.
const mutations = [
  ['sources', 'absent', 'exclusive closeout', r => { r.inbox[1].target = 'nextTurn' }],
  ['sources', 'replace', 'exclusive closeout', r => { r.results[0].failure.info.code = 'OTHER' }],
  ['sources', 'replace', 'inbox identities', r => { r.inbox[1].source = 'user' }],
  ['sources', 'coexist', 'effective task source', r => { r.task.source = 'todo' }],
  ['sources', 'switch', 'exclusive closeout', r => { r.inbox.push(r.inbox[0]) }],
  ['controls', 'controls', 'control application', r => { r.steps.find(s => s.stage === 'saved').dispatch[1] = true }],
  ['controls', 'restore', 'same cold ID', r => { r.seeded = false }],
  ['controls', 'restore', 'same cold ID', (r, roots) => { r.pid = roots.seed.pid }],
  ['retries', 'queued', 'durable retry', r => { r.retry.snapshots.find(s => s.stage === 'deadline').nextTurn.reverse() }],
  ['retries', 'native', 'durable retry', r => { r.retry.events = r.retry.events.filter(e => e !== 'llm/retry') }],
  ['retries', 'tree429', 'durable retry', r => { r.retry.insertions[1].at = 0 }],
  ['retries', 'tree429', 'OS delivery', r => { r.notifications.unshift({ title: 'Task failed', at: 1 }) }],
  ['retries', 'pause429', 'durable retry', r => { r.retry.snapshots.find(s => s.stage === 'idle').pending = false }],
  ['retries', 'exhaust', 'durable retry', r => { r.events.findLast(e => e.type === 'turn/end').status = 429 }],
  ['coordination', 'foreground', 'published assignment', r => { r.activations.length = 0 }],
  ['coordination', 'background', 'worker settlement', r => { r.results[3].value.job.id = 'unrelated' }],
  ['coordination', 'continuable', 'published assignment', r => { r.children[0].tools.push('timeline_tasks') }],
  ['coordination', 'supervised', 'worker settlement', r => { r.stages.at(-1).delegation.children[0].retries = 1 }],
  ['coordination', 'supervised', 'worker settlement', r => { r.audit.push({ type: 'supervision/group-settled' }) }],
  ['coordination', 'lane', 'worker settlement', r => { r.lanes[0].boundChild = null }],
  ['coordination', 'partial', 'delivery evidence', r => { r.results[2].value.results[1].status = 'completed' }],
  ['coordination', 'land', 'delivery evidence', r => { r.approvals[1].lane.parents[1] = 'stale' }],
  ['coordination', 'land', 'delivery evidence', r => { r.approvals[0].lane.landableTree = 'different revision' }],
  ['coordination', 'race', 'compaction ownership', r => { r.audit[1].data.kind = 'blocked' }],
  ['coordination', 'handoff', 'compaction ownership', r => { r.inbox[1].text += 'Residual marker' }],
  ['coordination', 'pauseCompact', 'pending pause', r => { r.events.find(e => e.type === 'plugin:timeline/annotation').type = 'step/start' }],
]

for (const [group, name, label, mutate] of mutations) {
  test(`${group}/${name}: reject ${mutate}`, () => {
    const id = `timeline-${group}`
    const text = readFileSync(new URL(`./fixtures/traces/${id}/trace.jsonl`, import.meta.url), 'utf8')
    const records = text.trim().split('\n').map(JSON.parse)
    const roots = Object.fromEntries(records.filter(r => r.kind === 'timeline-root' && r.preset === 'weir').map(r => [r.name, r]))
    mutate(roots[name], roots)
    const failed = []
    byId(id).assert({ code: 0, records, check: (title, ok) => { if (!ok) failed.push(title) } })
    assert.ok(failed.some(title => title.startsWith(`weir/${name}: ${label}`)), JSON.stringify(failed))
  })
}

test('dispatch accepts npm manifests only in generic live runs', () => {
  const text = readFileSync(new URL('./fixtures/traces/timeline-dispatch/trace.jsonl', import.meta.url), 'utf8')
  const records = text.trim().split('\n').map(JSON.parse)
  const roots = records.filter(r => r.kind === 'timeline-root')
  const failures = options => {
    const failed = []
    byId('timeline-dispatch').assert({ records, code: 0, ...options, check: (title, ok) => { if (!ok) failed.push(title) } })
    return failed
  }
  const live = { skip: assert.fail }
  const baseline = failures(live)
  for (const root of roots) {
    for (const pkg of root.versions) pkg.origin = `node_modules/${pkg.name}/package.json`
  }
  assert.deepEqual(failures(live), baseline)
  const pinned = roots.map(r => `${r.preset}/${r.name}: Desktop target 0.3.0-rc.4`)
  for (const options of [{ ...live, requireTimeline: true }, {}]) {
    assert.deepEqual(failures(options).filter(title => !baseline.includes(title)), pinned)
  }
  roots[0].versions[1].origin = 'invalid/package.json'
  assert.ok(failures(live).some(title => title.startsWith('weir/follow: installed packages')))
})
test('dispatch replay requires every preset, original shell wake and joined worker evidence', () => {
  const text = readFileSync(new URL('./fixtures/traces/timeline-dispatch/trace.jsonl', import.meta.url), 'utf8')
  const replay = mutate => {
    const records = text.trim().split('\n').map(JSON.parse)
    const roots = records.filter(r => r.kind === 'timeline-root')
    const weir = Object.fromEntries(roots.filter(r => r.preset === 'weir').map(r => [r.name, r]))
    mutate(weir, records, roots)
    const failed = []
    byId('timeline-dispatch').assert({ records, code: 0, check: (title, ok) => { if (!ok) failed.push(title) } })
    return failed
  }
  assert.deepEqual(replay(() => {}), [])
  // Keep the RC4 event order but delay spawn until after the tool receipt.
  const delayed = ({ collect }) => {
    const call = collect.results.find(r => r.name === 'delegate')
    const start = collect.events.find(e => e.session === collect.activations[0].id && e.type === 'turn/start')
    call.effects.spawns = []
    call.effects.spawnFacts = []
    start.spawnFacts = [{ childId: collect.activations[0].id, lane: 'one-shot', jobId: call.value.jobs[0].job_id }]
    return { call, start }
  }
  assert.deepEqual(replay(delayed), [])
  for (const mutate of [
    ({ start }, row) => { start.at = row.children[0].at + 1 },
    ({ start }, row) => { row.events.splice(row.events.indexOf(start), 1); row.events.push(start) },
    ({ start }, row) => row.events.push(start),
    ({ start }) => { delete start.spawnFacts },
    ({ start }) => { start.spawnFacts = [] },
    ({ start }) => start.spawnFacts.push(start.spawnFacts[0]),
    ({ start }) => { start.spawnFacts[0].jobId = 'foreign' },
    ({ start }) => { start.spawnFacts[0].childId = 'foreign' },
    ({ call }) => call.effects.children.push('foreign'),
    ({ call }, row) => call.effects.children.push(row.activations[0].id),
    ({ call }) => call.effects.spawns.push('foreign'),
    ({ call, start }) => {
      call.effects.spawns.push(start.session)
      call.effects.spawnFacts.push({ ...start.spawnFacts[0], jobId: 'foreign' })
    },
    ({ call }) => { call.effects.jobs = [] },
  ]) {
    const failed = replay(rows => mutate(delayed(rows), rows.collect))
    assert.ok(failed.some(title => title.startsWith('weir/collect: first preflight')), String(mutate))
  }
  for (const [prefix, mutate] of [
    ['weir/collect: first preflight', ({ collect }) => { collect.results.find(r => r.name === 'delegate').effects.spawns = [] }],
    ['weir/boundary: first preflight', ({ boundary }) => { boundary.results[4].effects.spawns.push('leaked') }],
    ['complete isolated', (_, records, roots) => records.splice(records.indexOf(roots.find(r => r.preset === 'weir-creative')))],
    ['complete isolated', (_, records, roots) => { roots[1].session = roots[0].session }],
    ['weir/follow: Desktop target', ({ follow }) => { follow.versions[1].version = '0.3.0-rc.2' }],
    ['weir/command: native Job', ({ command }) => { command.events = command.events.filter(e => e.type !== 'job/settled') }],
    ['weir/command: native Job', ({ command }) => { command.events.find(e => e.type === 'job/settled').job.jobId = 'different' }],
    ['weir/command: dispatch steps', ({ command }) => { command.inbox[2].source = 'weir-todo-driver' }],
    ['weir/collect: dispatch-only acceptance', ({ collect }) => { collect.task.unresolved = true }],
    ['weir/collect: canonical task completion', ({ collect }) => {
      collect.results.at(-1).cut.values.timeline.trees[0].tasks.find(t => t.id === 'a').done = [1, 2]
    }],
    ['weir/receipt: canonical task completion', ({ receipt }) => {
      receipt.results.at(-4).cut.values.timeline.trees[0].tasks.find(t => t.id === 'c').details = 'Check marker'
    }],
    ['weir/receipt: first preflight', ({ receipt }) => { receipt.results.at(-3).error = true }],
    ['weir/collect: native Job', ({ collect }) => { collect.results.find(r => r.name === 'job_output').args.job_id = 'different' }],
    ['weir/increment: first preflight', ({ increment }) => { increment.activations.pop() }],
    ['weir/increment: first preflight', ({ increment }) => { increment.results[6].value.results[1].timeline.tasks = ['a'] }],
    ['weir/boundary: first preflight', ({ boundary }) => { delete boundary.results[4].effects }],
    ['weir/restart: first preflight', ({ restart }) => { restart.results[6].effects.groups.push('leaked') }],
    ['weir/follow: first preflight', (_, records) => { records.find(r => r.delivery?.length).delivery.length = 0 }],
  ]) assert.ok(replay(mutate).some(title => title.startsWith(prefix)), String(mutate))
})
