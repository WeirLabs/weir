import { TASTE_SCOPES, TASTE_TIERS, TASTE_STATUSES, TASTE_ACTORS } from './contracts.js'

export const CURRENT_SCHEMA_VERSION = 3
const sqlEnum = values => values.map(value => `'${value}'`).join(', ')
const scopeCheck = `CHECK ((scope = 'global' AND repo_key IS NULL) OR (scope = 'workspace' AND repo_key IS NOT NULL))`

export const SCHEMA_V1 = `
  -- Authoritative, syncable data. Workspace paths and evidence stay local.
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE taste_entries (
    entry_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN (${sqlEnum(TASTE_SCOPES)})),
    repo_key TEXT, repo_label TEXT,
    when_text TEXT NOT NULL, prefer_text TEXT NOT NULL, over_text TEXT NOT NULL, because_text TEXT NOT NULL,
    exceptions_json TEXT NOT NULL, categories_json TEXT NOT NULL,
    tier TEXT NOT NULL CHECK (tier IN (${sqlEnum(TASTE_TIERS)})),
    status TEXT NOT NULL CHECK (status IN (${sqlEnum(TASTE_STATUSES)})),
    user_locked INTEGER NOT NULL CHECK (user_locked IN (0, 1)),
    reinforcements INTEGER NOT NULL DEFAULT 0,
    applied_count INTEGER NOT NULL DEFAULT 0, recall_count INTEGER NOT NULL DEFAULT 0,
    overridden_count INTEGER NOT NULL DEFAULT 0,
    pending_suggestions_json TEXT NOT NULL DEFAULT '[]',
    origin_device_id TEXT NOT NULL, revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
    ${scopeCheck}
  );
  CREATE INDEX taste_entries_visibility ON taste_entries(scope, repo_key, status, tier) WHERE deleted_at IS NULL;
  CREATE TABLE taste_revisions (
    revision_id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES taste_entries ON DELETE CASCADE,
    revision INTEGER NOT NULL, actor TEXT NOT NULL CHECK (actor IN (${sqlEnum(TASTE_ACTORS)})),
    snapshot_json TEXT NOT NULL, summary TEXT, origin_device_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
    UNIQUE(entry_id, revision)
  );
  -- A suppression can survive permanent deletion of the source entry.
  CREATE TABLE taste_suppressions (
    suppression_id TEXT PRIMARY KEY, entry_id TEXT, fingerprint TEXT NOT NULL, summary_text TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN (${sqlEnum(TASTE_SCOPES)})), repo_key TEXT,
    origin_device_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
    ${scopeCheck}
  );
  CREATE UNIQUE INDEX taste_suppressions_entry ON taste_suppressions(entry_id) WHERE deleted_at IS NULL;
  CREATE INDEX taste_suppressions_match ON taste_suppressions(scope, repo_key, fingerprint) WHERE deleted_at IS NULL;

  -- Derived indexes and device-local runtime state.
  CREATE VIRTUAL TABLE taste_fts USING fts5(
    entry_id UNINDEXED, when_text, prefer_text, over_text, because_text, exceptions_text, categories_text,
    tokenize='unicode61'
  );
  CREATE TABLE workspace_bindings (
    workspace_key TEXT PRIMARY KEY, repo_key TEXT NOT NULL, repo_label TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE taste_evidence (
    evidence_id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES taste_entries ON DELETE CASCADE,
    session_id TEXT, seq_start INTEGER, seq_end INTEGER, excerpt TEXT NOT NULL,
    trigger_kind TEXT NOT NULL, created_at INTEGER NOT NULL, legacy_source_key TEXT UNIQUE
  );
  CREATE INDEX taste_evidence_entry ON taste_evidence(entry_id);
  CREATE TABLE session_auto_answer (
    root_session_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    source TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE capture_cursors (session_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL, last_extracted_at INTEGER);
  CREATE TABLE auto_answer_cases (
    case_id TEXT PRIMARY KEY, root_session_id TEXT NOT NULL, call_id TEXT, workspace_key TEXT NOT NULL,
    questions_json TEXT NOT NULL, proposed_answers_json TEXT, final_answers_json TEXT, rationale TEXT,
    cited_entry_ids_json TEXT, state TEXT NOT NULL, grace_ms INTEGER, grace_deadline_at INTEGER,
    feedback_state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX auto_answer_cases_session ON auto_answer_cases(root_session_id, created_at DESC);
  CREATE TABLE child_taste_slices (child_id TEXT PRIMARY KEY, slice TEXT NOT NULL);
`

// Additive, device-local migration. Both fresh and v1 databases use this DDL.
export const SCHEMA_V2_ADDITIONS = `
  CREATE TABLE IF NOT EXISTS taste_doc_suggestions (
    suggestion_id TEXT PRIMARY KEY,
    repo_key TEXT,
    repo_label TEXT,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    target_doc TEXT NOT NULL,
    session_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS taste_doc_suggestions_visibility ON taste_doc_suggestions(status, repo_key, created_at DESC);
  CREATE INDEX IF NOT EXISTS taste_evidence_session ON taste_evidence(entry_id, session_id);
`

export const SCHEMA_V3_ADDITIONS = `
  ALTER TABLE auto_answer_cases ADD COLUMN correction_note TEXT;
  CREATE UNIQUE INDEX auto_answer_cases_call ON auto_answer_cases(root_session_id, call_id);
`
