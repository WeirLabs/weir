import { describe, expect, it } from '../test/helpers.js'
import { apply, inject, name } from '../src/core/index.js'
import { DOCTRINE, DOCTRINE_SECTION_NAME, DOCTRINE_SECTION_ORDER, DOCTRINE_VARIABLE_NAME } from '../src/core/doctrine.js'
import { harness, active } from './helpers/task-execution.js'
import { readFileSync } from 'node:fs'

function fakeCtx() {
  const registrations = []
  const variables = new Map()
  const listeners = new Map()
  return {
    registrations,
    listeners,
    on(event, callback) {
      listeners.set(event, callback)
      return () => listeners.delete(event)
    },
    variables,
    systemPrompt: {
      section(section) {
        registrations.push(section)
        return () => registrations.splice(registrations.indexOf(section), 1)
      },
      variable(name, provider) {
        variables.set(name, provider)
        return () => variables.delete(name)
      },
    },
  }
}

describe('weir-core', () => {
  it('declares the expected plugin metadata', () => {
    expect(name).toBe('weir-core')
    expect(inject).toEqual(['systemPrompt'])
  })

  it('registers the doctrine section with its canonical placement', () => {
    const ctx = fakeCtx()
    const dispose = apply(ctx)
    expect(ctx.registrations).toHaveLength(3)
    const [section, guidance] = ctx.registrations
    expect(guidance.name).toBe('orchestrator:task-guidance')
    expect(guidance.order).toBe(601)
    expect(section.name).toBe(DOCTRINE_SECTION_NAME)
    expect(section.name).toBe('orchestrator:doctrine')
    expect(section.order).toBe(DOCTRINE_SECTION_ORDER)
    // Static bare variable reference: the suppression rides the variable
    // provider (evaluated at every assembly) — '' for a delegated child,
    // DOCTRINE (byte-identical) for main-shaped contexts.
    expect(section.text).toBe(`{{${DOCTRINE_VARIABLE_NAME}}}`)
    const doctrine = ctx.variables.get(DOCTRINE_VARIABLE_NAME)
    expect(typeof doctrine).toBe('function')
    expect(doctrine(undefined)).toBe(DOCTRINE)
    expect(doctrine({ agent: { session: { header: {} } } })).toBe(DOCTRINE)
    expect(doctrine({ agent: { session: { header: { delegationDepth: 0 } } } })).toBe(DOCTRINE)
    expect(doctrine({ agent: { session: { header: { delegationDepth: 1 } } } })).toBe('')
    expect(doctrine({ agent: { session: { header: { delegationDepth: 2 } } } })).toBe('')
    expect(typeof dispose).toBe('function')
  })

  it('updates and withdraws one literal supplemental section per main session assembly', () => {
    const ctx = fakeCtx()
    let instructions
    ctx.get = name => name === 'weirSettings' ? { get: key => key === 'core' ? { instructions } : undefined } : undefined
    const dispose = apply(ctx)
    const main = { session: { header: { id: 'main' } } }
    const section = ctx.registrations.find(row => row.name === 'orchestrator:custom-instructions')
    expect(section).toEqual({ name: 'orchestrator:custom-instructions', order: 650, text: '{{weir_orchestrator_instructions}}' })
    const render = ctx.variables.get('weir_orchestrator_instructions')
    expect(render(main)).toBe('')
    instructions = '    先写 `{{model}}`\n\n  - {{unknown_variable}}  \n'
    const first = render(main)
    expect(first).toContain(`\n${instructions}\n`)
    expect(first).toContain('Supplemental instructions from the user')
    expect(render(main)).toBe(first)
    expect(render({ agent: { session: { header: { id: 'fork', origin: 'rewind' } } } })).toBe(first)
    instructions = 'Only current guidance'
    expect(render(main)).toContain(instructions)
    expect(render(main)).not.toContain('{{model}}')
    expect(ctx.variables.get(DOCTRINE_VARIABLE_NAME)(main)).toBe(DOCTRINE)
    for (instructions of ['', ' \t\n', undefined, 123]) expect(render(main)).toBe('')
    dispose()
    expect(ctx.registrations).toHaveLength(0)
    expect(ctx.variables.size).toBe(0)
  })

  it('does not read instructions outside a main session or share them between profiles', t => {
    const ctx = fakeCtx(), other = fakeCtx()
    let reads = 0
    ctx.get = () => { reads++; return { get: () => ({ instructions: 'Profile A' }) } }
    t.after(apply(ctx))
    t.after(apply(other))
    const render = ctx.variables.get('weir_orchestrator_instructions')
    for (const context of [undefined, {}, { session: {} }, { agent: {} }]) expect(render(context)).toBe('')
    expect(render({ session: { header: {} } })).toBe('')
    for (const flags of [{ delegationDepth: 1 }, { delegationDepth: 2 }, { origin: 'subagent' }, { origin: 'side' }]) {
      const session = { header: { id: 'child', ...flags } }
      expect(render({ session })).toBe('')
      expect(render({ agent: { session } })).toBe('')
    }
    expect(reads).toBe(0)
    const main = { session: { header: { id: 'main', delegationDepth: 0 } } }
    expect(render(main)).toContain('Profile A')
    const renderOther = other.variables.get('weir_orchestrator_instructions')
    expect(renderOther(main)).toBe('')
    other.get = () => ({ get: () => ({ instructions: 'Profile B' }) })
    expect(renderOther(main)).toContain('Profile B')
    expect(renderOther(main)).not.toContain('Profile A')
  })

  it('retracts only committed nonempty instructions on the affected main Agent', () => {
    const ctx = fakeCtx()
    const dispose = apply(ctx)
    const created = ctx.listeners.get('agent/created')
    const scoped = new Set()
    function open({ name = 'weir:custom-mode', text = 'Legacy', needsRebuild = false, header = {}, nodes = [1] } = {}) {
      const session = { header, surface: { systemNodes: nodes }, readonlyView: () => ({
        getState: key => key === 'systemSections' && { value: { needsRebuild, sections: [{ name, text }] } },
      }) }
      const agent = { session, ctx: { systemPrompt: { section(row) {
        scoped.add(row)
        return () => scoped.delete(row)
      } } } }
      created({ agent })
      return agent
    }
    open({ nodes: [] })
    open({ text: '' })
    open({ name: 'unrelated', text: 'weir:custom-mode' })
    open({ name: 'orchestrator:custom-instructions' })
    open({ needsRebuild: true })
    open({ header: { origin: 'subagent' } })
    open({ header: { delegationDepth: 1 } })
    open({ header: { origin: 'side' } })
    expect(scoped.size).toBe(0)
    open()
    open({ header: { origin: 'rewind' } })
    expect(scoped.size).toBe(2)
    expect([...scoped][0]).toEqual({ name: 'weir:custom-mode', order: 640, text: '' })
    expect(ctx.registrations.map(row => row.name)).toEqual([DOCTRINE_SECTION_NAME, 'orchestrator:task-guidance', 'orchestrator:custom-instructions'])
    dispose()
    expect(scoped.size).toBe(0)
    expect(ctx.listeners.size).toBe(0)
  })

  it('doctrine covers every contracted rule', () => {
    const required = [
      'Orchestrator',
      'DIRECT', 'SINGLE', 'FAN-OUT', 'PIPELINE',
      'disjoint write scopes',
      'delegate(category=...)',
      'delegate(agent=...)',
      'finder', 'scholar', 'advisor',
      'TASK:', 'DELIVERABLE', 'SCOPE', 'VERIFY', 'STOP WHEN',
      'one-shot',
      "mode: 'continuable'",
      'only possible with continuable children',
      'run items concurrently', 'does not cancel siblings',
      'end the turn',
      'job_output',
      'Evidence closes work',
      'stop_continuation',
      'compact_context',
      'hash_edit', '>>> mismatch',
    ]
    for (const phrase of required) {
      expect(DOCTRINE, `doctrine must mention ${phrase}`).toContain(phrase)
    }
  })

  it('keeps coupled work in the main loop and gates delegation on concrete benefits', () => {
    const required = [
      'Start with DIRECT',
      'tightly coupled work that shares judgment, data, or context',
      'regardless of size or file count',
      'genuinely independent parallel work with disposable context',
      'fresh-context containment',
      'tool/permission/instruction isolation',
      'independent black-box verification',
      'parallel execution is itself a concrete benefit',
      'reading and verifying each prerequisite result',
    ]
    for (const phrase of required) {
      expect(DOCTRINE, `doctrine must mention ${phrase}`).toContain(phrase)
    }
    expect(DOCTRINE).not.toContain('DIRECT: trivial, single-file, one-tool work')
  })

  it('treats disjoint scopes as a safety prerequisite rather than a delegation benefit', () => {
    expect(DOCTRINE).toContain('disjoint write scopes are a safety prerequisite')
    expect(DOCTRINE).toContain('never sufficient justification for delegation or FAN-OUT')
    expect(DOCTRINE).toContain('no two children edit the same files')
    expect(DOCTRINE).not.toContain('Delegation requires disjoint write scopes:')
    expect(DOCTRINE).not.toContain('Default to fan-out whenever write scopes are disjoint.')
  })

  it('doctrine carries no retired curated-agent name', () => {
    expect(DOCTRINE).not.toContain('explore')
    expect(DOCTRINE).not.toContain('librarian')
    expect(DOCTRINE).not.toContain('oracle')
  })

  it('topology guidance recommends delegate rather than removed native tools', () => {
    for (const removed of ['workflow', 'subagent', 'subagent_fork', 'list_subagent_models']) {
      expect(DOCTRINE).not.toContain(`\`${removed}\``)
    }
    expect(DOCTRINE).toContain('batch `delegate`')
    expect(DOCTRINE).toContain('sequence `delegate`')
  })

  it('doctrine scopes the follow-up promise to continuable children', () => {
    // The unscoped promise "a child gets exactly one follow-up" predated the
    // continuable lane and promised what a one-shot child can never receive;
    // the guidance now picks the mode first and scopes the follow-up to it.
    expect(DOCTRINE).toContain('Pick the delegation mode')
    expect(DOCTRINE).toContain('Default to one-shot')
    expect(DOCTRINE).not.toContain('answers with an ack only, gets exactly one follow-up')
  })
  it('planned compaction prompts distinguish queued from confirmed results', () => {
    const skill = readFileSync(new URL('../skills/deep-work/SKILL.md', import.meta.url), 'utf8')
    for (const text of [DOCTRINE, skill]) {
      expect(text).toContain('queued')
      expect(text).toContain('blocked')
      expect(text).toContain('genuine user input')
      expect(text).not.toContain('Never let a provider hard-truncate')
    }
  })
})

const guidance = 'orchestrator:task-guidance'
const question = id => ({ id, source: { kind: 'user' } })

function taskPrompt(t, h, doctrine = DOCTRINE) {
  const ctx = fakeCtx()
  t.after(apply(ctx))
  return (overrides = {}) => {
    const declarations = [...h.tools.values()]
    const toolStep = { agent: h.agent, declarations, declares: def => declarations.includes(def) }
    const context = { agent: h.agent, session: h.session, toolStep, ...overrides }
    const sections = Object.fromEntries(ctx.registrations.map(({ name, text }) =>
      [name, ctx.variables.get(text.slice(2, -2))(context)]))
    h.handlers['system-prompt/assemble']?.({}, context, () => {})
    expect(sections[DOCTRINE_SECTION_NAME]).toBe(doctrine)
    return sections
  }
}

for (const owner of ['Timeline', 'Todo', 'none']) it(`keeps guidance across input admission (owner: ${owner})`, async t => {
  const list = owner === 'Todo'
  const h = harness(t, { timeline: !list, list }), render = taskPrompt(t, h)
  if (list) h.write([{ content: 'verified', status: 'completed' }])
  if (owner === 'Timeline') {
    h.tree(); h.patch([active('T')]); h.patch([{ id: 'T', status: 'done' }])
  }
  const first = render()
  expect(first[guidance]).toContain(list ? 'todo_write' : 'timeline_tasks')
  h.end({ kind: 'completed' })
  const message = question('followup')
  h.insert(message); h.start(null)
  const admitted = render()
  h.event('step/start', {}); h.event('user/message', message)
  const next = render()
  t.diagnostic([first, admitted, next].map(parts => Object.values(parts).map(text => text.length).join('/')).join(' → '))
  expect(admitted).toEqual(first)
  expect(next).toEqual(first)
})

it('keeps doctrine stable across progress and changes only the current plan guidance', async t => {
  const h = harness(t, { list: true }), render = taskPrompt(t, h)
  const prompt = () => render()[guidance]
  const original = prompt()
  expect(original).toContain('timeline_tasks')
  expect(original).toContain('status:active')
  expect(original).toContain('timeline: {tree, tasks}')
  expect(original).toContain('list with optional tree/status/limit')
  expect(original).toContain('report alone or annotation alone')
  expect(original).not.toContain('todo_write')
  h.write()
  expect(prompt()).toContain('todo_write')
  expect(prompt()).not.toContain('timeline_tasks')
  h.tree(); h.patch([active('code')])
  expect(prompt()).toBe(original)
  h.patch([{ id: 'code', status: 'done' }])
  expect(prompt()).toBe(original)
  h.values.plan.pending = true; h.publish('plan')
  expect(prompt()).toBe('')
  expect(render()[DOCTRINE_SECTION_NAME]).toContain('approval')
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  expect(patch.match(/Do not mirror an unapproved plan/g)).toHaveLength(2)
})

it('withdrawn Timeline does not redirect guidance to residual Todo', async t => {
  const h = harness(t, { list: true }), render = taskPrompt(t, h)
  const prompt = () => render()[guidance]
  h.write(); h.tree(); h.patch([active('T')])
  for (const name of ['timeline_tree', 'timeline_tasks', 'timeline_read', 'timeline_pull']) h.tools.delete(name)
  h.handlers['tools/change']()
  expect(prompt()).not.toContain('todo_write')
  expect(prompt()).not.toContain('timeline_tasks')
  expect(h.status().source).toBe(null)
  expect(h.status().unresolved).toBe(true)
  expect(h.handoff().valid).toBe(false)
  h.event('step/start', {}); h.write()
  expect(prompt()).toContain('todo_write')
})

for (const state of ['stalled', 'blocked', 'failed']) it(`keeps ${state} attribution out of model guidance and handoff`, async t => {
  const h = harness(t, { list: true, config: { maxConsecutive: 1, errorRetryMax: 0 } }), render = taskPrompt(t, h)
  h.write(); h.tree(); h.patch([active('T')])
  if (state === 'failed') h.end()
  else {
    await h.boundary(); h.agent.inbox.nextStep = []
    if (state === 'blocked') h.patch([{ id: 'T', done: [1, 1] }])
    await h.boundary(); h.end({ kind: 'completed' })
  }
  expect(h.status().state).toBe(state)
  expect(h.status().source).toBe('timeline')
  expect(h.status().todos).toBe(null)
  expect(h.scope().revoked).toBe(true)
  expect(h.handoff().valid).toBe(false)
  expect(render()[guidance]).toBe('')
  if (state === 'blocked') h.tree('B')
  else {
    h.tools.delete('timeline_tasks'); h.handlers['tools/change']()
    h.tools.set('timeline_tasks', { name: 'timeline_tasks' }); h.handlers['tools/change']()
  }
  expect(h.status().source).toBe(null)
})

it('switches Todo directly to the Timeline default on steer and rejects the old receipt', async t => {
  const h = harness(t, { list: true }), render = taskPrompt(t, h)
  const initial = render()
  expect(initial[guidance]).toContain('timeline_tasks')
  h.write()
  expect(render()[guidance]).toContain('todo_write')
  h.tree()
  h.patch([active('T')], { beforeResult() {
    h.insert(question('a'), 'nextStep')
    expect(render()).toEqual(initial)
    h.insert(question('b'), 'nextStep')
  } })
  expect(h.scope().revoked).toBe(true)
  expect(h.handoff().valid).toBe(false)
  expect(render()).toEqual(initial)
  h.event('step/start', {})
  for (const message of h.agent.inbox.nextStep.splice(0)) h.event('user/message', message)
  expect(render()).toEqual(initial)
  expect(h.scope().tree).toBe(null)
  await h.boundary()
  expect(h.steers).toHaveLength(0)
})

it('keeps guidance without retaining a retry, grant or handoff', async t => {
  const h = harness(t), render = taskPrompt(t, h)
  h.tree(); h.patch([active('T')]); h.end()
  const initial = render()
  expect(h.status().retrying).toBe(true)
  h.insert(question('a')); h.insert(question('b'))
  expect(h.timers[0].cancelled).toBe(true)
  expect(h.status().source).toBe(null)
  expect(render()).toEqual(initial)
  h.timers[0].fire()
  expect(h.followups).toHaveLength(0)
  expect(h.scope().revoked).toBe(true)
  expect(h.handoff().valid).toBe(false)
})

for (const loss of ['before', 'during', 'definition', 'projection', 'active', 'pending']) {
  it(`withdraws guidance on real loss without promoting residual Todo: ${loss}`, async t => {
    const h = harness(t, { list: true }), render = taskPrompt(t, h)
    h.write(); h.tree(); h.patch([active('T')])
    expect(render()[guidance]).toContain('timeline_tasks')
    if (loss !== 'before') h.insert(question('first'))
    if (loss === 'projection') {
      h.overrides.timeline = { seq: -1 }; h.publish()
    } else if (loss === 'active' || loss === 'pending') {
      h.values.plan[loss] = true; h.publish('plan')
    } else {
      if (loss === 'definition') h.tools.set('timeline_tasks', { name: 'timeline_tasks' })
      else for (const key of h.tools.keys()) if (key.startsWith('timeline_')) h.tools.delete(key)
      h.handlers['tools/change']()
    }
    h.insert(question('again')); h.start(null)
    expect(render()[guidance]).toBe('')
    expect(h.handoff().valid).toBe(false)
    expect(h.scope().revoked).toBe(true)
  })
}

it('does not downgrade a queued Timeline default to a residual checklist', async t => {
  const h = harness(t, { list: true }), render = taskPrompt(t, h)
  expect(render()[guidance]).toContain('timeline_tasks')
  h.insert(question('one'))
  for (const key of h.tools.keys()) if (key.startsWith('timeline_')) h.tools.delete(key)
  h.handlers['tools/change']()
  expect(render()[guidance]).toBe('')
})

for (const late of [false, true]) for (const change of ['removed', 'replaced', 'unchanged']) {
  it(`checks Timeline across the first queued input before admission: ${late ? 'late mount' : 'present'} then ${change}`, async t => {
    const h = harness(t, { header: { agentPreset: 'standard' }, list: true }), render = taskPrompt(t, h)
    const tools = new Map(h.tools)
    if (late) h.tools.clear()
    const registry = h.services.agentPresets
    registry.composedPreset = () => 'weir'
    registry.serviceFor = () => h.api
    h.handlers['agent-preset/selected'](h.agent.id, 'weir')
    if (late) expect(render()[guidance]).toBe('')
    else expect(render()[guidance]).toContain('timeline_tasks')
    h.insert(question('first'))
    if (late) {
      for (const [key, def] of tools) h.tools.set(key, def)
      h.handlers['tools/change']()
      expect(render()[guidance]).toContain('timeline_tasks')
    }
    if (change === 'removed') {
      for (const key of h.tools.keys()) if (key.startsWith('timeline_')) h.tools.delete(key)
    } else if (change === 'replaced') h.tools.set('timeline_tasks', { name: 'timeline_tasks' })
    h.handlers['tools/change']()
    const expected = render()[guidance]
    if (change === 'unchanged') expect(expected).toContain('timeline_tasks')
    else expect(expected).toBe('')
    h.insert(question('again')); h.start(null)
    expect(render()[guidance]).toBe(expected)
    expect(h.handoff().valid).toBe(false)
  })
}
it('checks current step identity and definitions without mutating live authorization', async t => {
  const h = harness(t, { list: true }), render = taskPrompt(t, h)
  h.tree(); h.patch([active('T')])
  const before = h.handoff(), initial = render()
  let changes = 0
  t.after(h.api.onScopeChange(() => changes++))
  const declarations = [...h.tools.values()].map(def => def.name === 'timeline_tasks' ? { ...def } : def)
  expect(render({ toolStep: { agent: h.agent, declarations, declares: def => declarations.includes(def) } })[guidance]).toBe('')
  expect(render({ toolStep: undefined })[guidance]).toBe('')
  expect(render({ toolStep: { agent: {}, declarations, declares: () => true } })[guidance]).toBe('')
  expect(render({ session: { ...h.session } })[guidance]).toBe('')
  expect(render()).toEqual(initial)
  expect(h.handoff()).toEqual(before)
  expect(changes).toBe(0)
  h.tools.delete('timeline_pull')
  expect(render()[guidance]).toBe('')
  expect(changes).toBe(0)
})

it('isolates mounts even for equal session IDs and honors stop until commit', async t => {
  const h = harness(t), render = taskPrompt(t, h)
  const other = harness(t, { timeline: false, list: true }), list = taskPrompt(t, other)
  const child = harness(t, { header: { delegationDepth: 1 } })
  expect(taskPrompt(t, child, '')()[guidance]).toBe('')
  expect(render()[guidance]).toContain('timeline_tasks')
  const original = list()
  expect(original[guidance]).toContain('todo_write')
  other.write(); await other.stop('Need approval')
  other.insert(question('resume'))
  expect(list()[guidance]).toBe('')
  other.start()
  expect(list()).toEqual(original)
  expect(other.handoff().task).toBe(null)
  other.dispose()
  expect(list()[guidance]).toBe('')
  expect(render()[guidance]).toContain('timeline_tasks')
})

for (const list of [false, true]) it(`preserves same-source steering without old work (Todo: ${list})`, t => {
  const h = harness(t, { timeline: !list, list }), render = taskPrompt(t, h)
  if (list) h.write()
  else { h.tree(); h.patch([active('T')]) }
  const initial = render()
  expect(initial[guidance]).toContain(list ? 'todo_write' : 'timeline_tasks')
  h.insert(question('steer'), 'nextStep')
  const [message] = h.agent.inbox.nextStep.splice(0)
  expect(render()).toEqual(initial)
  expect(h.handoff().valid).toBe(false)
  h.event('step/start', {}); h.event('user/message', message)
  expect(render()).toEqual(initial)
  expect(h.handoff().task).toBe(null)
})
