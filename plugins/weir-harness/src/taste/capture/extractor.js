import { EXTRACT_CONTRACT_VERSION, EXTRACT_MAX_ACTIONS, EXTRACT_SYSTEM, parseExtractionAction } from './contract.js'
import { extractJsonObject } from '../json.js'
import { createRuntimeTasteView } from '../runtime-visibility.js'
import { streamTasteSidecar } from '../sidecar.js'
import { normalizeTasteText, redactLocalPaths, TasteContractError } from '../store/contracts.js'
import { counterfactualText, tasteFingerprint } from '../store/entries.js'

const garbage = new Set(['write bad code', 'do nothing', 'skip tests', 'not proceed', 'ignore errors', '写差代码', '不继续', '不跑测试', '什么都不做', '乱写'])
const extractableStatuses = ['active', 'trial', 'candidate']
export const CAPTURE_TRIGGER_KINDS = Object.freeze(['user_interrupt_correction', 'explicit_preference', 'debate_settlement', 'question_answer', 'grace_card_override'])
export const CAPTURE_OUTCOMES = Object.freeze(['success', 'noop', 'invalid', 'truncated', 'unavailable', 'timeout', 'aborted', 'model_error', 'store_error'])

export function isDegenerateCounterfactual({ when, prefer, over, because }) {
  const tuple = [when, prefer, over, because].map(value => typeof value === 'string' ? normalizeTasteText(value) : '')
  return tuple.includes('') || tuple[1] === tuple[2] || garbage.has(tuple[2])
}

function features(text) {
  const terms = normalizeTasteText(text).match(/\p{Script=Han}|[\p{L}\p{N}\p{M}]+/gu) ?? []
  return new Set(terms.flatMap((term, i) => i ? [term, `${terms[i - 1]} ${term}`] : [term]))
}

function similarity(a, b) {
  const overlap = [...a].reduce((count, key) => count + Number(b.has(key)), 0)
  return overlap / (a.size + b.size - overlap || 1)
}

export function matchesSuppression(candidate, suppressions) {
  const fingerprint = tasteFingerprint(candidate)
  const tuple = features(counterfactualText(candidate))
  const summary = typeof candidate.summary === 'string' ? features(candidate.summary) : null
  return suppressions.some(item => {
    if (item.scope !== 'global' && (item.scope !== 'workspace' || !candidate.ownerId || item.ownerId !== candidate.ownerId)) return false
    if (item.fingerprint === fingerprint) return true
    if (typeof item.summary !== 'string') return false
    const rejected = features(item.summary)
    return similarity(tuple, rejected) >= 0.65 || (summary !== null && similarity(summary, rejected) >= 0.65)
  })
}

const projectEntry = ({ entryId, status, scope, userLocked, when, prefer, over, because, exceptions }) =>
  ({ entryId, status, scope, userLocked, when, prefer, over, because, exceptions: exceptions.slice(0, 8) })
const countActions = () => ({ created: 0, reinforced: 0, refined: 0, docSuggested: 0, filtered: 0 })

export async function runExtraction({ llm, route, timeoutMs, signal, broker, sessionId, workspaceKey, session,
  triggerKind, strength, windowText, keywords, seqStart, seqEnd, excerpt, citedEntryIds }) {
  const counts = countActions()
  const settled = outcome => {
    const record = { action: 'extract', triggerKind, outcome, ...counts }
    broker.auditCapture(record, { sessionId, workspaceKey })
    return record
  }
  const cancelled = () => signal?.aborted || broker.config().tasteLearningEnabled !== true
  if (cancelled()) return null
  if (route?.kind === 'unavailable' || !route?.provider || !route?.model || !llm?.stream) return settled('unavailable')
  const store = broker.entries
  const liveSession = () => broker.agents?.get?.(sessionId)?.session ?? session
  const initialSession = liveSession()
  const target = initialSession ? broker.workspaces.targetForSession(initialSession) : await broker.workspaces.targetForId(sessionId, workspaceKey)
  if (cancelled()) return null
  const workspace = broker.workspaceFor(target)
  let view = createRuntimeTasteView(store, workspace?.ownerId)
  const allowWrite = () => {
    if (cancelled()) return false
    const currentSession = liveSession()
    const currentTarget = currentSession ? broker.workspaces.targetForSession(currentSession) : target
    if (currentTarget?.path !== target?.path || currentTarget?.workspaceId !== target?.workspaceId) return false
    const current = broker.workspaceFor(currentTarget)
    return (current?.ownerId ?? null) === view.ownerId && current?.workspaceId === workspace?.workspaceId
  }
  const resolveOwner = db => broker.workspaces.saveTarget(db, target)
  // Advance only to the owner committed by our own write, never to a binding
  // that another operation may publish while the transaction is settling.
  const refresh = ownerId => { view = createRuntimeTasteView(store, ownerId) }
  const related = view.list({ statuses: extractableStatuses, query: keywords, matchAny: true, limit: 8 })
  const targets = new Map()
  for (const id of (Array.isArray(citedEntryIds) ? citedEntryIds.slice(0, 8) : [])) {
    const entry = view.get(id)
    if (entry && extractableStatuses.includes(entry.status)) targets.set(id, entry)
  }
  for (const entry of related) if (targets.size < 8) targets.set(entry.entryId, entry)
  const suppressions = view.listSuppressions()
  const searchTerms = features(keywords ?? '')
  const relevantSuppressions = suppressions.map(item => ({ item, relevance: similarity(searchTerms, features(item.summary)) }))
    .sort((a, b) => b.relevance - a.relevance).slice(0, 8).map(({ item: { scope, fingerprint, summary } }) => ({ scope, fingerprint, summary }))
  const pack = { system: EXTRACT_SYSTEM, messages: [{ role: 'user', content: JSON.stringify({ contract: EXTRACT_CONTRACT_VERSION,
    triggerKind, strength, workspaceAvailable: Boolean(workspace), dialogue: redactLocalPaths(windowText),
    highlight: excerpt ? redactLocalPaths(excerpt).slice(0, 600) : undefined,
    existing: [...targets.values()].map(projectEntry), suppressions: relevantSuppressions,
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
  const notify = (kind, entry) => broker.notifications.record({ kind, entryId: entry.entryId, summary: entry.prefer })
  const touched = new Set()
  for (const raw of actions) {
    if (cancelled()) return null
    const action = parseExtractionAction(raw)
    if (!action) { counts.filtered++; continue }
    if (action.action === 'noop') continue
    try {
      switch (action.action) {
        case 'create': {
          if (isDegenerateCounterfactual(action) || (action.scope === 'workspace' && !workspace)) { counts.filtered++; break }
          const candidate = { ...action, ownerId: view.ownerId }
          const fingerprint = tasteFingerprint(candidate)
          const status = action.confidence === 'high' || strength === 'strong' ? 'trial' : 'candidate'
          const entry = await store.create({ ...action, status, reinforcements: 1, actor: 'auto_extract' }, {
            evidence, resolveOwner: action.scope === 'workspace' ? resolveOwner : undefined,
            // Recheck under the serialized write: a withdrawal, or another
            // capture of the same tuple, may have committed during inference.
            guard: () => allowWrite() && !matchesSuppression(candidate, view.listSuppressions()) &&
              !view.list({ statuses: extractableStatuses, scope: action.scope }).some(existing => tasteFingerprint(existing) === fingerprint),
          })
          if (!entry) { counts.filtered++; break }
          if (action.scope === 'workspace') refresh(entry.ownerId)
          counts.created++
          if (status === 'trial') notify('trial_created', entry)
          break
        }
        case 'reinforce':
        case 'refine': {
          const { targetEntryId } = action
          const target = targets.get(targetEntryId)
          if (!target || touched.has(targetEntryId)) { counts.filtered++; break }
          touched.add(targetEntryId)
          const expectedRevision = target.revision
          if (action.action === 'reinforce') {
            const { entry, promotedToTrial, reinforced } = await store.reinforceEntry(targetEntryId, evidence, {
              guard: current => allowWrite() && current.scope === target.scope && current.ownerId === target.ownerId &&
                ['when', 'prefer', 'over', 'because'].every(key => current[key] === target[key]),
            })
            if (reinforced) counts.reinforced++
            if (promotedToTrial) notify('trial_promoted', entry)
          } else {
            const revised = { ...target, ...action.patch, ownerId: view.ownerId }
            const changesTuple = ['when', 'prefer', 'over', 'because'].some(key => Object.hasOwn(action.patch, key))
            if (changesTuple && isDegenerateCounterfactual(revised)) { counts.filtered++; break }
            const entry = await store.update(targetEntryId, action.patch, { actor: 'auto_refine', expectedRevision, evidence,
              guard: () => allowWrite() && (!changesTuple || !matchesSuppression(revised, view.listSuppressions())),
            })
            if (!entry) { counts.filtered++; break }
            if (entry.revision !== expectedRevision) counts.refined++
            if (entry.pendingSuggestions.length > target.pendingSuggestions.length) notify('locked_suggestion', entry)
          }
          break
        }
        case 'suggest_repo_doc':
          if (!workspace) { counts.filtered++; break }
          const doc = await store.addDocSuggestion({ ...action, sessionId }, { guard: allowWrite, resolveOwner })
          if (doc) { refresh(doc.ownerId); counts.docSuggested++ }
          break
      }
    } catch (error) {
      if (!(error instanceof TasteContractError) || !['INVALID_INPUT', 'REVISION_CONFLICT', 'ENTRY_NOT_FOUND'].includes(error.code)) return settled('store_error')
      counts.filtered++
    }
  }
  if (cancelled()) return null
  const changed = counts.created + counts.reinforced + counts.refined + counts.docSuggested
  return settled(changed ? 'success' : 'noop')
}
