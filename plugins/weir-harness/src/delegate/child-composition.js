// Child composition shim: the creation-window replacement for the
// request-level `persona`/`toolFilter` fields DSH 0.2.1 removed from
// `subagents.startActivation`. The delegate module reserves the childId before
// spawning, registers the composition here, and the `agent/created` listener
// applies it inside the child's creation window — before the subagent runtime
// delivers the initial prompt (startLocal → materialize → agents.create →
// setup → announce → submitMaterialized, verified against 0.2.1).
//
// Timing is race-free by construction and fail-closed: a fresh spawn waits for
// the recorded verdict and tears the child down when the composition did not
// land, so no child ever runs with the orchestrator-tool deny list missing.
//
// Cold resume: the applied sections/restrictions are runtime state of one
// agent incarnation, so a host restart loses them. Every spawn therefore also
// mirrors a `delegate/spawn` fact to the workspace audit. Authorization and
// composition replay use the host-owned receipt, not that editable mirror.
import { replayAdmission } from './child-admission-replay.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { delegationSelectionFor } from '../capabilities/lifecycle-admission.js'
import { AUDIT_TYPES, AUDIT_SUBTYPES } from '../shared/audit.js'
import { childToolFilter } from '../shared/child-scope.js'
import { invalidReference } from './timeline.js'
import { ChildResumeError } from './child-resume-error.js'
import { isAbsolute } from 'node:path'
import { CURATED_AGENTS, READONLY_BLACKBOARD_TOOLS, READONLY_TOOLS, supportedReadOnlyTools } from './agents.js'
import { DEFAULT_CATEGORIES } from './categories.js'
import { readOnlyShellName } from './settings-overlay.js'
import { validTable } from './whitelist-contract.js'
import { attachReadOnlyBashGuard } from './robash-guard.js'
import { attachLaneGuard } from '../worktree/guard.js'

/** DSH wraps a creation rejection in NOT_RESUMABLE; only unwrap our own verdict. */
export function childResumeRefusal(error) {
  const seen = new Set()
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = cause.cause) {
    if (cause instanceof ChildResumeError) return cause
    seen.add(cause)
  }
}

/**
 * The spawn-fact audit type AS PASSED TO the audit sink: UNPREFIXED, because
 * createAudit prepends `weir/` itself (see src/shared/audit.js). Mirrors the
 * AUDIT_TYPES/AUDIT_SUBTYPES registry; passing a pre-prefixed value here is
 * what produced `weir/weir/delegate/spawn` records in the wild.
 */
export const SPAWN_FACT_TYPE = `${AUDIT_TYPES.delegate}/${AUDIT_SUBTYPES.delegate[0]}`

/**
 * The spawn-fact type AS STORED in the audit channel (JSONL record + cordis
 * event name): the sink's single `weir/` prefix is part of the record, so every
 * comparison against a stored `record.type` must use THIS constant.
 */
export const SPAWN_FACT_RECORD_TYPE = `weir/${SPAWN_FACT_TYPE}`

/** Deployment persona prefix section (dsh-system-prompt / dsh-persona contract). */
const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'
const PERSONA_PREFIX_ORDER = 'DEPLOYMENT_PERSONA_PREFIX'

/**
 * @typedef {object} SpawnComposition
 * @property {string} childId
 * @property {{tree: string, tasks: string[]}} [timeline]
 * @property {(agent: any) => void} [authorizeStart]
 * @property {string} [lane] - one of 'one-shot' | 'continuable' | 'supervised'
 * @property {string} [label]
 * @property {string} persona - full persona text applied as the child's prefix section
 * @property {string} [tasteSlice] - private spawn-time text, never included in audit data
 * @property {{ allow?: string[], deny?: string[] }} [toolFilter] - requested child tool filter
 * @property {boolean} [readOnly]
 * @property {{ kind: 'agent' | 'category', name: string }} [target] - stable profile target, not a display label
 * @property {Parameters<typeof attachReadOnlyBashGuard>[1]} [shellGuard] - launch ceiling; only the platform lists go to the private receipt
 * @property {import('../worktree/guard.js').LaneGuardSpec} [laneGuard] - live guard only; never serialized
 * @property {{ laneId: string, readOnly: boolean, lanePath: string, scope: string[] | null }} [worktree]
 */

/**
 * Mount the composition listener on one plugin ctx.
 * @param {object} deps
 * @param {any} deps.ctx - plugin context (on / tools)
 * @param {(session: object | null, type: string, data?: unknown) => void} deps.audit - createAudit sink
 * @param {{ warn?: (message: string) => void }} [deps.logger]
 * @param {() => Set<string> | undefined} [deps.restrictableNames] - fallback composition view
 * @param {(fact: { session?: object | null, childId: string, lane?: string }) => void} [deps.onSpawn] - live spawn-fact sink (supervision catalog cross-check)
 * @param {(childId: string) => string | Promise<string> | undefined} [deps.readTasteSlice] - device-local cold replay reader
 * @param {ReturnType<typeof import('./settings-overlay.js').createSettingsOverlay>['robashNow']} [deps.robash]
 * @param {() => (Pick<ReturnType<typeof import('../worktree/lanes.js').createLaneService>, 'guardSpecOf' | 'writerBindingOf'> & { claimChildBinding(session: any, guard: any, childId: string, ownerId: string, attempt: { parent: any, signal: AbortSignal, isCurrent(): boolean }): Promise<boolean> }) | undefined} [deps.lanes]
 * @param {ReturnType<typeof import('./child-replay-io.js').createChildReplayIO>} deps.replayIO
 * @param {(agent: any) => string | undefined} [deps.presetOf] - host-recorded composition when the header is untagged
 * @param {Record<string, any>} [deps.agents] - configured agent registry
 * @param {Record<string, any>} [deps.categories] - configured category registry
 * @param {string} [deps.shellName] - supported platform shell
 * @param {(parentId: string, message: string) => void} [deps.notifyRefusal] - report to the parent when DSH masks the creation error
 * @param {Function} deps.checkOwner
 * @param {{agents: Record<string, any>, categories: Record<string, any>, shellName: string}} [deps.policy]
 * @param {Function} [deps.authorizeReplay]
 */
export function createChildComposition({ ctx, audit, restrictableNames, onSpawn, readTasteSlice, robash, lanes, replayIO, checkOwner, presetOf, notifyRefusal, authorizeReplay, agents = CURATED_AGENTS, categories = DEFAULT_CATEGORIES, shellName = readOnlyShellName(process.platform), policy = { agents, categories, shellName } }) {
  /** @type {Map<string, SpawnComposition & { parent: any, session: any, agent?: any, check: Function, publish: Function, role: string, applied: boolean, error?: Error }>} */
  const pending = new Map()
  const launching = new AsyncLocalStorage()
  // Only successfully admitted, returned handles can be an escalation source.
  const launches = new WeakMap()
  // A registered agent may still be in an earlier creation listener. Bind
  // later live contacts to the restrictions actually installed on this object.
  const applied = new WeakMap()
  let disposed = false
  const retired = new WeakSet()
  const attachShell = (agent, lists) => attachReadOnlyBashGuard(agent, lists, () => !disposed && !retired.has(agent))

  /**
   * Only a confirmed private record can enter the synchronous creation window.
   * @param {SpawnComposition & { parent: any, signal?: AbortSignal, until?: number, check: Function, previousChildId?: string, previousRun?: object }} composition
   */
  async function beginSpawn(composition) {
    const { parent, signal, childId } = composition
    const session = parent.session, cwd = session.header.cwd, parentId = session.id
    const until = composition.until ?? performance.now() + 5000
    const owner = delegationSelectionFor(ctx, parent)
    const previous = composition.previousChildId
    const prior = launches.get(composition.previousRun)
    const check = () => {
      signal?.throwIfAborted()
      composition.check()
      checkOwner(parent)
      if (previous && (!prior || prior.parent !== parent || prior.session !== session || prior.cwd !== cwd ||
          prior.lifecycle !== owner.lifecycle || prior.provider !== owner.provider || prior.candidate.sessionId !== previous ||
          !validReceipt(prior.receipt, previous, parentId, policy) || prior.role !== JSON.stringify(prior.receipt) ||
          receipt.target?.kind !== 'category' || receipt.target.name !== 'deep-plus' || receipt.readOnly || receipt.lane !== 'one-shot')) {
        throw new Error('delegate: invalid escalation source')
      }
      if (performance.now() >= until || disposed || retired.has(parent) || parent.session !== session || session.id !== parentId || session.header.cwd !== cwd) {
        throw new Error('delegate: receipt owner unavailable')
      }
      if (!validReceipt(receipt, childId, parentId, policy)) throw new Error('delegate: invalid child receipt')
      return true
    }
    const shell = composition.toolFilter?.allow?.find(name => name === 'bash' || name === 'pwsh')
    if (composition.readOnly && shell && !composition.shellGuard?.[shell]) {
      throw new Error('delegate: missing read-only shell guard')
    }
    const entry = {
      session, parent, check,
      childId: composition.childId,
      lane: composition.lane ?? 'one-shot',
      label: composition.label ?? '',
      persona: withTasteSlice(composition.persona ?? '', composition.tasteSlice),
      toolFilter: composition.toolFilter,
      shellGuard: composition.shellGuard,
      laneGuard: composition.laneGuard,
      authorizeStart: composition.authorizeStart,
      applied: false,
      error: undefined,
    }
    // Audit mirrors the fact to <cwd>/.weir/audit.jsonl (cold-safe replay) and
    // emits it in-process. Never throws.
    const fact = {
      childId: entry.childId,
      lane: entry.lane,
      label: entry.label,
      // The private snapshot is durable before this fact is written. Only its ID
      // is mirrored into the workspace audit channel, never its taste prose.
      ...(composition.tasteSlice ? { tasteSliceId: entry.childId } : {}),
      ...(composition.readOnly !== undefined ? { readOnly: composition.readOnly } : {}),
      ...(composition.worktree ? { worktree: { laneId: composition.worktree.laneId, readOnly: composition.worktree.readOnly } } : {}),
    }
    const receipt = {
      ...(composition.readOnly && shell ? { shellCeiling: entry.shellGuard[shell] } : {}),
      ...(composition.timeline ? { timeline: composition.timeline } : {}),
      ...fact, version: 1, parentId, target: composition.target, worktree: composition.worktree ?? null,
      persona: composition.persona, toolFilter: entry.toolFilter,
    }
    check()
    const options = { signal, isCurrent: check, get timeoutMs() { return Math.max(1, Math.floor(until - performance.now())) } }
    if (previous) {
      const source = await replayIO.read(previous, cwd, options)
      check()
      const old = source.value
      if (source.ok !== true || JSON.stringify(old) !== prior.role || !validReceipt(old, previous, parentId, policy) || old.lane !== 'one-shot' || old.readOnly ||
          old.target.kind !== 'category' || old.target.name !== 'deep' ||
          JSON.stringify(old.timeline) !== JSON.stringify(receipt.timeline) ||
          JSON.stringify(old.worktree) !== JSON.stringify(receipt.worktree)) throw new Error('delegate: invalid escalation receipt')
    }
    const attempt = await owner.prepareInherited(childId, { signal, until,
      ...(previous ? { previousChildId: previous, expectedPrevious: prior.candidate } : {}) }, check)
    check()
    const saved = await replayIO.save(childId, cwd, receipt, options)
    check()
    if (saved.ok !== true || !validReceipt(saved.value, childId, parentId, policy) ||
        JSON.stringify(saved.value) !== JSON.stringify(receipt) || pending.has(childId)) {
      throw new Error('delegate: private child receipt not confirmed; delegate afresh')
    }
    if (previous) {
      const original = await replayIO.read(previous, cwd, options)
      check()
      if (!original.ok || JSON.stringify(original.value) !== prior.role) throw new Error('delegate: changed escalation receipt')
    }
    // Independent units: the receipt write may have waited behind another
    // launch. Re-read both inheritance bounds, never assume atomicity.
    await attempt.confirm()
    check()
    entry.toolFilter = saved.value.toolFilter
    entry.role = JSON.stringify(saved.value)
    const confirmed = candidate => check() && pending.get(childId) === entry && candidate === attempt.candidate &&
      candidate.sessionId === childId && candidate.parent.sessionId === parentId && candidate.parent.revision === owner.snapshot.revision &&
      candidate.revision === 1 && Boolean(candidate.digest) && candidate.previous?.sessionId === previous &&
      (!previous || candidate.previous.revision === prior.candidate.revision && candidate.previous.digest === prior.candidate.digest) &&
      JSON.stringify(receipt) === entry.role && JSON.stringify(saved.value) === entry.role
    let published = false
    entry.publish = () => {
      if (published || !entry.applied || pending.get(childId) !== entry) return
      published = true
      audit(entry.session, SPAWN_FACT_TYPE, fact)
      try { onSpawn?.({ session: entry.session, childId, lane: entry.lane }) } catch { /* observational */ }
    }
    pending.set(childId, entry)
    return {
      async activate(start) {
        const window = { entry }
        try {
          const handle = await attempt.activate(attempt.candidate, confirmed, () => launching.run(window, start))
          entry.publish()
          if (handle && entry.applied && handle.id === childId && receipt.target?.name === 'deep') {
            launches.set(handle, { parent, session, cwd, lifecycle: owner.lifecycle, provider: owner.provider,
              receipt: saved.value, role: entry.role, candidate: attempt.candidate })
          }
          return handle
        } finally { window.entry = undefined }
      },
      outcome: () => (entry.applied
        ? { ok: true }
        : {
            ok: false,
            error: entry.error ?? new Error(`child "${entry.childId}": the composition was not applied inside the creation window`),
          }),
      forget: () => {
        if (pending.get(entry.childId) === entry) pending.delete(entry.childId)
      },
    }
  }

  /** Apply a composition to one live child agent (throws on any failure). */
  function apply(agent, composition) {
    const systemPrompt = agent?.ctx?.systemPrompt
    const tools = agent?.ctx?.tools
    if (typeof composition.persona === 'string' && composition.persona.length > 0) {
      if (typeof systemPrompt?.section !== 'function') {
        throw new Error('the child agent exposes no systemPrompt service')
      }
      // Same section name the deployment/preset persona uses, so the child's
      // own layer shadows it instead of duplicating a prompt paragraph.
      systemPrompt.section({
        name: PERSONA_PREFIX_SECTION,
        order: systemPrompt.getSectionOrder(PERSONA_PREFIX_ORDER),
        text: composition.persona,
      })
    }
    const filter = composition.toolFilter
    if (!filter) return
    if (typeof tools?.restrict !== 'function') {
      // An allow filter with no restriction channel would silently widen the
      // child surface; the deny list is the safety floor. Fail closed.
      throw new Error('the child agent exposes no tools service')
    }
    // tools.restrict() rejects unknown deny/allow names, so the deny list is
    // merged against the CHILD scope's restrictable set (the composition's own
    // view is only a fallback). childToolFilter keeps the existing merge
    // semantics: allow-list filters pass through, every other filter gets
    // CHILD_DENY_TOOLS intersected in, so the orchestrator-tool deny never
    // degrades with the requested filter. The final deny list is then
    // intersected with that same child set: a name the child scope never
    // registered needs no deny (it is absent either way) and naming it would
    // make restrict() throw.
    const known = restrictableNamesOf(agent) ?? restrictableNames?.()
    const merged = childToolFilter(filter, known)
    const deny = Array.isArray(merged.deny) && known ? merged.deny.filter((name) => known.has(name)) : merged.deny
    const allow = Array.isArray(merged.allow) && known
      ? merged.allow.filter((name) => known.has(name))
      : merged.allow
    if (allow === undefined && !deny?.length) return
    tools.restrict({ ...(allow !== undefined ? { allow } : {}), ...(deny?.length ? { deny } : {}) })
  }

  /** Resolve the child scope's inherited/restrictable tool names (undefined when unavailable). */
  function restrictableNamesOf(agent) {
    try {
      const tools = agent?.ctx?.tools
      const view = tools?.view?.(agent)
      if (view?.restrictableNames instanceof Set) return view.restrictableNames
      if (typeof tools?.getAll === 'function') {
        const names = new Set()
        // Unscoped view carries global registrations; parent scope (when nested
        // inside a preset) carries preset-layer registrations inherited by child.
        for (const def of tools.getAll(undefined) ?? []) if (def?.name) names.add(def.name)
        for (const def of tools.getAll(agent) ?? []) if (def?.name) names.add(def.name)
        return names
      }
    } catch {
      // view()/getAll() failures fall back to the composition view
    }
    return undefined
  }

  const admission = replayAdmission({ ctx, lanes, checkOwner, retired, readTasteSlice,
    valid: (record, id, owner) => !disposed && validReceipt(record, id, owner, policy) })

  // No creation-time cold fallback. The host has already touched history here.
  function replay(agent, header, signal) {
    const preset = header.agentPreset ?? presetOf?.(agent)
    if (preset !== undefined && preset !== 'weir' && preset !== 'weir-creative') return
    const parent = ctx.get('agents')?.get(header.parentSession)
    const { cwd, parentSession } = header
    const attempt = admission.attempt()
    try {
      const current = () => {
        signal?.throwIfAborted()
        checkOwner(parent)
        if (disposed || retired.has(agent) || retired.has(parent) || ctx.get('agents').get(agent.id) !== agent ||
            agent.session.header !== header || header.cwd !== cwd || header.parentSession !== parentSession) throw new Error('stale replay')
        return true
      }
      if (!attempt) throw new Error('No trusted evidence for this delivery')
      attempt.accept(agent)
      const receipt = attempt.receipt
      const authorize = () => {
        current()
        attempt.check()
        if (!validReceipt(receipt, agent.id, parentSession, policy)) throw new Error('trusted evidence does not establish the original role and lane restrictions')
        if (receipt.timeline) {
          if (!authorizeReplay) throw new Error('Timeline execution cannot be confirmed')
          authorizeReplay(agent, receipt)
        }
      }
      authorize()
      const shellGranted = receipt.readOnly && receipt.toolFilter.allow.includes(shellName) &&
        receipt.shellCeiling && robash?.()?.enabled === true
      if (shellGranted) attachShell(agent, { [shellName]: receipt.shellCeiling, current: robash })
      // An older receipt without a launch ceiling proves no shell authority.
      const toolFilter = receipt.readOnly && !shellGranted
        ? { allow: receipt.toolFilter.allow.filter((name) => name !== 'bash' && name !== 'pwsh') }
        : receipt.toolFilter
      if (attempt.spec) attachLaneGuard(agent, attempt.spec)
      apply(agent, { toolFilter, persona: withTasteSlice(receipt.persona, attempt.slice) })
      authorize()
      applied.set(agent, { parent, session: agent.session, role: JSON.stringify(receipt) })
    } catch (error) {
      throw refused(agent.id, header.parentSession, error)
    }
  }

  function refused(childId, parentId, cause) {
    const error = new ChildResumeError(childId, cause)
    // The stock send_message/browser path masks creation errors. Inject a
    // note into the already-live parent without waking or altering the child.
    try { notifyRefusal?.(parentId, error.message) } catch { /* Keep the refusal. */ }
    return error
  }

  /**
   * `agent/created` listener. A failure on the fresh-spawn path is thrown so
   * the spawn call itself rejects (the runtime disposes the unpublished child
   * after a rejected creation announcement); the recorded verdict lets the
   * spawn's own fail-closed branch also catch a listener that never ran.
   */
  function onAgentCreated(payload) {
    const agent = payload?.agent
    const header = agent?.session?.header
    if (!header) return
    if ((header.delegationDepth ?? 0) < 1) return
    const childId = agent.id
    const entry = pending.get(childId)
    if (entry) {
      const window = launching.getStore()
      if (window?.entry !== entry) throw new Error('delegate: stale child reservation')
      window.entry = undefined
      try {
        entry.check()
        if (header.parentSession !== entry.session.id || header.delegationDepth !== 1 || payload.source === 'resume' || payload.source === 'compact') {
          throw new Error('unexpected child owner or activation')
        }
        if (entry.shellGuard) attachShell(agent, { ...entry.shellGuard, current: robash ?? entry.shellGuard.current })
        if (entry.laneGuard) attachLaneGuard(agent, entry.laneGuard)
        apply(agent, entry)
        entry.authorizeStart?.(agent)
        entry.check()
        entry.applied = true
        applied.set(agent, { parent: entry.parent, session: agent.session, role: entry.role })
        entry.agent = agent
      } catch (error) {
        entry.error = compositionError(childId, error)
        throw entry.error
      }
      return
    }
    if (payload.source === 'resume' || payload.source === 'compact') return replay(agent, header, payload.signal)
  }

  // Inbox insertion is the first Host delivery fact, after all creation
  // listeners but before turn/start. Some hosts only return a handle.
  const offInput = ctx.on('agent/inbox/inserted', ({ agent }) => {
    const entry = pending.get(agent?.id)
    if (entry && entry.agent === agent) entry.publish()
  })
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => { if (agent) retired.add(agent) })
  const off = ctx.on('agent/created', onAgentCreated)

  return {
    beginSpawn,
    async prepareResume(parent, receipt, signal, validate, options = {}) {
      const live = ctx.get('agents').get(receipt.childId)
      if (live) {
        const original = applied.get(live)
        if (original?.parent !== parent || original.session !== live.session || original.role !== JSON.stringify(receipt)) {
          throw new ChildResumeError(receipt.childId, new Error('Live child role unverified'))
        }
      }
      return admission.prepareResume(parent, receipt, signal, validate, { ...options, async confirm(cancelled, until) {
        const read = await replayIO.read(receipt.childId, parent.session.header.cwd, {
          signal: cancelled, timeoutMs: Math.max(1, Math.floor(until - performance.now())),
        })
        if (!read.ok || JSON.stringify(read.value) !== JSON.stringify(receipt)) throw new Error('Child receipt changed')
        await options.confirm?.()
      } })
    },
    dispose: () => {
      disposed = true
      pending.clear()
      off?.()
      offDisposed?.()
      offInput?.()
    },
  }
}

export function validReceipt(receipt, childId, parentId, { agents, categories, shellName }) {
  if (receipt?.version !== 1 || receipt.childId !== childId || !parentId || receipt.parentId !== parentId ||
      typeof receipt.readOnly !== 'boolean' || typeof receipt.persona !== 'string' ||
      !['one-shot', 'continuable', 'supervised'].includes(receipt.lane)) return false
  if (receipt.timeline !== undefined && invalidReference(receipt.timeline) !== null) return false
  const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0)
  const filter = receipt.toolFilter
  if (receipt.readOnly ? !strings(filter?.allow) || filter.deny !== undefined
    : filter?.allow !== undefined || !strings(filter?.deny)) return false
  const target = receipt.target
  const registry = target?.kind === 'agent' ? agents : target?.kind === 'category' ? categories : null
  if (typeof target?.name !== 'string' || !registry || !Object.hasOwn(registry, target.name)) return false
  const role = registry[target.name]
  if (!role || role.disabled || receipt.readOnly !== (target.kind === 'agent' || Boolean(role.readOnly))) return false
  if (receipt.readOnly) {
    const allowed = target.kind === 'agent' ? supportedReadOnlyTools(role.tools) : READONLY_TOOLS
    if (!filter.allow.every(name => name === shellName || allowed.includes(name))) return false
  }
  const cap = receipt.shellCeiling
  if (cap !== undefined && (!receipt.readOnly || !filter.allow.includes(shellName) ||
    !['allow', 'deny', 'gitAllow'].every(key => validTable(cap?.[key], 3 * 4096)))) return false
  const lane = receipt.worktree
  return lane === null || (receipt.lane !== 'continuable' && typeof lane?.laneId === 'string' && lane.laneId.length > 0 &&
    typeof lane.lanePath === 'string' && isAbsolute(lane.lanePath) && lane.readOnly === receipt.readOnly &&
    (lane.scope === null || strings(lane.scope)))
}

function withTasteSlice(persona, slice) {
  return slice ? `${persona}\n\n${slice}` : persona
}

/** Wrap one composition failure with the delegate-facing cause. */
function compositionError(childId, error) {
  const wrapped = new Error(`delegate: failed to apply the child composition for "${childId}" — ${String(error?.message ?? error)}`)
  wrapped.cause = error
  return wrapped
}
