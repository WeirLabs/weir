import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { createSkillIdentity, skillIdentityKey } from './skill-identity.js'
import { openCapabilityStore } from './store/store.js'
import { discoverSkillInventory, resolveSkillRoots } from './skill-inventory.js'
import { createSkillScanPathRegistry } from './skill-scan-path-registry.js'
import { createSkillSelectionProvider } from './skill-selection-provider.js'
import { assertBuiltinSkillMigration } from './skill-builtin-migration.js'
import { createOfficeAdapter, DOCUMENT_TOOL_NAMES, officeDelivery, officeDenials } from './skill-office-adapter.js'
import { createPresetInvalidation, emitPresetSelected } from './preset-invalidation.js'
import { createLifecycleSnapshots } from './lifecycle-snapshot.js'
import { lifecycleFeedRegistry } from './lifecycle-feed.js'
import { classifySelectionFailure } from './selection-status.js'
import { usesBuiltinBaseline, resolveInitialSelection, baselineSkillIdentities, bindDefaultSkillNames } from './initial-selection.js'
import { partitionUnresolvedSkills, hostBundleSkillRoots } from './skill-applicability.js'
import { workspaceKeyOf, createPresetVerbs } from './preset-library.js'
import { createDefaultsVerbs } from './defaults-transaction.js'
import { buildPresetsPayload, buildDefaultGetPayload } from './read-payloads.js'
import { packPresetPackage, createPackageVerbs } from './preset-package.js'
import { createApplyEngine } from './apply-engine.js'
import { createSessionDrainAdapter } from './mcp-drain.js'
import { createSelectionNotifier } from './selection-notify.js'
import { createMcpRegistry } from './mcp-registry.js'
import { createMcpOperations } from './mcp-operations.js'
import { CONNECTOR_INCARNATION, collectOfficialMcpServers, isConnectorsModeActive, previewLegacyMcpMigration, executeLegacyMcpMigration,
  previewConnectorsMcpInstall, executeConnectorsMcpInstall } from './connectors-mcp.js'
import { createConnectorsMcpGate } from './connectors-mcp-gate.js'
import { mcpDiagnostic } from './mcp-diagnostics.js'
import { buildReceiptPayload, buildListPayload, buildConditionsPayload } from './read-payloads.js'
import { feedCapabilityReadBridge, captureCapabilityOwner, createCapabilityMutationService, sameMutationOwner } from './capability-remote.js'
import { createMcpInstallTool } from './mcp-install-tool.js'
import { skillSource } from './skill-source-probe.js'
import { createAudit } from '../shared/audit.js'
import { mountToolUsageObservability } from './tool-usage-observability.js'
import { limited } from '../process/deadline.js'

const mounted = new WeakMap()
/**
 * Legacy process-local slot for callers without a selection row context.
 * Multiple mounted revisions can coexist. Never use this for delegation.
 * This avoids a realm-visible service: an agent-scoped ctx.get of a
 * preset-provided service crosses realms and breaks agents.create (S11).
 */
let processFace = null
/** Manager/Badge access without providing a new preset service or realm. */
export const skillSelectionFor = ctx => mounted.get(ctx) ?? processFace

export { delegationSelectionFor } from './lifecycle-admission.js'

/**
 * Read-only selection adapter. Selection payload: { skills: SkillIdentity[] }.
 * machineId is an explicit persisted installation namespace supplied by config;
 * no guessed namespace, default grant or name-only fallback is permitted.
 * All environment and policy reads occur in list(), never during mounting.
 *
 * Cold-session rule (task 5.1, G2c EXECUTED): a call WITHOUT a live session
 * (the standing preset key: { cwd, scope } with no session id) gets an EMPTY
 * selection — never a guess from the cwd or from preset/workspace defaults,
 * because a cwd or preset key is only exact when every cold session of that
 * cwd happens to share one selection, which cannot be known here. Only a
 * live session scope reads its own accepted record, so two sessions of one
 * directory with different selections never affect each other.
 */
export function createSkillSelectionPlugin(dependencies = {}) {
  return (ctx, config = {}) => {
    let provider
    let inventory
    let error = null
    /** Task 6.5 initialization reports per session (manager surface). */
    let initialReports = new Map()
    let lifecycle = null
    let preparation
    const anchor = ctx.get?.('profileContext')?.installAnchor
    // Only the installation-backed adapter can issue delivery evidence.
    const delivery = anchor && !dependencies.office ? officeDelivery(ctx, agent => lifecycle?.snapshotFor?.(agent.session?.id, agent), agent => {
      if (agent) syncDocumentTools(agent)
      else for (const owner of docMasks.keys()) syncDocumentTools(owner)
    }) : undefined
    const isConnectorsMode = () => isConnectorsModeActive(ctx)
    async function resolveMcpInventory() {
      if (!isConnectorsMode()) return createMcpRegistry({ store: storeFor() }).read()
      const names = collectOfficialMcpServers(ctx).keys()
      const servers = Object.fromEntries([...names].map(identity => [identity, { identity, label: identity, incarnation: CONNECTOR_INCARNATION }]))
      return { kind: 'ok', servers, enabled: [], mcpMode: 'connectors' }
    }
    const scanPathRegistry = dependencies.skillScanPathRegistry ?? createSkillScanPathRegistry({
      store: openCapabilityStore({ profileContext: ctx.get?.('profileContext') }),
    })
    // Discovery and synchronous document policy share one installation namespace.
    const machineId = config.machineId ?? (() => {
      const profile = ctx.get?.('profileContext')
      if (typeof profile?.home !== 'string' || typeof profile?.name !== 'string') return undefined
      return createHash('sha256').update(`${profile.home}\0${profile.name}`).digest('hex').slice(0, 24)
    })()
    try {
      ctx.skills.registerProvider(control => {
        const readSelection = dependencies.readSelection ?? (async options => {
          const sessionId = options.scope?.session?.id
          // Fail closed empty for the standing key — an expected cold
          // condition, not a policy failure (no error state is raised).
          if (!sessionId) return []
          const header = options.scope.session.header ?? {}
          // A delegated child must pass the creation window. An old inherited
          // file alone never authorizes a call before that window.
          const child = header.delegationDepth > 0
          const snapshot = child ? lifecycle.snapshotFor(sessionId, options.scope) : await lifecycle.prepare(sessionId, preparation(options))
          if (snapshot?.state === 'ready') return snapshot.skills
          if (child || snapshot?.inherited) throw new Error('Inherited skill snapshot is unavailable')
          if (snapshot?.reason === 'defaults') throw new Error('Workspace default selection is unreadable')
          throw new Error(`Skill selection policy is ${snapshot?.reason ?? 'unreadable'}`)
        })
        const filesystem = dependencies.inventory ?? (async (options, previous, context) => {
          const profile = ctx.get('profileContext')
          const roots = await resolveSkillRoots({
            cwd: options.cwd,
            dshHome: config.dshHome ?? profile?.home,
            agentsHome: config.agentsHome ?? process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents'),
            customSkillDirs: config.customSkillDirs ?? [],
            bundledSkillDir: config.bundledSkillDir ?? process.env.DSH_BUNDLED_SKILL_DIR,
            weirBuiltinDir: config.weirBuiltinDir ?? fileURLToPath(new URL('../../skills/', import.meta.url)),
            skillScanPathRegistry: scanPathRegistry,
          }, context)
          const snapshot = await discoverSkillInventory({ roots, machineId, previous }, context)
          for (const observation of snapshot.roots) {
            if (!observation.stale) continue
            const { root } = observation
            snapshot.candidates.push({ status: 'unparsed', root, entryName: root.source, reason: 'unreadable' })
          }
          // First-run migration check (D-H 6): a non-equivalent builtin
          // discovery fails the enumeration closed with a visible reason.
          // A failed read is not evidence of a different builtin catalog.
          // Keep other rows visible but the whole snapshot non-authoritative.
          if (snapshot.roots.some(row => row.root.scope === 'weir-builtin' && !row.complete)) return snapshot
          return assertBuiltinSkillMigration(snapshot)
        })
        const office = dependencies.office ?? createOfficeAdapter(ctx.skills, machineId, anchor, delivery, control.signal)
        const contexts = new Map()
        inventory = async (options, previous, context = {}) => {
          const key = JSON.stringify([options.scope?.session?.id, options.cwd])
          const owner = context.owner ?? contexts.get(key) ?? { users: 0 }
          if (!context.owner) {
            if (!contexts.has(key) && contexts.size >= 32) throw new Error('Skill inventory busy')
            owner.users++
            contexts.set(key, owner)
          }
          const signals = [control.signal, context.signal].filter(Boolean)
          const budget = { owner, signal: AbortSignal.any(signals), until: context.until ?? performance.now() + 5000 }
          let local
          try {
            local = await filesystem(options, previous, budget)
          } finally { if (!context.owner && !--owner.users) contexts.delete(key) }
          control.signal?.throwIfAborted()
          context.signal?.throwIfAborted()
          // A management scan may be the first observer of a failed root.
          // Drop cached grants before joining these rows to the effective view.
          if (!previous && !context.providerRead && !local.complete) provider?.refreshSession(options.scope?.session?.id)
          let bundled
          try { bundled = await office(options, undefined, budget) }
          catch { bundled = { complete: false, candidates: [] } }
          if (!bundled.complete) {
            bundled.candidates = [{ status: 'unparsed', entryName: 'office', reason: 'unreadable', root: { scope: 'custom', source: 'dsh-office' } }]
            if (!context.providerRead) provider?.refreshSession(options.scope?.session?.id)
          }
          return { ...local, localComplete: local.complete, complete: local.complete && bundled.complete, candidates: [...local.candidates, ...bundled.candidates] }
        }
        initialReports = new Map()
        /**
         * Task 6.5 initialization priority for a root session without an
         * accepted record: a saved workspace default wins (explicit empty
         * included, unresolved refs reported); otherwise the builtin-Skills
         * baseline plus the managed MCP identities the composition enables.
         * Nothing is inferred from historical content, nothing is persisted.
         */
        const initialSelection = async (options, check, context) => {
          const store = openCapabilityStore({ profileContext: ctx.get('profileContext') })
          const workspaceKey = await workspaceKeyOf(options, context)
          check()
          let defaultsRecord = /** @type {any} */ ({ kind: 'absent', revision: 0 })
          if (typeof workspaceKey === 'string' && workspaceKey.length) {
            try {
              defaultsRecord = await store.read({ kind: 'defaults', workspaceKey })
            } catch (cause) {
              throw new Error('Workspace default selection is unreadable', { cause })
            }
          }
          let builtinIdentities = []
          let enabledMcpIdentities = []
          check()
          const registry = await resolveMcpInventory()
          check()
          if (registry.kind !== 'ok' && registry.kind !== 'absent') throw new Error(`MCP registry is ${registry.kind}`)
          const registryServers = registry.kind === 'ok' ? registry.servers : {}
          // Only a FULLY formed initial result may become a lifecycle snapshot:
          // a baseline or a name binding derived from an incomplete inventory is
          // a best-effort view, never an inheritable set (D2).
          let complete = true
          if (usesBuiltinBaseline(defaultsRecord)) {
            const snapshot = await inventory(options, undefined, context)
            // An optional Office failure cannot affect the builtin-only baseline.
            complete = snapshot.complete || (snapshot.localComplete && !(config.baselineScopes ?? []).includes('custom'))
            // Baseline scopes are row-configurable (default builtin-only);
            // the weir-creative preset adds 'custom' for its fused skills.
            builtinIdentities = baselineSkillIdentities(snapshot?.candidates, config.baselineScopes)
            enabledMcpIdentities = registry.kind === 'ok' ? registry.enabled : []
          }
          const resolved = resolveInitialSelection({ defaultsRecord, builtinIdentities, enabledMcpIdentities })
          for (const identity of resolved.selection.mcpServers) {
            if (!Object.hasOwn(registryServers, identity)) resolved.missing.push({ kind: 'mcp', ref: identity, reason: 'configured default is not registered' })
          }
          const registered = resolved.selection.mcpServers.filter(identity => Object.hasOwn(registryServers, identity))
          if (registry.mcpMode === 'connectors') resolved.selection.mcpServers = registered
          resolved.selection.mcpIncarnations = Object.fromEntries(registered.map(identity => [identity, registryServers[identity].incarnation ?? null]))
          // Workspace-default entries are reconciled against the live
          // inventory: name strings (the client draft's wire shape, written by
          // default-save from:'draft') bind by unique name, and identity-shaped
          // records (from:'applied') are checked for exact presence when the
          // inventory is COMPLETE. Unbindable or retired entries degrade to
          // reported missing, never failing the whole default; an incomplete
          // inventory proves nothing, so identity entries stay verbatim.
          if (resolved.source === 'workspace-default' && resolved.selection.skills.length > 0) {
            const snapshot = await inventory(options, undefined, context)
            complete = complete && snapshot?.complete !== false
            const bound = bindDefaultSkillNames(resolved.selection.skills, snapshot?.candidates, { authoritative: snapshot?.complete === true })
            resolved.selection.skills = bound.skills
            resolved.missing = [...resolved.missing, ...bound.missing]
          }
          check()
          if (!complete) return null
          return { revision: 0, ...resolved.selection, report: { source: resolved.source, missing: resolved.missing, mcpServers: resolved.selection.mcpServers } }
        }
        preparation = options => ({
          header: options.scope.session.header,
          initial: async (check, context) => {
            try { return await initialSelection(options, check, context) }
            catch (cause) {
              return { reason: cause.message?.includes('Workspace default') ? 'defaults' : 'unreadable' }
            }
          },
          settled(snapshot, result) {
            const id = snapshot.sessionId
            if (result.report) initialReports.set(id, result.report)
            if (docMasks.has(options.scope)) syncDocumentTools(options.scope)
            syncMcpSession(ctx, id, connectorsGate)
            provider.refreshSession(id)
          },
        })
        provider = createSkillSelectionProvider({ control, readSelection, inventory, denials: officeDenials,
          active: scope => lifecycle?.active?.(scope) !== false,
        })
        return { ...provider, list: provider.catalog }
      })
      ctx.on('skills/change', () => provider.sourceChanged())
      // Task 5.2: re-emit the invalidation broadcast for root weir-preset
      // sessions when their agent is created (never for subagents), so every
      // client re-pulls the command/skill lists. Fully guarded: a listener
      // failure must never reject the serial agent/created dispatch.
      const invalidation = createPresetInvalidation({
        emit: (...args) => ctx.emit(...args),
        projections: () => ctx.get?.('sessionProjections'),
        warn: text => ctx.logger?.warn?.(text),
      })
      // The host dispatches agent/created SERIALLY with bail-on-value
      // semantics (cordis isBailed: any non-null/false/undefined result stops
      // the dispatch). agentCreated returns a boolean for its own callers, so
      // the listener must swallow it — a truthy return would silently cut off
      // every agent/created listener registered after this row, exactly for
      // the root preset sessions this change re-emits for (found by the
      // cold-session integration scenario, task 5.5).
      ctx.on('agent/created', payload => { invalidation.agentCreated(payload) })
      const supplied = dependencies.lifecycle
      lifecycle = (supplied?.snapshotFor || dependencies.readSelection && supplied) ? supplied : createLifecycleSnapshots({
        profileContext: ctx.get?.('profileContext'),
        warn: text => ctx.logger?.warn?.(text),
      })
      ctx.on('agent/created', ({ agent }) => {
        if (!agent?.session?.id || agent.session.header?.delegationDepth > 0) {
          // The lifecycle consumes child admission before touching any cache.
          lifecycle.agentCreated({ agent })
          return
        }
        const id = agent.session.id
        initialReports.delete(id)
        provider.resetSession(id)
        lifecycle.agentCreated({ agent }, preparation({ scope: agent, cwd: agent.session.header?.cwd }))
      })
      ctx.on('agent/disposed', ({ agent }) => {
        if (!lifecycle.forget?.(agent)) return
        initialReports.delete(agent.session.id)
        provider.resetSession(agent.session.id)
      })
      ctx.effect?.(() => () => lifecycle.close?.(), 'weir-selection-preparation')
    } catch (cause) {
      // Registration errors must not break the preset either (e.g. duplicate row).
      error = cause instanceof Error ? cause.message : String(cause)
    }
    const connectorsGate = createConnectorsMcpGate({ ctx, lifecycle, isConnectorsMode })
    // Gate @deepseek-ai/dsh-tool-document (`document_*`) per Agent so only
    // sessions that explicitly selected the official bundled `office` skill can
    // see or invoke document tools (blocks third-party same-name `office` and
    // enforces revocation after Apply).
    // skills/change is global; only reconcile agents created in THIS preset.
    // A null mask tracks an authorized agent so revocation can re-mask it.
    const docMasks = new Map()
    const hasOfficialOffice = agent => docMasks.has(agent) && delivery?.allowed(agent)
    const syncDocumentTools = (agent) => {
      if (!agent?.session?.id || typeof agent.ctx?.tools?.restrict !== 'function') return
      const current = docMasks.get(agent)
      if (hasOfficialOffice(agent)) {
        current?.()
        docMasks.set(agent, null)
      } else if (!current) {
        docMasks.set(agent, agent.ctx.tools.restrict({ deny: [...DOCUMENT_TOOL_NAMES] }))
      }
    }
    ctx.on?.('agent/created', ({ agent }) => {
      for (const owner of docMasks.keys()) {
        if (owner !== agent && owner.session.id === agent?.session?.id) syncDocumentTools(owner)
      }
      syncDocumentTools(agent)
    })
    ctx.on?.('agent/disposed', ({ agent }) => { docMasks.get(agent)?.(); docMasks.delete(agent) })
    ctx.on?.('skills/change', () => {
      for (const agent of docMasks.keys()) syncDocumentTools(agent)
    })
    ctx.effect?.(() => () => {
      for (const release of docMasks.values()) release?.()
      docMasks.clear()
    }, 'weir-document-masks')
    ctx.get?.('tools')?.guard?.((exec) => {
      if (!DOCUMENT_TOOL_NAMES.includes(exec?.name)) return
      if (!hasOfficialOffice(exec.agent)) return `Tool "${exec.name}" requires the official bundled "office" skill to be selected and loaded for this session.`
    })
    // Task 12.4: the shared apply engine and the model-facing removal
    // notifier. The engine's accepted deltas queue into the notifier; the
    // next safe request consumes them as a full UserMessage riding WITH that
    // request (never an autonomous turn; source marked non-'user' so the
    // intent gate and continuation classifiers exclude it by construction).
    //
    // durable-pending-notice D6: the queue is durable, so the notifier needs the
    // SAME capability store the engine writes — memoized here (the engine was
    // already lazy per process) so the queue write and the acceptance share one
    // unit layout, one support gate and one set of lock files. The audit channel
    // is created before the notifier so its outcomes reach the cold-safe
    // `weir/capability-notice` event (D7) — created once, shared with the hooks.
    const audit = createAudit(ctx)
    try {
      const mount = () => mountToolUsageObservability({ ctx, audit })
      if (typeof ctx.effect === 'function') ctx.effect(mount, 'weir-tool-usage-observability')
      else mount()
    } catch {
      ctx.logger?.warn?.('tool usage observability registration failed')
    }
    let sharedStore = null
    const storeFor = () => {
      if (!sharedStore) sharedStore = openCapabilityStore({ profileContext: ctx.get?.('profileContext') })
      return sharedStore
    }
    const notifier = createSelectionNotifier({ store: storeFor(), audit })
    const noticeAgents = new WeakMap()
    const stepReaders = { active: 0, max: 32 }
    function lifetime(agent) {
      if (!noticeAgents.has(agent)) noticeAgents.set(agent, new AbortController())
      return noticeAgents.get(agent)
    }
    ctx.on?.('agent/disposed', ({ agent }) => { if (agent) lifetime(agent).abort() })
    ctx.effect?.(() => () => notifier.close(), 'weir-selection-notices')
    let sharedEngine = null
    const engineFor = () => {
      if (sharedEngine) return sharedEngine
      // The production hook set (drain / publishSnapshot / onAccepted /
      // invalidate / audit / trace / warn) lives in the exported
      // applyEngineHooks assembly so the wiring pin drives the exact
      // production hooks (design D5).
      sharedEngine = createApplyEngine({
        store: storeFor(),
        locateSession: session => session,
        inventory: (options) => inventory(options),
        provider,
        resolveMcpServers: resolveMcpInventory,
        ...applyEngineHooks({ ctx, lifecycle, notifier, audit, connectorsGate }),
      })
      return sharedEngine
    }
    // D6 two-phase package import (tasks 6.2/6.3): the install target roots
    // resolve through the SAME skill-inventory root resolution the inventory
    // uses — project scope installs into the current workspace's project
    // Skill root, user scope into the user Skill root. Never guessed.
    const skillRootsFor = async options => {
      const profile = ctx.get?.('profileContext')
      return resolveSkillRoots({
        cwd: options.cwd,
        dshHome: config.dshHome ?? profile?.home,
        agentsHome: config.agentsHome ?? process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents'),
        customSkillDirs: config.customSkillDirs ?? [],
        bundledSkillDir: config.bundledSkillDir ?? process.env.DSH_BUNDLED_SKILL_DIR,
        weirBuiltinDir: config.weirBuiltinDir ?? fileURLToPath(new URL('../../skills/', import.meta.url)),
        skillScanPathRegistry: scanPathRegistry,
      })
    }
    // The shared cold-safe audit channel (cordis emit + .weir/audit.jsonl
    // mirror; never session.append) is the one created above, so the notice
    // queue, the Apply hooks and the package-import outcomes share it.
    // (The package-import install outcome and its collision decisions are
    // audited through it — task 6.3.)
    // Group 12 client surface: a /capabilities command serving the Badge and
    // manager (receipt / listing / conditions). Values travel as command
    // results — no projection state and no custom session-log event types.
    //
    // capabilities-deepening D2: the handler is now only the dispatch surface
    // — registration, the verb table (each entry's payload shape and usage
    // line) and the case-insensitive dispatch with its usage fall-through.
    // The preset/default/package verb bodies live in the domain modules that
    // own their contracts (preset-library.js / defaults-transaction.js /
    // preset-package.js), instantiated here with their former handler
    // closures injected explicitly. receipt/list/apply/mcp-add/conditions
    // stay local: their contracts are the read-payload builders and the
    // manager/engine wiring themselves.
    try {
      const commands = ctx.get?.('commands')
      if (commands) {
        // Shared wiring — every verb opens the same store and resolves the
        // same workspace binding as before; every failure is an explicit
        // status in the JSON payload, never a throw escaping the handler.
        const openStore = () => openCapabilityStore({ profileContext: ctx.get?.('profileContext') })
        const presetVerbs = createPresetVerbs({
          openStore, provider, inventory, lifecycle, resolveMcpInventory,
          builders: { buildPresetsPayload, buildReceiptPayload },
          packPresetPackage,
        })
        const defaultsVerbs = createDefaultsVerbs({
          openStore, provider, inventory, lifecycle, resolveMcpInventory,
          builders: { buildDefaultGetPayload },
        })
        const packageVerbs = createPackageVerbs({ openStore, inventory, skillRootsFor, audit, resolveMcpInventory })

        /** receipt: thin shell over the shared builder (silent-capability-reads 2.1). */
        const receiptVerb = async (_spec, { options }) => {
          try {
            // Shared builder (silent-capability-reads 2.1): the read remote
            // serializes the same payload from the same code.
            const payload = await buildReceiptPayload({
              provider,
              lifecycle,
              store: openStore(),
            }, options)
            // The commands registry normalizes results to {kind, text}
            // (CITED dsh-commands normalizeResult): structured payloads
            // travel as JSON text.
            return { kind: 'success', text: JSON.stringify(payload) }
          } catch (cause) {
            return { kind: 'error', text: `capabilities receipt failed: ${cause instanceof Error ? cause.message : String(cause)}` }
          }
        }

        /** list: full inventory joined with the session's effective selection. */
        const listVerb = async (_spec, { options }) => {
          try {
            // Shared builder (silent-capability-reads 2.1): the FULL
            // inventory joined with the session's EFFECTIVE selection, plus
            // the MCP manager listing (read at call time).
            const payload = await buildListPayload({
              inventory,
              provider,
              mcpManager: ctx.get?.('weirMcpManager'),
            }, options)
            return { kind: 'success', text: JSON.stringify(payload) }
          } catch (cause) {
            return { kind: 'error', text: `capabilities list failed: ${cause instanceof Error ? cause.message : String(cause)}` }
          }
        }

        /** apply: the manager editor's commit (12.3). */
        const applyVerb = async (draft, { agent, options, signal }) => {
          const session = agent.session
          const id = agent.id
          const owner = lifetime(agent)
          const controller = agent.controller
          let registryRequired = false
          const owns = () => {
            try {
              const agents = ctx.get?.('agents')
              return !owner.signal.aborted && lifecycle?.active?.(agent) !== false && agent.controller === controller && !controller?.signal?.aborted &&
                agent.id === id && agent.session === session && session?.id === id && (agents?.get ? agents.get(id) === agent : !registryRequired)
            } catch { return false }
          }
          const current = () => !signal?.aborted && owns()
          const stale = { kind: 'error', text: JSON.stringify({ status: 'rejected', reason: 'owner-changed' }) }
          // The client sends {requestId, expectedRevision, skills:
          // [identities or names], mcpServers: [names]} as JSON text after
          // the verb; identities match exactly and names must match one
          // parsed CURRENT candidate, never a silent winner.
          try {
            // The full inventory (not the effective selection): an Apply may
            // name any discovered candidate, selected or not.
            registryRequired = Boolean(ctx.get?.('agents')?.get)
            if (!current()) return stale
            const until = performance.now() + 5000
            const inventoryResult = await inventory(options, undefined, { until, signal, owner })
            if (!current()) return stale
            const candidates = Array.isArray(inventoryResult?.candidates) ? inventoryResult.candidates : []
            const byKey = new Map()
            const parsedByName = new Map()
            for (const candidate of candidates) {
              if (!candidate.identity) continue
              byKey.set(skillIdentityKey(candidate.identity), candidate)
              if (candidate.status !== 'parsed') continue
              const matches = parsedByName.get(candidate.name) ?? []
              matches.push(candidate)
              parsedByName.set(candidate.name, matches)
            }
            // The unresolved draft entries keep their ORIGINAL shape: a legacy
            // name string is not an identity and cannot be classified by
            // workspace, while an identity object carries the scope/root the
            // cross-workspace partition needs. Collapsing both to a name here
            // is what made a foreign project reference unactionable.
            const missing = []
            const identities = []
            const admitted = new Set()
            for (const entry of draft.skills ?? []) {
              let candidate
              if (typeof entry === 'string') {
                const matches = parsedByName.get(entry) ?? []
                if (matches.length === 1) candidate = matches[0]
                else missing.push(entry)
              } else {
                const identity = createSkillIdentity(entry)
                candidate = byKey.get(skillIdentityKey(identity))
                if (!candidate) missing.push(identity)
              }
              if (!candidate) continue
              const key = skillIdentityKey(candidate.identity)
              if (admitted.has(key)) continue
              admitted.add(key)
              identities.push(candidate.identity)
            }
            // preset applicability partition (D2 + cross-workspace D4):
            // - KNOWN-BUT-INAPPLICABLE names (resolvable in a profile-supplemental
            //   directory, e.g. creative-preset skills carried by a workspace
            //   default) are SKIPPED with a per-name reason;
            // - an identity rooted in a HOST BUNDLE Skill directory that the
            //   installed host version no longer ships is SKIPPED with a
            //   per-name reason: a host upgrade retired it, no replacement is
            //   authorized, and the stored preset/default record stays intact;
            // - a project identity PROVEN to belong to another workspace (its
            //   canonical root is outside every current project Skill root of a
            //   COMPLETE inventory) is SKIPPED as not applicable in this
            //   workspace — the preset contract, not a same-name conflict, and
            //   never a local same-name substitute;
            // - everything else keeps the hard-failure contract with the draft
            //   preserved (a local identity the inventory no longer resolves, a
            //   project identity of THIS workspace, an incomplete inventory, or
            //   an unresolvable current-workspace root set authorizes no skip).
            // Records are never rewritten for applicability, so a preset
            // round-trip stays lossless.
            if (inventoryResult?.complete !== true) {
              const unresolved = missing.map(item => typeof item === 'string' ? item : item.name)
              return { kind: 'error', text: JSON.stringify(unresolved.length ? { status: 'missing', missing: unresolved }
                : { status: 'rejected', reason: 'inventory-incomplete' }) }
            }
            const { skipped, unknown } = missing.length ? await partitionUnresolvedSkills(missing, {
              until, signal,
              roots: inventoryResult?.roots,
              complete: inventoryResult?.complete,
              knownSupplemental: name => supplementalSkillKnown(config.supplementalSkillDirs, name, { until, signal }),
              hostSkillRoots: await hostBundleSkillRoots([
                config.bundledSkillDir ?? process.env.DSH_BUNDLED_SKILL_DIR,
                ...(Array.isArray(config.supplementalSkillDirs) ? config.supplementalSkillDirs : []),
              ], { until, signal }),
            }) : { skipped: [], unknown: [] }
            if (!current() || performance.now() >= until) return stale
            if (unknown.length > 0) return { kind: 'error', text: JSON.stringify({ status: 'missing', missing: unknown, ...(skipped.length > 0 ? { skipped } : {}) }) }
            const response = await face.applySelection(
              { sessionId: agent.id, cwd: agent.session?.header?.cwd, presetId: config.readPresetId ?? 'weir' },
              { requestId: draft.requestId, expectedRevision: draft.expectedRevision, selection: { skills: identities, mcpServers: draft.mcpServers ?? [] }, unresolved: [] },
              { current, owns },
            )
            return { kind: 'success', text: JSON.stringify(skipped.length > 0 ? { ...response, skipped } : response) }
          } catch (cause) {
            if (signal?.aborted || owner.signal.aborted || controller?.signal?.aborted) return stale
            return { kind: 'error', text: `capabilities apply failed: ${cause instanceof Error ? cause.message : String(cause)}` }
          }
        }

        const mcpVerb = (action) => async (spec = {}, { agent, signal }) => {
          try {
            if (action === 'mcp-add' && (typeof spec.identity !== 'string' || typeof spec.label !== 'string' || typeof spec.command !== 'string' || spec.command.length === 0)) {
              return { kind: 'error', text: 'mcp-add needs identity, label and command strings' }
            }
            const { expectedRevision, confirmNamespaceChange, targetFingerprint, attemptId, batch, mode, refsOnly, surface: _ignoredSurface, ...fields } = spec
            const operation = action === 'mcp-default' ? 'setDefault' : action === 'mcp-preview' ? 'preview' : action === 'mcp-batch' ? 'batch' : action.slice(4)
            const request = {
              ...spec,
              action: operation === 'batch' ? 'add' : operation,
              refsOnly: action === 'mcp-add' ? false : true,
              // The command channel is refs-only (legacy mcp-add aside). A
              // caller-supplied `surface` is ignored here: only the Host UI
              // mutation channel may accept transient literal secrets.
              surface: action === 'mcp-add' ? 'legacy' : 'refs',
            }
            if (!spec.config && !spec.document && !['remove', 'restart', 'setDefault', 'recover'].includes(operation)) {
              if (operation === 'batch' || fields.mcpServers) request.document = fields
              else request.config = fields
            }
            const operations = face.mcpOperations(agent.session, { signal: AbortSignal.any([signal, lifetime(agent).signal].filter(Boolean)) })
            const result = operation === 'preview'
              ? await operations.preview(request)
              : operation === 'batch'
                ? await operations.executeBatch(request)
                : await operations.execute(request)
            const successful = new Set(['preview', 'mounted', 'saved', 'removed', 'recovered'])
            return { kind: successful.has(result.status) ? 'success' : 'error', text: JSON.stringify(result) }
          } catch (cause) {
            return { kind: 'error', text: JSON.stringify({ status: 'validation-failed', saved: false, error: mcpDiagnostic(cause, { code: cause?.code ?? 'validation-failed' }) }) }
          }
        }

        /** conditions: the 1.12 consistency conditions; empty = supported. */
        const conditionsVerb = async () => ({ kind: 'success', text: JSON.stringify(buildConditionsPayload()) })

        // The dispatch table. `payload` declares the argument shape: 'none'
        // (bare verb only), 'required' (verb + JSON), 'optional'
        // (default-clear). A payload-less call of a required-payload verb
        // and extra words after a bare verb both land on the usage
        // fall-through — the historical behavior.
        const verbTable = {
          receipt: { payload: 'none', run: receiptVerb },
          list: { payload: 'none', run: listVerb },
          apply: { payload: 'required', usage: 'Usage: /capabilities apply <json selection>', run: applyVerb },
          'mcp-add': { payload: 'required', usage: 'Usage: /capabilities mcp-add <json {identity,label,command,args?,env?,serverName?}>', run: mcpVerb('mcp-add') },
          'mcp-preview': { payload: 'required', usage: 'Usage: /capabilities mcp-preview <json server|{mcpServers:{...}}>', run: mcpVerb('mcp-preview') },
          'mcp-batch': { payload: 'required', usage: 'Usage: /capabilities mcp-batch <json {mcpServers:{...},mode?:"add"|"edit"}>', run: mcpVerb('mcp-batch') },
          'mcp-edit': { payload: 'required', usage: 'Usage: /capabilities mcp-edit <json {identity,expectedRevision,...config}>', run: mcpVerb('mcp-edit') },
          'mcp-remove': { payload: 'required', usage: 'Usage: /capabilities mcp-remove <json {identity,expectedRevision}>', run: mcpVerb('mcp-remove') },
          'mcp-restart': { payload: 'required', usage: 'Usage: /capabilities mcp-restart <json {identity,expectedRevision}>', run: mcpVerb('mcp-restart') },
          'mcp-test': { payload: 'required', usage: 'Usage: /capabilities mcp-test <json config>', run: mcpVerb('mcp-test') },
          'mcp-default': { payload: 'required', usage: 'Usage: /capabilities mcp-default <json {identity,enabled,expectedRevision?}>', run: mcpVerb('mcp-default') },
          'mcp-recover': { payload: 'optional', usage: 'Usage: /capabilities mcp-recover [json {identity?}]', run: mcpVerb('mcp-recover') },
          presets: { payload: 'none', run: presetVerbs.presets },
          'preset-save': { payload: 'required', usage: 'Usage: /capabilities preset-save <json>', run: presetVerbs['preset-save'] },
          'preset-rename': { payload: 'required', usage: 'Usage: /capabilities preset-rename <json>', run: presetVerbs['preset-rename'] },
          'preset-resave': { payload: 'required', usage: 'Usage: /capabilities preset-resave <json>', run: presetVerbs['preset-resave'] },
          'preset-load': { payload: 'required', usage: 'Usage: /capabilities preset-load <json {scope,presetId}>', run: presetVerbs['preset-load'] },
          'preset-delete': { payload: 'required', usage: 'Usage: /capabilities preset-delete <json {scope,presetId,expectedRevision}>', run: presetVerbs['preset-delete'] },
          'preset-export': { payload: 'required', usage: 'Usage: /capabilities preset-export <json {scope,presetId,format?:"package"|"document"}>', run: presetVerbs['preset-export'] },
          'preset-import': { payload: 'required', usage: 'Usage: /capabilities preset-import <json {document,scope,presetId?,name?,onNameConflict?,dryRun?,onCollision?}>', run: packageVerbs['preset-import'] },
          'default-get': { payload: 'none', run: defaultsVerbs['default-get'] },
          'default-save': { payload: 'required', usage: 'Usage: /capabilities default-save <json {from:"draft"|"applied",skills?,mcpServers?,unresolvedRefs?,expectedRevision?}>', run: defaultsVerbs['default-save'] },
          'default-clear': { payload: 'optional', usage: 'Usage: /capabilities default-clear [json {expectedRevision?}]', run: defaultsVerbs['default-clear'] },
          conditions: { payload: 'none', run: conditionsVerb },
        }

        ctx.effect(() => commands.register({
          name: 'capabilities',
          description: 'Session capability surface (receipt | list | apply | mcp-preview | mcp-add | mcp-batch | mcp-edit | mcp-remove | mcp-restart | mcp-test | mcp-default | mcp-recover | presets and workspace defaults).',
          handler: async (invocation) => {
            const agent = invocation?.agent
            if (!agent) return { kind: 'error', text: 'capabilities: requires an owning agent session' }
            // Verb matching is case-insensitive; the apply payload is JSON
            // and must keep its original casing
            // (requestId/expectedRevision/...).
            const rawInput = String(invocation.rawInput ?? '').trim()
            const verb = rawInput.toLowerCase()
            const options = { cwd: agent.session?.header?.cwd, scope: { session: { id: agent.id } } }
            const head = verb.split(' ', 1)[0]
            const entry = verbTable[head]
            const hasArgs = verb.length > head.length
            if (!entry || (entry.payload === 'none' && hasArgs)) {
              return { kind: 'error', text: 'Usage: /capabilities receipt|list|apply|mcp-preview|mcp-add|mcp-batch|mcp-edit|mcp-remove|mcp-restart|mcp-test|mcp-default|mcp-recover|presets|default-get|default-save|default-clear' }
            }
            if (entry.payload === 'required' && !hasArgs) {
              return { kind: 'error', text: entry.usage ?? 'Usage: /capabilities <verb> <json>' }
            }
            let spec
            if (entry.payload !== 'none' && hasArgs) {
              try { spec = JSON.parse(rawInput.slice(head.length + 1)) }
              catch { return { kind: 'error', text: entry.usage } }
            }
            return entry.run(spec, { agent, options, signal: invocation.signal })
          },
        }), 'weir-capabilities-command')
      }
    } catch (cause) {
      ctx.logger?.warn?.(`capabilities command registration failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    try {
      ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
        // durable-pending-notice D4: read → build → inject → clear. The
        // obligation is cleared only AFTER the message landed in this request,
        // so a failed injection (a non-array `messages`, a throwing push)
        // leaves it pending for the next safe boundary instead of dropping it.
        // Delivery is advisory: it never throws into the request and never
        // affects an accepted commit.
        if (!agent?.id) return next()
        const session = agent.session
        const owner = lifetime(agent).signal
        const current = () => {
          const agents = ctx.get?.('agents')
          return agent.session === session && (!agents?.get || agents.get(agent.id) === agent)
        }
        if (session?.id && !session.header?.delegationDepth && !owner.aborted && !signal?.aborted) {
          const cancelled = signal ? AbortSignal.any([signal, owner]) : owner
          // A preset selected during the serial creation announcement misses
          // its own listener. Adopt only an unowned, registered root in this
          // exact retained revision; never use a discovery key as an Agent.
          if (lifecycle?.owns && !lifecycle.owns(agent) && current() && ctx.get('agents')?.get(agent.id) === agent) {
            const manager = ctx.get('agentPresets')?.serviceFor?.(agent, 'weirMcpManager')
            if (manager && lifecycleFeedRegistry.lifecycleFor(manager) === lifecycle) {
              lifecycle.adoptRoot(agent, preparation({ scope: agent, cwd: session.header?.cwd }))
            }
          }
          // Give healthy MCP admission a head start; the independent durable
          // notification obligation must not be inside this deadline.
          try { await limited(stepReaders, performance.now() + 160, cancelled, () => lifecycle?.ready?.(session.id)) }
          catch { /* admission remains closed until verified */ }
          provider?.beginStep({ scope: agent, cwd: session.header?.cwd })
        }
        const outcome = await notifier.deliver(agent.id, messages, signal ? AbortSignal.any([signal, owner]) : owner, current)
        if (outcome === 'injection-failed' || outcome === 'clear-failed') {
          ctx.logger?.warn?.(`selection notification delivery: ${outcome}`)
        }
        return delivery ? delivery.preStep({ agent, messages, signal }, next) : next()
      }, { prepend: true })
    } catch (cause) {
      ctx.logger?.warn?.(`selection notification pre-step registration failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    function mcpOperations(session, options = {}) {
      const profileContext = ctx.get?.('profileContext')
      const home = profileContext?.home, name = profileContext?.name
      const registry = createMcpRegistry({ store: openCapabilityStore({ profileContext }) })
      const manager = ctx.get?.('weirMcpManager')
      const credentials = ctx.get?.('credentials')
      const connectors = isConnectorsMode()
      const check = () => {
        const current = ctx.get?.('profileContext')
        if (current?.home !== home || current?.name !== name || connectors !== isConnectorsMode()) {
          throw Object.assign(new Error('MCP mode or Profile changed'), { code: 'owner-changed' })
        }
        options.signal?.throwIfAborted()
        options.check?.()
      }
      check.report = options.check?.report
      const assertOwner = async phase => {
        await options.assertOwner?.(phase)
        check()
      }
      // The mutation bridge resolves the preset again after awaiting the session
      // lease. Never send an approved install to a different backend.
      const checkMode = request => {
        if (request.expectedMode && request.expectedMode !== (connectors ? 'connectors' : 'classic')) {
          throw Object.assign(new Error('MCP mode changed'), { code: 'owner-changed' })
        }
      }
      if (!connectors) {
        const classic = createMcpOperations({ registry, manager, credentials, audit, session, assertOwner, check })
        return { ...classic, execute(request) {
          if (request?.action === 'installFromAgent') checkMode(request)
          return classic.execute(request)
        } }
      }
      const unsupported = async () => ({ status: 'unsupported', saved: false, error: {
        code: 'connectors-mode-active', message: 'Official DSH Connectors mode is active; manage MCP servers in DSH Plugins -> Connectors.',
      } })
      const services = { registry, credentials, mcpManager: ctx.get('mcpManager'), configEditor: ctx.get('configEditor') }
      const preview = async request => {
        if (request?.action === 'preview' && (request.surface === 'refs' || request.refsOnly === true)) {
          await assertOwner('connectors-install-preview')
          return previewConnectorsMcpInstall({ ...services, config: request.config })
        }
        if (request?.action !== 'migratePreview') return unsupported()
        await assertOwner('migrate-preview')
        const result = await (manager?.previewMigration?.() ?? previewLegacyMcpMigration(services))
        await assertOwner('migrate-preview-result')
        return result
      }
      const execute = async request => {
        if (request?.action === 'installFromAgent') {
          checkMode(request)
          return executeConnectorsMcpInstall({ ...services, config: request.config, assertOwner, audit, session })
        }
        if (request?.action !== 'migrateExecute') return preview(request)
        await assertOwner('migrate-execute')
        const input = { identities: request.identities, expectedDigest: request.expectedDigest, assertOwner }
        const result = await (manager?.executeMigration?.(input) ?? executeLegacyMcpMigration({ ...services, ...input }))
        try { await assertOwner('migrate-result') } catch {
          return { ...result, status: 'owner-changed', ownerChanged: true }
        }
        return result
      }
      return { preview, execute, executeBatch: unsupported, add: unsupported, edit: unsupported, remove: unsupported,
        restart: unsupported, test: unsupported, setDefault: unsupported, recover: unsupported, installFromAgent: request => execute({ ...request, action: 'installFromAgent' }) }
    }
    const face = {
      provider,
      inventory,
      lifecycle,
      status: options => error
        ? { error, ...classifySelectionFailure(error), conflicts: [] }
        : provider.status(options),
      initialReport: sessionId => initialReports.get(sessionId) ?? null,
      noteFailure: (options, failure) => provider?.noteFailure(options, failure),
      clearFailure: options => provider?.clearFailure(options),
      /** Shared Apply entry (group 12 manager UI commits here). */
      applySelection: (session, request, options) => engineFor().apply(session, request, options),
      mcpOperations,
      /** 12.4 diagnostics: whether the local mirror has a queued notice. */
      hasPendingNotification: sessionId => notifier.has(sessionId),
    }
    mounted.set(ctx, face)
    processFace = face
    // Admission ownership is per mounted revision, not the process-local face.
    // Resolve the manager lazily so either row may mount first; the effect owns
    // exactly this token and its idempotent release cannot remove a replacement.
    const { home, name } = ctx.get?.('profileContext') ?? {}
    ctx.effect?.(() => lifecycleFeedRegistry.register({
      lifecycle, provider,
      manager: () => ctx.get?.('weirMcpManager'),
      sameProfile(profile) {
        const current = ctx.get('profileContext')
        return Boolean(home && name && current?.home === home && current.name === name &&
          profile?.home === home && profile.name === name)
      },
      refresh(agent) {
        const id = agent.session.id
        provider.resetSession(id)
        if (docMasks.has(agent)) syncDocumentTools(agent)
        syncMcpSession(ctx, id, connectorsGate)
        provider.refreshSession(id)
      },
    }), 'weir-capability-lifecycle-feed')
    // The Host remote can see only this explicitly labeled preset's faces.
    // Its sessionQuery observation, not any creation-time cwd cache, owns routing.
    try {
      if (!['weir', 'weir-creative'].includes(config.readPresetId)) throw new Error('readPresetId must identify a supported Weir preset')
      ctx.effect(() => feedCapabilityReadBridge({
        readPresetId: config.readPresetId,
        provider,
        inventory: (options, previous) => inventory(options, previous),
        lifecycle,
        mcpManager: () => ctx.get?.('weirMcpManager'),
        mcpOperations: face.mcpOperations,
        profileContext: () => ctx.get?.('profileContext'),
      }), 'weir-capability-read-bridge')
    } catch (cause) {
      ctx.logger?.warn?.(`capability read bridge feed failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    // Primary-Orchestrator AI installation rides the same selection row. All
    // Host services are resolved lazily; missing confirmation/ownership support
    // disables install without affecting inert preview or manual management.
    try {
      const tools = ctx.get?.('tools')
      if (tools?.include || tools?.register) {
        const sessionQuery = () => ctx.get?.('sessionQuery')
        // Two retained revisions of this preset may feed the bridge at once;
        // the owner is resolved per session through the agent's own revision.
        const lifetime = new AbortController()
        ctx.effect?.(() => () => lifetime.abort())
        const runtime = { sessionQuery, signal: lifetime.signal, agents: () => ctx.get?.('agents'), agentPresets: () => ctx.get?.('agentPresets') }
        const captureOwnership = captureCapabilityOwner(runtime)
        const visible = agent => agent?.session && (agent.session.header?.delegationDepth ?? 0) < 1
        const tool = createMcpInstallTool({
          isConnectorsMode,
          operationsFor: session => face.mcpOperations(session),
          mutate: (sessionId, request, signal, expectedOwner) => createCapabilityMutationService({ ...runtime, expectedOwner }).mutate(sessionId, request, signal),
          captureOwnership,
          sameOwnership: sameMutationOwner,
          describeExecution: entry => ctx.get?.('weirMcpManager')?.describeExecution?.(entry),
          userQuestions: () => ctx.get?.('userQuestions'),
          isLiveRoot: agent => Boolean(visible(agent) && ctx.get?.('agents')?.get?.(agent.id) === agent),
        })
        if (tools.include) {
          const include = () => tools.include({
            get: (name, agent) => name === tool.name && visible(agent) ? tool : undefined,
            getAll: agent => visible(agent) ? [tool] : [],
          })
          if (typeof ctx.effect === 'function') ctx.effect(include, 'weir-mcp-install-tool')
          else include()
        } else {
          if (typeof ctx.effect === 'function') ctx.effect(() => tools.register(tool), 'weir-mcp-install-tool')
          else tools.register(tool)
        }
      }
    } catch (cause) {
      ctx.logger?.warn?.(`MCP install tool registration failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }
}

function syncMcpSession(ctx, sessionId, connectorsGate) {
  const manager = ctx.get?.('weirMcpManager')
  if (manager?.syncSession) manager.syncSession(sessionId)
  else if (isConnectorsModeActive(ctx)) connectorsGate?.notifyChange()
}

/**
 * The production Apply-engine hook set (apply-delta-durable-basis D5), one
 * exported assembly so `engineFor()` and the wiring pin
 * (test/apply-wiring.test.js) share the exact production hooks — the store
 * and the session-facing deps (locateSession/inventory/provider) stay with
 * the caller. `audit` rides the shared cold-safe channel (createAudit:
 * cordis emit + .weir/audit.jsonl mirror, never session.append); `trace` is
 * logger-backed debug diagnostics and never throws into a transaction. The
 * `notify` response-bus seam stays unwired: no production consumer exists
 * (the manager reads the Apply response from its own call), and the wiring
 * pin says so explicitly. The notice hook queues the DURABLE obligation
 * (durable-pending-notice D2): `onAccepted` receives the accepted revision and
 * `queue` rejects on a failed write, which the engine degrades — never an
 * exception into the Apply result.
 * @param {{ ctx: any, lifecycle: any, connectorsGate?: { notifyChange: () => void }, audit?: (session: { id?: string } | null, type: string, data?: unknown) => void, notifier: { queue(sessionId: string, delta: { added: string[], removed: string[] }, info?: { revision?: number }): Promise<unknown> } }} deps
 */
export function applyEngineHooks({ ctx, lifecycle, notifier, connectorsGate, audit = createAudit(ctx) }) {
  return {
    // The manager's (agent, server)-keyed drain is the only real in-flight
    // ledger (mcp-admission enter/exit at handoff). The engine is shared
    // across sessions, so the adapter keys begin/abort by the Apply's
    // session id (capabilities-deepening D3); a composition without the
    // manager row has no managed servers to drain and the adapter reports
    // the empty truth.
    drain: createSessionDrainAdapter(() => ctx.get?.('weirMcpManager')?.drain),
    publishSnapshot: (sessionId, snapshot) => {
      lifecycle?.publish?.(sessionId, snapshot)
      // Committed Apply and receipt recovery share this hook. Reconcile the
      // current live agent after lifecycle publication and before the engine's
      // provider invalidation/fence release; thrown failures retain the
      // engine's existing snapshot-publication-degraded semantics.
      syncMcpSession(ctx, sessionId, connectorsGate)
    },
    onAccepted: (sessionId, delta, info) => notifier.queue(sessionId, delta, info),
    // The Apply-path convergence emission (5.2 parity with agent/created):
    // an accepted Apply re-emits the preset invalidation event so every
    // connected client drops cached capability state and refetches —
    // without this hook the engine never re-emits and every Badge/panel
    // goes stale until a remount.
    invalidate: (sessionId, presetId) => emitPresetSelected((...args) => ctx.emit(...args), sessionId, presetId, text => ctx.logger?.warn?.(text)),
    audit,
    trace: (event, data) => {
      try { ctx.logger?.debug?.(`capability-apply ${event}`, data) } catch { /* diagnostics never break a transaction */ }
    },
    warn: text => ctx.logger?.warn?.(text),
  }
}

/**
 * Session cwd resolution for the capability read bridge (silent-capability-reads):
 * the agent/created warm cache MISSES sessions whose agent was announced before
 * this plugin's listener registered — the boot-restore race, where the host
 * re-enters restored sessions while the preset composition is still mounting.
 * On a miss, resolve the LIVE agent through the host-plane agents registry
 * (agent.id === session.id, dsh-agent) exactly like the /capabilities command
 * handler's invocation.agent path, and backfill the cache. A session with no
 * live agent stays unknown (the typed unknown-session error), matching the
 * command path's requirement of a live agent.
 * @param {Map<string, string | undefined>} cache
 * @param {unknown} agentsService host `agents` service (ctx.get('agents'))
 * @param {string} sessionId
 * @returns {{ found: boolean, cwd: string | undefined }}
 */
export function resolveSessionCwd(cache, agentsService, sessionId, deps = {}) {
  if (cache.has(sessionId)) return { found: true, cwd: cache.get(sessionId) }
  const agent = /** @type {any} */ (agentsService)?.get?.(sessionId)
  if (agent) {
    const cwd = agent?.session?.header?.cwd
    cache.set(sessionId, cwd)
    return { found: true, cwd }
  }
  // Follow-mode / cold / history sessions have no live agent YET (the restore
  // promotes lazily and the badge reads before the agent enters). The session
  // header is durable from creation: read cwd straight from the persisted log
  // instead of depending on the agent lifecycle at all.
  const persisted = persistedSessionCwd(deps.home, sessionId)
  if (persisted.found) {
    cache.set(sessionId, persisted.cwd)
    return { found: true, cwd: persisted.cwd }
  }
  return { found: false, cwd: undefined }
}

/**
 * preset-skill-applicability D2: classify an inventory-missing skill name as
 * KNOWN-BUT-INAPPLICABLE vs genuinely unknown using the profile-supplemental
 * skill directories (row config `supplementalSkillDirs` — every preset row's
 * extra roots, declared in the composition, never enumerated into the
 * effective selection). A name counts as known only when `<dir>/<name>/SKILL.md`
 * exists AND its frontmatter name matches; any unreadable directory or
 * parse failure counts as NOT known (conservative hard-failure, never a
 * guessed skip).
 * @param {unknown} dirs row config value (expected string[])
 * @param {string} name
 * @param {{until?: number, signal?: AbortSignal}} [options]
 * @returns {Promise<boolean>}
 */
export async function supplementalSkillKnown(dirs, name, options = {}) {
  if (!Array.isArray(dirs) || dirs.length > 128) return false
  const until = options.until ?? performance.now() + 5000
  for (const root of dirs) {
    if (options.signal?.aborted || performance.now() >= until) return false
    try {
      if (await skillSource({ op: 'supplemental', root, name }, { until, signal: options.signal })) return true
    } catch { /* unavailable is not evidence */ }
  }
  return false
}

/**
 * Read a session's cwd from its persisted log header
 * (<home>/sessions/<slug>/<sessionId>/session.v4.jsonl.zstd — first frame,
 * first JSONL record, the `{type:'session', cwd}` header). The session-id
 * directory name is matched exactly; a plain .jsonl log is accepted for
 * pre-compression artifacts. Everything unreadable/corrupt reports not-found
 * — never a guessed cwd.
 * @param {string | undefined} home DSH home (profileContext.home)
 * @param {string} sessionId
 * @returns {{ found: boolean, cwd: string | undefined }}
 */
export function persistedSessionCwd(home, sessionId) {
  if (typeof home !== 'string' || home.length === 0 || typeof sessionId !== 'string' || sessionId.length === 0) return { found: false, cwd: undefined }
  let slugs
  try { slugs = readdirSync(join(home, 'sessions')) } catch { return { found: false, cwd: undefined } }
  for (const slug of slugs) {
    const dir = join(home, 'sessions', slug, sessionId)
    const zstdPath = join(dir, 'session.v4.jsonl.zstd')
    const plainPath = join(dir, 'session.v4.jsonl')
    try {
      let firstLine = null
      if (existsSync(zstdPath)) {
        // Node's zstdDecompressSync decodes exactly the first frame of the
        // append-only multi-frame log — enough for the header record.
        const frame = zlib.zstdDecompressSync(readFileSync(zstdPath)).toString('utf8')
        firstLine = frame.split('\n', 1)[0]
      } else if (existsSync(plainPath)) {
        firstLine = readFileSync(plainPath, 'utf8').split('\n', 1)[0]
      } else {
        continue
      }
      const header = JSON.parse(firstLine)
      if (header?.type !== 'session') return { found: false, cwd: undefined }
      const cwd = typeof header.cwd === 'string' && header.cwd.length ? header.cwd : undefined
      return { found: true, cwd }
    } catch { return { found: false, cwd: undefined } }
  }
  return { found: false, cwd: undefined }
}

export const name = 'weir-skill-selection'
export const inject = ['skills', 'tools']
export const apply = createSkillSelectionPlugin()
