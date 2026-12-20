import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { textChunks, toolCallChunks } from '../../src/mock-kit.js'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'

export const name = 'it-upgrade'
export const inject = ['llm', 'tools', 'agents', 'sessions', 'commands', 'typertGateway', 'sessionController', 'permissionPresets']
const phase = process.env.UPGRADE_PHASE
const path = file => join(process.env.WEIR_IT_ROOT, file)
const signal = () => AbortSignal.timeout(15000)
const section = 'weir:custom-mode'
const state = agent => agent.session.readonlyView().getState('systemSections').value
const active = agent => state(agent).sections.find(row => row.name === section)?.text
const marker = 'LEGACY_FILE_INSTRUCTIONS'
const sticky = 'Bugs are not fixed by staring harder.'

export function apply(ctx) {
  const cli = createRequire(ctx.get('profileContext').installAnchor)('@deepseek-ai/dsh/package.json')
  const report = { version: cli.version, cases: {} }
  const requests = []
  const modeCommands = agent => agent.session.snapshotEvents().filter(e => e.type === 'command/run' && e.data.name === 'mode').length
  let owner, pending
  async function* stream(options) {
    if (options.purpose) return yield* textChunks('Checkpoint.')
    assert.ok(options.tools.every(tool => tool.deferLoading || tool.parameters?.type === 'object'))
    if (!owner) {
      owner = options.sessionId
      return yield* toolCallChunks('run_upgrade', {})
    }
    if (owner === options.sessionId) return yield* textChunks('Done.')
    requests.push(options)
    if (pending?.id === options.sessionId) {
      try {
        await command(pending, '/mode review')
        await record(pending, 'pending')
        // The next step/end promotes the pending target. Stop at this flushed cut instead.
        finish(76)
      } catch (error) { fail(error) }
    }
    yield* textChunks('Finished.')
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
  async function command(agent, line) {
    const settled = await ctx.commands.execute(agent, line, [], signal())
    const result = settled.result ?? settled
    assert.equal(result.kind, 'success', JSON.stringify(result))
    return result.text
  }
  async function turn(agent, label, expected = 1) {
    const count = requests.length
    agent.followup(userTextMessage(label, 'user'))
    const settled = await ctx.sessionController.wait({ sessionId: agent.id, timeoutMs: 12000 }, signal())
    assert.equal(settled.reason, 'idle')
    assert.equal(requests.length, count + expected, label)
    if (!expected) return
    assert.equal(requests.at(-1).sessionId, agent.id)
    return requests.at(-1)
  }
  const receipt = async agent => JSON.parse(await command(agent, '/capabilities receipt'))
  async function select(agent, skill) {
    const listing = JSON.parse(await command(agent, '/capabilities list'))
    const id = listing.skills.find(row => row.name === skill)?.identity
    assert.ok(id)
    const request = { requestId: randomUUID(), expectedRevision: (await receipt(agent)).revision, skills: [id], mcpServers: [] }
    assert.equal(JSON.parse(await command(agent, `/capabilities apply ${JSON.stringify(request)}`)).status, 'applied')
  }
  async function record(agent, label) {
    const status = await rpc('weirModes/status', { sessionId: agent.id })
    const text = active(agent)
    assert.equal(status.pending?.id, label === 'pending' ? 'review' : undefined)
    const expected = ['plain', 'off'].includes(label) ? undefined : label === 'pin' ? 'debugging' : 'legacy'
    assert.equal(status.active?.id, expected)
    if (expected) assert.ok(text.includes(label === 'pin' ? sticky : marker), label)
    else assert.equal(text, label === 'off' ? '' : undefined)
    const commands = modeCommands(agent)
    assert.equal(commands, label === 'plain' ? 0 : ['pending', 'off'].includes(label) ? 2 : 1)
    const row = { commands, id: agent.id, active: expected, pending: status.pending?.id, size: text?.length,
      model: agent.model.current().model, permission: ctx.permissionPresets.current(agent.session) }
    if (['manual', 'pin'].includes(label)) row.receipt = await receipt(agent)
    if (label === 'manual' || label === 'file') {
      assert.equal(row.model, label === 'manual' ? 'mock-3' : 'mock-2')
      assert.equal(row.permission, label === 'manual' ? 'workspace-write' : 'read-only')
    }
    if (row.receipt) assert.deepEqual(row.receipt.effective.skills, [label === 'manual' ? 'refactor' : 'debugging'])
    report.cases[label] = row
    assert.ok(await ctx.sessions.flush(agent.session))
  }
  async function seed() {
    report.files = {}
    for (const label of ['plain', 'file', 'pin', 'manual', 'off', 'pending']) {
      const agentPreset = label === 'pin' ? 'weir-creative' : 'weir'
      const agent = await live((await rpc('session/create', { request: { cwd: process.cwd(), agentPreset } })).sessionId)
      if (label === 'plain') {
        for (const scope of ['profile', 'project']) {
          const definition = { id: scope === 'profile' ? 'legacy' : 'other', name: 'Legacy', instructions: marker,
            model: { chain: [{ provider: 'mock', model: 'mock-2' }] }, permissionPreset: 'read-only' }
          const saved = await rpc('weirModes/save', { sessionId: agent.id, request: { scope, definition } })
          assert.ok(saved.ok, saved.error)
          report.files[saved.entry.path] = readFileSync(saved.entry.path, 'base64')
        }
      } else if (label === 'pin') {
        await select(agent, 'debugging')
        await command(agent, '/mode pin debugging')
      } else await command(agent, '/mode legacy')
      if (label === 'manual') {
        assert.equal(agent.model.current().model, 'mock-2')
        assert.equal(ctx.permissionPresets.current(agent.session), 'read-only')
        agent.model.select({ provider: 'mock', model: 'mock-3' })
        ctx.permissionPresets.set(agent.session, 'workspace-write')
        await select(agent, 'refactor')
      }
      await turn(agent, label)
      if (label === 'off') {
        assert.ok(active(agent).includes(marker))
        await command(agent, '/mode off')
        await turn(agent, 'after exit')
      }
      if (label === 'pending') {
        pending = agent
        await turn(agent, 'queue')
        assert.fail('missed pending cut')
      }
      await record(agent, label)
    }
  }
  async function cancel(agent) {
    const before = agent.session.seq
    const off = ctx.on('agent/pre-step', async (step, next) => {
      const decision = await next()
      if (step.agent === agent) agent.cancel({ kind: 'user' })
      return decision
    })
    try { await turn(agent, 'cancel', 0) } finally { off() }
    const events = agent.session.snapshotEvents(before)
    assert.equal(events.find(e => e.type === 'turn/end').data.reason.kind, 'aborted')
    assert.ok(!events.some(e => e.type === 'system/message'))
    assert.ok(active(agent))
  }
  async function compact(agent) {
    const before = agent.session.seq
    await turn(agent, 'context '.repeat(4000))
    assert.ok(!agent.session.snapshotEvents(before).some(e => e.type === 'system/message' && e.data.message.source.sections?.some(s => s.name === section)))
    const compaction = ctx.get('agentPresets').serviceFor(agent, 'compaction')
    const summary = await compaction.compactNow({ session: agent.session, options: agent.model.current(),
      runMaintenance: job => agent.runMaintenance(job) }, signal())
    assert.ok(summary && state(agent).needsRebuild)
    const request = await turn(agent, 'after compaction')
    assert.ok(!state(agent).needsRebuild && !active(agent))
    assert.ok(request.messages.some(m => m.source?.kind === 'compact-checkpoint'))
    assert.ok(!JSON.stringify(request.messages).includes(marker))
    assert.ok(!JSON.stringify(request.messages).includes('The earlier instructions from weir:custom-mode'))
  }
  async function upgrade() {
    const seed = JSON.parse(readFileSync(path('seed.json')))
    for (const [label, row] of Object.entries(seed.cases)) {
      assert.equal(ctx.agents.get(row.id), undefined)
      const agent = await live(row.id)
      const needs = phase === 'upgrade' && !!row.size
      assert.equal(!!active(agent), needs, label)
      const result = report.cases[label] = { needs, requests: [] }
      const check = async target => {
        const before = target.session.seq
        const request = await turn(target, 'resume ' + label)
        assert.ok(!active(target), `${label}: stale instructions`)
        const systems = request.messages.filter(m => m.role === 'system')
        assert.ok(systems.some(m => m.source.sections?.some(s => s.name === 'orchestrator:doctrine')))
        const updates = target.session.snapshotEvents(before).filter(e => e.type === 'system/message')
        const changes = updates.filter(e => e.data.message.source.sections?.some(s => s.name === section))
        assert.equal(changes.length, Number(needs))
        const last = systems.findLast(m => m.source.sections?.some(s => s.name === section))
        if (last) {
          const source = last.source.sections.find(s => s.name === section)
          assert.equal(last.content[source.contentIndex].text, '')
        }
        result.requests.push({ session: target.id, retractions: changes.length })
        if (needs) {
          assert.ok(last.content.some(b => b.text === 'The earlier instructions from weir:custom-mode no longer apply.'))
        }
        assert.equal(modeCommands(target), row.commands)
        assert.equal(target.session.readonlyView().getState('weirMode'), undefined)
        assert.equal(target.model.current().model, row.model)
        assert.equal(ctx.permissionPresets.current(target.session), row.permission)
        if (row.receipt) assert.deepEqual(await receipt(target), target === agent ? row.receipt : { ...row.receipt, revision: 0 })
        assert.ok(target.session.snapshotEvents().every(e => !e.ignorable && !e.type.startsWith('weir/')))
      }
      if (row.size) {
        const child = await live((await rpc('session/fork', { request: { sessionId: agent.id } })).sessionId)
        assert.ok(child.session.inheritedEventCount > 0)
        assert.equal(!!active(child), needs)
        await check(child)
      }
      if (label === 'file' && needs) await cancel(agent)
      await check(agent)
      if (label === 'file' && needs) await compact(agent)
      assert.ok(await ctx.sessions.flush(agent.session))
    }
    report.mainRequests = requests.length
    assert.equal(report.mainRequests, phase === 'upgrade' ? 12 : 10)
    for (const [file, bytes] of Object.entries(seed.files)) assert.equal(readFileSync(file, 'base64'), bytes)
  }
  function finish(code) {
    writeFileSync(path(`${phase}.json`), JSON.stringify(report))
    if (code) process.exit(code)
  }
  function fail(error) {
    console.error(error)
    process.exit(77)
  }
  ctx.tools.register({ name: 'run_upgrade', description: 'Run the isolated upgrade probe.', timeoutMs: 80000,
    parameters: { type: 'object', properties: {}, required: [] }, output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Done.' }] },
    async execute() {
      try { await (phase === 'seed' ? seed() : upgrade()); finish(); return {} } catch (error) { fail(error) }
    },
  })
}
