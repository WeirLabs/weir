import { isDelegatedChild } from '../shared/child-scope.js'
import { userTextMessage } from '../shared/user-message.js'
import { TASTE_SECTION_NAME, TASTE_SECTION_ORDER, TASTE_VARIABLE_NAME } from './injection/prompt.js'
import { createTasteTools, createRememberCommand } from './injection/tools.js'
import { applyTasteAutoAnswerHook } from './auto-answer/hook.js'
import { includeConditionalTools } from '../shared/conditional-tools.js'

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
  includeConditionalTools(ctx, createTasteTools(broker), (agent, toolName) =>
    !isDelegatedChild({ agent }) &&
    agent?.session?.header?.origin !== 'subagent' &&
    (toolName === 'taste_remember' ? Boolean(broker()) : broker()?.config().tasteLearningEnabled === true))
  ctx.get?.('commands')?.register(createRememberCommand(broker))
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    const session = agent?.session
    if (!session || isDelegatedChild({ agent }) || session.header?.origin === 'subagent' ||
        decision.kind !== 'enter' || signal?.aborted) return decision
    const taste = broker()
    const delta = taste?.peekSessionTasteDelta?.(session)
    if (!delta) return decision
    const message = userTextMessage(delta.text, 'weir-taste-delta')
    taste.commitSessionTasteDelta(session, delta.nextDelivered)
    return { ...decision, messages: [...decision.messages, message] }
  })
  ctx.on('session/event', (session, event) => {
    if ((session?.header?.delegationDepth ?? 0) < 1 && session?.header?.origin !== 'subagent') {
      const taste = broker()
      if (event.type === 'compaction/end' && !Object.hasOwn(event.data ?? {}, 'error')) taste?.resetSessionBaseline?.(session)
      taste?.observeSessionEvent?.(session, event)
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
