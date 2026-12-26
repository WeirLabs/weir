// Shared cold-safe audit channel for weir plugins.
//
// HARD CONTRACT (DSH 0.1.7-rc.2): custom-typed session events break cold
// session reads — the persistence layer refuses logs containing types outside
// the build-time KNOWN set unless marked `ignorable`, and session.append
// offers no ignorable channel. So weir audit NEVER touches session.append:
// it emits a runtime cordis event (observable in-process) and mirrors a
// JSONL line to <session cwd>/.weir/audit.jsonl (best-effort durability).
import { submitAudit } from '../background/audit-pool.js'
export { flushAudit } from '../background/audit-pool.js'
import { auditSnapshot } from './audit-snapshot.js'
import { join } from 'node:path'

/**
 * The single authoritative audit-type vocabulary (design D4). Emit sites
 * reference these constants instead of string literals; subscribers iterate
 * `Object.values(AUDIT_TYPES)` so a new type is picked up without edits.
 * Values are the event types WITHOUT the 'weir/' prefix.
 */
export const AUDIT_TYPES = Object.freeze({
  intentHit: 'intent-hit',
  intentClassify: 'intent-classify',
  continuationBlocked: 'continuation-blocked',
  continuationStop: 'continuation-stop',
  compaction: 'compaction',
  observationMasking: 'observation-masking', // Committed batch size and content-free cost estimates.
  supervision: 'supervision',
  worktree: 'worktree',
  // Session capability manager (tasks 4.2+): one record per durable Apply
  // acceptance or receipt-query recovery; never commit evidence by itself.
  capabilityApply: 'capability-apply',
  // capability-manager-ux (D6): one record per confirmed v2 package import
  // (install outcome + collision decisions); never commit evidence by itself.
  capabilityPresetImport: 'capability-preset-import',
  // Capability silent-read degraded diagnostics (live routing follow-up): one
  // record per delivered read whose payload carries warnings — observed owner
  // identity, feed census and provider status, never skill names; the receipt
  // itself stays the only effective-state authority.
  capabilityRead: 'capability-read',
  // MCP management mutations: operation/status/identity/generation/incarnation
  // only. Never config, credential refs or values, argv, URLs, or raw errors.
  capabilityMcp: 'capability-mcp',
  // The pending model-facing capability notice (durable-pending-notice D7):
  // queue / degrade / deliver / clear outcomes of the durable notice unit.
  // Counts only, never names — the same rule as capability-read above; the
  // accepted selection record stays the only effective-state authority.
  capabilityNotice: 'capability-notice',
  // Session blackboard release facts (design D3): one record per key release
  // that had waiting subscribers; the emission lives in the blackboard plugin
  // and never touches a session log.
  blackboard: 'blackboard',
  // Child-composition spawn facts (DSH 0.2.1 delegate shim): one record per
  // spawn carrying the composition the child's creation window applies, so a
  // host restart can replay it — the shim itself is runtime-only state.
  delegate: 'delegate',
  // File-lease degraded managed writes (edit-lock-rebuild D7): one record per
  // degradation, carrying the kind, the owner (session and lineage), the path
  // COUNT and the failure reason — never path contents. The lease client owns
  // the per-process rate limit (one record per window); the emit site adds no
  // throttle of its own and a failed emit never blocks a write.
  fileLease: 'file-lease',
  // Taste observations: only ids, enums, counts and durations.
  taste: 'taste',
  toolUsage: 'tool-usage',
})
/**
 * Known dynamic sub-event kinds: `<type>/<kind>` events emitted beside a base
 * AUDIT_TYPES entry. cordis event dispatch is an exact-name lookup (no
 * prefix/wildcard subscription), so subscribers must enumerate sub-events
 * explicitly; this registry is the single source for that enumeration. Keys
 * are AUDIT_TYPES member names; values are the emitted kind suffixes.
 */
export const AUDIT_SUBTYPES = Object.freeze({
  supervision: Object.freeze(['spawn', 'seal', 'settle', 'group-settled', 'resume', 'terminate', 'group-released']),
  // Lane transitions (git-worktree-lanes): one kind per state-machine event
  // family, plus reconciliation reports.
  worktree: Object.freeze(['open', 'setup', 'bind', 'checked', 'check', 'invalidate', 'ask', 'decline', 'conflict', 'land', 'cleanup', 'abandon', 'reconcile', 'watch', 'scope']),
  blackboard: Object.freeze(['released']),
  // Child-composition spawn facts: one record per spawn, replayed on cold
  // resume from this same channel (audit only — never a session log).
  delegate: Object.freeze(['spawn']),
  toolUsage: Object.freeze(['request', 'result']),
  taste: Object.freeze(['entry', 'migration', 'recall', 'remember', 'session-toggle', 'capture', 'auto-answer', 'sync', 'recover']),
})

/**
 * @param {{ emit: (type: string, record: object) => unknown }} ctx - plugin context
 */
export function createAudit(ctx) {
  const counts = { dropped: 0, recursive: 0, emitFailed: 0, failed: 0, confirmed: 0 }
  let emitting = false
  function dropped(code) {
    counts.dropped++
    return Promise.resolve({ ok: false, code })
  }

  /** @param {any} session @param {string} type @param {unknown} [data] @param {{root?:string}} [options] */
  function audit(session, type, data, options = {}) {
    if (emitting) {
      counts.recursive++
      return dropped('RECURSIVE')
    }
    emitting = true
    try {
      if (typeof type !== 'string' || type.length > 256) return dropped('INVALID')
      const fullType = `weir/${type}`
      const id = session?.id
      if (id != null && (typeof id !== 'string' || id.length > 4096)) return dropped('INVALID')
      const record = { time: Date.now(), session: id ?? null, type: fullType, data: null }
      let line
      try {
        record.data = auditSnapshot(data ?? null)
        line = JSON.stringify(record)
        record.data = JSON.parse(line).data
      } catch { /* Emit a null payload but never persist a fictitious fact. */ }
      const cwd = options.root ?? session?.header?.cwd
      try {
        const emitted = ctx.emit(fullType, record)
        if (emitted instanceof Promise) emitted.catch(() => { counts.emitFailed++ })
      } catch { counts.emitFailed++ }
      if (line === undefined) return dropped('INVALID')
      if (typeof cwd !== 'string' || !cwd || cwd.length > 4096) return dropped('NO_ROOT')
      const critical = type === 'delegate/spawn' || type.startsWith('supervision/')
      return submitAudit({ op: 'append', root: join(cwd, '.'), line }, undefined, critical).then(result => {
        if (result.ok) counts.confirmed++
        else if (result.code === 'BUSY' || result.code === 'INVALID') counts.dropped++
        else counts.failed++
        return result
      }, () => dropped('UNAVAILABLE'))
    } catch { return dropped('INVALID') }
    finally { emitting = false }
  }
  return Object.assign(audit, { stats: () => ({ ...counts }) })
}
