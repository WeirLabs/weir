// Observe the real pre-step waterfall and committed append feed, without
// supplying compaction data or waking the agent. In the negative control only,
// remove the card just before admission, leaving native compaction intact.
import { textOf } from '../message-text.js'
import { isHandoff } from './context-handoff-case.mjs'

export function installHandoffProbe(ctx, tap) {
  if (!process.env.WEIR_IT_HANDOFF) return
  const withhold = process.env.WEIR_IT_WITHHOLD_HANDOFF === '1'
  ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    const beforeSeq = agent.session.seq
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const cards = decision.messages.filter(isHandoff)
    if (cards.length > 0) {
      tap({ kind: 'handoff-pre-step', session: agent.id, turn, step, beforeSeq, messageIds: cards.map(m => m.id) })
      if (withhold) return { ...decision, messages: decision.messages.filter(m => !isHandoff(m)) }
    }
    return decision
  }, { prepend: true })

  ctx.on('session/event', (session, event) => {
    const { type, seq, data } = event
    let details
    switch (type) {
      case 'compaction/start':
      case 'compaction/summary':
      case 'compaction/end':
        details = { data }
        if (type === 'compaction/end') {
          details.projectedTodos = ctx.get('sessionProjections').snapshot(session, ['todos']).values.todos
        }
        break
      case 'turn/start':
      case 'step/start':
        details = { turn: data.turn, step: data.step }
        break
      case 'turn/end':
        details = { turn: data.turn, reason: data.reason?.kind }
        break
      case 'user/message':
        details = { messageId: data.id, source: data.source?.kind, compactionId: data.source?.compactionId,
          sourceCommandId: data.source?.sourceCommandId, surfaceOp: event.surfaceOp, sourceEventSeqs: event.sourceEventSeqs,
          text: isHandoff(data) || data.source?.kind === 'compact-checkpoint' ? textOf(data) : undefined }
        break
      case 'tool/call':
        details = { turn: data.turn, step: data.step, callId: data.callId, name: data.name, arguments: data.arguments }
        break
      case 'tool/result':
        details = { turn: data.turn, step: data.step, callId: data.message.toolCallId, isError: data.message.isError === true, text: textOf(data.message) }
        break
    }
    // Record every envelope including unknown types, but not unrelated payloads.
    tap({ kind: 'handoff-session-event', session: session.id, type, seq, ...details })
  })
}
