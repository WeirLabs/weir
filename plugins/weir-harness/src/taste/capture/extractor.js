import { EXTRACT_CONTRACT_VERSION, EXTRACT_MAX_ACTIONS, EXTRACT_SYSTEM } from './contract.js'
import { extractJsonObject } from '../json.js'
import { streamTasteSidecar } from '../sidecar.js'
import { redactLocalPaths } from '../store/contracts.js'

export { isDegenerateCounterfactual, matchesSuppression } from './similarity.js'
export const CAPTURE_TRIGGER_KINDS = Object.freeze(['user_interrupt_correction', 'explicit_preference', 'debate_settlement', 'question_answer', 'grace_card_override'])
export const CAPTURE_OUTCOMES = Object.freeze(['success', 'noop', 'invalid', 'truncated', 'unavailable', 'timeout', 'aborted', 'model_error', 'store_error'])

const countActions = () => ({ created: 0, reinforced: 0, refined: 0, docSuggested: 0, filtered: 0 })

export async function runExtraction({ llm, route, timeoutMs, signal, broker, sessionId, workspaceKey, session,
  triggerKind, strength, windowText, keywords, seqStart, seqEnd, excerpt, citedEntryIds, watermark = null }) {
  const counts = countActions()
  const settled = outcome => {
    const record = { action: 'extract', triggerKind, outcome, ...counts }
    broker.auditCapture(record, { sessionId, workspaceKey })
    return record
  }
  const cancelled = () => signal?.aborted || broker.config().tasteLearningEnabled !== true
  if (cancelled()) return null
  if (route?.kind === 'unavailable' || !route?.provider || !route?.model || !llm?.stream) return settled('unavailable')
  const current = () => broker.agents?.get?.(sessionId)?.session ?? session
  const initial = current()
  const target = initial ? await broker.workspaces.resolve(initial) : await broker.workspaces.targetForId(sessionId, workspaceKey)
  if (cancelled()) return null
  if (!target && workspaceKey) return settled('unavailable')
  const isCurrent = () => !cancelled() && current() === initial && (initial ? broker.current(initial, target) : broker.workspaces.current(target))
  const data = await broker.captureContext({ target, keywords: keywords ?? '', citedEntryIds: citedEntryIds ?? [] }, { signal, isCurrent })
  const { ownerId, existing, suppressions } = data
  const workspace = broker.workspaceFor(target)
  if (!isCurrent() || (workspace?.ownerId ?? null) !== ownerId || (target && broker.matching.uncertain(target))) return settled('unavailable')
  const pack = { system: EXTRACT_SYSTEM, messages: [{ role: 'user', content: JSON.stringify({ contract: EXTRACT_CONTRACT_VERSION,
    triggerKind, strength, workspaceAvailable: Boolean(workspace), dialogue: redactLocalPaths(windowText),
    highlight: excerpt ? redactLocalPaths(excerpt).slice(0, 600) : undefined,
    existing, suppressions,
  }) }] }
  const result = await streamTasteSidecar({ llm, route, pack, maxOutputTokens: 1800, timeoutMs, signal })
  if (cancelled()) return null
  if (result.finishReason !== 'stop') {
    return settled(({ 'max-tokens': 'truncated', route_unavailable: 'unavailable', aborted: 'aborted', timeout: 'timeout' })[result.finishReason] ?? 'model_error')
  }
  const parsed = extractJsonObject(result.text)
  if (parsed.status !== 'parsed') return settled(parsed.status === 'truncated' ? 'truncated' : 'invalid')
  const { actions } = parsed.value
  if (Object.keys(parsed.value).length !== 1 || !Array.isArray(actions) || actions.length > EXTRACT_MAX_ACTIONS) return settled('invalid')
  const evidence = { sessionId, seqStart, seqEnd, excerpt: redactLocalPaths(excerpt || windowText).replaceAll('\0', '').trim() || triggerKind, triggerKind }
  if (!isCurrent() || (broker.workspaceFor(target)?.ownerId ?? null) !== ownerId) {
    counts.filtered = actions.length
    return settled('noop')
  }
  try {
    const result = await broker.commitCapture({ target, ownerId, actions, evidence, strength, revisions: data.revisions, watermark }, { signal, isCurrent })
    Object.assign(counts, result.counts)
    if (!cancelled()) for (const notice of result.notices) broker.notifications.record(notice)
  } catch { return cancelled() ? null : settled('store_error') }
  const changed = counts.created + counts.reinforced + counts.refined + counts.docSuggested
  return settled(changed ? 'success' : 'noop')
}
