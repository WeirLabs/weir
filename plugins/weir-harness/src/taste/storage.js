import { createBackground } from '../background/index.js'
import { TasteContractError } from './store/contracts.js'

const failure = code => new TasteContractError(code, code === 'PENDING' || code === 'UNKNOWN'
  ? 'Taste write pending confirmation. Refresh before making another change.'
  : `Taste operation unavailable (${code}).`)

export class TasteStorage {
  #tasks
  #roots = new Map()
  #opening
  #closed = false
  #ready = false
  #snapshot
  #epoch = 0
  #generation = 0
  #state = 'idle'
  get status() {
    return { state: this.#state, generation: this.#generation, retryable: ['idle', 'unavailable'].includes(this.#state) }
  }

  constructor(profileContext, tasteDirectory, recover) {
    this.#tasks = createBackground({ profileContext, tasteDirectory: tasteDirectory || undefined, ownsWorkspace: root => this.#roots.has(root) })
    this.recover = recover
  }

  async probe(op, root, options = {}) {
    this.#roots.set(root, (this.#roots.get(root) ?? 0) + 1)
    try {
      const result = await this.#tasks.run(op, { root }, { timeoutMs: 500, ...options })
      return result.ok ? result.value : undefined
    } finally {
      const count = this.#roots.get(root) - 1
      if (count) this.#roots.set(root, count)
      else this.#roots.delete(root)
    }
  }

  get snapshot() { return this.#snapshot }

  async #run(op, input, { signal, isCurrent, preheat, deadline } = {}) {
    const timeoutMs = deadline ? deadline - performance.now() : 5000
    if (timeoutMs <= 0) throw failure('TIMEOUT')
    const result = await this.#tasks.run(op, input, { signal, timeoutMs, preheat, isCurrent: () => !this.#closed && (!isCurrent || isCurrent()) })
    if (!result.ok) {
      // This is a new authoritative read only. Never repeat a lost write or
      // interpret the readback as proof of which actor committed it.
      if (['UNKNOWN', 'PENDING'].includes(result.code) && !this.#closed) {
        const [read, args] = readback(op, input)
        void this.#run(read, args).then(() => this.#ready && this.refresh()).catch(() => {})
      }
      throw failure(result.code)
    }
    if (result.value.error) {
      if (!this.#closed && this.#state === 'ready' && ['STORE_UNAVAILABLE', 'SCHEMA_TOO_NEW'].includes(result.value.error)) {
        this.#state = 'unavailable'
      }
      throw failure(result.value.error)
    }
    return result.value.data
  }

  async #open(existingOnly, deadline) {
    const info = await this.#run('tasteInspect', {}, { deadline })
    if (!info && existingOnly) return false
    const evidence = []
    for (const root of info?.roots ?? []) {
      const timeout = () => Math.min(500, deadline - performance.now())
      const path = await this.probe('workspaceRealpath', root, { timeoutMs: timeout() })
      const git = path && await this.probe('workspaceGit', path, { timeoutMs: timeout() })
      evidence.push({ path: path ?? null, git: git ?? { status: 'unknown' } })
    }
    const count = await this.#run('tasteOpen', { version: info?.version ?? 0, fingerprint: info?.fingerprint ?? null, evidence }, { deadline })
    if (count) this.recover(count)
    await this.refresh(deadline)
    this.#ready = true
    return true
  }

  async ready(existingOnly = false, deadline = performance.now() + 5000) {
    if (this.#closed) throw failure('STORE_CLOSED')
    if (this.#opening) {
      if (await this.#opening || existingOnly) return this.#ready
    }
    if (this.#ready && this.#state === 'ready') return true
    if (!this.#opening) {
      this.#generation++
      this.#state = 'loading'
      // A previously opened store needs only a read. Re-running initialization
      // would interrupt live auto-answer cases as if the Host had restarted.
      const prepare = this.#ready ? this.refresh(deadline).then(() => true) : this.#open(existingOnly, deadline)
      this.#opening = prepare.then(open => {
        this.#state = 'ready'
        return open
      }, error => {
        this.#state = 'unavailable'
        throw error
      }).finally(() => { this.#opening = undefined })
    }
    return this.#opening
  }

  async refresh(deadline = performance.now() + 5000) {
    const epoch = ++this.#epoch
    const snapshot = await this.#run('tasteSnapshot', {}, { deadline })
    if (!this.#closed && epoch === this.#epoch) this.#snapshot = snapshot
  }

  inspectLegacy() { return this.#run('tasteLegacy', {}) }

  async run(op, input, options = {}) {
    const deadline = options.deadline ?? performance.now() + 5000
    await this.ready(false, deadline)
    const result = await this.#run(op, input, { ...options, deadline })
    if (options.refresh) await this.refresh(deadline).catch(() => {})
    return result
  }

  close() {
    this.#closed = true
    this.#snapshot = undefined
    return this.#tasks.close()
  }
}

export function entryOperations(storage, workspaces, matching) {
  const run = storage.run.bind(storage)
  const change = (op, input, options) => run(op, input, { refresh: true, ...options })
  return Object.freeze({
    async create(fields, { target = null } = {}) {
      await matching.confirm(target)
      const first = target && !storage.snapshot.bindings.some(b => b.path === target.path)
      const entry = await change('tasteCreate', { target, fields }, { isCurrent: () => workspaces.current(target) })
      if (first) matching.decorate(target, entry.ownerId)
      return entry
    },
    async update(entryId, patch, { target, adopt = false, ...options } = {}) {
      await matching.confirm(target)
      const first = target && !storage.snapshot.bindings.some(b => b.path === target.path)
      const entry = await change('tasteEdit', {
        entryId, patch, options, adopt, target: target ?? null, changeTarget: target !== undefined,
      }, { isCurrent: () => workspaces.current(target) })
      if (first) matching.decorate(target, entry.ownerId)
      return entry
    },
    get: entryId => run('tasteGet', { entryId }),
    list: (filter = {}) => run('tasteList', { filter }),
    storeVersion: () => run('tasteVersion', {}),
    setStatus: (entryId, status, options = {}) => change('tasteStatus', { entryId, status, options }),
    revisions: entryId => run('tasteRevisions', { entryId }),
    rollbackRevision: (entryId, revision) => change('tasteRollback', { entryId, revision }),
    softDelete: entryId => change('tasteDelete', { entryId, hard: false }),
    hardDelete: entryId => change('tasteDelete', { entryId, hard: true }),
    listEvidence: entryId => run('tasteEvidence', { entryId }),
    addEvidence: fields => run('tasteAddEvidence', { fields }),
    hasEvidenceFromSession: (entryId, sessionId) => run('tasteEvidenceFrom', { entryId, sessionId }),
    listSuppressions: (filter = {}) => run('tasteSuppressions', { filter }),
    removeSuppression: suppressionId => run('tasteUnsuppress', { suppressionId }),
    listDocSuggestions: (filter = {}) => run('tasteSuggestions', { filter }),
    dismissDocSuggestion: suggestionId => run('tasteDismissDoc', { suggestionId }),
    addDocSuggestion: fields => run('tasteSuggest', { fields }),
    acceptPendingSuggestion: (entryId, suggestionId) => change('tasteResolve', { entryId, suggestionId, accept: true }),
    dismissPendingSuggestion: (entryId, suggestionId) => change('tasteResolve', { entryId, suggestionId, accept: false }),
    incrementStats: (entryIds, field) => change('tasteStats', { entryIds, field }),
    getSessionAutoAnswer: rootSessionId => run('tasteToggle', { rootSessionId }),
    setSessionAutoAnswer: (rootSessionId, enabled) => run('tasteSetToggle', { rootSessionId, enabled }),
    getCaptureCursor: sessionId => run('tasteCursor', { sessionId }),
    advanceCaptureCursor: (sessionId, lastSeq, lastExtractedAt = null, options) => run('tasteAdvance', { sessionId, lastSeq, lastExtractedAt }, options),
  })
}

export function caseOperations(storage) {
  const run = storage.run.bind(storage)
  async function guarded(op, input, guard, refresh) {
    try { return await run(op, input, { isCurrent: guard, refresh }) }
    catch (err) {
      if (['STALE', 'DENIED'].includes(err.code)) return null
      throw err
    }
  }
  return Object.freeze({
    createCase: (fields, { guard, proof = null } = {}) => guarded('tasteCreateCase', { fields, proof }, guard, false),
    getCase: caseId => run('tasteCase', { caseId }),
    listCases: filter => run('tasteCases', { filter }),
    caseForCall: filter => run('tasteCall', { filter }),
    applied: (rootSessionId, calls) => run('tasteApplied', { rootSessionId, calls }),
    transitionCase: (caseId, expectedStates, patch, { guard, effect = null, proof = null } = {}) =>
      guarded('tasteTransition', { caseId, expectedStates, patch, effect, proof }, guard, effect !== null),
  })
}

function readback(op, input) {
  if (['tasteDefault', 'tasteSetToggle'].includes(op)) return ['tasteToggle', { rootSessionId: input.rootSessionId }]
  if (op === 'tasteExport') return ['tasteExportReceipt', { format: input.format, transfer: input.transfer, stamp: input.stamp }]
  if (op === 'tasteAdvance') return ['tasteCursor', { sessionId: input.sessionId }]
  if (op === 'tasteTransition') return ['tasteCase', { caseId: input.caseId }]
  if (op === 'tasteSaveSlice') return ['tasteSlice', { childId: input.childId }]
  if (op === 'tasteOpen') return ['tasteInspect', {}]
  if (input.entryId) return ['tasteGet', { entryId: input.entryId }]
  return ['tasteReadback', {}]
}
