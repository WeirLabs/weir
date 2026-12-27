// The delegate tool: category-routed and curated-agent delegation over the
// subagents spawn provider. Pure-object ToolDefinition (no defineTool import —
// @deepseek-ai packages do not resolve from a linked bundle).
import { parseEscalation } from './escalate.js'
import { continuableLane, oneShotLane, spawnGuardedChild, supervisedLane } from './spawn-adapter.js'
import { contentText } from '../shared/content-text.js'
import { BATCH_LIMIT, delegatePlan, IMPLICIT_GROUP_PREFIX, MODES } from './arguments.js'
import { assertCurrent, preflightTimeline, readExecution } from './timeline.js'

export const DELEGATE_TOOL_NAME = 'delegate'

export const DELEGATE_DESCRIPTION = `Delegate a self-contained assignment. Illustrative calls (replace the prompts and use available targets):
delegate({"category":"general-low","prompt":"TASK: Compute 37 × 24 + 11."})
delegate({"agent":"finder","prompt":"TASK: Locate the parser."})
delegate({"tasks":[{"category":"quick","prompt":"TASK: Check totals."},{"agent":"advisor","prompt":"TASK: Review the design."}]})

Omit unused fields. Use either prompt or tasks. Each effective item needs exactly one of category or agent. For category routing there is no default: a category name must always be supplied (see orchestrator:delegate-targets). Never combine model with category. Curated agents include finder (code search), scholar (research), advisor (architecture); they are read-only with a fail-closed bash whitelist. Children cannot delegate further.

Batch items inherit top-level options by field; non-blank values override matching defaults. Blank target, model, name, task_summary, group and worktree strings count as omitted, not as clearing defaults. To mix target kinds or bound and unbound work, omit those defaults and specify them per item.

Use 'one-shot' for a single delivery or large fan-out. 'continuable' immediately returns a childId and addressable agent name; the result arrives in a settlement notice. Only continuable children retain context for send_message follow-ups or interrupt_agent. Explicit mode never combines with group; neither group nor continuable accepts background jobs.

Supervised members report completed or blocked individually; one group-settled signal follows when all settle. Resume a blocked member with resume_agent and unblocking context, or terminate it with terminate_agent and delegate afresh if direction changes. A lane-bound continuable runs supervised in the implicit group 'lane:<laneId>', keeps its lane while blocked and settles it on terminal report. The host adds the lane contract, guards workdir/writes/branch and checks the lane on writer settlement. One writer per lane; writing categories require worktree in Worktree mode.

Ordinary foreground batches (including mixed modes) start items concurrently. One-shot results and continuable children each retain input-relative order. Resolution/start failures and one-shot settlement failures return status: 'error' without cancelling siblings; inspect every item. Only published children have ids; a failed continuable with an id is possibly residual and needs cleanup. Single-prompt failures still reject the whole call. Whole-batch preflight failures still spawn nothing. Supervised groups reserve lanes before starting members concurrently; background batches validate and reserve all lanes before starting jobs.

Start each prompt with TASK: <imperative>, then specify DELIVERABLE, SCOPE, VERIFY, and STOP WHEN. Include only what the child needs.`

/**
 * @typedef {object} DelegateDeps
 * @property {(target: { category?: string, agent?: string, model?: string }, parentRoute?: { provider?: string, model?: string }) => Promise<{
 *   persona: string, agentOptions?: object, toolFilter?: { allow?: string[], deny?: string[] },
 *   label: string, categoryName?: string, readOnly?: boolean }>} resolveTarget
 * @property {(skillName: string, plan: any) => Promise<string>} loadSkill
 * @property {object} subagents - ctx.subagents
 * @property {object | undefined} jobs - ctx.jobs when mounted
 * @property {(parentAgent: object) => object} coordinatorFor - supervised group coordinator for one parent agent
 * @property {object | undefined} agents - ctx.agents (live agent lookup by child id)
 * @property {() => any} [execution] - live task execution service; never inferred from the prompt
 * @property {() => any} [lanes] - live getter for the weirWorktreeLanes service (absent = no lane support)
 * @property {() => any} [tasteBroker] - live getter for the optional profile taste service
 * @property {() => Set<string> | undefined} [restrictableNames] - live resolver for the composition's restrictable tool names (ctx.tools.view); intersects CHILD_DENY_TOOLS at spawn because tools.restrict() rejects unknown deny names
 * @property {ReturnType<typeof import('./child-composition.js').createChildComposition>} composition
 * @property {(parent: any) => () => void} captureAuthority
 * @property {() => string} [reserveChildId] - child-id minter override (tests); defaults to crypto.randomUUID
 */

/**
 * Build the delegate tool definition.
 * @param {DelegateDeps} deps
 */
export function createDelegateTool(deps) {
  const options = {
    category: { type: 'string', description: 'Category route; exclude agent and model.' },
    agent: { type: 'string', description: 'Curated specialist; exclude category.' },
    model: { type: 'string', description: 'Agent-only model id override on its provider.' },
    run_in_background: { type: 'boolean', description: 'Default false. True returns job ids; pull reports with job_output after notification.' },
    load_skills: { type: 'array', items: { type: 'string' }, description: 'Non-blank skill names to prepend; [] clears inherited skills.' },
    name: { type: 'string', description: 'Stable child handle and label.' },
    task_summary: { type: 'string', description: 'One-line label when name is omitted.' },
    worktree: { type: 'string', description: 'Lane id from worktree_open; blank inherits.' },
    timeline: {
      type: 'object', additionalProperties: false, required: ['tree', 'tasks'],
      description: 'Bind requested, registered Timeline leaves; this does not grant automatic continuation. Respect pauses and directed limits. Omit for independent work only. Items inherit or replace the whole reference.',
      properties: { tree: { type: 'string' }, tasks: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' } } },
    },
    mode: { type: 'string', enum: MODES, description: 'Default one-shot waits; continuable returns immediately. Omit for group.' },
  }
  return {
    name: DELEGATE_TOOL_NAME,
    description: DELEGATE_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        ...options,
        prompt: { type: 'string', description: 'Non-blank single assignment. Omit for a batch; blank is ignored with populated tasks.' },
        tasks: {
          type: 'array', maxItems: BATCH_LIMIT,
          description: `Batch of 1-${BATCH_LIMIT} items. Omit for a single prompt; [] is ignored with a populated prompt.`,
          items: {
            type: 'object',
            properties: {
              ...options,
              prompt: { type: 'string', description: 'Non-blank assignment for this item.' },
              run_in_background: { type: 'boolean', description: 'Omit or match the top-level flag (default false).' },
            },
            required: ['prompt'],
          },
        },
        group: { type: 'string', description: `Call-only supervised group name. No later insertion. The ${IMPLICIT_GROUP_PREFIX} prefix is reserved.` },
      },
      required: [],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: renderDelegateResult(value) }],
    },
    async execute(args, exec) {
      // Depth guard: workers spawned by a preset child composition must not
      // delegate. Defense-in-depth: spawnGuardedChild already strips `delegate`
      // (and every other orchestrator-only tool) from each child's tool catalog
      // via CHILD_DENY_TOOLS, so a child never even SEES this tool; this check
      // stays as the second line for any path that bypasses the spawn adapter.
      const depth = exec.agent?.session?.header?.delegationDepth ?? 0
      if (depth >= 1) {
        throw new Error('delegate: delegation depth limit reached — category workers and curated agents cannot delegate')
      }

      const { batch, background, groupName, items } = delegatePlan(args)
      preflightTimeline(items, batch, deps, exec)
      if (!groupName && deps.execution) {
        const unbound = items.filter(item => !item.assignment && item.category === 'deep' && item.mode !== 'continuable')
        if (unbound.length) {
          const epoch = readExecution(deps.execution, 'autoFor', exec.agent)?.escalationEpoch
          for (const item of unbound) item.escalationEpoch = epoch
        }
      }

      const release = deps.timeline?.track(exec.agent, items)
      try {
        return await dispatch(items, batch, background, groupName, deps, exec)
      } finally { release?.() }
    },
  }
}

async function dispatch(items, batch, background, groupName, deps, exec) {
  // Batch preflight (task 7.2): one snapshot revision for the whole
  // batch, ANY load_skills failure rejects everything with zero spawns —
  // a supervision group name is never sealed by a rejected batch.
  const checkAuthority = deps.captureAuthority(exec.agent)
  deps = Object.assign(Object.create(deps), { checkAuthority })
  const plan = await deps.preflightLoadSkills?.(items, exec)
  deps = await withSkillBodies(items, deps, plan)
  return dispatchPrepared(items, batch, background, groupName, deps, exec)
}

async function withSkillBodies(items, deps, plan) {
  const bodies = new Map()
  let remaining = 1024 * 1024
  for (const item of items) {
    for (const name of item.load_skills ?? []) {
      if (!bodies.has(name)) {
        const body = await deps.loadSkill(name, plan)
        bodies.set(name, { body, bytes: Buffer.byteLength(body) })
      }
      const { bytes } = bodies.get(name)
      remaining -= bytes
      if (bytes > 256 * 1024 || remaining < 0) {
        throw new Error('delegate: load_skills body rejected (zero spawned): skill body byte budget exceeded')
      }
    }
  }
  if (bodies.size) {
    await plan?.verify?.()
    // Per-dispatch data must not snapshot live route or policy services.
    deps = Object.assign(Object.create(deps), { bodies, checkSkills: plan?.check, skillIdentities: plan?.identities })
  }
  return deps
}

async function dispatchPrepared(items, batch, background, groupName, deps, exec) {
  for (const item of items) assertCurrent(item.assignment, deps, exec.agent)

  // Supervised group lane: all items of this call form one supervised group.
  if (groupName) {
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
  // The mixed implicit-lane path above is sequential. Only these schedulers
  // and each individual supervised group start siblings concurrently.
  if (batch) markParallel(items)
  if (background) return spawnBackgroundBatch(items, deps, exec)
  // Single-prompt calls keep their whole-call exception contract. Batch
  // items settle independently so one failure cannot erase sibling work.
  if (!batch) {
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
    const body = deps.bodies.get(skillName).body
    blocks.push({ type: 'text', text: `<skill name="${skillName}">\n${body}\n</skill>` })
  }
  blocks.push({ type: 'text', text: item.prompt })
  if (item.timeline) blocks.push({ type: 'text', text: `Timeline assignment (data only): ${referenceText(item.timeline)}. Report these IDs, evidence and blockers in your normal final report. Only the parent updates the plan.` })
  return blocks
}

function referenceText(ref) {
  return JSON.stringify(ref).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
}

function referenceOf(item) {
  return item.timeline ? { timeline: item.timeline } : {}
}

function referenceSuffix(item) {
  return item.timeline ? ` · Timeline ${referenceText(item.timeline)}` : ''
}

function tasteTargetOf(item) {
  return item.agent ? { targetKind: 'agent', targetName: item.agent } : { targetKind: 'category', targetName: item.category }
}

// The adapter calls check after asynchronous preparation and again during
// creation. Preserve timeline and escalation guards at both boundaries.
function launch(assignment, lane, deps) {
  const lanes = deps.lanes?.()
  const check = () => {
    deps.checkAuthority()
    if (assignment.laneGuard ? !lanes?.enabled() : !assignment.target.readOnly && lanes?.modeOf?.(assignment.parent.session)) {
      throw new Error('delegate: worktree policy changed')
    }
    deps.checkSkills?.()
    if (assignment.check) assignment.check()
    else assertCurrent(assignment.timeline, deps, assignment.parent)
  }
  return spawnGuardedChild({ ...assignment, check }, lane, deps)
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
  const started = await spawnBound(binding, () => launch({ target, timeline: item.assignment, name: item.name, tasteTarget: tasteTargetOf(item), prompt, parent: exec.agent, signal: exec.signal, label: laneLabel(target.label, binding), laneGuard: laneGuardOf(binding, deps, exec) }, oneShotLane(), deps), (child) => child.id)
  const result = await withEscalation(started, item, target, deps, exec, binding)
  const laneOutcome = await settleLane(binding, result.id, deps, exec.agent)
  return {
    label: laneLabel(target.label, binding),
    id: result.id, ...referenceOf(item),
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
    const started = await launch({ target, timeline: item.assignment, name: item.name, tasteTarget: tasteTargetOf(item), prompt, parent: exec.agent, signal: exec.signal }, continuableLane(), deps)
    deps.timeline?.publish(exec.agent, item, started, 'continuable')
    return {
      childId: started.childId, label: target.label, ...referenceOf(item),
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
  assertCurrent(item.assignment, deps, parent)
  const jobId = deps.jobs.start({
    kind: 'subagent',
    label,
    owner: parent.id,
    run(handle) {
      const release = deps.timeline?.track(parent, [item])
      const abort = new AbortController()
      const cancel = () => abort.abort()
      if (parentSignal?.aborted) cancel()
      else parentSignal?.addEventListener('abort', cancel, { once: true })
      const done = (async () => {
        if (!await admission) return { status: 'killed', detail: 'batch admission failed' }
        /** @type {any} */
        let started
        try {
          started = await spawnBound(binding, () => launch({ target, timeline: item.assignment, name: item.name, tasteTarget: tasteTargetOf(item), prompt, parent, signal: abort.signal, label, laneGuard: laneGuardOf(binding, deps, exec) }, oneShotLane(), deps), (child) => child.id)
          handle.updateProgress(`${label}: running`)
          const result = await withEscalation(started, item, target, deps, { agent: parent, signal: abort.signal, jobId: handle.id }, binding)
          // The lane is checked BEFORE the job settles, so the built-in
          // settlement notice already carries the lane outcome and next step.
          const laneOutcome = await settleLane(binding, result.id, deps, parent)
          if (result.status !== 'completed') {
            return {
              status: result.status === 'aborted' || abort.signal.aborted ? 'killed' : 'failed',
              ...(item.timeline ? { result: result.text, detail: `child ended with status ${result.status}; use job_output` } : { detail: result.text || `child ended with status "${result.status}"` }),
            }
          }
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
      })().finally(() => {
        release?.()
        parentSignal?.removeEventListener('abort', cancel)
      })
      return { cancel, done }
    },
  })
  return { job_id: jobId, label, ...referenceOf(item) }
}

/** Await one child, honoring the one-level ESCALATE contract. */
async function withEscalation(started, item, originalTarget, deps, exec, binding = null) {
  const row = deps.timeline?.publish(exec.agent, item, started, 'one-shot', binding, exec.jobId)
  try {
    const result = await delivery(started, item, originalTarget, deps, exec, binding, row)
    if (row) row.status = result.status
    return result
  } catch (error) {
    if (row) row.status = 'error'
    throw error
  }
}

async function delivery(started, item, originalTarget, deps, exec, binding, row) {
  const first = await started.result
  const text = contentText(first.output)
  // Child output can request a planned retry, not select a new authority.
  const escalation = first.stopReason === 'completed' && item.category === 'deep' && !originalTarget.readOnly
    ? parseEscalation(text)
    : null
  if (escalation?.target !== 'deep-plus') {
    return { id: started.id, status: first.stopReason, text }
  }
  // Escalation is automatic, not a new explicit delegation. Do not revive a
  // paused tree through a missing reference, even when resolving the new route.
  const check = () => {
    assertCurrent(item.assignment, deps, exec.agent)
    if (item.assignment || !deps.execution) return
    const scope = readExecution(deps.execution, 'autoFor', exec.agent)
    if (item.escalationEpoch == null || scope?.escalationEpoch !== item.escalationEpoch) {
      throw Object.assign(new Error('Task scope unavailable for automatic escalation'), { code: 'TIMELINE_REVOKED' })
    }
  }
  try {
    check()
    return await escalate(check)
  } catch (error) {
    if (error?.code !== 'TIMELINE_REVOKED') throw error
    return { id: started.id, status: 'error', text: `${text}\nEscalation withheld: ${error.message}` }
  }

  async function escalate(check) {
    // This is a distinct attempt on the same mount. Never replay the first
    // prompt's load_skills prose: only the newly admitted intersection may
    // resolve skills. Preserve live getters and the original execution guard.
    let next = Object.assign(Object.create(deps), {
      checkAuthority: deps.captureAuthority(exec.agent), checkSkills: undefined,
    })
    const escalatedItem = {
      ...item,
      category: escalation.target,
      load_skills: [],
      prompt: `${item.prompt}\n\n<escalation_findings>\n${escalation.findings}\n</escalation_findings>`,
    }
    const target = await deps.resolveTarget(escalatedItem, parentRouteOf(exec))
    if (Boolean(target.readOnly) !== Boolean(originalTarget.readOnly)) {
      return { id: started.id, status: first.stopReason, text }
    }
    if (item.load_skills?.length && deps.skillIdentities) {
      check()
      next.checkAuthority()
      const plan = await next.preflightLoadSkills([item], exec, deps.skillIdentities)
      escalatedItem.load_skills = item.load_skills.filter(name => plan.identities.has(name))
      next = await withSkillBodies([escalatedItem], next, plan)
    }
    const prompt = withLaneContract(await buildPrompt(escalatedItem, next), binding)
    // The replacement uses the same lane guard and a fresh runtime name.
    const respawned = await launch({ target, previousChildId: started.id, previousRun: started, timeline: item.assignment,
      check, tasteTarget: tasteTargetOf(escalatedItem), prompt, parent: exec.agent, signal: exec.signal,
      label: `${laneLabel(target.label, binding)} (escalated)`, laneGuard: laneGuardOf(binding, deps, exec) }, oneShotLane(), next)
    try {
      await binding?.transfer?.(started.id, respawned.id)
    } catch (error) {
      await disposeChild(respawned)
      throw error
    }
    deps.timeline?.replace(exec.agent, row, respawned.id)
    const second = await respawned.result
    return {
      id: respawned.id,
      status: second.stopReason,
      text: contentText(second.output),
      escalated: escalation.target,
    }
  }
}

// Pure preflight awaits before registration, so also fence two in-flight
// assignments of the same group name on the same coordinator.
const startingGroups = new WeakMap()

function markParallel(items) {
  const cohort = Symbol('parallel dispatch')
  for (const item of items) if (item.assignment) item.assignment.cohort = cohort
}

async function spawnSupervisedGroup(groupName, items, deps, exec) {
  if (items.length > 1) markParallel(items)
  for (const item of items) assertCurrent(item.assignment, deps, exec.agent)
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
      const started = await launch({
        target, timeline: item.assignment, name: item.name, tasteTarget: tasteTargetOf(item), parent: exec.agent, signal: exec.signal,
        prompt: withLaneContract(prompt, binding), label: laneLabel(target.label, binding), laneGuard: laneGuardOf(binding, deps, exec),
      }, lane, deps)
      await binding?.commit(started.childId)
      return { id: started.childId, name: target.label, ...referenceOf(item) }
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
    for (const [index, member] of members.entries()) {
      const row = deps.timeline?.publish(exec.agent, plans[index].item, member, 'supervised', bindings[index])
      if (row) {
        row.group = groupName
        row.status = coordinator.memberOf(member.id).status
      }
    }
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
    try {
      if (item.mode !== 'continuable') {
        results.push(await spawnForeground(item, deps, exec))
      } else if (!lane) {
        children.push(await spawnContinuable(item, deps, exec))
      } else if (byLane.has(lane)) {
        const { group, members } = await spawnSupervisedGroup(`${IMPLICIT_GROUP_PREFIX}${lane}`, byLane.get(lane), deps, exec)
        groups.push({ lane, group, members })
        byLane.delete(lane)
      }
    } catch (error) {
      if (!items.some(task => task.assignment) || items.length === 1) throw error
      if (item.mode !== 'continuable') results.push(itemError(item, error, false))
      else if (!lane) children.push(itemError(item, error, true))
      else {
        for (const member of byLane.get(lane)) children.push(itemError(member, error, true))
        byLane.delete(lane)
      }
    }
  }
  if (!groups.length) return { continuable: true, children, ...(results.length ? { background: false, results } : {}) }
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
  assertCurrent(item.assignment, deps, exec.agent)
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
    const lines = value.jobs.map((job) => `- ${job.job_id}: ${job.label}${referenceSuffix(job)}`)
    return `Delegated in the background. Completion arrives as a compact notice; pull the report with job_output(job_id).\n${lines.join('\n')}`
  }
  return renderForegroundResults(value.results)
}

function renderMemberList(members) {
  return members.map((member) => `- ${member.name} (${member.id})${referenceSuffix(member)}`).join('\n')
}

function renderContinuableChildren(children) {
  const lines = children.map((child) => {
    const label = child.name && child.name !== child.label ? `${child.name} — ${child.label}` : child.label
    if (child.status === 'error') {
      const residual = child.childId ? ` (childId: ${child.childId}; published child is possibly residual and needs cleanup)` : ''
      return `- ${label} — error${residual}: ${child.text}`
    }
    return `- ${label} (${child.agent ? `agent: ${child.agent}, ` : ''}childId: ${child.childId})${referenceSuffix(child)}`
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
      return `## ${result.label}${escalation} — ${result.status}${referenceSuffix(result)}\n\n${result.text}${lane}`
    })
    .join('\n\n---\n\n')
}
