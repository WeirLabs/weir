// Model- and user-facing text for worktree lanes: the standing prompt
// contract, the live lane board, the child lane contract, settlement
// notifications, and the decision-card copy. Templates are English (text
// discipline); instance content (titles, commit subjects) passes through
// verbatim. Pure module.
import { nextFor, isActive } from './state.js'
import { watchFacts } from './watches.js'

export const LANES_SECTION_NAME = 'orchestrator:worktree-lanes'
export const LANES_CONTEXT_NAME = 'weir:worktree-board'
export const LANES_CONTEXT_ORDER = 130

/** Interpolation variable carrying the lanes section body; the provider suppresses it for delegated children. */
export const LANES_VARIABLE_NAME = 'weir_worktree_lanes'

/** Consequences of model-issued land and abandon, rendered before the call. */
const APPROVAL_EFFECTS = Object.freeze({
  manual: 'ask the user before merging or abandoning; the user chooses cleanup',
  'auto-keep': 'skip approval cards; after merge or abandon, remove the worktree and keep the branch',
  'auto-clean': 'skip approval cards; after merge or abandon, remove the worktree and branch',
})

export const APPROVAL_TOOL_GUIDANCE = `Check the board for the effective approval mode: ${Object.entries(APPROVAL_EFFECTS).map(([mode, effect]) => `${mode}: ${effect}`).join('; ')}. Automatic removal is attempted, never silently forced.`

export const LANES_SECTION_TEXT = `# Worktree lanes

Lanes are isolated git worktrees the host owns (state, checks, merge).
- worktree_open({ title, scope? }) opens a lane. Declare distinct repository-relative globs for parallel write reservations.
- delegate({ ..., worktree: <lane> }) binds a worker and adds the lane contract. To revise a landable lane, delegate to it directly; the old check conclusion is invalidated.
- worktree_scope({ lane, add }) appends missing write paths on an idle, dispatchable lane you own. It affects future bindings only.
- The host checks the lane when its writer settles. Wait if the worker is running. Do not poll blocked workers: use supervised_status and resume_agent or terminate_agent. A dirty lane's next worker must inspect and preserve inherited edits before committing.
- Landable means mandatory checks passed (and repository verification only if configured and run). Review or verify before calling worktree_land; do not claim a merge before its result.
- Before worktree_land or worktree_abandon, read the board's effective approval mode and its merge/cleanup consequences. Disputed binding force-reclaim always needs explicit user confirmation. worktree_cleanup applies the user's choice; it does not ask.
- Follow each result's next step. worktree_watch notifies you once on a subscribed conclusion or expiry; do not poll worktree_check while waiting.
- Worktree removal is never forced silently: if blocked by uncommitted content, ask the user to run /worktree clean <lane> <mode> --force.`

/** @param {{ tool?: string, args?: object, waitFor?: string, hint?: string } | null} next */
export function renderNext(next) {
  if (!next) return 'none'
  if ('waitFor' in next && next.waitFor) return `wait for ${next.waitFor}${next.hint ? ` (${next.hint})` : ''}`
  if (!next.tool) return next.hint ?? 'none'
  return `${next.tool}(${JSON.stringify(next.args ?? {})})${next.hint ? ` — ${next.hint}` : ''}`
}

/**
 * Runtime-context board: one line per lane of this session's repository.
 * Lanes with active watches append `· N watching` (watches come from the
 * ledger's top-level array; absent/empty means no suffix).
 * @param {{ lanes: any[], mode: boolean, pending?: boolean, watches?: any[], approveMode?: string }} input
 */
export function renderBoard({ lanes, mode, pending = false, watches, approveMode = 'manual' }) {
  const active = lanes.filter(isActive)
  if (!pending && active.length === 0 && !mode) return ''
  const lines = [`Worktree lanes${mode ? ' (Worktree mode ON: the main agent does not edit files; writing delegations need worktree=<lane>)' : ''}:`]
  if (pending) return [...lines, '- Lane status pending or unavailable. Do not infer an empty ledger or permission to act.'].join('\n')
  const effective = Object.hasOwn(APPROVAL_EFFECTS, approveMode) ? approveMode : 'manual'
  lines.push(`- approve: ${effective} — ${APPROVAL_EFFECTS[effective]} (no silent force; disputed bindings still require confirmation)`)
  if (active.length === 0) lines.push('- (no active lanes)')
  for (const lane of active) {
    const facts = watchFacts(watches, lane.id)
    lines.push(`- ${lane.id} · ${lane.state}${lane.baseMoved ? ' · base-moved' : ''}${facts.watchCount > 0 ? ` · ${facts.watchCount} watching` : ''} · next: ${renderNext(nextFor(lane))}`)
  }
  return lines.join('\n')
}

/**
 * The lane contract appended to a bound child's prompt.
 * @param {any} lane
 * @param {{ readOnly: boolean }} options
 */
export function renderChildContract(lane, { readOnly }) {
  const scope = lane.scope?.length ? `\n- Scope: write only paths matching ${lane.scope.join(', ')} (relative to the lane).` : ''
  if (readOnly) {
    return `<lane id="${lane.id}">
You are investigating lane ${lane.id} at ${lane.path} (branch ${lane.branch}).
- Pass workdir="${lane.path}" (or a directory inside it) on every shell call; use absolute paths under it for reads.
</lane>`
  }
  return `<lane id="${lane.id}">
You work in lane ${lane.id}: an isolated git worktree at ${lane.path} on branch ${lane.branch} (base ${lane.base.branch}).
- Every shell call MUST pass workdir="${lane.path}" (or a directory inside it). Calls without it are refused.
- Write files only with absolute paths under ${lane.path}.${scope}
- Stay on ${lane.branch}: do not checkout, switch, push, or rename/delete branches. Merging ${lane.base.branch} into the lane to resolve conflicts is allowed.
- Commit your finished work on ${lane.branch} before you end (git add + git commit). The host checks the lane when you finish: uncommitted changes or no commits send the lane back to you.
- Report blockers and outcomes in your final report; do not send_message to the parent (its id is not available to you).
- Run every command, tests included, with workdir at the lane root; the integration-test root resolves lane-locally by default.
</lane>`
}

/**
 * Settlement / transition notification for the owning main agent.
 * @param {any} lane
 * @param {string} [detail]
 */
export function renderNotice(lane, detail) {
  const tree = lane.state === 'landable' && lane.landableTree ? `@${lane.landableTree.slice(0, 7)}` : ''
  return `[worktree] lane ${lane.id} ${lane.state}${tree}${detail ? ` (${detail})` : ''} → next: ${renderNext(nextFor(lane))}`
}

/**
 * Watch-hit notification for the SUBSCRIBING session (cross-session capable):
 * the lane reached one of the watched states; the watch is consumed.
 * @param {any} lane - the lane AFTER the hitting transition
 */
export function renderWatchHit(lane) {
  return `[worktree] watch hit: lane ${lane.id} reached ${lane.state} → next: ${renderNext(nextFor(lane))}`
}

/**
 * Watch-expiry notification: the watch's single delivery when no target state
 * was reached in time; the watch is removed.
 * @param {any} watch - the expired watch record
 */
export function renderWatchExpired(watch) {
  return `[worktree] watch expired: lane ${watch.laneId} did not reach ${watch.states.join(', ')} within the watch timeout; the subscription is removed`
}
