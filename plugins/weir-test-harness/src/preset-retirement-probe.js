import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { userTextMessage } from '../../weir-harness/src/shared/user-message.js'

export const name = 'weir-it-preset-retirement-probe'
export const inject = ['agents', 'agentPresets', 'tools', 'commands', 'typert', 'sessionProjections']

export function apply(ctx) {
  const registry = ctx.agentPresets
  const tap = data => appendFileSync(process.env.WEIR_IT_TRACE, JSON.stringify({ kind: 'preset-retirement', ...data }) + '\n')
  const assemblies = []
  let subject
  ctx.on('system-prompt/assemble', async (_presentation, context, next) => {
    const result = await next()
    if (subject && context.agent?.id === subject) {
      const names = result.sections.map(section => section.name)
      assemblies.push(names.includes('orchestrator:doctrine') && !names.includes('weir:custom-mode') &&
        !Object.hasOwn(result.variables, 'weir_active_mode'))
    }
    return result
  })

  ctx.tools.register({ name: 'preset_retirement_probe', description: 'Exercise an isolated production preset.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Finished.' }] },
    async execute(_args, exec) {
      const preset = process.env.WEIR_IT_DELEGATION_PRESET
      const cwd = mkdtempSync(join(exec.agent.session.header.cwd, 'preset-retirement-'))
      const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd, agentPreset: preset },
        agentOptions: { provider: 'mock', model: 'mock-1' },
        setup: agentCtx => registry.mount(agentCtx, preset).then(() => undefined) })
      const { agent } = handle
      const { session } = agent
      subject = session.id
      try {
        const capabilities = async args => {
          const { result } = await ctx.commands.execute(agent, `/capabilities ${args}`, [], exec.signal)
          if (result.kind !== 'success') throw new Error(result.text)
          return JSON.parse(result.text)
        }
        const { identity } = (await capabilities('list')).skills.find(row => row.name === 'debugging')
        const { revision } = await capabilities('receipt')
        const receipt = await capabilities(`apply ${JSON.stringify({ requestId: randomUUID(), expectedRevision: revision, skills: [identity], mcpServers: [] })}`)
        agent.followup(userTextMessage('Verify preset tools.', 'user'))
        await agent.whenIdle()
        const commands = ctx.commands.list(agent).map(item => item.name)
        const { local } = ctx.typert
        const { meta, asOfSeq, values } = ctx.sessionProjections.getProjections(session, ['todos', 'weirMode'])
        const turns = session.snapshotEvents().filter(event => event.type === 'turn/end')
        tap({ sessionId: session.id, preset: registry.composedPreset(agent.ctx), selected: registry.presetForSession(session),
          applied: !!identity && receipt.status === 'applied', completed: turns.length === 1 && turns[0].data.reason.kind === 'completed',
          commands: commands.includes('capabilities') && !commands.includes('mode') && !ctx.commands.find(agent, 'mode'),
          rpc: !!local.get('weirCapabilities/list') && ['catalog', 'status', 'save', 'delete', 'duplicate'].every(method => !local.get(`weirModes/${method}`)),
          services: !!registry.serviceFor(agent, 'weirMcpManager') && !registry.serviceFor(agent, 'weirModes'),
          projections: meta.todos.registered && !meta.todos.error && meta.todos.seq === asOfSeq && asOfSeq === session.seq - 1 && !meta.weirMode?.registered,
          todo: values.todos?.some(item => item.content === 'Verify preset' && item.status === 'completed'),
          assembly: assemblies.length > 0 && assemblies.every(Boolean) })
      } catch (error) { tap({ error: String(error) }) }
      finally { await handle.dispose() }
      return {}
    },
  })
}
