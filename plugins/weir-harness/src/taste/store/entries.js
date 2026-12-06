import { createHash, randomUUID } from 'node:crypto'
import {
  TASTE_SCOPES, TASTE_TIERS, TASTE_STATUSES, TASTE_ACTORS, TASTE_TARGET_DOCS, TasteContractError, TUPLE_LIMITS,
  canonicalEnum, canonicalText, portableText, normalizeTasteText, validateTasteTuple, validateCategories,
  validateExceptions, validateOwnerId,
} from './contracts.js'
import { legacyOwnerFields } from './legacy-owner.js'
import { ownerPredicate, requireOwner } from './owners.js'
import { deleteFtsEntry, searchTasteFts, upsertFtsEntry } from './fts.js'

const fields = {
  entryId: 'entry_id', scope: 'scope', ownerId: 'owner_id',
  when: 'when_text', prefer: 'prefer_text', over: 'over_text', because: 'because_text',
  exceptions: 'exceptions_json', categories: 'categories_json', tier: 'tier', status: 'status',
  userLocked: 'user_locked', reinforcements: 'reinforcements', appliedCount: 'applied_count',
  recallCount: 'recall_count', overriddenCount: 'overridden_count', pendingSuggestions: 'pending_suggestions_json',
  originDeviceId: 'origin_device_id', revision: 'revision', createdAt: 'created_at', updatedAt: 'updated_at', deletedAt: 'deleted_at',
}
const editable = [...Object.keys(TUPLE_LIMITS), 'exceptions', 'categories', 'scope', 'ownerId', 'tier', 'status', 'reinforcements']
const statFields = ['applied_count', 'recall_count', 'overridden_count']
const autoActor = actor => actor === 'auto_extract' || actor === 'auto_refine'
const jsonField = field => field.endsWith('_json')
const meta = (db, key) => db.prepare('SELECT value FROM meta WHERE key=?').get(key).value
const pick = (input, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(input, key) && input[key] !== undefined).map(key => [key, input[key]]))

function decode(row) {
  if (!row) return null
  return Object.fromEntries(Object.entries(fields).map(([key, col]) => [key,
    jsonField(col) ? JSON.parse(row[col]) : col === 'user_locked' ? Boolean(row[col]) : row[col]]))
}

function entryOf(db, entryId) {
  return decode(db.prepare('SELECT * FROM taste_entries WHERE entry_id=?').get(entryId))
}

function requireEntry(db, entryId, includeDeleted = false) {
  if (typeof entryId !== 'string' || !entryId) throw new TasteContractError('INVALID_INPUT', 'entryId is required.')
  const entry = entryOf(db, entryId)
  if (!entry || (!includeDeleted && entry.deletedAt !== null)) throw new TasteContractError('ENTRY_NOT_FOUND', 'Taste entry not found.')
  return entry
}

function canonicalFields(input) {
  const scope = canonicalEnum(input.scope, TASTE_SCOPES, 'scope')
  const reinforcements = input.reinforcements
  if (!Number.isSafeInteger(reinforcements) || reinforcements < 0) throw new TasteContractError('INVALID_INPUT', 'reinforcements must be a nonnegative integer.')
  return {
    ...validateTasteTuple(input),
    exceptions: validateExceptions(input.exceptions), categories: validateCategories(input.categories), scope,
    ownerId: scope === 'workspace' ? validateOwnerId(input.ownerId) : null,
    tier: canonicalEnum(input.tier, TASTE_TIERS, 'tier'), status: canonicalEnum(input.status, TASTE_STATUSES, 'status'),
    reinforcements,
  }
}

function bump(db) {
  db.exec("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key='store_version'")
}

function suppress(db, previous, entry, summary) {
  const now = entry.updatedAt
  if (previous?.status === 'rejected' && (entry.status !== 'rejected' || entry.ownerId !== previous.ownerId || tasteFingerprint(entry) !== tasteFingerprint(previous))) {
    db.prepare('UPDATE taste_suppressions SET deleted_at=?, updated_at=?, revision=revision+1 WHERE entry_id=? AND deleted_at IS NULL').run(now, now, entry.entryId)
  }
  if (entry.status !== 'rejected' || (previous?.status === 'rejected' && entry.ownerId === previous.ownerId && tasteFingerprint(entry) === tasteFingerprint(previous))) return
  db.prepare(`INSERT INTO taste_suppressions(suppression_id, entry_id, fingerprint, summary_text, scope, owner_id, origin_device_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), entry.entryId, tasteFingerprint(entry), summary ?? counterfactualText(entry), entry.scope, entry.ownerId, entry.originDeviceId, now, now)
}

export function tasteFingerprint(entry) {
  return createHash('sha256').update(JSON.stringify([entry.when, entry.prefer, entry.over].map(normalizeTasteText))).digest('hex')
}

export const counterfactualText = entry => `${entry.when} ${entry.prefer} ${entry.over}`

function optionalSeq(value, name) {
  if (value == null) return null
  if (!Number.isSafeInteger(value) || value < 0) throw new TasteContractError('INVALID_INPUT', `${name} must be a nonnegative integer.`)
  return value
}

function insertEvidence(db, entryId, input) {
  const { sessionId, seqStart, seqEnd, excerpt, triggerKind, legacySourceKey } = input
  const row = { evidenceId: randomUUID(), entryId, sessionId: sessionId == null ? null : canonicalText(sessionId, 'sessionId', 128),
    seqStart: optionalSeq(seqStart, 'seqStart'), seqEnd: optionalSeq(seqEnd, 'seqEnd'),
    excerpt: canonicalText(typeof excerpt === 'string' ? excerpt.trim().slice(0, 400) : excerpt, 'excerpt', 400),
    triggerKind: canonicalText(triggerKind, 'triggerKind', 64), createdAt: Date.now() }
  if (row.seqStart !== null && row.seqEnd !== null && row.seqEnd < row.seqStart) {
    throw new TasteContractError('INVALID_INPUT', 'seqEnd must not precede seqStart.')
  }
  db.prepare(`INSERT INTO taste_evidence(evidence_id, entry_id, session_id, seq_start, seq_end, excerpt, trigger_kind, created_at, legacy_source_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...Object.values(row), legacySourceKey == null ? null : canonicalText(legacySourceKey, 'legacySourceKey', 256))
  return row
}

const evidenceFrom = (db, entryId, sessionId) => sessionId != null && Boolean(db.prepare(
  'SELECT 1 FROM taste_evidence WHERE entry_id=? AND session_id=? LIMIT 1').get(entryId, sessionId))

const docColumns = `suggestion_id AS suggestionId, owner_id AS ownerId,
  title, content, target_doc AS targetDoc, session_id AS sessionId, status, created_at AS createdAt, updated_at AS updatedAt`

function persist(db, previous, values, actor, summary) {
  const now = Date.now()
  if (summary !== undefined) summary = portableText(summary, 'summary', 600)
  const entry = {
    entryId: randomUUID(), appliedCount: 0, recallCount: 0, overriddenCount: 0, pendingSuggestions: [],
    originDeviceId: meta(db, 'device_id'), createdAt: now, deletedAt: null,
    ...previous, ...values, revision: (previous?.revision ?? 0) + 1, updatedAt: now,
  }
  if (entry.ownerId !== null) requireOwner(db, entry.ownerId)
  const cols = Object.values(fields)
  const args = Object.entries(fields).map(([key, col]) => {
    const value = entry[key]
    return jsonField(col) ? JSON.stringify(value) : col === 'user_locked' ? Number(value) : value
  })
  db.prepare(`INSERT INTO taste_entries (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
    ON CONFLICT(entry_id) DO UPDATE SET ${cols.slice(1).map(col => `${col}=excluded.${col}`).join(', ')}`).run(...args)
  db.prepare(`INSERT INTO taste_revisions (revision_id, entry_id, revision, actor, snapshot_json, summary, origin_device_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), entry.entryId, entry.revision, actor, JSON.stringify(entry), summary ?? null, meta(db, 'device_id'), now, now)
  suppress(db, previous, entry, summary)
  upsertFtsEntry(db, entry)
  bump(db)
  return entry
}

function createEntry(db, input, actor) {
  const values = canonicalFields({ exceptions: [], categories: ['general'], tier: 'auto', scope: 'global',
    status: autoActor(actor) ? 'candidate' : 'active', reinforcements: 0, ...pick(input, editable) })
  return persist(db, null, { ...values, userLocked: actor === 'user' || input.userLocked === true }, actor, input.summary)
}

export class TasteEntriesStore {
  constructor(database) { this.database = database }

  storeVersion() { return Number(meta(this.database.db, 'store_version')) }

  create(input, { evidence, guard, resolveOwner } = {}) {
    const actor = canonicalEnum(input.actor ?? 'user', TASTE_ACTORS, 'actor')
    return this.database.write(db => {
      if (guard && !guard()) return null
      const entry = createEntry(db, resolveOwner ? { ...input, ...resolveOwner(db) } : input, actor)
      if (evidence) insertEvidence(db, entry.entryId, evidence)
      return entry
    })
  }

  // Migration's source-key check and its inserts share one commit, even when two calls race.
  importLegacy(entries, { resolveOwner } = {}) {
    return this.database.write(db => {
      const existing = db.prepare('SELECT 1 FROM taste_evidence WHERE legacy_source_key=?')
      const evidence = db.prepare(`INSERT INTO taste_evidence(evidence_id, entry_id, excerpt, trigger_kind, created_at, legacy_source_key)
        VALUES (?, ?, ?, 'legacy_decision', ?, ?)`)
      let imported = 0
      for (const { input, legacySourceKey, excerpt, workspaceKey } of entries) {
        if (existing.get(legacySourceKey)) continue
        const entry = createEntry(db, workspaceKey ? { ...input, ...resolveOwner(db, workspaceKey) } : input, 'migration')
        evidence.run(randomUUID(), entry.entryId, excerpt, entry.createdAt, legacySourceKey)
        imported++
      }
      return { imported, skipped: entries.length - imported }
    })
  }

  update(entryId, patch, { actor = 'user', expectedRevision, summary, evidence, guard, resolveOwner } = {}) {
    canonicalEnum(actor, TASTE_ACTORS, 'actor')
    return this.database.write(db => {
      const entry = requireEntry(db, entryId)
      if (guard && !guard(entry)) return null
      if (expectedRevision !== undefined && entry.revision !== expectedRevision) throw new TasteContractError('REVISION_CONFLICT', 'The taste entry has changed. Reload it and try again.')
      const fields = { ...pick(patch, editable), ...resolveOwner?.(db, entry) }
      if (patch.addExceptions !== undefined) fields.exceptions = validateExceptions([...entry.exceptions, ...validateExceptions(patch.addExceptions)])
      const values = canonicalFields({ ...entry, ...fields })
      if (evidence) insertEvidence(db, entryId, evidence)
      if (entry.userLocked && autoActor(actor)) {
        const proposed = Object.fromEntries(Object.keys(fields).filter(key => JSON.stringify(entry[key]) !== JSON.stringify(values[key])).map(key => [key, values[key]]))
        const { reinforcements = entry.reinforcements, ...suggestion } = proposed
        if (Object.keys(suggestion).length === 0 && reinforcements === entry.reinforcements) return entry
        let pendingSuggestions = entry.pendingSuggestions
        if (Object.keys(suggestion).length && !pendingSuggestions.some(item => JSON.stringify(item.patch) === JSON.stringify(suggestion))) {
          pendingSuggestions = [...pendingSuggestions, { suggestionId: randomUUID(), actor, patch: suggestion, createdAt: Date.now() }]
        }
        if (pendingSuggestions === entry.pendingSuggestions && reinforcements === entry.reinforcements) return entry
        return persist(db, entry, { pendingSuggestions, reinforcements }, actor, summary)
      }
      if (autoActor(actor) && Object.keys(fields).every(key => JSON.stringify(entry[key]) === JSON.stringify(values[key]))) return entry
      return persist(db, entry, { ...values, userLocked: entry.userLocked || actor === 'user' }, actor, summary)
    })
  }

  addEvidence({ entryId, ...evidence }) {
    return this.database.write(db => insertEvidence(db, requireEntry(db, entryId).entryId, evidence))
  }

  listEvidence(entryId) {
    if (typeof entryId !== 'string' || !entryId) return []
    return this.database.db.prepare(`SELECT evidence_id AS evidenceId, entry_id AS entryId, session_id AS sessionId,
      seq_start AS seqStart, seq_end AS seqEnd, excerpt, trigger_kind AS triggerKind, created_at AS createdAt
      FROM taste_evidence WHERE entry_id=? ORDER BY created_at DESC, rowid DESC`).all(entryId).map(row => ({ ...row }))
  }

  hasEvidenceFromSession(entryId, sessionId) {
    return typeof entryId === 'string' && typeof sessionId === 'string' && evidenceFrom(this.database.db, entryId, sessionId)
  }

  reinforceEntry(entryId, evidence, { guard } = {}) {
    return this.database.write(db => {
      const entry = requireEntry(db, entryId)
      const unchanged = { entry, promotedToTrial: false, reinforced: false }
      if (entry.status === 'rejected' || entry.status === 'disabled' || (guard && !guard(entry))) return unchanged
      const sessionId = evidence.sessionId == null ? null : canonicalText(evidence.sessionId, 'sessionId', 128)
      const reinforced = sessionId !== null && !evidenceFrom(db, entryId, sessionId)
      insertEvidence(db, entryId, { ...evidence, sessionId })
      if (!reinforced) return unchanged
      const reinforcements = entry.reinforcements + 1
      const promotedToTrial = entry.status === 'candidate' && reinforcements >= 2
      const updated = persist(db, entry, { reinforcements, status: promotedToTrial ? 'trial' : entry.status }, 'auto_extract')
      return { entry: updated, promotedToTrial, reinforced }
    })
  }

  getCaptureCursor(sessionId) {
    const id = canonicalText(sessionId, 'sessionId', 128)
    const row = this.database.db.prepare(`SELECT session_id AS sessionId, last_seq AS lastSeq, last_extracted_at AS lastExtractedAt
      FROM capture_cursors WHERE session_id=?`).get(id)
    return row ? { ...row } : null
  }

  advanceCaptureCursor(sessionId, lastSeq, lastExtractedAt) {
    const id = canonicalText(sessionId, 'sessionId', 128)
    if (lastSeq == null) throw new TasteContractError('INVALID_INPUT', 'lastSeq is required.')
    return this.database.write(db => {
      db.prepare(`INSERT INTO capture_cursors(session_id, last_seq, last_extracted_at) VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET last_seq=MAX(capture_cursors.last_seq, excluded.last_seq),
          last_extracted_at=COALESCE(MAX(capture_cursors.last_extracted_at, excluded.last_extracted_at),
            capture_cursors.last_extracted_at, excluded.last_extracted_at)`)
        .run(id, optionalSeq(lastSeq, 'lastSeq'), optionalSeq(lastExtractedAt, 'lastExtractedAt'))
      return this.getCaptureCursor(id)
    })
  }

  addDocSuggestion({ ownerId, title, content, targetDoc, sessionId }, { guard, resolveOwner } = {}) {
    const now = Date.now()
    const suggestion = { suggestionId: randomUUID(), ownerId: ownerId == null ? null : validateOwnerId(ownerId),
      title: portableText(title, 'title', 160),
      content: portableText(content, 'content', 4000), targetDoc: canonicalEnum(targetDoc, TASTE_TARGET_DOCS, 'targetDoc'),
      sessionId: sessionId == null ? null : canonicalText(sessionId, 'sessionId', 128), status: 'pending', createdAt: now, updatedAt: now }
    return this.database.write(db => {
      if (guard && !guard()) return null
      if (resolveOwner) suggestion.ownerId = resolveOwner(db).ownerId
      if (suggestion.ownerId !== null) requireOwner(db, suggestion.ownerId)
      db.prepare(`INSERT INTO taste_doc_suggestions(suggestion_id, owner_id, title, content, target_doc, session_id, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...Object.values(suggestion))
      return suggestion
    })
  }

  listDocSuggestions({ ownerId, includeGlobal, status = 'pending' } = {}) {
    canonicalEnum(status, ['pending', 'dismissed'], 'status')
    const { clause, params } = ownerPredicate('owner_id', ownerId, includeGlobal)
    return this.database.db.prepare(`SELECT ${docColumns} FROM taste_doc_suggestions
      WHERE status=? AND ${clause} ORDER BY created_at DESC, rowid DESC`).all(status, ...params).map(row => ({ ...row }))
  }

  dismissDocSuggestion(suggestionId) {
    const id = canonicalText(suggestionId, 'suggestionId', 128)
    return this.database.write(db => {
      const { changes } = db.prepare(`UPDATE taste_doc_suggestions SET status='dismissed', updated_at=?
        WHERE suggestion_id=? AND status='pending'`).run(Date.now(), id)
      return { suggestionId: id, dismissed: Boolean(changes) }
    })
  }

  remember(input, { resolveOwner } = {}) {
    return this.database.write(db => {
      const values = canonicalFields({ exceptions: [], categories: ['general'], tier: 'auto', scope: 'global',
        reinforcements: 0, ...pick(input, editable), ...resolveOwner?.(db), status: 'active' })
      const match = searchTasteFts(db, { ownerId: values.ownerId, scopes: [values.scope] }).map(decode)
        .find(entry => ['active', 'trial', 'candidate'].includes(entry.status) &&
          normalizeTasteText(entry.when) === normalizeTasteText(values.when) && normalizeTasteText(entry.prefer) === normalizeTasteText(values.prefer) &&
          normalizeTasteText(entry.over) === normalizeTasteText(values.over))
      if (!match) return createEntry(db, values, 'user')
      return persist(db, match, {
        ...values, tier: input.tier ?? match.tier, categories: input.categories === undefined ? match.categories : values.categories,
        exceptions: validateExceptions([...match.exceptions, ...values.exceptions]), reinforcements: match.reinforcements, userLocked: true,
      }, 'user')
    })
  }

  setStatus(entryId, status, options) {
    return this.update(entryId, { status: canonicalEnum(status, TASTE_STATUSES, 'status') }, options)
  }
  setTier(entryId, tier) { return this.update(entryId, { tier: canonicalEnum(tier, TASTE_TIERS, 'tier') }) }

  rollbackRevision(entryId, targetRevision) {
    return this.database.write(db => {
      const entry = requireEntry(db, entryId, true)
      if (!Number.isSafeInteger(targetRevision) || targetRevision < 1) throw new TasteContractError('INVALID_INPUT', 'targetRevision must be a positive integer.')
      const row = db.prepare('SELECT snapshot_json FROM taste_revisions WHERE entry_id=? AND revision=?').get(entryId, targetRevision)
      if (!row) throw new TasteContractError('REVISION_NOT_FOUND', 'Taste revision not found.')
      const snapshot = legacyOwnerFields(JSON.parse(row.snapshot_json))
      return persist(db, entry, { ...canonicalFields(snapshot), userLocked: true, deletedAt: snapshot.deletedAt,
        pendingSuggestions: snapshot.pendingSuggestions }, 'user', 'Restored an earlier revision.')
    })
  }

  softDelete(entryId) {
    return this.database.write(db => {
      const entry = requireEntry(db, entryId, true)
      return entry.deletedAt !== null ? entry : persist(db, entry, { deletedAt: Date.now() }, 'user')
    })
  }

  hardDelete(entryId) {
    return this.database.write(db => {
      requireEntry(db, entryId, true)
      deleteFtsEntry(db, entryId)
      db.prepare('DELETE FROM taste_entries WHERE entry_id=?').run(entryId)
      bump(db)
      return { entryId, deleted: true }
    })
  }

  list(filter = {}) {
    return searchTasteFts(this.database.db, {
      ...filter, query: filter.query ?? filter.search, scopes: filter.scopes ?? filter.scope, statuses: filter.statuses ?? filter.status,
      categories: filter.categories ?? filter.category,
    }).map(decode)
  }

  get(entryId) {
    return typeof entryId === 'string' && entryId ? entryOf(this.database.db, entryId) : null
  }

  revisions(entryId) {
    if (typeof entryId !== 'string' || !entryId) return []
    return this.database.db.prepare(`SELECT revision_id AS revisionId, entry_id AS entryId, revision, actor,
      snapshot_json, summary, origin_device_id AS originDeviceId, created_at AS createdAt
      FROM taste_revisions WHERE entry_id=? ORDER BY revision DESC`).all(entryId).map(({ snapshot_json, ...row }) => ({ ...row, snapshot: legacyOwnerFields(JSON.parse(snapshot_json)) }))
  }

  listSuppressions({ ownerId, includeGlobal } = {}) {
    const { clause, params } = ownerPredicate('owner_id', ownerId, includeGlobal)
    return this.database.db.prepare(`SELECT suppression_id AS suppressionId, entry_id AS entryId, fingerprint, summary_text AS summary,
      scope, owner_id AS ownerId, origin_device_id AS originDeviceId, revision, created_at AS createdAt, updated_at AS updatedAt
      FROM taste_suppressions WHERE deleted_at IS NULL AND ${clause}
      ORDER BY created_at DESC, suppression_id`).all(...params).map(row => ({ ...row }))
  }

  removeSuppression(suppressionId) {
    canonicalText(suppressionId, 'suppressionId', 128)
    return this.database.write(db => {
      const now = Date.now()
      const { changes } = db.prepare(`UPDATE taste_suppressions SET deleted_at=?, updated_at=?, revision=revision+1
        WHERE suppression_id=? AND deleted_at IS NULL`).run(now, now, suppressionId)
      if (changes) bump(db)
      return { suppressionId, removed: Boolean(changes) }
    })
  }

  #resolveSuggestion(entryId, suggestionId, accept) {
    return this.database.write(db => {
      const entry = requireEntry(db, entryId)
      const suggestion = entry.pendingSuggestions.find(item => item.suggestionId === suggestionId)
      if (!suggestion) throw new TasteContractError('SUGGESTION_NOT_FOUND', 'Taste suggestion not found.')
      const fields = accept ? canonicalFields({ ...entry, ...suggestion.patch, exceptions: suggestion.patch.exceptions === undefined
        ? entry.exceptions : [...new Set([...entry.exceptions, ...suggestion.patch.exceptions])] }) : {}
      return persist(db, entry, { ...fields, userLocked: true,
        pendingSuggestions: entry.pendingSuggestions.filter(item => item.suggestionId !== suggestionId) }, 'user')
    })
  }

  acceptPendingSuggestion(entryId, suggestionId) { return this.#resolveSuggestion(entryId, suggestionId, true) }
  dismissPendingSuggestion(entryId, suggestionId) { return this.#resolveSuggestion(entryId, suggestionId, false) }

  incrementStats(entryIds, field) {
    canonicalEnum(field, statFields, 'stat field')
    return this.database.write(db => this.incrementStatsInTransaction(db, entryIds, field))
  }

  incrementStatsInTransaction(db, entryIds, field) {
    canonicalEnum(field, statFields, 'stat field')
    const update = db.prepare(`UPDATE taste_entries SET ${field}=${field}+1 WHERE entry_id=? AND deleted_at IS NULL`)
    let count = 0
    for (const id of new Set(entryIds)) count += Number(update.run(id).changes)
    // Only applied_count changes Tier 1 ranking. Recall telemetry never busts the prompt cache.
    if (count && field === 'applied_count') bump(db)
    return count
  }

  acknowledgeInTransaction(db, entryIds, promoteTrial) {
    for (const id of new Set(entryIds)) {
      const entry = entryOf(db, id)
      if (!entry || entry.deletedAt !== null) continue
      const status = promoteTrial && entry.status === 'trial' ? 'active' : entry.status
      persist(db, entry, { reinforcements: entry.reinforcements + 1, status,
        userLocked: entry.userLocked || status !== entry.status }, 'user')
    }
  }

  getSessionAutoAnswer(rootSessionId) {
    const id = canonicalText(rootSessionId, 'rootSessionId', 128)
    const row = this.database.db.prepare('SELECT enabled, source, updated_at AS updatedAt FROM session_auto_answer WHERE root_session_id=?').get(id)
    return row ? { ...row, rootSessionId: id, enabled: Boolean(row.enabled) } : null
  }

  #writeSession(rootSessionId, enabled, source, init) {
    const id = canonicalText(rootSessionId, 'rootSessionId', 128)
    if (typeof enabled !== 'boolean') throw new TasteContractError('INVALID_INPUT', 'enabled must be a boolean.')
    return this.database.write(db => {
      db.prepare(`INSERT INTO session_auto_answer VALUES (?, ?, ?, ?) ON CONFLICT(root_session_id) ${init
        ? 'DO NOTHING' : 'DO UPDATE SET enabled=excluded.enabled, source=excluded.source, updated_at=excluded.updated_at'}`)
        .run(id, Number(enabled), source, Date.now())
      return this.getSessionAutoAnswer(id)
    })
  }

  initSessionAutoAnswerDefault(rootSessionId, enabled) { return this.#writeSession(rootSessionId, enabled, 'default', true) }
  setSessionAutoAnswer(rootSessionId, enabled) { return this.#writeSession(rootSessionId, enabled, 'user', false) }
}
