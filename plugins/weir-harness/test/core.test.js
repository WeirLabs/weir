import { describe, expect, it } from '../test/helpers.js'
import { apply, inject, name } from '../src/core/index.js'
import { DOCTRINE, DOCTRINE_SECTION_NAME, DOCTRINE_SECTION_ORDER, DOCTRINE_VARIABLE_NAME } from '../src/core/doctrine.js'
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
    expect(ctx.registrations).toHaveLength(2)
    const [section] = ctx.registrations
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
    expect(ctx.registrations.map(row => row.name)).toEqual([DOCTRINE_SECTION_NAME, 'orchestrator:custom-instructions'])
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

it('keeps doctrine stable across progress and changes only the current plan guidance', async t => {
  const { harness, active } = await import('./helpers/task-execution.js')
  const h = harness(t, { list: true }), ctx = fakeCtx()
  t.after(apply(ctx))
  const prompt = () => ctx.variables.get(DOCTRINE_VARIABLE_NAME)({ agent: h.agent })
  const original = prompt()
  expect(original).toContain('timeline_tasks')
  expect(original).toContain('status:active')
  expect(original).toContain('timeline: {tree, tasks}')
  expect(original).not.toContain('todo_write')
  h.write()
  expect(prompt()).toContain('todo_write')
  expect(prompt()).not.toContain('timeline_tasks')
  h.tree(); h.patch([active('code')])
  expect(prompt()).toBe(original)
  h.patch([{ id: 'code', status: 'done' }])
  expect(prompt()).toBe(original)
  h.values.plan.pending = true; h.publish('plan')
  expect(prompt()).not.toContain('timeline_tasks')
  expect(prompt()).not.toContain('todo_write')
  expect(prompt()).toContain('approval')
  expect(original.startsWith(DOCTRINE)).toBe(true)
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  expect(patch.match(/Do not mirror an unapproved plan/g)).toHaveLength(2)
})

it('withdrawn Timeline does not redirect guidance to residual Todo', async t => {
  const { harness, active } = await import('./helpers/task-execution.js')
  const h = harness(t, { list: true }), ctx = fakeCtx()
  t.after(apply(ctx))
  const prompt = () => ctx.variables.get(DOCTRINE_VARIABLE_NAME)({ agent: h.agent })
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
  const { harness, active } = await import('./helpers/task-execution.js')
  const h = harness(t, { list: true, config: { maxConsecutive: 1, errorRetryMax: 0 } }), ctx = fakeCtx()
  t.after(apply(ctx))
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
  const prompt = ctx.variables.get(DOCTRINE_VARIABLE_NAME)({ agent: h.agent })
  expect(prompt).not.toContain('timeline_tasks')
  expect(prompt).not.toContain('todo_write')
  if (state === 'blocked') h.tree('B')
  else {
    h.tools.delete('timeline_tasks'); h.handlers['tools/change']()
    h.tools.set('timeline_tasks', { name: 'timeline_tasks' }); h.handlers['tools/change']()
  }
  expect(h.status().source).toBe(null)
})
