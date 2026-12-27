// child-composition: the creation-window shim that replaces DSH 0.2.1's
// removed request-level persona/toolFilter. Pins the fresh-spawn application,
// the fail-closed spawn and cold-resume verdicts and preset isolation.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from './helpers.js'
import { createChildComposition, SPAWN_FACT_RECORD_TYPE, SPAWN_FACT_TYPE } from '../src/delegate/child-composition.js'
import { createChildReplayIO } from '../src/delegate/child-replay-io.js'
import { receiptFixture } from './helpers/spawn-harness.js'
import { childHistory, parentSelection } from './helpers/child-admission.js'
import { createAudit, flushAudit } from '../src/shared/audit.js'
import { CHILD_DENY_TOOLS } from '../src/shared/child-scope.js'

const KNOWN = new Set(['bash', 'read', 'write', 'delegate', 'send_message', 'workflow'])

/** Fake agent whose composition application is observable. */
function fakeAgent({ id = 'child-1', header = {}, toolsKnown = KNOWN } = {}) {
  const applied = { sections: [], restrictions: [], guards: [] }
  const agent = {
    id,
    session: { id, header: { id, origin: 'subagent', delegationDepth: 1, parentSession: 'parent-1', ...header } },
    ctx: {
      systemPrompt: {
        section: (section) => {
          applied.sections.push(section)
          return () => {}
        },
        getSectionOrder: () => 42,
      },
      tools: {
        guard: (fn) => applied.guards.push(fn),
        view: () => ({ restrictableNames: toolsKnown }),
        restrict: (filter) => {
          applied.restrictions.push(filter)
          return () => {}
        },
      },
    },
  }
  return { agent, applied }
}

function mount({ toolsKnown = KNOWN, restrictableNames = () => toolsKnown, audit = () => {}, robash, lanes, fixture = receiptFixture(), replayIO = fixture.replayIO, profile = fixture.profile, presetOf, ...policy } = {}) {
  const registry = new Map(), service = lanes?.()
  const parent = { id: 'parent-1', session: { id: 'parent-1', header: { cwd: '/repo' } } }
  registry.set(parent.id, parent)
  const selection = parentSelection(profile)
  selection.register(parent)
  const handlers = {}
  const warnings = []
  const ctx = {
    get: key => ({ agents: registry, profileContext: profile, agentPresets: selection.agentPresets })[key],
    on: (name, handler) => {
      handlers[name] = handler
      return () => {
        if (handlers[name] === handler) delete handlers[name]
      }
    },
  }
  const composition = createChildComposition({
    ctx,
    audit,
    logger: { warn: (message) => warnings.push(message) },
    restrictableNames,
    robash,
    lanes: () => service, replayIO, checkOwner: agent => assert.equal(agent, parent),
    presetOf,
    ...policy,
  })
  const start = spec => composition.beginSpawn({ parent, check() {}, target: { kind: 'category', name: 'quick' }, readOnly: false, toolFilter: { deny: [] }, ...spec })
  const activate = (registration, agent) => registration.activate(() => {
    registry.set(agent.id, agent)
    selection.lifecycle.agentCreated({ agent })
    assert.equal(handlers['agent/created']({ agent, source: 'startup' }), undefined)
  })
  return { ctx, replayIO, composition, handlers, registry, start, activate, selection, parent, warnings }
}

/**
 * One audit JSONL record in the shape createAudit actually writes: the sink
 * prepends `weir/` to the type it is handed, so fixtures mirror that prepend.
 * A fixture reusing the unprefixed sink argument verbatim is what hid the
 * double-prefixed `weir/weir/delegate/spawn` defect.
 */
function sinkRecord(session, type, data) {
  return { time: Date.now(), session, type: `weir/${type}`, data }
}

function sectionOf(applied) {
  return applied.sections.find((section) => section.name === 'deployment:persona-prefix')
}

describe('child-composition fresh spawn', () => {
  it('applies the persona prefix section and the deny list inside the creation window', async () => {
    const { start, activate } = mount()
    const registration = await start({
      childId: 'child-1',
      lane: 'one-shot',
      label: 'child-label',
      persona: 'PERSONA-TEXT',
      toolFilter: { deny: ['send_message'] },
    })
    const { agent, applied } = fakeAgent()
    await activate(registration, agent)
    expect(registration.outcome()).toEqual({ ok: true })
    const section = sectionOf(applied)
    expect(section.order).toBe(42)
    expect(section.text).toBe('PERSONA-TEXT')
    // deny filter: requested names + CHILD_DENY_TOOLS ∩ known
    const deny = applied.restrictions[0].deny
    expect(deny).toContain('send_message')
    for (const name of CHILD_DENY_TOOLS) if (KNOWN.has(name)) expect(deny).toContain(name)
    expect(deny.every((name) => KNOWN.has(name))).toBe(true)
  })

  it('intersects allowlists with the child catalog so unmounted tools never make RC1 restrict() throw', async () => {
    for (const [known, expected] of [
      [new Set(['read']), ['read']],
      [new Set(['read', 'blackboard_read']), ['read', 'blackboard_read']],
      [new Set(['read', 'blackboard_list', 'blackboard_read']), ['read', 'blackboard_list', 'blackboard_read']],
    ]) {
      const { agent, applied } = fakeAgent({ toolsKnown: known })
      const { start, activate } = mount()
      const registration = await start({ childId: agent.id, persona: '', readOnly: true, target: { kind: 'agent', name: 'finder' }, toolFilter: { allow: ['read', 'grep', 'blackboard_list', 'blackboard_read'] } })
      await activate(registration, agent)
      assert.deepEqual(applied.restrictions, [{ allow: expected }])
    }
  })

  it('reports a failed outcome and rethrows when the application fails', async () => {
    const { start, activate } = mount()
    const registration = await start({
      childId: 'child-1',
      lane: 'one-shot',
      persona: 'PERSONA',
      toolFilter: { deny: [] },
    })
    const { agent } = fakeAgent()
    agent.ctx.tools.restrict = () => {
      throw new Error('restrict exploded')
    }
    let caught
    try {
      await activate(registration, agent)
    } catch (error) {
      caught = error
    }
    expect(caught?.message).toContain('failed to apply the child composition for "child-1"')
    expect(caught?.message).toContain('restrict exploded')
    const outcome = registration.outcome()
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toBe(caught)
  })

  it('reports a not-applied outcome when the creation window never ran', async () => {
    const { start } = mount()
    const registration = await start({ childId: 'child-9', persona: 'P' })
    const outcome = registration.outcome()
    expect(outcome.ok).toBe(false)
    expect(outcome.error.message).toContain('not applied inside the creation window')
    registration.forget()
  })

  it('ignores non-delegated agents entirely', async () => {
    const { start, handlers } = mount()
    await start({ childId: 'main-1', persona: 'P' })
    const { agent, applied } = fakeAgent({ id: 'main-1', header: { delegationDepth: 0 } })
    handlers['agent/created']({ agent })
    expect(applied.sections).toHaveLength(0)
    expect(applied.restrictions).toHaveLength(0)
  })
})

describe('child-composition cold resume', () => {
  const composition = { lane: 'supervised', childId: 'child-1', target: { kind: 'category', name: 'quick' }, persona: 'WORKER', readOnly: false, toolFilter: { deny: [] } }
  function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'weir-composition-'))
    const cwd = join(root, 'ws')
    t.after(async () => { await flushAudit(cwd); rmSync(root, { recursive: true, force: true }) })
    mkdirSync(join(cwd, '.weir'), { recursive: true })
    const profile = { home: root, name: 'it' }
    const file = join(cwd, '.weir', 'audit.jsonl')
    const authority = join(root, 'weir', 'profiles', 'it', 'delegate-children', 'child-1.json')
    const fresh = (opts = {}) => fakeAgent({ header: { cwd, agentPreset: 'weir' }, ...opts })
    const boot = (deps = {}) => {
      const replayIO = createChildReplayIO(profile)
      t.after(() => replayIO.close())
      const h = mount({ shellName: 'bash', replayIO, profile, ...deps })
      h.parent.session.header.cwd = cwd
      h.parent.session.header.agentPreset = 'weir'
      const { selection } = h
      t.after(selection.close)
      const history = childHistory(h.parent, 'child-1', '', 'weir')
      h.ctx.subagents = history.subagents
      h.ctx.get = key => ({ agents: h.registry, agentPresets: selection.agentPresets, profileContext: profile, ...history })[key]
      h.selection = selection
      return h
    }
    async function spawn(spec, deps = {}) {
      const live = boot({ audit: createAudit({ emit() {} }), ...deps })
      const registration = await live.start({ ...composition, ...spec })
      await live.activate(registration, fresh().agent)
      assert.deepEqual(registration.outcome(), { ok: true })
      live.composition.dispose()
    }
    return { cwd, file, authority, fresh, boot, spawn }
  }
  it('rechecks the previous authority after a writer claim before handing off to the host', async t => {
    const f = fixture(t)
    const worktree = { laneId: 'a-001', lanePath: join(f.cwd, 'lane'), scope: null, readOnly: false }
    await f.spawn({ worktree })
    const h = f.boot({ lanes: () => ({
      guardSpecOf: async () => ({ ...worktree, current: () => true }),
      async claimChildBinding() { writeFileSync(f.authority, '{'); return true },
    }) })
    let delivered = false
    const receipt = (await h.replayIO.read('child-1', f.cwd)).value
    await assert.rejects(async () => {
      const ready = await h.composition.prepareResume(h.parent, receipt, undefined, () => true)
      await ready.deliver(() => { delivered = true })
    }, /Re-delegate/)
    assert.equal(delivered, false)
    assert.equal(readFileSync(f.authority, 'utf8'), '{')
  })
  const shellGuard = { bash: { allow: ['ls', 'private-old'], gitAllow: [], deny: ['touch'] } }
  const resume = async (boot, agent) => {
    let prepared
    const create = () => {
      boot.registry.set(agent.id, agent)
      if (agent.session.header.agentPreset === 'weir' && prepared) boot.selection.lifecycle.agentCreated({ agent })
      assert.equal(boot.handlers['agent/created']({ agent, source: 'resume' }), undefined)
    }
    if (agent.session.header.agentPreset !== 'weir') return create()
    const previous = boot.registry.get(agent.id)
    if (previous) boot.selection.lifecycle.forget(previous)
    boot.registry.delete(agent.id)
    const read = await boot.replayIO.read(agent.id, boot.parent.session.header.cwd)
    if (!read.ok || !read.value) return create()
    prepared = await boot.composition.prepareResume(boot.parent, read.value, undefined, () => true)
    return prepared.deliver(create)
  }

  it('retains only the reference privately and refuses a cold start without current authorization', async t => {
    const f = fixture(t)
    const timeline = { tree: 'private-tree', tasks: ['leaf'] }
    await f.spawn({ timeline })
    assert.deepEqual(JSON.parse(readFileSync(f.authority)).timeline, timeline)
    await flushAudit(f.cwd)
    assert.doesNotMatch(readFileSync(f.file, 'utf8'), /private-tree/)
    const lanes = () => ({ writerBindingOf: async () => 'unbound' })
    await assert.rejects(async () => resume(f.boot({ lanes }), f.fresh().agent), /Timeline/)
    const tools = ['timeline_tree', 'timeline_tasks', 'timeline_read', 'timeline_pull', 'timeline_reply']
    const { agent, applied } = f.fresh({ toolsKnown: new Set([...tools, 'todo_write']) })
    await resume(f.boot({ lanes, authorizeReplay: (_, receipt) => assert.deepEqual(receipt.timeline, timeline) }), agent)
    assert.deepEqual(applied.restrictions, [{ deny: tools }])
  })

  it('replays a read-only receipt with the live shell guard or removes the shell when disabled', async (t) => {
    const f = fixture(t)
    await f.spawn({ target: { kind: 'agent', name: 'finder' }, readOnly: true, shellGuard, toolFilter: { allow: ['read', 'bash'] } })
    const { agent, applied } = f.fresh()
    await flushAudit(f.cwd)
    assert.doesNotMatch(readFileSync(f.file, 'utf8'), /private-old/)
    const policy = { enabled: true, lists: { bash: { allow: ['ls', 'new'], gitAllow: [], deny: ['touch'] } } }
    const live = f.boot({ robash: () => policy })
    assert.equal(await resume(live, agent), undefined)
    assert.equal(sectionOf(applied).text, 'WORKER')
    assert.deepEqual(applied.restrictions, [{ allow: ['read', 'bash'] }])
    assert.equal(applied.guards[0]({ name: 'bash', arguments: { command: 'ls' } }), undefined)
    assert.match(applied.guards[0]({ name: 'bash', arguments: { command: 'touch disposable.txt' } }), /explicitly denied/)
    assert.match(applied.guards[0]({ name: 'bash', arguments: { command: 'private-old' } }), /read-only/)
    assert.match(applied.guards[0]({ name: 'bash', arguments: { command: 'new' } }), /read-only/)
    policy.enabled = false
    assert.match(applied.guards[0]({ name: 'bash', arguments: { command: 'ls' } }), /read-only/)
    policy.enabled = true
    const broken = f.fresh().agent
    broken.ctx.tools.guard = () => { throw new Error('guard unavailable') }
    await assert.rejects(resume(live, broken), /guard unavailable.*Re-delegate/)
    const disabled = f.fresh()
    await resume(f.boot({ robash: () => ({ enabled: false }) }), disabled.agent)
    assert.deepEqual(disabled.applied.restrictions, [{ allow: ['read'] }])
    assert.deepEqual(disabled.applied.guards, [])
    const unrestricted = f.fresh().agent
    unrestricted.ctx.tools.restrict = () => { throw new Error('restriction unavailable') }
    await assert.rejects(resume(f.boot(), unrestricted), /restriction unavailable.*Re-delegate/)
  })

  it('revokes a disposed child guard without revoking a same-ID replacement', async t => {
    const f = fixture(t)
    await f.spawn({ target: { kind: 'agent', name: 'finder' }, readOnly: true, shellGuard, toolFilter: { allow: ['read', 'bash'] } })
    const live = f.boot({ robash: () => ({ enabled: true, lists: shellGuard }) })
    const first = f.fresh(), second = f.fresh()
    await resume(live, first.agent)
    await resume(live, second.agent)
    const check = child => child.applied.guards[0]({ name: 'bash', arguments: { command: 'ls' } })
    assert.equal(check(first), undefined)
    live.handlers['agent/disposed']?.({ agent: first.agent })
    assert.ok(check(first))
    assert.equal(check(second), undefined)
    live.composition.dispose()
    assert.ok(check(second))
    const receipt = JSON.parse(readFileSync(f.authority, 'utf8'))
    delete receipt.shellCeiling
    writeFileSync(f.authority, JSON.stringify(receipt))
    const legacy = f.fresh()
    await resume(f.boot({ robash: () => ({ enabled: true, lists: shellGuard }) }), legacy.agent)
    assert.deepEqual(legacy.applied.restrictions, [{ allow: ['read'] }])
    assert.deepEqual(legacy.applied.guards, [])
  })

  it('waits for a matching live lane spec and rejects lost or changed lane restrictions', async (t) => {
    const f = fixture(t)
    const { agent, applied } = f.fresh()
    const worktree = { laneId: 'a-001', lanePath: join(f.cwd, 'lane'), scope: ['src/**'], readOnly: false }
    await f.spawn({ worktree })
    const entered = Promise.withResolvers()
    const hooks = { 'tools/pre-execute': [], 'tools/execute': [] }
    agent.ctx.on = (event, handler) => {
      hooks[event].push(handler)
      return () => hooks[event].splice(hooks[event].indexOf(handler), 1)
    }
    const spec = {
      ...worktree, resolve: path => path, current: () => true,
      prove: async (owner, path) => {
        assert.equal(owner, agent)
        return { path }
      },
    }
    const delivered = Symbol('delivered')
    async function dispatch(name, args) {
      const exec = { agent, name, arguments: args }
      const run = (event, end) => hooks[event].reduceRight(
        (next, handler) => () => handler(exec, next), end)()
      const allowed = Symbol('allowed')
      assert.equal(await run('tools/pre-execute', () => allowed), allowed)
      for (const guard of applied.guards) {
        const refusal = guard(exec)
        assert.notEqual(typeof refusal?.then, 'function')
        if (refusal !== undefined) return refusal
      }
      return run('tools/execute', () => delivered)
    }
    let finish
    const lookup = new Promise(resolve => { finish = resolve })
    const live = f.boot({ lanes: () => ({ claimChildBinding: async () => true, guardSpecOf(session, laneId, options) {
      entered.resolve()
      assert.equal(session, live.parent.session)
      assert.equal(laneId, 'a-001')
      assert.deepEqual(options, { cwd: f.cwd, childId: agent.id, readOnly: false })
      return lookup
    } }) })
    const created = resume(live, agent)
    assert.ok(created instanceof Promise)
    await entered.promise
    assert.equal(applied.guards.length, 0)
    assert.equal(applied.restrictions.length, 0, 'no creation during slow lane lookup')
    finish(spec)
    await created
    assert.equal(applied.restrictions.length, 1)
    assert.equal(applied.guards.length, 1)
    assert.match(await dispatch('bash', { command: 'ls', workdir: f.cwd }), /outside the lane/)
    assert.match(await dispatch('write', { file_path: join(worktree.lanePath, 'other', 'x.js') }), /outside the lane scope/)
    assert.equal(await dispatch('write', { file_path: join(worktree.lanePath, 'src', 'x.js') }), delivered)
    const broken = f.fresh().agent
    broken.ctx.tools.guard = () => { throw new Error('lane attachment failed') }
    await assert.rejects(resume(live, broken), /lane attachment failed.*Re-delegate/)
    await assert.rejects(resume(f.boot(), agent), /no matching live guard spec.*Re-delegate/)
    const changed = () => ({ guardSpecOf: async () => ({ ...spec, scope: null }) })
    await assert.rejects(resume(f.boot({ lanes: changed }), agent), /no matching live guard spec.*Re-delegate/)
  })

  it('refuses parseable receipts that contradict the role, allowlist, or lane', async (t) => {
    const f = fixture(t)
    await f.spawn({ target: { kind: 'agent', name: 'finder' }, readOnly: true, shellGuard, toolFilter: { allow: ['read', 'bash'] } })
    const receipt = JSON.parse(readFileSync(f.authority, 'utf8'))
    for (const patch of [
      { toolFilter: { allow: ['read', 'write'] } },
      { toolFilter: { allow: ['read', 'web_fetch'] } },
      { readOnly: false, toolFilter: { deny: [] } },
      { lane: 'continuable', worktree: { laneId: 'a-001', lanePath: f.cwd, scope: null, readOnly: true } },
    ]) {
      writeFileSync(f.authority, JSON.stringify({ ...receipt, ...patch }))
      const { agent, applied } = f.fresh()
      await assert.rejects(resume(f.boot(), agent), /trusted evidence.*Re-delegate/)
      assert.deepEqual(applied, { sections: [], restrictions: [], guards: [] })
    }
  })
  it('preserves explicitly configured specialist tools without widening the receipt', async (t) => {
    const f = fixture(t)
    const agents = { research: { tools: ['read', 'web_fetch'] } }
    await f.spawn({ target: { kind: 'agent', name: 'research' }, readOnly: true, toolFilter: { allow: ['web_fetch'] } }, { agents })
    const { agent, applied } = f.fresh({ toolsKnown: new Set([...KNOWN, 'web_fetch']) })
    await resume(f.boot({ agents }), agent)
    assert.deepEqual(applied.restrictions, [{ allow: ['web_fetch'] }])
  })

  for (const kind of ['absent', 'legacy', 'malformed', 'aged-out', 'audit-only']) {
    it(`refuses ${kind} evidence without changing anything on the child`, async (t) => {
      const f = fixture(t)
      const audit = sinkRecord('parent-1', SPAWN_FACT_TYPE, kind === 'legacy' ? { childId: 'child-1' } : composition)
      const lines = kind === 'absent' ? '' : JSON.stringify(audit) + '\n'
      const padding = kind === 'aged-out' ? JSON.stringify({ type: 'fixture', data: '.'.repeat(270_000) }) + '\n' : ''
      writeFileSync(f.file, lines + padding)
      if (kind === 'malformed') {
        await f.spawn({})
        await flushAudit(f.cwd)
        writeFileSync(f.authority, '{ truncated')
      }
      const before = readFileSync(f.file)
      const { agent, applied } = f.fresh()
      await assert.rejects(resume(f.boot(), agent), /cannot resume Weir child.*Re-delegate/)
      assert.deepEqual(applied, { sections: [], restrictions: [], guards: [] })
      assert.deepEqual(readFileSync(f.file), before)
    })
  }

  it('keeps other presets unaffected even in a workspace with Weir audit records', async (t) => {
    const f = fixture(t)
    await f.spawn({})
    const { agent, applied } = fakeAgent({ header: { cwd: f.cwd, agentPreset: 'standard' } })
    await resume(f.boot({ presetOf: () => 'weir' }), agent)
    assert.deepEqual(applied, { sections: [], restrictions: [], guards: [] })
  })

  it('admits a no-lane writer only after independent confirmation of no binding', async (t) => {
    const f = fixture(t)
    await f.spawn({}) // supervised writer without a lane is valid
    for (const verdict of ['unbound', 'bound', undefined]) {
      const { agent, applied } = f.fresh()
      const boot = f.boot({ lanes: () => ({ writerBindingOf: async (session, id) => {
        assert.equal(session, boot.parent.session)
        assert.equal(id, agent.id)
        return verdict
      } }) })
      if (verdict === 'unbound') {
        await resume(boot, agent)
        assert.equal(applied.restrictions.length, 1)
      } else {
        await assert.rejects(async () => resume(boot, agent), /lane binding.*Re-delegate/)
        assert.deepEqual(applied, { sections: [], restrictions: [], guards: [] })
      }
    }
  })

  it('replays a valid receipt with no audit tail and re-applies the orchestrator-tool deny list', async (t) => {
    const f = fixture(t)
    const emitted = []
    await f.spawn({}, { audit: createAudit({ emit: (type) => emitted.push(type) }) })
    assert.equal(SPAWN_FACT_TYPE, 'delegate/spawn')
    assert.equal(SPAWN_FACT_RECORD_TYPE, 'weir/delegate/spawn')
    assert.deepEqual(emitted, [SPAWN_FACT_RECORD_TYPE])
    await flushAudit(f.cwd)
    assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).type, SPAWN_FACT_RECORD_TYPE)
    writeFileSync(f.file, '')
    const { agent, applied } = f.fresh()
    await resume(f.boot({ lanes: () => ({ writerBindingOf: async () => 'unbound' }) }), agent)
    assert.deepEqual(applied.restrictions[0].deny, CHILD_DENY_TOOLS.filter(name => KNOWN.has(name)))
  })
})

describe('child-composition dispose', () => {
  it('unregisters the listener and clears pending entries', async () => {
    const { composition, handlers, start } = mount()
    await start({ childId: 'child-1', persona: 'P' })
    expect(typeof handlers['agent/created']).toBe('function')
    composition.dispose()
    expect(handlers['agent/created']).toBe(undefined)
  })
})
