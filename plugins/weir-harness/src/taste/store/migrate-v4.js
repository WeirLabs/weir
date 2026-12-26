import { safeOwnerName, putOwner } from './owners.js'
import { canonicalWorkspace } from './repo-key.js'
import { probeGit } from './git-probe.js'
import { legacyOwnerFields } from './legacy-owner.js'

// Caller owns the schema transaction. Read the legacy authority before dropping
// any columns, and never update an immutable revision's serialized bytes.
export function migrateOwners(db, evidence) {
  db.exec(`CREATE TABLE taste_owners (owner_id TEXT PRIMARY KEY, name TEXT NOT NULL, git_hint TEXT);
    CREATE INDEX taste_owners_hint ON taste_owners(git_hint) WHERE git_hint IS NOT NULL;
    ALTER TABLE workspace_bindings RENAME TO old_workspace_bindings;
    CREATE TABLE workspace_bindings (
      owner_id TEXT PRIMARY KEY REFERENCES taste_owners(owner_id),
      workspace_id TEXT UNIQUE, path TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK (source IN ('manual', 'session', 'legacy', 'git'))
    );`)
  const note = (ownerId, label, gitHint = null) => {
    if (ownerId !== null) putOwner(db, { ownerId, name: safeOwnerName(label), gitHint })
  }
  const bindings = db.prepare('SELECT * FROM old_workspace_bindings ORDER BY workspace_key').all()
  const byOwner = Map.groupBy(bindings, row => row.repo_key)
  const paths = bindings.map((row, i) => evidence ? evidence[i]?.path : canonicalWorkspace(row.workspace_key))
  const pathCounts = Map.groupBy(paths, path => path)
  const bind = db.prepare('INSERT INTO workspace_bindings VALUES (?, NULL, ?, ?)')
  for (const [i, row] of bindings.entries()) {
    const path = paths[i]
    const result = evidence ? evidence[i]?.git : path && probeGit(path)
    const fromOrigin = result?.hint === row.repo_key
    note(row.repo_key, row.repo_label, fromOrigin ? result.hint : null)
    // Unreadable metadata does not prove this was a path-based legacy key.
    if (!result || result.status === 'unknown') continue
    // A v3 origin key described every clone. Preserve the local handoff for
    // headless use, but require a fresh Git match once the registry is present.
    if (byOwner.get(row.repo_key).length === 1 && pathCounts.get(path).length === 1) bind.run(row.repo_key, path, fromOrigin ? 'git' : 'legacy')
  }
  for (const table of ['taste_entries', 'taste_doc_suggestions', 'taste_suppressions']) {
    const label = table === 'taste_suppressions' ? 'NULL AS repo_label' : 'repo_label'
    for (const row of db.prepare(`SELECT DISTINCT repo_key, ${label} FROM ${table} ORDER BY repo_key, repo_label`).iterate()) note(row.repo_key, row.repo_label)
  }
  for (const row of db.prepare('SELECT snapshot_json FROM taste_revisions ORDER BY entry_id, revision').iterate()) {
    legacyOwnerFields(JSON.parse(row.snapshot_json), note)
  }
  const update = db.prepare('UPDATE taste_entries SET pending_suggestions_json=? WHERE entry_id=?')
  for (const row of db.prepare("SELECT entry_id, pending_suggestions_json FROM taste_entries WHERE pending_suggestions_json <> '[]'").all()) {
    const { pendingSuggestions } = legacyOwnerFields({ pendingSuggestions: JSON.parse(row.pending_suggestions_json) }, note)
    update.run(JSON.stringify(pendingSuggestions), row.entry_id)
  }
  db.exec(`ALTER TABLE taste_entries RENAME COLUMN repo_key TO owner_id;
    ALTER TABLE taste_entries DROP COLUMN repo_label;
    ALTER TABLE taste_suppressions RENAME COLUMN repo_key TO owner_id;
    ALTER TABLE taste_doc_suggestions RENAME COLUMN repo_key TO owner_id;
    ALTER TABLE taste_doc_suggestions DROP COLUMN repo_label;
    DROP TABLE old_workspace_bindings;
    PRAGMA user_version=4;`)
}
