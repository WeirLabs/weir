import { WorktreeError } from './errors.js'
import { STATES } from './state.js'

export const LEDGER_FILE = 'lanes.json'
export const LOCK_FILE = '.lock'
export const SCHEMA_VERSION = 1

// Leave room in both directions for the envelope, directory and lock proof.
export function compactLedger(value) {
  const json = JSON.stringify(value)
  if (Buffer.byteLength(json) > 1920 * 1024) throw new WorktreeError('LEDGER_TOO_LARGE', 'Compact ledger exceeds 1920 KiB; preserve the original, do not rebuild')
  return json
}
/** @returns {{ schemaVersion: number, seq: number, lanes: any[], watches: any[] }} */
export function emptyLedger() {
  return { schemaVersion: SCHEMA_VERSION, seq: 0, lanes: [], watches: [] }
}

/**
 * Schema check: shape errors are corruption, not something to repair.
 * @param {any} value
 */
export function validateLedger(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'ledger is not an object'
  if (value.schemaVersion !== SCHEMA_VERSION) return `unsupported schemaVersion ${JSON.stringify(value.schemaVersion)}`
  if (!Number.isSafeInteger(value.seq) || value.seq < 0) return 'seq must be a non-negative integer'
  if (!Array.isArray(value.lanes)) return 'lanes must be an array'
  const ids = new Set()
  for (const [index, lane] of value.lanes.entries()) {
    if (!lane || typeof lane.id !== 'string' || !lane.id) return `lanes[${index}] has no id`
    if (ids.has(lane.id)) return `duplicate lane id ${lane.id}`
    ids.add(lane.id)
    if (!STATES.includes(lane.state)) return `lane ${lane.id} has unknown state ${JSON.stringify(lane.state)}`
    if (typeof lane.path !== 'string' || typeof lane.branch !== 'string') return `lane ${lane.id} lacks path/branch`
  }
  if (value.watches !== undefined) {
    if (!Array.isArray(value.watches)) return 'watches must be an array'
    for (const [index, watch] of value.watches.entries()) {
      if (!watch || typeof watch !== 'object') return `watches[${index}] is not an object`
      if (typeof watch.id !== 'string' || !watch.id) return `watches[${index}] has no id`
      if (typeof watch.laneId !== 'string' || !watch.laneId) return `watches[${index}] has no laneId`
      if (typeof watch.sessionId !== 'string' || !watch.sessionId) return `watches[${index}] has no sessionId`
      if (!Array.isArray(watch.states) || watch.states.length === 0 || watch.states.some((state) => typeof state !== 'string')) return `watches[${index}] has an invalid states list`
      if (!Number.isFinite(watch.createdAt) || !Number.isFinite(watch.expiresAt)) return `watches[${index}] lacks createdAt/expiresAt`
    }
  }
  return null
}
