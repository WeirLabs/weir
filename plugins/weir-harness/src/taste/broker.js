import { randomUUID } from 'node:crypto'
import { PAGE } from '../background/taste-contract.js'
import { Matching } from './matching.js'
import { TasteStorage, entryOperations, caseOperations, waitForPreparation } from './storage.js'
import { dirname, isAbsolute, join } from 'node:path'
import { LIVE_STATUSES, TASTE_CATEGORIES, TASTE_SCOPES, TASTE_TIERS, TasteContractError, canonicalEnum, canonicalText } from './store/contracts.js'
import { TasteWorkspaces } from './workspaces.js'
import { createRuntimeTasteView } from './runtime-visibility.js'
import { selectTasteCardSnapshot, renderTasteDelta, DEFAULT_HOT_MAX_ENTRIES, DEFAULT_HOT_MAX_TOKENS } from './injection/card.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { TasteCaptureScheduler } from './capture/scheduler.js'
import { TasteNotificationFeed } from './capture/notify.js'
import { buildRecentSummary, evaluateAutoAnswer } from './auto-answer/evaluator.js'
import { GraceCardCoordinator } from './auto-answer/grace-card.js'
import { resolveTasteModelRoute, withTasteDeadline } from './sidecar.js'
import { observeRequestRoute } from '../shared/session-state.js'

export const TASTE_DEFAULTS = Object.freeze({
  tasteLearningEnabled: true, tasteAutoAnswerDefault: true, tasteHotMaxEntries: DEFAULT_HOT_MAX_ENTRIES,
  tasteHotMaxTokens: DEFAULT_HOT_MAX_TOKENS, tasteGraceMinMs: 3000, tasteGraceMaxMs: 10000,
  tasteTimeoutMs: 30000, tasteStorePath: '',
})
const editable = ['when', 'prefer', 'over', 'because', 'exceptions', 'categories', 'tier']
const editableOf = input => Object.fromEntries(editable.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]))

export class TasteBroker {
  #storage
  #entries = null
  #autoAnswerStore = null
  #graceCoordinator = null
  #lifetime = new AbortController()
  #sessionBaselines = new WeakMap()
  #closed = false
  #closing
  #storePath
  #defaults = new Map()
  #intent = 0
  #floor = 0
  #choices = new Map()

  constructor({ profileContext, config, agents, sessionQuery, workspaceRegistry, llm, debounceMs, onNotify, audit = () => {} } = {}) {
    this.profileContext = profileContext
    this.readConfig = typeof config === 'function' ? config : () => config
    this.agents = agents
    this.sessionQuery = sessionQuery
    this.workspaces = new TasteWorkspaces({ getRegistry: typeof workspaceRegistry === 'function' ? workspaceRegistry : () => workspaceRegistry, agents, sessionQuery })
    this.llm = llm
    this.audit = audit
    this.#storePath = this.config().tasteStorePath
    this.#storage = new TasteStorage(profileContext, this.#storePath, count => this.#audit('recover', { action: 'interrupt', count }))
    this.workspaces.realpath = (path, request) => this.#storage.probe('workspaceRealpath', path, request && {
      timeoutMs: Math.min(500, request.deadline - performance.now()), isCurrent: request.isCurrent,
    })
    this.workspaces.open = () => !this.#closed
    this.matching = new Matching(this.#storage, this.workspaces)
    this.#entries = entryOperations(this.#storage, this.workspaces, this.matching)
    this.#autoAnswerStore = caseOperations(this.#storage)
    this.#graceCoordinator = new GraceCardCoordinator({ store: this.#autoAnswerStore,
      audit: (data, row) => this.auditAutoAnswer(data, { id: row.rootSessionId, header: { cwd: row.workspaceKey } }),
      getAgent: id => this.agents?.get?.(id), recordGraceOverride: input => this.recordGraceOverride(input),
      entryIdsFor: row => this.#visibleCitations(row, this.#runtimeView(this.#liveCaseTarget(row))).map(e => e.entryId),
    })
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
    return this.#entries
  }

  get autoAnswerStore() { this.entries; return this.#autoAnswerStore }
  get graceCoordinator() { this.entries; return this.#graceCoordinator }
  close() {
    this.#closed = true
    this.workspaces.queries.close()
    this.#sessionBaselines = new WeakMap()
    this.#defaults.clear()
    this.notifications.close()
    this.#lifetime.abort()
    return this.#closing ??= (async () => {
      let timer
      const timeout = new Promise(resolve => { timer = setTimeout(resolve, 500) })
      await Promise.race([Promise.allSettled([this.#graceCoordinator.close(), this.scheduler.close()]), timeout])
      clearTimeout(timer)
      await this.#storage.close()
    })()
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
        const sessionRoute = await observeRequestRoute(this.sessionQuery, input.sessionId, this.#lifetime.signal)
        input = { ...input, sessionRoute }
      } catch { /* A configured sidecar route can still handle a cold correction. */ }
    }
    return this.scheduler.submitOverride(input)
  }
  captureContext(input, options) { return this.#storage.run('tasteContext', input, options) }
  commitCapture(input, options) { return this.#storage.run('tasteCapture', input, { ...options, refresh: true }) }
  triggerCaptureNow(session) { return this.scheduler.triggerCaptureNow(session) }

  listNotifications(args) { return this.notifications.list(args) }
  ackNotification({ notificationId }) { return this.notifications.ack(canonicalText(notificationId, 'notificationId', 128)) }
  listEvidence({ entryId }) { return this.entries.listEvidence(entryId) }

  listDocSuggestions({ ownerId, status } = {}) { return this.entries.listDocSuggestions({ ownerId, status }) }
  dismissDocSuggestion({ suggestionId }) { return this.entries.dismissDocSuggestion(suggestionId) }

  readiness() { return { storage: this.#storage.status, matching: this.matching.status } }

  retry({ part, generation }) {
    if (!['storage', 'matching'].includes(part) || !Number.isSafeInteger(generation) || generation < 0) {
      throw new TasteContractError('INVALID_INPUT', 'Select a current Taste readiness generation.')
    }
    const current = this.readiness()[part]
    if (!this.#closed && current.retryable && generation === current.generation) {
      if (part === 'storage') void this.#storage.ready(true).catch(() => {})
      else void this.reconcileWorkspaces({ existingOnly: true }).catch(() => {})
    }
    return this.readiness()
  }

  async reconcileWorkspaces({ session, existingOnly = false } = {}) {
    if (session && this.workspaces.registry()) await this.workspaces.resolve(session)
    await this.matching.run(session, existingOnly)
    if (!this.#closed && this.#storage.snapshot) {
      for (const [id, record] of this.#defaults) {
        if (record.failed) void this.#fillDefault(id, record).catch(() => {})
      }
    }
  }

  async listWorkspaces({ sessionId } = {}) {
    const request = this.workspaces.request()
    const target = await this.workspaces.targetForId(sessionId, undefined, request)
    return this.#workspaceOperation('tasteInventory', { target }, false, request)
  }

  #workspaceOperation(op, input, refresh = false, request = this.workspaces.request()) {
    const targets = this.workspaces.registered()
    const key = JSON.stringify(targets)
    return this.#storage.run(op, { ...input, targets }, { refresh, deadline: request.deadline,
      isCurrent: () => request.isCurrent() && JSON.stringify(this.workspaces.registered()) === key })
  }

  previewWorkspaceBinding(binding) { return this.#workspaceOperation('tastePreview', { binding }) }
  bindWorkspace(binding) { return this.#workspaceOperation('tasteBind', { binding }, true) }

  workspaceFor(target) {
    if (!target || !this.workspaces.current(target)) return null
    const { path, workspaceId, title } = target
    const binding = this.#storage.snapshot?.bindings.find(row => row.path === path &&
      (row.workspaceId === workspaceId || (row.workspaceId === null && row.source !== 'git')))
    return { workspaceId, title, ownerId: binding?.ownerId ?? null }
  }

  #runtimeView(target) {
    const entries = this.#storage.snapshot?.entries ?? []
    return createRuntimeTasteView({ get: id => entries.find(e => e.entryId === id) }, this.workspaceFor(target)?.ownerId)
  }

  async overview({ sessionId } = {}) {
    const request = this.workspaces.request()
    const target = await this.workspaces.targetForId(sessionId, undefined, request)
    const { tasteLearningEnabled, tasteAutoAnswerDefault, tasteHotMaxEntries, tasteHotMaxTokens } = this.config()
    return this.#storage.run('tasteOverview', { target, config: { tasteLearningEnabled, tasteAutoAnswerDefault, tasteHotMaxEntries, tasteHotMaxTokens } },
      { deadline: request.deadline, isCurrent: () => request.isCurrent() && this.workspaces.current(target) })
  }

  async #export(format, writeFile, action, sinceUpdatedAt = 0) {
    if (typeof writeFile !== 'boolean') throw new TasteContractError('INVALID_INPUT', 'writeFile must be a boolean.')
    await this.matching.flushHints()
    const transfer = randomUUID(), deadline = performance.now() + 5000
    const { pages, ...result } = await this.#storage.run('tasteExport', { format, writeFile, sinceUpdatedAt, transfer, stamp: Date.now() }, { deadline })
    for (let page = 1; page < pages; page++) {
      result[format] += await this.#storage.run('tastePage', { transfer, page }, { deadline })
    }
    this.#audit('sync', { action, count: result.opCount ?? result.entryCount ?? result.counts.entries })
    return result
  }
  exportMarkdown({ writeFile = true } = {}) { return this.#export('markdown', writeFile, 'export-markdown') }
  exportJsonBackup({ writeFile = true } = {}) { return this.#export('json', writeFile, 'export-json') }
  exportSyncOps({ sinceUpdatedAt = 0, writeFile = true } = {}) { return this.#export('jsonl', writeFile, 'export-ops', sinceUpdatedAt) }

  async importSyncOps({ jsonl }) {
    if (typeof jsonl !== 'string' || jsonl.length > 32 * 1024 * 1024) throw new TasteContractError('INVALID_SYNC_OPS', 'Invalid sync package.')
    const transfer = randomUUID(), deadline = performance.now() + 5000
    const page = Math.max(0, Math.ceil(jsonl.length / PAGE) - 1)
    for (let i = 0; i < page; i++) {
      await this.#storage.run('tasteUpload', { transfer, page: i, chunk: jsonl.slice(i * PAGE, (i + 1) * PAGE) }, { deadline })
    }
    const result = await this.#storage.run('tasteImport', { transfer, page, chunk: jsonl.slice(page * PAGE) }, { refresh: true, deadline })
    if (result.totalOps) void this.reconcileWorkspaces().catch(() => {})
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
    const request = this.workspaces.request()
    const fieldsToSave = structuredClone(editableOf(entry ?? fields))
    const workspace = target === undefined ? await this.workspaces.targetForId(sessionId, undefined, request) : this.workspaces.selection(target)
    if (sessionId && target === undefined && !workspace) throw new TasteContractError('WORKSPACE_NOT_FOUND', 'Workspace unavailable.')
    return this.#entryMutation('create', this.entries.create(fieldsToSave, { target: workspace, request }))
  }

  async updateEntry({ entryId, patch, expectedRevision, target, adopt = false }) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TasteContractError('INVALID_INPUT', 'An entry patch is required.')
    if (target !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
      throw new TasteContractError('INVALID_INPUT', 'expectedRevision is required to change a preference’s scope.')
    }
    const workspace = target === undefined ? undefined : this.workspaces.selection(target)
    return this.#entryMutation('update', this.entries.update(entryId, editableOf(patch), { expectedRevision, adopt: adopt === true, target: workspace }))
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

  async remember(input, session, { acknowledgeInSession = false, signal } = {}) {
    const scope = canonicalEnum(input.scope ?? 'global', TASTE_SCOPES, 'scope')
    const target = scope === 'workspace' ? await this.workspaces.resolve(session) : null
    if (scope === 'workspace' && !target) throw new TasteContractError('WORKSPACE_NOT_FOUND', 'This session has no effective workspace.')
    await this.matching.confirm(target, session)
    const first = target && !this.workspaceFor(target)?.ownerId
    const entry = await this.#storage.run('tasteRemember', { fields: editableOf(input), target }, { refresh: true, signal, isCurrent: () => this.current(session, target) })
    if (first) this.matching.decorate(target, entry.ownerId)
    const state = acknowledgeInSession && this.#sessionBaselines.get(session)
    if (state) {
      // A concurrent startup refresh can publish the saved revision after the
      // tool receipt. Keep the exact acknowledgment until it becomes visible.
      if (state.acknowledged.size >= 128) state.acknowledged.delete(state.acknowledged.keys().next().value)
      state.acknowledged.set(entry.entryId, entry.revision)
    }
    this.#audit('remember', { action: 'remember', entryId: entry.entryId, ownerId: entry.ownerId, revision: entry.revision }, session)
    return entry
  }

  current(session, target) {
    const live = this.agents?.get?.(session?.id)?.session
    if (live && live !== session) return false
    if (!target) return !this.#closed
    const next = this.workspaces.targetForSession(session)
    return !this.#closed && target.workspaceId === next?.workspaceId && target.path === next?.path
  }

  async recall({ query = '', category, scope, limit }, session, signal) {
    if (!this.config().tasteLearningEnabled) return []
    if (typeof query !== 'string') throw new TasteContractError('INVALID_INPUT', 'query must be a string.')
    if (category !== undefined) canonicalEnum(category, TASTE_CATEGORIES, 'category')
    if (scope !== undefined) canonicalEnum(scope, TASTE_SCOPES, 'scope')
    const target = await this.workspaces.resolve(session)
    if (!this.workspaces.registry()) await this.matching.confirm(target, session)
    const filter = { query, category, scope, limit: Number.isSafeInteger(limit) ? Math.min(20, Math.max(1, limit)) : 8 }
    const entries = await this.#storage.run('tasteRecall', { target, filter }, { signal, isCurrent: () => this.current(session, target) && this.config().tasteLearningEnabled })
    this.#audit('recall', { action: 'recall', count: entries.length }, session)
    return entries
  }

  #tier1Inputs(session) {
    const { tasteLearningEnabled: enabled, tasteHotMaxEntries: hotMaxEntries, tasteHotMaxTokens: hotMaxTokens } = this.config()
    const ownerId = this.workspaceFor(this.workspaces.targetForSession(session))?.ownerId ?? null
    const storeVersion = this.#storage.snapshot?.version
    return { ownerId, storeVersion, enabled, hotMaxEntries, hotMaxTokens }
  }

  #selectTier1(inputs) {
    const entries = inputs.enabled ? (this.#storage.snapshot?.entries ?? []).filter(e => e.ownerId === null || e.ownerId === inputs.ownerId) : []
    const { linesById, text } = selectTasteCardSnapshot({ entries, ...inputs })
    return { ...inputs, linesById, text }
  }

  renderTier1(context) {
    const session = context?.agent?.session
    if (isDelegatedChild(context) || session?.header?.origin === 'subagent') return ''
    const state = this.#sessionBaselines.get(session)
    if (state) return state.frozenText
    const { text, ...delivered } = this.#selectTier1(this.#tier1Inputs(session))
    if (session) this.#sessionBaselines.set(session, { frozenText: text, delivered, acknowledged: new Map() })
    return text
  }

  peekSessionTasteDelta(session) {
    const state = this.#sessionBaselines.get(session)
    if (!state) return null
    const inputs = this.#tier1Inputs(session)
    if (Object.keys(inputs).every(key => inputs[key] === state.delivered[key])) return null
    const { linesById } = this.#selectTier1(inputs)
    const nextDelivered = { ...inputs, linesById }
    const previous = { ...state.delivered, linesById: new Map(state.delivered.linesById) }
    for (const [id, revision] of state.acknowledged) {
      const selected = linesById.get(id)
      if (selected?.entry.revision === revision) previous.linesById.set(id, selected)
      if (selected?.entry.revision >= revision) state.acknowledged.delete(id)
    }
    const text = renderTasteDelta(previous, nextDelivered, { maxChars: inputs.hotMaxTokens * 4 })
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
    return this.#storage.run('tasteRenderSlice', {
      target, targetKind, targetName, maxEntries: Math.min(tasteHotMaxEntries, maxEntries ?? Infinity),
      maxChars: Math.min(65536, tasteHotMaxTokens * 4, maxChars ?? Infinity),
    }, { deadline: performance.now() + 500, isCurrent: () => this.config().tasteLearningEnabled &&
      (session ? this.current(session, target) : this.workspaces.current(target)) })
  }

  saveChildSlice(childId, slice) {
    return this.#storage.run('tasteSaveSlice', { childId, slice }, { deadline: performance.now() + 500, isCurrent: () => this.config().tasteLearningEnabled })
  }
  loadChildSlice(childId) {
    return this.#storage.run('tasteSlice', { childId }, { deadline: performance.now() + 500 })
  }

  async #rootSessionId({ sessionId, rootSessionId }, request) {
    const id = sessionId === undefined ? canonicalText(rootSessionId, 'rootSessionId', 128) : canonicalText(sessionId, 'sessionId', 128)
    const source = request.pin(id)
    let root = id
    if (sessionId !== undefined) {
      const lineage = await this.workspaces.queries.run('traceSession', id, request.deadline, request.isCurrent)
      request.check()
      const traced = lineage?.root?.header
      if (lineage?.complete !== true || !traced?.id || traced.origin === 'subagent' || (traced.delegationDepth ?? 0) !== 0) {
        throw new TasteContractError('SESSION_UNAVAILABLE')
      }
      root = canonicalText(traced.id, 'rootSessionId', 128)
    }
    const header = root === id ? source : request.pin(root)
    if ((header?.delegationDepth ?? 0) > 0 || header?.origin === 'subagent') throw new TasteContractError('SESSION_UNAVAILABLE')
    return root
  }

  async sessionAutoAnswer(args) {
    const request = this.workspaces.request()
    const rootSessionId = await this.#rootSessionId(args, request)
    const row = await this.#storage.run('tasteToggle', { rootSessionId }, request)
    request.check()
    if (row) return row
    const pending = this.#defaults.get(rootSessionId)
    if (pending) {
      const result = await waitForPreparation(this.#fillDefault(rootSessionId, pending, request.deadline), request.deadline)
      request.check()
      return result
    }
    return { rootSessionId, enabled: this.config().tasteAutoAnswerDefault, source: 'fallback' }
  }
  async setSessionAutoAnswer(args) {
    const order = ++this.#intent
    const { enabled } = args
    const request = this.workspaces.request()
    const rootSessionId = await this.#rootSessionId(args, request)
    request.check()
    // Order at ingress, not when a child finally resolves to its root. Eviction
    // must also fence unresolved older intents, never revive one.
    if (order <= this.#floor || order < this.#choices.get(rootSessionId)) throw new TasteContractError('STALE')
    this.#choices.set(rootSessionId, order)
    if (this.#choices.size > 128) {
      this.#floor = Math.min(...this.#choices.values())
      for (const [id, n] of this.#choices) if (n === this.#floor) this.#choices.delete(id)
    }
    const result = await this.#storage.run('tasteSetToggle', { rootSessionId, enabled }, {
      deadline: request.deadline,
      isCurrent: () => !this.#closed && request.isCurrent() && this.#choices.get(rootSessionId) === order,
    })
    this.#defaults.delete(rootSessionId)
    this.#audit('session-toggle', { rootSessionId, action: result.enabled ? 'enable' : 'disable' })
    return result
  }
  async initSessionAutoAnswerDefault(session) {
    const id = session?.id ?? session?.header?.id
    if (this.#closed) throw new TasteContractError('STORE_CLOSED')
    if (this.#defaults.get(id)?.session !== session) {
      if (this.#defaults.size >= 128) throw new TasteContractError('BUSY', 'Too many pending session defaults.')
      const registered = this.agents?.get?.(id)?.session === session
      this.#defaults.set(id, { session, registered, enabled: this.config().tasteAutoAnswerDefault })
    }
    return this.#fillDefault(id, this.#defaults.get(id))
  }

  #fillDefault(id, record, deadline = performance.now() + 5000) {
    if (record.flight) return record.flight
    record.failed = false
    record.flight = this.#storage.run('tasteDefault', { rootSessionId: id, enabled: record.enabled }, {
      deadline, isCurrent: () => this.#defaults.get(id) === record && this.current(record.session) &&
        (!record.registered || this.agents?.get?.(id)?.session === record.session),
    }).then(result => {
      if (this.#defaults.get(id) === record) this.#defaults.delete(id)
      this.#audit('session-toggle', { rootSessionId: id, action: 'initialize' }, record.session)
      return result
    }, error => {
      if (['STALE', 'DENIED'].includes(error.code) && this.#defaults.get(id) === record) this.#defaults.delete(id)
      record.failed = true
      record.flight = undefined
      throw error
    })
    return record.flight
  }

  async inspectLegacyDecision() {
    const { roots, fingerprint, ...info } = await this.#storage.inspectLegacy()
    return info
  }
  async importLegacyDecision({ sessionId } = {}) {
    const request = this.workspaces.request()
    const { deadline } = request
    const target = await this.workspaces.targetForId(sessionId, undefined, request)
    if (sessionId && !target) throw new TasteContractError('WORKSPACE_NOT_FOUND')
    const plan = await this.#storage.inspectLegacy(request)
    if (!plan.ok) return plan
    const paths = []
    for (const root of plan.roots) {
      request.check()
      const path = await this.#storage.probe('workspaceRealpath', root, { timeoutMs: Math.min(500, deadline - performance.now()) })
      paths.push([root, path ?? null])
    }
    const targets = this.workspaces.registered()
    const result = await this.#storage.run('tasteLegacyImport', { targets, target, paths, fingerprint: plan.fingerprint },
      { deadline, refresh: true, isCurrent: () => request.isCurrent() && JSON.stringify(targets) === JSON.stringify(this.workspaces.registered()) })
    this.#audit('migration', { action: 'import', outcome: result.ok ? 'success' : 'unavailable', imported: result.imported, skipped: result.skipped })
    return result
  }

  async handleQuestionHook({ agent, request, signal }) {
    const session = agent.session
    const target = await this.workspaces.resolve(session)
    if (!target || !this.#storage.snapshot) return { outcome: 'ask_user', reason: 'unavailable' }
    const workspace = this.workspaceFor(target)
    if (!workspace || this.matching.uncertain(target)) return { outcome: 'ask_user', reason: 'workspace_changed' }
    const { tasteSidecarChain, tasteTimeoutMs, tasteHotMaxEntries, tasteHotMaxTokens } = this.config()
    const started = Date.now()
    const abort = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal
    const remaining = () => Math.max(1, tasteTimeoutMs - (Date.now() - started))
    const resolved = await withTasteDeadline(async preparationSignal => {
      preparationSignal.throwIfAborted()
      const entries = await this.#storage.run('tasteRelevant', { target, filter: { questions: request.questions,
        hotMaxEntries: tasteHotMaxEntries, hotMaxTokens: tasteHotMaxTokens } },
        { signal: preparationSignal, isCurrent: () => this.current(session, target) })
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
    if (!this.current(session, target) || !this.sameEffectiveWorkspace(workspace, session, result.citedEntryIds)) return { outcome: 'ask_user', reason: 'workspace_changed' }
    const proof = { target, ownerId: workspace.ownerId, fallback: this.config().tasteAutoAnswerDefault,
      revisions: Object.fromEntries(resolved.value.entries.map(e => [e.entryId, e.revision])) }
    return { ...result, workspace, proof, citedEntries: resolved.value.entries.filter(entry => result.citedEntryIds.includes(entry.entryId)) }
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

  #caseTarget(row, request = this.workspaces.request()) {
    if (this.agents?.get?.(row.rootSessionId)?.session) {
      request.pin(row.rootSessionId)
      return this.#liveCaseTarget(row)
    }
    return this.workspaces.targetForId(row.rootSessionId, row.workspaceKey || undefined, request)
  }

  #liveCaseTarget(row, fallback = null) {
    const session = this.agents?.get?.(row.rootSessionId)?.session
    return session ? this.workspaces.targetForSession(session) : fallback
  }

  async #publicCase(row, request = this.workspaces.request()) {
    if (!row) return null
    if (this.#closed) return this.#redactedCase(row)
    const target = await this.#caseTarget(row, request)
    request.check()
    return this.#projectCase(row, target)
  }

  #redactedCase({ workspaceKey, ...result }) { return { ...result, ownerId: null, citedEntries: [] } }
  #projectCase(row, target) {
    const { workspaceKey, ...result } = row
    const view = this.#runtimeView(this.#liveCaseTarget(row, target))
    return { ...result, ownerId: view.ownerId, citedEntries: this.#visibleCitations(row, view) }
  }

  async autoAnswerHistory({ sessionId, limit } = {}) {
    const request = this.workspaces.request()
    if (sessionId) request.pin(sessionId)
    const rows = await this.autoAnswerStore.listCases({ rootSessionId: sessionId, limit }, request)
    const key = row => JSON.stringify([row.rootSessionId, row.workspaceKey])
    const targets = new Map()
    for (const row of rows) {
      if (!targets.has(key(row))) targets.set(key(row), await this.#caseTarget(row, request))
    }
    request.check()
    return rows.map(row => this.#projectCase(row, targets.get(key(row))))
  }
  async caseForCall({ sessionId, callId }) {
    const request = this.workspaces.request()
    request.pin(sessionId)
    return this.#publicCase(await this.autoAnswerStore.caseForCall({ rootSessionId: sessionId, callId }, request), request)
  }
  async getAutoAnswerCase({ caseId }) {
    const request = this.workspaces.request()
    return this.#publicCase(await this.autoAnswerStore.getCase(caseId, request), request)
  }
  async waitForCase({ sessionId, callId, afterUpdatedAt }, signal) {
    return this.#publicCase(await this.graceCoordinator.waitForCase({ rootSessionId: sessionId, callId, afterUpdatedAt }, signal))
  }
  // An acknowledged mutation is still a success if optional enrichment fails.
  async #receipt(row) {
    try { return await this.#publicCase(row) }
    catch { return this.#redactedCase(row) }
  }
  async applyCaseNow(args) { return this.#receipt(await this.graceCoordinator.applyNow(args)) }
  async holdCase(args) { return this.#receipt(await this.graceCoordinator.hold(args)) }
  async submitHeldCase(args) { return this.#receipt(await this.graceCoordinator.submitHeld(args)) }
  async #feedback({ caseId }) {
    const request = this.workspaces.request()
    const row = await this.autoAnswerStore.getCase(caseId, request)
    if (!row) throw new TasteContractError('CASE_CONFLICT')
    const target = await this.#caseTarget(row, request)
    request.check()
    const view = this.#runtimeView(target)
    const ids = this.#visibleCitations(row, view).map(entry => entry.entryId)
    const isCurrent = () => request.isCurrent() && this.#runtimeView(target).ownerId === view.ownerId
    const entryIdsFor = () => this.autoAnswerStore.feedbackIds(ids, { deadline: request.deadline, isCurrent })
    const receipt = saved => {
      try { if (isCurrent()) return this.#projectCase(saved, target) } catch { /* Already committed. */ }
      return this.#redactedCase(saved)
    }
    return { entryIdsFor, receipt }
  }
  async acknowledgeCase({ caseId, promoteTrial }) {
    const { entryIdsFor, receipt } = await this.#feedback({ caseId })
    return receipt(await this.graceCoordinator.acknowledgeCase({ caseId, promoteTrial }, entryIdsFor))
  }
  async correctCase({ caseId, note }) {
    const { entryIdsFor, receipt } = await this.#feedback({ caseId })
    const result = await this.graceCoordinator.correctCase({ caseId, note }, entryIdsFor)
    return { case: receipt(result.case), delivered: result.delivered }
  }
}
