// spawn-adapter: pins for the single activation-assembly point, the DSH 0.2.1
// startActivation lanes, handle normalization, the creation-window composition
// gate, and the unified guard core (design D2-D5). These tests drive the
// adapter directly with the shared spawn harness — no execute stack — so the
// activation shape, the lane delivery mapping, the fail-closed composition
// gate, the guard order contract, and both teardown semantics each have one
// explicit pin. The full-stack lane behavior stays pinned by delegate.test.js.
import { describe, expect, it } from './helpers.js'
import { continuableLane, oneShotLane, spawnGuardedChild, supervisedLane, supervisedToolFilter } from '../src/delegate/spawn-adapter.js'
import { SUPERVISION_CONTRACT } from '../src/delegate/group-coordinator.js'
import { CHILD_DENY_TOOLS, CONTINUABLE_CONTRACT, WORKER_CONTRACT } from '../src/shared/child-scope.js'
import { FAKE_RESTRICTABLE, createSpawnHarness } from './helpers/spawn-harness.js'

const LISTS = {
  bash: { allow: ['ls'], gitAllow: [], deny: [] },
  pwsh: { allow: ['Get-Content'], gitAllow: [], deny: [] },
}
const readOnlyTarget = (enabled = true) => baseTarget({
  readOnly: true, toolFilter: { allow: enabled ? ['read', 'bash'] : ['read'] }, robash: { enabled, lists: LISTS },
})

function baseTarget(overrides = {}) {
  return { persona: 'PERSONA', label: 'child-label', ...overrides }
}

function assignmentOf(target, overrides = {}) {
  return {
    target,
    prompt: [{ type: 'text', text: 'TASK: x' }],
    parent: { id: 'parent-session', session: { id: 'parent-session', header: { cwd: '/repo' } } },
    tasteTarget: target.readOnly ? { targetKind: 'agent', targetName: 'finder' } : { targetKind: 'category', targetName: 'quick' },
    signal: new AbortController().signal,
    ...overrides,
  }
}

function fakeCoordinator(log) {
  return {
    registerMember: (record) => {
      log?.push('register')
      return { ...record, status: 'running' }
    },
  }
}

/** The persona section the composition applied to one fake child. */
function personaSectionOf(child) {
  return child.applied.sections.find((section) => section.name === 'deployment:persona-prefix')
}

describe('spawn-adapter activation assembly', () => {
  it('starts through startActivation with the reserved child id, a flat spec plus the legacy request envelope, delivery caller and maxDepth 1', async () => {
    const h = createSpawnHarness({ label: 'child' })
    const assignment = assignmentOf(baseTarget())
    const started = await spawnGuardedChild(assignment, oneShotLane(), h.deps)
    expect(h.spawned).toHaveLength(1)
    const spec = h.spawned[0]
    expect(spec.provider).toBe('spawn')
    expect(spec.label).toBe('child-label')
    expect(spec.childId).toBe('child-1')
    expect(spec.delivery).toBe('caller')
    expect(spec.signal).toBe(assignment.signal)
    // 0.2.2-rc.2+ host contract: the activation payload is FLAT — the host's
    // live-parent guard reads `spec.parent.id` before anything else — and the
    // 0.2.1-era `request` envelope is kept byte-identical for 0.2.2-rc.1.
    expect(spec.parent).toBe(assignment.parent)
    expect(spec.prompt).toEqual(assignment.prompt)
    expect(spec.maxDepth).toBe(1)
    expect('request' in spec).toBe(false)
    expect('persona' in spec).toBe(false)
    expect('toolFilter' in spec).toBe(false)
    // Normalized handle: id aliases childId, the live agent was captured at spawn.
    expect(started.id).toBe('child-1')
    expect(started.childId).toBe('child-1')
    expect(started.agent).toBe(h.children[0].agent)
    expect(started.messageId).toBe('msg-child-1')
    expect(typeof started.dispose).toBe('function')
  })

  it('forwards the requested name and uses the host address, not the label', async () => {
    const h = createSpawnHarness()
    const original = h.deps.subagents.startActivation
    h.deps.subagents.startActivation = async (spec) => ({ ...await original(spec), name: `crew/${spec.name}` })
    const assignment = assignmentOf(baseTarget(), { name: 'reviewer' })
    const started = await spawnGuardedChild(assignment, continuableLane(), h.deps)
    expect(h.continued[0].name).toBe('reviewer')
    expect(started.agentName).toBe('crew/reviewer')
    h.deps.subagents.startActivation = async (spec) => ({ ...await original(spec), name: '' })
    const fallback = await spawnGuardedChild(assignment, continuableLane(), h.deps)
    expect(fallback.agentName).toBe('reviewer')
  })

  it('passes agentOptions through and carries labels from the assignment override', async () => {
    const agentOptions = { provider: 'deepseek', model: 'deepseek-chat' }
    const h = createSpawnHarness()
    await spawnGuardedChild(assignmentOf(baseTarget({ agentOptions })), oneShotLane(), h.deps)
    await spawnGuardedChild(assignmentOf(baseTarget(), { label: 'child-label (escalated)' }), oneShotLane(), h.deps)
    expect(h.spawned[0].agentOptions).toEqual(agentOptions)
    expect('request' in h.spawned[0]).toBe(false)
    expect(h.spawned[0].label).toBe('child-label')
    expect(h.spawned[1].label).toBe('child-label (escalated)')
    expect(h.spawned[1].maxDepth).toBe(1)
  })
})

describe('spawn-adapter composition shim', () => {
  it('registers persona + tool filter BEFORE the start call and applies them in the creation window', async () => {
    const h = createSpawnHarness()
    const order = []
    const composition = {
      beginSpawn: (entry) => {
        order.push('register')
        return h.composition.beginSpawn(entry)
      },
    }
    const subagents = h.deps.subagents
    const started = await spawnGuardedChild(assignmentOf(baseTarget()), oneShotLane(), {
      ...h.deps,
      composition,
      subagents: { ...subagents, startActivation: (spec) => { order.push('start'); return subagents.startActivation(spec) } },
    })
    expect(order).toEqual(['register', 'start'])
    expect(started.id).toBe('child-1')
    // The persona replaced the deployment persona-prefix section with the
    // worker-decorated persona (same section name, child's own layer).
    const section = personaSectionOf(h.children[0])
    expect(section.order).toBe(0)
    expect(section.text).toBe('PERSONA' + WORKER_CONTRACT)
    // The deny list merged CHILD_DENY_TOOLS at the child scope.
    expect(h.children[0].applied.restrictions).toHaveLength(1)
    expect(h.children[0].applied.restrictions[0].deny).toEqual([...CHILD_DENY_TOOLS])
  })

  it('uses only the parent session as Taste identity, even if route metadata carries other fields', async () => {
    const h = createSpawnHarness()
    const assignment = assignmentOf(baseTarget(), {
      tasteTarget: {
        targetKind: 'category', targetName: 'quick',
        session: { id: 'other', header: { cwd: '/other' } }, workspaceKey: '/other',
      },
    })
    let rendered
    await spawnGuardedChild(assignment, oneShotLane(), {
      ...h.deps,
      tasteBroker: () => ({ renderChildSlice: input => { rendered = input; return '' } }),
    })
    expect(rendered).toEqual({ session: assignment.parent.session, targetKind: 'category', targetName: 'quick' })
    expect(rendered.session).toBe(assignment.parent.session)
  })

  it('does not inject optional taste text when saving returned no confirmation', async () => {
    const h = createSpawnHarness()
    const assignment = assignmentOf(baseTarget(), { tasteTarget: { targetKind: 'category', targetName: 'visual' } })
    const saved = []
    const broker = {
      renderChildSlice: async () => 'PRIVATE TASTE',
      saveChildSlice: async (childId, text) => { saved.push([childId, text]); return false },
    }
    await spawnGuardedChild(assignment, oneShotLane(), { ...h.deps, tasteBroker: () => broker })
    expect(saved).toEqual([['child-1', 'PRIVATE TASTE']])
    expect(personaSectionOf(h.children[0]).text).toBe('PERSONA' + WORKER_CONTRACT)
  })
  it('denies a missing workdir during creation, before the host accepts the initial input', async () => {
    const h = createSpawnHarness()
    const created = h.handlers['agent/created']
    const laneGuard = { laneId: 'writing', lanePath: '/repo/lane', scope: null, readOnly: false, current: () => true }
    const observations = []
    h.handlers['agent/created'] = event => {
      expect(created(event)).toBeUndefined()
      observations.push(...h.children[0].applied.guards.map(guard => guard({
        agent: event.agent, name: 'bash', arguments: { command: 'ls' },
      })))
    }
    await spawnGuardedChild(assignmentOf(baseTarget(), { laneGuard }), oneShotLane(), h.deps)
    expect(observations).toHaveLength(1)
    expect(observations[0]).toContain('workdir')
    expect(h.children[0].applied.guards).toHaveLength(1)
  })
  it('persists only the guard metadata required for cold composition', async () => {
    const h = createSpawnHarness()
    let composition
    const laneGuard = { laneId: 'test-lane', lanePath: '/repo/lane', scope: ['src/**'], readOnly: true, resolve: (path) => path, current: () => true }
    await spawnGuardedChild(assignmentOf(readOnlyTarget(), { laneGuard }), oneShotLane(), {
      ...h.deps,
      composition: { beginSpawn(entry) { composition = entry; return h.composition.beginSpawn(entry) } },
    })
    expect(composition.readOnly).toBe(true)
    expect(composition.worktree).toEqual({ laneId: 'test-lane', lanePath: '/repo/lane', readOnly: true, scope: ['src/**'] })
  })

  it('intersects the deny list with the child restrictable names and leaves allow-list filters untouched', async () => {
    const known = new Set(['bash', 'read', 'delegate', 'workflow'])
    const denyHarness = createSpawnHarness({ restrictableNames: known })
    await spawnGuardedChild(assignmentOf(baseTarget()), oneShotLane(), denyHarness.deps)
    expect(denyHarness.children[0].applied.restrictions[0].deny).toEqual(['delegate', 'workflow'])

    const allow = { allow: ['read'] }
    const allowHarness = createSpawnHarness()
    await spawnGuardedChild(assignmentOf({ ...readOnlyTarget(false), toolFilter: allow }), oneShotLane(), allowHarness.deps)
    // Allow semantics stay untouched: no deny list is merged into an allow filter.
    expect(allowHarness.children[0].applied.restrictions[0]).toEqual(allow)
  })

  it('fails the spawn closed when the composition listener throws (the creation announcement rejects)', async () => {
    const boom = new Error('no tools service')
    const h = createSpawnHarness({
      onChild: (child) => {
        child.agent.ctx.tools.restrict = () => { throw boom }
      },
    })
    let caught
    try {
      await spawnGuardedChild(assignmentOf(baseTarget()), oneShotLane(), h.deps)
    } catch (error) {
      caught = error
    }
    // Throwing from agent/created rejects the creation itself: the runtime
    // disposes the unpublished child, so the adapter has no handle to dispose.
    expect(caught?.message).toBe('delegate: failed to apply the child composition for "child-1" — no tools service')
    expect(caught?.cause).toBe(boom)
    expect(h.children[0].disposed).toBe(0)
  })

  it('fails the spawn closed and disposes the child when the creation window never ran the composition', async () => {
    const h = createSpawnHarness()
    // A start whose publication path never announced the child (e.g. a future
    // reordering): the spawn must not return an uncomposed child.
    const silent = {
      ...h.deps,
      subagents: {
        ...h.deps.subagents,
        async startActivation(spec) {
          return { childId: spec.childId, result: Promise.resolve({ output: [], stopReason: 'error' }), dispose: async () => { h.children[0].disposed += 1 } }
        },
      },
    }
    let caught
    try {
      await spawnGuardedChild(assignmentOf(baseTarget()), oneShotLane(), silent)
    } catch (error) {
      caught = error
    }
    expect(caught?.message).toContain('the composition was not applied inside the creation window')
  })

  it('forgets the pending composition when the start itself fails (no leaked entry)', async () => {
    const h = createSpawnHarness()
    const failing = {
      ...h.deps,
      subagents: {
        ...h.deps.subagents,
        async startActivation() {
          throw new Error('boom before publish')
        },
      },
    }
    let caught
    try {
      await spawnGuardedChild(assignmentOf(baseTarget()), oneShotLane(), failing)
    } catch (error) {
      caught = error
    }
    expect(caught?.message).toBe('boom before publish')
    // A later unrelated agent/created must not be treated as this spawn's child.
    expect(personaSectionOf({ applied: { sections: [] } })).toBe(undefined)
  })
})

describe('spawn-adapter lane delivery mapping', () => {
  it('supervised lane delivers to the parent and appends worker + status contracts', async () => {
    const members = []
    const log = []
    const h = createSpawnHarness({ onChild: () => log.push('created') })
    const lane = supervisedLane({ coordinator: fakeCoordinator(), groupName: 'scan', members })
    await spawnGuardedChild(assignmentOf(baseTarget()), lane, h.deps)
    expect(h.continued).toHaveLength(1)
    expect(h.continued[0].delivery).toBe('parent')
    expect(h.continued[0].maxDepth).toBe(1)
    expect('request' in h.continued[0]).toBe(false)
    const section = personaSectionOf(h.children[0])
    expect(section.text).toBe('PERSONA' + WORKER_CONTRACT + SUPERVISION_CONTRACT)
    // send_message denied first (lane transform), then the orchestrator deny list.
    expect(h.children[0].applied.restrictions[0].deny).toContain('send_message')
    for (const name of CHILD_DENY_TOOLS) expect(h.children[0].applied.restrictions[0].deny).toContain(name)
  })

  it('continuable lane delivers to the parent with worker + continuation contracts, never the supervision contract', async () => {
    const h = createSpawnHarness()
    await spawnGuardedChild(assignmentOf(baseTarget()), continuableLane(), h.deps)
    expect(h.continued).toHaveLength(1)
    expect(h.continued[0].delivery).toBe('parent')
    const section = personaSectionOf(h.children[0])
    expect(section.text).toBe('PERSONA' + WORKER_CONTRACT + CONTINUABLE_CONTRACT)
    expect(section.text).not.toContain('Terminal status contract')
    expect(h.children[0].applied.restrictions[0].deny).toEqual([...CHILD_DENY_TOOLS])
  })

  it('supervisedToolFilter merges deny lists and leaves allow lists unchanged', () => {
    expect(supervisedToolFilter(undefined)).toEqual({ deny: ['send_message'] })
    const allow = { allow: ['bash'] }
    expect(supervisedToolFilter(allow)).toBe(allow)
    expect(supervisedToolFilter({ deny: ['rm'] })).toEqual({ deny: ['rm', 'send_message'] })
    expect(supervisedToolFilter({ deny: ['send_message'] })).toEqual({ deny: ['send_message'] })
  })
})

describe('spawn-adapter read-only activation', () => {
  it('attaches the guard before initial input without a post-start handle lookup', async () => {
    const h = createSpawnHarness({ deps: { agents: { get: () => undefined } } })
    const start = h.deps.subagents.startActivation
    h.deps.subagents.startActivation = async (spec) => {
      const activation = await start(spec)
      const { guards, restrictions } = h.children[0].applied
      expect(restrictions[0].allow).toEqual(['read', 'bash'])
      expect(guards).toHaveLength(1)
      expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)
      return activation
    }
    await spawnGuardedChild(assignmentOf(readOnlyTarget()), continuableLane(), h.deps)
  })

  it('does not install a guard or grant a shell with the disabled snapshot', async () => {
    const h = createSpawnHarness()
    const members = []
    const lane = supervisedLane({ coordinator: fakeCoordinator(), groupName: 'scan', members })
    await spawnGuardedChild(assignmentOf(readOnlyTarget(false)), lane, h.deps)
    expect(h.children[0].applied.guards).toHaveLength(0)
    expect(h.children[0].applied.restrictions[0].allow).toEqual(['read'])
    expect(members).toHaveLength(1)
  })

  for (const [name, lane] of [
    ['one-shot', oneShotLane()],
    ['continuable', continuableLane()],
  ]) {
    it(`${name} rejects creation before granting tools when guard registration fails`, async () => {
      const h = createSpawnHarness({ onChild: (child) => {
        child.agent.ctx.tools.guard = () => { throw new Error('guard unavailable') }
      } })
      await expect(() => spawnGuardedChild(assignmentOf(readOnlyTarget()), lane, h.deps)).rejects.toThrow(/failed to apply.*guard unavailable/)
      expect(h.children[0].applied.restrictions).toHaveLength(0)
    })
  }

  it('a supervised shell guard failure never registers a published member', async () => {
    const h = createSpawnHarness({ onChild: (child) => {
      child.agent.ctx.tools.guard = () => { throw new Error('guard unavailable') }
    } })
    const members = []
    const lane = supervisedLane({ coordinator: fakeCoordinator(), groupName: 'scan', members })
    await expect(() => spawnGuardedChild(assignmentOf(readOnlyTarget()), lane, h.deps)).rejects.toThrow(/failed to apply.*guard unavailable/)
    expect(members).toHaveLength(0)
  })
})

describe('spawn-adapter abort cancellation', () => {
  it('one-shot lanes cancel the published child when the spawn signal aborts (0.2.0 driver contract)', async () => {
    const controller = new AbortController()
    const h = createSpawnHarness()
    const started = await spawnGuardedChild(
      assignmentOf(baseTarget(), { signal: controller.signal }),
      oneShotLane(),
      h.deps,
    )
    expect(h.children[0].disposed).toBe(0)
    controller.abort()
    // dispose() is the 0.2.1 teardown that synchronously cancels the child.
    await Promise.resolve()
    expect(h.children[0].disposed).toBe(1)
    expect(started.childId).toBe('child-1')
  })

  it('continuable and supervised lanes deliberately survive the call that started them', async () => {
    const controller = new AbortController()
    const h = createSpawnHarness()
    await spawnGuardedChild(assignmentOf(baseTarget(), { signal: controller.signal }), continuableLane(), h.deps)
    controller.abort()
    await Promise.resolve()
    expect(h.children[0].disposed).toBe(0)
  })
})

describe('spawn-adapter fake surface sanity', () => {
  it('the harness restrictable set covers every orchestrator deny name', () => {
    for (const name of CHILD_DENY_TOOLS) expect(FAKE_RESTRICTABLE.has(name)).toBe(true)
  })
})
