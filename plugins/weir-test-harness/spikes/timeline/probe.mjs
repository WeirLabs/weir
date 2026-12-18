// One-shot headless is only an outer owner. Its control tool keeps the process
// alive while an independent root runs to idle and through delayed followups.
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { textChunks, toolCallChunks } from '../../src/mock-kit.js'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'

import { scripts, isRetry, todo, done } from './script.mjs'
import { setTimeout as wait } from 'node:timers/promises'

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
    return { name, version, origin: path.split('/Contents/Resources/').at(-1) }
  }
  return [read(cli), read(resolve('@deepseek-ai/dsh-timeline/package.json'))]
}

export function apply(ctx) {
  let agent, retry, started = false
  const test = process.env.TIMELINE_CASE
  const script = [...scripts[test]]
  const reports = [], requests = [], results = [], inbox = []
  const cut = () => ctx.get('sessionProjections').getProjections(agent.session, ['todos', 'timeline', 'plan'])
  ctx.on('tools/result', (exec, result) => {
    if (exec.agent !== agent) return
    results.push({ id: exec.callId, root: exec.rootCallId, name: exec.name, args: exec.arguments, error: result.isError,
      value: result.value, failure: result.error, cut: cut() })
  })
  ctx.on('agent/inbox/inserted', payload => {
    if (payload.agent !== agent) return
    const { nextStep, nextTurn } = agent.inbox
    const present = queue => queue.some(m => m.id === payload.message.id)
    const target = present(nextStep) ? 'nextStep' : present(nextTurn) ? 'nextTurn' : 'unknown'
    inbox.push(isRetry(test) ? message(payload.message) : { ...message(payload.message), target })
  })
  async function* stream(options) {
    if (options.purpose === 'session-title') return yield* textChunks('Fixture')
    if (options.tools?.some(tool => tool.deferLoading !== true && tool.parameters?.type !== 'object')) throw Error('Invalid tool schema')
    if (options.sessionId !== agent?.id) {
      if (started) return yield* textChunks('OWNER_DONE')
      started = true
      return yield* toolCallChunks('run_timeline_probe', {})
    }
    if (test === 'report' && (options.purpose || !options.tools?.length)) {
      reports.push({ purpose: options.purpose ?? null, tools: options.tools?.length ?? 0 })
      return yield* textChunks('Malformed interval report.')
    }
    const index = requests.length
    if (test === 'report' && index === 2) await wait(63_000)
    const filter = tool => test === 'mount' || /^(todo_write|timeline_.*|stop_continuation)$/.test(tool.name)
    requests.push({ users: options.messages.filter(m => m.role === 'user' && inbox.some(i => i.id === m.id)).map(message), tools: options.tools.filter(filter).map(tool => tool.name).sort(),
      scoped: ctx.tools.getAll(agent).filter(filter).map(tool => tool.name).sort() })
    if (test === 'switch' && index === 1) {
      const row = [...ctx.get('loader').entries()].find(e => e.options.name === '@deepseek-ai/dsh-timeline')
      await row.update({ config: { allowTodo: false } })
    }
    const action = script[index] ?? (index === script.length + 1 && test === 'absent' ? todo('completed') :
      index === script.length + 1 && test === 'replace' ? done : null)
    if (action === '429') { yield retry.fail(); return }
    if (!action) return yield* textChunks('Finished.')
    const id = action[2] ?? 'fixture-' + index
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
      let handle = await ctx.agents.create({ sessionId: randomUUID(), agentOptions: { provider: 'mock', model: 'mock-1' },
        meta: { cwd: process.cwd(), ...(!mirror && { agentPreset: preset }) },
        ...(!mirror && { setup: scope => registry.mount(scope, preset).then(() => undefined) }),
      })
      agent = handle.agent
      try {
        let steps, timing
        if (isRetry(test)) retry = retryProbe(ctx, agent, test, requests, cut)
        if (test === 'controls') {
          steps = await exerciseControls({ ctx, agent, cut, requests, results, inbox,
            async restore() {
              const resumeSessionId = agent.id
              await handle.dispose()
              handle = await ctx.agents.resume({ resumeSessionId, agentOptions: { provider: 'mock', model: 'mock-1' },
                ...(!mirror && { setup: scope => registry.mount(scope, preset).then(() => undefined) }) })
              agent = handle.agent
              return agent
            },
            enqueue: actions => { script.length = requests.length; script.push(...actions) } })
        } else {
          agent.followup(userTextMessage('Exercise the current task.', 'user'))
          await agent.whenIdle()
        }
        if (retry) timing = await retry.settle()
        const idle = Date.now()
        const before = { requests: requests.length, inbox: inbox.length }
        await wait(220)
        if (timing) timing.quiet = { requests: requests.length - before.requests, inbox: inbox.length - before.inbox }
        const turns = agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data.reason.kind)
        const row = { started: ctx.get('profileContext').startedBundles, versions: versions(ctx), composed: registry.composedPreset(agent.ctx) ?? null,
          selected: registry.presetForSession(agent.session) ?? null, host: ctx.tools.getAll().map(tool => tool.name).sort(), requests, turns, steps, retry: timing, quietMs: Date.now() - idle, reports, results, inbox, final: cut() }
        writeFileSync(process.env.TIMELINE_TRACE, JSON.stringify(row))
        return {}
      } catch (e) { console.error(e); throw e } finally { await handle.dispose() }
    },
  })
}
