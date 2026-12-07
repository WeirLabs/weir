import { createSkillConsumerView } from '../capabilities/consumer-view.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { skillOptions } from './coordination.js'
import { modeBadge } from './schema.js'

const VARIABLE = 'weir_active_mode'
export const MODE_SECTION = 'weir:custom-mode'

const nonEmpty = value => typeof value === 'string' ? value.trim() || undefined : undefined
function displayFields(row) {
  const icon = nonEmpty(row.icon) ?? nonEmpty(row.metadata?.icon)
  const color = nonEmpty(row.color) ?? nonEmpty(row.metadata?.color)
  return { ...(icon && { icon }), ...(color && { color }) }
}

export function createModeSkills({ providerFor }) {
  async function eligible(agent, id, signal) {
    const provider = providerFor(agent)
    if (!provider) return []
    const options = { ...skillOptions(agent), signal }
    const observed = await (provider.fresh?.(options) ?? provider.list(options))
    if (observed?.complete !== true) return []
    const candidates = observed.candidates.filter(row => row.selected === true && (id === undefined || row.name === id))
    const view = createSkillConsumerView({ provider: { list: async () => ({ ...observed, candidates }) } })
    const verdicts = await view.conclusions(options, candidates.map(row => row.name), 'user')
    signal?.throwIfAborted()
    return candidates.filter(row => verdicts.get(row.name)?.invocable === true)
  }
  return {
    async list(agent) {
      try { return (await eligible(agent)).map(row => modeBadge({ kind: 'skill', id: row.name, name: row.name, description: row.description, scope: undefined, ...displayFields(row) })) }
      catch { return [] }
    },
    async load(agent, id, signal) {
      try {
        const [row] = await eligible(agent, id, signal)
        if (!row) return null
        const skill = await providerFor(agent)?.get(row, { ...skillOptions(agent), signal })
        signal?.throwIfAborted()
        if (skill?.name !== id || typeof skill.content !== 'string' || skill.invocation?.userInvocable !== true) return null
        return { id, name: id, description: skill.description, instructions: skill.content, ...displayFields(skill) }
      } catch (cause) {
        signal?.throwIfAborted()
        return null
      }
    },
  }
}

export function registerModePrompt(ctx, runtime, skills) {
  ctx.systemPrompt.section({ name: MODE_SECTION, order: 640, text: `{{${VARIABLE}}}` })
  ctx.systemPrompt.variable(VARIABLE, context => {
    if (!context.agent || isDelegatedChild(context)) return ''
    const policy = runtime.policyFor(context.agent)
    return policy?.kind === 'file' ? policy.instructions : ''
  })
  // Variable callbacks are synchronous. Resolve Sticky Skill bodies in the
  // same assembly's presentation waterfall, never from a previous step cache.
  ctx.on('system-prompt/assemble', async (_presentation, context, next) => {
    const assembled = await next()
    const agent = context.agent
    if (!agent || isDelegatedChild(context) || !assembled.sections.some(section => section.name === MODE_SECTION)) return assembled
    const policy = runtime.policyFor(agent)
    if (policy?.kind !== 'skill') return assembled
    const skill = await skills.load(agent, policy.id, context.signal)
    if (runtime.policyFor(agent) !== policy) return assembled
    runtime.setDrift(agent, skill ? null : runtime.skillWarning(policy))
    return skill ? { ...assembled, variables: { ...assembled.variables, [VARIABLE]: skill.instructions } } : assembled
  })
}
