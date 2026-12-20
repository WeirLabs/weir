import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

export function stable(previous, rows) {
  assert.ok(previous.system)
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.deepEqual(row.updates, [])
    assert.deepEqual(row.runtime, [])
    assert.equal(row.system, previous.system)
  }
}

const digest = text => createHash('sha256').update(text).digest('hex')
export const doctrine = 'orchestrator:doctrine', guidance = 'orchestrator:task-guidance'
const expected = {
  timeline: 'Follow official Timeline guidance. Only for an execution request, start the requested work in timeline_tasks. To take up existing work, explicitly submit status:active with a fresh uptake note for each active leaf and status:pending with notes for requested later leaves in the same batch. Stay within the request, relay controls and pass timeline: {tree, tasks} when delegating. Verify results before updating the tree. Record blockers and continue independent authorized work; one blocked leaf does not stop the session.',
  todo: "Use todo_write for this turn's implementation checklist. Mark work in progress as you begin and completed immediately on verification. Explain blockers and continue independent work.",
}
const markers = /# Orchestration Doctrine|Follow official Timeline guidance|Use todo_write for this turn's implementation checklist/g
const tracked = name => name === doctrine || name === guidance
const parts = m => (m.source?.sections ?? []).filter(s => tracked(s.name))
const runtime = m => m.source?.kind === 'runtime-context'

export function isolated({ messages, tools }) {
  assert.ok(messages.length && tools.length)
  assert.ok(!messages.some(m => parts(m).length))
  assert.doesNotMatch(JSON.stringify([messages, tools]), markers)
}

export function observe({ options, events, sections, task }, source, legacy = false) {
  const { messages, tools } = options
  const systems = messages.filter(m => m.role === 'system')
  const updates = events.filter(e => e.type === 'system/message').map(e => e.data.message)
  const snapshots = events.filter(e => e.type === 'user/message' && runtime(e.data)).map(e => e.data)
  for (const msg of [...updates, ...snapshots]) {
    const sent = messages.filter(m => m.id === msg.id)
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].source, msg.source)
    assert.deepEqual(sent[0].content, msg.content)
  }
  // Old replacements remain in history. Only the last value per source is live.
  const history = systems.flatMap(m => parts(m).map(s => ({ ...s, text: m.content[s.contentIndex].text })))
  const current = sections.filter(s => tracked(s.name))
  assert.deepEqual(current.map(s => s.name), legacy ? [doctrine] : [doctrine, guidance])
  for (const section of current) {
    const wire = history.findLast(s => s.name === section.name)
    assert.equal(wire.state, 'active')
    assert.equal(wire.order, section.name === doctrine ? 600 : 601)
    assert.equal(section.order, wire.order)
    assert.equal(digest(section.text), digest(wire.text))
  }
  const body = current[0].text
  const suffix = legacy && source ? `\n\n${expected[source]}` : ''
  assert.ok(body.endsWith(suffix))
  assert.equal(digest(body.slice(0, body.length - suffix.length)), 'f8bb3743b7d1dd23bd8d5700a02692f99f00a6a8ad573a6d2424b91d6c1c887f')
  if (!legacy) assert.equal(current[1].text, expected[source])
  const count = text => text.match(markers)?.length ?? 0
  assert.equal(count(JSON.stringify([messages, tools])), history.reduce((sum, s) => sum + count(s.text), 0), 'duplicated outside system sections')
  const text = systems.flatMap(m => m.content.map(b => b.text)).join('\n\n')
  const context = messages.findLast(runtime).source.sections
  return { step: events.find(e => e.type === 'step/start').seq, task: task ?? null,
    length: body.length, guidance: current[1]?.text.length, system: digest(text), chars: text.length,
    updates: updates.flatMap(m => parts(m).map(s => s.name)), history: history.length,
    runtime: snapshots.map(m => digest(JSON.stringify(m.source.sections))),
    timeline: context.filter(s => s.name === 'timeline:state' || s.name === 'weir:timeline-delivery').map(s => s.name) }
}
