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
const markers = /# Orchestration Doctrine|Use todo_write for this turn's implementation checklist/g
const fixedLength = 5544
export const taskText = sections => sections.find(s => s.name === guidance)?.text ??
  sections.find(s => s.name === doctrine)?.text.slice(fixedLength).trim()
const encoded = text => JSON.stringify(text).slice(1, -1)

export function promptCost(text, tools) {
  const delegates = tools.filter(t => t.name === 'delegate')
  assert.equal(delegates.length, 1)
  const schema = delegates[0].parameters
  assert.equal(schema.properties.timeline.type, 'object')
  const measure = ({ length: chars }) => ({ chars, estimatedTokens: Math.ceil(chars / 4) })
  return { system: measure(text), toolCount: tools.length, tools: measure(JSON.stringify(tools)),
    delegateSchema: measure(JSON.stringify(schema)) }
}

export function readFailure({ isError, error, content }, native) {
  assert.equal(isError, true)
  const { code, name } = error.info
  assert.equal(code, 'TIMELINE_INVALID_ARGUMENT')
  assert.equal(name, 'TimelineError')
  const blocks = content.map(b => b.type)
  assert.ok(blocks.every(type => type === 'text'))
  const text = content.map(b => b.text).join('\n')
  assert.ok(text.startsWith(native))
  const hint = text.slice(native.length)
  assert.ok(hint.length <= 1024)
  return { isError, code, name, blocks, native, hint: hint.trim() }
}

const tracked = name => name === doctrine || name === guidance
const parts = m => (m.source?.sections ?? []).filter(s => tracked(s.name))
const runtime = m => m.source?.kind === 'runtime-context'

export function isolated({ messages, tools }, rootGuidance) {
  assert.ok(messages.length && tools.length)
  assert.ok(!messages.some(m => parts(m).length))
  const wire = JSON.stringify([messages, tools])
  assert.doesNotMatch(wire, markers)
  for (const text of rootGuidance) assert.ok(!wire.includes(encoded(text)), 'root guidance leaked')
}

export function observe({ options, events, sections, task, first }, source, legacy = false) {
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
  const textPart = taskText(current)
  if (legacy) assert.equal(body.slice(fixedLength), source ? `\n\n${textPart}` : '')
  else assert.equal(body.length, fixedLength)
  assert.equal(digest(body.slice(0, fixedLength)), 'f8bb3743b7d1dd23bd8d5700a02692f99f00a6a8ad573a6d2424b91d6c1c887f')
  if (source === 'timeline') {
    assert.match(textPart, /timeline_tasks/)
    assert.match(textPart, /tree/)
    assert.match(textPart, /\btasks\b/)
    assert.doesNotMatch(textPart, /todo_write/)
  } else if (source === 'todo') {
    assert.match(textPart, /todo_write/)
    assert.doesNotMatch(textPart, /timeline_tasks/)
  } else assert.equal(textPart, '')
  const wire = JSON.stringify([messages, tools])
  for (const part of new Set(history.map(s => taskText([s])).filter(Boolean))) {
    assert.equal(wire.split(encoded(part)).length - 1, history.filter(s => s.text.includes(part)).length, 'duplicated guidance')
  }
  const count = text => text.match(markers)?.length ?? 0
  assert.equal(count(wire), history.reduce((sum, s) => sum + count(s.text), 0), 'duplicated outside system sections')
  const text = systems.flatMap(m => m.content.map(b => b.text)).join('\n\n')
  const context = messages.findLast(runtime).source.sections
  return { ...(first && { cost: promptCost(text, tools) }),
    step: events.find(e => e.type === 'step/start').seq, task: task ?? null,
    length: body.length, guidance: current[1]?.text.length, system: digest(text), chars: text.length,
    updates: updates.flatMap(m => parts(m).map(s => s.name)), history: history.length,
    runtime: snapshots.map(m => digest(JSON.stringify(m.source.sections))),
    timeline: context.filter(s => s.name === 'timeline:state' || s.name === 'weir:timeline-delivery').map(s => s.name) }
}
