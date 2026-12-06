import { dirname, isAbsolute, join } from 'node:path'
import { LIVE_STATUSES, TASTE_CATEGORIES, TASTE_SCOPES, TASTE_TIERS, TasteContractError, canonicalEnum, canonicalText } from './store/contracts.js'
import { openTasteDatabase } from './store/db.js'
import { TasteEntriesStore } from './store/entries.js'
import { computeDecayHints, exportJsonBackup, exportMarkdown, tasteExportMetadata, TASTE_EXPORT_DIR, writeTasteExportFile } from './store/export.js'
import { exportSyncOps, importSyncOps } from './store/sync.js'
import { bindWorkspace, boundRepoIdentity } from './store/repo-key.js'
import { inspectLegacyDecisionDb, importLegacyDecisionDb } from './migration/legacy-decision.js'
import { renderTasteCard, summarizeTasteCard, DEFAULT_HOT_MAX_ENTRIES, DEFAULT_HOT_MAX_TOKENS } from './injection/prompt.js'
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
const editable = ['when', 'prefer', 'over', 'because', 'exceptions', 'categories', 'scope', 'tier']
const editableOf = input => Object.fromEntries(editable.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]))

function workspaceVisibility(identity) {
  return identity ? { repoKey: identity.repoKey } : { scope: 'global' }
}

export class TasteBroker {
  #database = null
  #entries = null
  #autoAnswerStore = null
  #graceCoordinator = null
  #lifetime = new AbortController()
  #cache = new Map()
  #cacheVersion = -1
  #closed = false
  #closing
  #storePath

  constructor({ profileContext, config, agents, sessionQuery, llm, debounceMs, onNotify, audit = () => {} } = {}) {
    this.profileContext = profileContext
    this.readConfig = typeof config === 'function' ? config : () => config
    this.agents = agents
    this.sessionQuery = sessionQuery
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
      })
      if (this.#database.recoveredAutoAnswerCases) this.#audit('recover', { action: 'interrupt', count: this.#database.recoveredAutoAnswerCases })
    }
    return this.#entries
  }

  get autoAnswerStore() { this.entries; return this.#autoAnswerStore }
  get graceCoordinator() { this.entries; return this.#graceCoordinator }
  close() {
    this.#closed = true
    this.#cache.clear()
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

  async listDocSuggestions({ sessionId, workspaceKey, repoKey, status } = {}) {
    const key = await this.#resolveWorkspaceKey({ sessionId, workspaceKey })
    const workspace = await this.workspaceBinding(key)
    return this.entries.listDocSuggestions({ repoKey: workspace?.repoKey ?? repoKey ?? (sessionId || workspaceKey ? null : undefined), status })
  }

  dismissDocSuggestion({ suggestionId }) { return this.entries.dismissDocSuggestion(suggestionId) }

  async workspaceBinding(workspaceKey) {
    if (workspaceKey === undefined || workspaceKey === null || workspaceKey === '') return null
    return bindWorkspace(this.entries.database, workspaceKey)
  }

  async #resolveWorkspaceKey({ sessionId, workspaceKey } = {}) {
    if (workspaceKey !== undefined && workspaceKey !== null && workspaceKey !== '') return workspaceKey
    if (typeof sessionId !== 'string' || !sessionId.trim()) return undefined
    const id = sessionId.trim()
    try {
      const live = this.agents?.get?.(id)?.session?.header
      if (typeof live?.cwd === 'string' && isAbsolute(live.cwd)) {
        if ((live.delegationDepth ?? 0) >= 1) {
          const lineage = await this.sessionQuery?.traceSession?.(id)
          const rootCwd = lineage?.complete ? lineage.root?.header?.cwd : undefined
          if (typeof rootCwd === 'string' && isAbsolute(rootCwd)) return rootCwd
        }
        return live.cwd
      }
    } catch { /* Fall through to cold session query. */ }
    try {
      const read = await this.sessionQuery?.readSession?.(id)
      const header = read?.session?.header
      if ((header?.delegationDepth ?? 0) >= 1) {
        const lineage = await this.sessionQuery?.traceSession?.(id)
        const rootCwd = lineage?.complete ? lineage.root?.header?.cwd : undefined
        if (typeof rootCwd === 'string' && isAbsolute(rootCwd)) return rootCwd
      }
      if (typeof header?.cwd === 'string' && isAbsolute(header.cwd)) return header.cwd
    } catch { /* Session unavailable; degrade cleanly to global scope. */ }
    return undefined
  }

  async #mutationInput(input, workspaceKey, current) {
    const fields = editableOf(input)
    if ((fields.scope ?? current?.scope) === 'workspace') {
      const repo = await this.workspaceBinding(workspaceKey)
      if (!repo && !current?.repoKey) throw new TasteContractError('INVALID_INPUT', 'Select a workspace for this preference.')
      if (repo) Object.assign(fields, repo)
    }
    return fields
  }

  async overview({ sessionId, workspaceKey } = {}) {
    const resolvedKey = await this.#resolveWorkspaceKey({ sessionId, workspaceKey })
    const workspace = await this.workspaceBinding(resolvedKey)
    const entries = this.entries.list(workspace ? { repoKey: workspace.repoKey } : {})
    const counts = { active: 0, trial: 0, candidate: 0, disabled: 0, rejected: 0, pendingSuggestions: 0,
      docSuggestions: this.entries.listDocSuggestions({ repoKey: workspace?.repoKey ?? (sessionId || workspaceKey ? null : undefined) }).length }
    for (const entry of entries) {
      counts[entry.status]++
      counts.pendingSuggestions += entry.pendingSuggestions.length
    }
    const { tasteLearningEnabled, tasteAutoAnswerDefault, tasteHotMaxEntries, tasteHotMaxTokens } = this.config()
    // An unbound management list spans repositories, but Tier 1 is global-only.
    const hotCard = summarizeTasteCard({ entries: workspace ? entries : entries.filter(entry => entry.scope === 'global'),
      enabled: tasteLearningEnabled, hotMaxEntries: tasteHotMaxEntries, hotMaxTokens: tasteHotMaxTokens })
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
    const { totalOps, created, merged, skipped, protectedCount } = result
    this.#audit('sync', { action: 'import-ops', count: totalOps, created, merged, skipped, protectedCount })
    return result
  }

  async listEntries({ sessionId, workspaceKey, repoKey, query, search, status, statuses, scope, scopes, category, categories, tier, includeDeleted, limit } = {}) {
    const resolvedKey = await this.#resolveWorkspaceKey({ sessionId, workspaceKey })
    const workspace = await this.workspaceBinding(resolvedKey)
    return this.entries.list({ repoKey: workspace?.repoKey ?? repoKey, query, search, status, statuses, scope, scopes, category, categories,
      tier, includeDeleted: includeDeleted === true, limit })
  }

  getEntry({ entryId }) { return this.entries.get(entryId) }

  async #entryMutation(action, operation) {
    const entry = await operation
    this.#audit('entry', { action, entryId: entry.entryId, status: entry.status, tier: entry.tier, revision: entry.revision, actor: 'user' })
    return entry
  }

  async createEntry(args) {
    const resolvedKey = await this.#resolveWorkspaceKey(args)
    const fields = await this.#mutationInput(args.entry ?? args, resolvedKey)
    return this.#entryMutation('create', this.entries.create(fields))
  }

  async updateEntry({ entryId, patch, expectedRevision, sessionId, workspaceKey, adopt = false }) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TasteContractError('INVALID_INPUT', 'An entry patch is required.')
    const resolvedKey = await this.#resolveWorkspaceKey({ sessionId, workspaceKey })
    const current = this.entries.get(entryId)
    if (adopt === true && current?.status !== 'candidate') throw new TasteContractError('REVISION_CONFLICT', 'This preference is no longer a candidate.')
    const fields = await this.#mutationInput(patch, resolvedKey, current)
    // Edit and adopt in one revision; never leave a half-adopted draft on failure.
    if (adopt === true) Object.assign(fields, { status: 'active' })
    return this.#entryMutation('update', this.entries.update(entryId, fields, { expectedRevision: adopt === true ? expectedRevision ?? current.revision : expectedRevision }))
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
  listSuppressions() { return this.entries.listSuppressions() }
  async removeSuppression({ suppressionId }) {
    const result = await this.entries.removeSuppression(suppressionId)
    if (result.removed) this.#audit('entry', { action: 'remove-suppression', suppressionId })
    return result
  }
  acceptSuggestion({ entryId, suggestionId }) { return this.#entryMutation('accept', this.entries.acceptPendingSuggestion(entryId, suggestionId)) }
  dismissSuggestion({ entryId, suggestionId }) { return this.#entryMutation('dismiss', this.entries.dismissPendingSuggestion(entryId, suggestionId)) }

  async remember(input, session) {
    const fields = await this.#mutationInput(input, session?.header?.cwd)
    const entry = await this.entries.remember(fields)
    this.#audit('remember', { action: 'remember', entryId: entry.entryId, repoKey: entry.repoKey, revision: entry.revision }, session)
    return entry
  }

  async recall({ query = '', category, scope, limit }, session) {
    if (!this.config().tasteLearningEnabled) return []
    if (typeof query !== 'string') throw new TasteContractError('INVALID_INPUT', 'query must be a string.')
    if (category !== undefined) canonicalEnum(category, TASTE_CATEGORIES, 'category')
    if (scope !== undefined) canonicalEnum(scope, TASTE_SCOPES, 'scope')
    const repo = await this.workspaceBinding(session?.header?.cwd)
    if (scope === 'workspace' && !repo) return []
    const entries = this.entries.list({ ...workspaceVisibility(repo), query, category,
      ...(scope ? { scope } : {}), statuses: LIVE_STATUSES, limit: Number.isSafeInteger(limit) ? Math.min(20, Math.max(1, limit)) : 8 })
    if (entries.length) await this.entries.incrementStats(entries.map(e => e.entryId), 'recall_count')
    this.#audit('recall', { action: 'recall', repoKey: repo?.repoKey, count: entries.length }, session)
    return entries
  }

  renderTier1(context) {
    const { tasteLearningEnabled, tasteHotMaxEntries, tasteHotMaxTokens } = this.config()
    if (!tasteLearningEnabled || isDelegatedChild(context)) return ''
    const store = this.entries
    const workspaceKey = context?.agent?.session?.header?.cwd
    const repo = workspaceKey ? boundRepoIdentity(store.database.db, workspaceKey) : null
    const version = store.storeVersion()
    if (version !== this.#cacheVersion) { this.#cache.clear(); this.#cacheVersion = version }
    const key = JSON.stringify([repo?.repoKey, version, tasteHotMaxEntries, tasteHotMaxTokens])
    if (!this.#cache.has(key)) {
      const entries = store.list({ ...workspaceVisibility(repo), statuses: LIVE_STATUSES })
      if (this.#cache.size >= 128) this.#cache.delete(this.#cache.keys().next().value)
      this.#cache.set(key, renderTasteCard({ entries, hotMaxEntries: tasteHotMaxEntries, hotMaxTokens: tasteHotMaxTokens }))
    }
    return this.#cache.get(key)
  }

  async renderChildSlice({ workspaceKey, targetKind, targetName, maxEntries, maxChars }) {
    const { tasteLearningEnabled, tasteHotMaxEntries, tasteHotMaxTokens } = this.config()
    if (!tasteLearningEnabled) return ''
    const repo = await this.workspaceBinding(workspaceKey)
    const entries = this.entries.list({ ...workspaceVisibility(repo), statuses: LIVE_STATUSES })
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
  async importLegacyDecision({ sessionId, workspaceKey } = {}) {
    const resolvedKey = await this.#resolveWorkspaceKey({ sessionId, workspaceKey })
    const result = await importLegacyDecisionDb({
      dbPath: this.#legacyPath(), workspaceKey: resolvedKey, entriesStore: { importLegacy: entries => this.entries.importLegacy(entries) },
    })
    this.#audit('migration', { action: 'import', outcome: result.ok ? 'success' : 'unavailable', imported: result.imported, skipped: result.skipped })
    return result
  }

  async handleQuestionHook({ agent, request, signal }) {
    const session = agent.session
    const { tasteSidecarChain, tasteTimeoutMs, tasteHotMaxEntries, tasteHotMaxTokens } = this.config()
    const started = Date.now()
    const abort = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal
    const remaining = () => Math.max(1, tasteTimeoutMs - (Date.now() - started))
    const resolved = await withTasteDeadline(async preparationSignal => {
      const workspace = await this.workspaceBinding(session.header?.cwd)
      preparationSignal.throwIfAborted()
      const entries = retrieveRelevantTaste(this.entries, { repoKey: workspace?.repoKey, questions: request.questions,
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
    return { ...result, citedEntries: resolved.value.entries.filter(entry => result.citedEntryIds.includes(entry.entryId)) }
  }

  #publicCase(row) {
    if (!row) return null
    const { workspaceKey, ...result } = row
    const repo = workspaceKey ? boundRepoIdentity(this.#database.db, workspaceKey) : null
    const citedEntries = (row.citedEntryIds ?? []).flatMap(entryId => {
      const entry = this.#entries.get(entryId)
      return entry && entry.deletedAt === null && (entry.scope === 'global' || entry.repoKey === repo?.repoKey)
        ? [{ entryId, prefer: entry.prefer, status: entry.status }] : []
    })
    return { ...result, ...repo, citedEntries }
  }

  autoAnswerHistory({ sessionId, limit } = {}) {
    return this.autoAnswerStore.listCases({ rootSessionId: sessionId, limit }).map(row => this.#publicCase(row))
  }
  caseForCall({ sessionId, callId }) { return this.#publicCase(this.autoAnswerStore.caseForCall({ rootSessionId: sessionId, callId })) }
  getAutoAnswerCase({ caseId }) { return this.#publicCase(this.autoAnswerStore.getCase(caseId)) }
  async waitForCase({ sessionId, callId, afterUpdatedAt }, signal) {
    return this.#publicCase(await this.graceCoordinator.waitForCase({ rootSessionId: sessionId, callId, afterUpdatedAt }, signal))
  }
  async applyCaseNow(args) { return this.#publicCase(await this.graceCoordinator.applyNow(args)) }
  async holdCase(args) { return this.#publicCase(await this.graceCoordinator.hold(args)) }
  async submitHeldCase(args) { return this.#publicCase(await this.graceCoordinator.submitHeld(args)) }
  async acknowledgeCase(args) { return this.#publicCase(await this.graceCoordinator.acknowledgeCase(args)) }
  async correctCase(args) {
    const result = await this.graceCoordinator.correctCase(args)
    return { case: this.#publicCase(result.case), delivered: result.delivered }
  }
}
