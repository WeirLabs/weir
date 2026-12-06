import { randomUUID } from 'node:crypto'
import {
  TASTE_ACTORS, TASTE_SCOPES, TASTE_STATUSES, TASTE_TIERS, TUPLE_LIMITS, TasteContractError,
  canonicalEnum, portableText, validateCategories, validateExceptions, UUID_PATTERN, validateOwnerId, validateOwnerName, validateGitHint, validateTasteTuple,
} from './contracts.js'
import { assertNoLocalPaths, canonicalJson, suppressionColumns, tasteSha256, TASTE_EXPORT_MAX_BYTES } from './export.js'
import { upsertFtsEntry } from './fts.js'
import { legacyOwnerFields, validateLegacyLabel } from './legacy-owner.js'
import { getOwner, portableOwner, putOwner, referencedOwnerIds, safeOwnerName } from './owners.js'

export const TASTE_SYNC_FORMAT_VERSION = 2
export const TASTE_SYNC_KIND = 'weir-taste-op'
const tupleKeys = Object.keys(TUPLE_LIMITS)
const entryFields = {
  scope: 'scope', ownerId: 'owner_id', when: 'when_text', prefer: 'prefer_text',
  over: 'over_text', because: 'because_text', exceptions: 'exceptions_json', categories: 'categories_json',
  tier: 'tier', status: 'status', userLocked: 'user_locked', reinforcements: 'reinforcements', pendingSuggestions: 'pending_suggestions_json',
}
const versionFields = { originDeviceId: 'origin_device_id', revision: 'revision', updatedAt: 'updated_at', createdAt: 'created_at', deletedAt: 'deleted_at' }
const suppressionFields = { entryId: 'entry_id', fingerprint: 'fingerprint', summary: 'summary_text', scope: 'scope', ownerId: 'owner_id' }
const entryColumns = { entryId: 'entry_id', ...entryFields, ...versionFields }
const suppressionWriteColumns = { suppressionId: 'suppression_id', ...suppressionFields, ...versionFields }
const pick = (row, fields) => Object.fromEntries(Object.keys(fields).map(key => [key, row[key]]))
const binaryOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0
const same = (a, b) => canonicalJson(a) === canonicalJson(b)
const opId = op => op.entity === 'entry' ? op.entryId : op.suppressionId

function asOp(db, row, entity) {
  const owners = referencedOwnerIds(row).sort().map(id => portableOwner(getOwner(db, id)))
  return { kind: TASTE_SYNC_KIND, formatVersion: TASTE_SYNC_FORMAT_VERSION, entity, op: row.deletedAt != null ? 'delete' : 'upsert',
    ...(entity === 'entry' ? { entryId: row.entryId } : { suppressionId: row.suppressionId }), ...pick(row, versionFields),
    payload: pick(row, entity === 'entry' ? entryFields : suppressionFields), owners }
}

export function exportSyncOps(entriesStore, { sinceUpdatedAt = 0 } = {}) {
  if (!integer(sinceUpdatedAt)) throw new TasteContractError('INVALID_INPUT', 'sinceUpdatedAt must be a nonnegative integer timestamp.')
  const { db } = entriesStore.database
  const entries = db.prepare('SELECT * FROM taste_entries WHERE updated_at >= ? ORDER BY updated_at, entry_id')
    .all(sinceUpdatedAt).map(row => asOp(db, decodeEntry(row), 'entry'))
  const suppressions = db.prepare(`SELECT ${suppressionColumns}
    FROM taste_suppressions WHERE updated_at >= ? ORDER BY updated_at, suppression_id`).all(sinceUpdatedAt).map(row => asOp(db, row, 'suppression'))
  const ops = [...entries, ...suppressions].sort((a, b) => a.updatedAt - b.updatedAt || binaryOrder(opId(a), opId(b)) || binaryOrder(a.entity, b.entity))
  assertNoLocalPaths(ops, 'Taste sync export')
  const jsonl = ops.map(op => `${JSON.stringify(op)}\n`).join('')
  return { jsonl, ops, opCount: ops.length, latestUpdatedAt: ops.at(-1)?.updatedAt ?? sinceUpdatedAt, sha256: tasteSha256(jsonl) }
}

const integer = (value, min = 0) => Number.isSafeInteger(value) && value >= min
const timestamp = value => integer(value) && value <= 8_640_000_000_000_000
const id = value => typeof value === 'string' && UUID_PATTERN.test(value)
const invalid = () => { throw new Error('Invalid sync operation') }
function record(value, keys, partial = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key)) ||
      (!partial && Object.keys(value).length !== keys.length)) invalid()
  return value
}

function validateScope(payload, legacy) {
  canonicalEnum(payload.scope, TASTE_SCOPES, 'scope')
  const owner = legacy ? payload.repoKey : payload.ownerId
  if (payload.scope === 'workspace') (legacy ? validateGitHint : validateOwnerId)(owner)
  else if (owner !== null || (Object.hasOwn(payload, 'repoLabel') && payload.repoLabel !== null)) invalid()
  if (legacy && payload.repoLabel != null && validateLegacyLabel(payload.repoLabel) !== payload.repoLabel) invalid()
}

function validateSuggestions(suggestions, legacy) {
  if (!Array.isArray(suggestions)) invalid()
  const seen = new Set()
  for (const suggestion of suggestions) {
    record(suggestion, ['suggestionId', 'actor', 'patch', 'createdAt'])
    if (!id(suggestion.suggestionId) || !timestamp(suggestion.createdAt) || seen.has(suggestion.suggestionId)) invalid()
    seen.add(suggestion.suggestionId)
    canonicalEnum(suggestion.actor, TASTE_ACTORS, 'actor')
    const patch = record(suggestion.patch, [...tupleKeys, 'exceptions', 'categories', 'scope', ...(legacy ? ['repoKey', 'repoLabel'] : ['ownerId']), 'tier', 'status'], true)
    if (!Object.keys(patch).length) invalid()
    for (const key of tupleKeys) if (Object.hasOwn(patch, key) && portableText(patch[key], key, TUPLE_LIMITS[key]) !== patch[key]) invalid()
    if (Object.hasOwn(patch, 'exceptions') && !same(patch.exceptions, validateExceptions(patch.exceptions))) invalid()
    if (Object.hasOwn(patch, 'categories') && !same(patch.categories, validateCategories(patch.categories))) invalid()
    if (Object.hasOwn(patch, 'scope')) canonicalEnum(patch.scope, TASTE_SCOPES, 'scope')
    if (Object.hasOwn(patch, 'tier')) canonicalEnum(patch.tier, TASTE_TIERS, 'tier')
    if (Object.hasOwn(patch, 'status')) canonicalEnum(patch.status, TASTE_STATUSES, 'status')
    const owner = legacy ? patch.repoKey : patch.ownerId
    if (owner != null) (legacy ? validateGitHint : validateOwnerId)(owner)
    if (legacy && patch.repoLabel != null && validateLegacyLabel(patch.repoLabel) !== patch.repoLabel) invalid()
    if (patch.scope === 'global' && (owner != null || patch.repoLabel != null)) invalid()
    if (patch.scope === 'workspace' && owner === null) invalid()
  }
}

function validateOp(op) {
  const legacy = op?.formatVersion === 1
  if (op?.kind !== TASTE_SYNC_KIND || (!legacy && op.formatVersion !== TASTE_SYNC_FORMAT_VERSION)) invalid()
  const entry = op.entity === 'entry'
  if (!entry && op.entity !== 'suppression') invalid()
  record(op, ['kind', 'formatVersion', 'entity', 'op', entry ? 'entryId' : 'suppressionId', ...Object.keys(versionFields), 'payload', ...(legacy ? [] : ['owners'])])
  if (!id(opId(op)) || !id(op.originDeviceId) || !integer(op.revision, 1) || !timestamp(op.createdAt) || !timestamp(op.updatedAt) ||
      op.updatedAt < op.createdAt || (op.deletedAt !== null && (!timestamp(op.deletedAt) || op.deletedAt < op.createdAt || op.deletedAt > op.updatedAt)) ||
      op.op !== (op.deletedAt === null ? 'upsert' : 'delete')) invalid()
  const keys = Object.keys(entry ? entryFields : suppressionFields)
  const payload = record(op.payload, legacy ? [...keys.filter(key => key !== 'ownerId'), 'repoKey', ...(entry ? ['repoLabel'] : [])] : keys)
  validateScope(payload, legacy)
  if (entry) {
    const tuple = validateTasteTuple(payload)
    if (!tupleKeys.every(key => payload[key] === tuple[key]) || !same(payload.exceptions, validateExceptions(payload.exceptions)) ||
        !same(payload.categories, validateCategories(payload.categories)) || typeof payload.userLocked !== 'boolean' || !integer(payload.reinforcements)) invalid()
    canonicalEnum(payload.tier, TASTE_TIERS, 'tier')
    canonicalEnum(payload.status, TASTE_STATUSES, 'status')
    validateSuggestions(payload.pendingSuggestions, legacy)
  } else if ((payload.entryId !== null && !id(payload.entryId)) || typeof payload.fingerprint !== 'string' ||
      !/^[\da-f]{64}$/.test(payload.fingerprint) || portableText(payload.summary, 'summary', 1202) !== payload.summary) invalid()
  assertNoLocalPaths(op, 'Taste sync operation')
  if (legacy) {
    const owners = new Map()
    const converted = legacyOwnerFields(payload, (ownerId, label) => {
      if (!owners.has(ownerId) || label) owners.set(ownerId, { ownerId, name: safeOwnerName(label), gitHint: null })
    })
    return { ...op, formatVersion: TASTE_SYNC_FORMAT_VERSION, payload: converted, owners: [...owners.values()] }
  }
  const ids = new Set(referencedOwnerIds(payload))
  if (!Array.isArray(op.owners) || op.owners.length !== ids.size) invalid()
  for (const owner of op.owners) {
    record(owner, ['ownerId', 'name', 'gitHint'])
    if (!ids.delete(validateOwnerId(owner.ownerId)) || validateOwnerName(owner.name) !== owner.name) invalid()
    if (owner.gitHint !== null) validateGitHint(owner.gitHint)
  }
  return op
}

export function parseSyncOpsJsonl(jsonl) {
  if (typeof jsonl !== 'string' || Buffer.byteLength(jsonl) > TASTE_EXPORT_MAX_BYTES) {
    throw new TasteContractError('INVALID_SYNC_OPS', 'Provide a JSONL sync package of at most 32 MiB.')
  }
  return jsonl.split('\n').flatMap((line, index) => {
    if (!line.trim()) return []
    try { return [validateOp(JSON.parse(line))] }
    catch { throw new TasteContractError('INVALID_SYNC_OPS', `Invalid taste sync operation on line ${index + 1}.`) }
  })
}

export function compareVersions(a, b) {
  return (a.revision - b.revision) || (a.updatedAt - b.updatedAt) || String(a.originDeviceId).localeCompare(String(b.originDeviceId))
}

function decodeEntry(row) {
  return row ? Object.fromEntries(Object.entries(entryColumns).map(([key, col]) => [key,
    col.endsWith('_json') ? JSON.parse(row[col]) : col === 'user_locked' ? Boolean(row[col]) : row[col]])) : null
}

function prepareUpsert(db, table, fields) {
  const [idColumn, ...columns] = Object.values(fields)
  const names = [idColumn, ...columns]
  const statement = db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})
    ON CONFLICT(${idColumn}) DO UPDATE SET ${columns.map(col => `${col}=excluded.${col}`).join(', ')}`)
  return row => statement.run(...Object.entries(fields).map(([key, col]) =>
    col.endsWith('_json') ? JSON.stringify(row[key]) : col === 'user_locked' ? Number(row[key]) : row[key]))
}

// Only the winner controls editable prose/metadata. Set-like evidence is merged
// independently, so importing a losing branch does not advance its version on replay.
const winnerFields = { ...entryFields }
for (const key of ['exceptions', 'reinforcements', 'pendingSuggestions']) delete winnerFields[key]
function compareEntryOrder(a, b) {
  // Older stores retain an entry's creation device on edits. In the rare case
  // where both edits share all three version fields, break the tie consistently.
  return compareVersions(a, b) || binaryOrder(canonicalJson(pick(a, winnerFields)), canonicalJson(pick(b, winnerFields)))
}

function addSuggestion(suggestions, patch, createdAt, entryId) {
  if (!Object.keys(patch).length || suggestions.some(item => same(item.patch, patch))) return
  const hash = tasteSha256(canonicalJson([entryId, patch]))
  const suggestionId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
  if (!suggestions.some(item => item.suggestionId === suggestionId)) suggestions.push({ suggestionId, actor: 'sync', patch, createdAt })
}

function mergeEntry(local, incoming) {
  if (same(local, incoming)) return { entry: local, protected: false }
  const order = compareVersions(incoming, local)
  const deletion = incoming.deletedAt !== null && order >= 0
  const restore = local.deletedAt !== null && incoming.deletedAt === null && incoming.revision > local.revision && incoming.userLocked
  if ((local.deletedAt !== null && incoming.deletedAt === null && !restore) || (incoming.deletedAt !== null && !deletion)) {
    return { entry: local, protected: false }
  }
  const locked = local.userLocked !== incoming.userLocked
  const winner = locked ? (local.userLocked ? local : incoming) : compareEntryOrder(incoming, local) > 0 ? incoming : local
  const loser = winner === local ? incoming : local
  const deletedAt = deletion ? Math.max(local.deletedAt ?? 0, incoming.deletedAt) : winner.deletedAt
  const version = deletion ? incoming : winner
  // Stable set order across devices; keep extra exceptions reviewable at the schema's limit.
  const union = [...new Set([...local.exceptions, ...incoming.exceptions])].sort()
  const exceptions = validateExceptions(union.slice(0, 32))
  const pendingSuggestions = [...winner.pendingSuggestions]
  if (locked && deletedAt === null && !restore) {
    const patch = Object.fromEntries(tupleKeys.filter(key => winner[key] !== loser[key]).map(key => [key, loser[key]]))
    addSuggestion(pendingSuggestions, patch, loser.updatedAt, local.entryId)
  }
  // Chunk per exception so packages with different arrival order still deduplicate.
  for (const exception of union.slice(32)) addSuggestion(pendingSuggestions, { exceptions: [exception] }, version.updatedAt, local.entryId)
  const entry = { ...winner, ...pick(version, versionFields), exceptions, pendingSuggestions, deletedAt,
    createdAt: Math.min(local.createdAt, incoming.createdAt), reinforcements: Math.max(local.reinforcements, incoming.reinforcements) }
  if (deletion) entry.updatedAt = Math.max(local.updatedAt, incoming.updatedAt)
  if (same(entry, local)) return { entry: local, protected: local.userLocked && !incoming.userLocked }
  if (entry.revision <= local.revision) {
    entry.revision = local.revision + 1
    if (!integer(entry.revision, 1)) throw new TasteContractError('INVALID_SYNC_OPS', 'The taste sync revision limit was reached.')
  }
  // Merged rows must not move behind a previously exported delta checkpoint.
  entry.updatedAt = Math.max(local.updatedAt, incoming.updatedAt, entry.updatedAt)
  return { entry, protected: local.userLocked && !incoming.userLocked }
}

function entryMerger(db) {
  const read = db.prepare('SELECT * FROM taste_entries WHERE entry_id=?')
  const write = prepareUpsert(db, 'taste_entries', entryColumns)
  const snapshot = db.prepare(`INSERT INTO taste_revisions
    (revision_id, entry_id, revision, actor, snapshot_json, origin_device_id, created_at, updated_at) VALUES (?, ?, ?, 'sync', ?, ?, ?, ?)`)
  return (incoming, counts) => {
    const row = read.get(incoming.entryId)
    const local = decodeEntry(row)
    const merged = local ? mergeEntry(local, incoming) : { entry: incoming, protected: false }
    if (merged.protected) counts.protectedCount++
    if (merged.entry === local) { counts.skipped++; return }
    const entry = merged.entry
    write(entry)
    // Usage telemetry belongs to the receiving device and is never overwritten by an op.
    const stats = { appliedCount: row?.applied_count ?? 0, recallCount: row?.recall_count ?? 0, overriddenCount: row?.overridden_count ?? 0 }
    snapshot.run(randomUUID(), entry.entryId, entry.revision, JSON.stringify({ ...entry, ...stats }), entry.originDeviceId, entry.updatedAt, entry.updatedAt)
    upsertFtsEntry(db, entry)
    counts[local ? 'merged' : 'created']++
  }
}

function suppressionMerger(db) {
  const read = db.prepare(`SELECT ${suppressionColumns} FROM taste_suppressions WHERE suppression_id=?`)
  const readActive = db.prepare(`SELECT ${suppressionColumns} FROM taste_suppressions WHERE entry_id=? AND deleted_at IS NULL`)
  const write = prepareUpsert(db, 'taste_suppressions', suppressionWriteColumns)
  return (incoming, counts) => {
    const local = read.get(incoming.suppressionId)
    let row = incoming
    if (local) {
      const order = compareVersions(incoming, local)
      if (order < 0 || (order === 0 && (incoming.deletedAt === null || incoming.deletedAt <= (local.deletedAt ?? -1)))) {
        counts.skipped++
        return
      }
    }
    // Both devices may reject the same entry independently. Keep one live row
    // (the DB uniqueness invariant) and make the losing UUID a durable tombstone.
    if (row.deletedAt === null && row.entryId !== null) {
      const other = readActive.get(row.entryId)
      if (other && other.suppressionId !== row.suppressionId) {
        const order = compareVersions(row, other) || binaryOrder(row.suppressionId, other.suppressionId)
        if (order > 0) write({ ...other, deletedAt: other.updatedAt })
        else row = { ...row, deletedAt: row.updatedAt }
      }
    }
    write(row)
    counts[local ? 'merged' : 'created']++
  }
}

export async function importSyncOps(entriesStore, jsonl) {
  const ops = parseSyncOpsJsonl(jsonl)
  // Process the strongest versions first: a synthetic revision for a weaker
  // conflict must not outrank a stronger operation later in the same packet.
  ops.sort((a, b) => compareVersions(b, a) || (b.deletedAt ?? -1) - (a.deletedAt ?? -1) ||
    binaryOrder(opId(a), opId(b)) || binaryOrder(a.entity, b.entity) || binaryOrder(canonicalJson(b.payload), canonicalJson(a.payload)))
  const counts = { totalOps: ops.length, created: 0, merged: 0, skipped: 0, protectedCount: 0 }
  if (!ops.length) return counts
  return entriesStore.database.write(db => {
    // Owner descriptions travel independently from entry/suppression versions.
    // Sort descriptions explicitly so reordered operations cannot choose a different default name.
    const descriptions = ops.flatMap(op => op.owners).sort((a, b) => binaryOrder(canonicalJson(a), canonicalJson(b)))
    for (const owner of descriptions) putOwner(db, owner)
    const merge = { entry: entryMerger(db), suppression: suppressionMerger(db) }
    for (const op of ops) merge[op.entity]({ ...op.payload, ...pick(op, versionFields),
      ...(op.entity === 'entry' ? { entryId: op.entryId } : { suppressionId: op.suppressionId }) }, counts)
    if (counts.created + counts.merged > 0) db.exec("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='store_version'")
    return counts
  })
}
