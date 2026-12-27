// Opt-in test-only preset identity for children created by the one-shot CLI.
// RC1 records a mounted preset when the parent enters `running`, which makes
// --session-id reject it. Bind only at delegation, after that transition, so
// DSH still records the real inherited preset in the child's creation header.
import { lifecycleFeedRegistry } from '../../weir-harness/src/capabilities/lifecycle-feed.js'

export const capabilities = [{ id: 'capabilities', name: 'cordis:group', group: true,
  isolate: { weirMcpGate: true, weirMcpManager: true }, config: [
    { id: 'weir-skill-selection', name: 'weir-test-harness/skill-selection', config: { readPresetId: 'weir' } },
    { id: 'weir-mcp-manager', name: 'weir-harness/mcp-manager' },
  ] }]

// The headless root predates this preset. Adopt only this actual Agent and
// await the real profile selection rather than supplying synthetic authority.
export async function prepareRoot(registry, agent) {
  const lifecycle = lifecycleFeedRegistry.lifecycleFor(registry.serviceFor(agent, 'weirMcpManager'))
  if (!lifecycle) throw new Error('Missing test preset lifecycle')
  if (!lifecycle.owns(agent)) lifecycle.agentCreated({ agent })
  await lifecycle.ready(agent.id)
  const feed = lifecycleFeedRegistry.selectionFor(agent, registry.serviceFor(agent, 'weirMcpManager'))
  await feed.provider.list({ scope: agent, cwd: agent.session.header.cwd })
  if (lifecycle.snapshotFor(agent.id, agent)?.state !== 'ready') throw new Error('Missing test root selection')
}
export const name = 'weir-it-cold-resume-preset-probe'
export const inject = ['agentPresets']
export async function apply(ctx) {
  const preset = process.env.WEIR_IT_COLD_RESUME_PRESET
  if (!preset) return
  const foreign = preset === 'it-foreign'
  const unregister = await ctx.agentPresets.register({ id: preset, plugins: foreign ? [] : capabilities })
  ctx.on('dispose', unregister)
  ctx.on('tools/execute', async ({ name, agent }, next) => {
    if (['delegate', 'resume_agent', 'send_message', ...(foreign ? ['subagent'] : [])].includes(name) && agent && (agent.session.header.delegationDepth ?? 0) === 0) {
      if (!ctx.agentPresets.composedPreset(agent.ctx)) await ctx.agentPresets.mount(agent.ctx, preset)
      if (!foreign) await prepareRoot(ctx.agentPresets, agent)
    }
    return next()
  }, { prepend: true })
}
