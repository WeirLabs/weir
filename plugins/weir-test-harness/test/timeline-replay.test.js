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
