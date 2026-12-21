import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { textChunks, toolCallChunks } from '../../src/mock-kit.js'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'
import { start, active, done, todo, pull } from '../timeline/script.mjs'
import { stable, isolated, observe, doctrine, guidance, taskText, readFailure } from './check.mjs'

export const name = 'it-cross-turn'
export const inject = ['llm', 'sessionProjections', 'tools', 'agents', 'sessions', 'settings', 'typertGateway', 'sessionController']
const { MODE: mode, PHASE: phase, WEIR_IT_ROOT: root } = process.env
const signal = () => AbortSignal.timeout(15000)
const state = agent => agent.session.readonlyView().getState('systemSections').value

export function apply(ctx) {
  const { version } = createRequire(ctx.get('profileContext').installAnchor)('@deepseek-ai/dsh/package.json')
  const report = { version, cases: {} }
  const registry = ctx.get('agentPresets')
  const handoff = agent => registry.serviceFor(agent, 'weirTaskExecution').handoffFor(agent).task
  function timeline({ session }) {
    const cut = ctx.sessionProjections.getProjections(session, ['timeline'])
    assert.equal(cut.asOfSeq, session.seq - 1)
    assert.equal(cut.meta.timeline.seq, cut.asOfSeq)
    assert.equal(cut.meta.timeline.error, false)
    assert.ok(cut.meta.timeline.registered && cut.values.timeline.activeTreeId)
    return cut.values.timeline
  }
  const rootGuidance = new Set()
  let owner, target, script, calls, children, cursor
  async function* stream(options) {
    if (options.purpose) return yield* textChunks('Checkpoint.')
    assert.ok(options.tools.every(tool => tool.deferLoading || tool.parameters?.type === 'object'))
    if (!owner) {
      owner = options.sessionId
      return yield* toolCallChunks('run_probe', {})
    }
    if (owner === options.sessionId) return yield* textChunks('Done.')
    if (target.id !== options.sessionId) {
      children.push(options)
      return yield* textChunks('Verified.')
    }
    const events = target.session.snapshotEvents(cursor)
    cursor = target.session.seq
    const preset = registry.presetForSession(target.session)
    const task = preset === 'plain' ? undefined : handoff(target)?.source
    calls.push({ first: !calls.length && !report.cases[preset]?.length, task, options, events, sections: state(target).sections })
    const next = script.shift()
    const action = next === 'delegate' ? ['delegate', { agent: 'finder', timeline: { tree: timeline(target).activeTreeId, tasks: ['a'] },
      prompt: 'TASK: verify\nDELIVERABLE: evidence\nSCOPE: no writes\nVERIFY: check\nSTOP WHEN: verified' }] : next
    if (action) {
      // RC4 de-duplicates Timeline writes by call ID, even across steps.
      const id = `mock-${cursor}`
      for (const chunk of toolCallChunks(action[0], action[1])) {
        if (chunk.id) chunk.id = id
        if (chunk.block) chunk.block.id = id
        yield chunk
      }
      return
    }
    yield* textChunks('Finished.')
  }
  const info = (provider, id) => ({ provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 128000 } })
  ctx.llm.registerAdapter(['mock'], {
    providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }),
    providerInfo: id => ({ id, name: 'Mock' }), imageRequestPricing: () => undefined,
    listModels: async provider => [info(provider, 'mock-1')], resolveModel: async (provider, model) => info(provider, model),
    prepareCall: async (provider, model) => ({ config: { provider, model }, adapterDefaults: {}, model: info(provider, model), stream }), stream,
  })
  async function live(preset, id) {
    if (!id) {
      const peer = { principal: { kind: 'owner' }, interactions: 'none', signal: signal() }
      const args = { request: { cwd: process.cwd(), agentPreset: preset } }
      const result = await ctx.typertGateway.dispatchRpc('session/create', { args }, peer.signal, peer)
      assert.ok(result.ok, JSON.stringify(result.error))
      id = result.value.sessionId
    } else assert.equal(ctx.agents.get(id), undefined)
    const { agent, error } = await ctx.sessionController.resolveAgent(id)
    assert.ok(agent, JSON.stringify(error))
    assert.equal(registry.presetForSession(agent.session), preset)
    assert.equal(registry.composedPreset(agent.ctx), preset)
    return agent
  }
  async function turn(agent, label, ...actions) {
    target = agent
    script = [...actions]
    calls = []
    children = []
    cursor = agent.session.seq
    const message = userTextMessage(label, 'user')
    agent.followup(message)
    const settled = await ctx.sessionController.wait({ sessionId: agent.id, timeoutMs: 12000 }, signal())
    assert.equal(settled.reason, 'idle')
    if (label === 'Cancel') return assert.equal(calls.length, 0)
    assert.equal(calls.length, actions.length + 1, label.slice(0, 20))
    for (const { options } of calls) {
      assert.equal(options.messages.filter(m => m.id === message.id).length, 1)
    }
    const events = calls.flatMap(c => c.events)
    const errors = events.filter(e => e.type === 'tool/result').map(e => e.data.message.isError)
    assert.deepEqual(errors, actions.map(a => a[0] === 'timeline_read' && !!a[2]))
    assert.equal(children.length, Number(actions.includes('delegate')))
    for (const call of calls) {
      const text = taskText(call.sections)
      if (text) rootGuidance.add(text)
    }
    children.forEach(child => {
      assert.ok(rootGuidance.size)
      isolated(child, rootGuidance)
      assert.ok(!child.tools.some(t => ['timeline_tasks', 'timeline_tree', 'timeline_reply', 'delegate'].includes(t.name)))
    })
    if (registry.presetForSession(agent.session) === 'plain') return calls
    for (const { options } of calls) {
      const tools = options.tools.map(t => t.name)
      assert.equal(tools.includes('todo_write'), mode === 'todo' || mode === 'dual')
      for (const name of ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read']) {
        assert.equal(tools.includes(name), mode !== 'todo', name)
      }
    }
    return calls
  }
  async function cancel(agent, user = false) {
    const before = agent.session.seq
    const previous = state(agent).sections
    let cancelled = false
    const off = ctx.on('agent/pre-step', async (step, next) => {
      const decision = await next()
      if (step.agent === agent && decision.kind === 'enter') {
        cancelled = true
        if (!user) return { kind: 'reject' }
        agent.cancel({ kind: 'user' })
      }
      return decision
    })
    try { await turn(agent, 'Cancel') } finally { off() }
    const events = agent.session.snapshotEvents(before)
    assert.ok(cancelled)
    if (user) assert.equal(events.find(e => e.type === 'turn/end').data.reason.kind, 'aborted')
    assert.ok(!events.some(e => e.type === 'system/message' || e.type === 'step/start'))
    assert.ok(JSON.stringify(previous) === JSON.stringify(state(agent).sections))
  }
  async function migration(preset, rows, legacy) {
    const file = join(root, preset + '.id')
    const seed = phase === 'seed'
    const agent = await live(preset, seed ? undefined : readFileSync(file, 'utf8'))
    const sample = c => observe(c, 'timeline', legacy)
    const initial = legacy ? [doctrine] : [doctrine, guidance]
    if (seed) {
      rows.push(...(await turn(agent, 'Work', start, active, done)).map(sample))
      assert.equal(rows.at(-1).task, 'timeline')
      assert.deepEqual(rows.flatMap(r => r.updates), [doctrine])
      writeFileSync(file, agent.id)
    } else {
      assert.ok(!handoff(agent))
      const body = state(agent).sections.find(s => s.name === doctrine)
      assert.equal(body.text.length, legacy || phase === 'upgrade' ? 6068 : 5544)
      await cancel(agent)
      report.rejections = (report.rejections ?? 0) + 1
      const resumed = (await turn(agent, 'Resume', pull)).map(sample)
      assert.deepEqual(resumed[0].updates, phase === 'upgrade' ? initial : [])
      assert.deepEqual(resumed[1].updates, [])
      rows.push(...resumed)
      const quiet = (await turn(agent, 'context '.repeat(4000), pull)).map(sample)
      stable(rows.at(-1), quiet)
      rows.push(...quiet)
      if (phase === 'restart') {
        const compaction = registry.serviceFor(agent, 'compaction')
        const summary = await compaction.compactNow({ session: agent.session, options: agent.model.current(),
          runMaintenance: job => agent.runMaintenance(job) }, signal())
        assert.ok(summary && state(agent).needsRebuild)
        const after = await turn(agent, 'After compaction', pull)
        assert.ok(!state(agent).needsRebuild && after[0].options.messages.some(m => m.source?.kind === 'compact-checkpoint'))
        const rebuilt = after.map(sample)
        assert.deepEqual(rebuilt[0].updates, initial)
        assert.equal(rebuilt[0].history, initial.length)
        assert.deepEqual(rebuilt[1].updates, [])
        rows.push(...rebuilt)
        const last = (await turn(agent, 'Review', pull)).map(sample)
        stable(rows.at(-1), last)
        rows.push(...last)
      }
      assert.ok(rows.every(r => !r.task))
    }
    assert.ok(await ctx.sessions.flush(agent.session))
  }
  async function run(preset) {
    const rows = report.cases[preset] = []
    const legacy = process.env.BASELINE === 'true' || phase === 'seed'
    if (mode === 'migration') return migration(preset, rows, legacy)
    const agent = await live(preset)
    if (mode === 'dual') {
      const dual = await turn(agent, 'Switch sources', todo('completed'), start, active, done)
      const sources = ['timeline', 'todo', 'todo', 'timeline', 'timeline']
      rows.push(...dual.map((c, i) => observe(c, sources[i], legacy)))
      assert.deepEqual(rows.map(r => r.task), [null, 'todo', 'todo', 'timeline', 'timeline'])
      const change = legacy ? doctrine : guidance
      assert.deepEqual(rows.slice(1).map(r => r.updates), [[change], [], [change], []])
      await cancel(agent, true)
      assert.ok(!handoff(agent))
      report.cancellations = (report.cancellations ?? 0) + 1
      return
    }
    const actions = mode === 'todo' ? [todo('in_progress'), todo('completed')] : [start, active, 'delegate', done]
    const work = await turn(agent, 'Work', ...actions)
    rows.push(...work.map(c => observe(c, mode, legacy)))
    assert.equal(rows.at(-1).task, mode)
    const initial = legacy ? [doctrine] : [doctrine, guidance]
    assert.deepEqual(rows.flatMap(r => r.updates), initial)
    const read = mode === 'todo' ? ['glob', { pattern: '*.txt' }] : pull
    const follow = await turn(agent, 'What happened?', read)
    const pair = follow.map((c, i) => observe(c, legacy && !i ? null : mode, legacy))
    assert.deepEqual(pair.map(r => r.task), [null, null])
    if (mode === 'timeline') {
      assert.deepEqual(rows.at(-1).timeline, ['weir:timeline-delivery'])
      assert.deepEqual(pair[0].timeline, ['timeline:state'])
      assert.equal(pair[0].runtime.length, 1)
    }
    assert.deepEqual(pair[1].runtime, [])
    if (legacy) {
      assert.deepEqual(pair.map(r => r.updates), [[doctrine], [doctrine]])
      assert.ok(pair[1].chars > pair[0].chars && pair[0].chars > rows.at(-1).chars)
    } else {
      assert.deepEqual(pair[0].updates, [])
      assert.equal(pair[0].system, rows.at(-1).system)
      assert.deepEqual(pair[1].updates, [])
      assert.equal(pair[1].system, pair[0].system)
    }
    rows.push(...pair)
    const again = await turn(agent, 'Any details?', read)
    const quiet = again.map(c => observe(c, mode, legacy))
    stable(pair[1], quiet)
    rows.push(...quiet)
    if (mode === 'timeline') await reads(agent, rows, legacy)
    if (mode === 'todo') await custom(agent, rows, legacy)
  }
  async function reads(agent, rows, legacy) {
    const before = structuredClone(timeline(agent))
    const tree = before.activeTreeId
    assert.ok(tree && before.trees.some(t => t.id === tree))
    const queries = [
      ['timeline_read', { tree, task: 'a', status: 'done', limit: 10, report: '', annotation: '' },
        'Error: Read one report or annotation without other filters'],
      ['timeline_read', { tree, task: 'a', limit: 10 }, 'Error: Use either task or a status query'],
      ['timeline_read', { tree, task: 'a' }],
      ['timeline_read', { tree, status: 'done', limit: 10 }],
    ]
    const outcomes = []
    const off = ctx.on('tools/result', (exec, result) => {
      if (exec.agent === agent && exec.name === 'timeline_read' && !exec.parent) outcomes.push({ exec, result })
    })
    const samples = await turn(agent, 'Inspect the completed work', ...queries).finally(off)
    assert.equal(outcomes.length, queries.length)
    assert.deepEqual(timeline(agent), before)
    for (const [i, sample] of samples.entries()) {
      const row = observe(sample, 'timeline', legacy)
      assert.equal(row.system, rows.at(-1).system)
      assert.deepEqual(row.updates, [])
      assert.equal(row.task, null)
      rows.push(row)
      if (!i) continue
      const [, args, expected] = queries[i - 1]
      const result = sample.events.find(e => e.type === 'tool/result').data.message
      const sent = sample.options.messages.find(m => m.id === result.id)
      assert.deepEqual(sent.content, result.content)
      const { exec, result: final } = outcomes[i - 1]
      assert.deepEqual(exec.arguments, args)
      assert.equal(final.isError, sent.isError)
      assert.deepEqual(final.content, sent.content)
      if (expected) {
        row.read = readFailure(final, expected)
      } else {
        const data = JSON.parse(sent.content[0].text)
        assert.equal(data.tree.id, tree)
        const tasks = args.task ? [data.task] : data.tasks
        assert.deepEqual(tasks.map(t => [t.id, t.status]), [['a', 'done']])
        row.read = args.task ? 'task' : 'status'
      }
    }
  }
  async function custom(agent, rows, legacy) {
    const form = () => ctx.settings.describe({ redactSecrets: true }).find(d => d.ns === 'weir-settings')
    const field = 'orchestratorInstructions'
    const name = 'orchestrator:custom-instructions'
    if (legacy && process.env.REQUIRE_CUSTOM !== '1') {
      report.custom = 'skipped'
      return
    }
    for (const value of ['IT_ALPHA', 'IT_BETA', undefined]) {
      const op = value ? { op: 'set', value } : { op: 'unset' }
      await ctx.settings.mutate('weir-settings', [{ ...op, path: [field] }], form().revision)
      assert.equal(form().value[field], value)
      const [call] = await turn(agent, 'Read instructions')
      const row = observe(call, 'todo', legacy)
      assert.deepEqual(row.updates, [])
      const text = call.sections.find(s => s.name === name).text
      if (value) assert.equal(text.split(value).length, 2)
      else assert.equal(text, '')
      const wire = call.options.messages.findLast(m => m.role === 'system' && m.source.sections?.some(s => s.name === name))
      assert.equal(wire.content[wire.source.sections.find(s => s.name === name).contentIndex].text, text)
      const changes = call.events.filter(e => e.type === 'system/message').flatMap(e => e.data.message.source.sections)
      assert.deepEqual(changes.map(s => s.name), [name])
      rows.push(row)
    }
    report.custom = 'set,replace,clear'
  }
  ctx.tools.register({ name: 'run_probe', description: 'Run the isolated probe.', timeoutMs: 80000,
    parameters: { type: 'object', properties: {}, required: [] }, output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Done.' }] },
    async execute() {
      try {
        for (const preset of ['weir', 'weir-creative']) await run(preset)
        if (mode === 'dual') {
          const [plain] = await turn(await live('plain'), 'Control')
          isolated(plain.options, rootGuidance)
          report.plain = true
        }
        writeFileSync(join(root, phase + '.json'), JSON.stringify(report))
        return {}
      } catch (error) { console.error(error); process.exit(77) }
    },
  })
}
