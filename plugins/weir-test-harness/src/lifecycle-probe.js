// Lifecycle-inheritance integration probe for the `lifecycle-inheritance`
// scenario (session-capability-manager task 6.6): mounts the real
// skill-selection plugin against fixture-only roots — its 6.1/6.2 lifecycle
// listener is the capture under test — and drives the group-6 surfaces
// in-process: seed an accepted selection through the real apply engine,
// read back per-session inherited captures, corrupt the caller's own record
// for the root fail-closed case, and (sabotage variant) register a YIELDING
// agent/created listener whose promise return bails the serial dispatch
// (G4b sleep100 counter-example: the capture row after it never runs, so the
// child is created snapshot-less and fails closed).
// The full report lands in <ws>/lifecycle-report.json (the traced tool
// result is truncated at 300 chars, so the file is the assertion surface).
// Enabled only when WEIR_IT_LIFECYCLE=1. Dev-only.
//
// The `capability-fork` scenario (fix-capability-fork-and-preset-workspaces
// task 3.1) drives the SAME mounted plugin through real `agents.create` forks
// (`fork` / `forkReport` ops): a depth-0 fork of an accepted source, of an
// inherited source (fork of a fork), of a source whose initial set was already
// resolved, and of a source that never resolved one. Each measurement is taken
// before the fork can take a turn — the inherited record, the Skill catalog the
// model would see, the memory and COLD lifecycle snapshots, and the production
// MCP admission verdict over the real registry — and lands in
// <ws>/capability-fork-report.json.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCapabilityStore } from '../../weir-harness/src/capabilities/store/store.js'
import * as selectionPlugin from '../../weir-harness/src/capabilities/skill-selection-plugin.js'
import { createApplyEngine } from '../../weir-harness/src/capabilities/apply-engine.js'
import { createSelectionDraft } from '../../weir-harness/src/capabilities/selection-draft.js'
import { decodeRecord } from '../../weir-harness/src/capabilities/store/record.js'
import { createLifecycleSnapshots } from '../../weir-harness/src/capabilities/lifecycle-snapshot.js'
import { createMcpGate } from '../../weir-harness/src/capabilities/mcp-gate.js'
import { createMcpRegistry } from '../../weir-harness/src/capabilities/mcp-registry.js'
import { randomUUID } from 'node:crypto'
import { IT_ROOT } from './mock-kit.js'

const FIXTURES = ['fixture-a', 'fixture-b', 'unselected-skill']

const namesOf = skills => (Array.isArray(skills) ? skills : []).map(identity => identity?.name ?? null)

/** The assertion-relevant shape of a lifecycle snapshot (never the record envelope). */
const snapshotShape = snapshot => (snapshot === null || snapshot === undefined
  ? { kind: 'absent' }
  : snapshot.state === 'ready'
    ? { kind: 'ready', revision: snapshot.revision, names: namesOf(snapshot.skills), mcpServers: [...(snapshot.mcpServers ?? [])], mcpIncarnations: snapshot.mcpIncarnations ? { ...snapshot.mcpIncarnations } : null, captured: snapshot.captured ?? null }
    : { kind: 'blocked', reason: snapshot.reason ?? null })

function apply(ctx, config = {}) {
  if (config.enabled !== true) return
  if (process.env.WEIR_IT_LIFECYCLE_SABOTAGE === '1') {
    // Counter-example (G4b sleep100 shape): an async listener YIELDS the
    // event loop and its promise return value bails the serial agent/created
    // dispatch (cordis bail-on-value) — every row after it, including the
    // lifecycle capture, never runs for that agent.
    ctx.on('agent/created', () => new Promise(resolve => setTimeout(resolve, 100)))
  }
  // The static weir-skill-selection row is disabled for this scenario; the
  // probe mounts the real plugin against the fixture roots so inventory,
  // the provider and the lifecycle listener are the production code paths.
  selectionPlugin.apply(ctx, {
    machineId: 'weir-it-machine',
    includeDefaultRoots: false,
    customSkillDirs: [join(IT_ROOT, 'ws', 'skill-roots')],
  })
  /** The latest recapture outcome, merged into the next report op. */
  let lastRecapture = null
  let corruptRoot
  /** Real-fork measurements for the capability-fork scenario (report surface). */
  const forkState = { mcpIdentity: null, mcpOtherIdentity: null, runs: [], handles: [], sessions: {} }
  ctx.tools.register({
    name: 'lifecycle_probe',
    description: 'Integration probe: drive the group-6 lifecycle surfaces (accepted-selection seeding, inherited capture readback, root fail-closed, report).',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['apply', 'catalog', 'report', 'corruptSelf', 'repairSelf', 'recapture', 'registerMcp', 'createSession', 'resolveSession', 'fork', 'forkReport'] },
        skills: { type: 'array', items: { type: 'string' } },
        mcpServers: { type: 'array', items: { type: 'string' } },
        identity: { type: 'string' },
        label: { type: 'string' },
        marker: { type: 'string' },
        parentSession: { type: 'string' },
        parentSessionLabel: { type: 'string' },
        sessionIdArg: { type: 'string' },
      },
      required: ['op'],
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => [{ type: 'text', text: `LIFECYCLE_PROBE ${value.completed ? `done ${args?.marker ?? value.op}${value.op === 'apply' ? `:[${(args?.skills ?? []).join('+')}]` : ''}` : `error:${String(value.error ?? 'unknown').slice(0, 240)}`}` }],
    },
    async execute(args, exec) {
      const report = { completed: false, op: args?.op ?? null }
      try {
        const root = join(IT_ROOT, 'ws', 'skill-roots')
        for (const skill of FIXTURES) {
          mkdirSync(join(root, skill), { recursive: true })
          writeFileSync(join(root, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: Lifecycle fixture ${skill}\n---\nCONTENT_${skill}\n`)
        }
        const sessionId = exec.agent?.session?.id
        const cwd = exec.agent?.session?.header?.cwd ?? join(IT_ROOT, 'ws')
        if (typeof sessionId !== 'string') throw new Error('probe session unavailable')
        const lookup = { cwd, scope: { session: { id: sessionId } } }
        const store = openCapabilityStore({ profileContext: ctx.get('profileContext') })
        const selection = selectionPlugin.skillSelectionFor(ctx)
        if (!selection) throw new Error('skill selection plugin not mounted')
        const inventory = await selection.inventory(lookup)
        const identities = new Map(inventory.candidates
          .filter(candidate => FIXTURES.includes(candidate.name) && candidate.status === 'parsed')
          .map(candidate => [candidate.name, candidate.identity]))

        if (args.op === 'apply') {
          const engine = createApplyEngine({
            store,
            locateSession: async session => session,
            inventory: options => selection.inventory(options),
            provider: selection.provider,
            mcpRegistry: createMcpRegistry({ store }),
          })
          const current = await store.read({ kind: 'selection', sessionId })
          const applied = current.kind === 'ok' ? (current.payload?.skills ?? []) : []
          const appliedMcp = current.kind === 'ok' && Array.isArray(current.payload?.mcpServers) ? current.payload.mcpServers : []
          const draft = createSelectionDraft({ baseRevision: current.kind === 'ok' ? current.revision : 0, applied: { skills: applied, mcpServers: appliedMcp } })
          const wanted = new Set(Array.isArray(args.skills) ? args.skills : [])
          for (const [name, identity] of identities) {
            if (name !== 'unselected-skill') draft.toggle(identity, wanted.has(name))
          }
          for (const server of Array.isArray(args.mcpServers) ? args.mcpServers : []) draft.toggleServer(server, true)
          const outcome = await engine.apply({ sessionId, cwd }, { requestId: `lifecycle-${sessionId}-${Date.now()}`, ...draft.toApplyPayload() })
          if (outcome.status === 'applied') {
            // Mirror the production publishSnapshot hook (6.1): the mounted
            // lifecycle memory must see the acceptance, or a later recapture
            // intersects against a stale parent revision.
            selection.lifecycle.publish(sessionId, { revision: outcome.revision, skills: structuredClone(draft.toApplyPayload().selection.skills), mcpServers: [...draft.toApplyPayload().selection.mcpServers], mcpIncarnations: structuredClone(outcome.effective?.mcpIncarnations) })
          }
          report.apply = { status: outcome.status, revision: outcome.revision ?? null }
          if (outcome.status !== 'applied') throw new Error(`engine apply rejected: ${outcome.status} ${outcome.reason ?? ''} ${JSON.stringify(outcome.conflicts ?? outcome.missing ?? '')}`) 
          report.completed = true
          return report
        }
        if (args.op === 'catalog') {
          const scope = corruptRoot.agent
          const view = { cwd, scope }
          report.catalog = (await ctx.skills.list(view)).map(skill => skill.name).filter(name => FIXTURES.includes(name))
          report.statusReason = selection.provider.status(view).reason ?? null
          mkdirSync(join(IT_ROOT, 'ws'), { recursive: true })
          writeFileSync(join(IT_ROOT, 'ws', 'lifecycle-catalog.json'), JSON.stringify({ catalog: report.catalog, statusReason: report.statusReason }) + '\n')
          report.completed = true
          return report
        }
        if (args.op === 'repairSelf') {
          // Manual repair of a corrupt record (the 6.4 documented recovery
          // path: the store fails closed and never overwrites, so the record
          // is removed by hand before the next Apply).
          try {
            const path = join(store.support.root, 'sessions', corruptRoot.agent.id, 'selection.json')
            if (readFileSync(path, 'utf8') !== '{') throw new Error('unexpected repair target')
            rmSync(path)
            const repaired = await selection.applySelection({ sessionId: corruptRoot.agent.id, cwd }, {
              requestId: randomUUID(), expectedRevision: 0, selection: { skills: [], mcpServers: [] },
            })
            if (repaired.status !== 'applied' || selection.lifecycle.peek(corruptRoot.agent.id)?.state !== 'ready') throw new Error('repair failed')
            report.completed = true
          } catch (cause) {
            report.error = cause instanceof Error ? cause.message : String(cause)
          }
          return report
        }
        if (args.op === 'corruptSelf') {
          // Corrupt before creation, not after a valid snapshot has been frozen.
          const id = randomUUID()
          const dir = join(store.support.root, 'sessions', id)
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, 'selection.json'), '{', { flag: 'wx' })
          corruptRoot = await ctx.agents.create({ sessionId: id, meta: { cwd } })
          forkState.handles.push(corruptRoot)
          report.completed = true
          return report
        }
        if (args.op === 'recapture') {
          // In-process explicit recapture through the production code path
          // (the same captureInherited the agent/created listener invokes at
          // an explicit resume): the newest inherited child is recaptured
          // after the parent narrowed — child-previous ∩ current-parent.
          const rootDir = join(/** @type {string} */ (store.support.root), 'sessions')
          let newest = null
          for (const id of readdirSync(rootDir)) {
            try {
              const decoded = decodeRecord(readFileSync(join(rootDir, id, 'inherited.json'), 'utf8'))
              if (decoded.kind === 'ok' && (decoded.payload?.capturedAt ?? 0) >= (newest?.at ?? -1)) {
                newest = { id, at: decoded.payload?.capturedAt ?? 0 }
              }
            } catch { /* not a captured child */ }
          }
          if (!newest) throw new Error('no captured child to recapture')
          const snapshot = selection.lifecycle.captureInherited(newest.id, sessionId)
          lastRecapture = { child: newest.id, revision: snapshot.revision, skillNames: snapshot.skills.map(identity => identity?.name ?? null) }
          report.recapture = lastRecapture
          report.completed = true
          return report
        }
        if (args.op === 'report') {
          const rootDir = join(/** @type {string} */ (store.support.root), 'sessions')
          const sessions = {}
          for (const id of readdirSync(rootDir).sort()) {
            const entry = {}
            for (const unit of ['selection', 'inherited']) {
              try {
                const decoded = decodeRecord(readFileSync(join(rootDir, id, `${unit}.json`), 'utf8'))
                if (decoded.kind === 'ok') {
                  entry[unit] = {
                    revision: decoded.revision,
                    skillNames: namesOf(decoded.payload?.skills),
                    origin: decoded.payload?.origin ?? null,
                    parent: decoded.payload?.parent ?? null,
                    capturedAt: decoded.payload?.capturedAt ?? null,
                  }
                } else {
                  entry[unit] = { kind: decoded.kind }
                }
              } catch { /* unit absent for this session */ }
            }
            if (Object.keys(entry).length) sessions[id] = entry
          }
          report.caller = sessionId
          report.sessions = sessions
          // A corruption written by corruptSelf only surfaces after a fresh
          // collect — force one so the caller status/catalog reflect it.
          const status = selection.provider.status(lookup)
          report.recapture = lastRecapture
          report.callerStatus = { reason: status.reason ?? status.note?.reason ?? null, error: status.error ?? null }
          report.callerCatalog = (await ctx.skills.list(lookup)).map(skill => skill.name).filter(name => FIXTURES.includes(name))
          mkdirSync(join(IT_ROOT, 'ws'), { recursive: true })
          const file = process.env.WEIR_IT_LIFECYCLE_SABOTAGE === '1' ? 'lifecycle-report-sabotage.json' : 'lifecycle-report.json'
          writeFileSync(join(IT_ROOT, 'ws', file), JSON.stringify(report, null, 2) + '\n')
          report.completed = true
          return report
        }
        // ---- real agents.create forks (capability-fork scenario, task 3.1) ----
        // Every measurement is taken BEFORE the fork can take a turn: the
        // durable inherited record, the Skill catalog the model would see, the
        // memory and COLD lifecycle snapshots, and the production MCP admission
        // verdict over the REAL registry. No fabricated agent/created payload.
        if (args.op === 'registerMcp') {
          const registry = createMcpRegistry({ store })
          const current = await registry.read()
          const identity = typeof args.identity === 'string' && args.identity.length ? args.identity : 'fork-gate'
          const outcome = await registry.register({
            identity,
            label: `IT fork gate ${identity}`,
            owner: { kind: 'workspace', key: 'ws' },
            generation: 0,
            configuredAt: 0,
            transport: { kind: 'stdio', ref: `mock://${identity}` },
            client: { transport: 'stdio', serverName: identity, command: process.execPath, args: [fileURLToPath(new URL('mock-mcp-server.mjs', import.meta.url)), identity], reconnect: { enabled: true } },
          }, current.kind === 'ok' ? current.revision : 0)
          if (forkState.mcpIdentity !== null) forkState.mcpOtherIdentity = identity
          else forkState.mcpIdentity = identity
          const written = await registry.read()
          report.register = { identity, status: outcome.status, generation: written.kind === 'ok' ? written.servers?.[identity]?.generation ?? null : null, incarnation: written.kind === 'ok' ? written.servers?.[identity]?.incarnation ?? null : null }
          report.completed = outcome.status === 'committed'
          return report
        }
        if (args.op === 'createSession') {
          // A REAL root session (no parentSession), exactly the shape the host
          // creates for a new chat: no accepted and no inherited record.
          const label = typeof args.label === 'string' && args.label.length ? args.label : 'session'
          const created = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd } })
          const id = created.agent.session.id
          forkState.sessions[label] = id
          forkState.handles.push(created)
          report.session = { label, sessionId: id }
          report.completed = true
          return report
        }
        if (args.op === 'resolveSession') {
          // The source's initial set resolution (the first catalog read of an
          // unapplied session): publishes the revision-0 lifecycle snapshot the
          // synchronous fork capture then reads.
          const label = typeof args.label === 'string' && args.label.length ? args.label : 'session'
          const target = args.sessionIdArg ?? forkState.sessions[label]
          if (typeof target !== 'string') throw new Error(`resolveSession: unknown session label ${label}`)
          const view = { cwd, scope: { session: { id: target } } }
          const names = (await ctx.skills.list(view)).map(skill => skill.name)
          const snapshot = selection.lifecycle.snapshotFor(target)
          report.resolved = { label, sessionId: target, names, snapshot: snapshotShape(snapshot) }
          report.completed = true
          return report
        }
        if (args.op === 'fork') {
          const label = typeof args.label === 'string' && args.label.length ? args.label : 'fork'
          const parentSession = typeof args.parentSession === 'string' && args.parentSession.length
            ? args.parentSession
            : forkState.sessions[args.parentSessionLabel] ?? sessionId
          const peer = { principal: { kind: 'owner' }, interactions: 'none', signal: new AbortController().signal }
          const response = await ctx.get('typertGateway').dispatchRpc('session/fork', {
            args: { request: { sessionId: parentSession, atSeq: 0 } },
          }, peer.signal, peer)
          if (!response?.ok) throw new Error(`session/fork failed: ${response?.error?.message}`)
          const forkId = response.value.sessionId
          const fork = ctx.agents.get(forkId)
          if (!fork?.session.header.isSeeded || fork.session.header.parentSession) throw new Error('unexpected controller fork header')
          await selection.lifecycle.ready(forkId)
          const sourceSnapshot = snapshotShape(selection.lifecycle.snapshotFor(parentSession))
          const sourceRecord = (await store.read({ kind: 'selection', sessionId: parentSession })).kind
          const run = { label, forkId, parentSession, source: { snapshot: sourceSnapshot, record: sourceRecord } }
          forkState.sessions[label] = forkId
          const inherited = await store.read({ kind: 'inherited', sessionId: forkId })
          run.inherited = inherited.kind === 'ok'
            ? { kind: 'ok', revision: inherited.revision, names: namesOf(inherited.payload?.skills), mcpServers: inherited.payload?.mcpServers ?? [], mcpIncarnations: inherited.payload?.mcpIncarnations ? { ...inherited.payload.mcpIncarnations } : null, parent: inherited.payload?.parent ?? null, origin: inherited.payload?.origin ?? null }
            : { kind: inherited.kind }
          run.selectionRecord = (await store.read({ kind: 'selection', sessionId: forkId })).kind
          // Contract / specification: the effective set the fork's first
          // catalog read (and therefore its first prompt) sees.
          const view = { cwd, scope: fork }
          run.memory = snapshotShape(selection.lifecycle.snapshotFor(forkId))
          const listed = await ctx.skills.list(view)
          run.catalogAll = listed.map(skill => skill.name)
          // Only model-invocable rows are the effective catalog: the office
          // denials list as explicitly non-selectable placeholders.
          run.catalog = listed.filter(skill => skill.invocation?.modelInvocable !== false).map(skill => skill.name)
          // Post-read snapshot: for a fork whose source had no effective set this
          // is the fork's own revision-0 root initialization.
          run.afterRead = snapshotShape(selection.lifecycle.snapshotFor(forkId))
          const cold = createLifecycleSnapshots({ profileContext: ctx.get('profileContext') })
          run.cold = snapshotShape(await cold.prepare(forkId))
          const registry = createMcpRegistry({ store })
          const identity = forkState.mcpIdentity ?? 'fork-gate'
          const otherIdentity = forkState.mcpOtherIdentity ?? `${identity}-other`
          const gate = createMcpGate({ registry, lifecycle: selection.lifecycle })
          const coldGate = createMcpGate({ registry, lifecycle: cold })
          const asAgent = fork
          const current = await registry.read()
          const generationOf = name => (current.kind === 'ok' ? current.servers?.[name]?.generation ?? null : null)
          const generation = generationOf(identity)
          const otherGeneration = generationOf(otherIdentity)
          run.mcp = {
            identity,
            incarnation: current.kind === 'ok' ? current.servers?.[identity]?.incarnation ?? null : null,
            generation,
            admit: await gate.admit(asAgent, identity, generation),
            enabled: gate.enabledFor(asAgent, identity),
            coldAdmit: await coldGate.admit(asAgent, identity, generation),
            // A managed server the source never accepted stays refused even
            // though it is registered under the current generation.
            otherIdentity,
            otherGeneration,
            otherRefused: otherGeneration === null ? null : await gate.admit(asAgent, otherIdentity, otherGeneration),
          }
          forkState.runs.push(run)
          // The fork never takes a turn in this scenario: dispose it so no
          // system-reminder wake can make the mock answer for it.
          forkState.handles.push(fork)
          report.fork = run
          report.completed = true
          return report
        }
        if (args.op === 'forkReport') {
          // The scenario never sends a turn to these sessions (a system-reminder
          // wake would make the mock answer for a fork), so dispose them here.
          for (const handle of forkState.handles) {
            try { await handle.dispose?.() } catch { /* the measurement is already recorded */ }
          }
          forkState.handles.length = 0
          mkdirSync(join(IT_ROOT, 'ws'), { recursive: true })
          writeFileSync(join(IT_ROOT, 'ws', 'capability-fork-report.json'), JSON.stringify({
            mcpIdentity: forkState.mcpIdentity,
            mcpOtherIdentity: forkState.mcpOtherIdentity,
            sessions: forkState.sessions,
            runs: forkState.runs,
          }, null, 2) + '\n')
          report.runs = forkState.runs.length
          report.completed = true
          return report
        }
        throw new Error(`unknown op: ${String(args.op)}`)
      } catch (cause) {
        report.error = cause instanceof Error ? cause.message : String(cause)
        return report
      }
    },
  })
}

export const name = 'weir-it-lifecycle-probe'
export const inject = ['tools', 'skills', 'agents']
export { apply }
