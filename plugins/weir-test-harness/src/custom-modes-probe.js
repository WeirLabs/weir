// The control tool drives independent, ordinary Weir sessions. Product behavior
// is observed at slash commands, the tool runtime, Typert, and the model adapter.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { shellCommand, shellToolName } from './shell.js'
import { userTextMessage } from '../../weir-harness/src/shared/user-message.js'

export const name = 'weir-it-custom-modes-probe'
export const inject = ['sessionController', 'sessionQuery', 'agentDefaultModel', 'commands', 'tools', 'typertGateway', 'permissionPresets', 'systemPrompt', 'agents']

const skill = 'debugging'
const marker = 'MODE_PROBE_SEED'
const parameters = { type: 'object', properties: {}, required: [] }
const signal = () => AbortSignal.timeout(15_000)
const textOutput = text => ({ schema: { type: 'object' }, render: () => [{ type: 'text', text }] })
const cwd = process.env.WEIR_IT_MODES_WORKSPACE
const seedPath = () => join(cwd, 'source-id.txt')
const fixture = () => join(cwd, 'preserve.txt')

export function apply(ctx) {
  const tap = (stage, data = {}) => appendFileSync(process.env.WEIR_IT_TRACE, JSON.stringify({ kind: `modes-${stage}`, ...data }) + '\n')
  const rpc = async (endpoint, args) => {
    const peer = { principal: { kind: 'owner' }, interactions: 'none', signal: signal() }
    const result = await ctx.typertGateway.dispatchRpc(endpoint, { args }, peer.signal, peer)
    assert.equal(result?.ok, true, `${endpoint}: ${JSON.stringify(result?.error)}`)
    return result.value
  }
  const mode = (method, sessionId, request) => rpc(`weirModes/${method}`, request === undefined ? { sessionId } : { sessionId, request })
  const status = agent => mode('status', agent.id)
  const command = async (agent, line, expected = 'success') => {
    const settled = await ctx.commands.execute(agent, line, [], signal())
    const result = settled?.result ?? settled
    assert.equal(result?.kind, expected, `${line}: ${JSON.stringify(result)}`)
    return result.text
  }
  const live = async sessionId => {
    const result = await ctx.sessionController.resolveAgent(sessionId)
    assert.ok(result.agent, JSON.stringify(result.error))
    return result.agent
  }
  const fresh = async () => live((await rpc('session/create', { request: { cwd, agentPreset: 'weir' } })).sessionId)
  const turn = async (agent, subject) => {
    agent.followup(userTextMessage(`modes-${subject}`, 'user'))
    const settled = await ctx.sessionController.wait({ sessionId: agent.id, timeoutMs: 12_000 }, signal())
    assert.equal(settled.reason, 'idle', `modes-${subject} did not settle`)
  }
  const tool = async (agent, name, args) => {
    try { return JSON.stringify(await agent.ctx.tools.execute({ calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }], agent, signal: signal() })) }
    catch (error) { return String(error) }
  }
  const save = async (agent, scope, definition) => {
    const result = await mode('save', agent.id, { scope, definition })
    assert.equal(result.ok, true, result.error)
    return result.entry
  }
  const def = (id, fields = {}) => ({ id, name: id, instructions: `Observe ${marker} for ${id}.`, ...fields })

  ctx.systemPrompt.section({ name: 'it:before-mode', order: 639, text: 'Before mode test boundary.' })
  ctx.systemPrompt.section({ name: 'it:after-mode', order: 641, text: 'After mode test boundary.' })
  ctx.on('system-prompt/assemble', async (_presentation, context, next) => {
    const assembled = await next()
    if (context.agent?.id === target?.id && !orderRecorded) {
      const names = assembled.sections.map(section => section.name)
      const indexes = ['orchestrator:blackboard', 'it:before-mode', 'weir:custom-mode', 'it:after-mode'].map(section => names.indexOf(section))
      if (indexes[2] !== -1) {
        orderRecorded = true
        tap('order', { ordered: indexes.every((index, n) => index >= 0 && (!n || index > indexes[n - 1])), indexes })
      }
    }
    return assembled
  })
  let target, orderRecorded = false, queuedAt = null, childCreations = 0
  ctx.on('agent/created', ({ agent }) => { if (agent.session.header.parentSession === target?.id) childCreations++ })
  ctx.on('session/event', (session, event) => {
    if (session.id !== target?.id || queuedAt === null || event.type !== 'step/end') return
    tap('boundary', { event: event.type, seq: event.seq })
    queuedAt = null
  })
  ctx.tools.register({ name: 'modes_queue_review', description: 'Queue Review during an in-progress test step.', parameters, output: textOutput('MODES_PENDING'),
    async execute(_args, { agent }) {
      await command(agent, '/mode review')
      queuedAt = agent.session.seq
      tap('pending', await status(agent))
      return {}
    },
  })

  async function seed() {
    mkdirSync(cwd, { recursive: true })
    writeFileSync(fixture(), `${marker}\n`)
    const agent = target = await fresh()
    const before = agent.session.seq
    const catalog = await mode('catalog', agent.id)
    assert.deepEqual(catalog.modes.map(row => row.id).sort(), ['architect', 'ask', 'debug', 'review'])
    assert.equal((await status(agent)).active, null)
    const duplicate = await mode('duplicate', agent.id, { scope: 'profile', sourceScope: 'builtin', id: 'review' })
    assert.equal(duplicate.ok, true, duplicate.error)
    assert.equal(duplicate.entry.id, 'review-copy')
    assert.equal((await mode('catalog', null)).modes.some(row => row.id === 'review-copy'), true)
    for (const scope of ['profile', 'project']) {
      const request = { scope, id: 'temporary-mode' }
      const saved = await save(agent, scope, def(request.id))
      assert.match(readFileSync(saved.path, 'utf8'), /MODE_PROBE_SEED/)
      assert.equal((await mode('catalog', agent.id)).modes.find(row => row.id === request.id)?.scope, scope)
      assert.equal((await mode('delete', agent.id, request)).ok, true)
      assert.equal((await mode('catalog', agent.id)).modes.some(row => row.id === request.id), false)
    }
    assert.equal((await mode('delete', null, { scope: 'profile', id: 'review-copy' })).ok, true)
    assert.equal((await mode('save', agent.id, { scope: 'project', definition: def('../escape') })).ok, false)
    tap('rpc', { ok: true, before, after: agent.session.seq })

    await turn(agent, 'boundary')
    assert.equal((await status(agent)).active?.id, 'review')
    let reached = false
    const off = agent.ctx.tools.register({ name: 'lsp_rename', description: 'Agent-scoped write sentinel for mode refusal.', parameters, output: textOutput('SCOPED_WRITE_SENTINEL'),
      execute() { reached = true; return {} } })
    const direct = await tool(agent, 'lsp_rename', {})
    off?.()
    const managed = await tool(agent, 'write', { file_path: fixture(), content: 'Must not be written in Review.' })
    const shell = await tool(agent, shellToolName(), { command: shellCommand('remove-file', process.platform, { path: 'preserve.txt' }), description: 'Try removing a disposable test file' })
    const childCount = childCreations
    const delegation = await tool(agent, 'delegate', { category: 'deep', prompt: 'Do not run this writing delegation in review.', task_summary: 'Writing target' })
    tap('guards', {
      scoped: !reached && /mode does not allow/i.test(direct), managed: /mode does not allow the write tool|unknown tool/i.test(managed),
      bash: /explicitly denied/i.test(shell), delegate: /mode permits only read.only/i.test(delegation),
      untouched: readFileSync(fixture(), 'utf8') === `${marker}\n`, noChild: childCreations === childCount, direct, managedResult: managed, shell, delegation,
    })
    await turn(agent, 'review')
    const remaining = agent.session.snapshotEvents().findLast(event => event.type === 'todo/write')?.data.todos.some(todo => todo.status !== 'completed')
    await turn(agent, 'review-error')
    const error = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason?.kind === 'error'
    await new Promise(resolve => setTimeout(resolve, 200)) // observe > the 25 ms retry backoff
    await command(agent, '/mode off')
    await turn(agent, 'default-todo')
    tap('todo', { remaining, error })

    const listing = JSON.parse(await command(agent, '/capabilities list'))
    const identity = listing.skills.find(row => row.name === skill)?.identity
    assert.ok(identity, `Fixture Skill ${skill} missing`)
    const applySelection = async (skills, expectedRevision) => {
      const receipt = JSON.parse(await command(agent, `/capabilities apply ${JSON.stringify({ requestId: randomUUID(), expectedRevision, skills, mcpServers: [] })}`))
      assert.equal(receipt.status, 'applied', JSON.stringify(receipt))
      return receipt.revision
    }
    const previous = JSON.parse(await command(agent, '/capabilities receipt'))
    const revision = await applySelection([identity], previous.revision)
    assert.ok((await mode('catalog', agent.id)).enabledSkills.some(row => row.id === skill))
    await command(agent, `/mode pin ${skill}`)
    await turn(agent, 'pin-one')
    await turn(agent, 'pin-two')
    await applySelection([], revision)
    await turn(agent, 'pin-drift')
    const drift = await status(agent)
    const denied = await command(agent, `/mode pin ${skill}`, 'error')
    tap('drift', { warnings: drift.warnings, rejected: /enable it in Capabilities first/i.test(denied) })
    await command(agent, '/mode off')

    const startModel = agent.session.seq
    await save(agent, 'profile', def('routed', { model: { chain: [{ provider: 'absent-it-provider', model: 'absent' }, { provider: 'mock', model: 'mock-2' }] } }))
    await command(agent, '/mode routed')
    const global = ctx.agentDefaultModel.currentSelection().model
    const other = await fresh()
    await turn(agent, 'model')
    await command(agent, '/mode off')
    const restored = agent.model.current()?.model
    await command(agent, '/mode routed')
    agent.model.select({ provider: 'mock', model: 'mock-3' })
    await command(agent, '/mode off')
    tap('models', { global, fresh: other.model.current()?.model, restored, manual: agent.model.current()?.model,
      native: agent.session.snapshotEvents(startModel).filter(event => event.type === 'model/selection').map(event => event.data.model) })

    await save(agent, 'project', def('loosen', { permissionPreset: 'danger-full-access' }))
    await save(agent, 'project', def('tighten', { permissionPreset: 'read-only' }))
    const permission = () => ctx.permissionPresets.current(agent.session)
    const initial = permission()
    await command(agent, '/mode loosen')
    const { warnings } = await status(agent)
    const after = permission()
    await command(agent, '/mode tighten')
    tap('permission', { before: initial, warnings, after, tightened: permission() })

    await command(agent, '/mode review')
    await turn(agent, 'fork-source')
    const forkId = (await rpc('session/fork', { request: { sessionId: agent.id } })).sessionId
    const fork = await live(forkId)
    tap('fork', { active: (await status(fork)).active?.id, inherited: fork.session.inheritedEventCount > 0 })
    await turn(fork, 'fork')
    writeFileSync(seedPath(), agent.id)
  }

  async function cold() {
    const id = readFileSync(seedPath(), 'utf8')
    assert.equal(ctx.agents.get(id), undefined, 'Source must start cold in a new CLI process')
    const lease = await ctx.sessionQuery.observeSession(id)
    try {
      const commands = lease.events.filter(event => event.type === 'command/run' && event.data.name === 'mode')
      tap('replay', { active: lease.projections?.values?.weirMode?.active?.id, prepared: lease.source === 'prepared',
        nativeOnly: commands.length >= 10 && lease.events.every(event => !event.ignorable && !event.type.startsWith('weir/')) })
    } finally { lease[Symbol.dispose]() }
    await turn(await live(id), 'cold')
  }

  ctx.tools.register({ name: 'modes_control', description: 'Drive the isolated Custom Modes integration sessions.', parameters, output: textOutput('MODES_CONTROL_FINISHED'),
    async execute() {
      try {
        if (process.env.WEIR_IT_MODES_PHASE === 'cold') await cold()
        else await seed()
        tap('complete')
      } catch (error) { tap('error', { message: String(error.stack ?? error) }) }
      return {}
    },
  })
}
