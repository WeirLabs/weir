import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { textChunks, toolCallChunks } from '../../src/mock-kit.js'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'

import { DOCTRINE } from '../../../weir-harness/src/core/doctrine.js'
import { A, B, section, checkRequest, contributions } from './check.mjs'

export const name = 'it-instructions'
export const inject = ['llm', 'tools', 'agents', 'sessions', 'settings', 'typertGateway', 'sessionController', 'permissionPresets']
const phase = process.env.IT_PHASE
const path = file => join(process.env.WEIR_IT_ROOT, file)
const signal = () => AbortSignal.timeout(15000)
const state = agent => agent.session.readonlyView().getState('systemSections').value
const current = agent => state(agent).sections.find(s => s.name === section)?.text ?? ''

export function apply(ctx) {
  const cli = createRequire(ctx.get('profileContext').installAnchor)('@deepseek-ai/dsh/package.json')
  const report = { version: cli.version, steps: [] }
  const requests = []
  let owner, delegate
  async function* stream(options) {
    if (options.purpose) return yield* textChunks('Checkpoint.')
    assert.ok(options.tools.every(tool => tool.deferLoading || tool.parameters?.type === 'object'))
    if (!owner) {
      owner = options.sessionId
      return yield* toolCallChunks('run_instructions', {})
    }
    if (owner === options.sessionId) return yield* textChunks('Done.')
    requests.push(options)
    if (delegate === options.sessionId) {
      delegate = undefined
      return yield* toolCallChunks('delegate', { category: 'quick', task_summary: 'probe child',
        prompt: 'TASK: reply CHILD_OK\nDELIVERABLE: marker\nSCOPE: nothing else\nVERIFY: marker\nSTOP WHEN: sent' })
    }
    yield* textChunks('CHILD_OK')
  }
  const info = (provider, id) => ({ provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 128000 } })
  ctx.llm.registerAdapter(['mock'], {
    providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }),
    providerInfo: id => ({ id, name: 'Mock' }), imageRequestPricing: () => undefined,
    listModels: async provider => [1, 2, 3].map(i => info(provider, `mock-${i}`)), resolveModel: async (provider, model) => info(provider, model),
    prepareCall: async (provider, model) => ({ config: { provider, model }, adapterDefaults: {}, model: info(provider, model), stream }), stream,
  })
  async function rpc(method, args) {
    const peer = { principal: { kind: 'owner' }, interactions: 'none', signal: signal() }
    const result = await ctx.typertGateway.dispatchRpc(method, { args }, peer.signal, peer)
    assert.ok(result.ok, JSON.stringify(result.error))
    return result.value
  }
  async function live(id) {
    const { agent, error } = await ctx.sessionController.resolveAgent(id)
    assert.ok(agent, JSON.stringify(error))
    return agent
  }
  const form = () => ctx.settings.describe({ redactSecrets: true }).find(d => d.ns === 'weir-settings')
  function verify(value) {
    assert.equal(form().value.tasteLearningEnabled, false)
    assert.equal(form().value.orchestratorInstructions, value, 'Host readback')
  }
  async function save(value) {
    const op = value ? { op: 'set', value } : { op: 'unset' }
    await ctx.settings.mutate('weir-settings', [{ ...op, path: ['orchestratorInstructions'] }], form().revision)
    verify(value)
  }
  async function create(agentPreset, cwd = process.cwd()) {
    const agent = await live((await rpc('session/create', { request: { cwd, agentPreset } })).sessionId)
    assert.equal(agent.session.header.agentPreset, agentPreset)
    assert.equal(agent.session.header.cwd, cwd)
    return agent
  }
  const assemblies = new Map()
  ctx.on('system-prompt/assemble', async (_, context, next) => {
    const result = await next()
    if (context.agent) assemblies.set(context.agent.id, { ...result, header: context.agent.session.header })
    return result
  })
  const baselines = new Map()
  async function turn(agent, label, expected, change = 'same') {
    const before = agent.session.seq
    const start = requests.length
    assemblies.clear()
    agent.followup(userTextMessage(label === 'pad' ? 'context '.repeat(4000) : label, 'user'))
    const settled = await ctx.sessionController.wait({ sessionId: agent.id, timeoutMs: 12000 }, signal())
    assert.equal(settled.reason, 'idle')
    const events = agent.session.snapshotEvents(before)
    const reason = events.find(e => e.type === 'turn/end').data.reason
    const calls = requests.slice(start)
    const changes = contributions(events.filter(e => e.type === 'system/message').map(e => e.data.message))
    assert.equal(changes.length, Number(['add', 'replace', 'clear', 'rebuild'].includes(change)), label)
    const notices = changes.flatMap(c => c.notices)
    assert.deepEqual(notices, change === 'clear' ? [`The earlier instructions from ${section} no longer apply.`] :
      change === 'replace' ? [`The following replaces the earlier instructions from ${section}.`] : [], label)
    report.steps.push(`${label}:${changes.length}/${notices.length}`)
    const assembly = assemblies.get(agent.id)
    assert.ok(assembly, label)
    if (change === 'cancel') {
      assert.equal(reason.kind, 'aborted')
      assert.equal(reason.reason.kind, 'user')
      assert.equal(calls.length, 0)
      assert.ok(JSON.stringify(assembly).includes('IT_BETA'))
      assert.ok(current(agent).includes(A))
      return
    }
    assert.equal(reason.kind, 'completed', label)
    if (label === 'delegate') {
      assert.equal(calls.length, 3)
      const [child] = calls.splice(1, 1)
      const childAssembly = assemblies.get(child.sessionId)
      assert.doesNotMatch(JSON.stringify(childAssembly), /IT_ALPHA|IT_BETA/)
      const { header } = childAssembly
      assert.equal(header.origin, 'subagent')
      assert.equal(header.parentSession, agent.id)
      checkRequest(child.messages, '', '', true)
      assert.ok(calls[1].messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('CHILD_OK')))
    } else assert.equal(calls.length, 1, label)
    for (const call of calls) {
      assert.equal(call.sessionId, agent.id)
      const plain = label === 'standard'
      checkRequest(call.messages, current(agent), expected, plain)
      if (changes.length) assert.deepEqual(contributions(call.messages).at(-1), changes[0], label)
      const rows = assembly.sections.filter(s => s.name === section)
      if (plain) {
        assert.equal(rows.length, 0)
        assert.doesNotMatch(JSON.stringify(assembly), /IT_ALPHA|IT_BETA/)
        continue
      }
      if (expected || change === 'clear') assert.deepEqual(rows.map(s => s.order), [650])
      if (expected) assert.ok(JSON.stringify(assembly).includes(expected === A ? 'IT_ALPHA' : 'IT_BETA'))
      const doctrine = contributions(call.messages, 'orchestrator:doctrine').at(-1)?.text
      // Cancellation disarms the task-specific suffix, not the standing doctrine.
      assert.ok(doctrine?.startsWith(DOCTRINE.trim()))
      assert.doesNotMatch(doctrine, /IT_ALPHA|IT_BETA/)
      const tools = call.tools.map(t => t.name).sort()
      assert.ok(tools.includes('delegate') && tools.includes('read') && !tools.includes('apply_patch'))
      const snapshot = { tools, model: agent.model.current().model, permission: ctx.permissionPresets.current(agent.session) }
      if (!baselines.has(agent.id)) baselines.set(agent.id, snapshot)
      assert.deepEqual(snapshot, baselines.get(agent.id), label)
    }
    return calls[0]
  }
  async function run() {
    await ctx.settings.update('weir-settings', { tasteLearningEnabled: false }, form().revision)
    verify(undefined)
    const main = await create('weir')
    await turn(main, 'empty', '')
    await save(A)
    await turn(main, 'A', A, 'add')
    await turn(main, 'repeat', A)
    const creative = await create('weir-creative', path('other'))
    await turn(creative, 'creative', A, 'add')
    delegate = creative.id
    await turn(creative, 'delegate', A)
    await turn(await create('standard'), 'standard', '')
    await save(B)
    const off = ctx.on('agent/pre-step', async (step, next) => {
      const decision = await next()
      if (step.agent === main) main.cancel({ kind: 'user' })
      return decision
    })
    try { await turn(main, 'cancel', A, 'cancel') } finally { off() }
    await turn(main, 'retry', B, 'replace')
    await turn(main, 'unchanged', B)
    await save()
    await turn(main, 'clear', '', 'clear')
    await turn(main, 'still empty', '')
    await save(A)
    await turn(main, 'restore A', A, 'replace')
    report.id = main.id
    assert.ok(await ctx.sessions.flush(main.session))
  }
  async function cold() {
    verify(A)
    await save(B)
    const { id } = JSON.parse(readFileSync(path('live.json')))
    assert.equal(ctx.agents.get(id), undefined)
    const main = await live(id)
    assert.ok(current(main).includes(A))
    const fork = await live((await rpc('session/fork', { request: { sessionId: id } })).sessionId)
    assert.ok(fork.session.inheritedEventCount && current(fork).includes(A))
    await turn(fork, 'fork', B, 'replace')
    await turn(main, 'resume', B, 'replace')
    await turn(main, 'pad', B)
    const compaction = ctx.get('agentPresets').serviceFor(main, 'compaction')
    const summary = await compaction.compactNow({ session: main.session, options: main.model.current(),
      runMaintenance: job => main.runMaintenance(job) }, signal())
    assert.ok(summary && state(main).needsRebuild)
    await save(A)
    const request = await turn(main, 'compact', A, 'rebuild')
    assert.ok(!state(main).needsRebuild && request.messages.some(m => m.source?.kind === 'compact-checkpoint'))
    assert.doesNotMatch(JSON.stringify(request.messages), /IT_BETA/)
    await save()
    await turn(main, 'withdraw', '', 'clear')
    await turn(main, 'stable', '')
  }
  ctx.tools.register({ name: 'run_instructions', description: 'Run the isolated instructions probe.', timeoutMs: 80000,
    parameters: { type: 'object', properties: {}, required: [] }, output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Done.' }] },
    async execute() {
      try {
        await (phase === 'live' ? run() : cold())
        writeFileSync(path(`${phase}.json`), JSON.stringify(report))
        return {}
      } catch (error) {
        console.error(report.steps, error.message.slice(0, 250), error.stack.split('\n').find(line => line.includes('probe.mjs:')))
        process.exit(77)
      }
    },
  })
}
