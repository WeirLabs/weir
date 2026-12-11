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
/** @typedef {{pointer: string, shadowedTokens: number, reclaimedTokens: number}} Quote */

/** @param {SurfaceResult} result @param {number} latestStep */
export function formatObservationPointer(result, latestStep) {
  const { toolName, targetPath, originalSeq, originalCharCount, absoluteStep } = result
  // File observations may include a bounded path; other arguments (URLs,
  // command text, patterns and descriptions) are not safe retrieval hints.
  const path = (observesPath(toolName) || toolName === 'glob') && targetPath
    ? ` at ${JSON.stringify(targetPath.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, ''))}` : ''
  return `${MASK_PREFIX}${toolName}${path}: ${originalCharCount} characters, ${latestStep - absoluteStep} steps ago. ` +
    `Read the recorded output with ${OBSERVATION_READ_TOOL}({"seq":${originalSeq}}).`
}

export function isObservationPointer(content) {
  return content.length === 1 && content[0].type === 'text' && content[0].text.startsWith(MASK_PREFIX)
}

/**
 * Select one batch from active metadata. A quote is present only when the
 * caller can retrieve the exact original and price the current surface node.
 * @param {readonly SurfaceResult[]} results
 * @param {number} latestStep - last committed absolute step, across turns
 * @param {Pick<typeof OBSERVATION_MASKING_DEFAULTS, 'maskKeepRecentSteps' | 'maskMinResultChars' | 'maskMinReclaimTokens'>} options
 * @param {(result: SurfaceResult) => (Quote | null)} quote
 */
export function selectObservationMasks(results, latestStep, options, quote) {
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
  candidates.sort((a, b) => Number(b.supersededByEdit) - Number(a.supersededByEdit) || a.originalSeq - b.originalSeq)
  const entries = []
  let reclaimedTokens = 0
  for (const entry of candidates) {
    const priced = quote(entry)
    if (!priced || !Number.isFinite(priced.reclaimedTokens) || priced.reclaimedTokens <= 0) continue
    entries.push({ seq: entry.seq, ...priced })
    reclaimedTokens += priced.reclaimedTokens
  }
  return entries.length && reclaimedTokens >= options.maskMinReclaimTokens ? { entries, reclaimedTokens } : null
}
