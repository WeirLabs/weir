import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeRunView } from './run-view.js'

// Keep raw evidence, not a pre-computed pass bit. Store compact projection cuts
// and the request records in registry shape; the latter are consumed on replay.
function projection(cut, expanded) {
  const { timeline, todos, plan } = cut.values
  return { asOfSeq: cut.asOfSeq, meta: cut.meta, values: { todos, plan, timeline: timeline && {
    activeTreeId: timeline.activeTreeId,
    trees: timeline.trees.map(({ id, tasks }) => ({ id, tasks: tasks.map(({ id, status, note, parent, done, title, description, details }) => ({
      id, status, note, parent, ...(expanded && id === 'a' && { done }), ...(expanded && id === 'c' && { title, description, details }),
    })) })),
    annotations: timeline.annotations.map(({ target, control }) => ({ target, control })),
  } } }
}

function resultRecord({ value, failure, cut, ...result }, project) {
  let data = value
  if (result.name === 'timeline_tasks' && value) {
    const r = value.receipt
    data = { receipt: r && { tree: r.tree, tasks: r.tasks.map(({ id, status, note, parent }) => ({ id, status, note, parent })) } }
  } else if (result.name === 'timeline_pull' && value) {
    const { tree, next } = JSON.parse(value.content)
    data = { content: JSON.stringify({ tree: { id: tree.id }, next }) }
  } else if (/^timeline_(read|reply)$/.test(result.name)) data = undefined
  if (['bash', 'pwsh'].includes(result.name) && value) data = { kind: value.kind, jobId: value.jobId }
  if (result.name === 'worktree_land' && value) data = { lane: value.lane, state: value.state, merge: value.merge }
  if (result.name === 'worktree_open' && value) data = { lane: value.lane, state: value.state }
  return { ...result, failure: failure && { info: { code: failure.info?.code } }, value: data, cut: project(cut) }
}

export function recordsFor(scenario, rows) {
  const records = []
  for (const row of rows) {
    const { pid, closed, startedAt, host, requests, results, final, bundles, ...facts } = row
    const project = cut => projection(cut, row.name === 'receipt' || row.name === 'collect')
    records.push({ kind: 'timeline-root', ...facts, pid, host: host.filter(t => t === 'stop_continuation'),
      results: results.map(result => resultRecord(result, project)), final: project(final) })
    for (const req of requests) {
      const { emitted, emittedNames, purpose, tools, lastTool, session, before, ...detail } = req
      const seq = records.length + 1
      records.push({ seq, scenario, purpose, tools, emitted, emittedNames, lastUser: req.users.at(-1)?.text ?? '', lastTool, sessionId: session })
      records.push({ kind: 'timeline-request', seq, ...detail, before: project(before) })
    }
  }
  return records
}

export function decode(scenario, records) {
  const rows = []
  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    if (record.kind === 'timeline-root') {
      rows.push({ ...record, requests: [] })
      continue
    }
    const detail = records[++i]
    assert.equal(detail.kind, 'timeline-request')
    assert.equal(record.scenario, scenario)
    assert.equal(record.seq, i)
    assert.equal(detail.seq, record.seq)
    assert.equal(record.lastUser, detail.users.at(-1)?.text ?? '')
    rows.at(-1).requests.push({ ...detail, ...record, session: record.sessionId })
  }
  return rows
}

const uuid = /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|(?:tree|subagent|note|bash|pwsh)-[a-f\d]{16}/gi
export function redact(records) {
  const aliases = new Map()
  function alias(key) {
    if (!aliases.has(key)) aliases.set(key, `ref${aliases.size + 1}`)
    return aliases.get(key)
  }
  const text = JSON.stringify(records, (key, value) => {
    if (key === 'pid') return alias(`pid:${value}`)
    if (typeof value === 'number' && value > 1e12) return undefined
    if (typeof value === 'string') return value.replace(uuid, id => id.startsWith('tree-') ? `tree-${alias(id)}` : alias(id))
    return value
  })
  assert.doesNotMatch(text, /(?:\/Users\/|\/home\/|\.run-|\.weir\/|DSH_HOME|Bearer |[A-Za-z]:\\\\)/i)
  return JSON.parse(text)
}

export const lines = records => records.map(r => JSON.stringify(r)).join('\n') + '\n'

// Never let a failed or skipped capture overwrite a known-good replay. In
// particular do not copy the shared run's workspace, audit log, stdout or home.
export function recordTimeline(run, directory, scenario) {
  const check = (label, ok, detail) => assert.ok(ok, `${label}: ${detail ?? ''}`)
  const live = makeRunView(run, { check })
  scenario.assert(live)
  const records = redact(live.records)
  scenario.assert({ ...live, records, requests: records.filter(r => Array.isArray(r.emitted)) })
  const dir = join(directory, scenario.id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'trace.jsonl'), lines(records))
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ scenario: scenario.id, code: run.code, home: null, stdout: '', stderr: '' }) + '\n')
}
