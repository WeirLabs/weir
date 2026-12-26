import { resolveTasteModelRoute, withTasteDeadline } from '../sidecar.js'
import { runExtraction } from './extractor.js'
import { scanCaptureSignals, stripCodeDumps } from './triggers.js'
import { buildCaptureWindow, captureKeywords } from './window.js'

const DEFAULT_DEBOUNCE_MS = 8000
const MAX_SCAN_EVENTS = 512
const observedTypes = new Set(['user/message', 'turn/end', 'assistant/message', 'tool/call', 'tool/result'])
const rootSession = session => Boolean(session) && (session.header?.delegationDepth ?? 0) < 1 && session.header?.origin !== 'subagent'
const sessionIdOf = session => session?.id ?? session?.header?.id

function snapshot(session, fromSeq, throughSeq) {
  return session.snapshotEvents?.(fromSeq, throughSeq + 1) ?? []
}

export class TasteCaptureScheduler {
  #pending = new Map()
  #ready = []
  #active = new Map()
  #closed = false
  #paused = false
  #pausedThrough = new WeakMap()

  constructor({ broker, llm, debounceMs = Number(process.env.WEIR_IT_TASTE_DEBOUNCE_MS ?? DEFAULT_DEBOUNCE_MS) }) {
    this.broker = broker
    this.llm = llm
    this.debounceMs = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : DEFAULT_DEBOUNCE_MS
  }

  #enabled() { return !this.#closed && !this.#paused && Boolean(this.llm?.stream) && this.broker.config().tasteLearningEnabled === true }

  // Only schedule work here; the post-commit listener must never append or block.
  observeEvent(session, event) {
    if (this.#closed || !rootSession(session) || !Number.isSafeInteger(event?.seq)) return
    if (!this.#enabled()) {
      // Don't learn from this live session's opt-out interval if re-enabled.
      this.#pausedThrough.set(session, event.seq)
      return
    }
    const sessionId = sessionIdOf(session)
    if (!sessionId || event.seq < (session.inheritedEventCount ?? 0)) return
    if (!this.#pending.has(sessionId) && !observedTypes.has(event.type)) return
    this.#scheduleScan(session, sessionId, event.seq, false)
  }

  triggerCaptureNow(session) {
    if (!this.#enabled()) return Promise.resolve(null)
    if (!session) return this.flush()
    const id = sessionIdOf(session)
    if (!id || !rootSession(session) || !Number.isSafeInteger(session.seq) || session.seq <= 0) return Promise.resolve(null)
    return this.#scheduleScan(session, id, session.seq - 1, true)
  }

  #scheduleScan(session, sessionId, throughSeq, immediate) {
    let job = this.#pending.get(sessionId)
    if (!job) {
      if (this.#pending.size >= 64) return Promise.resolve(null)
      job = this.#job(sessionId, signal => this.#scan(job.session, sessionId, job.throughSeq, signal))
      this.#pending.set(sessionId, job)
    }
    job.session = session
    job.throughSeq = Math.max(job.throughSeq ?? -1, throughSeq)
    clearTimeout(job.timer)
    if (job.queued) {
      // A busy scheduler must still respect newly observed activity.
      this.#ready = this.#ready.filter(item => item !== job)
      job.queued = false
    }
    if (immediate) this.#enqueue(job)
    else {
      job.timer = setTimeout(() => this.#enqueue(job), this.debounceMs)
      job.timer.unref()
    }
    return job.promise
  }

  #job(sessionId, run) {
    let settle
    const promise = new Promise(resolve => { settle = resolve })
    return { sessionId, run, promise, settle }
  }

  #enqueue(job, priority = false) {
    clearTimeout(job.timer)
    job.queued = true
    if (priority) this.#ready.unshift(job)
    else this.#ready.push(job)
    this.#pump()
  }

  #pump() {
    if (!this.#enabled()) {
      this.#cancelPending()
      return
    }
    while (this.#active.size < 2) {
      const index = this.#ready.findIndex(job => !this.#active.has(job.sessionId))
      if (index < 0) return
      const [job] = this.#ready.splice(index, 1)
      if (this.#pending.get(job.sessionId) === job) this.#pending.delete(job.sessionId)
      const controller = new AbortController()
      this.#active.set(job.sessionId, { controller, promise: job.promise })
      const settle = result => {
        this.#active.delete(job.sessionId)
        job.settle(result)
        this.#pump()
      }
      void Promise.resolve().then(() => job.run(controller.signal)).then(settle, () => settle(null))
    }
  }

  async #scan(session, sessionId, throughSeq, signal) {
    if (signal.aborted || !this.#enabled()) return null
    const store = this.broker.entries
    const cursor = await store.getCaptureCursor(sessionId)
    if (signal.aborted || !this.#enabled()) return null
    const fromSeq = Math.max((cursor?.lastSeq ?? -1) + 1, (this.#pausedThrough.get(session) ?? -1) + 1,
      session.inheritedEventCount ?? 0, throughSeq + 1 - MAX_SCAN_EVENTS)
    if (fromSeq > throughSeq) return null
    const events = snapshot(session, fromSeq, throughSeq)
    // The native tool result does not identify who answered. Do not learn from
    // our own proposals; manual changes use the separate grace override path.
    const calls = events.filter(e => e.type === 'tool/call' && e.data?.name === 'ask_user_question' && e.data.callId).map(e => e.data.callId)
    const automaticCalls = new Set(calls.length ? await this.broker.autoAnswerStore.applied(sessionId, calls) : [])
    const humanEvents = automaticCalls.size ? events.filter(event => !automaticCalls.has(event.type === 'tool/result'
      ? event.data?.message?.toolCallId : event.type === 'tool/call' ? event.data?.callId : undefined)) : events
    const { signal: capture, retainFrom } = scanCaptureSignals(humanEvents)
    // Preserve unresolved trigger context across idle pauses and process restarts.
    const closedSeq = events.findLast(event => event.type === 'turn/end' && event.seq < retainFrom)?.seq ?? -1
    if (!capture) {
      if (closedSeq >= fromSeq && !signal.aborted && this.#enabled()) await store.advanceCaptureCursor(sessionId, closedSeq, null, { signal, isCurrent: () => this.#enabled() })
      return null
    }
    const { windowText, keywords } = buildCaptureWindow(humanEvents)
    const workspaceKey = session.header?.cwd
    const sessionRoute = session.requestHeader?.()?.config ?? session.requestContext?.()
    return this.#extract({ sessionId, workspaceKey, session, sessionRoute, windowText, keywords, ...capture,
      watermark: Math.max(capture.seqEnd, closedSeq), excerpt: capture.highlightText }, signal)
  }

  async #extract({ sessionRoute, ...input }, signal) {
    if (signal.aborted || !this.#enabled()) return null
    const { tasteSidecarChain, tasteTimeoutMs } = this.broker.config()
    const startedAt = Date.now()
    const resolved = await withTasteDeadline(() => resolveTasteModelRoute({ llm: this.llm, chain: tasteSidecarChain, sessionRoute }),
      { timeoutMs: tasteTimeoutMs, signal })
    if (signal.aborted || !this.#enabled()) return null
    if (resolved.kind === 'done') {
      return runExtraction({ ...input, signal, route: resolved.value, llm: this.llm, broker: this.broker,
        timeoutMs: Math.max(1, tasteTimeoutMs - (Date.now() - startedAt)) })
    }
    const { sessionId, workspaceKey, triggerKind } = input
    const record = { action: 'extract', triggerKind, outcome: resolved.kind, created: 0, reinforced: 0, refined: 0, docSuggested: 0, filtered: 0 }
    this.broker.auditCapture(record, { sessionId, workspaceKey })
    return record
  }

  submitOverride({ sessionId, workspaceKey, sessionRoute, excerpt, summary, citedEntryIds }) {
    if (this.#ready.length >= 64 || !this.#enabled() || !sessionId) return Promise.resolve(null)
    const windowText = [summary, excerpt].filter(text => typeof text === 'string').map(text => stripCodeDumps(text).trim().slice(0, 1200)).filter(Boolean).join('\n')
    if (!windowText) return Promise.resolve(null)
    const job = this.#job(sessionId, signal => this.#extract({ sessionId, workspaceKey, sessionRoute, excerpt,
      triggerKind: 'grace_card_override', strength: 'strong', windowText, keywords: captureKeywords(windowText), citedEntryIds }, signal))
    this.#enqueue(job, true)
    return job.promise
  }

  #cancelPending() {
    const jobs = new Set([...this.#pending.values(), ...this.#ready])
    this.#ready.length = 0
    this.#pending.clear()
    for (const job of jobs) { clearTimeout(job.timer); job.settle(null) }
  }

  // Force debounced scans to drain in tests; teardown cancels instead, leaving
  // an unsettled scan's watermark unchanged for the next process.
  async flush({ abort = false } = {}) {
    const jobs = new Set([...this.#pending.values(), ...this.#ready])
    const active = [...this.#active.values()]
    if (abort || !this.#enabled()) {
      this.#paused = true
      this.#cancelPending()
      for (const { controller } of active) controller.abort()
    } else {
      for (const job of jobs) if (!job.queued) this.#enqueue(job)
    }
    await Promise.all([...active.map(item => item.promise), ...[...jobs].map(job => job.promise)])
    if (!this.#closed) this.#paused = false
  }

  close() {
    this.#closed = true
    return this.flush({ abort: true })
  }
}
