// The delegate tool: category-routed and curated-agent delegation over the
// subagents spawn provider. Pure-object ToolDefinition (no defineTool import —
// @deepseek-ai packages do not resolve from a linked bundle).
import { parseEscalation } from './escalate.js'
import { continuableLane, oneShotLane, spawnGuardedChild, supervisedLane } from './spawn-adapter.js'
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

Mode: 'one-shot' (the default) waits for each child's result and returns it — the lane for single-delivery work and large fan-out. 'continuable' returns immediately with a stable childId and directly addressable agent name; the result arrives later in a built-in settlement notice, and the child keeps its context, so you can follow up with send_message (mid-course correction, a missing deliverable, post-completion questions) or interrupt its current turn with interrupt_agent. A follow-up to the same child is only possible with continuable children. mode never combines with group (a supervised group already runs continuable members); continuable never combines with run_in_background (a continuable child is already asynchronous — the jobs wrapper adds nothing). continuable combines with worktree: a lane-bound continuable worker runs supervised in the implicit group 'lane:<laneId>' — it keeps its lane while blocked and settles the lane on its terminal report.

Supervised children report a binary terminal status (completed or blocked). A member's terminal report reaches you in its settlement notice; resume a blocked member with resume_agent (attach unblocking context) or terminate it with terminate_agent. Terminate a blocked child and delegate a fresh one when the task's direction changed substantially.

Batch form: tasks (1-16 items) shares top-level options; an item-level run_in_background must agree with the top level, while item-level mode, worktree, and model override the top level. Ordinary foreground batches (including mixed one-shot/continuable batches) start items concurrently. One-shot results and continuable children each retain input-relative order. Item resolution/start failures and one-shot settlement failures return status: 'error' entries without cancelling siblings; inspect every item. A child id appears only if a child was actually published; a failed continuable item with an id is possibly residual and needs cleanup. Single-prompt failures still reject the whole call. Whole-batch preflight failures still spawn nothing. Supervised groups reserve lanes before starting members concurrently; background batches validate every item and reserve all lanes before starting any job.

Every child prompt MUST be self-contained and start with TASK: <imperative>, then name DELIVERABLE, SCOPE, VERIFY, and STOP WHEN. Prompts are executable assignments, not context handoffs: include only what the child needs.

Worktree lanes: worktree (a lane id from worktree_open) binds each item to its effective lane — the host adds the lane contract to the prompt, guards the child's workdir/writes/branch, and checks the lane when the writer settles. A lane-bound continuable worker runs supervised (implicit group 'lane:<laneId>'): it keeps the lane while blocked — resume_agent continues it in place — and its terminal report settles the lane. One writing child per lane at a time. In Worktree mode, writing categories require worktree.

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
        worktree: { type: 'string', description: 'Default lane id (from worktree_open); batch items can override it.' },
        mode: { type: 'string', enum: ['one-shot', 'continuable'], description: "Delegation lane: 'one-shot' (default; waits for the result) or 'continuable' (returns a childId and addressable agent name immediately; the result arrives in a settlement notice; the child accepts send_message follow-ups). A batch item's mode overrides this value. With worktree, a continuable child runs supervised in the implicit group lane:<laneId> — it keeps its lane while blocked and settles it on the terminal report." },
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
        return spawnSupervisedGroup(groupName, items, deps, exec)
      }

      // Implicit supervised dispatch (resumable-lane-workers D3): lane-bound
      // continuable items run as members of the implicit group 'lane:<laneId>'
      // — SUPERVISION_CONTRACT persona, coordinator registration, and
      // resume_agent/terminate_agent/supervised_status support come with it,
      // and the lane stays bound while a member is blocked (terminal-only
      // settlement, D1). The implicit groups preserve mixed dispatch order.
      if (items.some((item) => item.mode === 'continuable' && worktreeOf(item))) {
        return spawnLaneBoundContinuables(items, deps, exec)
      }
      if (background) return spawnBackgroundBatch(items, deps, exec)
      // Single-prompt calls keep their whole-call exception contract. Batch
      // items settle independently so one failure cannot erase sibling work.
      if (args.tasks === undefined) {
        const item = items[0]
        if (item.mode === 'continuable') return { continuable: true, children: [await spawnContinuable(item, deps, exec)] }
        return { background: false, results: [await spawnForeground(item, deps, exec)] }
      }
      const foregroundOutcomes = await Promise.all(items.map(async (item) => {
        const continuable = item.mode === 'continuable'
        try {
          return {
            continuable,
            value: continuable
              ? await spawnContinuable(item, deps, exec)
              : await spawnForeground(item, deps, exec),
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

async function spawnForeground(item, deps, exec) {
  const target = await deps.resolveTarget(item, parentRouteOf(exec))
  try {
    return await spawnForegroundResolved(item, deps, exec, target)
  } catch (error) {
    throw withDelegateLabel(error, target.label)
  }
}

async function spawnForegroundResolved(item, deps, exec, target) {
  const blocks = await buildPrompt(item, deps)
  const binding = await laneBindingFor(target, item, deps, exec)
  const prompt = withLaneContract(blocks, binding)
  const started = await spawnBound(binding, () => spawnGuardedChild({ target, name: item.name, tasteTarget: tasteTargetOf(item), prompt, parent: exec.agent, signal: exec.signal, label: laneLabel(target.label, binding), laneGuard: laneGuardOf(binding, deps, exec) }, oneShotLane(), deps), (child) => child.id)
  const result = await withEscalation(started, item, target, deps, exec, binding)
  const laneOutcome = await settleLane(binding, result.id, deps, exec.agent)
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
async function spawnContinuable(item, deps, exec) {
  const target = await deps.resolveTarget(item, parentRouteOf(exec))
  try {
    return await spawnContinuableResolved(item, deps, exec, target)
  } catch (error) {
    throw withDelegateLabel(error, target.label)
  }
}

async function spawnContinuableResolved(item, deps, exec, target) {
  await laneBindingFor(target, item, deps, exec) // no worktree here, but enforce Worktree mode
  const prompt = await buildPrompt(item, deps)
  try {
    const started = await spawnGuardedChild({ target, name: item.name, tasteTarget: tasteTargetOf(item), prompt, parent: exec.agent, signal: exec.signal }, continuableLane(), deps)
    return {
      childId: started.childId, label: target.label,
      ...(typeof item.name === 'string' && item.name.length > 0 ? { name: item.name } : {}),
      ...(started.agentName ? { agent: started.agentName } : {}),
    }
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

async function resolveBatch(items, deps, exec) {
  const plans = []
  for (const item of items) {
    const target = await deps.resolveTarget(item, parentRouteOf(exec))
    const prompt = await buildPrompt(item, deps)
    plans.push({ item, target, prompt })
  }
  return plans
}

async function rollbackBindings(bindings) {
  await Promise.allSettled(bindings.map(async (binding) => binding?.rollback()))
}

async function reserveBatch(plans, deps, exec) {
  const bindings = []
  try {
    // Keep reservation order deterministic even if two items name one lane.
    for (const { item, target } of plans) bindings.push(await laneBindingFor(target, item, deps, exec))
    return bindings
  } catch (error) {
    await rollbackBindings(bindings)
    throw error
  }
}

async function spawnBackgroundBatch(items, deps, exec) {
  if (!deps.jobs) throw new Error('delegate: background jobs are unavailable in this composition')
  const plans = await resolveBatch(items, deps, exec)
  const bindings = await reserveBatch(plans, deps, exec)
  const jobs = []
  const admission = Promise.withResolvers()
  try {
    for (const [index, plan] of plans.entries()) jobs.push(spawnBackground(plan, bindings[index], deps, exec, admission.promise))
    admission.resolve(true)
    return { background: true, jobs }
  } catch (error) {
    // If the registry itself refuses a later job, none of the earlier starters
    // have begun execution. Collect and remove those never-returned job IDs.
    const owner = exec.agent.id
    const collected = jobs.map(async ({ job_id }) => {
      await deps.jobs.wait(job_id, 1000, owner)
      deps.jobs.remove(job_id, owner)
    })
    admission.resolve(false)
    await Promise.all([rollbackBindings(bindings), Promise.allSettled(collected)])
    throw error
  }
}

function spawnBackground({ item, target, prompt: blocks }, binding, deps, exec, admission) {
  const prompt = withLaneContract(blocks, binding)
  const parent = exec.agent
  const parentSignal = exec.signal
  const label = laneLabel(target.label, binding)
  const jobId = deps.jobs.start({
    kind: 'subagent',
    label,
    owner: parent.id,
    run(handle) {
      const abort = new AbortController()
      const cancel = () => abort.abort()
      if (parentSignal?.aborted) cancel()
      else parentSignal?.addEventListener('abort', cancel, { once: true })
      const done = (async () => {
        if (!await admission) return { status: 'killed', detail: 'batch admission failed' }
        /** @type {any} */
        let started
        try {
          started = await spawnBound(binding, () => spawnGuardedChild({ target, name: item.name, tasteTarget: tasteTargetOf(item), prompt, parent, signal: abort.signal, label, laneGuard: laneGuardOf(binding, deps, exec) }, oneShotLane(), deps), (child) => child.id)
          handle.updateProgress(`${label}: running`)
          const result = await withEscalation(started, item, target, deps, { agent: parent, signal: abort.signal }, binding)
          // The lane is checked BEFORE the job settles, so the built-in
          // settlement notice already carries the lane outcome and next step.
          const laneOutcome = await settleLane(binding, result.id, deps, parent)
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
      })().finally(() => parentSignal?.removeEventListener('abort', cancel))
      return { cancel, done }
    },
  })
  return { job_id: jobId, label }
}

/** Await one child, honoring the one-level ESCALATE contract. */
async function withEscalation(started, item, originalTarget, deps, exec, binding = null) {
  const first = await started.result
  const text = contentText(first.output)
  // Child output can request a planned retry, not select a new authority.
  const escalation = first.stopReason === 'completed' && item.category === 'deep' && !originalTarget.readOnly
    ? parseEscalation(text)
    : null
  if (escalation?.target !== 'deep-plus') {
    return { id: started.id, status: first.stopReason, text }
  }
  const escalatedItem = {
    ...item,
    category: escalation.target,
    prompt: `${item.prompt}\n\n<escalation_findings>\n${escalation.findings}\n</escalation_findings>`,
  }
  const target = await deps.resolveTarget(escalatedItem, parentRouteOf(exec))
  if (Boolean(target.readOnly) !== Boolean(originalTarget.readOnly)) {
    return { id: started.id, status: first.stopReason, text }
  }
  const prompt = withLaneContract(await buildPrompt(escalatedItem, deps), binding)
  // The replacement uses the same lane guard and a fresh runtime name.
  const respawned = await spawnGuardedChild({ target, tasteTarget: tasteTargetOf(escalatedItem), prompt, parent: exec.agent, signal: exec.signal, label: `${laneLabel(target.label, binding)} (escalated)`, laneGuard: laneGuardOf(binding, deps, exec) }, oneShotLane(), deps)
  try {
    await binding?.transfer?.(started.id, respawned.id)
  } catch (error) {
    await disposeChild(respawned)
    throw error
  }
  const second = await respawned.result
  return {
    id: respawned.id,
    status: second.stopReason,
    text: contentText(second.output),
    escalated: escalation.target,
  }
}

// Pure preflight awaits before registration, so also fence two in-flight
// assignments of the same group name on the same coordinator.
const startingGroups = new WeakMap()

async function spawnSupervisedGroup(groupName, items, deps, exec) {
  const coordinator = await deps.coordinatorFor(exec.agent)
  coordinator.assertGroupAvailable(groupName)
  const starting = startingGroups.get(coordinator) ?? new Set()
  if (starting.has(groupName)) throw new Error(`delegate: group "${groupName}" is already live and does not accept insertion`)
  startingGroups.set(coordinator, starting)
  starting.add(groupName)
  try {
    const plans = await resolveBatch(items, deps, exec)
    const bindings = await reserveBatch(plans, deps, exec)
    const spawned = []
    const lane = supervisedLane({ coordinator, groupName, members: spawned })
    const outcomes = await Promise.allSettled(plans.map(async ({ item, target, prompt }, index) => {
      const binding = bindings[index]
      const started = await spawnGuardedChild({
        target, name: item.name, tasteTarget: tasteTargetOf(item), parent: exec.agent, signal: exec.signal,
        prompt: withLaneContract(prompt, binding), label: laneLabel(target.label, binding), laneGuard: laneGuardOf(binding, deps, exec),
      }, lane, deps)
      await binding?.commit(started.childId)
      return { id: started.childId, name: target.label }
    }))
    const failure = outcomes.find((outcome) => outcome.status === 'rejected')
    if (failure) {
      await rollbackBindings(bindings)
      // Include members whose guard or commit threw after publication. Bookkeep
      // termination, then dispose the exact activation to stop even idle children.
      const reason = `Supervised spawn aborted: ${String(failure.reason?.message ?? failure.reason)}`
      await Promise.allSettled(spawned.map(async ({ id, started }) => {
        try {
          coordinator.terminate(id, reason)
        } catch {
          // The activation may have raced with interrupt. Dispose the exact
          // handle, then retry bookkeeping once against the settled child.
          await disposeChild(started)
          coordinator.terminate(id, reason)
          return
        }
        await disposeChild(started)
      }))
      if (spawned.length > 0) {
        try { coordinator.releaseGroup(groupName) } catch { /* Keep the original startup error. */ }
      }
      throw failure.reason
    }
    const members = outcomes.flatMap((outcome) => outcome.status === 'fulfilled' ? [outcome.value] : [])
    coordinator.sealGroup(groupName, members.map(({ id }) => id))
    return { supervised: true, group: groupName, members }
  } finally {
    starting.delete(groupName)
  }
}

/** Preserve mixed lane dispatch order, grouping continuables by effective lane. */
async function spawnLaneBoundContinuables(items, deps, exec) {
  const byLane = new Map()
  for (const item of items) {
    const lane = worktreeOf(item)
    if (!lane || item.mode !== 'continuable') continue
    if (!byLane.has(lane)) byLane.set(lane, [])
    byLane.get(lane).push(item)
  }
  const results = []
  const children = []
  const groups = []
  for (const item of items) {
    const lane = worktreeOf(item)
    if (item.mode !== 'continuable') {
      results.push(await spawnForeground(item, deps, exec))
    } else if (!lane) {
      children.push(await spawnContinuable(item, deps, exec))
    } else if (byLane.has(lane)) {
      const { group, members } = await spawnSupervisedGroup(`${IMPLICIT_GROUP_PREFIX}${lane}`, byLane.get(lane), deps, exec)
      groups.push({ lane, group, members })
      byLane.delete(lane)
    }
  }
  return {
    supervised: true,
    implicit: true,
    ...(groups.length === 1 ? groups[0] : { groups }),
    ...(children.length > 0 ? { continuable: true, children } : {}),
    ...(results.length > 0 ? { background: false, results } : {}),
  }
}

const worktreeOf = (item) => typeof item.worktree === 'string' && item.worktree.length > 0 ? item.worktree : null

/**
 * Reserve the lane a delegation names (or enforce Worktree mode when it names
 * none). Returns null for an unbound delegation.
 * @returns {Promise<any>}
 */
async function laneBindingFor(target, item, deps, exec) {
  const laneId = worktreeOf(item)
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
    throw Object.assign(new Error(`delegate: ${error?.message ?? error}${next}`, { cause: error }), { code: error?.code, next: error?.next })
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
    await rollbackBindings([binding])
    throw error
  }
  try {
    await binding?.commit(idOf(started))
  } catch (error) {
    await disposeChild(started)
    await rollbackBindings([binding])
    throw error
  }
  return started
}

async function disposeChild(started) {
  try {
    // A child torn down before its result is consumed has no other awaiter.
    started.result?.catch?.(() => {})
    await started.dispose?.()
  } catch {
    // Keep the original spawn/binding failure as the caller-facing error.
  }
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
    if (value.implicit) {
      const groupText = (value.groups ?? [value]).map(({ lane, group, members }) =>
        `Lane-bound continuable worker(s) started as the implicit supervised group "${group}" — each member is bound to lane ${lane}; the lane stays bound while a member is blocked (resume_agent continues it in place) and settles on the member's terminal report (the host then checks the lane):\n${renderMemberList(members)}`,
      ).join('\n\n')
      const sections = [`${groupText}\n\nEach member reports a terminal status (completed/blocked); each member's report reaches you in that member's settlement notice. Manage the members with resume_agent / terminate_agent / supervised_status.`]
      if (value.children) sections.push(renderContinuableChildren(value.children))
      if (value.results) sections.push(renderForegroundResults(value.results))
      return sections.join('\n\n---\n\n')
    }
    return `Supervised group "${value.group}" started with ${value.members.length} member(s); they now run as supervised continuable children:\n${renderMemberList(value.members)}\n\nEach member will report a terminal status (completed/blocked); each member's report reaches you in that member's settlement notice. A one-line group-settled signal arrives when every member settles.`
  }
  if (value.continuable) {
    const text = renderContinuableChildren(value.children)
    return value.results ? `${text}\n\n---\n\n${renderForegroundResults(value.results)}` : text
  }
  if (value.background) {
    const lines = value.jobs.map((job) => `- ${job.job_id}: ${job.label}`)
    return `Delegated in the background. Completion arrives as a compact notice; pull the report with job_output(job_id).\n${lines.join('\n')}`
  }
  return renderForegroundResults(value.results)
}

function renderMemberList(members) {
  return members.map((member) => `- ${member.name} (${member.id})`).join('\n')
}

function renderContinuableChildren(children) {
  const lines = children.map((child) => {
    const label = child.name && child.name !== child.label ? `${child.name} — ${child.label}` : child.label
    if (child.status === 'error') {
      const residual = child.childId ? ` (childId: ${child.childId}; published child is possibly residual and needs cleanup)` : ''
      return `- ${label} — error${residual}: ${child.text}`
    }
    return `- ${label} (${child.agent ? `agent: ${child.agent}, ` : ''}childId: ${child.childId})`
  })
  const started = children.filter((child) => child.status !== 'error')
  const failed = children.length - started.length
  const summary = failed > 0
    ? `Continuable batch: ${started.length} child(ren) started and ${failed} item(s) failed; each started child's result arrives in a built-in settlement notice (no jobs wrapper):`
    : `Started ${started.length} continuable child(ren); each result arrives in a built-in settlement notice (no jobs wrapper — the notice IS the report channel):`
  const footer = [failed > 0 ? 'Inspect every item above.' : '']
  const address = started.find((child) => child.agent)?.agent
  if (address) footer.push(`Use the displayed name directly: send_message({ agent: ${JSON.stringify(address)}, message }) or interrupt_agent({ agent: ${JSON.stringify(address)} }).`)
  if (started.some((child) => !child.agent)) footer.push('For children without a displayed agent name, find it with list_agents before sending a follow-up or interrupting.')
  return [summary, ...lines, ...(footer.some(Boolean) ? ['', footer.filter(Boolean).join(' ')] : [])].join('\n')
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
