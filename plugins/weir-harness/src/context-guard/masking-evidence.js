const MIN_TOKENS = 32_000
const HIGH_TOKENS = 200_000
const YIELD_MARGIN = 0.12
const COLD_SAMPLES = 3
const COOLDOWN_STEPS = 6
const GROWTH_SAMPLES = 6

/** @param {unknown} value @returns {value is number} */
export const isTokenCount = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const validWindow = value => isTokenCount(value) && value > 0
const routeKey = route => typeof route?.provider === 'string' && route.provider && typeof route.model === 'string' && route.model
  ? JSON.stringify([route.provider, route.model]) : null

export function maskingInterval(tokens, window, { maskTriggerThreshold, softThreshold }, cache) {
  if (!isTokenCount(tokens) || !validWindow(window)) return false
  const ratio = tokens / window
  return (tokens >= MIN_TOKENS || ratio >= maskTriggerThreshold) && ratio < softThreshold - YIELD_MARGIN &&
    (tokens < HIGH_TOKENS || cache === 'suspected-cold')
}

/** @typedef {{turn: number, step: number}} Position */
/** @typedef {{inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, totalTokens?: number, reasoningTokens?: number}} Usage */
/** @typedef {{usage?: Usage, route: string | null}} Sample */
/** @typedef {{provider?: string, model?: string, contextWindow?: number}} Route */
/** @typedef {{open: (Position & {response: Sample | null, startedResponse: boolean}) | null, closed: Position | null}} StepFold */
/** @type {StepFold} */
const noSteps = { open: null, closed: null }
const positionOf = data => isTokenCount(data?.turn) && isTokenCount(data?.step) ? { turn: data.turn, step: data.step } : null
const compare = (a, b) => a.turn - b.turn || a.step - b.step

/** @param {StepFold} steps @returns {{steps: StepFold, success?: Sample, breaksStreak?: boolean}} */
function foldStep(steps, event) {
  const { type, data } = event
  if (type === 'session/end-seed') return { steps: noSteps }
  if (type === 'turn/end' || type === 'turn/start') return steps.open
    ? { steps: { open: null, closed: steps.open }, breaksStreak: true } : { steps }
  if (type !== 'step/start' && type !== 'step/end' && type !== 'assistant/message' && type !== 'assistant/attempt') return { steps }
  const position = positionOf(data)
  if (!position || (steps.closed && compare(position, steps.closed) <= 0)) return { steps }
  const { open } = steps
  if (type === 'step/start') {
    if (open && compare(position, open) <= 0) return { steps }
    return { steps: { ...steps, open: { ...position, response: null, startedResponse: false } }, breaksStreak: Boolean(open) }
  }
  if (!open || compare(position, open) !== 0) return { steps }
  if (type === 'step/end') return { steps: { open: null, closed: position }, success: open.response ?? undefined, breaksStreak: !open.response }
  if (type === 'assistant/attempt' || data.interrupted === true) {
    return { steps: { ...steps, open: { ...open, response: null, startedResponse: true } }, breaksStreak: true }
  }
  if (event.surfaceOp !== 'append' || open.response) return { steps }
  return { steps: { ...steps, open: { ...open, startedResponse: true, response: {
    usage: data.usage, route: routeKey(data.message?.source),
  } } } }
}

/** @param {Usage | undefined} usage @returns {'warm' | 'dual-zero' | 'unknown'} */
function usageKind(usage) {
  const { inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write, totalTokens: total, reasoningTokens: reasoning } = usage ?? {}
  if (!isTokenCount(input) || !isTokenCount(output) || ![read, write, total, reasoning].every(value => value === undefined || isTokenCount(value))) return 'unknown'
  const accounted = input + output + (read ?? 0) + (write ?? 0)
  // An omitted bucket could account for a positive remainder, but known
  // disjoint buckets can never exceed the total. Omission is never a zero sample.
  if (!isTokenCount(accounted) || (total !== undefined && (total < accounted ||
    (read !== undefined && write !== undefined && total !== accounted)))) return 'unknown'
  if (read !== undefined && read > 0) return 'warm'
  return input > 0 && read === 0 && write === 0 ? 'dual-zero' : 'unknown'
}

/** @typedef {'warm' | 'unknown' | 'suspected-cold'} CacheState */
/** @typedef {{steps: StepFold, lastSeq: number | null, header: string | null, route: string | null, window: number | undefined,
 *   routeRevision: number, successes: number, cold: number, cache: CacheState,
 *   growthBase: {successes: number, tokens: number} | null, growth: number[]}} Evidence */

/** @param {Route} [route] @param {Route} [header] @returns {Evidence} */
export function createMaskEvidence(route, header) {
  return { steps: noSteps, lastSeq: null, header: routeKey(header), route: routeKey(route), window: route?.contextWindow,
    routeRevision: 0, successes: 0, cold: 0, cache: 'unknown', growthBase: null, growth: [] }
}

/** @param {Evidence} state @returns {Evidence} */
function resetEvidence(state, requestBoundary) {
  const { open, closed } = state.steps
  // DSH opens the step before building its first header/context. An untouched
  // step may still supply the first response of the new series. Never carry a
  // response (including an interrupted attempt) through a reset.
  const steps = requestBoundary && open && !open.startedResponse ? state.steps : { open: null, closed: open ?? closed }
  return { ...state, steps, successes: 0, cold: 0, cache: 'unknown', growthBase: null, growth: [] }
}

/** @param {Evidence} previous @returns {Evidence} */
export function foldMaskEvidence(previous, event) {
  const { type, data, seq, surfaceOp } = event
  if (previous.lastSeq !== null && seq <= previous.lastSeq) return previous
  let state = { ...previous, lastSeq: seq }
  if (previous.lastSeq !== null && seq !== previous.lastSeq + 1) {
    state = { ...resetEvidence(state, false), route: null, header: null, routeRevision: state.routeRevision + 1 }
  }
  if (type === 'request/header') {
    const header = routeKey(data?.header?.config)
    const changed = header !== state.header
    if (changed || data?.startsSeries === true || data?.reason === 'series' || data?.reason === 'resume') {
      state = resetEvidence(state, true)
    }
    return { ...state, header, routeRevision: state.routeRevision + Number(changed) }
  }
  if (type === 'request/context') {
    const route = routeKey(data), window = data?.contextWindow
    const changed = route !== state.route || window !== state.window
    if (changed) state = resetEvidence(state, true)
    return { ...state, route, window, routeRevision: state.routeRevision + Number(changed) }
  }
  if (surfaceOp?.op === 'replace' || type === 'compaction/start' || type === 'compaction/end' || type === 'session/end-seed') {
    state = resetEvidence(state, false)
  }
  const { steps, success, breaksStreak } = foldStep(state.steps, event)
  if (breaksStreak) return { ...state, steps, cache: 'unknown', cold: 0 }
  if (!success) return { ...state, steps }
  const comparable = state.route !== null && state.route === state.header && success.route === state.route
  const kind = comparable ? usageKind(success.usage) : 'unknown'
  const cold = kind === 'dual-zero' ? Math.min(COLD_SAMPLES, state.cold + 1) : 0
  return { ...state, steps, cold, cache: cold === COLD_SAMPLES ? 'suspected-cold' : kind === 'warm' ? 'warm' : 'unknown',
    ...(comparable ? { successes: state.successes + 1 } : { successes: 0, growthBase: null, growth: [] }) }
}

/** @param {Evidence} state */
export function cacheState(state, route) {
  return state.route !== null && state.route === routeKey(route) && state.window === route?.contextWindow ? state.cache : 'unknown'
}

/** @param {Evidence} state @returns {Evidence} */
export function sampleGrowth(state, tokens, route) {
  if (!isTokenCount(tokens) || !state.successes || state.route !== routeKey(route) || state.window !== route?.contextWindow) return state
  const { growthBase: base, successes } = state
  if (base?.successes === successes) return state
  const growth = base?.successes === successes - 1
    ? [...state.growth.slice(1 - GROWTH_SAMPLES), Math.max(0, tokens - base.tokens)] : []
  return { ...state, growthBase: { successes, tokens }, growth }
}

/** @param {Evidence} state */
export function reuseSteps(state, tokens, window, softThreshold) {
  if (!isTokenCount(tokens) || !validWindow(window)) return 0
  const room = Math.floor(window * softThreshold) - tokens
  if (!Number.isSafeInteger(room) || room <= 0) return 0
  const count = BigInt(state.growth.length)
  const sum = state.growth.reduce((total, change) => total + BigInt(change), 0n)
  const perStep = count > 0n ? Math.max(1024, Number((sum + count - 1n) / count)) : 8192
  return Math.min(30, Math.floor(room / perStep))
}

/**
 * Count from the last actual batch, not from the tracker age clock or the
 * volatile cache streak. A new process verifies the same durable cut.
 */
export function verifyMaskCooldown({ maskingBatches, lastNativeCompactionEndSeq }, events, revision) {
  const tail = maskingBatches.at(-1)?.endSeq
  if (tail === undefined || lastNativeCompactionEndSeq > tail) return true
  if (!isTokenCount(tail) || tail >= revision) return false
  let successes = 0, steps = noSteps
  for (let seq = tail + 1; seq < revision; seq++) {
    const event = events[seq]
    if (event?.seq !== seq) return false
    const folded = foldStep(steps, event)
    steps = folded.steps
    if (folded.success && ++successes === COOLDOWN_STEPS) return true
  }
  return false
}
