// Weir core: registers the Orchestrator doctrine prompt section for agents
// composed under the weir preset. Plain ESM, ctx-only (no @deepseek-ai
// imports — they do not resolve from a linked bundle).
import { readStatusProbe } from '../status/bridge.js'
import { DOCTRINE, DOCTRINE_SECTION_NAME, DOCTRINE_SECTION_ORDER, DOCTRINE_VARIABLE_NAME } from './doctrine.js'
import { isDelegatedChild } from '../shared/child-scope.js'

const name = 'weir-core'
const inject = ['systemPrompt']
const guidanceVariable = 'weir_task_guidance'
const instructionsVariable = 'weir_orchestrator_instructions'

// Keep the standing prefix byte-identical across task progress and source changes.
function taskGuidance(source) {
  if (source === 'timeline') return `
For requested execution, start work in timeline_tasks. Change status/progress on leaves only. Register new work before delegating with timeline: {tree, tasks}; reuse valid same-goal leaves after follow-ups. For automatic continuation of existing work, submit status:active with fresh uptake notes and requested status:pending leaves with notes together. Respect pauses and directed limits; clarify ambiguity, never drop bindings to bypass rejection. Verify delivery. Continue independent work. For timeline_read choose one: task with optional tree, list with optional tree/status/limit, report alone or annotation alone. Omit unused fields, including empty strings.`
  if (source === 'todo') return `
Use todo_write for this turn's implementation checklist. Mark work in progress as you begin and completed immediately on verification. Explain blockers and continue independent work.`
  return ''
}

/**
 * @param {object} ctx - Cordis plugin context (preset scope).
 * @returns {() => void} the section registration disposer.
 */
const apply = (ctx) => {
  // RC4 retains committed sources across restarts, but forgets their providers.
  // Keep the empty replacement until Agent disposal: disposing on assembly can
  // lose a cancelled request; disposing after admission emits a second notice.
  const replacements = new Map()
  const offCreate = ctx.on('agent/created', ({ agent }) => {
    const { session } = agent
    const { origin } = session.header
    if (isDelegatedChild({ agent }) || origin === 'side' || origin === 'subagent' || !session.surface.systemNodes.length) return
    const committed = session.readonlyView().getState('systemSections')?.value
    const name = 'weir:custom-mode'
    if (!committed?.needsRebuild && committed?.sections.some(row => row.name === name && row.text)) {
      replacements.set(agent, agent.ctx.systemPrompt.section({ name, order: 640, text: '' }))
    }
  })
  const offDispose = ctx.on('agent/disposed', ({ agent }) => { replacements.delete(agent) })
  // The section text is a STATIC bare variable reference; the suppression
  // for delegated children rides the variable provider, which DSH evaluates
  // at every prompt assembly — a function-valued section text proved fragile
  // in this runtime (it broke the supervised continuation path in the
  // grouped/background/rehydrate integration scenarios), while variable
  // providers and function context texts already run per assembly in
  // production. Main agents retain a stable doctrine prefix; a delegated
  // child renders '' (its collaboration contract rides the persona instead —
  // WORKER_CONTRACT in src/shared/child-scope.js); isDelegatedChild fails
  // open to main agents.
  const disposeSection = ctx.systemPrompt.section({
    name: DOCTRINE_SECTION_NAME,
    order: DOCTRINE_SECTION_ORDER,
    text: `{{${DOCTRINE_VARIABLE_NAME}}}`,
  })
  const child = context => isDelegatedChild(context) || context?.agent?.session?.header?.origin === 'subagent'
  const disposeVariable = ctx.systemPrompt.variable(DOCTRINE_VARIABLE_NAME, context => child(context) ? '' : DOCTRINE)
  const disposeGuidance = ctx.systemPrompt.section({
    name: 'orchestrator:task-guidance',
    order: DOCTRINE_SECTION_ORDER + 1,
    text: `{{${guidanceVariable}}}`,
  })
  const disposeGuidanceVariable = ctx.systemPrompt.variable(guidanceVariable, context => {
    const { agent, session, toolStep } = context ?? {}
    if (!session || child(context)) return ''
    return taskGuidance(readStatusProbe('taskGuidance', { agent, session, sessionId: session.id, toolStep }))
  })
  // One substitution keeps {{...}} in the user's text literal. Return empty
  // text on the same source to withdraw even after a cold resume.
  const disposeInstructions = ctx.systemPrompt.section({
    name: 'orchestrator:custom-instructions',
    order: DOCTRINE_SECTION_ORDER + 50,
    text: `{{${instructionsVariable}}}`,
  })
  const disposeInstructionsVariable = ctx.systemPrompt.variable(instructionsVariable, context => {
    const session = context?.session ?? context?.agent?.session
    const header = session?.header
    if (!header?.id || isDelegatedChild({ agent: { session } })) return ''
    if (header.origin === 'subagent' || header.origin === 'side') return ''
    const instructions = ctx.get?.('weirSettings')?.get('core')?.instructions
    if (typeof instructions !== 'string' || !instructions.trim()) return ''
    return `Supplemental instructions from the user for the Orchestrator:\n${instructions}\nEnd of supplemental instructions.`
  })
  return () => {
    offCreate()
    offDispose()
    for (const dispose of replacements.values()) dispose()
    replacements.clear()
    disposeSection()
    disposeVariable()
    disposeGuidance()
    disposeGuidanceVariable()
    disposeInstructions()
    disposeInstructionsVariable()
  }
}

export { name, inject, apply }
