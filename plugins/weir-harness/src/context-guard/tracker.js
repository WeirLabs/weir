import { isAbsolute, join } from 'node:path'
import { checkBashCommand, DEFAULT_ROBASH } from '../delegate/robash-guard.js'
import { checkPwshCommand, DEFAULT_ROBASH_PWSH } from '../delegate/robash-guard-pwsh.js'
import { isObservationPointer, OBSERVATION_READ_TOOL } from './observation-masking.js'

export const CONTEXT_TRACKER_KEY = 'weirContextTracker'
export const CONTEXT_TRACKER_PATH_LIMIT = 32
const MASKING_BATCH_LIMIT = 128
const REREAD_SEQ_LIMIT = 256

/** @typedef {{seq: number, toolName: string, targetPath: string | null, turn: number, step: number, absoluteStep: number, mutation: boolean}} ToolIdentity */
/** @typedef {ToolIdentity & {cwd: string | null, rootTarget: string | null, rereadTargetSeq: number | null}} PendingCall */
/**
 * `seq` is the current replacement target; `originalSeq` orders observations.
 * `anchorPaths` lists successful observations still valid after tracked edits.
 * When `anchorPathsComplete` is false, keep the result conservatively.
 * `argsPreview` is the grep/glob target only, never shell commands or patterns.
 * @typedef {ToolIdentity & {originalSeq: number, callId: string, argsPreview: string | null,
 *   anchorPaths: string[], anchorPathsComplete: boolean, isError: boolean, charCount: number,
 *   originalCharCount: number, supersededByEdit: boolean, masked: boolean}} SurfaceResult
 */
/** @typedef {{id: string, turn: number | null, sourceCommandId: string | null, startSeq: number,
 * summary: {seq: number, start: number, end: number} | null, checkpointSeq: number | null}} NativeCompaction */
/** @typedef {{seq: number, targetSeq: number, shadowedTokens: number}} PendingPrune */
/** @typedef {{seq: number, pruneSeq: number | null, originalSeq: number, callId: string, toolName: string,
 *   targetPath: string | null, originalCharCount: number, pointerCharCount: number, shadowedTokens: number,
 *   reclaimedTokens: number, supersededByEdit: boolean}} MaskingItem */
/** @typedef {{id: string, startSeq: number, firstItemSeq: number, endSeq: number, time: number | null,
 *   absoluteStep: number, items: MaskingItem[], totalShadowedTokens: number, totalReclaimedTokens: number,
 *   totalOriginalChars: number}} MaskingBatch */
/** @typedef {{batchCount: number, maskedCount: number, totalShadowedTokens: number, totalReclaimedTokens: number}} MaskingTotals */
/**
 * Paths are newest first, independent of surface lifetime. Results are keyed
 * by current surface seq. Consumers must treat the whole state as read-only.
 * @typedef {{cwd: string | null, rootCwd: string | null, modifiedPaths: string[], readPaths: string[],
 *   lastNativeCompactionEndSeq: number, surfaceResults: Record<number, SurfaceResult>,
 *   pendingCalls: Record<string, PendingCall>, replacementPositions: Record<number, number>,
 *   native: NativeCompaction | null, absoluteStep: number, stepPosition: {turn: number, step: number} | null,
 *   pendingPrune: PendingPrune | null, maskingBatches: MaskingBatch[], rereadSeqs: number[], maskingTotals: MaskingTotals}} TrackerState
 */

/** @param {{cwd?: string}} header @param {number} _inheritedEventCount @returns {TrackerState} */
function init(header, _inheritedEventCount) {
  const cwd = pathString(header?.cwd)
  return { cwd, rootCwd: cwd, modifiedPaths: [], readPaths: [], lastNativeCompactionEndSeq: -1,
    surfaceResults: {}, pendingCalls: {}, replacementPositions: {}, native: null, absoluteStep: 0, stepPosition: null,
    pendingPrune: null, maskingBatches: [], rereadSeqs: [],
    maskingTotals: { batchCount: 0, maskedCount: 0, totalShadowedTokens: 0, totalReclaimedTokens: 0 } }
}

const pathString = value => typeof value === 'string' && value.length > 0 && !value.includes('\0') ? value : null

// Never resolve relative paths against the host process cwd.
function knownPath(path, cwd) {
  const input = pathString(path)
  if (!input) return null
  return cwd && isAbsolute(cwd) && !isAbsolute(input) ? join(cwd, input) : join(input)
}

function callTarget(toolName, rawArgs, cwd) {
  const key = toolName === 'read' || toolName === 'write' || toolName === 'hash_edit' ? 'file_path'
    : toolName === 'grep' || toolName === 'glob' ? 'path' : null
  if (!key) return null
  try { return knownPath(JSON.parse(rawArgs)?.[key], cwd) }
  catch { return null }
}

function touch(paths, additions) {
  return [...new Set([...additions, ...paths])].slice(0, CONTEXT_TRACKER_PATH_LIMIT)
}

const observes = name => name === 'read' || name === 'grep'
const writes = name => name === 'write' || name === 'hash_edit'

function mayMutate(toolName, rawArgs) {
  if (toolName !== 'bash' && toolName !== 'pwsh') return false
  // A shell result can document a mutation even when its content is plain text.
  // Classify conservatively once, retaining neither the command nor its reason.
  try {
    const command = JSON.parse(rawArgs)?.command
    if (typeof command !== 'string' || !command.trim()) return true
    return Boolean(toolName === 'bash' ? checkBashCommand(command, DEFAULT_ROBASH) : checkPwshCommand(command, DEFAULT_ROBASH_PWSH))
  } catch { return true }
}

function observedPaths(toolName, targetPath, meta, cwd, isError) {
  if (isError || !observes(toolName)) return { anchorPaths: [], anchorPathsComplete: true }
  if (toolName === 'read') return { anchorPaths: targetPath ? [targetPath] : [], anchorPathsComplete: targetPath !== null }
  // grep's argument path can be a directory. Only the file groups identify
  // anchors; missing/truncated metadata must not imply there are none.
  const files = meta?.shape === 'matches' && Array.isArray(meta.files) ? meta.files : null
  const paths = files?.map(file => knownPath(file?.path, cwd))
  return { anchorPaths: [...new Set(paths?.filter(path => path !== null) ?? [])], anchorPathsComplete: Boolean(paths && !meta.truncated && paths.every(Boolean)) }
}

/** @param {TrackerState['surfaceResults']} results @param {string} path */
function supersede(results, path) {
  for (const result of Object.values(results)) {
    if (!result.anchorPaths.includes(path)) continue
    const anchorPaths = result.anchorPaths.filter(anchor => anchor !== path)
    results[result.seq] = { ...result, anchorPaths, supersededByEdit: result.anchorPathsComplete && anchorPaths.length === 0 }
  }
}

function countText(content) {
  let count = 0
  for (const block of content) if (block.type === 'text') {
    for (const _ of block.text) count++ // Same Unicode code-point metric as native pruning.
  }
  return count
}

function shellFailed(toolName, content) {
  if (toolName !== 'bash' && toolName !== 'pwsh') return false
  // Native shell tools append this status line; ordinary non-zero exits do not
  // set message.isError. Retain a protective bit, not the shell output or args.
  const block = content.at(-1)
  return block?.type === 'text' && /(?:^|\n)\[exit code: -?[1-9]\d*\]\s*$/.test(block.text)
}

/** @param {TrackerState} state @param {SurfaceResult} original @param {PendingPrune | null} prune */
function recordMask(state, event, original, prune, pointerCharCount) {
  const { seq, time } = event
  const { originalSeq, callId, toolName, targetPath, originalCharCount, supersededByEdit } = original
  const shadowedTokens = prune?.shadowedTokens ?? Math.ceil(originalCharCount / 4)
  const reclaimedTokens = Math.max(0, shadowedTokens - Math.ceil(pointerCharCount / 4))
  const item = { seq, pruneSeq: prune?.seq ?? null, originalSeq, callId, toolName, targetPath,
    originalCharCount, pointerCharCount, shadowedTokens, reclaimedTokens, supersededByEdit }
  const startSeq = prune?.seq ?? seq
  const previous = state.maskingBatches.at(-1)
  const last = previous && startSeq === previous.endSeq + 1 ? previous : null
  const batch = {
    ...(last ?? { id: String(seq), startSeq, firstItemSeq: seq, time: Number.isFinite(time) ? time : null, absoluteStep: state.absoluteStep }),
    endSeq: seq, items: [...(last?.items ?? []), item],
    totalShadowedTokens: (last?.totalShadowedTokens ?? 0) + shadowedTokens,
    totalReclaimedTokens: (last?.totalReclaimedTokens ?? 0) + reclaimedTokens,
    totalOriginalChars: (last?.totalOriginalChars ?? 0) + originalCharCount,
  }
  const maskingBatches = [...state.maskingBatches.slice(last ? 0 : -(MASKING_BATCH_LIMIT - 1), last ? -1 : undefined), batch]
  // Lifetime counters outlive the bounded item history.
  const totals = state.maskingTotals
  return { maskingBatches, maskingTotals: {
    batchCount: totals.batchCount + (last ? 0 : 1), maskedCount: totals.maskedCount + 1,
    totalShadowedTokens: totals.totalShadowedTokens + shadowedTokens, totalReclaimedTokens: totals.totalReclaimedTokens + reclaimedTokens,
  } }
}

/** @param {TrackerState} state @param {PendingPrune | null} prune */
function replaceSurface(state, event, prune) {
  const { seq, type, data, sourceEventSeqs, surfaceOp } = event
  const { startSeq, endSeq } = surfaceOp
  const positions = state.replacementPositions
  const start = positions[startSeq] ?? startSeq
  const end = positions[endSeq] ?? endSeq
  const replacementPositions = { ...positions, [seq]: start }
  const original = state.surfaceResults[startSeq]
  let surfaceResults = state.surfaceResults
  // DSH requires citations for every shadowed node, and also allows citations
  // outside the span (e.g. the compaction transaction). Stable positions follow
  // the append seq of the original slot, not the seq of its latest replacement.
  for (const source of sourceEventSeqs) {
    const position = positions[source] ?? source
    if (position < start || position > end) continue
    delete replacementPositions[source]
    if (Object.hasOwn(surfaceResults, source)) {
      if (surfaceResults === state.surfaceResults) surfaceResults = { ...surfaceResults }
      delete surfaceResults[source]
    }
  }
  let masking = {}
  if (type === 'tool/result' && original) {
    // A committed tool/result replacement can change only the content of one
    // active result. Retain identity, age, failure, and edit supersession.
    const pointer = isObservationPointer(data.message.content)
    const charCount = countText(data.message.content)
    surfaceResults[seq] = { ...original, seq, masked: original.masked || pointer, charCount }
    if (pointer) masking = recordMask(state, event, original, prune?.seq === seq - 1 && prune.targetSeq === startSeq ? prune : null, charCount)
  }
  const { native } = state
  const summary = native?.summary
  const source = data.source
  const confirms = type === 'user/message' && native && summary && source?.kind === 'compact-checkpoint' &&
    source.compactionId === native.id && (source.sourceCommandId ?? null) === native.sourceCommandId &&
    summary.start === startSeq && summary.end === endSeq &&
    sourceEventSeqs.includes(native.startSeq) && sourceEventSeqs.includes(summary.seq)
  const checkpointRemoved = native?.checkpointSeq != null && !Object.hasOwn(replacementPositions, native.checkpointSeq)
  return { ...state, ...masking, replacementPositions, surfaceResults,
    native: confirms || checkpointRemoved ? { ...native, checkpointSeq: confirms ? seq : null } : native }
}

const surfaceTypes = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/result'])

/** @returns {number | null} */
function rereadTarget(rawArgs) {
  try {
    const seq = JSON.parse(rawArgs)?.seq
    return seqOf(seq) ? seq : null
  } catch { return null }
}
/** @param {TrackerState} state */
function apply(state, event) {
  const { type, seq, data, surfaceOp } = event
  const prune = state.pendingPrune
  if (prune) state = { ...state, pendingPrune: null }
  if (surfaceTypes.has(type) && surfaceOp?.op === 'replace') return replaceSurface(state, event, prune)
  const { native } = state
  switch (type) {
    case 'compaction/prune': {
      const { shadowedSeqs, shadowedTokenCount } = data
      if (shadowedSeqs?.length !== 1 || !seqOf(shadowedSeqs[0]) || !seqOf(shadowedTokenCount)) return state
      return { ...state, pendingPrune: { seq, targetSeq: shadowedSeqs[0], shadowedTokens: shadowedTokenCount } }
    }
    case 'compaction/start':
      return { ...state, native: { id: data.compactionId, turn: data.turn, sourceCommandId: data.sourceCommandId ?? null,
        startSeq: seq, summary: null, checkpointSeq: null } }
    case 'compaction/summary': {
      if (!native || data.compactionId !== native.id || (data.sourceCommandId ?? null) !== native.sourceCommandId ||
        !Array.isArray(data.summary) || data.summary.length === 0 || !data.shadowedRange) return state
      const { start, end } = data.shadowedRange
      return { ...state, native: { ...native, summary: { seq, start, end }, checkpointSeq: null } }
    }
    case 'compaction/end':
      if (!native || data.compactionId !== native.id || data.turn !== native.turn ||
        (data.sourceCommandId ?? null) !== native.sourceCommandId) return state
      return { ...state, native: null, lastNativeCompactionEndSeq: !Object.hasOwn(data, 'error') && native.checkpointSeq !== null
        ? seq : state.lastNativeCompactionEndSeq }
    case 'session/end-seed':
      return state.native || state.stepPosition || Object.keys(state.pendingCalls).length ? { ...state, native: null, stepPosition: null, pendingCalls: {} } : state
    case 'step/start':
      return { ...state, absoluteStep: state.absoluteStep + 1, stepPosition: { turn: data.turn, step: data.step } }
    case 'step/end':
      return state.stepPosition || Object.keys(state.pendingCalls).length ? { ...state, stepPosition: null, pendingCalls: {} } : state
    case 'working-directory/change':
      return data.cwd === state.cwd ? state : { ...state, cwd: data.cwd }
    case 'tool/call': {
      const toolName = data.name
      const { cwd, rootCwd, stepPosition } = state
      const args = data.arguments
      const call = { seq, cwd, toolName, targetPath: callTarget(toolName, args, toolName === 'hash_edit' ? rootCwd : cwd),
        rootTarget: toolName === 'write' && rootCwd !== cwd ? callTarget(toolName, args, rootCwd) : null,
        rereadTargetSeq: toolName === OBSERVATION_READ_TOOL ? rereadTarget(args) : null,
        turn: data.turn, step: data.step, mutation: mayMutate(toolName, args),
        absoluteStep: stepPosition?.turn === data.turn && stepPosition?.step === data.step ? state.absoluteStep : 0 }
      return { ...state, pendingCalls: { ...state.pendingCalls, [data.callId]: call } }
    }
    case 'tool/result': {
      if (surfaceOp !== 'append') return state
      const { message, meta, turn, step } = data
      const callId = message.toolCallId
      const call = Object.hasOwn(state.pendingCalls, callId) ? state.pendingCalls[callId] : null
      if (!call || call.turn !== turn || call.step !== step || (event.sourceEventSeqs && !event.sourceEventSeqs.includes(call.seq))) return state
      const { [callId]: _, ...pendingCalls } = state.pendingCalls
      const { toolName } = call
      const metaPath = toolName === 'read' ? meta?.path : writes(toolName) ? meta?.path ?? meta?.diffs?.[0]?.path : null
      // Managed write resolves relative to the workspace root, and its
      // metadata lacks a resolved path on create. Stock write records meta.path.
      const fallback = toolName === 'write' && Array.isArray(meta?.diffs) ? call.rootTarget ?? call.targetPath : call.targetPath
      const targetPath = knownPath(metaPath, call.cwd) ?? fallback
      const isError = Boolean(message.isError || data.error || shellFailed(toolName, message.content))
      const observation = observedPaths(toolName, targetPath, meta, call.cwd, isError)
      const charCount = countText(message.content)
      const result = {
        seq, originalSeq: seq, turn, step, callId, toolName, targetPath, absoluteStep: call.absoluteStep,
        mutation: call.mutation || Array.isArray(meta?.diffs),
        argsPreview: toolName === 'grep' || toolName === 'glob' ? call.targetPath : null,
        ...observation, isError, charCount, originalCharCount: charCount, supersededByEdit: false, masked: false,
      }
      const surfaceResults = { ...state.surfaceResults, [seq]: result }
      // An explicit empty diff reports hash_edit's successful no-op. Stock
      // write can have no diff on create and still be a real publication.
      const modified = targetPath && !isError && writes(toolName) && !(toolName === 'hash_edit' && meta?.diffs?.length === 0)
      if (modified) supersede(surfaceResults, targetPath)
      const { anchorPaths } = observation
      const reread = call.rereadTargetSeq
      const rereadSeqs = toolName === OBSERVATION_READ_TOOL && !isError && reread !== null && !state.rereadSeqs.includes(reread)
        ? [...state.rereadSeqs, reread].slice(-REREAD_SEQ_LIMIT) : state.rereadSeqs
      return {
        ...state, pendingCalls, surfaceResults, rereadSeqs,
        readPaths: anchorPaths.length ? touch(state.readPaths, anchorPaths) : state.readPaths,
        modifiedPaths: modified ? touch(state.modifiedPaths, [targetPath]) : state.modifiedPaths,
      }
    }
    default: return state
  }
}

const seqOf = value => Number.isSafeInteger(value) && value >= 0
const stringOrNull = value => value === null || typeof value === 'string'
const pathsOf = value => Array.isArray(value) && value.every(path => pathString(path) !== null)
const record = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
const entriesOf = (value, valid) => record(value) && Object.entries(value).every(([key, entry]) => valid(entry, key))
const toolIdentity = value => record(value) && seqOf(value.seq) && seqOf(value.turn) && seqOf(value.step) &&
  seqOf(value.absoluteStep) && typeof value.mutation === 'boolean' && typeof value.toolName === 'string' && stringOrNull(value.targetPath)
const nullableSeq = value => value === null || seqOf(value)
const pendingCall = value => toolIdentity(value) && stringOrNull(value.cwd) && stringOrNull(value.rootTarget) && nullableSeq(value.rereadTargetSeq)
const surfaceResult = (value, key) => toolIdentity(value) && String(value.seq) === key && seqOf(value.originalSeq) &&
  value.originalSeq <= value.seq && typeof value.callId === 'string' && stringOrNull(value.argsPreview) &&
  pathsOf(value.anchorPaths) && seqOf(value.charCount) && seqOf(value.originalCharCount) &&
  ['anchorPathsComplete', 'isError', 'supersededByEdit', 'masked'].every(flag => typeof value[flag] === 'boolean')
const compaction = value => value === null || (record(value) && typeof value.id === 'string' && seqOf(value.startSeq) &&
  (value.turn === null || seqOf(value.turn)) && stringOrNull(value.sourceCommandId) &&
  (value.summary === null ? value.checkpointSeq === null : record(value.summary) &&
    seqOf(value.summary.seq) && seqOf(value.summary.start) && seqOf(value.summary.end) &&
    (value.checkpointSeq === null || seqOf(value.checkpointSeq))))

const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const pruneCheckpoint = value => value === null || (record(value) && seqOf(value.seq) && seqOf(value.targetSeq) && seqOf(value.shadowedTokens))
const itemCounts = ['originalCharCount', 'pointerCharCount', 'shadowedTokens', 'reclaimedTokens']
const itemKeys = ['seq', 'pruneSeq', 'originalSeq', 'callId', 'toolName', 'targetPath', 'supersededByEdit', ...itemCounts]
const maskingItem = value => exact(value, itemKeys) && seqOf(value.seq) && seqOf(value.originalSeq) && nullableSeq(value.pruneSeq) &&
  typeof value.callId === 'string' && typeof value.toolName === 'string' && (value.targetPath === null || pathString(value.targetPath) !== null) &&
  typeof value.supersededByEdit === 'boolean' && itemCounts.every(key => seqOf(value[key]))
const batchCounts = ['totalShadowedTokens', 'totalReclaimedTokens', 'totalOriginalChars']
const batchKeys = ['id', 'startSeq', 'firstItemSeq', 'endSeq', 'time', 'absoluteStep', 'items', ...batchCounts]
const maskingBatch = value => exact(value, batchKeys) && value.id === String(value.firstItemSeq) &&
  [value.startSeq, value.firstItemSeq, value.endSeq, value.absoluteStep].every(seqOf) && (value.time === null || Number.isFinite(value.time)) &&
  batchCounts.every(key => seqOf(value[key])) && Array.isArray(value.items) && value.items.every(maskingItem) &&
  value.firstItemSeq === value.items[0]?.seq && value.endSeq === value.items.at(-1)?.seq &&
  value.startSeq === (value.items[0].pruneSeq ?? value.firstItemSeq)
const maskingBatches = value => Array.isArray(value) && value.length <= MASKING_BATCH_LIMIT && value.every(maskingBatch)
const rereadSeqs = value => Array.isArray(value) && value.length <= REREAD_SEQ_LIMIT && value.every(seqOf) && new Set(value).size === value.length
const totalsKeys = ['batchCount', 'maskedCount', 'totalShadowedTokens', 'totalReclaimedTokens']
const summaryKeys = [...totalsKeys, 'activeMaskedCount']

/** @param {Pick<TrackerState, 'maskingTotals' | 'surfaceResults'>} state */
export function summarizeMasking(state) {
  const totals = state.maskingTotals
  const activeMaskedCount = totals.maskedCount ? Object.values(state.surfaceResults).filter(result => result.masked).length : 0
  return { ...totals, activeMaskedCount }
}

// DSH publishes on view reference changes. Host-only tracker updates should not
// resend the whole history; use batch identity as the weak cache key.
/** @type {WeakMap<MaskingBatch[], {batches: MaskingBatch[], rereadSeqs: number[], summary: ReturnType<typeof summarizeMasking>}>} */
const views = new WeakMap()
/** @param {TrackerState} state */
export function contextTrackerView(state) {
  const { maskingBatches: batches, rereadSeqs } = state
  const summary = summarizeMasking(state)
  const previous = views.get(batches)
  if (previous?.rereadSeqs === rereadSeqs && previous.summary.activeMaskedCount === summary.activeMaskedCount) return previous
  const view = { batches, rereadSeqs, summary }
  views.set(batches, view)
  return view
}

function parseView(value) {
  if (!exact(value, ['batches', 'rereadSeqs', 'summary']) || !maskingBatches(value.batches) || !rereadSeqs(value.rereadSeqs) ||
    !exact(value.summary, summaryKeys) || !summaryKeys.every(key => seqOf(value.summary[key]))) {
    throw new Error('Invalid context tracker view.')
  }
  return value
}

/** @returns {TrackerState} */
function parseState(value) {
  if (!record(value) || !stringOrNull(value.cwd) || !stringOrNull(value.rootCwd) ||
    ![value.modifiedPaths, value.readPaths].every(paths => pathsOf(paths) && paths.length <= CONTEXT_TRACKER_PATH_LIMIT) ||
    !seqOf(value.absoluteStep) || !(value.stepPosition === null || (record(value.stepPosition) && seqOf(value.stepPosition.turn) && seqOf(value.stepPosition.step))) ||
    !(value.lastNativeCompactionEndSeq === -1 || seqOf(value.lastNativeCompactionEndSeq)) ||
    !entriesOf(value.surfaceResults, surfaceResult) || !entriesOf(value.pendingCalls, pendingCall) ||
    !entriesOf(value.replacementPositions, (position, key) => seqOf(position) && seqOf(Number(key)) && position < Number(key)) ||
    !compaction(value.native) || !pruneCheckpoint(value.pendingPrune) || !maskingBatches(value.maskingBatches) || !rereadSeqs(value.rereadSeqs) ||
    !exact(value.maskingTotals, totalsKeys) || !totalsKeys.every(key => seqOf(value.maskingTotals[key]))) {
    throw new Error('Invalid context tracker checkpoint.')
  }
  return value
}

export const contextTrackerProjection = {
  key: CONTEXT_TRACKER_KEY,
  stateVersion: 3,
  init,
  apply,
  stateSchema: { parse: parseState },
  wire: { viewSchema: { parse: parseView }, view: contextTrackerView },
}
