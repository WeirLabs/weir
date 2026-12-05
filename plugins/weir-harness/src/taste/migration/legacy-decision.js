import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveRepoIdentity } from '../store/repo-key.js'
import { redactLocalPaths } from '../store/contracts.js'

const unavailable = (code, message) => ({ ok: false, error: { code, message } })
const sourceKey = (...parts) => `legacy_${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`

function preferenceParts(text) {
  // Keep every word, including descriptions that exceed a single field's bound.
  // The local evidence retains the original text even when the comparison was implicit.
  const segments = []
  let remainder = text
  while (remainder.length > 400) {
    const at = Math.max(remainder.lastIndexOf('\n', 400), remainder.lastIndexOf(' ', 400))
    const cut = at >= 200 ? at : /[\uD800-\uDBFF]/.test(remainder[399]) ? 399 : 400
    segments.push(remainder.slice(0, cut).trim())
    remainder = remainder.slice(cut).trim()
  }
  if (remainder) segments.push(remainder)
  return segments
}

function collect(db, version) {
  const entries = []
  const profiles = db.prepare(`SELECT p.*, (
      SELECT r.text FROM agent_profile_revisions r WHERE r.agent_id=p.agent_id AND r.kind='user'
      ORDER BY r.revision DESC LIMIT 1
    ) AS user_description FROM agent_profiles p WHERE p.state <> 'archived' AND p.archived_at IS NULL ORDER BY p.agent_id`).all()
  const snapshots = db.prepare(`SELECT * FROM memory_snapshots WHERE agent_id=? AND state='published' ORDER BY version DESC, snapshot_id`)
  const append = (key, value, workspace, kind) => {
    if (typeof value !== 'string' || !value.trim()) return
    const identity = workspace && isAbsolute(workspace) ? resolveRepoIdentity(workspace) : undefined
    // Neither the legacy absolute namespace nor source text goes into metadata.
    const text = workspace ? value.replaceAll(workspace, identity?.repoLabel ?? 'the workspace') : value
    const segments = preferenceParts(redactLocalPaths(text).replaceAll('\0', '\uFFFD').trim())
    for (const [index, prefer] of segments.entries()) {
      entries.push({ legacySourceKey: sourceKey(key, index), excerpt: value, input: {
        when: 'When the imported guidance applies', prefer, over: 'Using the default approach instead',
        because: kind === 'description' ? 'This was an explicit user preference in Decision Agents.' : 'This was a published Decision Agents principle.',
        scope: identity ? 'workspace' : 'global', ...identity, categories: ['general'], status: 'active', userLocked: true,
      } })
    }
  }
  for (const profile of profiles) {
    if (version === 2 || (typeof profile.workspace_key === 'string' && isAbsolute(profile.workspace_key))) {
      append(sourceKey('description', profile.agent_id), profile.user_description, version === 1 ? profile.workspace_key : undefined, 'description')
    }
    const seen = new Set()
    for (const snapshot of snapshots.all(profile.agent_id)) {
      const zone = version === 1 ? 'workspace' : snapshot.zone
      if (zone !== 'workspace' && zone !== 'private' && zone !== 'public') continue
      const workspace = zone === 'public' ? undefined : version === 1 ? profile.workspace_key : snapshot.namespace_workspace_key
      // Never broaden a private legacy principle to profile-global on missing provenance.
      if (zone !== 'public' && (typeof workspace !== 'string' || !isAbsolute(workspace))) continue
      const namespace = sourceKey(zone, workspace)
      if (seen.has(namespace)) continue
      seen.add(namespace)
      const principles = JSON.parse(snapshot.principles_json)
      if (!Array.isArray(principles)) throw new Error('Invalid legacy principles.')
      for (const principle of principles) {
        if (principle?.state === 'active') append(sourceKey('principle', profile.agent_id, namespace, principle.principleId), principle.text, workspace, 'principle')
      }
    }
  }
  return entries
}

function readLegacy(dbPath) {
  let db
  try {
    if (!statSync(dbPath).isFile()) return unavailable('LEGACY_UNREADABLE', 'The legacy Decision database is not a regular file.')
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF; BEGIN')
    const schemaVersion = Number(db.prepare('PRAGMA user_version').get().user_version)
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
    if (!tables.length) return unavailable('LEGACY_EMPTY', 'The legacy Decision database has no data.')
    if (schemaVersion !== 1 && schemaVersion !== 2) return unavailable('LEGACY_UNSUPPORTED', 'The legacy Decision database schema is not supported.')
    const entries = collect(db, schemaVersion)
    if (!entries.length) return unavailable('LEGACY_EMPTY', 'There are no eligible preferences in the legacy Decision database.')
    return { ok: true, schemaVersion, entries }
  } catch (error) {
    if (error?.code === 'ENOENT') return unavailable('LEGACY_MISSING', 'No legacy Decision database was found.')
    if (error?.errcode === 5) return unavailable('LEGACY_BUSY', 'The legacy Decision database is busy. Try again later.')
    return unavailable('LEGACY_UNREADABLE', 'The legacy Decision database could not be read.')
  } finally { db?.close() }
}

export function inspectLegacyDecisionDb(dbPath) {
  const result = readLegacy(dbPath)
  return result.ok ? { ok: true, schemaVersion: result.schemaVersion, count: result.entries.length } : result
}

export async function importLegacyDecisionDb({ dbPath, entriesStore, workspaceKey }) {
  const result = readLegacy(dbPath)
  if (!result.ok) return result
  // A workspace filter selects that repository and global entries but does not
  // reassign a private preference to the importing session's repository.
  const repoKey = workspaceKey ? resolveRepoIdentity(workspaceKey).repoKey : undefined
  const entries = repoKey ? result.entries.filter(({ input }) => input.scope === 'global' || input.repoKey === repoKey) : result.entries
  return { ok: true, schemaVersion: result.schemaVersion, ...await entriesStore.importLegacy(entries) }
}
