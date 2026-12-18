// Weir delegate plugin: category registry + curated agents + the delegate
// tool. Plain ESM, ctx-only. Composition root: all policy lives in the sibling
// modules (settings-overlay / target-resolver / supervision-tools /
// supervision-mount); apply() only constructs and wires them. The terminal-
// evidence cold readers live in src/shared/terminal-evidence.js (shared with
// the worktree plugin).
import { AsyncLocalStorage } from 'node:async_hooks'
import { CURATED_AGENTS } from './agents.js'
import { DEFAULT_CATEGORIES } from './categories.js'
import { createSettingsOverlay } from './settings-overlay.js'
import { createTargetResolver } from './target-resolver.js'
import { createStatusTool } from './status-tool.js'
import { createSkillConsumerView } from '../capabilities/consumer-view.js'
import { skillSelectionFor } from '../capabilities/skill-selection-plugin.js'
import { createResumeTool, createTerminateTool } from './supervision-tools.js'
import { listDirectChildren, mountSupervision } from './supervision-mount.js'
import { createAudit } from '../shared/audit.js'
import { FALLBACK_TABLES } from './whitelist-defaults.js'
import { createTimelineEvidence } from './timeline-evidence.js'
import { createDelegateTool } from './tool.js'
import { attachWorktreeModeGuard } from './worktree-mode.js'
import { DOCTRINE_SECTION_ORDER } from '../core/doctrine.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { ChildResumeError } from './child-resume-error.js'
import { createChildComposition, validReceipt } from './child-composition.js'
import { createChildReplayStore } from './child-replay-store.js'
import { userTextMessage } from '../shared/user-message.js'
import { registerStatusProbe } from '../status/bridge.js'
import {
  DELEGATE_TARGETS_SECTION_NAME,
  DELEGATE_TARGETS_SECTION_ORDER_OFFSET,
  DELEGATE_TARGETS_VARIABLE_NAME,
  renderDelegateTargetsSection,
} from './targets.js'

const name = 'weir-delegate'
const inject = ['tools', 'subagents', 'llm', 'skills', 'systemPrompt']

// readOnlyShellName moved to settings-overlay.js; re-exported in place so
// existing imports keep working (test/delegate.test.js is the canary) — same
// precedent as tool.js re-exporting supervisedToolFilter.
export { readOnlyShellName } from './settings-overlay.js'

function restrictableToolNames(tools) {
  const view = tools?.view?.(undefined)
  if (view?.restrictableNames instanceof Set) return view.restrictableNames
  if (typeof tools?.getAll === 'function') {
    const names = new Set()
    for (const def of tools.getAll(undefined) ?? []) if (def?.name) names.add(def.name)
    if (names.size > 0) return names
  }
  return undefined
}

const apply = (ctx, config = {}) => {
  const audit = createAudit(ctx)
  // Live settings overlay (absent service = no-op). Sections are re-resolved at
  // every consumption point by the overlay module: the service recomputes on
  // each get() and broadcasts on commit, so reading late is what makes an
  // online edit take effect in this same process (no app restart). See
  // docs/features/category-delegation.md — "volatile config, 在线编辑即刻生效".
  const settings = ctx.get?.('weirSettings')
  const overlay = createSettingsOverlay({
    settings,
    config,
    logger: ctx.logger,
    platform: process.platform,
    fallbackTables: FALLBACK_TABLES,
  })
  // Worktree lanes (optional preset service, same realm): read live so a
  // gate flip or a late mount is seen by the next delegation.
  const lanes = () => ctx.get?.('weirWorktreeLanes')
  const tasteBroker = () => ctx.get?.('weirTasteBroker')
  const agents = { ...CURATED_AGENTS, ...(config.agents ?? {}) }
  const receiptPolicy = { agents, categories: { ...DEFAULT_CATEGORIES, ...(config.categories ?? {}) }, shellName: overlay.shellName }
  const replayStore = createChildReplayStore(ctx.get?.('profileContext'))
  const scopeFor = agent => ctx.get?.('weirTaskExecution')?.scopeFor(agent)
  const timeline = createTimelineEvidence(ctx, scopeFor, (parent, id) => {
    if (!ctx.get?.('profileContext')) return
    try {
      const receipt = replayStore.read(id, parent.session.header?.cwd)
      if (receipt?.timeline && !validReceipt(receipt, id, parent.id, receiptPolicy)) throw new Error('Invalid Timeline replay receipt')
      return receipt
    } catch {
      throw new ChildResumeError(id, new Error('cannot verify the original assignment'))
    }
  })
  const mount = mountSupervision({
    timeline,
    ctx,
    audit,
    settings,
    supervisionNow: overlay.supervisionNow,
    onChildSettled: (childId, parent) => lanes()?.childSettled(childId, parent?.session),
    onColdTerminal: (child, parent, stillCold, onProven) => {
      const receipt = replayStore.read(child.id, parent.session.header?.cwd)
      if (validReceipt(receipt, child.id, parent.id, receiptPolicy) && receipt.lane === 'supervised' && receipt.worktree && !receipt.readOnly) {
        return lanes()?.recoverChildBinding(child.id, parent.session, receipt.worktree, child.status, stillCold, onProven)
      }
    },
  })
  const { coordinatorFor } = mount
  const offScope = timeline.observe(mount)
  // Delivery companion in the existing delegation realm. The mount checks
  // the exact live parent, not just a reusable session id.
  ctx.reflect?.provide?.('weirSupervisionEvidence', {
    childStatusFor: mount.childStatusFor,
    tasksFor: timeline.tasksFor,
    tasksUpdated: timeline.tasksUpdated,
    landRequested: timeline.landRequested,
  })

  // Standing delegation-target guidance: the tool's usage contract plus the
  // live list of ENABLED targets, so the model knows how to call `delegate`
  // before its first attempt instead of learning the rules from a failure.
  // The section text is static; the list rides a prompt variable whose
  // provider DSH calls at EVERY prompt assembly (design D1). A settings commit
  // therefore changes what the model sees without re-registering the section
  // and without restarting the app — the same volatile contract the rest of
  // the overlay follows.
  // Static bare variable reference (same pattern as the doctrine section):
  // a function-valued section text proved fragile in this runtime, so the
  // child suppression rides the variable provider DSH calls at EVERY prompt
  // assembly (design D1). A settings commit therefore changes what the model
  // sees without re-registering the section and without restarting the app —
  // the same volatile contract the rest of the overlay follows. Main agents
  // render intro + live list byte-identically; a delegated child renders ''.
  ctx.systemPrompt.section({
    name: DELEGATE_TARGETS_SECTION_NAME,
    order: DOCTRINE_SECTION_ORDER + DELEGATE_TARGETS_SECTION_ORDER_OFFSET,
    text: `{{${DELEGATE_TARGETS_VARIABLE_NAME}}}`,
  })
  const delegationCeilingFor = agent => ctx.get?.('weirModes')?.delegationCeilingFor(agent) ?? 'allow'
  ctx.systemPrompt.variable(DELEGATE_TARGETS_VARIABLE_NAME, context => {
    const ceiling = delegationCeilingFor(context?.agent)
    if (isDelegatedChild(context) || ceiling === 'deny') return ''
    const categories = overlay.categoriesNow()
    return renderDelegateTargetsSection({
      categories: ceiling === 'readonly-only' ? Object.fromEntries(Object.entries(categories).filter(([, target]) => target.readOnly === true)) : categories,
      agents: overlay.agentsNow(),
    })
  })
  const targetResolver = createTargetResolver({
    agents,
    userCategories: config.categories,
    overlay,
    llm: ctx.llm,
    delegationCeilingFor,
    onAdaptersUpdated: (fn) => ctx.on('llm/adapters-updated', fn),
  })

  // Apply the reserved composition before initial delivery; on cold resume,
  // restore restrictions from the separate host-owned spawn receipt.
  // JobView has no child id. Carry the exact job handle through the async
  // starter rather than trying to match labels (which need not be unique).
  const jobScope = new AsyncLocalStorage()
  const jobs = ctx.get('jobs')
  const delegateJobs = jobs && {
    start: spec => jobs.start({ ...spec, run: handle => jobScope.run(handle.id, () => spec.run(handle)) }),
    wait: (...args) => jobs.wait(...args),
    remove: (...args) => jobs.remove(...args),
  }
  const composition = createChildComposition({
    ctx,
    audit,
    robash: overlay.robashNow,
    lanes,
    ...receiptPolicy,
    replayStore,
    authorizeReplay: timeline.authorizeReplay,
    presetOf: (agent) => ctx.get?.('agentPresets')?.presetForSession?.(agent.session) ?? undefined,
    notifyRefusal: (parentId, message) => {
      const parent = ctx.get?.('agents')?.get?.(parentId)
      parent?.inject?.(userTextMessage(message, 'weir-supervision'))
    },
    logger: ctx.logger,
    restrictableNames: () => restrictableToolNames(ctx.tools),
    // Feed the supervision catalog cross-check the same durable fact without a
    // file re-read (spawn-fact lane decides orphan resurrection).
    onSpawn: fact => mount.noteSpawnFact({ ...fact, jobId: jobScope.getStore() }),
    readTasteSlice: (childId) => tasteBroker()?.loadChildSlice(childId),
  })

  ctx.tools.register(
    createDelegateTool({
      resolveTarget(item, route, parent) {
        if (item.worktree && ctx.get?.('weirModes')?.worktreeEnabledFor?.(parent) === false) {
          throw new Error('delegate: current mode does not allow worktree bindings')
        }
        return targetResolver.resolveTarget(item, route, parent)
      },
      loadSkill,
    preflightLoadSkills,
      subagents: ctx.subagents,
      agents: ctx.get('agents'),
      jobs: delegateJobs,
      coordinatorFor,
      scopeFor, timeline,
      lanes,
      tasteBroker,
      // Live resolver (read per spawn): the composition's restrictable tool
      // names, so the child deny list names only tools this composition
      // actually registers (tools.restrict() rejects unknown deny names).
      restrictableNames: () => restrictableToolNames(ctx.tools),
      composition,
    }),
  )

  // Worktree mode on main agents: writes refused, shell read-only (the same
  // whitelist as read-only children), evaluated per call from the session's
  // projected mode.
  const offModeGuard = attachWorktreeModeGuard(ctx, { lanes, robash: overlay.robashNow })

  // Main-agent supervision tools (delegation depth 0 only).
  ctx.tools.register(createResumeTool({ coordinatorFor }))
  ctx.tools.register(createTerminateTool({ coordinatorFor }))

  ctx.tools.register(
    createStatusTool({
      coordinatorFor,
      listDirectChildren: (parentId) => listDirectChildren(ctx.subagents, parentId),
    }),
  )

  async function loadSkill(skillName) {
    const skill = await ctx.skills.get(skillName)
    if (!skill) throw new Error(`delegate: unknown_skill "${skillName}" in load_skills`)
    return skill.content
  }

  // Task 7.1/7.2: the delegate side of the unified consumer view. load_skills
  // are preflighted as ONE batch against the preset-layer selection view
  // (parent session, model purpose) — any failure rejects the entire batch
  // with zero spawns, before any group record or child exists.
  const selection = skillSelectionFor(ctx)
  const consumerView = selection?.provider ? createSkillConsumerView({ provider: selection.provider }) : null
  async function preflightLoadSkills(items, exec) {
    const names = [...new Set(items.flatMap(item => item.load_skills ?? []))]
    if (names.length === 0 || !consumerView) return
    const options = { cwd: exec.agent?.session?.header?.cwd, scope: { session: { id: exec.agent?.id } } }
    const verdicts = await consumerView.conclusions(options, names, 'model')
    const failures = [...verdicts.values()].filter(verdict => !verdict.invocable)
    if (failures.length > 0) {
      throw new Error(`delegate: load_skills preflight rejected the whole batch (zero spawned): ${failures.map(failure => `"${failure.name}" ${failure.reason}`).join(', ')}`)
    }
  }

  const offStatusProbe = registerStatusProbe('delegate', mount.statusFor)
  return () => {
    offStatusProbe()
    offModeGuard()
    mount.dispose()
    if (typeof offScope === 'function') offScope()
    timeline.dispose()
    composition.dispose()
  }
}

export { name, inject, apply }
