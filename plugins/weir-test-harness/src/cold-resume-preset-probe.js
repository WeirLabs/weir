// Opt-in test-only preset identity for children created by the one-shot CLI.
// RC1 records a mounted preset when the parent enters `running`, which makes
// --session-id reject it. Bind only at delegation, after that transition, so
// DSH still records the real inherited preset in the child's creation header.
export const name = 'weir-it-cold-resume-preset-probe'
export const inject = ['agentPresets']
export async function apply(ctx) {
  const preset = process.env.WEIR_IT_COLD_RESUME_PRESET
  if (!preset) return
  const unregister = await ctx.agentPresets.register({ id: preset, plugins: [] })
  ctx.on('dispose', unregister)
  ctx.on('tools/execute', async ({ name, agent }, next) => {
    if (name === 'delegate' && agent && (agent.session.header.delegationDepth ?? 0) === 0) {
      await ctx.agentPresets.mount(agent.ctx, preset)
    }
    return next()
  })
}
