import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { userTextMessage } from '../../../weir-harness/src/shared/user-message.js'
import { textOf } from '../message-text.js'

export const name = 'weir-it-delegate-contracts'
export const inject = ['agentPresets', 'agents', 'jobs', 'tools']

export function apply(ctx) {
  const registry = ctx.agentPresets
  const tap = row => appendFileSync(process.env.WEIR_IT_TRACE, JSON.stringify(row) + '\n')
  ctx.on('agent/created', ({ agent }) => {
    const { parentSession, delegationDepth } = agent.session.header
    if (delegationDepth) tap({ kind: 'child', session: agent.id, parentSession, delegationDepth })
  })
  ctx.on('session/event', ({ id: session, header }, { type, data }) => {
    if (type === 'assistant/message' && header.delegationDepth) tap({ kind: 'reply', session, text: textOf(data.message) })
    if (type === 'tool/call' && data.name === 'delegate') tap({ kind: type, session, callId: data.callId, args: JSON.parse(data.arguments) })
    if (type === 'tool/result') tap({ kind: type, session, callId: data.message.toolCallId, text: textOf(data.message), error: !!data.message.isError })
  })
  async function exercise(cwd, preset, subject) {
    const session = randomUUID()
    const handle = await ctx.agents.create({ sessionId: session, meta: { cwd, agentPreset: preset },
      agentOptions: { provider: 'mock', model: 'mock-1' },
      setup: agentCtx => registry.mount(agentCtx, preset).then(() => undefined) })
    const { agent } = handle
    let registered = 0
    const off = ctx.jobs.events.subscribe({ owner: session }, event => { if (event.type === 'registered') registered++ })
    try {
      tap({ kind: 'root', session, subject, preset: registry.composedPreset(agent.ctx), selected: registry.presetForSession(agent.session),
        modules: registry.inspectCompositions(agent.ctx).flatMap(c => c.modules.map(m => m.moduleName)) })
      agent.followup(userTextMessage(`delegate-contracts:${subject}`, 'user'))
      await agent.whenIdle()
      tap({ kind: 'settled', session, registered, jobs: ctx.jobs.list(session).length })
    } finally {
      off()
      await handle.dispose()
    }
  }
  ctx.tools.register({ name: 'run_contracts', description: 'Run isolated preset probes.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Finished' }] },
    async execute(_args, exec) {
      const cwd = exec.agent.session.header.cwd
      const unregister = await registry.register({ id: 'qa-foreign', plugins: [{ name: '@deepseek-ai/dsh-tool-skill' }] })
      try {
        for (const preset of ['weir', 'weir-creative']) {
          for (const subject of ['single', 'conflict', 'invalid', 'partial']) await exercise(cwd, preset, subject)
        }
        await exercise(cwd, 'qa-foreign', 'control')
        return {}
      } finally { await unregister() }
    },
  })
}
