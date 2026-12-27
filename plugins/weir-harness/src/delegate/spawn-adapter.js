// Spawn adapter: the single site where a delegation becomes a started, guarded
// child (design D1-D5). Activation assembly, the maxDepth: 1 topology
// guarantee, guard-attach order, and fail-closed teardown each live exactly
// once here; the lanes differ only through the strategy knobs of the lane
// object (delivery policy, toolFilter/persona transforms, guard handle path,
// teardown, register ordering). Orchestration — escalation, job wrapping,
// group two-phase/rollback/seal — stays in tool.js; this module only spawns.
//
// DSH single start entry: subagents.startActivation(spec). The spec carries
// { provider, label, childId, signal, delivery } plus the activation payload —
// which moved OUT of the 0.2.1-era `request` envelope to flat fields in
// 0.2.2-rc.2 (`parent`/`prompt`/`maxDepth`/`agentOptions`). See the assembly
// site below (S52): both envelopes are sent with identical values so one spec
// serves every host in the declared band. The payload carries neither
// label/signal/persona/toolFilter: the caller reserves the childId, and the
// persona + tool filter ride the creation-window composition shim
// (child-composition.js) registered synchronously before the start.
//
// Invariant: spawnGuardedChild returns only a started child whose composition
// was applied and whose read-only guard is attached (or whose disabled-snapshot
// skip applies); a failure at either step always tears the child down and
// throws. Callers can never receive an uncomposed or unguarded child.
import { assertCurrent } from './timeline.js'
import { randomUUID } from 'node:crypto'
import { limited } from '../process/deadline.js'
const slices = { active: 0, max: 16 }
import { SUPERVISION_CONTRACT } from './group-coordinator.js'
import { CONTINUABLE_CONTRACT, WORKER_CONTRACT, childToolFilter } from '../shared/child-scope.js'

/**
 * @typedef {object} SpawnAssignment
 * @property {{ persona: string, label: string, agentOptions?: object, toolFilter?: { allow?: string[], deny?: string[] }, readOnly?: boolean, robash?: ReturnType<ReturnType<typeof import('./settings-overlay.js').createSettingsOverlay>['robashNow']> }} target - resolved target
 * @property {{targetKind: 'category' | 'agent', targetName: string}} [tasteTarget] - stable route identity, not a display label
 * @property {Array<object>} prompt - child prompt blocks
 * @property {object} parent - parent agent handle
 * @property {object} signal - abort signal for the spawn
 * @property {string} [name] - optional runtime addressing name
 * @property {string} [label] - child label; defaults to target.label
 * @property {import('../worktree/guard.js').LaneGuardSpec} [laneGuard] - worktree lane guard for a lane-bound child
 */

/**
 * Lane strategy: every genuine per-lane difference as an injected knob.
 * @typedef {object} SpawnLane
 * @property {string} laneName - 'one-shot' | 'supervised' | 'continuable' (spawn fact + diagnostics)
 * @property {'parent' | 'caller'} delivery - runtime settlement policy: 'parent' notifies the model, 'caller' only returns the result
 * @property {(toolFilter: object | undefined) => object | undefined} toolFilterFor - toolFilter transform
 * @property {(target: object) => string} personaFor - persona decoration
 * @property {(started: object, target: object) => void} [register] - register a published supervised member for rollback
 * @property {boolean} [cancelOnAbort] - tear the published child down when the spawn signal aborts (one-shot lanes)
 */

/**
 * Spawn one child, apply its composition, and attach its read-only guard before
 * returning.
 * @param {SpawnAssignment} assignment
 * @param {SpawnLane} lane
 * @param {object} deps - DelegateDeps subset { subagents, agents, restrictableNames?, composition?, reserveChildId? }
 * @returns {Promise<{ id: string, childId: string, agent?: object, result: Promise<object>, dispose: () => Promise<void> | void, messageId?: string, agentName?: string }>}
 *   the normalized handle: `id` aliases the durable child id, `agent` is the
 *   live child agent captured at spawn (0.2.1 resolves `result` only after
 *   teardown, so the handle must be captured now).
 */
export async function spawnGuardedChild(assignment, lane, deps) {
  const { target } = assignment
  const validate = assignment.check ?? (() => assertCurrent(assignment.timeline, deps, assignment.parent))
  const session = assignment.parent.session, cwd = session?.header?.cwd
  const until = performance.now() + 5000
  const check = () => {
    assignment.signal?.throwIfAborted()
    validate()
    if (performance.now() >= until) throw new Error('delegate: launch expired')
    if (assignment.parent.session !== session || session?.header?.cwd !== cwd ||
        target.robash?.lists?.revoked || assignment.laneGuard && assignment.laneGuard.current() !== true) {
      throw new Error('delegate: launch policy changed')
    }
  }
  check()
  // Single activation-assembly point (D3): the four near-verbatim literals of
  // the pre-refactor lanes converge here; lane hooks absorb the per-lane
  // transforms; maxDepth: 1 (children never delegate further) has this one site.
  // The child tool catalog restriction applies AFTER the lane transform:
  // allow-list filters (curated read-only targets) pass through unchanged;
  // every other filter gets CHILD_DENY_TOOLS merged in (intersected with the
  // composition's restrictable names — tools.restrict() rejects unknown deny
  // names), so no spawned child can see orchestrator-only tools.
  if (!deps.composition) throw new Error('delegate: missing child receipt composition')
  if (target.readOnly && (!deps.composition || !target.robash || !Array.isArray(target.toolFilter?.allow))) {
    throw new Error('delegate: read-only spawn requires a resolved tool and shell policy')
  }
  const label = assignment.label ?? target.label
  const toolFilter = childToolFilter(lane.toolFilterFor(target.toolFilter), deps.restrictableNames?.())
  const persona = lane.personaFor(target)
  // Every spawn reserves its child id (0.2.1 lets the caller do this): the
  // composition registration is keyed by it, the continuable/supervised lanes
  // get their messageId back through it, and handle normalization is exact.
  const childId = deps.reserveChildId?.() ?? randomUUID()
  const tasteSlice = await limited(slices, Math.min(until, performance.now() + 1000), assignment.signal,
    signal => prepareTasteSlice(assignment, deps, childId, () => { signal.throwIfAborted(); check() })).catch(() => '')
  // Register the pending composition BEFORE the start call: the child's
  // creation window (agent/created) runs inside startActivation, so this entry
  // is always present when the listener fires (no race).
  check()
  const registration = await deps.composition.beginSpawn({
    until,
    parent: assignment.parent, signal: assignment.signal, check, previousChildId: assignment.previousChildId,
    previousRun: assignment.previousRun,
    childId,
    lane: lane.laneName,
    timeline: assignment.timeline?.ref,
    authorizeStart(agent) {
      check()
      deps.timeline?.protect(agent, assignment.parent, assignment.timeline)
    },
    label,
    persona,
    ...(tasteSlice ? { tasteSlice } : {}),
    ...(toolFilter ? { toolFilter } : {}),
    readOnly: Boolean(target.readOnly),
    target: assignment.tasteTarget && { kind: assignment.tasteTarget.targetKind, name: assignment.tasteTarget.targetName },
    ...(target.robash?.enabled ? { shellGuard: { ...target.robash.lists, current: target.robash.lists?.current ?? (() => target.robash) } } : {}),
    laneGuard: assignment.laneGuard,
    ...(assignment.laneGuard ? { worktree: {
      laneId: assignment.laneGuard.laneId, readOnly: assignment.laneGuard.readOnly,
      lanePath: assignment.laneGuard.lanePath, scope: assignment.laneGuard.scope,
    } } : {}),
  })
  // Activation spec shape (S52): DSH >= 0.2.2-rc.2 reads the FLAT spec
  // (`spec.parent`, `spec.prompt`, `spec.maxDepth`, `spec.agentOptions`) and
  // dereferences `spec.parent.id` in its live-parent guard before anything
  // else; 0.2.2-rc.1 and 0.2.1 read the nested `request` envelope. A
  // nested-only spec therefore dies on the running host as "Cannot read
  // properties of undefined (reading 'id')" with no child created. Both
  // envelopes carry the SAME values, so one spec satisfies every host in the
  // declared band (engines.dsh `>=0.2.2-rc.1 <0.3.0`).
  const activationRequest = {
    prompt: assignment.prompt,
    parent: assignment.parent,
    ...(target.agentOptions ? { agentOptions: target.agentOptions } : {}),
    maxDepth: 1,
  }
  let started
  try {
    await registration.activate(async () => {
      const raw = await deps.subagents.startActivation({
        provider: 'spawn', label,
        ...(typeof assignment.name === 'string' && assignment.name.trim().length > 0 ? { name: assignment.name } : {}),
        childId, ...activationRequest, signal: assignment.signal, delivery: lane.delivery,
      })
      started = normalizeStarted(raw, childId, deps)
      const outcome = registration.outcome()
      if (!outcome.ok || started.id !== childId) throw outcome.error ?? new Error('delegate: child ID changed during activation')
      return started
    })
  } catch (error) {
    try { await started?.dispose() } catch { /* Preserve the admission failure. */ }
    throw error
  } finally { registration.forget() }
  // The coordinator can process turn/end during registration or while a
  // sibling is still starting. This identity is for holds, not delivery.
  if (lane.laneName === 'supervised' && assignment.timeline) assignment.timeline.pendingId = started.childId
  lane.register?.(started, target)
  // 0.2.1's activation signal is PRE-PUBLICATION cancellation only ("callers
  // own later cancellation through dispose"); 0.2.0's in-process driver used
  // to cancel a published child when its request signal aborted. The one-shot
  // lanes keep that contract explicitly: aborting the tool call tears the
  // child down (and its turn ends aborted, kind 'parent'), so a stopped
  // parent never leaves a child running. Continuable/supervised lanes are
  // deliberately NOT wired: their children outlive the call that started them.
  // Wired last so a signal already aborted at spawn still leaves a fully
  // guarded, fully composed child to tear down (never an unwired one).
  if (lane.cancelOnAbort) wireAbortCancellation(assignment.signal, started)
  return started
}

async function prepareTasteSlice({ parent, tasteTarget }, deps, childId, check) {
  if (!tasteTarget || !deps.tasteBroker) return ''
  try {
    const broker = deps.tasteBroker()
    // The parent's recorded workspace can differ from today's cwd resolution.
    // Route metadata selects categories, never the workspace identity.
    const { targetKind, targetName } = tasteTarget
    const slice = await broker?.renderChildSlice({ session: parent?.session, targetKind, targetName })
    if (!slice) return ''
    check()
    return await broker.saveChildSlice(childId, slice) === true ? slice : ''
  } catch {
    // A taste store failure must not break delegation or apply an unrecorded slice.
    return ''
  }
}

/**
 * Cancel a published child when its spawn signal aborts (the 0.2.0 in-process
 * driver contract, now caller-owned). `dispose()` is the 0.2.1 teardown that
 * synchronously cancels the child agent (turn end: aborted, kind 'parent'), so
 * a stopped parent never leaves a running child behind.
 * @param {AbortSignal | undefined} signal
 * @param {{ dispose?: () => Promise<void> | void }} started
 */
function wireAbortCancellation(signal, started) {
  if (!signal || typeof started?.dispose !== 'function') return
  let fired = false
  const cancel = () => {
    if (fired) return
    fired = true
    try {
      void Promise.resolve(started.dispose()).catch(() => {})
    } catch {
      // best-effort teardown of the cancelled child
    }
  }
  if (signal.aborted) {
    cancel()
    return
  }
  signal.addEventListener('abort', cancel, { once: true })
}

/**
 * Normalize a SubagentActivation into the handle the lanes and tool.js use:
 * `{ id, childId, agent, result, dispose }`. The live child agent must be
 * captured here — 0.2.1 resolves `result` only after the activation is
 * disposed, so no post-settlement lookup can reach it.
 * @param {object} raw - SubagentActivation ({ childId, messageId?, result, dispose() })
 * @param {string} reservedChildId - the caller-reserved child id
 * @param {object} deps
 */
function normalizeStarted(raw, reservedChildId, deps) {
  const childId = typeof raw?.childId === 'string' ? raw.childId : reservedChildId
  let agent
  try {
    agent = deps.agents?.get?.(childId)
  } catch {
    agent = undefined
  }
  agent ??= raw?.agent
  let agentName = raw?.name
  if (!(typeof agentName === 'string' && agentName.length > 0) && agent) {
    try { agentName = deps.subagents?.namesOf?.(agent)?.self } catch { /* Live authority can disappear. */ }
  }
  return {
    id: childId,
    childId,
    agent,
    ...(typeof agentName === 'string' && agentName.length > 0 ? { agentName } : {}),
    result: raw?.result,
    dispose: () => (typeof raw?.dispose === 'function' ? raw.dispose() : Promise.resolve()),
    ...(raw?.messageId !== undefined ? { messageId: raw.messageId } : {}),
  }
}

/**
 * One-shot lane: startActivation with delivery 'caller' — the caller awaits
 * the result itself and no runtime parent notice is sent (the jobs wrapper /
 * the tool result is the report channel). The persona carries
 * WORKER_CONTRACT. Serves the foreground, background (inside the job wrapper),
 * and escalation respawn sites — identical spawn semantics, only the
 * assignment fields (parent/signal/label) differ.
 * @returns {SpawnLane}
 */
export function oneShotLane() {
  return {
    laneName: 'one-shot',
    delivery: 'caller',
    // Aborting the tool call tears the child down (0.2.0 driver contract, see
    // wireAbortCancellation): only the one-shot lanes own the call window.
    cancelOnAbort: true,
    toolFilterFor: (toolFilter) => toolFilter,
    personaFor: (target) => target.persona + WORKER_CONTRACT,
  }
}

/**
 * Supervised lane: startActivation with delivery 'parent' (the built-in
 * settlement notice is the supervising parent's report channel and the
 * ordering-gate input), the worker + status contracts appended to the persona
 * (SUPERVISION_CONTRACT stays last) and send_message denied, plus
 * register only after guarded creation. The coordinator owns rollback of
 * published members; rejected creations never enter its registry.
 * @param {{ coordinator: object, groupName: string, members: Array<object> }} group
 * @returns {SpawnLane}
 */
export function supervisedLane({ coordinator, groupName, members }) {
  return {
    laneName: 'supervised',
    delivery: 'parent',
    toolFilterFor: supervisedToolFilter,
    personaFor: (target) => target.persona + WORKER_CONTRACT + SUPERVISION_CONTRACT,
    register(started, target) {
      const member = coordinator.registerMember({ id: started.childId, name: target.label, group: groupName })
      members.push({ id: started.childId, name: target.label, member, started })
    },
  }
}

/**
 * Continuable lane (design D2/D3/D7): an opt-in `mode: 'continuable'` child
 * that starts through startActivation (delivery 'parent') and returns
 * immediately; its results arrive through the runtime's built-in settlement
 * notices. The persona carries WORKER_CONTRACT + CONTINUABLE_CONTRACT — NEVER
 * SUPERVISION_CONTRACT: no binary terminal-status contract, no coordinator
 * registration, no supervision bookkeeping (an untracked entry in
 * supervised_status is the normal state, not an anomaly). The child→parent
 * channel stays closed the same way as every lane: send_message is already in
 * CHILD_DENY_TOOLS, which the single assembly point merges, so toolFilterFor is
 * the identity.
 * @returns {SpawnLane}
 */
export function continuableLane() {
  return {
    laneName: 'continuable',
    delivery: 'parent',
    toolFilterFor: (toolFilter) => toolFilter,
    personaFor: (target) => target.persona + WORKER_CONTRACT + CONTINUABLE_CONTRACT,
  }
}

/**
 * Supervised members must report through the terminal-status channel only:
 * deny the DSH send_message tool. Allow-list filters (read-only targets) already
 * exclude it and stay unchanged; deny-list filters get send_message merged in.
 * @param {object | undefined} toolFilter
 * @returns {object} a tool filter that always denies send_message
 */
export function supervisedToolFilter(toolFilter) {
  if (!toolFilter) return { deny: ['send_message'] }
  if (toolFilter.allow !== undefined) return toolFilter
  return { ...toolFilter, deny: [...new Set([...(toolFilter.deny ?? []), 'send_message'])] }
}
