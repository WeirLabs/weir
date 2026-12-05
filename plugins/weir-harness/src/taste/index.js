import { isDelegatedChild } from '../shared/child-scope.js'
import { TASTE_SECTION_NAME, TASTE_SECTION_ORDER, TASTE_VARIABLE_NAME } from './injection/prompt.js'
import { createTasteTools, createRememberCommand } from './injection/tools.js'
import { applyTasteAutoAnswerHook } from './auto-answer/hook.js'

export const name = 'taste'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx) {
  const broker = () => ctx.get?.('weirTasteBroker')
  applyTasteAutoAnswerHook(ctx, broker)
  ctx.systemPrompt.section({ name: TASTE_SECTION_NAME, order: TASTE_SECTION_ORDER, text: `{{${TASTE_VARIABLE_NAME}}}` })
  ctx.systemPrompt.variable(TASTE_VARIABLE_NAME, context => {
    if (isDelegatedChild(context)) return ''
    try { return broker()?.renderTier1(context) ?? '' } catch {
      ctx.logger?.warn?.('weir taste: core preferences unavailable.')
      return ''
    }
  })
  for (const tool of createTasteTools(broker)) {
    ctx.tools.register(tool, { when: ({ agent }) => !isDelegatedChild({ agent }) &&
      agent?.session?.header?.origin !== 'subagent' &&
      (tool.name === 'taste_remember' ? Boolean(broker()) : broker()?.config().tasteLearningEnabled === true) })
  }
  ctx.get?.('commands')?.register(createRememberCommand(broker))
  ctx.on('session/event', (session, event) => {
    if ((session?.header?.delegationDepth ?? 0) < 1 && session?.header?.origin !== 'subagent') {
      broker()?.observeSessionEvent?.(session, event)
    }
  })
  ctx.on('agent/created', async ({ agent, source }) => {
    const header = agent?.session?.header
    if (source !== 'startup' || !header || header.isSeeded || header.parentSession || header.origin === 'subagent' || isDelegatedChild({ agent })) return
    try { await broker()?.initSessionAutoAnswerDefault(agent.session) } catch {
      ctx.logger?.warn?.('weir taste: could not initialize automatic answers for the session.')
    }
  })
}
