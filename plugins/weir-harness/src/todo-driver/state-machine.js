// Task continuation state machine — pure core, one instance per session.
//
// Two decision points:
// - decideAtTurnStopping (the sanctioned boundary: a listener steers and the
//   machine runs another step) — the normal completed-turn continuation.
// - decideTurnEnd (bookkeeping from the durable turn/end reason) — user-abort
//   disarm and the provider-error delayed, counted retry path.
// User input always rearms and resets every counter.

export const PROVIDER_ERROR_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED',
  'RATE_LIMIT', 'RATE_LIMITED', 'OVERLOADED', 'UNAVAILABLE', 'TIMEOUT',
])

/** Classify an LlmFailure as a transient provider/network error. */
export function isProviderError(failure) {
  if (!failure || typeof failure !== 'object') return false
  const status = failure.status
  if (typeof status === 'number' && (status === 429 || status >= 500)) return true
  const code = typeof failure.code === 'string' ? failure.code : ''
  if (PROVIDER_ERROR_CODES.has(code)) return true
  const message = typeof failure.message === 'string' ? failure.message.toLowerCase() : ''
  return /\b(429|5\d\d|overloaded|rate limit|timed? ?out|timeout|connection|network|econnreset|etimedout)\b/.test(message)
}

/** Backoff for the n-th (1-based) consecutive provider error: 30s doubling, 5min cap. */
export function backoffDelay(errorStreak, baseMs = 30_000, capMs = 300_000) {
  const exponent = Math.max(0, errorStreak - 1)
  return Math.min(baseMs * 2 ** exponent, capMs)
}

/**
 * Turn-outcome classification — the single readable home of the AGENTS.md
 * §3.5 vocabulary. First hit wins; the row order IS the priority:
 * - Rows 1-6: a durable turn/end `reason`, when present, is the sole
 *   authority — `signal`/`error` inputs never override its conclusion.
 * - Rows 7-10 (reason absent): pre-classification only, at the turn-stopping
 *   moment before a durable turn/end exists. Signal before error, so a
 *   same-turn user interrupt is never masked by a pending provider error.
 * - Row 11: nothing anomalous — a turn closing normally.
 * @param {{ signal?: { aborted?: boolean, reason?: any }, reason?: any, error?: any }} input
 * @returns {{ kind: 'completed' } | { kind: 'user-abort' }
 *   | { kind: 'abort', causeKind?: string }
 *   | { kind: 'provider-error', failure: any } | { kind: 'error', failure: any }
 *   | { kind: 'other' } | { kind: 'ok' }}
 */
export function classifyTurnOutcome({ signal, reason, error } = {}) {
  if (reason && typeof reason === 'object') {
    if (reason.kind === 'completed') return { kind: 'completed' }
    if (reason.kind === 'aborted') {
      if (reason.reason?.kind === 'user') return { kind: 'user-abort' }
      return abortOutcome(causeKindOf(reason.reason))
    }
    if (reason.kind === 'error') {
      return isProviderError(reason.error)
        ? { kind: 'provider-error', failure: reason.error }
        : { kind: 'error', failure: reason.error }
    }
    return { kind: 'other' }
  }
  if (signal?.aborted) {
    const causeKind = causeKindOf(signal.reason)
    if (causeKind === 'user') return { kind: 'user-abort' }
    return abortOutcome(causeKind)
  }
  if (error) {
    return isProviderError(error)
      ? { kind: 'provider-error', failure: error }
      : { kind: 'error', failure: error }
  }
  return { kind: 'ok' }
}

/**
 * An abort classification carries the cause kind only when one is known.
 * @param {string | undefined} causeKind
 * @returns {{ kind: 'abort', causeKind?: string }}
 */
function abortOutcome(causeKind) {
  return causeKind === undefined ? { kind: 'abort' } : { kind: 'abort', causeKind }
}

/**
 * Read the kind off an abort-cause payload, when it is an object with a string kind.
 * @param {any} cause
 * @returns {string | undefined}
 */
function causeKindOf(cause) {
  if (cause && typeof cause === 'object' && typeof cause.kind === 'string') return cause.kind
  return undefined
}

export const DEFAULTS = {
  enabled: true,
  maxConsecutive: 8,
  errorRetryMax: 5,
  errorBackoffBaseMs: 30_000,
  errorBackoffCapMs: 300_000,
}

/**
 * @param {Partial<typeof DEFAULTS>} options
 */
export function createContinuationState(options = {}) {
  const opts = { ...DEFAULTS, ...options }
  const state = {
    armed: true,
    consecutive: 0,
    errorStreak: 0,
    /** @type {string | null} */
    stopReason: null,
  }

  /** A user interrupt disarms continuation until the next genuine user message. */
  function disarmUserInterrupt() {
    state.armed = false
    state.stopReason = 'user interrupt'
  }

  return {
    get armed() {
      return state.armed
    },
    get consecutive() {
      return state.consecutive
    },
    get errorStreak() {
      return state.errorStreak
    },
    get stopReason() {
      return state.stopReason
    },

    /** A fresh user message rearms and resets everything. */
    onUserMessage() {
      state.armed = true
      state.consecutive = 0
      state.errorStreak = 0
      state.stopReason = null
    },

    /** The model's escape hatch: disarm with a recorded reason. */
    onStopContinuation(reason) {
      state.armed = false
      state.stopReason = typeof reason === 'string' && reason.length > 0 ? reason : 'unspecified'
    },

    delivered(retry) {
      state.consecutive++
      if (retry) state.errorStreak++
    },
    decideAtTurnStopping({ eligible, signal, error }) {
      const outcome = classifyTurnOutcome({ signal, error })
      if (outcome.kind === 'user-abort') disarmUserInterrupt()
      if (!opts.enabled || !state.armed || outcome.kind !== 'ok' || !eligible) return { kind: 'none' }
      return { kind: state.consecutive < opts.maxConsecutive ? 'continue' : 'blocked' }
    },
    decideTurnEnd(reason, eligible) {
      const outcome = classifyTurnOutcome({ reason })
      if (outcome.kind === 'completed') state.errorStreak = 0
      if (outcome.kind === 'user-abort') disarmUserInterrupt()
      if (outcome.kind !== 'provider-error' || !opts.enabled || !state.armed || !eligible) return { kind: 'none' }
      if (state.errorStreak >= opts.errorRetryMax || state.consecutive >= opts.maxConsecutive) {
        return { kind: 'blocked', notice: `Continuation stopped after ${state.errorStreak} consecutive provider errors retried. The task remains unfinished.` }
      }
      return { kind: 'continue', delayMs: backoffDelay(state.errorStreak + 1, opts.errorBackoffBaseMs, opts.errorBackoffCapMs) }
    },
  }
}

/** The English continuation template; todo item text stays in its original language. */
export function renderContinuation(remaining, canStop = true) {
  const lines = remaining.map((todo) => `- ${todo}`).join('\n')
  return `<todo_continuation>
The todo list still has unfinished items:
${lines}

Continue authorized work only if this list still applies. Ignore this reminder if superseded.${canStop ? ' Only for a genuine overall blocker, call stop_continuation with the reason.' : ''}
</todo_continuation>`
}
