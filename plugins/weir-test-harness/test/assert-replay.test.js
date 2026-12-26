// Assert replay (design D5/D6, task 4.2): the recorded traces of one green
// integration run (test/fixtures/traces/<scenario>/) are replayed in-process
// through makeRunView + each scenario's assert. Every recorded check must be
// green — the same conclusion the original run produced, with no headless
// boot. A key-set conformance guard fails when a fixture's trace shape drifts
// from the current writer (re-record with `pnpm run record`).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeRunView } from '../src/run-view.js'
import { SCENARIOS } from '../src/scenarios/index.js'

const FIXTURES = fileURLToPath(new URL('./fixtures/traces', import.meta.url))
const GENERIC_KEYS = ['seq', 'scenario', 'purpose', 'tools', 'emitted', 'emittedNames', 'lastUser', 'lastTool']

function syntheticObs() {
  return { transcript: '', lastUser: '', lastTool: '', system: '', toolNames: [], toolDefs: [], messages: [] }
}

// The four surviving edit-lock scenarios have no committed replay fixture, and
// that is deliberate (edit-lock-rebuild 3.8): their oracles are live lease state
// (a claim held by an actually-running broker), live sandbox policy, and
// post-run target bytes. A frozen trace cannot establish "who holds this path
// right now", so re-recording one would only freeze a stale answer.
//
// The filelease-* scenarios added for the new lease semantics (5.2/5.5/5.6) are
// excluded for the same reason, plus one more: their records carry facts from
// an in-process turn-boundary probe and from SIGKILLed/crippled arbiters — the
// fixtures would freeze the probe's answer and the fault recipe, not replay a
// decision the scenario's own assert could re-derive.
// The lifecycle revision-zero and retained-revision cases are also live-only:
// their custom runs boot real preset revisions and their assertions consume real
// RPC/server-process reports, which a frozen mock-LLM trace cannot establish.
// Taste scenarios are live-only: their oracle is the authoritative SQLite store.
// Taste also needs the real SQLite store and freshly cold-reopened sessions.
const REPLAY_SCENARIOS = SCENARIOS.filter(scenario => !['taste-injection', 'taste-capture', 'taste-auto-answer'].includes(scenario.id) && !['editlock', 'editlock-lsp-rename', 'editlock-lsp-uncertain', 'editlock-hashline-negatives', 'filelease-turn-release', 'filelease-hold', 'filelease-degrade', 'filelease-negotiation', 'filelease-fault-injection', 'filelease-lineage', 'filelease-wake', 'filelease-holder-death', 'filelease-release-watch', 'filelease-watch-reset', 'capability-lifecycle-revision-zero-weir-first', 'capability-lifecycle-revision-zero-creative-first', 'capability-lifecycle-retained-revision', 'scoped-preset-tree-canary', 'custom-skill-paths', 'preset-retirement', 'mcp-connectors-dual-mode'].includes(scenario.id))

/** Load one scenario's recorded run as a makeRunView input. */
function loadRun(scenarioId) {
  const dir = join(FIXTURES, scenarioId)
  const meta = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
  return {
    dir,
    home: meta.home,
    run: {
      scenario: scenarioId,
      trace: join(dir, 'trace.jsonl'),
      trace2: existsSync(join(dir, 'trace2.jsonl')) ? join(dir, 'trace2.jsonl') : undefined,
      code: meta.code,
      stdout: meta.stdout,
      stderr: meta.stderr,
      sessionId: meta.sessionId ?? null,
    },
  }
}

describe('assert replay over recorded green-run traces', () => {
  it('fixtures exist for every replay-registered scenario', () => {
    for (const scenario of REPLAY_SCENARIOS) {
      assert.ok(existsSync(join(FIXTURES, scenario.id, 'run.json')), `missing fixture for ${scenario.id} — re-record with \`pnpm run record\``)
      assert.ok(existsSync(join(FIXTURES, scenario.id, 'trace.jsonl')), `missing trace for ${scenario.id}`)
    }
  })


  it('rehydrate audit and both phases belong to the same recorded session', () => {
    const { dir, run } = loadRun('rehydrate')
    const view = makeRunView(run, { ws: join(dir, 'ws'), check: () => {} })
    const audit = readFileSync(join(dir, 'ws', '.weir', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const facts = audit.filter(row => row.session === run.sessionId)
    const spawned = facts.filter(row => row.type === 'weir/supervision/spawn' && row.data.group === 'probe-group').map(row => row.data.childId)
    assert.equal(spawned.length, 2)
    for (const childId of spawned) assert.ok(view.created.some(row => row.session === childId))
    const resumed = facts.find(row => row.type === 'weir/supervision/resume')
    assert.ok(spawned.includes(resumed?.data.childId))
    assert.ok(view.records2.some(row => row.kind === 'agent-created' && row.session === resumed.data.childId))
    assert.ok(view.records2.some(row => row.kind === 'agent-created' && row.session === run.sessionId))
  })

  it('worktree ledger and audit agree with the recorded open and check events', () => {
    const { dir, run } = loadRun('worktree')
    const view = makeRunView(run, { ws: join(dir, 'ws'), check: () => {} })
    const ledger = JSON.parse(readFileSync(join(dir, 'ws', '.weir', 'worktrees', 'lanes.json'), 'utf8'))
    const [lane] = ledger.lanes
    const opened = view.events.find(row => row.type === 'weir/worktree/open')
    assert.equal(lane.ownerSession, opened.session)
    assert.equal(lane.id, opened.data.lane)
    assert.deepEqual(lane.base, opened.data.base)
    const audit = readFileSync(join(dir, 'ws', '.weir', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.ok(audit.some(row => row.session === lane.ownerSession && row.type === opened.type && JSON.stringify(row.data) === JSON.stringify(opened.data)))
    assert.equal(lane.history.at(-1).to, 'no-commits')
  })

  it('distinguishes provider-only deferral of new MCP declarations from a marker in tool history', () => {
    const { dir, run } = loadRun('mcp-defer-loading')
    const scenario = REPLAY_SCENARIOS.find(entry => entry.id === run.scenario)
    const failed = []
    const view = makeRunView(run, { ws: join(dir, 'ws'), check: (label, ok) => { if (!ok) failed.push(label) } })
    const request = view.requests2.find(row => row.lastTool?.includes('done apply:addition-only'))
    const name = request.plainTool.name
    const addition = request.historyAdditions.find(row => row.definition.name === name)
    request.historyTools = request.historyTools.filter(tool => tool.name !== name)
    request.developerAdditions.push({ messageId: addition.messageId, toolName: name })
    Object.assign(request.plainTool, { hasDeferLoading: true, deferLoading: true })
    scenario.assert(view)
    assert.deepEqual(failed, [])

    // Even an explicit false marker on the original definition is a regression.
    addition.definition.hasDeferLoading = true
    scenario.assert(view)
    assert.deepEqual(failed, ['addition-only: default server has no marker in tool history'])
  })
  for (const scenario of REPLAY_SCENARIOS) {
    it(`${scenario.id}: recorded checks replay to the original green conclusion`, () => {
      const { dir, run, home } = loadRun(scenario.id)
      const checks = []
      const view = makeRunView(run, { ws: join(dir, 'ws'), check: (label, ok, detail) => checks.push({ label, ok, detail }) })
      scenario.assert(view, { home })
      assert.ok(checks.length > 0, `${scenario.id}: assert recorded no checks`)
      const failed = checks.filter((entry) => !entry.ok)
      assert.deepEqual(
        failed.map((entry) => entry.label),
        [],
        `${scenario.id}: replay disagrees with the original run — ${failed.map((entry) => `${entry.label}: ${entry.detail}`).join('; ')}`,
      )
    })

    it(`${scenario.id}: fixture trace key set matches the current writer`, () => {
      const { run } = loadRun(scenario.id)
      const view = makeRunView(run, { ws: join(FIXTURES, scenario.id, 'ws'), check: () => {} })
      assert.ok(view.requests.length > 0, `${scenario.id}: fixture has no request records`)
      const keys = new Set()
      for (const record of view.requests) for (const key of Object.keys(record)) keys.add(key)
      const expected = new Set([...GENERIC_KEYS, ...Object.keys(scenario.observe?.(syntheticObs()) ?? {})])
      assert.deepEqual([...keys].sort(), [...expected].sort(), `${scenario.id}: fixture shape drifted from the writer — re-record`)
    })
  }
})

const handoffMutations = [
  ['missing todo rows', 'card carries both active and pending todos from the settled session', (view, card) => {
    const withoutTodos = text => text.replace(/\n\nTodos:\n[^\n]+\n[^\n]+/, '')
    card.text = withoutTodos(card.text)
    for (const request of view.requests) {
      for (const message of request.handoffMessages ?? []) message.text = withoutTodos(message.text)
    }
  }],
  ['duplicate committed card', 'first post-settlement main request sees the same checkpoint and one committed handoff', (view, card) => {
    const duplicate = view.records.find(row => row.kind === card.kind && row.session === card.session && row.type === 'assistant/message' && row.seq > card.seq)
    Object.assign(duplicate, card, { seq: duplicate.seq, messageId: 'extra-card' })
  }],
  ['custom Session event', 'entire subject append feed has zero custom Session events', (view, card) => {
    view.records.find(row => row.kind === card.kind && row.session === card.session && row.type === 'assistant/message').type = 'weir/fake-handoff'
  }],
  ['wrong blackboard key', 'model consumes that pointer after the handoff via one real successful blackboard_read', (view, card) => {
    view.records.find(row => row.kind === card.kind && row.session === card.session && row.type === 'tool/call' && row.name === 'blackboard_read').arguments = '{"keys":["other.key"]}'
  }],
]

for (const id of ['planned-compaction-handoff', 'native-auto-handoff']) {
  const scenario = REPLAY_SCENARIOS.find(entry => entry.id === id)
  for (const [name, failure, mutate] of handoffMutations) {
    it(`${id}: replay rejects ${name}`, () => {
      const { dir, run } = loadRun(id)
      const failed = []
      const view = makeRunView(run, { ws: join(dir, 'ws'), check: (label, ok) => { if (!ok) failed.push(label) } })
      const card = view.records.find(row => row.kind === 'handoff-session-event' && row.type === 'user/message' && row.text?.startsWith('Structured Handoff Card\n'))
      assert.ok(card, 'recording must contain a committed card before mutation')
      mutate(view, card)
      scenario.assert(view)
      assert.deepEqual(failed, [failure])
    })
  }
}

for (const [fault, mutate] of [
  ['root counted as child', view => { view.created.find(c => c.origin === 'subagent').origin = 'root' }],
  ['body absent from first request', view => { view.requests.find(r => r.oneShotResultSeen).skillBodyPrepended = false }],
  ['marker echoed on an error', view => { view.requests.at(-1).sawPassMarker = [] }],
  ['duplicate denial instead of batch result', view => { view.requests.at(-1).preflightRejection.splice(-1, 1, 'FAIL_ONE') }],
]) {
  it(`delegate-preflight: replay rejects ${fault}`, () => {
    const { dir, run } = loadRun('delegate-preflight')
    const failed = []
    const view = makeRunView(run, { ws: join(dir, 'ws'), check: (label, ok) => { if (!ok) failed.push(label) } })
    mutate(view)
    REPLAY_SCENARIOS.find(entry => entry.id === run.scenario).assert(view)
    assert.ok(failed.length > 0)
  })
}
