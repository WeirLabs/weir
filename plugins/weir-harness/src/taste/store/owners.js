import { randomUUID } from 'node:crypto'
import { TasteContractError, validateOwnerId, validateOwnerName, validateGitHint } from './contracts.js'

export const DEFAULT_OWNER_NAME = 'Workspace'

export function safeOwnerName(value) {
  try { return validateOwnerName(value) } catch { return DEFAULT_OWNER_NAME }
}

const ownerColumns = 'owner_id AS ownerId, name, git_hint AS gitHint'
// Existing v4 rows may predate portable name validation. Keep their IDs and
// hints and project the same safe display name as for newly created owners.
const displayOwner = row => ({ ...row, name: safeOwnerName(row.name) })

export function listOwners(db) {
  return db.prepare(`SELECT ${ownerColumns}, (SELECT count(*) FROM taste_entries AS e WHERE e.owner_id=o.owner_id AND e.deleted_at IS NULL) AS entryCount
    FROM taste_owners AS o ORDER BY name, owner_id`).all().map(displayOwner)
}

export function getOwner(db, ownerId) {
  const row = db.prepare(`SELECT ${ownerColumns} FROM taste_owners WHERE owner_id=?`).get(ownerId)
  return row && displayOwner(row)
}

export function putOwner(db, { ownerId, name, gitHint = null }) {
  db.prepare(`INSERT INTO taste_owners VALUES (?, ?, ?) ON CONFLICT(owner_id) DO UPDATE SET
    name=CASE WHEN taste_owners.name=? THEN excluded.name ELSE taste_owners.name END,
    git_hint=COALESCE(taste_owners.git_hint, excluded.git_hint)`)
    .run(validateOwnerId(ownerId), validateOwnerName(name), gitHint === null ? null : validateGitHint(gitHint), DEFAULT_OWNER_NAME)
}

export function createOwner(db, { name, gitHint }) {
  const owner = { ownerId: randomUUID(), name: safeOwnerName(name), gitHint: gitHint ?? null }
  putOwner(db, owner)
  return owner
}

export function requireOwner(db, ownerId) {
  if (!getOwner(db, validateOwnerId(ownerId))) throw new TasteContractError('OWNER_NOT_FOUND', 'The preference group does not exist.')
}

// undefined is profile-wide; null is global-only; a string is exact unless
// the trusted runtime explicitly includes global alongside its effective owner.
export function ownerPredicate(column, ownerId, includeGlobal) {
  if (ownerId === undefined) return { clause: '1', params: [] }
  if (ownerId === null) return { clause: `${column} IS NULL`, params: [] }
  return { clause: includeGlobal ? `(${column} IS NULL OR ${column}=?)` : `${column}=?`, params: [validateOwnerId(ownerId)] }
}

export function referencedOwnerIds(value) {
  return [...new Set([value.ownerId, ...(value.pendingSuggestions ?? []).map(item => item.patch.ownerId)].filter(id => id != null))]
}

export function portableOwner({ ownerId, name, gitHint }) { return { ownerId, name, gitHint } }
