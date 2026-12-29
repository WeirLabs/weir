import { isDeepStrictEqual } from 'node:util'
import { userTextMessage } from '../../shared/user-message.js'
import { TasteContractError, canonicalText } from '../store/contracts.js'
import { computeGraceDurationMs } from './duration.js'
import { validateProposedAnswers } from './evaluator.js'

export { computeGraceDurationMs } from './duration.js'
export const PENDING_GRACE_STATES = Object.freeze(['grace_countdown', 'held'])

export const abortGrace = signal => Object.assign(new DOMException('The question wait was aborted.', 'AbortError'), { cause: signal?.reason })
const conflict = () => new TasteContractError('CASE_CONFLICT', 'This auto-answer card is no longer in the expected state.')
const sessionRouteOf = session => session?.requestHeader?.()?.config ?? session?.requestContext?.()
const answerText = answer => [...answer.selected, answer.custom].filter(Boolean).join('; ') || '(skipped)'
const comparableAnswers = answers => answers.map(({ id, selected, custom }) => ({ id, selected: [...selected].sort(), custom }))

export class GraceCardCoordinator {
  pendingGraceFlights = new Map()
  caseWaiters = new Set()
  #starting = new Set()
  #closed = false
  #closing

  constructor({ store, entries, audit, recordGraceOverride, getAgent, entryIdsFor = row => row.citedEntryIds }) {
    Object.assign(this, { store, entries, audit, recordGraceOverride, getAgent, entryIdsFor })
  }

  #record(action, row, extra = {}) {
    // Observers must never prevent a committed answer from settling its Hook.
    try { this.audit?.({ action, caseId: row.caseId, rootSessionId: row.rootSessionId, state: row.state,
      feedbackState: row.feedbackState, ...extra }, row) } catch { /* Best-effort audit. */ }
    for (const waiter of this.caseWaiters) {
      if (waiter.rootSessionId === row.rootSessionId && waiter.callId === row.callId && row.updatedAt > waiter.afterUpdatedAt) waiter.resolve(row)
    }
  }

  waitForCase({ rootSessionId, callId, afterUpdatedAt = -1 }, signal) {
    if (!Number.isSafeInteger(afterUpdatedAt) || afterUpdatedAt < -1) {
      throw new TasteContractError('INVALID_INPUT', 'afterUpdatedAt must be a nonnegative integer or -1.')
    }
    if (signal?.aborted) return Promise.reject(abortGrace(signal))
    if (this.#closed) return Promise.resolve(null)
    rootSessionId = canonicalText(rootSessionId, 'rootSessionId', 128)
    callId = canonicalText(callId, 'callId', 256)
    // Register before the asynchronous read so a commit cannot slip past.
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.caseWaiters.delete(waiter)
        signal?.removeEventListener('abort', onAbort)
      }
      const waiter = { rootSessionId, callId, afterUpdatedAt, resolve: row => { cleanup(); resolve(row) } }
      const onAbort = () => { cleanup(); reject(abortGrace(signal)) }
      this.caseWaiters.add(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      const read = async () => {
        const current = await this.store.caseForCall({ rootSessionId, callId })
        if (current && current.updatedAt > afterUpdatedAt) waiter.resolve(current)
      }
      void read().catch(error => { cleanup(); reject(error) })
    })
  }

  startGrace(input) {
    const started = this.#start(input)
    this.#starting.add(started)
    return started.then(flight => {
      this.#starting.delete(started)
      return flight.promise
    }, error => {
      this.#starting.delete(started)
      throw error
    })
  }

  async #start({ agent, rootSessionId, workspaceKey, callId, questions, proposedAnswers, rationale, citedEntryIds, citedEntries,
    signal, minMs, maxMs, proof, canStart = () => true, canApply = () => true }) {
    if (signal?.aborted || this.#closed) throw abortGrace(signal)
    const graceMs = computeGraceDurationMs({ questions, proposedAnswers, rationale, citedEntries, minMs, maxMs })
    const row = await this.store.createCase({ rootSessionId, workspaceKey, callId, questions, proposedAnswers, rationale, citedEntryIds, graceMs }, {
      proof, guard: () => !this.#closed && !signal?.aborted && canStart(),
    })
    if (!row) {
      if (signal?.aborted || this.#closed) throw abortGrace(signal)
      throw conflict()
    }
    const { caseId, graceDeadlineAt } = row
    const flight = { ...Promise.withResolvers(), signal, proposedAnswers, questions, citedEntryIds, rootSessionId, workspaceKey, agent, canApply, proof, row }
    flight.onAbort = () => { void this.#stop(caseId, flight, 'cancelled') }
    this.pendingGraceFlights.set(caseId, flight)
    signal?.addEventListener('abort', flight.onAbort, { once: true })
    this.#record('start', row, { durationMs: graceMs })
    if (signal?.aborted) flight.onAbort()
    else if (!this.#closed) {
      flight.timer = setTimeout(() => {
        void this.applyNow({ caseId }, 'expire').catch(error => {
          if (error?.code !== 'CASE_CONFLICT') void this.#stop(caseId, flight, 'interrupted', error)
        })
      }, Math.max(0, graceDeadlineAt - Date.now()))
      flight.timer.unref()
    }
    return flight
  }

  #settle(caseId, flight, answers, error) {
    if (this.pendingGraceFlights.get(caseId) !== flight) return
    this.pendingGraceFlights.delete(caseId)
    clearTimeout(flight.timer)
    flight.signal?.removeEventListener('abort', flight.onAbort)
    if (error) flight.reject(error)
    else flight.resolve({ answers })
  }

  async #stop(caseId, flight, state, error = abortGrace(flight.signal)) {
    clearTimeout(flight.timer)
    let row
    try {
      row = await this.store.transitionCase(caseId, PENDING_GRACE_STATES, { state, graceDeadlineAt: null })
    } catch (failure) {
      // If storage is unavailable, unblock the Hook. Reopening recovers the row.
      this.#settle(caseId, flight, null, failure)
      return
    }
    if (row) {
      this.#record(state === 'cancelled' ? 'cancel' : 'interrupt', row)
      this.#settle(caseId, flight, null, error)
    }
  }

  #flight(caseId) {
    const id = canonicalText(caseId, 'caseId', 128)
    const flight = this.pendingGraceFlights.get(id)
    if (!flight || this.#closed || flight.signal?.aborted) throw conflict()
    return [id, flight]
  }

  async #transition(caseId, flight, expected, patch, action, effect, canCommit = () => true) {
    const row = await this.store.transitionCase(caseId, [expected], { graceDeadlineAt: null, ...patch }, {
      proof: expected === 'grace_countdown' && patch.state === 'applied' ? flight.proof : null,
      guard: () => !flight.signal?.aborted && !this.#closed && canCommit(), effect,
    })
    if (!row) throw conflict()
    clearTimeout(flight.timer)
    flight.timer = undefined
    this.#record(action, row)
    if (row.state === 'applied') this.#settle(caseId, flight, row.finalAnswers)
    return row
  }

  async applyNow({ caseId }, action = 'apply-now') {
    const [id, flight] = this.#flight(caseId)
    let stillVisible = true
    try {
      return await this.#transition(id, flight, 'grace_countdown', { state: 'applied', finalAnswers: flight.proposedAnswers }, action,
        { field: 'applied_count' },
        () => { stillVisible = flight.canApply(); return stillVisible })
    } catch (error) {
      if (!stillVisible || (flight.proof && this.pendingGraceFlights.has(id) && (await this.store.getCase(id))?.state === 'grace_countdown')) await this.#stop(id, flight, 'interrupted', conflict())
      throw error
    }
  }

  async hold({ caseId }) {
    const [id, flight] = this.#flight(caseId)
    return this.#transition(id, flight, 'grace_countdown', { state: 'held' }, 'hold')
  }

  async submitHeld({ caseId, answers, updateTaste = false }) {
    const [id, flight] = this.#flight(caseId)
    if (!validateProposedAnswers(flight.questions, answers, { manual: true })) {
      throw new TasteContractError('INVALID_INPUT', 'Submit one valid answer per question in order.')
    }
    const changed = !isDeepStrictEqual(comparableAnswers(answers), comparableAnswers(flight.proposedAnswers))
    const override = changed || updateTaste === true
    const row = await this.#transition(id, flight, 'held', { state: 'applied', finalAnswers: answers, feedbackState: changed ? 'overridden' : 'none' },
      'submit-held', { ids: this.entryIdsFor(flight.row), field: override ? 'overridden_count' : 'applied_count' })
    if (override) {
      const excerpt = row.finalAnswers.map(answerText).join('\n')
      this.#capture(row, excerpt, flight.agent)
    }
    return row
  }

  async acknowledgeCase({ caseId, promoteTrial = false }, entryIdsFor = this.entryIdsFor) {
    const row = await this.store.transitionCase(caseId, ['applied'], { feedbackState: 'acknowledged' }, {
      guard: () => !this.#closed,
      effect: { field: 'acknowledge', ids: entryIdsFor(), promoteTrial: promoteTrial === true },
    })
    if (!row) throw conflict()
    this.#record('acknowledge', row)
    return row
  }

  async correctCase({ caseId, note }, entryIdsFor = this.entryIdsFor) {
    const correctionNote = canonicalText(note, 'note', 1000)
    const row = await this.store.transitionCase(caseId, ['applied'], { feedbackState: 'corrected', correctionNote }, {
      guard: () => !this.#closed,
      effect: { field: 'overridden_count', ids: entryIdsFor() },
    })
    if (!row) throw conflict()
    this.#record('correct', row)
    const agent = this.#liveAgent(row.rootSessionId)
    this.#capture(row, correctionNote, agent)
    const delivered = agent ? await this.#deliver(row, agent) : false
    return { case: row, delivered }
  }

  #liveAgent(rootSessionId) {
    try {
      const agent = this.getAgent?.(rootSessionId)
      const header = agent?.session?.header
      if (agent && (header?.delegationDepth ?? 0) < 1 && header?.origin !== 'subagent') return agent
    } catch { /* The live registry may be shutting down. */ }
  }

  async #deliver(row, agent) {
    try {
      // Defer idle wakeups; do not reenter session publication from an action.
      if (agent.status === 'idle') await new Promise(resolve => setTimeout(resolve, 0))
      if (this.#closed || this.#liveAgent(row.rootSessionId) !== agent) return false
      const message = userTextMessage(row.correctionNote, 'weir-taste-correction')
      await (agent.status === 'idle' ? agent.followup(message) : agent.steer(message))
      return true
    } catch { return false }
  }

  #capture(row, excerpt, agent) {
    const summary = row.questions.map((question, i) => `Question: ${question.question}\nProposed: ${answerText(row.proposedAnswers[i])}`).join('\n')
    try {
      void Promise.resolve(this.recordGraceOverride?.({ sessionId: row.rootSessionId, workspaceKey: row.workspaceKey || undefined,
        sessionRoute: sessionRouteOf(agent?.session), citedEntryIds: row.citedEntryIds, summary, excerpt })).catch(() => {})
    } catch { /* Capture failure does not undo user feedback. */ }
  }

  async #shutdown() {
    // Wait only for persistence/registration, never the outstanding Hook results.
    await Promise.allSettled(this.#starting)
    await Promise.all([...this.pendingGraceFlights].map(([id, flight]) => this.#stop(id, flight, 'interrupted')))
    for (const waiter of this.caseWaiters) waiter.resolve(null)
  }

  close() {
    this.#closed = true
    for (const flight of this.pendingGraceFlights.values()) clearTimeout(flight.timer)
    return this.#closing ??= this.#shutdown()
  }
}
