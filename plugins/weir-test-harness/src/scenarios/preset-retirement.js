import { join } from 'node:path'
import { textChunks, toolCallChunks } from '../mock-kit.js'

const id = 'preset-retirement'
const prompt = 'Run the preset retirement probe.'

function decide(_options, obs) {
  if (obs.messages.some(message => message.role === 'assistant')) return textChunks('Finished.')
  if (obs.messages.some(message => message.source?.kind === 'user' && message.content[0]?.text === prompt)) {
    return toolCallChunks('preset_retirement_probe', {})
  }
  return toolCallChunks('todo_write', { todos: [{ content: 'Verify preset', status: 'completed' }] })
}

function observe({ sessionId, messages, transcript }) {
  const sections = messages.filter(message => message.role === 'system').flatMap(message => message.source?.sections ?? [])
  const cleanPrompt = sections.some(section => section.name === 'orchestrator:doctrine' && section.state === 'active') &&
    !sections.some(section => section.name === 'weir:custom-mode') && !messages.some(message => message.source?.kind === 'weir-mode') &&
    !/\[mode changed:|weir_active_mode|\/mode\b/i.test(transcript)
  return { sessionId, cleanPrompt, skillListed: transcript.includes('`debugging`:') }
}

async function run(driver) {
  const boot = preset => driver.runProductionPreset({ id, prompt, env: {
    DSH_AGENTS_HOME: join(driver.IT_ROOT, id, preset),
  } }, preset, 'preset-retirement-probe.js')
  const first = await boot('weir')
  const second = await boot('weir-creative')
  return { ...first, trace2: second.trace, code: first.code === 0 && second.code === 0 ? 0 : 1, stderr: first.stderr + second.stderr }
}

function assert(run) {
  run.check('both production boots exited cleanly', run.code === 0, run.stderr.slice(-800))
  for (const [preset, records, requests] of [['weir', run.records, run.requests], ['weir-creative', run.records2, run.requests2]]) {
    const facts = records.filter(row => row.kind === id)
    const [fact] = facts
    const main = requests.filter(row => row.purpose === 'main' && row.sessionId === fact?.sessionId)
    const check = (label, ok) => run.check(`${preset}: ${label}`, !!ok, JSON.stringify(facts))
    check('fresh mounted session, capabilities Apply and completed turn', facts.length === 1 && fact.sessionId &&
      fact.preset === preset && fact.selected === preset && fact.applied === true && fact.completed === true)
    check('no command, remote, preset service or projection', fact?.commands === true && fact.rpc === true &&
      fact.services === true && fact.projections === true)
    check('no standing mode in prompt assembly or either actual request', fact?.assembly === true &&
      main.length === 2 && main.every(row => row.cleanPrompt === true && row.skillListed === true))
    check('ordinary tools remain and the next request sees the completed Todo', main.length === 2 &&
      main.every(row => ['read', 'write', 'hash_edit', 'delegate', 'todo_write'].every(name => row.tools?.includes(name)) &&
        !row.tools.includes('apply_patch')) && main[0].emittedNames?.includes('todo_write') &&
      main[1].lastTool?.includes('Updated todo list: 0 pending') && fact?.todo === true)
  }
}

export default { id, prompt, decide, observe, run, assert }
