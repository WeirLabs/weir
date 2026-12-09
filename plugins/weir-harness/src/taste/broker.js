import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { LIVE_STATUSES, TASTE_CATEGORIES, TASTE_SCOPES, TASTE_TIERS, TasteContractError, canonicalEnum, canonicalText } from './store/contracts.js'
import { openTasteDatabase } from './store/db.js'
import { TasteEntriesStore } from './store/entries.js'
import { computeDecayHints, exportJsonBackup, exportMarkdown, tasteExportMetadata, TASTE_EXPORT_DIR, writeTasteExportFile } from './store/export.js'
import { exportSyncOps, importSyncOps } from './store/sync.js'
import { TasteWorkspaces } from './workspaces.js'
import { createRuntimeTasteView } from './runtime-visibility.js'
import { inspectLegacyDecisionDb, importLegacyDecisionDb } from './migration/legacy-decision.js'
import { selectTasteCardSnapshot, renderTasteDelta, summarizeTasteCard, DEFAULT_HOT_MAX_ENTRIES, DEFAULT_HOT_MAX_TOKENS } from './injection/prompt.js'
import { renderChildTasteSlice } from './injection/slice.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { TasteCaptureScheduler } from './capture/scheduler.js'
import { TasteNotificationFeed } from './capture/notify.js'
import { TasteAutoAnswerStore } from './store/auto-answer.js'
import { buildRecentSummary, evaluateAutoAnswer, retrieveRelevantTaste } from './auto-answer/evaluator.js'
import { GraceCardCoordinator } from './auto-answer/grace-card.js'
import { resolveTasteModelRoute, withTasteDeadline } from './sidecar.js'

export const TASTE_DEFAULTS = Object.freeze({
  tasteLearningEnabled: true, tasteAutoAnswerDefault: true, tasteHotMaxEntries: DEFAULT_HOT_MAX_ENTRIES,
  tasteHotMaxTokens: DEFAULT_HOT_MAX_TOKENS, tasteGraceMinMs: 3000, tasteGraceMaxMs: 10000,
  tasteTimeoutMs: 30000, tasteStorePath: '',
})
const editable = ['when', 'prefer', 'over', 'because', 'exceptions', 'categories', 'tier']
const editableOf = input => Object.fromEntries(editable.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]))

export class TasteBroker {
  #database = null
  #entries = null
  #autoAnswerStore = null
  #graceCoordinator = null
  #lifetime = new AbortController()
  #sessionBaselines = new WeakMap()
  #closed = false
  #closing
  #storePath

  constructor({ profileContext, config, agents, sessionQuery, workspaceRegistry, llm, debounceMs, onNotify, audit = () => {} } = {}) {
    this.profileContext = profileContext
    this.readConfig = typeof config === 'function' ? config : () => config
    this.agents = agents
    this.sessionQuery = sessionQuery
    this.workspaces = new TasteWorkspaces({ getRegistry: typeof workspaceRegistry === 'function' ? workspaceRegistry : () => workspaceRegistry, agents, sessionQuery })
    this.llm = llm
    this.audit = audit
    this.#storePath = this.config().tasteStorePath
    this.notifications = new TasteNotificationFeed({ onNotify })
    this.scheduler = new TasteCaptureScheduler({ broker: this, llm, debounceMs })
  }

  config() { return { ...TASTE_DEFAULTS, ...this.readConfig(), ...(this.#storePath === undefined ? {} : { tasteStorePath: this.#storePath }) } }

  #profileDirectory() {
    const { home, name } = this.profileContext ?? {}
    if (typeof home !== 'string' || !isAbsolute(home) || typeof name !== 'string' || !name || /[/\\]/.test(name) || name === '.' || name === '..') {
      throw new TasteContractError('STORE_ROOT_UNAVAILABLE', 'The taste store requires an active profile.')
    }
    return join(home, 'weir', 'profiles', name)
  }

  databasePath() {
    if (!this.#storePath) return join(this.#profileDirectory(), 'taste', 'taste.db')
    if (typeof this.#storePath !== 'string' || !isAbsolute(this.#storePath)) throw new TasteContractError('INVALID_STORE_PATH', 'tasteStorePath must be an absolute directory.')
    return join(this.#storePath, 'taste.db')
  }

  get entries() {
    if (this.#closed) throw new TasteContractError('STORE_CLOSED', 'The taste broker has closed.')
    if (!this.#entries) {
      this.#database = openTasteDatabase(this.databasePath())
      this.#entries = new TasteEntriesStore(this.#database)
      this.#autoAnswerStore = new TasteAutoAnswerStore(this.#database)
      this.#graceCoordinator = new GraceCardCoordinator({
        store: this.#autoAnswerStore, entries: this.#entries,
        audit: (data, row) => this.auditAutoAnswer(data, { id: row.rootSessionId, header: { cwd: row.workspaceKey || undefined } }),
        getAgent: id => this.agents?.get?.(id), recordGraceOverride: input => this.recordGraceOverride(input),
        entryIdsFor: row => this.#visibleCitations(row, this.#runtimeView(this.#liveCaseTarget(row))).map(entry => entry.entryId),
      })
      if (this.#database.recoveredAutoAnswerCases) this.#audit('recover', { action: 'interrupt', count: this.#database.recoveredAutoAnswerCases })
    }
    return this.#entries
  }

  get autoAnswerStore() { this.entries; return this.#autoAnswerStore }
  get graceCoordinator() { this.entries; return this.#graceCoordinator }
  close() {
    this.#closed = true
    this.#sessionBaselines = new WeakMap()
    this.notifications.close()
    this.#lifetime.abort()
    return this.#closing ??= Promise.all([this.#graceCoordinator?.close(), this.scheduler.close()]).then(() => this.#database?.close())
  }

  #audit(kind, data, session) { this.audit(kind, data, { session, root: session?.header?.cwd ?? dirname(this.databasePath()) }) }

  auditCapture(data, { sessionId, workspaceKey } = {}) {
    this.#audit('capture', data, { id: sessionId, header: { cwd: workspaceKey } })
  }

  auditAutoAnswer(data, session) {
    try { this.#audit('auto-answer', data, session) } catch { /* Audit must not claim or block a question. */ }
  }

  observeSessionEvent(session, event) { this.scheduler.observeEvent(session, event) }
  async recordGraceOverride(input) {
    if (!input.sessionRoute && this.config().tasteLearningEnabled && this.llm?.stream) {
      try {
        const sessionRoute = await this.sessionQuery?.inspectSession?.(input.sessionId,
          session => session.requestHeader?.()?.config ?? session.requestContext?.(), this.#lifetime.signal)
        input = { ...input, sessionRoute }
      } catch { /* A configured sidecar route can still handle a cold correction. */ }
    }
    return this.scheduler.submitOverride(input)
  }
  triggerCaptureNow(session) { return this.scheduler.triggerCaptureNow(session) }

  listNotifications(args) { return this.notifications.list(args) }
  ackNotification({ notificationId }) { return this.notifications.ack(canonicalText(notificationId, 'notificationId', 128)) }
  listEvidence({ entryId }) { return this.entries.listEvidence(entryId) }

  listDocSuggestions({ ownerId, status } = {}) { return this.entries.listDocSuggestions({ ownerId, status }) }
  dismissDocSuggestion({ suggestionId }) { return this.entries.dismissDocSuggestion(suggestionId) }

  reconcileWorkspaces({ session, existingOnly = false } = {}) {
    if (existingOnly && !this.#entries && !existsSync(this.databasePath())) return Promise.resolve()
    return this.workspaces.reconcile(this.entries.database, { session })
  }

  async listWorkspaces({ sessionId } = {}) {
    const target = await this.workspaces.targetForId(sessionId)
    return this.workspaces.inventory(this.entries.database.db, target)
  }

  previewWorkspaceBinding(args) { return this.workspaces.preview(this.entries.database.db, args) }
  bindWorkspace(args) { return this.workspaces.bind(this.entries.database, args) }

  workspaceFor(target) { return this.workspaces.effective(this.entries.database.db, target) }

  #runtimeView(target) { return createRuntimeTasteView(this.entries, this.workspaceFor(target)?.ownerId) }

  async overview({ sessionId } = {}) {
    const workspace = this.workspaceFor(await this.workspaces.targetForId(sessionId))
    const view = createRuntimeTasteView(this.entries, workspace?.ownerId)
    const entries = view.list()
    const counts = { active: 0, trial: 0, candidate: 0, disabled: 0, rejected: 0, pendingSuggestions: 0,
      docSuggestions: view.listDocSuggestions().length }
    for (const entry of entries) {
      counts[entry.status]++
      counts.pendingSuggestions += entry.pendingSuggestions.length
    }
    const { tasteLearningEnabled, tasteAutoAnswerDefault, tasteHotMaxEntries, tasteHotMaxTokens } = this.config()
    const hotCard = summarizeTasteCard({ entries, enabled: tasteLearningEnabled, hotMaxEntries: tasteHotMaxEntries, hotMaxTokens: tasteHotMaxTokens })
    return { workspace, counts, hotCard, decayHints: computeDecayHints(entries), storeVersion: this.entries.storeVersion(), tasteLearningEnabled, tasteAutoAnswerDefault }
  }

  #exportResult(content, prefix, extension, writeFile) {
    if (typeof writeFile !== 'boolean') throw new TasteContractError('INVALID_INPUT', 'writeFile must be a boolean.')
    if (!writeFile) return { ...tasteExportMetadata(content), fileName: null, saved: false }
    const { name, bytes, sha256 } = writeTasteExportFile(join(dirname(this.databasePath()), TASTE_EXPORT_DIR), { prefix, extension, content })
    return { fileName: name, bytes, sha256, saved: true }
  }

  exportMarkdown({ writeFile = true } = {}) {
    const { markdown, entryCount } = exportMarkdown(this.entries)
    const result = this.#exportResult(markdown, 'taste-preferences', 'md', writeFile)
    this.#audit('sync', { action: 'export-markdown', count: entryCount })
    return { markdown, entryCount, ...result }
  }

  exportJsonBackup({ writeFile = true } = {}) {
    const backup = exportJsonBackup(this.entries)
    const json = `${JSON.stringify(backup, null, 2)}\n`
    const result = this.#exportResult(json, 'taste-backup', 'json', writeFile)
    this.#audit('sync', { action: 'export-json', count: backup.counts.entries })
    return { json, counts: backup.counts, ...result }
  }

  exportSyncOps({ sinceUpdatedAt = 0, writeFile = true } = {}) {
    const { jsonl, opCount, latestUpdatedAt } = exportSyncOps(this.entries, { sinceUpdatedAt })
    const result = this.#exportResult(jsonl, 'taste-ops', 'jsonl', writeFile)
    this.#audit('sync', { action: 'export-ops', count: opCount })
    return { jsonl, opCount, latestUpdatedAt, ...result }
  }

  async importSyncOps({ jsonl }) {
    const result = await importSyncOps(this.entries, jsonl)
    if (result.totalOps) await this.reconcileWorkspaces()
    const { totalOps, created, merged, skipped, protectedCount } = result
    this.#audit('sync', { action: 'import-ops', count: totalOps, created, merged, skipped, protectedCount })
    return result
  }

  listEntries({ ownerId, query, search, status, statuses, scope, scopes, category, categories, tier, includeDeleted, limit } = {}) {
    return this.entries.list({ ownerId, query, search, status, statuses, scope, scopes, category, categories,
      tier, includeDeleted: includeDeleted === true, limit })
  }

  getEntry({ entryId }) { return this.entries.get(entryId) }

  async #entryMutation(action, operation) {
    const entry = await operation
    this.#audit('entry', { action, entryId: entry.entryId, status: entry.status, tier: entry.tier, revision: entry.revision, actor: 'user' })
    return entry
  }

  async createEntry({ entry, target, sessionId, ...fields }) {
    const input = entry ?? fields
    const workspace = target === undefined ? await this.workspaces.targetForId(sessionId) : this.workspaces.selection(target)
    return this.#entryMutation('create', this.entries.create(editableOf(input), { resolveOwner: db => this.workspaces.saveTarget(db, workspace) }))
  }

  async updateEntry({ entryId, patch, expectedRevision, target, adopt = false }) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TasteContractError('INVALID_INPUT', 'An entry patch is required.')
    if (target !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
      throw new TasteContractError('INVALID_INPUT', 'expectedRevision is required to change a preference’s scope.')
    }
    const workspace = target === undefined ? undefined : this.workspaces.selection(target)
    const current = this.entries.get(entryId)
    if (adopt === true && current?.status !== 'candidate') throw new TasteContractError('REVISION_CONFLICT', 'This preference is no longer a candidate.')
    const fields = editableOf(patch)
    // Edit and adopt in one revision; changing the target and its first owner
    // also shares this transaction. A body-only edit never consults the session.
    if (adopt === true) fields.status = 'active'
    return this.#entryMutation('update', this.entries.update(entryId, fields, {
      expectedRevision: adopt === true ? expectedRevision ?? current.revision : expectedRevision,
      resolveOwner: workspace === undefined ? undefined : db => this.workspaces.saveTarget(db, workspace),
    }))
  }

  setStatus({ entryId, status, summary, expectedRevision }) {
    return this.#entryMutation('status', this.entries.setStatus(entryId, status, { actor: 'user', summary, expectedRevision }))
  }
  setTier({ entryId, tier, expectedRevision }) {
    return this.#entryMutation('tier', this.entries.update(entryId, { tier: canonicalEnum(tier, TASTE_TIERS, 'tier') }, { expectedRevision }))
  }
  rollbackEntry({ entryId, targetRevision, revision }) { return this.#entryMutation('rollback', this.entries.rollbackRevision(entryId, targetRevision ?? revision)) }
  deleteEntry({ entryId, hard }) {
    return hard === true ? this.#entryMutation('purge', this.entries.hardDelete(entryId)) : this.#entryMutation('delete', this.entries.softDelete(entryId))
  }
  revisions({ entryId }) { return this.entries.revisions(entryId) }
  listSuppressions({ ownerId } = {}) { return this.entries.listSuppressions({ ownerId }) }
  async removeSuppression({ suppressionId }) {
    const result = await this.entries.removeSuppression(suppressionId)
    if (result.removed) this.#audit('entry', { action: 'remove-suppression', suppressionId })
    return result
  }
  acceptSuggestion({ entryId, suggestionId }) { return this.#entryMutation('accept', this.entries.acceptPendingSuggestion(entryId, suggestionId)) }
  dismissSuggestion({ entryId, suggestionId }) { return this.#entryMutation('dismiss', this.entries.dismissPendingSuggestion(entryId, suggestionId)) }

  async remember(input, session, { acknowledgeInSession = false } = {}) {
    const scope = canonicalEnum(input.scope ?? 'global', TASTE_SCOPES, 'scope')
    const target = scope === 'workspace' ? this.workspaces.targetForSession(session) : null
    if (scope === 'workspace' && !target) throw new TasteContractError('WORKSPACE_NOT_FOUND', 'This session has no effective workspace.')
    const entry = await this.entries.remember(editableOf(input), { resolveOwner: db => this.workspaces.saveTarget(db, target) })
    const state = acknowledgeInSession && this.#sessionBaselines.get(session)
    if (state) {
      const selected = this.#selectTier1(this.#tier1Inputs(session)).linesById.get(entry.entryId)
      // Only acknowledge the saved revision, not a concurrent edit or a change to another entry.
      if (selected?.entry.revision === entry.revision) state.delivered.linesById.set(entry.entryId, selected)
    }
    this.#audit('remember', { action: 'remember', entryId: entry.entryId, ownerId: entry.ownerId, revision: entry.revision }, session)
    return entry
  }

  async recall({ query = '', category, scope, limit }, session) {
    if (!this.config().tasteLearningEnabled) return []
    if (typeof query !== 'string') throw new TasteContractError('INVALID_INPUT', 'query must be a string.')
    if (category !== undefined) canonicalEnum(category, TASTE_CATEGORIES, 'category')
    if (scope !== undefined) canonicalEnum(scope, TASTE_SCOPES, 'scope')
    const view = this.#runtimeView(this.workspaces.targetForSession(session))
    if (scope === 'workspace' && view.ownerId === null) return []
    const entries = view.list({ query, category,
      ...(scope ? { scope } : {}), statuses: LIVE_STATUSES, limit: Number.isSafeInteger(limit) ? Math.min(20, Math.max(1, limit)) : 8 })
    if (entries.length) await this.entries.incrementStats(entries.map(e => e.entryId), 'recall_count')
    this.#audit('recall', { action: 'recall', ownerId: view.ownerId, count: entries.length }, session)
    return entries
  }

  #tier1Inputs(session) {
    const { tasteLearningEnabled: enabled, tasteHotMaxEntries: hotMaxEntries, tasteHotMaxTokens: hotMaxTokens } = this.config()
    // Do not open the store just to render an empty card when learning is off.
    const ownerId = enabled ? this.workspaceFor(this.workspaces.targetForSession(session))?.ownerId ?? null : null
    const storeVersion = enabled ? this.entries.storeVersion() : null
    return { ownerId, storeVersion, enabled, hotMaxEntries, hotMaxTokens }
  }

  #selectTier1(inputs) {
    const entries = inputs.enabled ? createRuntimeTasteView(this.entries, inputs.ownerId).list({ statuses: LIVE_STATUSES }) : []
    const { linesById, text } = selectTasteCardSnapshot({ entries, ...inputs })
    return { ...inputs, linesById, text }
  }

  renderTier1(context) {
    const session = context?.agent?.session
    if (isDelegatedChild(context) || session?.header?.origin === 'subagent') return ''
    const state = this.#sessionBaselines.get(session)
    if (state) return state.frozenText
    const { text, ...delivered } = this.#selectTier1(this.#tier1Inputs(session))
    if (session) this.#sessionBaselines.set(session, { frozenText: text, delivered })
    return text
  }

  peekSessionTasteDelta(session) {
    const state = this.#sessionBaselines.get(session)
    if (!state) return null
    const inputs = this.#tier1Inputs(session)
    if (Object.keys(inputs).every(key => inputs[key] === state.delivered[key])) return null
    const { linesById } = this.#selectTier1(inputs)
    const nextDelivered = { ...inputs, linesById }
    const text = renderTasteDelta(state.delivered, nextDelivered, { maxChars: inputs.hotMaxTokens * 4 })
    if (text) return { text, nextDelivered }
    state.delivered = nextDelivered
    return null
  }

  commitSessionTasteDelta(session, nextDelivered) {
    const state = this.#sessionBaselines.get(session)
    if (state) state.delivered = nextDelivered
  }

  resetSessionBaseline(session) { this.#sessionBaselines.delete(session) }

  async renderChildSlice({ workspaceKey, session, targetKind, targetName, maxEntries, maxChars }) {
    const { tasteLearningEnabled, tasteHotMaxEntries, tasteHotMaxTokens } = this.config()
    if (!tasteLearningEnabled) return ''
    const target = session ? this.workspaces.targetForSession(session) : await this.workspaces.targetForId(undefined, workspaceKey)
    const entries = this.#runtimeView(target).list({ statuses: LIVE_STATUSES })
    return renderChildTasteSlice({ entries, targetKind, targetName, maxEntries: Math.min(tasteHotMaxEntries, maxEntries ?? Infinity),
      maxChars: Math.min(tasteHotMaxTokens * 4, maxChars ?? Infinity) })
  }

  saveChildSlice(childId, slice) {
    return this.entries.database.write(db => db.prepare('INSERT INTO child_taste_slices VALUES (?, ?)').run(childId, slice))
  }
  loadChildSlice(childId) {
    return this.entries.database.db.prepare('SELECT slice FROM child_taste_slices WHERE child_id=?').get(childId)?.slice ?? ''
  }

  async #rootSessionId({ sessionId, rootSessionId }) {
    if (sessionId === undefined) return canonicalText(rootSessionId, 'rootSessionId', 128)
    const id = canonicalText(sessionId, 'sessionId', 128)
    try {
      const lineage = await this.sessionQuery?.traceSession(id)
      if (lineage?.complete) return lineage.root.header.id
    } catch { /* Do not create a child row on tracing failure. */ }
    throw new TasteContractError('SESSION_UNAVAILABLE', 'The root session could not be resolved.')
  }

  async sessionAutoAnswer(args) {
    const rootSessionId = await this.#rootSessionId(args)
    return this.entries.getSessionAutoAnswer(rootSessionId) ?? { rootSessionId, enabled: this.config().tasteAutoAnswerDefault, source: 'fallback' }
  }
  async setSessionAutoAnswer(args) {
    const rootSessionId = await this.#rootSessionId(args)
    const result = await this.entries.setSessionAutoAnswer(rootSessionId, args.enabled)
    this.#audit('session-toggle', { rootSessionId, action: result.enabled ? 'enable' : 'disable' })
    return result
  }
  async initSessionAutoAnswerDefault(session) {
    const id = session?.id ?? session?.header?.id
    const result = await this.entries.initSessionAutoAnswerDefault(id, this.config().tasteAutoAnswerDefault)
    this.#audit('session-toggle', { rootSessionId: id, action: 'initialize' }, session)
    return result
  }

  #legacyPath() { return join(this.#profileDirectory(), 'decisions', 'decision.db') }
  inspectLegacyDecision() { return inspectLegacyDecisionDb(this.#legacyPath()) }
  async importLegacyDecision({ sessionId } = {}) {
    const target = await this.workspaces.targetForId(sessionId)
    const pending = new Map()
    const result = await importLegacyDecisionDb({ dbPath: this.#legacyPath(), workspaceKey: target?.path,
      entriesStore: this.entries, resolveOwner: (db, cwd) => this.workspaces.importTarget(db, cwd, pending) })
    this.#audit('migration', { action: 'import', outcome: result.ok ? 'success' : 'unavailable', imported: result.imported, skipped: result.skipped })
    return result
  }

  async handleQuestionHook({ agent, request, signal }) {
    const session = agent.session
    const workspace = this.workspaceFor(this.workspaces.targetForSession(session))
    const { tasteSidecarChain, tasteTimeoutMs, tasteHotMaxEntries, tasteHotMaxTokens } = this.config()
    const started = Date.now()
    const abort = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal
    const remaining = () => Math.max(1, tasteTimeoutMs - (Date.now() - started))
    const resolved = await withTasteDeadline(async preparationSignal => {
      preparationSignal.throwIfAborted()
      const entries = retrieveRelevantTaste(createRuntimeTasteView(this.entries, workspace?.ownerId), { questions: request.questions,
        hotMaxEntries: tasteHotMaxEntries, hotMaxTokens: tasteHotMaxTokens })
      if (!entries.length) return { entries }
      const route = await resolveTasteModelRoute({ llm: this.llm, chain: tasteSidecarChain,
        sessionRoute: session.requestHeader?.()?.config ?? session.requestContext?.() })
      return { entries, route }
    }, { timeoutMs: remaining(), signal: abort })
    const result = resolved.kind === 'done' ? await evaluateAutoAnswer({ llm: this.llm, ...resolved.value,
      timeoutMs: remaining(), signal: abort, questions: request.questions, recentSummary: buildRecentSummary(session) })
      : { outcome: 'ask_user', reason: resolved.kind }
    this.auditAutoAnswer({ action: 'evaluate', outcome: result.outcome, durationMs: Date.now() - started }, session)
    if (resolved.kind !== 'done' || result.outcome !== 'propose') return result
    if (!this.sameEffectiveWorkspace(workspace, session, result.citedEntryIds)) return { outcome: 'ask_user', reason: 'workspace_changed' }
    return { ...result, workspace, citedEntries: resolved.value.entries.filter(entry => result.citedEntryIds.includes(entry.entryId)) }
  }

  sameEffectiveWorkspace(workspace, session, citedEntryIds = []) {
    if (this.#closed) return false
    const view = this.#runtimeView(this.workspaces.targetForSession(session))
    return view.ownerId === (workspace?.ownerId ?? null) &&
      citedEntryIds.every(id => LIVE_STATUSES.includes(view.get(id)?.status))
  }

  #visibleCitations(row, view) {
    return (row.citedEntryIds ?? []).flatMap(entryId => {
      const entry = view.get(entryId)
      return entry
        ? [{ entryId, prefer: entry.prefer, status: entry.status }] : []
    })
  }

  #caseTarget(row) { return this.workspaces.targetForId(row.rootSessionId, row.workspaceKey || undefined) }

  #liveCaseTarget(row, fallback = null) {
    const session = this.agents?.get?.(row.rootSessionId)?.session
    return session ? this.workspaces.targetForSession(session) : fallback
  }

  async #publicCase(row) {
    if (!row) return null
    const { workspaceKey, ...result } = row
    const target = this.#closed ? null : await this.#caseTarget(row)
    if (this.#closed) return { ...result, ownerId: null, citedEntries: [] }
    const view = this.#runtimeView(this.#liveCaseTarget(row, target))
    return { ...result, ownerId: view.ownerId, citedEntries: this.#visibleCitations(row, view) }
  }

  autoAnswerHistory({ sessionId, limit } = {}) {
    return Promise.all(this.autoAnswerStore.listCases({ rootSessionId: sessionId, limit }).map(row => this.#publicCase(row)))
  }
  caseForCall({ sessionId, callId }) { return this.#publicCase(this.autoAnswerStore.caseForCall({ rootSessionId: sessionId, callId })) }
  getAutoAnswerCase({ caseId }) { return this.#publicCase(this.autoAnswerStore.getCase(caseId)) }
  async waitForCase({ sessionId, callId, afterUpdatedAt }, signal) {
    return this.#publicCase(await this.graceCoordinator.waitForCase({ rootSessionId: sessionId, callId, afterUpdatedAt }, signal))
  }
  async applyCaseNow(args) { return this.#publicCase(await this.graceCoordinator.applyNow(args)) }
  async holdCase(args) { return this.#publicCase(await this.graceCoordinator.hold(args)) }
  async submitHeldCase(args) { return this.#publicCase(await this.graceCoordinator.submitHeld(args)) }
  async #feedbackEntryIds({ caseId }) {
    const row = this.autoAnswerStore.getCase(caseId)
    const target = row && await this.#caseTarget(row)
    return current => this.#visibleCitations(current, this.#runtimeView(this.#liveCaseTarget(current, target)))
      .map(entry => entry.entryId)
  }
  async acknowledgeCase(args) {
    const entryIdsFor = await this.#feedbackEntryIds(args)
    return this.#publicCase(await this.graceCoordinator.acknowledgeCase(args, entryIdsFor))
  }
  async correctCase(args) {
    const entryIdsFor = await this.#feedbackEntryIds(args)
    const result = await this.graceCoordinator.correctCase(args, entryIdsFor)
    return { case: await this.#publicCase(result.case), delivered: result.delivered }
  }
}
