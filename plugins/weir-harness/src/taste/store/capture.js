import { TasteContractError } from './contracts.js'
import { tasteFingerprint } from './entries.js'
import { parseExtractionAction } from '../capture/contract.js'
import { createRuntimeTasteView } from '../runtime-visibility.js'

const extractableStatuses = ['active', 'trial', 'candidate']
import { isDegenerateCounterfactual, features, similarity, matchesSuppression } from '../capture/similarity.js'
const projectEntry = ({ entryId, status, scope, userLocked, when, prefer, over, because, exceptions }) =>
  ({ entryId, status, scope, userLocked, when, prefer, over, because, exceptions: exceptions.slice(0, 8) })
const countActions = () => ({ created: 0, reinforced: 0, refined: 0, docSuggested: 0, filtered: 0 })

export function context(store, ownerId, { keywords, citedEntryIds }) {
  const view = createRuntimeTasteView(store, ownerId)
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
  const existing = [...targets.values()].map(projectEntry)
  const revisions = Object.fromEntries([...targets].map(([id, item]) => [id, { ...projectEntry(item), revision: item.revision }]))
  return { ownerId, existing, revisions, suppressions: relevantSuppressions }
}

export function commit(store, ownerId, resolveOwner, { actions, evidence, strength, revisions, watermark }) {
  const counts = countActions(), notices = []
  const { sessionId } = evidence
  if (watermark !== null && store.getCaptureCursor(sessionId)?.lastSeq >= watermark) return { counts, notices }
  const notify = (kind, entry) => notices.push({ kind, entryId: entry.entryId, summary: entry.prefer })
  let view = createRuntimeTasteView(store, ownerId)
  const workspace = Boolean(resolveOwner)
  const refresh = id => { view = createRuntimeTasteView(store, id) }
  const touched = new Set()
  for (const raw of actions) {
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
          const entry = store.create({ ...action, status, reinforcements: 1, actor: 'auto_extract' }, {
            evidence, resolveOwner: action.scope === 'workspace' ? resolveOwner : undefined,
            // Recheck under the serialized write: a withdrawal, or another
            // capture of the same tuple, may have committed during inference.
            guard: () => !matchesSuppression(candidate, view.listSuppressions()) &&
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
          const target = view.get(targetEntryId)
          if (!target || !Object.hasOwn(revisions, targetEntryId) || touched.has(targetEntryId)) { counts.filtered++; break }
          touched.add(targetEntryId)
          const expectedRevision = revisions[targetEntryId].revision
          if (action.action === 'reinforce') {
            const { entry, promotedToTrial, reinforced } = store.reinforceEntry(targetEntryId, evidence, {
              guard: current => current.scope === target.scope && current.ownerId === target.ownerId &&
                ['when', 'prefer', 'over', 'because'].every(key => current[key] === revisions[targetEntryId][key]),
            })
            if (reinforced) counts.reinforced++
            if (promotedToTrial) notify('trial_promoted', entry)
          } else {
            const revised = { ...target, ...action.patch, ownerId: view.ownerId }
            const changesTuple = ['when', 'prefer', 'over', 'because'].some(key => Object.hasOwn(action.patch, key))
            if (changesTuple && isDegenerateCounterfactual(revised)) { counts.filtered++; break }
            const entry = store.update(targetEntryId, action.patch, { actor: 'auto_refine', expectedRevision, evidence,
              guard: () => (!changesTuple || !matchesSuppression(revised, view.listSuppressions())),
            })
            if (!entry) { counts.filtered++; break }
            if (entry.revision !== expectedRevision) counts.refined++
            if (entry.pendingSuggestions.length > target.pendingSuggestions.length) notify('locked_suggestion', entry)
          }
          break
        }
        case 'suggest_repo_doc':
          if (!workspace) { counts.filtered++; break }
          const doc = store.addDocSuggestion({ ...action, sessionId }, { resolveOwner })
          if (doc) { refresh(doc.ownerId); counts.docSuggested++ }
          break
      }
    } catch (error) {
      if (!(error instanceof TasteContractError) || !['INVALID_INPUT', 'REVISION_CONFLICT', 'ENTRY_NOT_FOUND'].includes(error.code)) throw error
      counts.filtered++
    }
  }
  if (watermark !== null) store.advanceCaptureCursor(sessionId, watermark, Date.now())
  return { counts, notices }
}
