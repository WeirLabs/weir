// One-shot headless is only an outer owner. Its control tool keeps the process
// alive while an independent root runs to idle and through delayed followups.
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { textChunks, toolCallChunks } from '../../src/mock-kit.js'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'

import { scripts, jointScripts, isRetry, todo, done, pull } from './script.mjs'
import { observeJoint, assignment } from './joint.mjs'
import { setTimeout as wait } from 'node:timers/promises'

import { dispatch, dispatchCases } from './dispatch.mjs'
import { textOf } from '../../src/message-text.js'
import { exerciseControls } from './controls.mjs'

import { retryProbe, message } from './retry.mjs'

export const name = 'timeline-it'
export const inject = ['agentPresets', 'agents', 'tools', 'llm']
const preset = process.env.TIMELINE_PRESET
const mirror = preset === 'mirror'
function versions(ctx) {
  const cli = createRequire(ctx.get('profileContext').installAnchor).resolve('@deepseek-ai/dsh/package.json')
  const resolve = createRequire(cli).resolve
  const read = path => {
    const { name, version } = JSON.parse(readFileSync(path, 'utf8'))
    const portable = path.replaceAll('\\', '/')
    const origin = portable.includes('/app.asar/') ? `app.asar/${portable.split('/app.asar/').at(-1)}` :
      `node_modules/${portable.split('/node_modules/').at(-1)}`
    return { name, version, origin }
  }
  try { return [read(cli), read(resolve('@deepseek-ai/dsh-timeline/package.json'))] }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.startsWith("Cannot find module '@deepseek-ai/dsh-timeline/package.json'")) throw error
    return [read(cli), { name: '@deepseek-ai/dsh-timeline', absent: error.code }]
  }
}

export function apply(ctx) {
  let agent, retry, owner, started = false
  const test = process.env.TIMELINE_CASE
  const dispatching = dispatchCases.includes(test)
  const script = dispatching ? [] : [...(scripts[test] ?? jointScripts[test])]
  const resumeSessionId = process.env.TIMELINE_RESUME
  const joint = process.env.TIMELINE_JOINT === '1'
  const reports = [], requests = [], results = [], inbox = []
  const cut = () => ctx.get('sessionProjections').getProjections(agent.session, ['todos', 'timeline', 'plan'])
  const probe = joint && observeJoint(ctx, test, () => agent, cut, requests, inbox)
  const enqueue = actions => { script.length = requests.length; script.push(...actions) }
  const decide = (options, index) => {
    const action = script[index]
    if (action === 'delegate') return assignment(test, cut().values.timeline.activeTreeId)
    if (index < script.length) return action
    if (test === 'absent' && index === 2) return todo('completed')
    if (test === 'replace' && index === 5) return done
    if (joint && test === 'tree429' && index === 3) return done
    if (test === 'handoff' && options.messages.some(m => m.source?.kind === 'compact-checkpoint') && !results.some(r => r.args.tasks?.[0].status === 'done')) return done
    if (test === 'background') {
      if (index === 4) return ['job_output', { job_id: results[2]?.value?.jobs[0].job_id }]
      if (index === 5) return pull
      if (index === 6) return done
    }
    if (['foreground', 'continuable'].includes(test)) {
      if (index === (test === 'foreground' ? 3 : 4)) return pull
      if (index === (test === 'foreground' ? 4 : 5)) return done
    }
  }
  ctx.on('tools/result', (exec, result) => {
    if (exec.agent !== agent) return
    results.push({ ...(dispatching && exec.name === 'delegate' && { effects: probe.effects() }), id: exec.callId, root: exec.rootCallId, name: exec.name, args: exec.arguments, error: result.isError,
      value: result.value, failure: result.error, cut: cut(), ...(joint && { session: agent.id, cursor: agent.session.seq - 1 }) })
  })
  ctx.on('agent/inbox/inserted', payload => {
    if (payload.agent !== agent) return
    const { nextStep, nextTurn } = agent.inbox
    const present = queue => queue.some(m => m.id === payload.message.id)
    const target = present(nextStep) ? 'nextStep' : present(nextTurn) ? 'nextTurn' : 'unknown'
    inbox.push(isRetry(test) ? message(payload.message) : { ...message(payload.message), target, ...(joint && { session: agent.id }) })
  })
  async function* stream(options) {
    if (options.purpose === 'session-title') return yield* textChunks('Fixture')
    if (options.tools?.some(tool => tool.deferLoading !== true && tool.parameters?.type !== 'object')) throw Error('Invalid tool schema')
    if (joint && agent && options.sessionId !== agent.id && options.sessionId !== owner) return yield* probe.child(options)
    if (joint && agent && (options.purpose || !options.tools?.length)) {
      reports.push({ purpose: options.purpose ?? null, tools: options.tools?.length ?? 0 })
      if (test === 'pauseCompact' && options.purpose === 'compaction') {
        const target = { kind: 'tree', tree: cut().values.timeline.activeTreeId }
        await ctx.get('timeline').edit({ sessionId: agent.id, action: 'control', intent: 'pause', target,
          text: 'Pause before handoff', id: 'note-0000000000000008' })
      }
      return yield* textChunks('SUMMARY: checkpoint remains active.')
    }
    if (options.sessionId !== agent?.id) {
      if (started) return yield* textChunks('OWNER_DONE')
      started = true
      owner = options.sessionId
      return yield* toolCallChunks('run_timeline_probe', {})
    }
    if (test === 'report' && (options.purpose || !options.tools?.length)) {
      reports.push({ purpose: options.purpose ?? null, tools: options.tools?.length ?? 0 })
      return yield* textChunks('Malformed interval report.')
    }
    const index = requests.length
    if (test === 'report' && index === 2) await wait(63_000)
    const filter = tool => test === 'mount' || /^(todo_write|timeline_.*|stop_continuation)$/.test(tool.name)
    const action = decide(options, index)
    const tool = options.messages.findLast(m => m.role === 'tool')
    const delivery = dispatching && options.messages.flatMap(m => textOf(m).split('\n'))
      .filter(line => line.startsWith('{"tree":') && line.includes('"child":')).map(line => JSON.parse(line))
    requests.push({ ...(dispatching && { delivery }),
      ...(dispatching && tool && tool.toolCallId === results.at(-1)?.id && { visible: { id: tool.toolCallId, text: textOf(tool) } }),
      users: options.messages.filter(m => m.role === 'user' && inbox.some(i => i.id === m.id)).map(message), tools: options.tools.filter(filter).map(tool => tool.name).sort(),
      scoped: ctx.tools.getAll(agent).filter(filter).map(tool => tool.name).sort(),
      ...(joint && { session: agent.id, task: probe.status(), purpose: options.purpose ?? 'main',
        before: cut(), checkpoint: options.messages.filter(m => m.source?.kind === 'compact-checkpoint').map(m => m.id),
        emitted: Array.isArray(action) ? ['tool-call'] : action ? [] : ['text'],
        emittedNames: Array.isArray(action) ? [action[0]] : action ? [] : ['text'],
        lastTool: options.messages.filter(m => m.role === 'tool').at(-1)?.name ?? null }) })
    if (test === 'switch' && index === 1) {
      const row = [...ctx.get('loader').entries()].find(e => e.options.name === '@deepseek-ai/dsh-timeline')
      await row.update({ config: { allowTodo: false } })
    }
    if (action === '503') { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER_ERROR', status: 503, message: 'Server error' } } }; return }
    if (action === '429') { yield retry.fail(); return }
    if (!action) return yield* textChunks('Finished.')
    const id = action[2] ?? (resumeSessionId ? 'restore-' : 'fixture-') + index
    for (const chunk of toolCallChunks(...action)) {
      if (chunk.type === 'tool-call-delta') chunk.id = id
      if (chunk.block?.type === 'tool-call') chunk.block.id = id
      yield chunk
    }
  }
  const retryPolicy = { mode: 'normal', maxRetries: test === 'native' ? 1 : 0, retryableCodes: ['RATE_LIMIT'], initialDelayMs: 40, maxDelayMs: 40, jitterRatio: 0 }
  const info = (provider, id) => ({ provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 128000 } })
  ctx.llm.registerAdapter(['mock'], {
    providerInfo: id => ({ id, name: 'Mock LLM' }), providerRetryPolicy: () => retryPolicy, imageRequestPricing: () => undefined,
    listModels: async provider => [info(provider, 'mock-1')], resolveModel: async (provider, model) => info(provider, model),
    prepareCall: async (provider, model) => ({ config: { provider, model }, retryPolicy, adapterDefaults: {}, model: info(provider, model), stream }), stream,
  })
  ctx.tools.register({ name: 'run_timeline_probe', description: 'Run the isolated task probe.', timeoutMs: 95000,
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Finished.' }] },
    async execute() {
      const registry = ctx.agentPresets
      const options = { agentOptions: { provider: 'mock', model: 'mock-1' },
        ...(!mirror && { setup: scope => registry.mount(scope, preset).then(() => undefined) }) }
      let handle = resumeSessionId ? await ctx.agents.resume({ resumeSessionId, ...options }) :
        await ctx.agents.create({ sessionId: randomUUID(), ...options, meta: { cwd: process.cwd(), ...(!mirror && { agentPreset: preset }) } })
      agent = handle.agent
      try {
        let steps, timing
        let selection
        if (test === 'selection') {
          selection = { node: process.version, composed: registry.composedPreset(agent.ctx), selected: registry.presetForSession(agent.session) }
          if (process.env.TIMELINE_SELECT) selection.committed = await registry.select(agent, process.env.TIMELINE_SELECT)
        }
        const restore = async () => {
          const resumeSessionId = agent.id
          await handle.dispose()
          handle = await ctx.agents.resume({ resumeSessionId, ...options })
          agent = handle.agent
          return agent
        }
        if (isRetry(test)) retry = retryProbe(ctx, agent, test, requests, cut, restore)
        if (dispatching) {
          steps = await dispatch(test, { ctx, agent, cut, requests, results, inbox, enqueue })
        } else if (test === 'controls') {
          steps = await exerciseControls({ ctx, agent, cut, requests, results, inbox,
            restore, enqueue })
        } else if (resumeSessionId) {
          await probe.restore(enqueue, fork => { agent = fork })
        } else {
          agent.followup(userTextMessage('Exercise the current task.', 'user'))
          await agent.whenIdle()
        }
        if (retry) timing = await retry.settle()
        if (joint) await probe.settle()
        const idle = Date.now()
        const before = { requests: requests.length, inbox: inbox.length }
        await wait(joint ? (process.env.NOTIFY_LOG ? 1450 : 520) : 220)
        if (timing) timing.quiet = { requests: requests.length - before.requests, inbox: inbox.length - before.inbox }
        const turns = agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data.reason.kind)
        const row = { started: ctx.get('profileContext').startedBundles, versions: versions(ctx), composed: registry.composedPreset(agent.ctx) ?? null,
          selected: registry.presetForSession(agent.session) ?? null, host: ctx.tools.getAll().map(tool => tool.name).sort(), requests, turns, steps, retry: timing, quietMs: Date.now() - idle, reports, results, inbox, final: cut() }
        if (selection) row.selection = selection
        if (joint) Object.assign(row, probe.finish(), { quiet: { before, after: { requests: requests.length, inbox: inbox.length } } })
        writeFileSync(process.env.TIMELINE_TRACE, JSON.stringify(row))
        return {}
      } catch (e) { console.error(e); throw e } finally { await handle.dispose() }
    },
  })
}
