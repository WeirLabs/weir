// The delegate tool: category-routed and curated-agent delegation over the
// subagents spawn provider. Pure-object ToolDefinition (no defineTool import —
// @deepseek-ai packages do not resolve from a linked bundle).
import { parseEscalation } from './escalate.js'
import { continuableLane, oneShotLane, spawnGuardedChild, supervisedLane } from './spawn-adapter.js'
import { WORKTREE_CODES } from '../worktree/errors.js'
import { contentText } from '../shared/content-text.js'

export const DELEGATE_TOOL_NAME = 'delegate'
export const BATCH_LIMIT = 16

/** Reserved group-name prefix of a lane-bound continuable dispatch's implicit supervised group ('lane:<laneId>'). */
export const IMPLICIT_GROUP_PREFIX = 'lane:'

export const DELEGATE_DESCRIPTION = `Delegate work to a specialist child agent. Spawn one child or fan out a batch.

Each call item MUST provide exactly one of category or agent (never both, never neither):
- category: routed through the category registry; the child's model comes from the category's resolved chain. The category lane has no default — a category name must always be supplied. Available categories and their routing guidance are listed in the injected prompt section "orchestrator:delegate-targets".
- agent: a curated read-only specialist by name: finder (codebase search), scholar (docs/OSS research), advisor (architecture advice).

NEVER pass model together with category: category-routed children take their model from the registry. model is honored for agent spawns only.

Options: run_in_background (return a job id immediately; the completion arrives as a compact notice and you pull the report with job_output), load_skills (skill bodies prepended to the child's prompt), name (stable handle), task_summary (one-line label), group (supervised group: all items of THIS call form one group whose members run as supervised continuable children; groups never accept later insertion; when every member settles you receive ONE group-settled signal — each member's terminal report arrives individually in that member's settlement notice).

Mode: 'one-shot' (the default) waits for each child's result and returns it — the lane for single-delivery work and large fan-out. 'continuable' returns immediately with a stable childId; the result arrives later in a built-in settlement notice, and the child keeps its context, so you can follow up with send_message (mid-course correction, a missing deliverable, post-completion questions) or interrupt its current turn with interrupt_agent. A follow-up to the same child is only possible with continuable children. mode never combines with group (a supervised group already runs continuable members); continuable never combines with run_in_background (a continuable child is already asynchronous — the jobs wrapper adds nothing). continuable combines with worktree: a lane-bound continuable worker runs supervised in the implicit group 'lane:<laneId>' — it keeps its lane while blocked and settles the lane on its terminal report.

Supervised children report a binary terminal status (completed or blocked). A member's terminal report reaches you in its settlement notice; resume a blocked member with resume_agent (attach unblocking context) or terminate it with terminate_agent. Terminate a blocked child and delegate a fresh one when the task's direction changed substantially.

Batch form: tasks (1-16 items) shares top-level options; an item-level run_in_background must agree with the top level, while an item-level mode overrides the top level and the two need not agree. Ordinary foreground batches (including mixed one-shot/continuable batches) start items concurrently. One-shot results and continuable children each retain input-relative order. Item resolution/start failures and one-shot settlement failures return status: 'error' entries without cancelling siblings; inspect every item. A child id appears only if a child was actually published; a failed continuable item with an id is possibly residual and needs cleanup. Single-prompt failures still reject the whole call. Whole-batch preflight failures still spawn nothing. Supervised groups, background jobs, and lane-bound implicit supervised groups keep their existing scheduling and settlement rules.

Every child prompt MUST be self-contained and start with TASK: <imperative>, then name DELIVERABLE, SCOPE, VERIFY, and STOP WHEN. Prompts are executable assignments, not context handoffs: include only what the child needs.

Worktree lanes: worktree (a lane id from worktree_open) binds every child of this call to that lane — the host adds the lane contract to the prompt, guards the child's workdir/writes/branch, and checks the lane when the writer settles. A lane-bound continuable worker runs supervised (implicit group 'lane:<laneId>'): it keeps the lane while blocked — resume_agent continues it in place — and its terminal report settles the lane. One writing child per lane at a time. In Worktree mode, writing categories require worktree.

Children cannot delegate further. Curated agents are read-only and never write files; their bash access is guarded by a fail-closed read-only whitelist.`

/**
 * @typedef {object} DelegateDeps
 * @property {(target: { category?: string, agent?: string, model?: string }, parentRoute?: { provider?: string, model?: string }) => Promise<{
 *   persona: string, agentOptions?: object, toolFilter?: { allow?: string[], deny?: string[] },
 *   label: string, categoryName?: string, readOnly?: boolean }>} resolveTarget
 * @property {(skillName: string) => Promise<string>} loadSkill
 * @property {object} subagents - ctx.subagents
 * @property {object | undefined} jobs - ctx.jobs when mounted
 * @property {() => { enabled: boolean, lists: { bash: { allow: string[], gitAllow: string[], deny: string[] }, pwsh: { allow: string[], gitAllow: string[], deny: string[] } } }} robash - live resolver for the read-only shell guard config (bash + pwsh list sets); resolved per delegation so a settings commit is visible to the next spawn
 * @property {(parentAgent: object) => object} coordinatorFor - supervised group coordinator for one parent agent
 * @property {object | undefined} agents - ctx.agents (live agent lookup by child id)
 * @property {() => any} [lanes] - live getter for the weirWorktreeLanes service (absent = no lane support)
 * @property {() => any} [tasteBroker] - live getter for the optional profile taste service
 * @property {() => Set<string> | undefined} [restrictableNames] - live resolver for the composition's restrictable tool names (ctx.tools.view); intersects CHILD_DENY_TOOLS at spawn because tools.restrict() rejects unknown deny names
 * @property {{ beginSpawn: (composition: object) => { outcome: () => { ok: boolean, error?: Error }, forget: () => void } }} [composition] - the creation-window composition shim (child-composition.js): the reserved childId's persona/toolFilter are registered before startActivation and applied by the agent/created listener
 * @property {() => string} [reserveChildId] - child-id minter override (tests); defaults to crypto.randomUUID
 */

/**
 * Build the delegate tool definition.
 * @param {DelegateDeps} deps
 */
export function createDelegateTool(deps) {
  return {
    name: DELEGATE_TOOL_NAME,
    description: DELEGATE_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The delegation prompt (single form).' },
        tasks: {
          type: 'array',
          description: 'Batch form: 1-16 delegation items.',
          items: {
            type: 'object',
            properties: {
              prompt: { type: 'string' },
              category: { type: 'string' },
              agent: { type: 'string' },
              load_skills: { type: 'array', items: { type: 'string' } },
              name: { type: 'string' },
              task_summary: { type: 'string' },
              mode: { type: 'string', enum: ['one-shot', 'continuable'] },
            },
            required: ['prompt'],
          },
        },
        category: { type: 'string', description: 'Category route (single form).' },
        agent: { type: 'string', description: 'Curated agent name (single form).' },
        model: { type: 'string', description: 'Explicit model override (agent spawns only).' },
        run_in_background: { type: 'boolean', description: 'Return a job id immediately instead of waiting.' },
        load_skills: { type: 'array', items: { type: 'string' }, description: 'Skills to prepend to the child prompt.' },
        name: { type: 'string', description: 'Stable handle for the child.' },
        task_summary: { type: 'string', description: 'One-line label (<=80 chars) for the UI.' },
        group: { type: 'string', description: "Supervised group name: every item of this call joins the group (no later insertion); a one-line group-settled signal arrives when all members settle. Names with the reserved 'lane:' prefix are rejected — they belong to the implicit group of a lane-bound continuable dispatch." },
        worktree: { type: 'string', description: 'Lane id (from worktree_open) every child of this call works in.' },
        mode: { type: 'string', enum: ['one-shot', 'continuable'], description: "Delegation lane: 'one-shot' (default; waits for the result) or 'continuable' (returns a childId immediately; the result arrives in a settlement notice; the child accepts send_message follow-ups). A batch item's mode overrides this value. With worktree, a continuable child runs supervised in the implicit group lane:<laneId> — it keeps its lane while blocked and settles it on the terminal report." },
      },
      required: [],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: renderDelegateResult(value) }],
    },
    async execute(args, exec) {
      const items = normalizeItems(args)
      const background = Boolean(args.run_in_background)

      // Mode mutexes (design D1/D4 + resumable-lane-workers D3), before any
      // preflight/spawn so a rejected call leaks zero children and zero lane
      // reservations: continuable is already asynchronous (no jobs wrapper);
      // a supervised group already runs continuable members; the 'lane:'
      // group-name prefix is reserved for the implicit supervised group a
      // lane-bound continuable dispatch runs under.
      const groupName = typeof args.group === 'string' && args.group.length > 0 ? args.group : null
      const laneId = typeof args.worktree === 'string' && args.worktree.length > 0 ? args.worktree : null
      const modeProvided = items.some((item) => item.mode !== undefined)
      const anyContinuable = items.some((item) => item.mode === 'continuable')
      if (anyContinuable && background) {
        throw new Error('delegate: mode "continuable" and run_in_background cannot be combined (a continuable child is already asynchronous; the jobs wrapper adds nothing)')
      }
      if (modeProvided && groupName) {
        throw new Error('delegate: mode and group cannot be combined (a supervised group already runs continuable members)')
      }
      if (groupName?.startsWith(IMPLICIT_GROUP_PREFIX)) {
        throw new Error(`delegate: group "${groupName}" uses the reserved "${IMPLICIT_GROUP_PREFIX}" prefix — those names belong to the implicit supervised group of a lane-bound continuable dispatch; pick another name`)
      }

      // Depth guard: workers spawned by a preset child composition must not
      // delegate. Defense-in-depth: spawnGuardedChild already strips `delegate`
      // (and every other orchestrator-only tool) from each child's tool catalog
      // via CHILD_DENY_TOOLS, so a child never even SEES this tool; this check
      // stays as the second line for any path that bypasses the spawn adapter.
      const depth = exec.agent?.session?.header?.delegationDepth ?? 0
      if (depth >= 1) {
        throw new Error('delegate: delegation depth limit reached — category workers and curated agents cannot delegate')
      }

      // Batch preflight (task 7.2): one snapshot revision for the whole
      // batch, ANY load_skills failure rejects everything with zero spawns —
      // a supervision group name is never sealed by a rejected batch.
      await deps.preflightLoadSkills?.(items, exec)

      // Supervised group lane: all items of this call form one supervised group.
      if (groupName) {
        if (background) throw new Error('delegate: group and run_in_background cannot be combined (supervised groups are continuable children)')
        return spawnSupervisedGroup(groupName, items, args, deps, exec)
      }

      // Implicit supervised dispatch (resumable-lane-workers D3): lane-bound
      // continuable items run as members of the implicit group 'lane:<laneId>'
      // — SUPERVISION_CONTRACT persona, coordinator registration, and
      // resume_agent/terminate_agent/supervised_status support come with it,
      // and the lane stays bound while a member is blocked (terminal-only
      // settlement, D1). Runs after ALL preflight and before any other spawn:
      // a rejected call leaks zero children and zero lane reservations.
      if (laneId && anyContinuable) {
        return spawnLaneBoundContinuables(laneId, items, args, deps, exec)
      }

      const outcomes = []
      if (background) {
        for (const item of items) {
          outcomes.push(await spawnBackground(item, args, deps, exec))
        }
        return { background: true, jobs: outcomes }
      }
      // Single-prompt calls keep their whole-call exception contract. Batch
      // items settle independently so one failure cannot erase sibling work.
      if (args.tasks === undefined) {
        const item = items[0]
        if (item.mode === 'continuable') return { continuable: true, children: [await spawnContinuable(item, args, deps, exec)] }
        return { background: false, results: [await spawnForeground(item, args, deps, exec)] }
      }
      const foregroundOutcomes = await Promise.all(items.map(async (item) => {
        const continuable = item.mode === 'continuable'
        try {
          return {
            continuable,
            value: continuable
              ? await spawnContinuable(item, args, deps, exec)
              : await spawnForeground(item, args, deps, exec),
          }
        } catch (error) {
          return { continuable, value: itemError(item, error, continuable) }
        }
      }))
      const results = foregroundOutcomes.filter((outcome) => !outcome.continuable).map((outcome) => outcome.value)
      const children = foregroundOutcomes.filter((outcome) => outcome.continuable).map((outcome) => outcome.value)
      if (children.length > 0) {
        return { continuable: true, children, ...(results.length > 0 ? { background: false, results } : {}) }
      }
      return { background: false, results }
    },
  }
}

/** Normalize single/batch call forms into a validated item list. */
export function normalizeItems(args) {
  if (args.prompt !== undefined && args.tasks !== undefined) {
    throw new Error('delegate: provide either prompt (single) or tasks (batch), not both')
  }
  const rawItems = args.tasks !== undefined ? args.tasks : [{ ...args }]
  if (!Array.isArray(rawItems)) throw new Error('delegate: tasks must be an array')
  if (rawItems.length === 0) throw new Error('delegate: tasks must not be empty')
  if (rawItems.length > BATCH_LIMIT) throw new Error(`delegate: tasks is capped at ${BATCH_LIMIT} items`)
  return rawItems.map((item, index) => {
    const merged = { ...stripUndefined(args), ...stripUndefined(item) }
    if (merged.mode !== undefined && merged.mode !== 'one-shot' && merged.mode !== 'continuable') {
      throw new Error(`delegate: item ${index + 1} has unknown mode ${JSON.stringify(merged.mode)} (expected 'one-shot' or 'continuable')`)
    }
    if (typeof merged.prompt !== 'string' || merged.prompt.trim().length === 0) {
      throw new Error(`delegate: item ${index + 1} needs a non-empty prompt`)
    }
    const hasCategory = typeof merged.category === 'string' && merged.category.length > 0
    const hasAgent = typeof merged.agent === 'string' && merged.agent.length > 0
    if (hasCategory === hasAgent) {
      throw new Error(`delegate: item ${index + 1} must provide exactly one of category or agent`)
    }
    if (hasCategory && typeof merged.model === 'string') {
      throw new Error(`delegate: item ${index + 1} must not combine model with category`)
    }
    return merged
  })
}

function stripUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined))
}

/** Convert one rejected batch item into its ordered, model-readable outcome. */
function itemError(item, error, continuable) {
  const childId = typeof error?.childId === 'string' ? error.childId : null
  return {
    label: error?.delegateLabel || item.name || item.task_summary || item.category || item.agent,
    status: 'error',
    text: String(error?.message ?? error),
    ...(childId ? continuable ? { childId } : { id: childId } : {}),
  }
}

/** Preserve the best resolved label without replacing the original error. */
function withDelegateLabel(error, label) {
  if (error && typeof error === 'object') {
    try {
      if (typeof error.delegateLabel !== 'string') error.delegateLabel = label
    } catch {
      // Frozen host errors still propagate; the scheduler falls back to the request.
    }
  }
  return error
}

/** Build the child's prompt blocks: skills first, then the assignment. */
async function buildPrompt(item, deps) {
  const blocks = []
  for (const skillName of item.load_skills ?? []) {
    const body = await deps.loadSkill(skillName)
    blocks.push({ type: 'text', text: `<skill name="${skillName}">\n${body}\n</skill>` })
  }
  blocks.push({ type: 'text', text: item.prompt })
  return blocks
}

function tasteTargetOf(item) {
  return item.agent ? { targetKind: 'agent', targetName: item.agent } : { targetKind: 'category', targetName: item.category }
}

async function spawnForeground(item, args, deps, exec) {
  const target = await deps.resolveTarget(item, parentRouteOf(exec))
  try {
    return await spawnForegroundResolved(item, args, deps, exec, target)
  } catch (error) {
    throw withDelegateLabel(error, target.label)
  }
}

async function spawnForegroundResolved(item, args, deps, exec, target) {
  const binding = await laneBindingFor(target, args, deps, exec)
  const prompt = withLaneContract(await buildPrompt(item, deps), binding)
  const started = await spawnBound(binding, () => spawnGuardedChild({ target, tasteTarget: tasteTargetOf(item), prompt, parent: exec.agent, signal: exec.signal, label: laneLabel(target.label, binding), laneGuard: laneGuardOf(binding, deps, exec) }, oneShotLane(), deps), (child) => child.id)
  const result = await withEscalation(started, item, deps, exec, binding)
  const laneOutcome = await settleLane(binding, started.id, deps, exec.agent)
  return {
    label: laneLabel(target.label, binding),
    id: result.id,
    status: result.status,
    ...(result.escalated ? { escalated: result.escalated } : {}),
    text: result.text,
    ...(laneOutcome ? { lane: laneOutcome } : {}),
  }
}

/**
 * Continuable dispatch (design D2/D5): start the child through the
 * continuable lane and return its stable child id immediately — the result
 * arrives later through the runtime's built-in settlement notice, so there
 * is no jobs wrapper and nothing to await. Lane-bound continuables are
 * routed to the implicit supervised group at dispatch (resumable-lane-workers
 * D3), so no lane binding ever exists on this path.
 */
async function spawnContinuable(item, args, deps, exec) {
  const target = await deps.resolveTarget(item, parentRouteOf(exec))
  try {
    return await spawnContinuableResolved(item, deps, exec, target)
  } catch (error) {
    throw withDelegateLabel(error, target.label)
  }
}

async function spawnContinuableResolved(item, deps, exec, target) {
  const prompt = await buildPrompt(item, deps)
  try {
    const started = await spawnGuardedChild({ target, tasteTarget: tasteTargetOf(item), prompt, parent: exec.agent, signal: exec.signal }, continuableLane(), deps)
    return { childId: started.childId, label: target.label, ...(typeof item.name === 'string' && item.name.length > 0 ? { name: item.name } : {}) }
  } catch (error) {
    // Capacity is explicit, never queued and never silently downgraded:
    // name the limit and point at one-shot mode or waiting for a resident
    // child to settle. A rejected start publishes no child (runtime
    // guarantee), so there is nothing to interrupt.
    if (error?.code === 'ACTIVATION_LIMIT_REACHED') {
      throw new Error(`delegate: continuable capacity exhausted — ${error.message}. No child started and nothing queued: retry with mode "one-shot", or wait for a resident continuable child to settle.`)
    }
    // A guard-attach failure after a successful start leaves a residual
    // child (continuable handles have no dispose): best-effort interrupt it
    // and rethrow loud — the lane annotated the error with the child id, so
    // the parent can dispose of the residue explicitly.
    if (typeof error?.childId === 'string') {
      try {
        deps.subagents.interrupt(error.childId, { kind: 'ancestor', agent: exec.agent })
      } catch {
        // best-effort teardown of a residual continuable child
      }
    }
    throw error
  }
}

async function spawnBackground(item, args, deps, exec) {
  const target = await deps.resolveTarget(item, parentRouteOf(exec))
  if (!deps.jobs) throw new Error('delegate: background jobs are unavailable in this composition')
  const binding = await laneBindingFor(target, args, deps, exec)
  const prompt = withLaneContract(await buildPrompt(item, deps), binding)
  const parent = exec.agent
  const parentSignal = exec.signal
  const label = laneLabel(target.label, binding)
  const jobId = deps.jobs.start({
    kind: 'subagent',
    label,
    owner: parent.id,
    run(handle) {
      const abort = new AbortController()
      if (parentSignal) parentSignal.addEventListener('abort', () => abort.abort(), { once: true })
      const done = (async () => {
        /** @type {any} */
        let started
        try {
          started = await spawnBound(binding, () => spawnGuardedChild({ target, tasteTarget: tasteTargetOf(item), prompt, parent, signal: abort.signal, label, laneGuard: laneGuardOf(binding, deps, exec) }, oneShotLane(), deps), (child) => child.id)
          handle.updateProgress(`${label}: running`)
          const result = await withEscalation(started, item, deps, { agent: parent, signal: abort.signal }, binding)
          // The lane is checked BEFORE the job settles, so the built-in
          // settlement notice already carries the lane outcome and next step.
          const laneOutcome = await settleLane(binding, started.id, deps, parent)
          return {
            status: 'completed',
            result: laneOutcome ? `${result.text}\n\n${laneOutcome.notice}` : result.text,
            detail: result.escalated ? `escalated to ${result.escalated}` : undefined,
          }
        } catch (error) {
          // A failed disposition is not permission to free the lane.
          if (abort.signal.aborted) return { status: 'killed', detail: 'cancelled' }
          return { status: 'failed', detail: String(error?.message ?? error) }
        }
      })()
      return {
        cancel() {
          abort.abort()
        },
        done,
      }
    },
  })
  return { job_id: jobId, label }
}

/** Await one child, honoring the one-level ESCALATE contract. */
async function withEscalation(started, item, deps, exec, binding = null) {
  const first = await started.result
  const text = contentText(first.output)
  const escalation = parseEscalation(text)
  if (!escalation) {
    return { id: started.id, status: first.stopReason, text }
  }
  const escalatedItem = {
    ...item,
    category: escalation.target,
    agent: undefined,
    prompt: `${item.prompt}\n\n<escalation_findings>\n${escalation.findings}\n</escalation_findings>`,
  }
  const target = await deps.resolveTarget(escalatedItem, parentRouteOf(exec))
  const prompt = withLaneContract(await buildPrompt(escalatedItem, deps), binding)
  // The escalated respawn works in the same lane under the same binding (the
  // lane's bound child stays the first child; it settles once, after this).
  const respawned = await spawnGuardedChild({ target, tasteTarget: tasteTargetOf(escalatedItem), prompt, parent: exec.agent, signal: exec.signal, label: `${laneLabel(target.label, binding)} (escalated)`, laneGuard: laneGuardOf(binding, deps, exec) }, oneShotLane(), deps)
  const second = await respawned.result
  return {
    id: respawned.id,
    status: second.stopReason,
    text: contentText(second.output),
    escalated: escalation.target,
  }
}

/** Supervised group lane: resolve every member first, then spawn as continuable supervised children. */
async function spawnSupervisedGroup(groupName, items, args, deps, exec) {
  const coordinator = await deps.coordinatorFor(exec.agent)
  coordinator.assertGroupAvailable(groupName)

  // Phase 1: resolve every member (pure — no side effects) so a bad item
  // fails before any child is spawned and no live unsealed group remains.
  const plans = []
  for (const item of items) {
    const target = await deps.resolveTarget(item, parentRouteOf(exec))
    const prompt = await buildPrompt(item, deps)
    plans.push({ target, tasteTarget: tasteTargetOf(item), prompt, parent: exec.agent, signal: exec.signal })
  }
  // Lane bindings are reserved only after every member resolved (a bad item
  // must not leave a lane stuck in `working`).
  const bindings = []
  try {
    for (const plan of plans) {
      const binding = await laneBindingFor(plan.target, args, deps, exec)
      bindings.push(binding)
      plan.prompt = withLaneContract(plan.prompt, binding)
      plan.label = laneLabel(plan.target.label, binding)
      plan.laneGuard = laneGuardOf(binding, deps, exec)
    }
  } catch (error) {
    for (const binding of bindings) await binding?.rollback().catch(() => {})
    throw error
  }

  const members = []
  const lane = supervisedLane({ coordinator, groupName, members })
  try {
    for (const [index, plan] of plans.entries()) {
      // Each plan is a spawn assignment: the adapter assembles the request,
      // spawns, registers the member (before the guard attach), and attaches
      // the read-only and lane guards — fail-closed, so a throw lands in the rollback.
      const started = await spawnGuardedChild(plan, lane, deps)
      await bindings[index]?.commit(started.childId)
    }
  } catch (error) {
    // rollback() only reverts a binding still holding its reservation; a
    // committed member is freed through its terminate fact (supervision mount).
    for (const binding of bindings) await binding?.rollback().catch(() => {})
    // Roll back partially spawned members and free the group name.
    for (const { id } of members) {
      try {
        // terminate() already interrupts running children — no second interrupt.
        coordinator.terminate(id, `Supervised spawn aborted: ${String(error?.message ?? error)}`)
      } catch {
        // best-effort rollback
      }
    }
    try {
      coordinator.releaseGroup(groupName)
    } catch {
      // best-effort: a failed release leaves an unsealed group whose members
      // are all terminated — releaseGroup semantics keep the name reusable
    }
    throw error
  }
  coordinator.sealGroup(groupName)
  return {
    supervised: true,
    group: groupName,
    members: members.map(({ id, name }) => ({ id, name })),
  }
}

/**
 * Lane-bound continuable dispatch (resumable-lane-workers D3): the call's
 * continuable items become members of ONE implicit supervised group named
 * 'lane:<laneId>' (spawned at the first continuable item's position, in item
 * order); one-shot items keep their existing sequential foreground semantics
 * — a writer finding the lane busy fails honestly with LANE_BUSY, never a
 * silent downgrade.
 */
async function spawnLaneBoundContinuables(laneId, items, args, deps, exec) {
  const results = []
  /** @type {any} */
  let group = null
  for (const item of items) {
    if (item.mode === 'continuable') {
      if (!group) {
        group = await spawnSupervisedGroup(`${IMPLICIT_GROUP_PREFIX}${laneId}`, items.filter((candidate) => candidate.mode === 'continuable'), args, deps, exec)
      }
      continue
    }
    results.push(await spawnForeground(item, args, deps, exec))
  }
  return {
    supervised: true,
    implicit: true,
    lane: laneId,
    group: group.group,
    members: group.members,
    ...(results.length > 0 ? { background: false, results } : {}),
  }
}

/**
 * Reserve the lane a delegation names (or enforce Worktree mode when it names
 * none). Returns null for an unbound delegation.
 * @returns {Promise<any>}
 */
async function laneBindingFor(target, args, deps, exec) {
  const laneId = typeof args.worktree === 'string' && args.worktree.length > 0 ? args.worktree : null
  const lanes = deps.lanes?.()
  if (!laneId) {
    if (!target.readOnly && lanes?.modeOf?.(exec.agent?.session)) {
      throw new Error('WORKTREE_REQUIRED: Worktree mode is on — a writing delegation must name a lane. Open one with worktree_open, then delegate with worktree=<lane>')
    }
    return null
  }
  if (!lanes?.enabled?.()) throw new Error('WORKTREE_DISABLED: worktree lanes are disabled; delegate without worktree')
  try {
    return await lanes.prepareBind(exec.agent.session, laneId, { readOnly: Boolean(target.readOnly) })
  } catch (error) {
    const next = error?.next ? `\nnext: ${error.next.tool ? `${error.next.tool}(${JSON.stringify(error.next.args ?? {})})` : `wait for ${error.next.waitFor}`}${error.next.hint ? ` — ${error.next.hint}` : ''}` : ''
    throw new Error(`delegate: ${error?.message ?? error}${next}`)
  }
}

/**
 * Spawn under a reserved binding: commit the child id, or roll back on
 * failure. A commit refusing LANE_RESERVATION_LOST means the reservation was
 * reclaimed while the child spawned (lane-binding-authoritative-commit): the
 * child was never authorised, so it is disposed BEFORE the error surfaces
 * (one-shot dispose precedent: spawn-adapter.js onGuardFailure). The rollback
 * afterwards is a nonce-conditional no-op by then (D5). A spawn failure has
 * no child to tear down; supervised-group commits roll back in the group
 * catch (terminate per member), never here.
 */
async function spawnBound(binding, spawn, idOf) {
  let started
  try {
    started = await spawn()
  } catch (error) {
    await binding?.rollback().catch(() => {})
    throw error
  }
  try {
    await binding?.commit(idOf(started))
  } catch (error) {
    if (/** @type {any} */ (error)?.code === WORKTREE_CODES.LANE_RESERVATION_LOST) {
      try {
        await started.dispose?.()
      } catch {
        // best-effort teardown of the unauthorised child
      }
    }
    await binding?.rollback().catch(() => {})
    throw error
  }
  return started
}

/** Lane guard spec with the path resolver bound to the parent's cwd. */
function laneGuardOf(binding, deps, exec) {
  if (!binding) return undefined
  const cwd = exec.agent?.session?.header?.cwd
  const lanes = deps.lanes?.()
  return { ...binding.spec, resolve: (path) => lanes.resolveArgPath(cwd, path) }
}

function withLaneContract(prompt, binding) {
  return binding ? [...prompt, { type: 'text', text: binding.contract }] : prompt
}

function laneLabel(label, binding) {
  return binding ? `${label} · lane:${binding.lane.id}` : label
}

/** Host settlement of a bound writer; returns the lane outcome for the result text. */
async function settleLane(binding, childId, deps, parent) {
  if (!binding || binding.spec.readOnly) return null
  const lane = await deps.lanes?.()?.childSettled(childId, parent?.session, { silent: true }).catch((error) => ({ error }))
  if (!lane) return null
  if (lane.error) return { notice: `[worktree] lane ${binding.lane.id}: host check failed — ${lane.error?.message ?? lane.error}` }
  return { id: lane.id, state: lane.state, notice: lane.notice }
}

// supervisedToolFilter moved to spawn-adapter.js (it is the supervised lane's
// toolFilter transform); re-exported in place so existing imports keep working —
// the named import in test/delegate.test.js is the migration canary.
export { supervisedToolFilter } from './spawn-adapter.js'

/** The calling agent's current route, when the session has one. */
function parentRouteOf(exec) {
  try {
    const context = exec.agent?.session?.requestContext?.()
    return context ? { provider: context.provider, model: context.model } : undefined
  } catch {
    return undefined
  }
}

/** Model-facing rendering of the delegate result value. */
function renderDelegateResult(value) {
  if (!value || typeof value !== 'object') return String(value)
  if (value.supervised) {
    const lines = value.members.map((member) => `- ${member.name} (${member.id})`)
    if (value.implicit) {
      // Lane-bound continuable dispatch (D3/D4): name the implicit group, the
      // member ids, and the lane binding semantics (blocked keeps the lane).
      const text = `Lane-bound continuable worker(s) started as the implicit supervised group "${value.group}" — each member is bound to lane ${value.lane}; the lane stays bound while a member is blocked (resume_agent continues it in place) and settles on the member's terminal report (the host then checks the lane):\n${lines.join('\n')}\n\nEach member reports a terminal status (completed/blocked); each member's report reaches you in that member's settlement notice. Manage the members with resume_agent / terminate_agent / supervised_status.`
      if (!value.results) return text
      return `${text}\n\n---\n\n${renderForegroundResults(value.results)}`
    }
    return `Supervised group "${value.group}" started with ${value.members.length} member(s); they now run as supervised continuable children:\n${lines.join('\n')}\n\nEach member will report a terminal status (completed/blocked); each member's report reaches you in that member's settlement notice. A one-line group-settled signal arrives when every member settles.`
  }
  if (value.continuable) {
    const lines = value.children.map((child) => {
      const label = `${child.name ? `${child.name} — ` : ''}${child.label}`
      if (child.status === 'error') {
        const residual = typeof child.childId === 'string'
          ? ` (childId: ${child.childId}; published child is possibly residual and needs cleanup)`
          : ''
        return `- ${label} — error${residual}: ${child.text}`
      }
      return `- ${label} (${child.childId})`
    })
    const failed = value.children.filter((child) => child.status === 'error').length
    const text = failed > 0
      ? `Continuable batch: ${value.children.length - failed} child(ren) started and ${failed} item(s) failed; each started child's result arrives in a built-in settlement notice (no jobs wrapper):\n${lines.join('\n')}\n\nInspect every item above. Follow up started children with send_message({ agent, message }) — the child's subagent name, as the settlement notice names it (or list_agents); interrupt_agent interrupts the current turn without destroying the child.`
      : `Started ${value.children.length} continuable child(ren); each result arrives in a built-in settlement notice (no jobs wrapper — the notice IS the report channel):\n${lines.join('\n')}\n\nFollow up any of them with send_message({ agent, message }) — the child's subagent name, as the settlement notice names it (or list_agents); mid-course correction or post-settlement questions, and interrupt_agent interrupts the current turn without destroying the child.`
    // A mixed batch also has one-shot results, rendered after the childId list.
    if (!value.results) return text
    return `${text}\n\n---\n\n${renderForegroundResults(value.results)}`
  }
  if (value.background) {
    const lines = value.jobs.map((job) => `- ${job.job_id}: ${job.label}`)
    return `Delegated in the background. Completion arrives as a compact notice; pull the report with job_output(job_id).\n${lines.join('\n')}`
  }
  return renderForegroundResults(value.results)
}

/** Model-facing rendering of foreground (one-shot) child results. */
function renderForegroundResults(results) {
  return results
    .map((result) => {
      const escalation = result.escalated ? ` (escalated to ${result.escalated})` : ''
      const lane = result.lane?.notice ? `\n\n${result.lane.notice}` : ''
      return `## ${result.label}${escalation} — ${result.status}\n\n${result.text}${lane}`
    })
    .join('\n\n---\n\n')
}
