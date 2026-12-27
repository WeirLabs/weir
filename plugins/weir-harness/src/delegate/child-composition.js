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
 * @property {string} [childId]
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
 * @param {ReturnType<typeof import('./child-replay-store.js').createChildReplayStore>} [deps.replayStore]
 * @param {(agent: any) => string | undefined} [deps.presetOf] - host-recorded composition when the header is untagged
 * @param {Record<string, any>} [deps.agents] - configured agent registry
 * @param {Record<string, any>} [deps.categories] - configured category registry
 * @param {string} [deps.shellName] - supported platform shell
 * @param {(parentId: string, message: string) => void} [deps.notifyRefusal] - report to the parent when DSH masks the creation error
 * @returns {{ beginSpawn: (composition: SpawnComposition & { session?: { id?: string, header?: { cwd?: string } } | null }) => { outcome: () => { ok: boolean, error?: Error }, forget: () => void }, dispose: () => void }}
 */
export function createChildComposition({ ctx, audit, logger, restrictableNames, onSpawn, readTasteSlice, robash, lanes, replayStore, presetOf, notifyRefusal, authorizeReplay, agents = CURATED_AGENTS, categories = DEFAULT_CATEGORIES, shellName = readOnlyShellName(process.platform) }) {
  /** @type {Map<string, SpawnComposition & { session: object | null, applied: boolean, error?: Error }>} */
  const pending = new Map()
  let disposed = false
  const retired = new WeakSet()
  const attachShell = (agent, lists) => attachReadOnlyBashGuard(agent, lists, () => !disposed && !retired.has(agent))

  /**
   * Reserve one composition and write its cold-safe spawn fact. Called
   * synchronously BEFORE startActivation: the child's creation window runs
   * inside that call, so the entry is always present when the listener fires.
   * @param {SpawnComposition & { session?: { id?: string, header?: { cwd?: string } } | null }} composition
   */
  function beginSpawn(composition) {
    const shell = composition.toolFilter?.allow?.find(name => name === 'bash' || name === 'pwsh')
    if (composition.readOnly && shell && !composition.shellGuard?.[shell]) {
      throw new Error('delegate: missing read-only shell guard')
    }
    const entry = {
      session: composition.session ?? null,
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
    pending.set(entry.childId, entry)
    // Audit mirrors the fact to <cwd>/.weir/audit.jsonl (cold-safe replay) and
    // emits it in-process. Never throws.
    const fact = {
      childId: entry.childId,
      lane: entry.lane,
      label: entry.label,
      persona: composition.persona ?? '',
      // The private snapshot is durable before this fact is written. Only its ID
      // is mirrored into the workspace audit channel, never its taste prose.
      ...(composition.tasteSlice ? { tasteSliceId: entry.childId } : {}),
      ...(entry.toolFilter ? { toolFilter: entry.toolFilter } : {}),
      ...(composition.readOnly !== undefined ? { readOnly: composition.readOnly } : {}),
      ...(composition.worktree ? { worktree: { laneId: composition.worktree.laneId, readOnly: composition.worktree.readOnly } } : {}),
    }
    try {
      replayStore?.save(entry.childId, entry.session?.header?.cwd, {
        // Never put commands in the workspace audit. Only the original
        // platform's tables can bound a restored shell; no live references.
        ...(composition.readOnly && shell ? { shellCeiling: entry.shellGuard[shell] } : {}),
        ...(composition.timeline ? { timeline: composition.timeline } : {}),
        ...fact, version: 1, parentId: entry.session?.id, target: composition.target, worktree: composition.worktree ?? null,
      })
    } catch (error) {
      // The pending in-process composition still controls fresh startup. A
      // child without a usable receipt will fail closed on cold resume.
      logger?.warn?.('weir-delegate: could not persist child permissions')
    }
    audit(entry.session, SPAWN_FACT_TYPE, fact)
    // Live consumers (the supervision catalog cross-check) see the same fact
    // without re-reading the file.
    try {
      onSpawn?.({ session: entry.session, childId: entry.childId, lane: entry.lane })
    } catch {
      // a live sink failure must never break the spawn
    }
    return {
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

  /** Restore before the serial creation announcement can admit input. */
  function replay(agent, header, signal) {
    const preset = header.agentPreset ?? presetOf?.(agent)
    if (preset !== undefined && preset !== 'weir' && preset !== 'weir-creative') return
    const knownWeir = preset === 'weir' || preset === 'weir-creative'
    try {
      const receipt = replayStore?.read(agent.id, header.cwd)
      if (!knownWeir && receipt === undefined) return
      if (!validReceipt(receipt, agent.id, header.parentSession, { agents, categories, shellName })) {
        throw new Error('trusted evidence does not establish the original role and lane restrictions')
      }
      // A receipt limits a replay, but cannot establish a live execution epoch.
      const authorize = () => {
        if (!receipt.timeline) return
        if (!authorizeReplay) throw new Error('Timeline execution cannot be confirmed')
        authorizeReplay(agent, receipt)
      }
      authorize()
      const shellGranted = receipt.readOnly && receipt.toolFilter.allow.includes(shellName) &&
        receipt.shellCeiling && robash?.()?.enabled === true
      if (shellGranted) attachShell(agent, { [shellName]: receipt.shellCeiling, current: robash })
      // An older receipt without a launch ceiling proves no shell authority.
      const toolFilter = receipt.readOnly && !shellGranted
        ? { allow: receipt.toolFilter.allow.filter((name) => name !== 'bash' && name !== 'pwsh') }
        : receipt.toolFilter
      // Keep the existing synchronous lane restriction window. Optional
      // private text must never delay or substitute for this admission floor.
      if (receipt.worktree || receipt.readOnly) apply(agent, { toolFilter })
      const restoreComposition = () => {
        if (!receipt.worktree && !receipt.readOnly) apply(agent, { toolFilter })
        const persona = slice => {
          authorize()
          apply(agent, { persona: withTasteSlice(receipt.persona, slice) })
        }
        if (receipt.tasteSliceId !== agent.id) return persona('')
        let slice
        try { slice = readTasteSlice?.(agent.id) } catch { return persona('') }
        return Promise.resolve(slice).then(persona, () => persona(''))
      }
      if (!receipt.worktree && !receipt.readOnly) {
        // The receipt is not evidence of absence. In particular, supervised
        // children can be either lane-bound or ordinary writers.
        return Promise.resolve(lanes?.()?.writerBindingOf?.(agent.session, agent.id)).then((binding) => {
          if (binding === 'bound') throw new Error('no-lane receipt conflicts with an authoritative lane binding')
          if (binding !== 'unbound') throw new Error('could not verify the absence of an authoritative lane binding')
          authorize()
          return restoreComposition()
        }).catch((error) => { throw refused(agent.id, header.parentSession, error) })
      }
      if (receipt.worktree) {
        const { laneId, lanePath, readOnly, scope } = receipt.worktree
        const service = lanes?.()
        const parent = ctx.get?.('agents')?.get(receipt.parentId)
        return Promise.resolve(service?.guardSpecOf(agent.session, laneId, {
          readOnly, childId: agent.id, cwd: header.cwd,
        })).then(async (spec) => {
          if (!spec || spec.lanePath !== lanePath || spec.readOnly !== readOnly || JSON.stringify(spec.scope) !== JSON.stringify(scope)) {
            throw new Error(`lane ${laneId}: no matching live guard spec for this child`)
          }
          authorize()
          attachLaneGuard(agent, spec)
          const isCurrent = () => {
            authorize()
            return !disposed && !retired.has(agent) && ctx.get('agents')?.get(receipt.childId) === agent &&
              agent.session.header === header && lanes() === service
          }
          if (!readOnly && !await service.claimChildBinding(agent.session, spec, agent.id, header.parentSession, { parent, signal, isCurrent })) {
            throw new Error(`lane ${laneId}: the writer binding could not be claimed by this host`)
          }
          authorize()
          return restoreComposition()
        }).catch((error) => { throw refused(agent.id, header.parentSession, error) })
      }
      return restoreComposition()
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
      pending.delete(childId)
      try {
        if (entry.shellGuard) attachShell(agent, { ...entry.shellGuard, current: robash ?? entry.shellGuard.current })
        if (entry.laneGuard) attachLaneGuard(agent, entry.laneGuard)
        apply(agent, entry)
        entry.authorizeStart?.(agent)
        entry.applied = true
      } catch (error) {
        entry.error = compositionError(childId, error)
        throw entry.error
      }
      return
    }
    if (payload.source === 'resume' || payload.source === 'compact') return replay(agent, header, payload.signal)
  }

  const offDisposed = ctx.on('agent/disposed', ({ agent }) => { if (agent) retired.add(agent) })
  const off = ctx.on('agent/created', onAgentCreated)

  return {
    beginSpawn,
    dispose: () => {
      disposed = true
      pending.clear()
      off?.()
      offDisposed?.()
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
  if (!role || receipt.readOnly !== (target.kind === 'agent' || Boolean(role.readOnly))) return false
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
