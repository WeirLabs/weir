import { AUDIT_TYPES, AUDIT_SUBTYPES, createAudit } from '../shared/audit.js'
import { TASTE_ACTORS, TASTE_STATUSES, TASTE_TIERS } from './store/contracts.js'

const enums = {
  action: ['create', 'update', 'status', 'tier', 'rollback', 'delete', 'purge', 'remove-suppression', 'accept', 'dismiss', 'remember', 'recall', 'import', 'initialize', 'enable', 'disable'],
  actor: TASTE_ACTORS, status: TASTE_STATUSES, tier: TASTE_TIERS, outcome: ['success', 'unavailable'],
}
const ids = ['entryId', 'suppressionId', 'suggestionId', 'rootSessionId', 'repoKey', 'caseId']
const counts = ['count', 'imported', 'skipped', 'revision', 'durationMs']
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

export function createTasteAudit(ctx) {
  const emit = createAudit(ctx)
  return (kind, data, { session, root } = {}) => {
    if (!AUDIT_SUBTYPES.taste.includes(kind)) return
    const facts = {}
    for (const key of ids) if (safeId(data[key])) facts[key] = data[key]
    for (const key of counts) if (Number.isSafeInteger(data[key]) && data[key] >= 0) facts[key] = data[key]
    for (const [key, values] of Object.entries(enums)) if (values.includes(data[key])) facts[key] = data[key]
    emit(safeId(session?.id) ? session : null, `${AUDIT_TYPES.taste}/${kind}`, facts, { root })
  }
}
