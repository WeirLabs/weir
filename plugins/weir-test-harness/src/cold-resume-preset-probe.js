// Opt-in test-only preset identity for children created by the one-shot CLI.
// Mount (not select) the parent's empty preset so its log remains adoptable by
// headless. DSH itself records the child's real creating preset in its header.
export const name = 'weir-it-cold-resume-preset-probe'
export const inject = ['agentPresets']
export async function apply(ctx) {
  const preset = process.env.WEIR_IT_COLD_RESUME_PRESET
  if (!preset) return
  const unregister = await ctx.agentPresets.register({ id: preset, plugins: [] })
  ctx.on('dispose', unregister)
  ctx.on('agent/created', async ({ agent }) => {
    if ((agent.session.header.delegationDepth ?? 0) === 0) await ctx.agentPresets.mount(agent.ctx, preset)
  })
}
