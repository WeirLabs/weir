import { isDelegatedChild } from '../../shared/child-scope.js'
import { abortGrace } from './grace-card.js'
import { isSafetyExcluded } from './safety.js'

const questionShape = ({ id, question, header, options, multiSelect, multi_select }) => [id, question, header,
  options?.map(({ label, description }) => [label, description]), (multiSelect ?? multi_select) === true]

export function questionCallId(request) {
  if (request.wait?.callId) return request.wait.callId
  // The legacy native tool does not include wait.callId. Correlate against the
  // live step only, and leave ambiguous or direct Host asks to the next answerer.
  if (request.questions.some(item => item.intent || item.detail !== undefined)) return undefined
  const session = request.agent.session
  const events = session.snapshotEvents?.(Math.max(0, (session.seq ?? 0) - 256)) ?? []
  const signature = JSON.stringify(request.questions.map(questionShape))
  const resolved = new Set()
  let match
  for (let i = events.length - 1; i >= 0; i--) {
    const { type, data } = events[i]
    if (type === 'step/start' || type === 'step/end' || type === 'turn/end' || type === 'turn/start') break
    if (type === 'tool/result') resolved.add(data?.message?.toolCallId)
    if (type !== 'tool/call' || data?.name !== 'ask_user_question' || !data.callId || resolved.has(data.callId)) continue
    let input
    try { input = JSON.parse(data.arguments) } catch { continue }
    if (!Array.isArray(input?.questions) || input.questions.some(item => !item) ||
      JSON.stringify(input.questions.map(questionShape)) !== signature) continue
    if (match) return undefined
    match = data.callId
  }
  return match
}

async function tryAutoAnswer(getBroker, request) {
  const { agent, questions, signal } = request
  const session = agent?.session
  const rootSessionId = session?.id ?? session?.header?.id ?? agent?.id
  if (!session || !rootSessionId || isDelegatedChild({ agent }) || session.header?.origin === 'subagent') return null
  const broker = getBroker()
  if (!broker || (await broker.sessionAutoAnswer({ rootSessionId })).enabled !== true) return null
  const safety = isSafetyExcluded(request)
  if (safety.excluded) {
    broker.auditAutoAnswer({ action: 'bypass', reason: safety.reason, rootSessionId }, session)
    return null
  }
  const callId = questionCallId(request)
  if (!callId) return null
  if (signal?.aborted) throw abortGrace(signal)
  const proposal = await broker.handleQuestionHook({ agent, request, signal })
  if (signal?.aborted) throw abortGrace(signal)
  if (proposal?.outcome !== 'propose') return null
  const { tasteGraceMinMs, tasteGraceMaxMs } = broker.config()
  const { answers: proposedAnswers, rationale, citedEntryIds, citedEntries, workspace } = proposal
  const stillVisible = () => broker.sameEffectiveWorkspace(workspace, session, citedEntryIds)
  return broker.graceCoordinator.startGrace({ agent, rootSessionId, workspaceKey: session.header?.cwd, callId, questions,
    proposedAnswers, rationale, citedEntryIds, citedEntries, signal, minMs: tasteGraceMinMs, maxMs: tasteGraceMaxMs,
    // Recheck the live setting in the create transaction; it could change during inference.
    canApply: stillVisible,
    canStart: () => stillVisible() && (broker.entries.getSessionAutoAnswer(rootSessionId)?.enabled ?? broker.config().tasteAutoAnswerDefault) === true,
  })
}

export function applyTasteAutoAnswerHook(ctx, getBroker) {
  ctx.on('user-questions/request', async (request, next) => {
    let answer
    try { answer = await tryAutoAnswer(getBroker, request) } catch (error) {
      if (request.signal?.aborted || error?.name === 'AbortError') throw abortGrace(request.signal)
    }
    // Do not catch (or rerun) the next answerer when its own request fails.
    return answer ?? next()
  }, { prepend: true })
}
