// Test-only snapshot of the three legacy tables read by the Taste importer.
// Create only fresh fixtures here; the importer itself opens them read-only.
export function createLegacyDecisionSchema(db, version) {
  if (version !== 1 && version !== 2) throw new RangeError('Expected a legacy schema version (1 or 2)')
  const namespace = version === 1 ? 'workspace_key TEXT NOT NULL' : 'legacy_origin_alias TEXT'
  const zones = version === 1 ? '' : ", zone TEXT NOT NULL DEFAULT 'workspace', namespace_workspace_key TEXT"
  const envelope = 'schema_version INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL'
  db.exec(`
    CREATE TABLE agent_profiles (
      agent_id TEXT PRIMARY KEY, ${namespace}, name TEXT NOT NULL, state TEXT NOT NULL,
      scope_json TEXT NOT NULL, user_desc_rev INTEGER NOT NULL, generated_desc_rev INTEGER NOT NULL DEFAULT 0,
      chain_json TEXT NOT NULL, archived_at INTEGER, ${envelope}
    );
    CREATE TABLE agent_profile_revisions (
      agent_id TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL,
      text TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (agent_id, kind, revision)
    );
    CREATE TABLE memory_snapshots (
      snapshot_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, version INTEGER NOT NULL,
      parent_snapshot_id TEXT, state TEXT NOT NULL, principles_json TEXT NOT NULL,
      generated_description_json TEXT NOT NULL, learning_run_id TEXT, ${envelope}${zones}
    );
    PRAGMA user_version=${version};
  `)
}
