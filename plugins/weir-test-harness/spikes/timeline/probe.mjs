// One-shot headless is only an outer owner. Its control tool keeps the process
// alive while an independent root runs to idle and through delayed followups.
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { textChunks, toolCallChunks } from '../../src/mock-kit.js'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'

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
  let agent, started = false
  const requests = []
  async function* stream(options) {
    if (options.purpose === 'session-title') return yield* textChunks('Fixture')
    if (options.tools?.some(tool => tool.deferLoading !== true && tool.parameters?.type !== 'object')) throw Error('Invalid tool schema')
    if (options.sessionId !== agent?.id) {
      if (started) return yield* textChunks('OWNER_DONE')
      started = true
      return yield* toolCallChunks('run_timeline_probe', {})
    }
    requests.push({ tools: options.tools.map(tool => tool.name).sort() })
    yield* textChunks('Finished.')
  }
  const retryPolicy = { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 }
  const info = (provider, id) => ({ provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 128000 } })
  ctx.llm.registerAdapter(['mock'], {
    providerInfo: id => ({ id, name: 'Mock LLM' }), providerRetryPolicy: () => retryPolicy, imageRequestPricing: () => undefined,
    listModels: async provider => [info(provider, 'mock-1')], resolveModel: async (provider, model) => info(provider, model),
    prepareCall: async (provider, model) => ({ config: { provider, model }, retryPolicy, adapterDefaults: {}, model: info(provider, model), stream }), stream,
  })
  ctx.tools.register({ name: 'run_timeline_probe', description: 'Run the isolated task probe.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Finished.' }] },
    async execute() {
      const registry = ctx.agentPresets
      const handle = await ctx.agents.create({ sessionId: randomUUID(), agentOptions: { provider: 'mock', model: 'mock-1' },
        meta: { cwd: process.cwd(), ...(!mirror && { agentPreset: preset }) },
        ...(!mirror && { setup: scope => registry.mount(scope, preset).then(() => undefined) }),
      })
      agent = handle.agent
      try {
        agent.followup(userTextMessage('Exercise the current task.', 'user'))
        await agent.whenIdle()
        const turns = agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data.reason.kind)
        const row = { started: ctx.get('profileContext').startedBundles, versions: versions(ctx), composed: registry.composedPreset(agent.ctx) ?? null,
          selected: registry.presetForSession(agent.session) ?? null, host: ctx.tools.getAll().map(tool => tool.name).sort(), requests, turns }
        writeFileSync(process.env.TIMELINE_TRACE, JSON.stringify(row))
        return {}
      } catch (e) { console.error(e); throw e } finally { await handle.dispose() }
    },
  })
}
