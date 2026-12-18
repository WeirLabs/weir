// Weir core: registers the Orchestrator doctrine prompt section for agents
// composed under the weir preset. Plain ESM, ctx-only (no @deepseek-ai
// imports — they do not resolve from a linked bundle).
import { readStatusProbe } from '../status/bridge.js'
import { DOCTRINE, DOCTRINE_SECTION_NAME, DOCTRINE_SECTION_ORDER, DOCTRINE_VARIABLE_NAME } from './doctrine.js'
import { isDelegatedChild } from '../shared/child-scope.js'

const name = 'weir-core'
const inject = ['systemPrompt']

// Keep the standing prefix byte-identical across task progress and source changes.
function taskGuidance(source) {
  if (source === 'timeline') return `
Follow official Timeline guidance. Only for an execution request, start the requested work in timeline_tasks. To take up existing work, explicitly submit status:active with a fresh uptake note for each active leaf and status:pending with notes for requested later leaves in the same batch. Stay within the request, relay controls and pass timeline: {tree, tasks} when delegating. Verify results before updating the tree. Record blockers and continue independent authorized work; one blocked leaf does not stop the session.`
  if (source === 'todo') return `
Use todo_write for this turn's implementation checklist. Mark work in progress as you begin and completed immediately on verification. Explain blockers and continue independent work.`
  return ''
}

/**
 * @param {object} ctx - Cordis plugin context (preset scope).
 * @returns {() => void} the section registration disposer.
 */
const apply = (ctx) => {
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
  const disposeVariable = ctx.systemPrompt.variable(DOCTRINE_VARIABLE_NAME, (context) => {
    if (isDelegatedChild(context)) return ''
    const agent = context?.agent, session = agent?.session
    if (session?.header?.origin === 'subagent') return ''
    const task = session && readStatusProbe('todoDriver', { agent, session, sessionId: session.id })
    return DOCTRINE + taskGuidance(task?.armed && task.reason !== 'plan' ? task.source : null)
  })
  return () => {
    disposeSection()
    disposeVariable()
  }
}

export { name, inject, apply }
