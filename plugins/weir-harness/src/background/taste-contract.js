import { UUID_PATTERN, validateOwnerId, TASTE_TIERS } from '../taste/store/contracts.js'
import { exact, validRoot } from './validation.js'

// Six JSON escape bytes per code unit still fit inside one private frame.
export const PAGE = 256 * 1024
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function tasteOperation(op, input) {
  if (op === 'sqliteReady' && exact(input, [])) return { lane: 'store', target: op }
  if (Object.hasOwn(operations, op)) {
    const [write, keys] = operations[op]
    if (!exact(input, keys) || (keys.includes('target') && !target(input.target))) return
    if (keys.includes('transfer') && !(typeof input.transfer === 'string' && UUID_PATTERN.test(input.transfer))) return
    if (op === 'tasteBatch' && (!paged.has(input.source) || input.page === 0)) return
    if (keys.includes('stamp') && (!Number.isSafeInteger(input.stamp) || input.stamp < 0)) return
    if (keys.includes('page') && (!Number.isSafeInteger(input.page) || input.page < 0 || input.page > 128)) return
    if (keys.includes('chunk') && (typeof input.chunk !== 'string' || input.chunk.length > PAGE)) return
    if (op === 'tasteRenderSlice' && (!identifier(input.targetName) || !identifier(input.targetKind) ||
      !Number.isSafeInteger(input.maxEntries) || input.maxEntries < 0 || !Number.isSafeInteger(input.maxChars) ||
      input.maxChars < 0 || input.maxChars > 65536)) return
    if (keys.includes('childId') && !identifier(input.childId)) return
    if (keys.includes('slice') && (typeof input.slice !== 'string' || input.slice.length > 65536)) return
    if (keys.includes('caseId') && !identifier(input.caseId)) return
    if (keys.includes('entryId') && !identifier(input.entryId)) return
    if (keys.includes('fields') && (!input.fields || typeof input.fields !== 'object' || array(input.fields))) return
    if (keys.includes('rootSessionId') && !identifier(input.rootSessionId)) return
    if (keys.includes('enabled') && typeof input.enabled !== 'boolean') return
    if (keys.includes('targets') && input.targets !== null && (!array(input.targets) || !input.targets.every(item => item && target(item)))) return
    if (keys.includes('writeFile') && typeof input.writeFile !== 'boolean') return
    if (keys.includes('format') && !['markdown', 'json', 'jsonl'].includes(input.format)) return
    return { lane: 'store', domain: true, taste: true, write, target: resource(op, input, write) }
  }
  const write = op === 'tasteSetTier'
  if (!write && op !== 'tasteTier') return
  const keys = ['entryId', 'ownerId']
  if (write) keys.push('tier', 'expectedRevision')
  if (!exact(input, keys) || typeof input.entryId !== 'string' || input.entryId.length !== 36 || !UUID_PATTERN.test(input.entryId)) return
  if (input.ownerId !== null) validateOwnerId(input.ownerId)
  if (write && (!TASTE_TIERS.includes(input.tier) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)) return
  return { lane: 'store', target: input.entryId, taste: true, write }
}

export function tasteResult(op, value, input) {
  if (op === 'sqliteReady') return value === true
  if (paged.has(op) && exact(value, ['batch'])) return batch(value.batch, op, 0)
  if (Object.hasOwn(operations, op)) return exact(value, ['error']) ? errors.has(value.error) : exact(value, ['data']) && operations[op][2](value.data, input)
  if (op !== 'tasteTier' && op !== 'tasteSetTier') return false
  if (op === 'tasteSetTier' && (value?.revision !== input.expectedRevision + 1 || value?.tier !== input.tier)) return false
  return exact(value, ['revision', 'tier']) && Number.isSafeInteger(value.revision) && value.revision > 0 && TASTE_TIERS.includes(value.tier)
}

const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 128
const target = t => t === null || (exact(t, ['path', 'workspaceId', 'title']) && validRoot(t.path) &&
  (t.workspaceId === null || identifier(t.workspaceId)) && typeof t.title === 'string')
const toggle = (value, input) => value?.rootSessionId === input.rootSessionId && typeof value.enabled === 'boolean'
const entry = value => identifier(value?.entryId) && Number.isSafeInteger(value.revision)
const array = Array.isArray
export const errors = new Set(['CASE_CONFLICT', 'INVALID_SYNC_OPS', 'EXPORT_TOO_LARGE', 'EXPORT_WRITE_FAILED', 'LOCAL_PATH_FORBIDDEN', 'STORE_BUSY', 'STORE_UNAVAILABLE', 'SCHEMA_TOO_NEW', 'INVALID_INPUT', 'REVISION_CONFLICT', 'ENTRY_NOT_FOUND', 'SUGGESTION_NOT_FOUND', 'REVISION_NOT_FOUND', 'OWNER_NOT_FOUND', 'WORKSPACE_NOT_FOUND', 'BINDING_CONFIRMATION_REQUIRED', 'STALE'])

// Input fields and successful receipt shapes are checked on both sides. Only
// the process entry imports the matching fixed handlers, never the Host.
/** @type {Record<string, [boolean,string[],(value:any,input:any)=>boolean]>} */
const operations = {
  tasteContext: [false, ['target', 'keywords', 'citedEntryIds'], value => array(value?.existing) && array(value.suppressions)],
  tasteCapture: [true, ['target', 'ownerId', 'actions', 'evidence', 'strength', 'revisions', 'watermark'], value => array(value?.notices)],
  tasteCase: [false, ['caseId'], value => value === null || identifier(value?.caseId)],
  tasteCall: [false, ['filter'], value => value === null || identifier(value?.caseId)],
  tasteCases: [false, ['filter'], array],
  tasteApplied: [false, ['rootSessionId', 'calls'], array],
  tasteCreateCase: [true, ['fields', 'proof'], value => value === null || identifier(value?.caseId)],
  tasteTransition: [true, ['caseId', 'expectedStates', 'patch', 'effect', 'proof'], value => value === null || identifier(value?.caseId)],
  tasteRelevant: [false, ['target', 'filter'], array],
  tasteRenderSlice: [false, ['target', 'targetKind', 'targetName', 'maxEntries', 'maxChars'],
    (value, input) => typeof value === 'string' && value.length <= input.maxChars],
  tasteSlice: [false, ['childId'], value => typeof value === 'string'],
  tasteSaveSlice: [true, ['childId', 'slice'], value => value === true],
  tasteLegacy: [false, [], value => typeof value?.ok === 'boolean'],
  tasteLegacyImport: [true, ['targets', 'target', 'paths', 'fingerprint'], value => typeof value?.ok === 'boolean'],
  tastePrepare: [true, ['targets'], value => array(value?.owners) && array(value.bindings)],
  tasteMatch: [true, ['targets', 'snapshot', 'results'], Number.isSafeInteger],
  tasteHint: [true, ['target', 'ownerId', 'hint'], value => typeof value === 'boolean'],
  tasteReadback: [false, [], value => typeof value?.digest === 'string'],
  tasteOverview: [false, ['target', 'config'], value => Number.isSafeInteger(value?.storeVersion)],
  tasteInventory: [false, ['targets', 'target'], value => array(value?.workspaces) && array(value.owners)],
  tastePreview: [false, ['targets', 'binding'], value => typeof value?.confirmation === 'string'],
  tasteBind: [true, ['targets', 'binding'], value => typeof value?.confirmation === 'string'],
  tasteUpload: [false, ['transfer', 'page', 'chunk'], (value, input) => value === input.page],
  tastePage: [false, ['transfer', 'page'], value => typeof value === 'string' && value.length <= PAGE],
  tasteExportReceipt: [false, ['format', 'transfer', 'stamp'], value => typeof value?.saved === 'boolean'],
  tasteExport: [true, ['format', 'writeFile', 'sinceUpdatedAt', 'transfer', 'stamp'], (value, input) =>
    typeof value?.[input.format] === 'string' && value.saved === input.writeFile && digest(value.sha256) && Number.isSafeInteger(value.pages)],
  tasteImport: [true, ['transfer', 'page', 'chunk'], value => Number.isSafeInteger(value?.totalOps)],
  tasteCreate: [true, ['target', 'fields'], entry],
  tasteEdit: [true, ['target', 'changeTarget', 'entryId', 'patch', 'options', 'adopt'], entry],
  tasteList: [false, ['filter'], value => array(value) && value.every(entry)],
  tasteGet: [false, ['entryId'], value => value === null || entry(value)],
  tasteVersion: [false, [], Number.isSafeInteger],
  tasteRevisions: [false, ['entryId'], array],
  tasteStatus: [true, ['entryId', 'status', 'options'], entry],
  tasteRollback: [true, ['entryId', 'revision'], entry],
  tasteDelete: [true, ['entryId', 'hard'], value => entry(value) || value?.deleted === true],
  tasteEvidence: [false, ['entryId'], array],
  tasteAddEvidence: [true, ['fields'], value => identifier(value?.evidenceId)],
  tasteEvidenceFrom: [false, ['entryId', 'sessionId'], value => typeof value === 'boolean'],
  tasteSuppressions: [false, ['filter'], array],
  tasteUnsuppress: [true, ['suppressionId'], value => typeof value?.removed === 'boolean'],
  tasteSuggestions: [false, ['filter'], array],
  tasteSuggest: [true, ['fields'], value => identifier(value?.suggestionId)],
  tasteDismissDoc: [true, ['suggestionId'], value => typeof value?.dismissed === 'boolean'],
  tasteResolve: [true, ['entryId', 'suggestionId', 'accept'], entry],
  tasteStats: [true, ['entryIds', 'field'], Number.isSafeInteger],
  tasteSetToggle: [true, ['rootSessionId', 'enabled'], toggle],
  tasteCursor: [false, ['sessionId'], value => value === null || Number.isSafeInteger(value?.lastSeq)],
  tasteAdvance: [true, ['sessionId', 'lastSeq', 'lastExtractedAt'], value => Number.isSafeInteger(value?.lastSeq)],
  tasteInspect: [false, [], value => value === null || Number.isSafeInteger(value?.version)],
  tasteOpen: [true, ['version', 'fingerprint', 'evidence'], Number.isSafeInteger],
  tasteSnapshot: [false, [], value => array(value?.bindings) && array(value.owners) && Number.isSafeInteger(value.version) &&
    array(value.entries) && value.entries.every(entry)],
  tasteBatch: [false, ['transfer', 'page', 'source'], (value, input) => batch(value, input.source, input.page, input.transfer)],
  tasteDefault: [true, ['rootSessionId', 'enabled'], toggle],
  tasteToggle: [false, ['rootSessionId'], (value, input) => value === null || toggle(value, input)],
  tasteRemember: [true, ['target', 'fields'], entry],
  tasteRecall: [true, ['target', 'filter'], value => array(value) && value.every(entry)],
}

// Reads that prove current state share the write key. Other queries (including
// filtered lists and cached views) never unlock a pending intent.
function resource(op, input, write) {
  if (['tasteToggle', 'tasteSetToggle', 'tasteDefault'].includes(op)) return ['toggle', input.rootSessionId]
  if (['tasteCursor', 'tasteAdvance'].includes(op)) return ['cursor', input.sessionId]
  if (['tasteInspect', 'tasteOpen'].includes(op)) return ['schema']
  if (['tasteSlice', 'tasteSaveSlice'].includes(op)) return ['slice', input.childId]
  if (['tasteCase', 'tasteTransition'].includes(op)) return ['case', input.caseId]
  if (op === 'tasteExport' || op === 'tasteExportReceipt') return ['export', input.format, input.stamp, input.transfer]
  if (op === 'tasteGet' || (write && input.entryId)) return input.entryId
  if (write || op === 'tasteReadback') return ['preferences']
  return [op, input]
}

export const paged = new Set(['tasteSnapshot', 'tasteList', 'tasteRevisions', 'tasteEvidence', 'tasteCases', 'tasteSuppressions', 'tasteSuggestions'])
export const MAX_ROWS_BYTES = 32 * 1024 * 1024
function batch(value, source, page, transfer = value?.transfer) {
  return exact(value, ['source', 'page', 'transfer', 'pages', 'data']) && value.source === source && value.page === page &&
    value.transfer === transfer && typeof transfer === 'string' && UUID_PATTERN.test(transfer) &&
    Number.isSafeInteger(value.pages) && value.pages > 1 && value.pages <= 128 && page < value.pages &&
    (source === 'tasteSnapshot' && page > 0 ? array(value.data) && value.data.every(entry) : operations[source][2](value.data, {}))
}
