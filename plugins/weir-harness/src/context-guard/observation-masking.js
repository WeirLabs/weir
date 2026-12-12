import { isTokenCount } from './masking-evidence.js'
export const OBSERVATION_MASKING_DEFAULTS = Object.freeze({
  observationMaskingEnabled: false,
  maskTriggerThreshold: 0.55,
  maskMinReclaimTokens: 12000,
  maskKeepRecentSteps: 6,
  maskMinResultChars: 1500,
  maskPenaltyRatio: 25,
})

export const OBSERVATION_READ_TOOL = 'reread_observation'
const MASK_PREFIX = '[Weir masked observation] '
const allowedTools = new Set([
  'read', 'grep', 'glob', 'bash', 'pwsh', 'web_fetch', 'job_output', 'blackboard_read',
  'lsp_diagnostics', 'lsp_definition', 'lsp_references', 'lsp_symbols',
])
const observesPath = name => name === 'read' || name === 'grep'

/** @typedef {import('./tracker.js').SurfaceResult} SurfaceResult */
/** @typedef {{seq: number, tokens: number, heuristicTokens: number}} MeasuredNode */
/** @typedef {{pointer: string, visibleTokens: number, pointerTokens: number}} Quote */

/** @param {SurfaceResult} result @param {number} latestStep */
export function formatObservationPointer(result, latestStep) {
  return formatPointer(result, latestStep - result.absoluteStep)
}

/** @param {SurfaceResult} result @param {number} age */
function formatPointer(result, age) {
  const { toolName, targetPath, originalSeq, originalCharCount } = result
  // File observations may include a bounded path; other arguments (URLs,
  // command text, patterns and descriptions) are not safe retrieval hints.
  const path = (observesPath(toolName) || toolName === 'glob') && targetPath
    ? ` at ${JSON.stringify(targetPath.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, ''))}` : ''
  return `${MASK_PREFIX}${toolName}${path}: ${originalCharCount} characters, ${age} steps ago. ` +
    `Read the recorded output with ${OBSERVATION_READ_TOOL}({"seq":${originalSeq}}).`
}

export function isObservationPointer(content) {
  return content.length === 1 && content[0].type === 'text' && content[0].text.startsWith(MASK_PREFIX)
}

// Keep Tracker V3's historical prefix test separate from current readback.
/** @param {SurfaceResult} entry */
export function matchesObservationPointer(message, entry) {
  if (message?.role !== 'tool' || message.toolCallId !== entry.callId ||
    message.source?.kind !== 'tool' || message.source.callId !== entry.callId) return false
  const content = message.content
  const text = content?.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined
  if (typeof text !== 'string' || !text.startsWith(MASK_PREFIX)) return false
  const match = /, (\d+) steps ago\. Read the recorded output with reread_observation\(\{"seq":\d+\}\)\.$/.exec(text)
  const age = match ? Number(match[1]) : NaN
  // The recorded age is fixed at write time, not recomputed at read time.
  return isTokenCount(age) && text === formatPointer(entry, age)
}

/** @param {{logRevision: number, totalTokens: number, surfaceTokens: number, nodes: readonly MeasuredNode[]}} measurement */
export function alignedMeasurement(measurement, revision, surface) {
  if (measurement?.logRevision !== revision || !isTokenCount(measurement.totalTokens) || !isTokenCount(measurement.surfaceTokens) ||
    !Array.isArray(measurement.nodes) || measurement.nodes.length !== surface.length) return false
  let sum = 0
  const seen = new Set()
  for (let index = 0; index < surface.length; index++) {
    const row = measurement.nodes[index]
    if (!row || !isTokenCount(row.seq) || row.seq >= revision || row.seq !== surface[index] || seen.has(row.seq) ||
      !isTokenCount(row.tokens) || !isTokenCount(row.heuristicTokens)) return false
    sum += row.tokens
    if (!isTokenCount(sum)) return false
    seen.add(row.seq)
  }
  return sum === measurement.surfaceTokens
}
/**
 * Compare profitable cuts in aligned model-visible order. `quote` returns
 * null for ineligible content (not safely rereadable), not for bad prices.
 * @param {readonly SurfaceResult[]} results
 * @param {number} latestStep - last committed absolute step, across turns
 * @param {Pick<typeof OBSERVATION_MASKING_DEFAULTS, 'maskKeepRecentSteps' | 'maskMinResultChars' | 'maskMinReclaimTokens'> & {reuseSteps: number, effectivePenaltyRatio: number}} options
 * @param {readonly MeasuredNode[]} nodes - validated by alignedMeasurement
 * @param {(result: SurfaceResult, node: MeasuredNode) => Quote | null} quote
 */
export function selectObservationMasks(results, latestStep, options, nodes, quote) {
  const latestAnchor = new Map()
  let latestFailure = -1
  for (const entry of results) {
    if (entry.isError) latestFailure = Math.max(latestFailure, entry.originalSeq)
    if (!entry.masked && !entry.isError) for (const path of entry.anchorPaths) {
      latestAnchor.set(path, Math.max(latestAnchor.get(path) ?? -1, entry.originalSeq))
    }
  }
  const candidates = results.filter(entry => allowedTools.has(entry.toolName) && !entry.masked && !entry.mutation &&
    entry.absoluteStep > 0 && latestStep >= entry.absoluteStep && latestStep - entry.absoluteStep >= options.maskKeepRecentSteps &&
    entry.charCount >= options.maskMinResultChars && entry.originalSeq !== latestFailure &&
    entry.anchorPathsComplete && !entry.anchorPaths.some(path => latestAnchor.get(path) === entry.originalSeq))
  const positions = new Map(nodes.map((row, position) => [row.seq, position]))
  const quotes = new Map()
  for (const entry of candidates) {
    const position = positions.get(entry.seq)
    if (position === undefined || quotes.has(position)) return null
    const row = nodes[position]
    const priced = quote(entry, row)
    if (!priced) continue
    if (!isTokenCount(priced.visibleTokens) || !isTokenCount(priced.pointerTokens) ||
      row.tokens !== priced.visibleTokens || row.heuristicTokens !== priced.visibleTokens) return null
    const reclaimedTokens = row.tokens - priced.pointerTokens
    if (reclaimedTokens > 0) quotes.set(position, { seq: row.seq, pointer: priced.pointer, shadowedTokens: row.heuristicTokens, reclaimedTokens })
  }

  const reuse = BigInt(options.reuseSteps), penalty = BigInt(options.effectivePenaltyRatio)
  let suffix = 0, reclaimed = 0, bestScore = 0n, best = null
  for (let position = nodes.length - 1; position >= 0; position--) {
    suffix += nodes[position].tokens
    const priced = quotes.get(position)
    if (!priced) continue
    reclaimed += priced.reclaimedTokens
    if (reclaimed < options.maskMinReclaimTokens) continue
    const invalidated = suffix - reclaimed
    const score = reuse * BigInt(reclaimed) - penalty * BigInt(invalidated)
    // Strict improvement preserves the later cut on a tie.
    if (score > bestScore) {
      bestScore = score
      best = { position, reclaimedTokens: reclaimed, invalidatedTokens: invalidated }
    }
  }
  if (!best) return null
  const entries = []
  for (let position = best.position; position < nodes.length; position++) {
    const priced = quotes.get(position)
    if (priced) entries.push(priced)
  }
  return { entries, reclaimedTokens: best.reclaimedTokens, invalidatedTokens: best.invalidatedTokens }
}
