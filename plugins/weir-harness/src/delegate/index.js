// Weir delegate plugin: category registry + curated agents + the delegate
// tool. Plain ESM, ctx-only. Composition root: all policy lives in the sibling
// modules (settings-overlay / target-resolver / supervision-tools /
// supervision-mount); apply() only constructs and wires them. The terminal-
// evidence cold readers live in src/shared/terminal-evidence.js (shared with
// the worktree plugin).
import { AsyncLocalStorage } from 'node:async_hooks'
import { CURATED_AGENTS } from './agents.js'
import { createSettingsOverlay } from './settings-overlay.js'
import { createTargetResolver } from './target-resolver.js'
import { createStatusTool } from './status-tool.js'
import { createSkillConsumerView } from '../capabilities/consumer-view.js'
import { delegationSelectionFor } from '../capabilities/lifecycle-admission.js'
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
import { interceptMessages, presetFor } from './child-contact.js'
import { createChildComposition, validReceipt } from './child-composition.js'
import { createChildReplayIO } from './child-replay-io.js'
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
  const receiptPolicy = { get agents() { return overlay.agentsNow() }, get categories() { return overlay.categoriesNow() }, shellName: overlay.shellName }
  const { home, name } = ctx.get('profileContext') ?? {}
  const replayIO = createChildReplayIO({ home, name })
  const execution = () => ctx.get?.('weirTaskExecution')
  let closed = false
  function checkOwner(parent) {
    const profile = ctx.get('profileContext')
    if (closed || !home || !name || profile?.home !== home || profile.name !== name || !parent?.id ||
        parent.session.id !== parent.id || ctx.get('agents')?.get(parent.id) !== parent) {
      throw new Error('delegate: private receipt owner unavailable')
    }
  }
  // A pending write cannot outlive this exact selection or switch to a
  // different retained revision. This is not inherited-snapshot admission.
  function captureAuthority(parent) {
    checkOwner(parent)
    const { lifecycle, snapshot, provider } = delegationSelectionFor(ctx, parent)
    const session = parent.session, cwd = session.header.cwd
    const service = lanes()
    const identity = value => value?.[Symbol.for('cordis.original')] ?? value
    return () => {
      checkOwner(parent)
      const now = delegationSelectionFor(ctx, parent)
      if (!service || identity(lanes()) !== identity(service) || parent.session !== session || session.header.cwd !== cwd ||
          now.lifecycle !== lifecycle || now.snapshot !== snapshot || now.provider !== provider) {
        throw new Error('delegate: launch authority changed')
      }
    }
  }
  async function receiptFor(parent, id, options) {
    const session = parent.session, cwd = session.header.cwd
    const isCurrent = () => {
      checkOwner(parent)
      return parent.session === session && session.header.cwd === cwd && (!options?.isCurrent || options.isCurrent() === true)
    }
    const result = await replayIO.read(id, cwd, { ...options, isCurrent })
    if (result.ok !== true || !isCurrent() || !validReceipt(result.value, id, parent.id, receiptPolicy) ||
        result.value.lane !== (options?.lane ?? 'supervised')) {
      throw new ChildResumeError(id, new Error('cannot verify the original assignment'))
    }
    return result.value
  }
  function captureContactAuthority(parent) {
    const current = captureAuthority(parent)
    const identity = value => value?.[Symbol.for('cordis.original')] ?? value
    const keys = ['weirWorktreeLanes', 'weirTaskExecution', 'weirSupervisionEvidence']
    const preset = presetFor(ctx, parent)
    const pinned = keys.map(key => identity(ctx.get(key)))
    const retained = keys.map(key => identity(ctx.get('agentPresets').serviceFor(parent, key)))
    // A host-mounted delegation group owns its services locally. A retained
    // preset group must also resolve all three through the same parent.
    const scoped = retained.some(Boolean)
    return () => {
      current()
      if (presetFor(ctx, parent) !== preset || pinned[2] !== evidence || keys.some((key, i) => !pinned[i] ||
          identity(ctx.get(key)) !== pinned[i] || scoped && pinned[i] !== retained[i] ||
          identity(ctx.get('agentPresets').serviceFor(parent, key)) !== retained[i])) throw new Error('Child contact mount changed')
    }
  }
  const timeline = createTimelineEvidence(ctx, execution, receiptFor, (...args) => composition.prepareResume(...args), captureContactAuthority)
  const mount = mountSupervision({
    contact,
    timeline,
    ctx,
    audit,
    settings,
    supervisionNow: overlay.supervisionNow,
    onChildSettled: (childId, parent, current) => lanes()?.childSettled(childId, parent.session, {
      supervised: () => current() && ctx.get?.('agents')?.get?.(parent.id) === parent && lanes()?.enabled() === true,
    }),
    onColdTerminal: async (child, parent, stillCold, onProven, options) => {
      const receipt = await receiptFor(parent, child.id, { ...options, isCurrent: stillCold })
      if (stillCold() && receipt.worktree && !receipt.readOnly) {
        return lanes()?.recoverChildBinding(child.id, parent.session, receipt.worktree, child.status, stillCold, onProven)
      }
    },
  })
  const { coordinatorFor } = mount
  const offScope = timeline.observe(mount)
  // Delivery companion in the existing delegation realm. The mount checks
  // the exact live parent, not just a reusable session id.
  const evidence = {
    notifyChild(parent, id, signal, send) {
      const preset = presetFor(ctx, parent)
      if (preset && preset !== 'weir' && preset !== 'weir-creative') return send()
      return contact(parent, id, signal, send)
    },
    childStatusFor: mount.childStatusFor,
    tasksFor: timeline.tasksFor,
    tasksUpdating: timeline.tasksUpdating,
    landRequested: timeline.landRequested,
  }
  ctx.reflect?.provide?.('weirSupervisionEvidence', evidence)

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
  ctx.systemPrompt.variable(DELEGATE_TARGETS_VARIABLE_NAME, context => {
    if (isDelegatedChild(context)) return ''
    return renderDelegateTargetsSection({
      categories: overlay.categoriesNow(),
      agents: overlay.agentsNow(),
    })
  })
  const targetResolver = createTargetResolver({
    agents,
    userCategories: config.categories,
    overlay,
    llm: ctx.llm,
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
    policy: receiptPolicy, replayIO, checkOwner,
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

  // Reject concurrent cold wakeups rather than queueing an old intent for a
  // different incarnation. A live message never opens a creation window.
  const waking = new Set()
  async function contact(parent, id, signal, send, options) {
    if (waking.has(id) || waking.size >= 32) throw new ChildResumeError(id, new Error('Child delivery pending'))
    const cold = !ctx.get('agents').get(id)
    if (cold) waking.add(id)
    try { return await deliverContact(parent, id, signal, send, options) }
    catch (error) {
      if (options?.automatic && error instanceof ChildResumeError && !signal?.aborted && !closed && ctx.get('agents').get(parent.id) === parent) {
        try { Promise.resolve(parent.inject?.(userTextMessage(error.message, 'weir-supervision'))).catch(() => {}) } catch { /* Preserve refusal. */ }
      }
      throw error
    }
    finally { if (cold) waking.delete(id) }
  }
  async function deliverContact(parent, id, signal, send, options = {}) {
    const lane = options.automatic ? 'supervised' : 'continuable'
    const until = options.until ?? performance.now() + 5000
    let prepared
    try {
      const current = captureContactAuthority(parent)
      const original = ctx.get('agents').get(id)
      const preset = presetFor(ctx, parent)
      let receipt, delivering = false
      const check = () => {
        signal?.throwIfAborted()
        current()
        options.check?.()
        if (presetFor(ctx, parent) !== preset || !delivering && ctx.get('agents').get(id) !== original ||
            mount.childStatusFor(parent, id) !== (options.automatic ? 'running' : undefined)) throw new Error('Child channel unavailable')
        if (receipt) timeline.checkContact(parent, receipt)
        return true
      }
      check()
      receipt = await receiptFor(parent, id, { signal, lane, isCurrent: check, timeoutMs: Math.max(1, Math.floor(until - performance.now())) })
      check()
      prepared = await composition.prepareResume(parent, receipt, signal, check, { purpose: 'message', confirm: options.confirm, until })
      prepared.check()
      delivering = true
    } catch (error) {
      throw error instanceof ChildResumeError ? error : new ChildResumeError(id, new Error('Cannot verify child channel'))
    }
    return prepared.deliver(send)
  }
  const offMessages = interceptMessages(ctx, contact)

  ctx.tools.register(
    createDelegateTool({
      captureAuthority,
      resolveTarget: targetResolver.resolveTarget,
      loadSkill: (name, plan) => plan.read(name),
      preflightLoadSkills(items, exec, original) {
        if (!items.some(item => item.load_skills?.length)) return
        const { provider } = delegationSelectionFor(ctx, exec.agent)
        return createSkillConsumerView({ provider }).preflightLoadSkills(items, exec, original)
      },
      subagents: ctx.subagents,
      agents: ctx.get('agents'),
      jobs: delegateJobs,
      coordinatorFor,
      execution, timeline,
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

  const offStatusProbe = registerStatusProbe('delegate', mount.statusFor)
  return () => {
    closed = true
    offMessages?.()
    const closing = replayIO.close()
    offStatusProbe()
    offModeGuard()
    mount.dispose()
    if (typeof offScope === 'function') offScope()
    timeline.dispose()
    composition.dispose()
    return closing
  }
}

export { name, inject, apply }
