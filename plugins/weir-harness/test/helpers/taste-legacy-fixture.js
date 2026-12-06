import { DatabaseSync } from 'node:sqlite'
import { SCHEMA_V1, SCHEMA_V2_ADDITIONS, SCHEMA_V3_ADDITIONS } from '../../src/taste/store/schema.js'

export const legacyDevice = 'badd0000-0000-4000-8000-000000000001'
export const legacyEntry = 'badd0000-0000-4000-8000-000000000002'
export const legacyRevision = 'badd0000-0000-4000-8000-000000000003'
export const legacySuppression = 'badd0000-0000-4000-8000-000000000004'
export const orphanOwner = 'repo_0000000000000001'
export const historyOwner = 'repo_0000000000000002'
export const patchOwner = 'repo_0000000000000003'
export const legacyTuple = { when: 'When drafting', prefer: 'Lead with the conclusion', over: 'Start with background', because: 'Readers can scan it' }

// Released SQLite table definitions, not the current store writing fake old rows.
export function writeLegacyTaste(file, { version = 3, repoKey, repoLabel = 'Drafting', bindings = [], tombstone = false, invalid = false }) {
  const db = new DatabaseSync(file)
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; ${SCHEMA_V1}`)
    if (version >= 2) db.exec(SCHEMA_V2_ADDITIONS)
    if (version >= 3) db.exec(SCHEMA_V3_ADDITIONS)
    db.exec(`PRAGMA user_version=${version}`)
    db.prepare("INSERT INTO meta VALUES ('device_id',?), ('store_version','19')").run(legacyDevice)
    const pendingSuggestions = [{ suggestionId: 'badd0000-0000-4000-8000-000000000005', actor: 'auto_refine',
      patch: { scope: 'workspace', repoKey: patchOwner, repoLabel: 'Drafting' }, createdAt: 100 }]
    const revision = tombstone ? 2 : 1
    const deletedAt = tombstone ? 200 : null
    db.prepare(`INSERT INTO taste_entries VALUES (?, 'workspace', ?, ?, ?, ?, ?, ?, '[]', '["writing"]', 'hot', 'active', 1,
      4, 3, 2, 1, ?, ?, ?, 100, 200, ?)`).run(legacyEntry, repoKey, repoLabel, ...Object.values(legacyTuple), JSON.stringify(pendingSuggestions), legacyDevice, revision, deletedAt)
    const snapshot = JSON.stringify({ entryId: legacyEntry, scope: 'workspace', repoKey: historyOwner, repoLabel: 'Earlier owner', ...legacyTuple,
      exceptions: [], categories: ['writing'], tier: 'hot', status: 'active', userLocked: true, reinforcements: 4, appliedCount: 3,
      recallCount: 2, overriddenCount: 1, pendingSuggestions, originDeviceId: legacyDevice, revision: 1, createdAt: 100, updatedAt: 100, deletedAt: null })
    db.prepare("INSERT INTO taste_revisions VALUES (?, ?, 1, 'user', ?, NULL, ?, 100, 100, NULL)").run(legacyRevision, legacyEntry, invalid ? '{invalid' : snapshot, legacyDevice)
    db.prepare(`INSERT INTO taste_suppressions VALUES (?, NULL, ?, 'Legacy rejection', 'workspace', ?, ?, 1, 500, 500, NULL)`)
      .run(legacySuppression, 'a'.repeat(64), orphanOwner, legacyDevice)
    db.prepare("INSERT INTO taste_evidence VALUES ('evidence-legacy', ?, 'session-old', 1, 2, 'Private evidence', 'explicit_preference', 100, 'source-legacy')").run(legacyEntry)
    db.exec("INSERT INTO capture_cursors VALUES ('session-old', 2, 100); INSERT INTO child_taste_slices VALUES ('child-old', 'Private frozen slice');")
    if (!tombstone) db.prepare('INSERT INTO taste_fts VALUES (?, ?, ?, ?, ?, ?, ?)').run(legacyEntry, ...Object.values(legacyTuple), '', 'writing')
    for (const binding of bindings) db.prepare('INSERT INTO workspace_bindings VALUES (?, ?, ?, 100)').run(...binding)
    return snapshot
  } finally { db.close() }
}
