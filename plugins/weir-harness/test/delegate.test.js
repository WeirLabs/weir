import { flushAudit } from '../src/shared/audit.js'
import assert from 'node:assert/strict'
import { describe, expect, it } from './helpers.js'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CURATED_AGENTS } from '../src/delegate/agents.js'
import { DEFAULT_CATEGORIES } from '../src/delegate/categories.js'
import { parseEscalation } from '../src/delegate/escalate.js'
import { createGroupCoordinator } from '../src/delegate/group-coordinator.js'
import { modelFamily, pickVariant } from '../src/delegate/target-resolver.js'
import { resolveTargetRoute, rungResolves, snapshotProviders } from '../src/delegate/resolver.js'
import { delegatePlan } from '../src/delegate/arguments.js'
import { createDelegateTool, supervisedToolFilter, DELEGATE_DESCRIPTION } from '../src/delegate/tool.js'
import { apply, readOnlyShellName } from '../src/delegate/index.js'
import { FALLBACK_TABLES } from '../src/delegate/whitelist-defaults.js'
import { CHILD_DENY_TOOLS, CONTINUABLE_CONTRACT, WORKER_CONTRACT } from '../src/shared/child-scope.js'
import { createHandlerRecorder, createSpawnHarness } from './helpers/spawn-harness.js'
import { createChildReplayIO } from '../src/delegate/child-replay-io.js'
import { parentSelection, seedChild, childHistory } from './helpers/child-admission.js'
const profile = () => ({ home: mkdtempSync(join(tmpdir(), 'profile-')), name: 'test' })
const cwdForTest = () => mkdtempSync(join(tmpdir(), 'workspace-'))
function registerParents(registered, parents, selection) {
  for (const tool of registered) {
    const execute = tool.execute
    tool.execute = (args, exec) => {
      parents.set(exec.agent.id, exec.agent)
      selection.register(exec.agent)
      return execute.call(tool, args, exec)
    }
  }
}
import { DOCTRINE_SECTION_ORDER } from '../src/core/doctrine.js'
import {
  DELEGATE_TARGETS_SECTION_NAME,
  DELEGATE_TARGETS_SECTION_ORDER_OFFSET,
  DELEGATE_TARGETS_VARIABLE_NAME,
} from '../src/delegate/targets.js'
/** Mutable settings service with an onChange broadcast (mirrors lsp.test.js).
 * Sections start undefined so the existing fallback semantics stay observable;
 * commit() publishes one section change to every subscriber, exactly like the
 * real service does on loader/volatile-update. Shared by both harnesses below. */
// The real settings service publishes the product defaults beside the user's
// list keys (they come from the plugin's own data file, not from any config
// row). A stub that omitted them would test a state the product cannot reach.
function withDefaults(section) {
  return { ready: true, defaults: FALLBACK_TABLES, ...section }
}

function liveSettings(initial = {}) {
  const listeners = new Set()
  const sections = { delegate: undefined, ...initial, robash: withDefaults(initial.robash) }
  return {
    service: {
      get: key => sections[key],
      onChange: (callback) => {
        listeners.add(callback)
        return () => listeners.delete(callback)
      },
    },
    commit(section, value) {
      sections[section] = section === 'robash' ? withDefaults(value) : value
      for (const callback of listeners) callback()
    },
    listenerCount: () => listeners.size,
  }
}

describe('resolver', () => {
  const snapshot = new Map([
    ['deepseek', ['deepseek-chat', 'deepseek-reasoner']],
    ['empty-catalog', null],
  ])

  it('resolves the first resolvable rung', () => {
    const category = {
      chain: [
        { provider: 'absent', model: 'x' },
        { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
      ],
    }
    const route = resolveTargetRoute(category, snapshot, false)
    expect(route.kind).toBe('resolved')
    expect(route.provider).toBe('deepseek')
    expect(route.model).toBe('deepseek-chat')
    expect(route.reasoningEffort).toBe('low')
  })

  it('inherits when the chain is empty', () => {
    expect(resolveTargetRoute({ chain: [] }, snapshot, false).kind).toBe('inherited')
  })

  it('reports unavailable when no rung resolves', () => {
    const route = resolveTargetRoute({ chain: [{ provider: 'absent', model: 'x' }] }, snapshot, false)
    expect(route.kind).toBe('unavailable')
    expect(route.reason).toContain('absent/x')
  })

  it('treats null catalogs as unconstrained', () => {
    expect(rungResolves({ provider: 'empty-catalog', model: 'anything' }, snapshot)).toBe(true)
  })

  it('enforces gateModels unless the user configured the category', () => {
    const category = { chain: [], gateModels: ['gpt-6-astra'] }
    expect(resolveTargetRoute(category, snapshot, false).kind).toBe('unavailable')
    expect(resolveTargetRoute(category, snapshot, true).kind).toBe('inherited')
  })

  it('snapshots providers with catalog failure tolerance', async () => {
    const llm = {
      listProviders: () => [{ id: 'a' }, { id: 'b' }],
      listModels: async (provider) => (provider === 'a' ? [{ id: 'm1' }] : Promise.reject(new Error('no catalog'))),
    }
    const snap = await snapshotProviders(llm)
    expect(snap.get('a')).toEqual(['m1'])
    expect(snap.get('b')).toBeNull()
  })
})

describe('families', () => {
  it('detects families from model ids', () => {
    expect(modelFamily('claude-opus-5-5')).toBe('mechanics')
    expect(modelFamily('kimi-k3')).toBe('mechanics')
    expect(modelFamily('gpt-6-astra')).toBe('principle')
    expect(modelFamily('deepseek-chat')).toBe('neutral')
    expect(modelFamily(undefined)).toBe('neutral')
  })

  it('picks variants with default fallback', () => {
    const append = { default: 'd', mechanics: 'm', principle: 'p' }
    expect(pickVariant(append, 'mechanics')).toBe('m')
    expect(pickVariant(append, 'principle')).toBe('p')
    expect(pickVariant(append, 'neutral')).toBe('d')
    expect(pickVariant('plain', 'mechanics')).toBe('plain')
    expect(pickVariant({ default: 'd' }, 'mechanics')).toBe('d')
  })
})

describe('escalate', () => {
  it('parses a first-line escalation with findings', () => {
    const parsed = parseEscalation('ESCALATE: deep-plus\nI read X and cannot settle Y.')
    expect(parsed.target).toBe('deep-plus')
    expect(parsed.findings).toContain('cannot settle Y')
  })

  it('ignores non-escalations and mid-text mentions', () => {
    expect(parseEscalation('all done')).toBeNull()
    expect(parseEscalation('result\nESCALATE: deep-plus')).toBeNull()
  })
})

describe('delegatePlan', () => {
  it('accepts a single category call', () => {
    const { items } = delegatePlan({ category: 'quick', prompt: 'TASK: fix typo' })
    expect(items).toHaveLength(1)
    expect(items[0].category).toBe('quick')
  })

  it('rejects prompt+tasks together', () => {
    expect(() => delegatePlan({ prompt: 'x', tasks: [{ prompt: 'y', agent: 'finder' }] })).toThrow(/either prompt/)
  })

  it('rejects items with both or neither target', () => {
    expect(() => delegatePlan({ tasks: [{ prompt: 'x', category: 'quick', agent: 'finder' }] })).toThrow(/exactly one/)
    expect(() => delegatePlan({ tasks: [{ prompt: 'x' }] })).toThrow(/exactly one/)
  })

  it('rejects model with category', () => {
    expect(() => delegatePlan({ category: 'quick', prompt: 'x', model: 'm' })).toThrow(/model conflicts with category/)
  })

  it('caps batch size', () => {
    const tasks = Array.from({ length: 17 }, (_, i) => ({ prompt: `t${i}`, agent: 'finder' }))
    expect(() => delegatePlan({ tasks })).toThrow(/capped at 16/)
  })

  it('inherits top-level options into items', () => {
    const { items: [item] } = delegatePlan({
      tasks: [{ prompt: 'x', category: 'quick' }],
      load_skills: ['debugging'],
      task_summary: 'batch label',
    })
    expect(item.load_skills).toEqual(['debugging'])
    expect(item.task_summary).toBe('batch label')
  })

  it('passes an item-level mode through over the top-level value', () => {
    const { items: [a, b] } = delegatePlan({
      mode: 'continuable',
      tasks: [
        { prompt: 'x', category: 'quick', mode: 'one-shot' },
        { prompt: 'y', category: 'quick' },
      ],
    })
    expect(a.mode).toBe('one-shot')
    expect(b.mode).toBe('continuable')
  })

  it('rejects an unknown mode value', () => {
    expect(() => delegatePlan({ category: 'quick', prompt: 'x', mode: 'sticky' })).toThrow(/unknown mode/)
  })
})

describe('delegate tool', () => {
  function fakeExec(depth = 0) {
    return {
      agent: {
        id: 'parent-session',
        session: {
          id: 'parent-session', header: { delegationDepth: depth, cwd: '/ws' },
          requestContext: () => undefined,
        },
      },
      signal: new AbortController().signal,
    }
  }

  /** DSH 0.2.1 spawn double: every lane enters startActivation. */
  function fakeDeps(overrides = {}) {
    const h = createSpawnHarness({
      childIdFor: (n) => `child-${n}`,
      deps: {
        resolveTarget: async (item) => ({
          persona: 'persona',
          label: item.name ?? 'child',
          ...(item.agent ? { readOnly: true, robash: { enabled: false }, toolFilter: { allow: ['read'] } } : {}),
        }),
      },
    })
    return {
      ...h.deps,
      spawned: h.spawned,
      continued: h.continued,
      interrupted: h.interrupted,
      children: h.children,
      ...(overrides.resolveTarget ? { resolveTarget: overrides.resolveTarget } : {}),
      jobs: overrides.jobs,
      ...(overrides.agents ? { agents: overrides.agents } : {}),
      robash: overrides.robash,
    }
  }

  it('starts an ordinary foreground batch concurrently and renders results in input order', async () => {
    const deps = fakeDeps()
    const original = deps.subagents.startActivation
    const pending = new Map()
    const started = new Map()
    for (const name of ['first', 'second', 'third']) {
      let release
      let announce
      const result = new Promise((resolve) => { release = resolve })
      started.set(name, new Promise((resolve) => { announce = resolve }))
      pending.set(name, { release, announce, result })
    }
    deps.subagents.startActivation = async (spec) => {
      const activation = await original(spec)
      const gate = pending.get(spec.label)
      gate.announce()
      return { ...activation, result: gate.result }
    }
    const tool = createDelegateTool(deps)
    const execution = tool.execute({
      tasks: ['first', 'second', 'third'].map((name) => ({ category: 'quick', prompt: `TASK: ${name}`, name })),
    }, fakeExec())
    execution.catch(() => {})

    await Promise.all(started.values())
    expect(deps.spawned.toSorted((a, b) => a.childId.localeCompare(b.childId)).map(spec => spec.label)).toEqual(['first', 'second', 'third'])

    let settled = false
    execution.then(() => { settled = true })
    for (const [name, text] of [['third', 'third done'], ['second', 'second done']]) {
      pending.get(name).release({ output: [{ type: 'text', text }], stopReason: 'completed' })
    }
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    pending.get('first').release({ output: [{ type: 'text', text: 'first done' }], stopReason: 'completed' })

    const value = await execution
    expect(value.results.map((result) => [result.label, result.text])).toEqual([
      ['first', 'first done'],
      ['second', 'second done'],
      ['third', 'third done'],
    ])
    const rendered = tool.output.render({}, value)[0].text
    expect(rendered.indexOf('first done') < rendered.indexOf('second done')).toBe(true)
    expect(rendered.indexOf('second done') < rendered.indexOf('third done')).toBe(true)
  })

  it('returns an item error for a failed batch spawn without losing sibling reports', async () => {
    const deps = fakeDeps()
    const original = deps.subagents.startActivation
    deps.subagents.startActivation = async (spec) => {
      if (spec.label === 'broken') throw new Error('spawn exploded')
      return original(spec)
    }
    const tool = createDelegateTool(deps)
    const value = await tool.execute({
      tasks: [
        { category: 'quick', prompt: 'TASK: before', name: 'before' },
        { category: 'quick', prompt: 'TASK: broken', name: 'broken' },
        { category: 'quick', prompt: 'TASK: after', name: 'after' },
      ],
    }, fakeExec())

    expect(value.background).toBe(false)
    expect(value.results.map((result) => [result.label, result.status, result.text])).toEqual([
      ['before', 'completed', 'done the thing'],
      ['broken', 'error', 'spawn exploded'],
      ['after', 'completed', 'done the thing'],
    ])
    expect('id' in value.results[1]).toBe(false)
    expect('childId' in value.results[1]).toBe(false)
    const rendered = tool.output.render({}, value)[0].text
    expect(rendered).toContain('## broken — error')
    expect(rendered).toContain('spawn exploded')
    expect(rendered.indexOf('## before')).toBeGreaterThanOrEqual(0)
    expect(rendered.indexOf('## before') < rendered.indexOf('## broken')).toBe(true)
    expect(rendered.indexOf('## broken') < rendered.indexOf('## after')).toBe(true)
  })

  it('uses a resolved target label for later failures and the request target when resolution itself fails', async () => {
    const deps = fakeDeps({
      resolveTarget: async (item) => {
        if (item.category === 'missing') throw new Error('target unavailable')
        return { persona: 'persona', label: `resolved-${item.category}` }
      },
    })
    const original = deps.subagents.startActivation
    deps.subagents.startActivation = async (spec) => {
      if (spec.label === 'resolved-quick') throw new Error('post-resolution spawn failed')
      return original(spec)
    }
    const tool = createDelegateTool(deps)
    const value = await tool.execute({
      tasks: [
        { category: 'quick', prompt: 'TASK: spawn failure' },
        { category: 'missing', prompt: 'TASK: resolve failure' },
        { category: 'deep', prompt: 'TASK: sibling' },
      ],
    }, fakeExec())

    expect(value.results.map((result) => [result.label, result.status, result.text])).toEqual([
      ['resolved-quick', 'error', 'post-resolution spawn failed'],
      ['missing', 'error', 'target unavailable'],
      ['resolved-deep', 'completed', 'done the thing'],
    ])
    expect(value.results.slice(0, 2).every((result) => !('id' in result) && !('childId' in result))).toBe(true)
  })

  it('shares caller cancellation across a batch and waits for every child to settle', async () => {
    const controller = new AbortController()
    const deps = fakeDeps()
    const original = deps.subagents.startActivation
    const ready = Promise.withResolvers()
    deps.subagents.startActivation = async (spec) => {
      const activation = await original(spec)
      if (deps.spawned.length === 2) ready.resolve()
      return {
        ...activation,
        result: new Promise((resolve) => {
          spec.signal.addEventListener('abort', () => resolve({
            output: [{ type: 'text', text: `${spec.label} cancelled` }],
            stopReason: 'aborted',
          }), { once: true })
        }),
      }
    }
    const tool = createDelegateTool(deps)
    const execution = tool.execute({
      tasks: [
        { category: 'quick', prompt: 'TASK: a', name: 'a' },
        { category: 'quick', prompt: 'TASK: b', name: 'b' },
      ],
    }, { ...fakeExec(), signal: controller.signal })
    await ready.promise
    expect(deps.spawned).toHaveLength(2)
    expect(deps.spawned.every((spec) => spec.signal === controller.signal)).toBe(true)

    controller.abort()
    const value = await execution
    expect(deps.children.map((child) => child.disposed)).toEqual([1, 1])
    expect(value.results.map((result) => [result.label, result.status, result.text])).toEqual([
      ['a', 'aborted', 'a cancelled'],
      ['b', 'aborted', 'b cancelled'],
    ])
  })

  it('keeps sibling reports when one batch child rejects during settlement', async () => {
    const deps = fakeDeps()
    const original = deps.subagents.startActivation
    deps.subagents.startActivation = async (spec) => {
      const activation = await original(spec)
      if (spec.label === 'settle-fails') {
        return { ...activation, result: Promise.reject(new Error('child execution failed')) }
      }
      return activation
    }
    const tool = createDelegateTool(deps)
    const value = await tool.execute({
      tasks: [
        { category: 'quick', prompt: 'TASK: before', name: 'before' },
        { category: 'quick', prompt: 'TASK: settle', name: 'settle-fails' },
        { category: 'quick', prompt: 'TASK: after', name: 'after' },
      ],
    }, fakeExec())

    expect(value.results.map((result) => [result.label, result.status, result.text])).toEqual([
      ['before', 'completed', 'done the thing'],
      ['settle-fails', 'error', 'child execution failed'],
      ['after', 'completed', 'done the thing'],
    ])
    const rendered = tool.output.render({}, value)[0].text
    expect(rendered).toContain('## settle-fails — error')
    expect(rendered).toContain('child execution failed')
    expect(rendered).toContain('## after — completed')
  })

  it('preserves whole-call errors for single-prompt start and settlement failures', async () => {
    const startDeps = fakeDeps()
    startDeps.subagents.startActivation = async () => { throw new Error('single start failed') }
    await expect(async () => createDelegateTool(startDeps).execute({ category: 'quick', prompt: 'TASK: x' }, fakeExec())).rejects.toThrow(/single start failed/)

    const settleDeps = fakeDeps()
    const original = settleDeps.subagents.startActivation
    settleDeps.subagents.startActivation = async (spec) => ({
      ...await original(spec),
      result: Promise.reject(new Error('single settlement failed')),
    })
    await expect(async () => createDelegateTool(settleDeps).execute({ category: 'quick', prompt: 'TASK: x' }, fakeExec())).rejects.toThrow(/single settlement failed/)
  })

  it('spawns a foreground child and returns its text', async () => {
    const deps = fakeDeps()
    const tool = createDelegateTool(deps)
    const result = await tool.execute({ category: 'quick', prompt: 'TASK: fix' }, fakeExec())
    expect(result.background).toBe(false)
    expect(result.results).toHaveLength(1)
    expect(result.results[0].text).toBe('done the thing')
    expect(deps.spawned[0].maxDepth).toBe(1)
    expect(deps.spawned[0].delivery).toBe('caller')
    expect(deps.spawned[0].childId).toBe('child-1')
    // The composition shim put the worker persona into the child's persona
    // section and merged the orchestrator-only deny list into its tools.
    const section = deps.children[0].applied.sections.find((entry) => entry.name === 'deployment:persona-prefix')
    expect(section.text).toBe('persona' + WORKER_CONTRACT)
    expect(deps.children[0].applied.restrictions[0].deny).toEqual([...CHILD_DENY_TOOLS])
  })

  it('refuses delegation from a child session', async () => {
    const tool = createDelegateTool(fakeDeps())
    await expect(async () => tool.execute({ category: 'quick', prompt: 'x' }, fakeExec(1))).rejects.toThrow(/depth limit/)
  })

  it('registers a background job and returns its id', async () => {
    const started = []
    const deps = fakeDeps({
      jobs: {
        start(spec) {
          started.push(spec)
          return 'subagent-7'
        },
      },
    })
    const tool = createDelegateTool(deps)
    const result = await tool.execute({ agent: 'finder', prompt: 'TASK: find', run_in_background: true }, fakeExec())
    expect(result.background).toBe(true)
    expect(result.jobs[0].job_id).toBe('subagent-7')
    expect(started[0].kind).toBe('subagent')
    expect(started[0].owner).toBe('parent-session')
  })

  it('fails background calls without a jobs registry', async () => {
    const tool = createDelegateTool(fakeDeps({ jobs: undefined }))
    await expect(async () =>
      tool.execute({ agent: 'finder', prompt: 'x', run_in_background: true }, fakeExec()),
    ).rejects.toThrow(/background jobs are unavailable/)
  })

  it('respawns once on ESCALATE with findings', async () => {
    const deps = fakeDeps()
    const calls = []
    const original = deps.subagents.startActivation
    deps.subagents.startActivation = async (spec) => {
      calls.push(spec)
      const activation = await original(spec)
      return {
        ...activation,
        result: Promise.resolve({
          output: [{ type: 'text', text: calls.length === 1 ? 'ESCALATE: deep-plus\nfound the boundary' : 'settled properly' }],
          stopReason: 'completed',
        }),
      }
    }
    const tool = createDelegateTool(deps)
    const result = await tool.execute({ category: 'deep', prompt: 'TASK: decide' }, fakeExec())
    expect(result.results[0].escalated).toBe('deep-plus')
    expect(result.results[0].text).toBe('settled properly')
    expect(calls).toHaveLength(2)
    expect(calls[1].label).toContain('(escalated)')
    expect(calls[1].prompt.at(-1).text).toContain('found the boundary')
  })

  for (const [role, stopReason, marker] of [
    [{ agent: 'finder' }, 'completed', 'deep-plus'],
    [{ category: 'deep' }, 'aborted', 'deep-plus'],
    [{ category: 'deep' }, 'completed', 'quick'],
  ]) {
    it(`does not auto-respawn ${role.agent ?? role.category} (${stopReason}, ${marker})`, async () => {
      const activations = []
      const deps = fakeDeps()
      const original = deps.subagents.startActivation
      deps.subagents.startActivation = async (spec) => {
        activations.push(spec.label)
        return { ...await original(spec), result: Promise.resolve({
          output: [{ type: 'text', text: `ESCALATE: ${marker}\nreview note` }], stopReason,
        }) }
      }
      const result = await createDelegateTool(deps).execute({ ...role, prompt: 'Review the note' }, fakeExec())
      assert.equal(activations.length, 1)
      assert.equal(result.results[0].escalated, undefined)
      assert.equal(result.results[0].status, stopReason)
    })
  }
})

describe('delegate continuable mode', () => {
  function fakeExec(depth = 0) {
    return {
      agent: {
        id: 'parent-session',
        session: {
          id: 'parent-session', header: { delegationDepth: depth, cwd: '/ws' },
          requestContext: () => undefined,
        },
      },
      signal: new AbortController().signal,
    }
  }

  /** DSH 0.2.1 spawn double: child-c<N> ids keep the continuable assertions stable. */
  function fakeDeps(overrides = {}) {
    const h = createSpawnHarness({
      childIdFor: (n) => `child-c${n}`,
      deps: {
        resolveTarget: async (item) => ({
          persona: 'persona',
          label: item.name ?? 'child',
          ...(item.agent ? { readOnly: true, robash: { enabled: false }, toolFilter: { allow: ['read'] } } : {}),
        }),
      },
    })
    return {
      ...h.deps,
      spawned: h.spawned,
      continued: h.continued,
      interrupted: h.interrupted,
      children: h.children,
      ...(overrides.resolveTarget ? { resolveTarget: overrides.resolveTarget } : {}),
      jobs: overrides.jobs,
      ...(overrides.agents ? { agents: overrides.agents } : {}),
      robash: overrides.robash,
    }
  }

  // --- The three mutexes (design D1/D4): rejected at the execute entry,
  // before any preflight/spawn, with zero child leakage. ------------------

  it('rejects continuable combined with run_in_background, at either level, before any spawn', async () => {
    const deps = fakeDeps()
    const tool = createDelegateTool(deps)
    await expect(async () =>
      tool.execute({ category: 'quick', prompt: 'x', mode: 'continuable', run_in_background: true }, fakeExec()),
    ).rejects.toThrow(/mode "continuable" and run_in_background cannot be combined/)
    await expect(async () =>
      tool.execute({ run_in_background: true, tasks: [{ category: 'quick', prompt: 'x', mode: 'continuable' }] }, fakeExec()),
    ).rejects.toThrow(/mode "continuable" and run_in_background cannot be combined/)
    expect(deps.spawned).toHaveLength(0)
    expect(deps.continued).toHaveLength(0)
  })

  it('rejects mode combined with group — even explicit one-shot — before any spawn', async () => {
    const deps = fakeDeps()
    const tool = createDelegateTool(deps)
    await expect(async () =>
      tool.execute({ group: 'g', mode: 'continuable', tasks: [{ category: 'quick', prompt: 'x' }] }, fakeExec()),
    ).rejects.toThrow(/mode and group cannot be combined/)
    await expect(async () =>
      tool.execute({ group: 'g', mode: 'one-shot', tasks: [{ category: 'quick', prompt: 'x' }] }, fakeExec()),
    ).rejects.toThrow(/mode and group cannot be combined/)
    await expect(async () =>
      tool.execute({ group: 'g', tasks: [{ category: 'quick', prompt: 'x', mode: 'continuable' }] }, fakeExec()),
    ).rejects.toThrow(/mode and group cannot be combined/)
    expect(deps.spawned).toHaveLength(0)
    expect(deps.continued).toHaveLength(0)
  })

  it('rejects an explicit group name with the reserved lane: prefix before any spawn (resumable-lane-workers D3/D5)', async () => {
    const deps = fakeDeps()
    const tool = createDelegateTool(deps)
    await expect(async () =>
      tool.execute({ group: 'lane:fix-001', tasks: [{ category: 'quick', prompt: 'x' }] }, fakeExec()),
    ).rejects.toThrow(/reserved "lane:" prefix/)
    expect(deps.spawned).toHaveLength(0)
    expect(deps.continued).toHaveLength(0)
  })

  it('still rejects mode combined with group when a lane is named (D5)', async () => {
    const deps = fakeDeps()
    const tool = createDelegateTool(deps)
    await expect(async () =>
      tool.execute({ group: 'g', mode: 'continuable', worktree: 'lane-1', tasks: [{ category: 'quick', prompt: 'x' }] }, fakeExec()),
    ).rejects.toThrow(/mode and group cannot be combined/)
    expect(deps.spawned).toHaveLength(0)
    expect(deps.continued).toHaveLength(0)
  })

  it('rejects an unknown mode value', async () => {
    const tool = createDelegateTool(fakeDeps())
    await expect(async () =>
      tool.execute({ category: 'quick', prompt: 'x', mode: 'sticky' }, fakeExec()),
    ).rejects.toThrow(/unknown mode/)
  })

  // --- Lane selection and the return contract (design D2). ---------------

  it('dispatches a continuable child and returns its childId immediately', async () => {
    const deps = fakeDeps()
    const tool = createDelegateTool(deps)
    const value = await tool.execute({ category: 'quick', prompt: 'TASK: x', mode: 'continuable', name: 'alpha' }, fakeExec())
    expect(value).toEqual({ continuable: true, children: [{ childId: 'child-c1', label: 'alpha', name: 'alpha', agent: 'alpha' }] })
    expect(deps.spawned).toHaveLength(0) // the one-shot lane stays untouched
    expect(deps.continued).toHaveLength(1)
    const spec = deps.continued[0]
    expect(spec.provider).toBe('spawn')
    expect(spec.label).toBe('alpha')
    expect(spec.name).toBe('alpha')
    expect(spec.delivery).toBe('parent')
    expect('request' in spec).toBe(false)
    expect(spec.maxDepth).toBe(1)
    // worker + continuation contracts land as the child persona section;
    // NEVER the supervised terminal-status contract
    const section = deps.children[0].applied.sections.find((entry) => entry.name === 'deployment:persona-prefix')
    expect(section.text).toBe('persona' + WORKER_CONTRACT + CONTINUABLE_CONTRACT)
    expect(section.text).not.toContain('Terminal status contract')
    // the child→parent channel stays closed via the common deny list
    expect(deps.children[0].applied.restrictions[0].deny).toEqual([...CHILD_DENY_TOOLS])
    const rendered = tool.output.render({}, value)[0].text
    expect(rendered).toContain('continuable')
    expect(rendered).toContain('agent: alpha, childId: child-c1')
    expect(rendered).toContain('send_message({ agent: "alpha", message })')
    expect(rendered).not.toContain('list_agents')
    expect(rendered).toContain('settlement notice')
  })

  it('starts mixed batches concurrently and orders both result projections by input', async () => {
    const deps = fakeDeps()
    const original = deps.subagents.startActivation
    const gates = new Map()
    for (const name of ['one-a', 'cont-a', 'one-b', 'cont-b']) {
      let release
      let announce
      const gate = new Promise((resolve) => { release = resolve })
      const started = new Promise((resolve) => { announce = resolve })
      gates.set(name, { release, announce, gate, started })
    }
    deps.subagents.startActivation = async (spec) => {
      const activation = await original(spec)
      const gate = gates.get(spec.label)
      gate.announce()
      if (spec.delivery === 'caller') return { ...activation, result: gate.gate }
      await gate.gate
      return activation
    }
    const tool = createDelegateTool(deps)
    const execution = tool.execute({
      tasks: [
        { category: 'quick', prompt: 'TASK: one a', name: 'one-a' },
        { category: 'deep', prompt: 'TASK: cont a', name: 'cont-a', mode: 'continuable' },
        { category: 'quick', prompt: 'TASK: one b', name: 'one-b' },
        { category: 'deep', prompt: 'TASK: cont b', name: 'cont-b', mode: 'continuable' },
      ],
    }, fakeExec())

    await Promise.all([...gates.values()].map(gate => gate.started))
    expect([...gates.keys()].filter((name) => deps.spawned.some((spec) => spec.label === name) || deps.continued.some((spec) => spec.label === name))).toEqual(['one-a', 'cont-a', 'one-b', 'cont-b'])

    let settled = false
    execution.then(() => { settled = true })
    gates.get('cont-b').release()
    gates.get('cont-a').release()
    gates.get('one-b').release({ output: [{ type: 'text', text: 'one b done' }], stopReason: 'completed' })
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    gates.get('one-a').release({ output: [{ type: 'text', text: 'one a done' }], stopReason: 'completed' })
    const value = await execution

    const contA = deps.continued.find((spec) => spec.label === 'cont-a').childId
    const contB = deps.continued.find((spec) => spec.label === 'cont-b').childId
    expect(value.children).toEqual([
      { childId: contA, label: 'cont-a', name: 'cont-a', agent: 'cont-a' },
      { childId: contB, label: 'cont-b', name: 'cont-b', agent: 'cont-b' },
    ])
    expect(value.results.map((result) => [result.label, result.text])).toEqual([
      ['one-a', 'one a done'],
      ['one-b', 'one b done'],
    ])
    const rendered = tool.output.render({}, value)[0].text
    expect(rendered.indexOf(contA) < rendered.indexOf(contB)).toBe(true)
    expect(rendered.indexOf('one a done') < rendered.indexOf('one b done')).toBe(true)
  })

  it('does not manufacture child ids when starts reject', async () => {
    const deps = fakeDeps()
    const start = deps.subagents.startActivation
    deps.subagents.startActivation = async (spec) => {
      if (spec.label === 'unpublished') throw new Error('spawn failed before publication')
      return start(spec)
    }
    const tool = createDelegateTool(deps)
    const result = await tool.execute({ tasks: [
      { category: 'quick', prompt: 'TASK: sibling', name: 'sibling' },
      { category: 'quick', prompt: 'TASK: unpublished', name: 'unpublished', mode: 'continuable' },
      { category: 'quick', prompt: 'TASK: healthy', name: 'healthy', mode: 'continuable' },
    ] }, fakeExec())
    expect(result.results.map(({ status }) => status)).toEqual(['completed'])
    expect(result.children.map(({ status }) => status)).toEqual(['error', undefined])
    expect('childId' in result.children[0]).toBe(false)
    expect(result.children[1].childId).toBe(deps.continued[0].childId)
    expect(deps.interrupted).toHaveLength(0)
  })

  it('keeps resolve and capacity failures item-local without child ids or sibling cancellation', async () => {
    const deps = fakeDeps({
      resolveTarget: async (item) => {
        if (item.name === 'resolve-cont') throw new Error('continuable target unavailable')
        return { persona: 'persona', label: item.name }
      },
    })
    const original = deps.subagents.startActivation
    deps.subagents.startActivation = async (spec) => {
      if (spec.label === 'capacity-cont') {
        const error = new Error('subagent limit reached (active child limit: 8)')
        error.code = 'ACTIVATION_LIMIT_REACHED'
        throw error
      }
      return original(spec)
    }
    const tool = createDelegateTool(deps)
    const value = await tool.execute({
      tasks: [
        { category: 'quick', prompt: 'TASK: resolve', name: 'resolve-cont', mode: 'continuable' },
        { category: 'quick', prompt: 'TASK: sibling', name: 'one-shot-ok' },
        { category: 'quick', prompt: 'TASK: capacity', name: 'capacity-cont', mode: 'continuable' },
        { category: 'quick', prompt: 'TASK: healthy', name: 'healthy-cont', mode: 'continuable' },
      ],
    }, fakeExec())

    expect(value.children.map((child) => [child.label, child.status ?? 'started'])).toEqual([
      ['resolve-cont', 'error'],
      ['capacity-cont', 'error'],
      ['healthy-cont', 'started'],
    ])
    expect(value.children[0].text).toBe('continuable target unavailable')
    expect(value.children[1].text).toContain('continuable capacity exhausted')
    expect(value.children.slice(0, 2).every((child) => !('childId' in child))).toBe(true)
    expect(value.children[2].childId).toBe(deps.continued[0].childId)
    expect(value.results.map((result) => [result.label, result.status])).toEqual([['one-shot-ok', 'completed']])
    expect(deps.interrupted).toHaveLength(0)
    const rendered = tool.output.render({}, value)[0].text
    expect(rendered).toContain('continuable target unavailable')
    expect(rendered).toContain('continuable capacity exhausted')
    expect(rendered).not.toContain('(undefined)')
  })

  it('lets an item-level mode override the call level in both directions (levels need not agree)', async () => {
    const deps = fakeDeps()
    const tool = createDelegateTool(deps)
    const value = await tool.execute({
      mode: 'continuable',
      tasks: [
        { category: 'quick', prompt: 'TASK: a', mode: 'one-shot' },
        { category: 'quick', prompt: 'TASK: b' },
      ],
    }, fakeExec())
    // the first item overrode back to one-shot (awaited result); the second
    // inherited the call-level continuable mode.
    expect(value.results).toHaveLength(1)
    expect(value.children).toHaveLength(1)
    expect(deps.spawned).toHaveLength(1)
    expect(deps.continued).toHaveLength(1)
  })

  // --- Capacity and teardown failure semantics (design D3/D5). -----------

  it('wraps ACTIVATION_LIMIT_REACHED into an explicit capacity error (no queue, no downgrade, no published child)', async () => {
    const deps = fakeDeps()
    deps.subagents.startActivation = async () => {
      const error = new Error('subagent limit reached (active child limit: 8); wait for an existing child to finish or complete this work with the current agents')
      error.code = 'ACTIVATION_LIMIT_REACHED'
      throw error
    }
    const tool = createDelegateTool(deps)
    const error = await tool.execute({ category: 'quick', prompt: 'x', mode: 'continuable' }, fakeExec()).then(
      () => { throw new Error('expected a rejection') },
      (caught) => caught,
    )
    expect(error.message).toContain('continuable capacity exhausted')
    expect(error.message).toContain('active child limit: 8')
    expect(error.message).toContain('one-shot')
    expect(error.message).toContain('wait for a resident continuable child to settle')
    expect(deps.interrupted).toHaveLength(0) // nothing was published, nothing to interrupt
  })

  it('the tool surface documents the mode option as an object-rooted enum at both levels', () => {
    const tool = createDelegateTool(fakeDeps())
    expect(tool.parameters.type).toBe('object')
    expect(tool.parameters.properties.mode.enum).toEqual(['one-shot', 'continuable'])
    expect(tool.parameters.properties.tasks.items.properties.mode.enum).toEqual(['one-shot', 'continuable'])
    expect(DELEGATE_DESCRIPTION).toContain("'continuable'")
    expect(DELEGATE_DESCRIPTION).toContain('mode never combines with group')
    expect(DELEGATE_DESCRIPTION).toContain('send_message')
    expect(DELEGATE_DESCRIPTION).toContain('start items concurrently')
    expect(DELEGATE_DESCRIPTION).toContain("status: 'error'")
    expect(DELEGATE_DESCRIPTION).toContain('Single-prompt failures still reject the whole call')
    expect(DELEGATE_DESCRIPTION).toContain('Whole-batch preflight failures still spawn nothing')
    expect(DELEGATE_DESCRIPTION).toContain('possibly residual and needs cleanup')
    // Lane-bound continuables run supervised (implicit group), never the old settle-once mutex.
    expect(DELEGATE_DESCRIPTION).toContain("implicit group 'lane:<laneId>'")
    expect(DELEGATE_DESCRIPTION).not.toContain('settles exactly once')
  })
})
describe('registry defaults', () => {
  it('ships the nine categories and three curated agents', () => {
    expect(Object.keys(DEFAULT_CATEGORIES).sort()).toEqual([
      'architect', 'artistry', 'deep', 'deep-plus', 'general-high', 'general-low', 'quick', 'visual', 'writing',
    ])
    expect(Object.keys(CURATED_AGENTS).sort()).toEqual(['advisor', 'finder', 'scholar'])
  })

  it('quick guidance applies only after delegation is justified', () => {
    const guidance = DEFAULT_CATEGORIES.quick.guidance
    expect(guidance).toContain('Use only after delegation is justified')
    expect(guidance).toContain('bounded mechanical single-file task')
    expect(guidance).toContain('Being splittable is not a reason to delegate or fan out')
    expect(guidance).not.toContain('Default for every splittable piece')
    expect(guidance).not.toContain('fan out several quick children')
  })

  it('curated agents are read-only', () => {
    for (const agent of Object.values(CURATED_AGENTS)) {
      expect(agent.tools).not.toContain('write')
      expect(agent.tools).not.toContain('edit')
      expect(agent.tools).not.toContain('bash')
    }
  })

  it('architect is a read-only advisory lane', () => {
    expect(DEFAULT_CATEGORIES.architect.readOnly).toBe(true)
  })
})

describe('delegate plugin apply', () => {
  const execStub = () => ({ agent: { id: 'parent-session', session: { id: 'parent-session', header: { delegationDepth: 0, cwd: cwdForTest() } } }, signal: undefined })

  it('registers the delegate tool', () => {
    const registered = []
    const ctx = {
      tools: { register: (tool) => registered.push(tool) },
      subagents: {},
      llm: { listProviders: () => [], listModels: async () => [] },
      skills: {},
      get: () => undefined,
      // The delegate plugin registers the guidance section + its variable on
      // apply; the double only has to accept both registrations.
      systemPrompt: { section: () => () => {}, variable: () => () => {} },
      on: () => {},
    }
    apply(ctx, {})
    expect(registered.map((tool) => tool.name)).toEqual(['delegate', 'resume_agent', 'terminate_agent', 'supervised_status'])
  })

  it('registers the delegation-target guidance section and its live variable', () => {
    // The variable provider is re-evaluated at every prompt assembly, so a
    // settings commit must change its output within the same live overlay
    // (design D1) — that is what this asserts, not just that it renders.
    const settings = { delegate: {} }
    const { sections, variables } = applyHarness({}, settings)
    expect(sections).toHaveLength(1)
    expect(sections[0].name).toBe(DELEGATE_TARGETS_SECTION_NAME)
    expect(sections[0].order).toBe(DOCTRINE_SECTION_ORDER + DELEGATE_TARGETS_SECTION_ORDER_OFFSET)
    // Static bare variable reference: the suppression rides the variable
    // provider (a function-valued section text proved fragile in this
    // runtime). Main-shaped contexts render the intro + live list
    // byte-identically; a delegated child renders ''.
    expect(sections[0].text).toBe(`{{${DELEGATE_TARGETS_VARIABLE_NAME}}}`)

    const render = variables.get(DELEGATE_TARGETS_VARIABLE_NAME)
    expect(typeof render).toBe('function')
    const main = { agent: { session: { header: {} } } }
    const child = { agent: { session: { header: { delegationDepth: 1 } } } }
    const rendered = render(main)
    expect(typeof rendered).toBe('string')
    expect(rendered).toContain('## Delegation targets')
    expect(rendered).toContain('quick')
    expect(rendered).toContain('finder')
    expect(render(undefined)).toBe(rendered)
    expect(render(child)).toBe('')

    settings.delegate = { disabledCategories: ['quick'] }
    expect(render(main)).not.toContain('quick')
    expect(render(main)).toContain('## Delegation targets')
  })

  it('routes a curated agent through its configured chain, not the caller route', async () => {
    // The real overlay, the real resolver and the real tool wired together:
    // the settings agentChains map must reach the spawn request's agentOptions.
    const routedLlm = {
      listProviders: () => [{ id: 'routed' }],
      listModels: async () => [{ id: 'routed-1' }],
    }
    const settings = { delegate: { agentChains: { finder: [{ provider: 'routed', model: 'routed-1' }] } } }
    const { tool, spawned } = applyHarness({}, settings, undefined, routedLlm)
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(spawned[0].agentOptions).toEqual({ provider: 'routed', model: 'routed-1' })
  })

  it('fails loud when a configured agent chain resolves no rung', async () => {
    const settings = { delegate: { agentChains: { finder: [{ provider: 'ghost', model: 'x' }] } } }
    const { tool } = applyHarness({}, settings)
    await expect(async () => tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())).rejects.toThrow(/agent "finder" unavailable/)
  })

  it('a retired agent name is not addressable: unknown_target lists only the new names and no child starts', async () => {
    const { tool, spawned } = applyHarness()
    const error = await tool.execute({ agent: 'explore', prompt: 'TASK: find' }, execStub()).then(
      () => { throw new Error('expected a rejection') },
      (err) => err,
    )
    expect(error.message).toContain('unknown_target "explore"')
    expect(error.message).toContain('finder')
    expect(error.message).toContain('scholar')
    expect(error.message).toContain('advisor')
    expect(error.message).not.toContain('librarian')
    expect(error.message).not.toContain('oracle')
    expect(spawned).toHaveLength(0)
  })
  function applyHarness(config = {}, settingsSections = undefined, settingsService = undefined, llm = undefined, onInitialInput = undefined) {
    const registered = []
    const spawned = []
    const guards = []
    const sections = []
    const variables = new Map()
    const recorder = createHandlerRecorder()
    const handlers = recorder.handlers
    const children = new Map()
    const parents = new Map(), profileContext = profile(), section = withDefaults(settingsSections?.robash)
    const selection = parentSelection(profileContext), lanes = { modeOf: () => false }
    const settings = settingsService ?? { get: key => key === 'robash' ? section : settingsSections?.[key] }
    let sequence = 0
    const ctx = {
      tools: { register: (tool) => registered.push(tool) },
      subagents: {
        // DSH 0.2.1 single start entry. The fake announces the child exactly
        // like the runtime does: the real composition listener lands inside
        // this call, before the tool would deliver the initial prompt.
        async startActivation(spec) {
          spawned.push(spec)
          const childId = spec.childId ?? `child-ro-${++sequence}`
          const applied = { sections: [], restrictions: [] }
          const agent = {
            id: childId,
            session: { id: childId, header: childHistory(spec.parent, childId, spec.label).header },
            ctx: {
              systemPrompt: { section: (section) => { applied.sections.push(section); return () => {} }, getSectionOrder: () => 0 },
              tools: {
                view: () => ({ restrictableNames: new Set(['guard-able', 'bash', 'read', 'write', 'edit']) }),
                restrict: (filter) => { applied.restrictions.push(filter); return () => {} },
                guard: (fn) => {
                  guards.push(fn)
                  return () => {}
                },
              },
            },
          }
          children.set(childId, { agent, applied })
          selection.lifecycle.agentCreated({ agent })
          await handlers['agent/created']?.({ agent, source: 'startup' })
          onInitialInput?.({ applied, guards })
          return {
            childId,
            result: Promise.resolve({ output: [{ type: 'text', text: 'ro findings' }], stopReason: 'completed' }),
            dispose: async () => {},
          }
        },
      },
      llm: llm ?? { listProviders: () => [], listModels: async () => [] },
      skills: {},
      systemPrompt: {
        section: (section) => {
          sections.push(section)
          return () => {}
        },
        variable: (variableName, provider) => {
          variables.set(variableName, provider)
          return () => {}
        },
      },
      get: (name) => {
        if (name === 'agents') return { get: id => parents.get(id) ?? children.get(id)?.agent }
        if (name === 'profileContext') return profileContext
        if (name === 'agentPresets') return selection.agentPresets
        if (name === 'weirWorktreeLanes') return lanes
        if (name === 'weirSettings') return settings
        return undefined
      },
      on: recorder.on,
    }
    const dispose = apply(ctx, config)
    registerParents(registered, parents, selection)
    return { tool: registered[0], spawned, guards, ctx, dispose, sections, variables, children, handlers }
  }


  it('curated spawns get the platform shell in the allowlist, a persona note, and a live guard', async () => {
    const { tool, children, guards } = applyHarness()
    const result = await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(result.results[0].text).toBe('ro findings')
    // win32 gets pwsh, elsewhere bash: the read-only shell follows the platform
    const shell = readOnlyShellName(process.platform)
    const child = [...children.values()][0]
    // The composition applied the allow filter and the persona note inside the
    // child's creation window (0.2.1 has no request-level fields any more).
    const allow = child.applied.restrictions[0].allow
    expect(allow).toContain(shell)
    expect(allow).toContain('read')
    const persona = child.applied.sections.find((section) => section.name === 'deployment:persona-prefix')
    expect(persona.text).toContain('guarded read-only')
    expect(guards).toHaveLength(1)
    expect(guards[0]({ name: shell, arguments: { command: 'git status' } })).toBe(undefined)
    const denied = shell === 'pwsh' ? { command: 'iex "rm x"' } : { command: 'rm x' }
    expect(guards[0]({ name: shell, arguments: denied })).toMatch(/read-only agent/)
  })

  it('readOnlyShellNote names the platform shell and keeps the guard contract wording', async () => {
    const { readOnlyShellNote } = await import('../src/delegate/agents.js')
    expect(readOnlyShellNote('bash')).toContain('`bash`')
    expect(readOnlyShellNote('bash')).toContain('guarded read-only')
    expect(readOnlyShellNote('pwsh')).toContain('`pwsh`')
    expect(readOnlyShellNote('pwsh')).toContain('guarded read-only')
    expect(readOnlyShellNote('pwsh')).not.toContain('`bash`')
  })

  it('non-read-only targets get no guard', async () => {
    const { tool, guards } = applyHarness()
    await tool.execute({ category: 'quick', prompt: 'TASK: go' }, execStub())
    expect(guards).toHaveLength(0)
  })

  it('readOnlyBash disabled drops the shell from the allowlist and skips the guard', async () => {
    const { tool, children, guards } = applyHarness({ readOnlyBash: { enabled: false } })
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    const child = [...children.values()][0]
    expect(child.applied.restrictions[0].allow).not.toContain(readOnlyShellName(process.platform))
    const persona = child.applied.sections.find((section) => section.name === 'deployment:persona-prefix')
    expect(persona.text).not.toContain('guarded read-only')
    expect(guards).toHaveLength(0)
  })

  it('settings override allow: [] adds nothing and the product defaults still govern', async () => {
    const { tool, guards } = applyHarness({}, { robash: { allow: [] } })
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(guards).toHaveLength(1)
    // an empty addition is a no-op: the default command still passes, and no
    // configuration value can clear the whitelist any more
    expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)
    // the product defaults for the deny side are in effect too
    expect(guards[0]({ name: 'bash', arguments: { command: 'rm x' } })).toMatch(/explicitly denied/)
  })

  it('settings allow additions are APPENDED to the product defaults, never substituted for them', async () => {
    // `uniq` is a product default; `sort` is too. The addition names neither, so
    // a substitution-style merge would drop both and only allow the addition.
    const { tool, guards } = applyHarness({}, { robash: { allow: ['custom-reader'] } })
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(guards[0]({ name: 'bash', arguments: { command: 'custom-reader x' } })).toBe(undefined)
    expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)
    expect(guards[0]({ name: 'bash', arguments: { command: 'uniq a.txt' } })).toBe(undefined)
  })

  it('settings override deny: ["ls"] denies ls but keeps the default allow list', async () => {
    const { tool, guards } = applyHarness({}, { robash: { deny: ['ls'] } })
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(guards).toHaveLength(1)
    expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toMatch(/explicitly denied/)
    expect(guards[0]({ name: 'bash', arguments: { command: 'cat x' } })).toBe(undefined)
  })

  it('settings service without user changes publishes the default policy', async () => {
    const { tool, guards } = applyHarness({}, { delegate: { supervisionMaxRetries: 2 } })
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(guards).toHaveLength(1)
    expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)
  })

  // --- Volatile settings hot reload (same process, no plugin rebuild) -------
  // spec: category-delegation / "volatile 设置在同一进程内即提交即生效".
  // The settings service re-computes on every get() and broadcasts on commit;
  // the delegate must consume both, or the feature doc's "在线编辑即刻生效"
  // promise (_category-delegation.md_) is false and edits need an app restart.

  it('hot reload: committing robashEnabled=false withdraws the shell without a rebuild', async () => {
    const live = liveSettings()
    const { tool, children } = applyHarness({}, undefined, live.service)
    const shell = readOnlyShellName(process.platform)

    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect([...children.values()][0].applied.restrictions[0].allow).toContain(shell)

    // Same process, same plugin instance: only the settings commit changes.
    live.commit('robash', { enabled: false })

    await tool.execute({ agent: 'finder', prompt: 'TASK: find again' }, execStub())
    expect([...children.values()][1].applied.restrictions[0].allow).not.toContain(shell)
  })

  it('hot reload between target resolution and initial input cannot grant a naked shell', async () => {
    const live = liveSettings()
    const snapshots = []
    const { tool } = applyHarness({}, undefined, live.service, {
      listProviders: () => ['mock'],
      listModels: async () => {
        live.commit('robash', { enabled: false })
        return []
      },
    }, ({ applied, guards }) => snapshots.push({ allow: applied.restrictions[0].allow, guard: guards.at(-1) }))
    const shell = readOnlyShellName(process.platform)

    await assert.rejects(tool.execute({ agent: 'finder', prompt: 'first' }, execStub()), /policy changed/)
    assert.deepEqual(snapshots, [])
    await tool.execute({ agent: 'finder', prompt: 'second' }, execStub())
    expect(snapshots[0].allow).not.toContain(shell)
    live.commit('robash', { enabled: true })
    await tool.execute({ agent: 'finder', prompt: 'third' }, execStub())
    expect(snapshots[1].allow).toContain(shell)
    expect(snapshots[1].guard({ name: shell, arguments: { command: 'unlisted-reader' } })).toMatch(/read-only agent/)
  })

  it('hot reload: a committed allow list governs the next delegation fail-closed', async () => {
    const live = liveSettings()
    const { tool, guards } = applyHarness({}, undefined, live.service)

    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)

    // A committed empty list adds nothing, so the defaults still govern.
    live.commit('robash', { allow: [] })

    await tool.execute({ agent: 'finder', prompt: 'TASK: find again' }, execStub())
    expect(guards[1]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)
    // ...and a committed ADDITION is visible to the next delegation
    live.commit('robash', { allow: ['custom-reader'] })
    await tool.execute({ agent: 'finder', prompt: 'TASK: find once more' }, execStub())
    expect(guards[2]({ name: 'bash', arguments: { command: 'custom-reader x' } })).toBe(undefined)
    expect(guards[2]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)
  })

  it('hot reload: the before-commit spawn is unaffected by a later commit', async () => {
    // Guards capture the lists they were handed at delegation time; a later
    // commit must not retroactively change an already-granted surface, and the
    // tool filter and the guard must agree within one delegation.
    const live = liveSettings()
    const { tool, guards } = applyHarness({}, undefined, live.service)

    live.commit('robash', { allow: ['ls'] })
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)

    live.commit('robash', { allow: [] })
    // the earlier delegation keeps its own resolved allowlist
    expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)
  })

  it('hot reload: disposal unsubscribes so later commits are inert', async () => {
    const live = liveSettings()
    const { dispose } = applyHarness({}, undefined, live.service)
    expect(live.listenerCount()).toBe(1)
    dispose?.()
    expect(live.listenerCount()).toBe(0)
  })

  it('readOnlyShellName follows the platform (pwsh on win32, bash elsewhere)', () => {
    expect(readOnlyShellName('win32')).toBe('pwsh')
    expect(readOnlyShellName('darwin')).toBe('bash')
    expect(readOnlyShellName('linux')).toBe('bash')
  })

  it('the live guard dispatches pwsh executions to the pwsh parser', async () => {
    const { tool, guards } = applyHarness()
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(guards).toHaveLength(1)
    expect(guards[0]({ name: 'pwsh', arguments: { command: 'Get-Content README.md' } })).toBe(undefined)
    expect(guards[0]({ name: 'pwsh', arguments: { command: 'iex "rm x"' } })).toMatch(/'iex' is explicitly denied/)
    expect(guards[0]({ name: 'pwsh', arguments: { command: 'git status' } })).toBe(undefined)
    expect(guards[0]({ name: 'pwsh', arguments: { command: 'git push' } })).toMatch(/git subcommand 'push'/)
  })

  it('settings override pwshAllow: [] adds nothing; the pwsh defaults and the bash defaults both govern', async () => {
    const { tool, guards } = applyHarness({}, { robash: { pwshAllow: [] } })
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    expect(guards).toHaveLength(1)
    // the empty addition is a no-op: default cmdlets still pass
    expect(guards[0]({ name: 'pwsh', arguments: { command: 'Get-Content x' } })).toBe(undefined)
    // the bash side keeps the product defaults
    expect(guards[0]({ name: 'bash', arguments: { command: 'ls' } })).toBe(undefined)
    // the product defaults for pwshDeny are in effect too
    expect(guards[0]({ name: 'pwsh', arguments: { command: 'iex x' } })).toMatch(/explicitly denied/)
  })

  it('config.readOnlyPwsh ADDS to the pwsh defaults instead of replacing them', async () => {
    const { tool, guards } = applyHarness({ readOnlyPwsh: { allow: ['Get-Date'] } })
    await tool.execute({ agent: 'finder', prompt: 'TASK: find' }, execStub())
    // the row-config addition is accepted...
    expect(guards[0]({ name: 'pwsh', arguments: { command: 'Get-Date' } })).toBe(undefined)
    // ...and the product defaults are still there (a spread would have dropped them)
    expect(guards[0]({ name: 'pwsh', arguments: { command: 'Get-Content x' } })).toBe(undefined)
    // an addition cannot shrink the defaults either, and things outside both lists stay denied
    expect(guards[0]({ name: 'pwsh', arguments: { command: 'Get-ChildItem' } })).toBe(undefined)
  })


})

describe('supervised groups (mount layer)', () => {
  let rootAgent
  const execStub = () => ({ agent: rootAgent, signal: new AbortController().signal })

  function groupHarness(config = {}, settingsService = undefined) {
    const registered = []
    const continued = []
    const sent = []
    const interruptedCalls = []
    const scheduled = []
    const steered = []
    const sessionEvents = []
    const recorder = createHandlerRecorder()
    const handlers = recorder.handlers
    rootAgent = { id: 'parent-session', session: { id: 'parent-session', header: { delegationDepth: 0, cwd: cwdForTest() } } }
    const emitted = []
    const guards = []
    const children = new Map()
    const parents = new Map(), profileContext = profile(), settings = settingsService ?? liveSettings().service
    const selection = parentSelection(profileContext)
    const lanes = { writerBindingOf: async () => 'unbound' }
    const services = { weirTaskExecution: {} }
    let catalogEntries = []
    let sequence = 0
    const ctx = {
      tools: { register: (tool) => registered.push(tool) },
      subagents: {
        // DSH 0.2.1 single start entry; announces the child exactly like the
        // runtime so the real composition listener lands in the creation window.
        async startActivation(spec) {
          continued.push(spec)
          const childId = spec.childId ?? `child-${++sequence}`
          const applied = { sections: [], restrictions: [] }
          const agent = {
            id: childId,
            session: { id: childId, header: childHistory(spec.parent, childId, spec.label).header },
            ctx: {
              systemPrompt: { section: (section) => { applied.sections.push(section); return () => {} }, getSectionOrder: () => 0 },
              tools: {
                view: () => ({ restrictableNames: new Set(['bash', 'read', 'write', 'edit', 'delegate', 'send_message', 'workflow']) }),
                restrict: (filter) => { applied.restrictions.push(filter); return () => {} },
                guard: (fn) => { guards.push(fn); return () => {} },
              },
            },
          }
          children.set(childId, { agent, applied })
          selection.lifecycle.agentCreated({ agent })
          catalogEntries.push(childHistory(spec.parent, childId, spec.label).row)
          handlers['agent/created']?.({ agent, source: 'startup' })
          return { childId, messageId: `msg-${childId}`, result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }
        },
        async sendMessage(sender, targetId, content) {
          if (!children.has(targetId)) {
            const agent = { id: targetId, session: { id: targetId, header: childHistory(sender, targetId, 'alpha').header },
              ctx: { tools: { restrict() {} }, systemPrompt: { section() {}, getSectionOrder: () => 0 } } }
            children.set(targetId, { agent })
            selection.lifecycle.agentCreated({ agent })
            handlers['agent/created']({ agent, source: 'resume' })
          }
          sent.push({ targetId, text: content[0].text })
          return `msg-${sent.length}`
        },
        interrupt(targetId, authority) {
          interruptedCalls.push({ targetId, authority })
        },
        listDescendants: async (parentId) => catalogEntries.map((entry) => ({ kind: 'child', parentId, ...entry })),
      },
      llm: { listProviders: () => [], listModels: async () => [] },
      skills: {},
      // apply() registers the delegation-target guidance section + variable;
      // this double only has to accept both registrations.
      systemPrompt: { section: () => () => {}, variable: () => () => {} },
      get: (name) => {
        if (name === 'agents') return { get: id => parents.get(id) ?? children.get(id)?.agent }
        if (name === 'profileContext') return profileContext
        if (name === 'agentPresets') return selection.agentPresets
        if (name === 'weirWorktreeLanes') return lanes
        if (services[name]) return services[name]
        if (name === 'weirSettings') return settings
        return undefined
      },
      on: recorder.on,
      reflect: { provide(key, value) { services[key] = value } },
      emit: (type, record) => emitted.push({ type, record }),
    }
    apply(ctx, config)
    registerParents(registered, parents, selection)
    const event = handlers['session/event']
    handlers['session/event'] = (session, data) => event(children.get(session.id)?.agent.session ?? session, data)
    return {
      selection,
      ctx,
      handlers,
      continued,
      sent,
      interruptedCalls,
      scheduled,
      steered,
      sessionEvents,
      emitted,
      guards,
      children,
      // Reserved child ids in spawn order (0.2.1 allocates them at spawn).
      childIds: () => continued.map((spec) => spec.childId),
      setCatalog: (entries) => {
        catalogEntries = entries
      },
      tools: Object.fromEntries(registered.map((tool) => [tool.name, tool])),
      settingsService,
    }
  }

  it('registers resume_agent and terminate_agent with object-rooted schemas', () => {
    const { tools, childIds } = groupHarness()
    expect(tools.resume_agent.parameters.type).toBe('object')
    expect(tools.resume_agent.parameters.required).toEqual(['agent', 'context'])
    expect(tools.terminate_agent.parameters.type).toBe('object')
    expect(tools.terminate_agent.parameters.required).toEqual(['agent'])
  })

  it('spawns a supervised group as continuable children with the status contract', async () => {
    const { tools, continued, children, childIds } = groupHarness()
    const result = await tools.delegate.execute(
      { group: 'scan', tasks: [
        { category: 'quick', prompt: 'TASK: a' },
        { category: 'quick', prompt: 'TASK: b' },
      ] },
      execStub(),
    )
    expect(result.supervised).toBe(true)
    expect(result.group).toBe('scan')
    expect(result.members).toHaveLength(2)
    expect(continued).toHaveLength(2)
    expect(continued[0].delivery).toBe('parent')
    expect(continued[0].maxDepth).toBe(1)
    const persona = [...children.values()][0].applied.sections.find((section) => section.name === 'deployment:persona-prefix')
    expect(persona.text).toContain('STATUS: completed')
    expect(persona.text).toContain('Terminal status contract')
  })

  it('denies send_message on category members without a caller filter', async () => {
    const { tools, children, childIds } = groupHarness()
    await tools.delegate.execute(
      { group: 'scan', tasks: [{ category: 'quick', prompt: 'TASK: a' }] },
      execStub(),
    )
    expect([...children.values()][0].applied.restrictions[0].deny).toContain('send_message')
  })

  it('writes structured supervision facts to the cold-safe audit channel', async () => {
    const { tools, emitted, childIds } = groupHarness()
    await tools.delegate.execute(
      { group: 'scan', tasks: [{ category: 'quick', prompt: 'TASK: a', name: 'alpha' }] },
      execStub(),
    )
    const spawnRecord = emitted.find((entry) => entry.type === 'weir/supervision/spawn')
    const sealRecord = emitted.find((entry) => entry.type === 'weir/supervision/seal')
    expect(spawnRecord).toBeTruthy()
    expect(spawnRecord.record.session).toBe('parent-session')
    expect(spawnRecord.record.data).toEqual({ kind: 'spawn', childId: childIds()[0], name: 'alpha', group: 'scan' })
    expect(sealRecord).toBeTruthy()
    expect(sealRecord.record.data).toEqual({ kind: 'seal', group: 'scan', memberIds: [childIds()[0]] })
  })

  it('keeps the allow-list filter unchanged for read-only members', async () => {
    const { tools, children, childIds } = groupHarness()
    await tools.delegate.execute(
      { group: 'scan', tasks: [{ category: 'architect', prompt: 'TASK: a' }] },
      execStub(),
    )
    const restriction = [...children.values()][0].applied.restrictions[0]
    expect(restriction.allow).toContain('read')
    expect(restriction.deny).toBeUndefined()
  })

  it('rejects a second delegation into a live group', async () => {
    const { tools, childIds } = groupHarness()
    await tools.delegate.execute({ group: 'scan', category: 'quick', prompt: 'TASK: a' }, execStub())
    await expect(async () =>
      tools.delegate.execute({ group: 'scan', category: 'quick', prompt: 'TASK: b' }, execStub()),
    ).rejects.toThrow(/does not accept insertion/)
  })

  it('supervised_status renders the live registry through the mount layer', async () => {
    const { tools, childIds } = groupHarness()
    await tools.delegate.execute(
      { group: 'scan', tasks: [{ category: 'quick', prompt: 'TASK: a', name: 'alpha' }] },
      execStub(),
    )
    const value = await tools.supervised_status.execute({}, execStub())
    const text = value.children.map((child) => `${child.name}:${child.status}`).join(',')
    expect(text).toContain('alpha:running')
    expect(value.groups[0].name).toBe('scan')
    expect(value.groups[0].sealed).toBe(true)
  })

  it('rejects group combined with run_in_background', async () => {
    const { tools, childIds } = groupHarness()
    await expect(async () =>
      tools.delegate.execute({ group: 'scan', category: 'quick', prompt: 'TASK: a', run_in_background: true }, execStub()),
    ).rejects.toThrow(/cannot be combined/)
  })

  it('delivers one group-settled signal via deferred followup after every settlement notice', async () => {
    const followedUp = []
    const { tools, handlers, childIds } = groupHarness()
    const cwd = mkdtempSync(join(tmpdir(), 'weir-signal-'))
    const agent = { id: 'parent-session', status: 'idle', session: { id: 'parent-session', header: { cwd, delegationDepth: 0 }, requestContext: () => undefined }, followup: (message) => followedUp.push(message) }
    const parentExec = () => ({ agent, signal: new AbortController().signal })
    const notice = (childId) => handlers['session/event']({ id: 'parent-session' }, { type: 'user/message', data: { source: { kind: 'subagent-settled', senderSessionId: childId }, message: { content: [] } } })
    await tools.delegate.execute(
      { group: 'scan', tasks: [
        { category: 'quick', prompt: 'TASK: a', name: 'alpha' },
        { category: 'quick', prompt: 'TASK: b', name: 'beta' },
      ] },
      parentExec(),
    )

    handlers['session/event']({ id: childIds()[0] }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: completed\nREPORT: alpha done' }] } } })
    await handlers['session/event']({ id: childIds()[0] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(followedUp).toHaveLength(0) // group still open

    handlers['session/event']({ id: childIds()[1] }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: completed\nREPORT: beta done' }] } } })
    await handlers['session/event']({ id: childIds()[1] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(followedUp).toHaveLength(0) // ordering gate: notices not observed yet

    notice(childIds()[0])
    expect(followedUp).toHaveLength(0)
    notice(childIds()[1])
    await flushAudit(cwd)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(followedUp).toHaveLength(1)
    expect(followedUp[0].content[0].text).toContain('supervised_group_settled')
    expect(followedUp[0].content[0].text).toContain('group="scan"')
    expect(followedUp[0].content[0].text).not.toContain('alpha done') // no member bodies
    expect(followedUp[0].source.kind).toBe('weir-delegate')
  })

  it('steers the group-settled signal into the current turn after every settlement notice', async () => {
    const steered = []
    const { tools, handlers, childIds } = groupHarness()
    const cwd = mkdtempSync(join(tmpdir(), 'weir-signal-'))
    const busyExec = () => ({ agent: { id: 'parent-session', status: 'streaming', session: { id: 'parent-session', header: { cwd, delegationDepth: 0 }, requestContext: () => undefined }, steer: (message) => steered.push(message) }, signal: new AbortController().signal })
    const notice = (childId) => handlers['session/event']({ id: 'parent-session' }, { type: 'user/message', data: { source: { kind: 'subagent-settled', senderSessionId: childId }, message: { content: [] } } })
    await tools.delegate.execute(
      { group: 'scan', tasks: [
        { category: 'quick', prompt: 'TASK: a', name: 'alpha' },
        { category: 'quick', prompt: 'TASK: b', name: 'beta' },
      ] },
      busyExec(),
    )
    handlers['session/event']({ id: childIds()[0] }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: completed\nREPORT: alpha done' }] } } })
    await handlers['session/event']({ id: childIds()[0] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    handlers['session/event']({ id: childIds()[1] }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: completed\nREPORT: beta done' }] } } })
    await handlers['session/event']({ id: childIds()[1] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(steered).toHaveLength(0) // ordering gate
    notice(childIds()[0])
    notice(childIds()[1])
    await flushAudit(cwd)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(steered).toHaveLength(1)
    expect(steered[0].content[0].text).toContain('supervised_group_settled')
    expect(steered[0].source.kind).toBe('weir-delegate')
  })

  it('emits no parent signal while the group is still open (blocked member)', async () => {
    const followedUp = []
    const { tools, handlers, childIds } = groupHarness()
    const cwd = mkdtempSync(join(tmpdir(), 'weir-signal-'))
    const agent = { id: 'parent-session', status: 'idle', session: { id: 'parent-session', header: { cwd, delegationDepth: 0 }, requestContext: () => undefined }, followup: (message) => followedUp.push(message) }
    const parentExec = () => ({ agent, signal: new AbortController().signal })
    await tools.delegate.execute(
      { group: 'scan', tasks: [
        { category: 'quick', prompt: 'TASK: a', name: 'alpha' },
        { category: 'quick', prompt: 'TASK: b', name: 'beta' },
      ] },
      parentExec(),
    )
    handlers['session/event']({ id: childIds()[0] }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: blocked\nREPORT: beta stuck' }] } } })
    await handlers['session/event']({ id: childIds()[0] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(followedUp).toHaveLength(0) // blocked settle emits no Weir notice
    const status = await tools.supervised_status.execute({}, parentExec())
    expect(status.children.find((child) => child.id === childIds()[0]).status).toBe('blocked')
  })

  it('group-settled signal fires after termination once both notices are observed', async () => {
    const followedUp = []
    const { tools, handlers, childIds } = groupHarness()
    const cwd = mkdtempSync(join(tmpdir(), 'weir-signal-'))
    const agent = { id: 'parent-session', status: 'idle', session: { id: 'parent-session', header: { cwd, delegationDepth: 0 }, requestContext: () => undefined }, followup: (message) => followedUp.push(message) }
    const parentExec = () => ({ agent, signal: new AbortController().signal })
    const notice = (childId) => handlers['session/event']({ id: 'parent-session' }, { type: 'user/message', data: { source: { kind: 'subagent-settled', senderSessionId: childId }, message: { content: [] } } })
    const { members } = await tools.delegate.execute(
      { group: 'scan', tasks: [
        { category: 'quick', prompt: 'TASK: a', name: 'alpha' },
        { category: 'quick', prompt: 'TASK: b', name: 'beta' },
      ] },
      parentExec(),
    )

    await tools.terminate_agent.execute({ agent: 'alpha', reason: 'redirected' }, parentExec())
    const beta = members.find(member => member.name === 'beta')
    handlers['session/event']({ id: beta.id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: completed\nREPORT: beta done' }] } } })
    await handlers['session/event']({ id: beta.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(followedUp).toHaveLength(0) // ordering gate
    notice(childIds()[0])
    notice(childIds()[1])
    await flushAudit(cwd)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(followedUp).toHaveLength(1)
    expect(followedUp[0].content[0].text).toContain('supervised_group_settled')
    expect(followedUp[0].content[0].text).toContain('members="2"')
  })

  it('resume_agent delivers context and flips the child back to running', async () => {
    const { tools, handlers, sent, childIds } = groupHarness()
    await tools.delegate.execute({ group: 'scan', category: 'quick', prompt: 'TASK: a', name: 'alpha' }, execStub())
    handlers['session/event']({ id: childIds()[0] }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: blocked\nREPORT: stuck' }] } } })
    await handlers['session/event']({ id: childIds()[0] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })

    const outcome = await tools.resume_agent.execute({ agent: 'alpha', context: 'registry is back' }, execStub())
    expect(outcome.status).toBe('running')
    expect(sent.at(-1).text).toContain('registry is back')
    expect(sent.at(-1).targetId).toBe(childIds()[0])
  })

  it('terminate_agent on a running child interrupts for real', async () => {
    const { tools, interruptedCalls, childIds } = groupHarness()
    await tools.delegate.execute({ group: 'scan', category: 'quick', prompt: 'TASK: a', name: 'alpha' }, execStub())
    const outcome = await tools.terminate_agent.execute({ agent: 'alpha' }, execStub())
    expect(outcome.interrupted).toBe(true)
    expect(interruptedCalls).toHaveLength(1)
    expect(interruptedCalls[0].targetId).toBe(childIds()[0])
    expect(interruptedCalls[0].authority.kind).toBe('ancestor')
  })

  it('supervision tools are depth-gated', async () => {
    const { tools, childIds } = groupHarness()
    const childExec = () => ({ agent: { id: 'child-x', session: { header: { delegationDepth: 1 } } }, signal: undefined })
    await expect(async () => tools.resume_agent.execute({ agent: 'x', context: 'y' }, childExec())).rejects.toThrow(/only the main agent/)
    await expect(async () => tools.terminate_agent.execute({ agent: 'x' }, childExec())).rejects.toThrow(/only the main agent/)
  })

  it('never claims no supervised children after a restart rebuild', async () => {
    const { tools, childIds } = groupHarness()
    // No prior spawn, no audit: coordinatorFor rehydrates an empty registry.
    await expect(async () =>
      tools.resume_agent.execute({ agent: 'ghost', context: 'x' }, execStub()),
    ).rejects.toThrow(/no supervised child named/)
  })


  it('resolves every member before spawning any child (no live group after a resolution failure)', async () => {
    const { tools, continued, emitted, childIds } = groupHarness()
    await expect(async () =>
      tools.delegate.execute(
        { group: 'scan', tasks: [
          { category: 'quick', prompt: 'TASK: a', name: 'alpha' },
          { category: 'unknown-category', prompt: 'TASK: b', name: 'beta' },
        ] },
        execStub(),
      ),
    ).rejects.toThrow(/unknown_target/)
    expect(continued).toHaveLength(0) // phase 1 failed: zero spawns
    expect(emitted.some((entry) => entry.type === 'weir/supervision/seal')).toBe(false)

    // the group name is still free
    const result = await tools.delegate.execute(
      { group: 'scan', tasks: [{ category: 'quick', prompt: 'TASK: a', name: 'alpha' }] },
      execStub(),
    )
    expect(result.supervised).toBe(true)
  })

  it('rolls back spawned members and releases the group name when a mid-batch spawn fails', async () => {
    const { ctx, tools, continued, interruptedCalls, emitted, childIds } = groupHarness()
    const original = ctx.subagents.startActivation
    let calls = 0
    ctx.subagents.startActivation = async (spec) => {
      calls += 1
      if (calls === 2) throw new Error('spawn exploded')
      return original(spec)
    }
    await expect(async () =>
      tools.delegate.execute(
        { group: 'scan', tasks: [
          { category: 'quick', prompt: 'TASK: a', name: 'alpha' },
          { category: 'quick', prompt: 'TASK: b', name: 'beta' },
        ] },
        execStub(),
      ),
    ).rejects.toThrow(/spawn exploded/)
    expect(interruptedCalls.length).toBeGreaterThanOrEqual(1) // rollback interrupt
    expect(emitted.some((entry) => entry.type === 'weir/supervision/group-released')).toBe(true)

    // the name is reusable after the failed batch
    const result = await tools.delegate.execute(
      { group: 'scan', tasks: [{ category: 'quick', prompt: 'TASK: c', name: 'gamma' }] },
      execStub(),
    )
    expect(result.supervised).toBe(true)
    expect(result.members).toHaveLength(1)
  })

  it('attaches the read-only bash guard to read-only supervised members via the live agent handle', async () => {
    const { tools, guards, childIds } = groupHarness()
    await tools.delegate.execute(
      { group: 'scan', tasks: [{ category: 'architect', prompt: 'TASK: a' }] },
      execStub(),
    )
    expect(guards).toHaveLength(1)
    expect(guards[0]({ name: 'bash', arguments: { command: 'git status' } })).toBe(undefined)
    expect(guards[0]({ name: 'bash', arguments: { command: 'rm x' } })).toMatch(/explicitly denied/)
  })

  it('keeps the new signal contract in the tool description and result text', async () => {
    expect(DELEGATE_DESCRIPTION).toContain('group-settled signal')
    expect(DELEGATE_DESCRIPTION).not.toContain('merged group report')
    const { tools, childIds } = groupHarness()
    const result = await tools.delegate.execute(
      { group: 'scan', tasks: [{ category: 'quick', prompt: 'TASK: a', name: 'alpha' }] },
      execStub(),
    )
    const rendered = tools.delegate.output.render({}, result)[0].text
    expect(rendered).toContain('group-settled signal')
    expect(rendered).toContain('settlement notice')
    expect(rendered).not.toContain('merged group report')
  })
  it('appends an untracked-catalog hint when rebuilt state is partial', async () => {
    const { tools, setCatalog, childIds } = groupHarness()
    setCatalog([{ id: 'orphan-9', label: 'leftover', mode: 'continuable' }])
    await expect(async () =>
      tools.resume_agent.execute({ agent: 'ghost', context: 'x' }, execStub()),
    ).rejects.toThrow(/untracked continuable child/)
  })

  it('rehydrates a full registry from the audit JSONL and resumes a blocked child', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'weir-audit-'))
    mkdirSync(join(cwd, '.weir'), { recursive: true })
    const line = (type, data) => `${JSON.stringify({ time: 1, session: 'parent-1', type, data })}\n`
    writeFileSync(join(cwd, '.weir', 'audit.jsonl'), [
      line('weir/supervision/spawn', { kind: 'spawn', childId: 'child-r1', name: 'alpha', group: 'scan' }),
      line('weir/supervision/seal', { kind: 'seal', group: 'scan', memberIds: ['child-r1'] }),
      line('weir/supervision/settle', { kind: 'settle', childId: 'child-r1', status: 'blocked', report: 'stuck before restart' }),
    ].join(''))
    const { tools, sent, ctx, selection, setCatalog } = groupHarness()
    const io = createChildReplayIO(ctx.get('profileContext'))
    const receipt = { version: 1, childId: 'child-r1', parentId: 'parent-1', lane: 'supervised', label: 'alpha', persona: 'worker', target: { kind: 'category', name: 'quick' }, toolFilter: { deny: [] }, readOnly: false, worktree: null }
    assert.equal((await io.save('child-r1', cwd, receipt, { isCurrent: () => true })).ok, true)
    await io.close()
    const parent = { id: 'parent-1', session: { id: 'parent-1', header: { delegationDepth: 0, cwd } } }
    selection.register(parent)
    await seedChild(selection, parent, receipt.childId)
    const history = childHistory(parent, receipt.childId, receipt.label)
    setCatalog([history.row])
    const get = ctx.get
    ctx.get = key => key === 'sessionQuery' ? history.sessionQuery : get(key)
    const restartExec = () => ({ agent: parent, signal: new AbortController().signal })
    const outcome = await tools.resume_agent.execute({ agent: 'alpha', context: 'restored' }, restartExec())
    expect(outcome.status).toBe('running')
    expect(sent.at(-1).text).toContain('restored')
    expect(sent.at(-1).targetId).toBe('child-r1')
  })

  // --- Live supervision tuning through the mount layer ---------------------
  // spec: category-delegation / "volatile 设置在同一进程内即提交即生效".
  // The coordinator is created on first delegation and cached per parent
  // session, so this exercises the subscription path: a commit must reach the
  // coordinator that is already serving this parent.

  it('a settings commit reaches the coordinator of an already-delegated parent', async () => {
    const live = liveSettings()
    const { tools, handlers, childIds } = groupHarness({}, live.service)

    // Establish the coordinator: one supervised member, still running.
    await tools.delegate.execute(
      { group: 'scan', tasks: [{ category: 'quick', prompt: 'TASK: a', name: 'alpha' }] },
      execStub(),
    )
    const memberOf = async () => (await tools.supervised_status.execute({}, execStub())).children[0]

    // First provider error: well under the default cap of 5, so the child is
    // retried and stays running.
    handlers['session/event']({ id: childIds()[0] }, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: '500' } } } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await memberOf()).retries).toBe(1)
    expect((await memberOf()).status).toBe('running')

    // Commit the settings change: no plugin rebuild, no new delegation.
    live.commit('delegate', { supervisionMaxRetries: 1 })

    // The tightened cap governs the coordinator that is already serving this
    // parent: the very next provider error exhausts the budget.
    handlers['session/event']({ id: childIds()[0] }, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: '500' } } } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const settled = await memberOf()
    expect(settled.status).toBe('blocked')
    expect(settled.report).toContain('provider-error')
  })

  it('a settings commit changes the read-only surface of the next supervised spawn', async () => {
    const shell = readOnlyShellName(process.platform)

    // Before the commit: the guard is on and a curated member gets the shell.
    const before = groupHarness()
    await before.tools.delegate.execute(
      { group: 'g1', tasks: [{ agent: 'finder', prompt: 'TASK: a' }] },
      execStub(),
    )
    expect([...before.children.values()][0].applied.restrictions[0].allow).toContain(shell)
    expect(before.guards).toHaveLength(1)

    // A commit turning the guard off governs the very next spawn: the same
    // settings service now yields a shell-free, unguarded member.
    const live = liveSettings()
    const after = groupHarness({}, live.service)
    live.commit('robash', { enabled: false })
    await after.tools.delegate.execute(
      { group: 'g1', tasks: [{ agent: 'finder', prompt: 'TASK: a' }] },
      execStub(),
    )
    expect([...after.children.values()][0].applied.restrictions[0].allow).not.toContain(shell)
    expect(after.guards).toHaveLength(0)
  })
})

describe('supervisedToolFilter', () => {
  it('returns a send_message deny filter when no caller filter exists', () => {
    expect(supervisedToolFilter(undefined)).toEqual({ deny: ['send_message'] })
  })

  it('keeps allow-list filters unchanged (read-only targets)', () => {
    const allow = { allow: ['read', 'glob', 'grep'] }
    expect(supervisedToolFilter(allow)).toBe(allow)
  })

  it('merges send_message into caller deny lists without duplicates', () => {
    const merged = supervisedToolFilter({ deny: ['write'] })
    expect(merged.deny).toEqual(['write', 'send_message'])
    const deduped = supervisedToolFilter({ deny: ['send_message', 'write'] })
    expect(deduped.deny).toEqual(['send_message', 'write'])
  })
})


describe('batch lane orchestration', () => {
  const fakeExec = () => ({ agent: { id: 'root', session: { id: 'root', header: { delegationDepth: 0, cwd: '/ws' } } }, signal: new AbortController().signal })
  const tasks = ['first', 'second'].map((lane) => ({ category: 'quick', prompt: lane, worktree: lane, name: lane }))

  function kit({ resolveTarget, jobs, reserve } = {}) {
    const h = createSpawnHarness()
    const log = []
    const coordinator = createGroupCoordinator({ sendTo: async () => {}, interruptChild: (id) => log.push(['interrupt', id]), schedule: () => {} })
    const lanes = {
      enabled: () => true,
      resolveArgPath: (_cwd, path) => path,
      async prepareBind(_session, lane, options) {
        log.push(['reserve', lane, options.readOnly])
        await reserve?.(lane)
        let held = true
        return {
          lane: { id: lane }, spec: { laneId: lane, lanePath: `/repo/${lane}`, scope: null, readOnly: options.readOnly, current: () => true },
          contract: `work in ${lane}`,
          commit: async (id) => { held = false; log.push(['commit', lane, id]) },
          rollback: async () => { if (held) log.push(['rollback', lane]); held = false },
          transfer: async (from, to) => log.push(['transfer', lane, from, to]),
        }
      },
      childSettled: async (id) => { log.push(['settle', id]); return null },
    }
    const deps = {
      ...h.deps, jobs, lanes: () => lanes, coordinatorFor: async () => coordinator,
      resolveTarget: resolveTarget ?? (async (item) => {
        log.push(['resolve', item.name])
        return { persona: '', label: item.name, ...(item.agent ? { readOnly: true, robash: { enabled: false }, toolFilter: { allow: ['read'] } } : {}), ...(item.model ? { agentOptions: { model: item.model } } : {}) }
      }),
    }
    const tool = createDelegateTool(deps)
    return { ...h, tool, deps, log, coordinator }
  }

  it('reserves each lane before concurrent starts and seals in input order', async () => {
    const { tool, deps, log, coordinator } = kit()
    const first = Promise.withResolvers()
    const both = Promise.withResolvers()
    const start = deps.subagents.startActivation
    deps.subagents.startActivation = async (spec) => {
      log.push(['start', spec.name])
      if (log.length === 6) both.resolve()
      await both.promise
      if (spec.name === 'first') await first.promise
      return start(spec)
    }
    const exec = fakeExec()
    const pending = tool.execute({ group: 'workers', tasks }, exec)
    await both.promise
    assert.deepEqual([...log.slice(0, 4), ...log.slice(4, 6).sort()], [
      ['resolve', 'first'], ['resolve', 'second'], ['reserve', 'first', false], ['reserve', 'second', false], ['start', 'first'], ['start', 'second'],
    ])
    await assert.rejects(tool.execute({ group: 'workers', tasks }, exec), /already live/)
    first.resolve()
    const { members } = await pending
    assert.deepEqual(members.map(({ name }) => name), ['first', 'second'])
    assert.deepEqual(coordinator.snapshot().groups[0].memberIds, members.map(({ id }) => id))
  })

  it('waits for every concurrent start before terminating and rolling back a failed batch', async () => {
    const { tool, deps, log, children, coordinator } = kit()
    const gate = Promise.withResolvers()
    const start = deps.subagents.startActivation
    deps.subagents.startActivation = async (spec) => {
      if (spec.name === 'first') throw new Error('first startup failed')
      await gate.promise
      return start(spec)
    }
    const exec = fakeExec()
    const pending = tool.execute({ group: 'workers', tasks }, exec)
    const rejected = assert.rejects(pending, /first startup failed/)
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(!log.some(([kind]) => kind === 'rollback'))
    gate.resolve()
    await rejected
    assert.deepEqual(log.slice(-3), [['commit', 'second', children[0].id], ['rollback', 'first'], ['interrupt', children[0].id]])
    assert.equal(children[0].disposed, 1)
    assert.equal(coordinator.memberOf(children[0].id).status, 'terminated')
    deps.subagents.startActivation = start
    assert.equal((await tool.execute({ group: 'workers', tasks }, exec)).members.length, 2)
  })

  it('resolves batch agent model overrides independently of inherited lanes', async () => {
    const h = kit()
    const value = await h.tool.execute({ worktree: 'default', model: 'default-model', tasks: [
      { agent: 'finder', name: 'a', prompt: 'a', worktree: 'own', model: 'own-model' },
      { agent: 'advisor', name: 'b', prompt: 'b' },
    ] }, fakeExec())
    assert.deepEqual(value.results.map(({ label }) => label), ['a · lane:own', 'b · lane:default'])
    assert.deepEqual(value.results.map(({ id }) => h.spawned.find(spec => spec.childId === id).agentOptions.model), ['own-model', 'default-model'])
  })

  it('starts no background jobs when a target or a later lane fails preflight', async () => {
    let starts = 0
    const jobs = { start: () => ++starts }
    const invalid = kit({ jobs, resolveTarget: async (item) => {
      if (item.name === 'second') throw new Error('unknown_target')
      return { persona: '', label: 'first' }
    } })
    await assert.rejects(invalid.tool.execute({ tasks, run_in_background: true }, fakeExec()), /unknown_target/)
    assert.deepEqual(invalid.log, [])
    const busy = kit({ jobs, reserve: async (lane) => { if (lane === 'second') throw new Error('LANE_BUSY') } })
    await assert.rejects(busy.tool.execute({ tasks, run_in_background: true }, fakeExec()), /LANE_BUSY/)
    assert.deepEqual(busy.log.slice(-3), [['reserve', 'first', false], ['reserve', 'second', false], ['rollback', 'first']])
    assert.equal(starts, 0)
  })

  it('rolls back registry refusal without launching any registered background child', async () => {
    let hooks
    const jobs = {
      start(spec) {
        if (hooks) throw new Error('job admission refused')
        hooks = spec.run({})
        return 'job-1'
      },
      async wait() { return hooks.done },
      remove: (id, owner) => removed.push([id, owner]),
    }
    const removed = []
    const h = kit({ jobs })
    const exec = fakeExec()
    await assert.rejects(h.tool.execute({ tasks, run_in_background: true }, exec), /job admission refused/)
    assert.deepEqual(removed, [['job-1', exec.agent.id]])
    assert.deepEqual(h.log.slice(-2), [['rollback', 'first'], ['rollback', 'second']])
    assert.equal(h.spawned.length, 0)
  })

  it('transfers and settles the escalated id in a background job', async () => {
    let job
    const h = kit({ jobs: { start(spec) { job = spec.run({ updateProgress: () => {} }); return 'job-1' } } })
    const start = h.deps.subagents.startActivation
    h.deps.subagents.startActivation = async (spec) => ({
      ...await start(spec),
      result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: spec.label.endsWith('(escalated)') ? 'done' : 'ESCALATE: deep-plus' }] }),
    })
    const value = await h.tool.execute({ category: 'deep', name: 'worker', worktree: 'first', prompt: 'start', run_in_background: true }, fakeExec())
    assert.equal(value.jobs[0].job_id, 'job-1')
    assert.equal((await job.done).result, 'done')
    assert.deepEqual(h.log.slice(-2), [['transfer', 'first', 'child-1', 'child-2'], ['settle', 'child-2']])
  })
})
