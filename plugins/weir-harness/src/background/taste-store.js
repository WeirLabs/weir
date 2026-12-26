import { context, commit } from '../taste/store/capture.js'
import { TasteAutoAnswerStore } from '../taste/store/auto-answer.js'
import { retrieveRelevantTaste } from '../taste/auto-answer/evaluator.js'
import { readLegacy } from '../taste/migration/legacy-decision.js'
import { DatabaseSync } from 'node:sqlite'
import { lstatSync, mkdirSync, realpathSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validProfile, validRoot } from './validation.js'
import { paged, MAX_ROWS_BYTES, PAGE, errors, tasteResult } from './taste-contract.js'
import { initialize, supportedVersion } from '../taste/store/db.js'
import { CURRENT_SCHEMA_VERSION } from '../taste/store/schema.js'
import { TasteEntriesStore } from '../taste/store/entries.js'
import { LIVE_STATUSES, TasteContractError } from '../taste/store/contracts.js'
import { createRuntimeTasteView } from '../taste/runtime-visibility.js'
import { WorkspaceStore, ownerFor } from '../taste/store/workspaces.js'
import { computeDecayHints, exportJsonBackup, exportMarkdown, tasteExportMetadata, TASTE_EXPORT_DIR, writeTasteExportFile } from '../taste/store/export.js'
import { exportSyncOps, importSyncOps } from '../taste/store/sync.js'
import { renderChildTasteSlice } from '../taste/injection/slice.js'
import { summarizeTasteCard } from '../taste/injection/card.js'
import { randomUUID, createHash } from 'node:crypto'
import { encode } from './frame.js'

// Volatile, bounded staging. Helpers are profile-affine. Loss of a process or
// an intermediate frame can only abort the transfer, never commit a prefix.
const transfers = new Map()
function begin(transfer, kind, content = '') {
  if (transfers.size >= 2 || transfers.has(transfer)) throw new TasteContractError('STORE_BUSY')
  const timer = setTimeout(() => transfers.delete(transfer), 5500)
  timer.unref()
  transfers.set(transfer, { kind, content, next: 0, timer })
}
function pageOf({ transfer, page }, kind, finish) {
  const item = transfers.get(transfer)
  if (item?.kind !== kind || page !== item.next) throw new TasteContractError('STALE')
  item.next++
  if (finish) { transfers.delete(transfer); clearTimeout(item.timer) }
  return item
}

function storage({ home, name }, directory) {
  if (!validProfile(home, name) || (directory !== undefined && !validRoot(directory))) throw new Error('INVALID')
  const root = directory ?? join(home, 'weir', 'profiles', name, 'taste')
  const path = join(root, 'taste.db')
  let exists = false
  for (const suffix of ['', '-shm', '-wal', '-journal']) {
    const stat = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw new Error('INVALID')
    if (!suffix) exists = true
    if (!exists) throw new Error('INVALID')
  }
  return { path, root, exists }
}

function overview(store, workspace, config) {
    const view = createRuntimeTasteView(store, workspace?.ownerId)
    const entries = view.list()
    const counts = { active: 0, trial: 0, candidate: 0, disabled: 0, rejected: 0, pendingSuggestions: 0,
      docSuggestions: view.listDocSuggestions().length }
    for (const entry of entries) {
      counts[entry.status]++
      counts.pendingSuggestions += entry.pendingSuggestions.length
    }
    const { tasteLearningEnabled, tasteAutoAnswerDefault, tasteHotMaxEntries, tasteHotMaxTokens } = config
    const hotCard = summarizeTasteCard({ entries, enabled: tasteLearningEnabled, hotMaxEntries: tasteHotMaxEntries, hotMaxTokens: tasteHotMaxTokens })
    return { workspace, counts, hotCard, decayHints: computeDecayHints(entries), storeVersion: store.storeVersion(), tasteLearningEnabled, tasteAutoAnswerDefault }
 }

function fileIdentity({ format, stamp, transfer }) {
  const prefix = { markdown: 'taste-preferences', json: 'taste-backup', jsonl: 'taste-ops' }[format]
  return { prefix, extension: format === 'markdown' ? 'md' : format, stamp, nonce: transfer.slice(0, 8) }
}

function exportReceipt(root, input) {
  const { prefix, extension, stamp, nonce } = fileIdentity(input)
  const fileName = `${prefix}-${stamp}-${nonce}.${extension}`
  const directory = join(root, TASTE_EXPORT_DIR)
  const dir = lstatSync(directory, { throwIfNoEntry: false })
  if (!dir) return { saved: false }
  if (!dir.isDirectory()) throw new Error('INVALID')
  const path = join(directory, fileName)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return { saved: false }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) throw new Error('INVALID')
  return { saved: true, fileName, ...tasteExportMetadata(readFileSync(path)) }
}

function prepareExport(entries, { format, writeFile, sinceUpdatedAt, transfer, stamp }) {
  let output
  if (format === 'json') {
    const backup = exportJsonBackup(entries)
    output = { json: JSON.stringify(backup, null, 2) + '\n', counts: backup.counts }
  } else if (format === 'markdown') {
    output = exportMarkdown(entries)
  } else {
    const { jsonl, opCount, latestUpdatedAt } = exportSyncOps(entries, { sinceUpdatedAt })
    output = { jsonl, opCount, latestUpdatedAt }
  }
  const content = output[format]
  const metadata = tasteExportMetadata(content)
  const pages = Math.ceil(content.length / PAGE)
  if (pages > 1) {
    begin(transfer, 'export', content)
    transfers.get(transfer).next = 1
    output[format] = content.slice(0, PAGE)
  }
  return { output: { ...output, ...metadata, pages, fileName: null, saved: writeFile },
    file: writeFile && { content, ...fileIdentity({ format, stamp, transfer }) } }
}

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
function migrationPlan(db, version) {
  const rows = version > 0 && version < 4 ? db.prepare('SELECT * FROM workspace_bindings ORDER BY workspace_key').all() : []
  return { version, fingerprint: rows.length ? digest(rows) : null, roots: rows.map(row => row.workspace_key) }
}

function* snapshotRows(entries) {
  for (const row of entries.iterate()) {
    const { entryId, ownerId, status, prefer, revision, deletedAt, tier } = row
    yield LIVE_STATUSES.includes(status) && tier !== 'warm'
      ? { ...row, pendingSuggestions: [] } : { entryId, ownerId, status, prefer, revision, deletedAt, tier }
  }
}

// Materialize only one bounded read transaction, never a fresh OFFSET query.
let activeRead
function readPages(source, result) {
  const snapshot = source === 'tasteSnapshot'
  const rows = snapshot ? result.entries : result
  let bytes = 0, total = 0
  const batches = [[]]
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1
    total += size
    if (total > MAX_ROWS_BYTES || size > 1024 * 1024) throw new TasteContractError('STORE_BUSY')
    if (bytes + size > 1024 * 1024) { batches.push([]); bytes = 0 }
    bytes += size
    batches.at(-1).push(row)
  }
  const data = snapshot ? { ...result, entries: batches[0] } : batches[0]
  if (batches.length === 1) return { data }
  const transfer = randomUUID()
  activeRead = { transfer, source, batches, next: 1 }
  return { batch: { source, page: 0, transfer, pages: batches.length, data } }
}

function perform({ op, input }, database, legacy) {
  const { db } = database
  const entries = new TasteEntriesStore(database)
  const { rootSessionId, enabled, target, filter, fields } = input
  const version = supportedVersion(db)
  if (op === 'tasteInspect') return migrationPlan(db, version)
  if (op === 'tasteOpen') {
    const plan = migrationPlan(db, version)
    if (version !== input.version || input.fingerprint !== plan.fingerprint || input.evidence.length !== plan.roots.length) throw new TasteContractError('STALE')
    return initialize(db, input.evidence)
  }
  if (version !== CURRENT_SCHEMA_VERSION) throw new Error('STALE')
  const workspaces = new WorkspaceStore(input.targets)
  const resolveOwner = () => workspaces.saveTarget(db, target)
  const { entryId, suggestionId, options, sessionId } = input
  const cards = new TasteAutoAnswerStore(database)
  const { caseId, proof, effect, childId } = input
  const validProof = row => {
    if (!proof) return true
    const toggle = entries.getSessionAutoAnswer(row.rootSessionId)
    if (!(toggle?.enabled ?? proof.fallback) || ownerFor(db, proof.target) !== proof.ownerId) return false
    const view = createRuntimeTasteView(entries, proof.ownerId)
    return row.citedEntryIds.every(id => {
      const entry = view.get(id)
      return LIVE_STATUSES.includes(entry?.status) && entry.revision === proof.revisions[id]
    })
  }
  switch (op) {
    case 'tasteContext': return context(entries, ownerFor(db, target), input)
    case 'tasteCapture': {
      const owner = ownerFor(db, target)
      if (owner !== input.ownerId) throw new TasteContractError('STALE')
      return commit(entries, owner, target && resolveOwner, input)
    }
    case 'tasteCase': return cards.getCase(caseId)
    case 'tasteCall': return cards.caseForCall(filter)
    case 'tasteCases': return cards.listCases(filter)
    case 'tasteApplied': return input.calls.filter(callId => cards.caseForCall({ rootSessionId, callId })?.state === 'applied')
    case 'tasteCreateCase': return cards.createCase(fields, { guard: () => validProof(fields) })
    case 'tasteTransition': return cards.transitionCase(caseId, input.expectedStates, input.patch, {
      guard: row => validProof(row) && (input.patch.feedbackState !== 'acknowledged' || row.feedbackState === 'none') &&
        (input.patch.feedbackState !== 'corrected' || row.feedbackState !== 'corrected'),
      effect(db, row) {
        if (!effect) return
        const ids = row.citedEntryIds.filter(id => !effect.ids || effect.ids.includes(id))
        if (effect.field === 'acknowledge') entries.acknowledgeInTransaction(db, ids, effect.promoteTrial)
        else entries.incrementStatsInTransaction(db, ids, effect.field)
      },
    })
    case 'tasteRelevant': return retrieveRelevantTaste(createRuntimeTasteView(entries, ownerFor(db, target)), filter)
    case 'tasteRenderSlice': {
      const view = createRuntimeTasteView(entries, ownerFor(db, target))
      return renderChildTasteSlice({ ...input, entries: view.list({ statuses: LIVE_STATUSES, tier: ['hot', 'auto'] }) })
    }
    case 'tasteSlice': return db.prepare('SELECT slice FROM child_taste_slices WHERE child_id=?').get(childId)?.slice ?? ''
    case 'tasteSaveSlice': return db.prepare('INSERT INTO child_taste_slices VALUES (?, ?)').run(childId, input.slice).changes === 1
    case 'tasteReadback': {
      const hash = createHash('sha256')
      for (const table of ['meta', 'taste_entries', 'taste_revisions', 'taste_suppressions', 'taste_evidence', 'taste_doc_suggestions', 'workspace_bindings', 'taste_owners', 'auto_answer_cases']) {
        for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) hash.update(JSON.stringify(row))
      }
      return { digest: hash.digest('hex') }
    }
    case 'tastePrepare': return workspaces.prepare(db)
    case 'tasteMatch': return workspaces.commit(db, input.snapshot, input.results)
    case 'tasteHint': return workspaces.hint(db, target, input.ownerId, input.hint)
    case 'tasteLegacyImport': {
      if (!legacy.ok) return legacy
      if (digest(legacy) !== input.fingerprint) throw new TasteContractError('STALE')
      const paths = new Map(input.paths), pending = new Map()
      const rows = legacy.entries.filter(row => !target || !row.workspaceKey || paths.get(row.workspaceKey) === target.path)
      const resolveOwner = (db, cwd) => workspaces.importTarget(db, cwd, pending, paths.get(cwd) ?? null)
      return { ok: true, schemaVersion: legacy.schemaVersion, ...entries.importLegacy(rows, { resolveOwner }) }
    }
    case 'tasteInventory': return workspaces.inventory(db, target)
    case 'tastePreview': return workspaces.preview(db, input.binding)
    case 'tasteBind': return workspaces.bind(database, input.binding)
    case 'tasteOverview': return overview(entries, workspaces.effective(db, target), input.config)
    case 'tasteExport': return prepareExport(entries, input)
    case 'tasteImport': return importSyncOps(entries, (input.page ? pageOf(input, 'import', true).content : '') + input.chunk)
    case 'tasteCreate': return entries.create(fields, { resolveOwner: target ? resolveOwner : undefined })
    case 'tasteEdit': {
      const { adopt, patch, changeTarget } = input
      const current = entries.get(entryId)
      if (adopt && current?.status !== 'candidate') throw new TasteContractError('REVISION_CONFLICT')
      return entries.update(entryId, adopt ? { ...patch, status: 'active' } : patch, {
        ...options, expectedRevision: options.expectedRevision ?? (adopt ? current.revision : undefined),
        resolveOwner: changeTarget ? resolveOwner : undefined,
      })
    }
    case 'tasteList': return entries.iterate(filter)
    case 'tasteGet': return entries.get(entryId)
    case 'tasteVersion': return entries.storeVersion()
    case 'tasteRevisions': return entries.revisions(entryId)
    case 'tasteStatus': return entries.setStatus(entryId, input.status, options)
    case 'tasteRollback': return entries.rollbackRevision(entryId, input.revision)
    case 'tasteDelete': return input.hard ? entries.hardDelete(entryId) : entries.softDelete(entryId)
    case 'tasteEvidence': return entries.listEvidence(entryId)
    case 'tasteAddEvidence': return entries.addEvidence(fields)
    case 'tasteEvidenceFrom': return entries.hasEvidenceFromSession(entryId, sessionId)
    case 'tasteSuppressions': return entries.listSuppressions(filter)
    case 'tasteUnsuppress': return entries.removeSuppression(input.suppressionId)
    case 'tasteSuggestions': return entries.listDocSuggestions(filter)
    case 'tasteSuggest': return entries.addDocSuggestion(fields)
    case 'tasteDismissDoc': return entries.dismissDocSuggestion(suggestionId)
    case 'tasteResolve': return input.accept ? entries.acceptPendingSuggestion(entryId, suggestionId) : entries.dismissPendingSuggestion(entryId, suggestionId)
    case 'tasteStats': return entries.incrementStats(input.entryIds, input.field)
    case 'tasteSetToggle': return entries.setSessionAutoAnswer(rootSessionId, enabled)
    case 'tasteCursor': return entries.getCaptureCursor(sessionId)
    case 'tasteAdvance': return entries.advanceCaptureCursor(sessionId, input.lastSeq, input.lastExtractedAt)
    case 'tasteSnapshot': return { ...workspaces.snapshot(db), entries: snapshotRows(entries), version: entries.storeVersion() }
    case 'tasteDefault': return entries.initSessionAutoAnswerDefault(rootSessionId, enabled)
    case 'tasteToggle': return entries.getSessionAutoAnswer(rootSessionId)
    case 'tasteRemember': return entries.remember(fields, { resolveOwner })
    case 'tasteRecall': {
      const view = createRuntimeTasteView(entries, ownerFor(db, target))
      const rows = view.list({ ...filter, statuses: LIVE_STATUSES })
      entries.incrementStatsInTransaction(db, rows.map(e => e.entryId), 'recall_count')
      return rows
    }
    default: throw new Error('INVALID')
  }
}

// One request owns the connection. Domain helpers run inside this transaction;
// only the fixed private commit handshake can suspend it. No Host callback runs here.
export async function domainStore(message, { write }, authorize) {
  const { op, input, profile, tasteDirectory } = message
  let db, delivered = false
  try {
    if (!validProfile(profile.home, profile.name)) throw new Error('INVALID')
    if (op !== 'tasteBatch') activeRead = undefined
    if (op === 'tasteUpload') {
      if (input.page === 0) begin(input.transfer, 'import')
      const item = pageOf(input, 'import', false)
      if (item.content.length + input.chunk.length > 32 * 1024 * 1024) throw new TasteContractError('INVALID_SYNC_OPS')
      item.content += input.chunk
      return { data: input.page }
    }
    if (op === 'tasteBatch') {
      const item = activeRead
      if (!item || item.transfer !== input.transfer || item.source !== input.source || item.next !== input.page) {
        throw new TasteContractError('STALE')
      }
      if (++item.next === item.batches.length) activeRead = undefined
      return { data: { ...input, pages: item.batches.length, data: item.batches[input.page] } }
    }
    if (op === 'tastePage') {
      const offset = input.page * PAGE
      const item = pageOf(input, 'export', offset + PAGE >= transfers.get(input.transfer)?.content.length)
      return { data: item.content.slice(offset, offset + PAGE) }
    }
    const legacy = ['tasteLegacy', 'tasteLegacyImport'].includes(op) && readLegacy(join(profile.home, 'weir', 'profiles', profile.name, 'decisions', 'decision.db'))
    if (op === 'tasteLegacy') return { data: legacy.ok ? { ok: true, schemaVersion: legacy.schemaVersion,
      count: legacy.entries.length, roots: [...new Set(legacy.entries.map(e => e.workspaceKey).filter(Boolean))], fingerprint: digest(legacy) } : legacy }
    const { root, exists, path } = storage(profile, tasteDirectory)
    if (!exists && op === 'tasteInspect') return { data: null }
    if (!exists && (op !== 'tasteOpen' || input.version !== 0)) throw new Error('MISSING')
    if (!exists) mkdirSync(root, { recursive: true, mode: 0o700 })
    const canonical = realpathSync.native(root)
    if (canonical !== (tasteDirectory ? root : join(realpathSync.native(profile.home), 'weir', 'profiles', profile.name, 'taste'))) throw new Error('INVALID')
    if (op === 'tasteExportReceipt') return { data: exportReceipt(root, input) }
    if (op === 'tasteExport' && input.writeFile && exportReceipt(root, input).saved) throw new TasteContractError('EXPORT_WRITE_FAILED')
    if (write && !(lstatSync(root).mode & 0o200)) throw new Error('INVALID')
    if (write && exists) {
      const check = new DatabaseSync(path, { readOnly: true })
      try { supportedVersion(check) } finally { check.close() }
    }
    db = new DatabaseSync(path, { readOnly: !write, enableLoadExtension: false })
    db.exec('PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
    if (op === 'tasteOpen') db.exec('PRAGMA journal_mode=WAL')
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    const prepared = await perform(message, { db, write: mutate => mutate(db) }, legacy)
    const result = paged.has(op) ? readPages(op, prepared) : { data: op === 'tasteExport' ? prepared.output : prepared }
    if (!tasteResult(op, result, input)) throw new Error('INVALID')
    encode({ id: message.id, ok: true, value: result })
    if (write) { await authorize(); delivered = true }
    db.exec('COMMIT')
    if (op === 'tasteExport' && prepared.file) {
      try { result.data.fileName = writeTasteExportFile(join(root, TASTE_EXPORT_DIR), prepared.file).name }
      catch { return { error: 'EXPORT_WRITE_FAILED' } }
    }
    return result
  } catch (error) {
    activeRead = undefined
    if (delivered) throw error
    if (db?.isTransaction) db.exec('ROLLBACK')
    const code = error instanceof TasteContractError && errors.has(error.code) ? error.code : error?.errcode === 5 ? 'STORE_BUSY' : 'STORE_UNAVAILABLE'
    // A rejected write is a confirmed no-op, not a lost commit receipt.
    if (write) await authorize()
    return { error: code }
  } finally { db?.close() }
}
