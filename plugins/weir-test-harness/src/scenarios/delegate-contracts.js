import { isDeepStrictEqual as equal } from 'node:util'
import { textChunks, toolCallChunks, blockText } from '../mock-kit.js'

const id = 'delegate-contracts'
const prompt = `${id}:owner`
const assignment = `TASK: Compute 37 × 24 + 11.
DELIVERABLE: Return your session id and the integer result.
SCOPE: Arithmetic only. No files or tools.
VERIFY: Check the multiplication before adding.
STOP WHEN: You have reported once.`
const task = { category: 'general-low', prompt: assignment, name: 'probe' }
const single = { ...task, task_summary: 'Check arithmetic', mode: 'one-shot', run_in_background: false,
  agent: '', group: '', model: '', worktree: '', load_skills: [], tasks: [] }
const cases = {
  single,
  conflict: { ...single, agent: 'advisor' },
  invalid: { tasks: [task, null] },
  partial: { tasks: [task, { prompt: 'Unavailable target', category: 'missing-route' }] },
}
const guidance = /DELEGATE_INVALID_ARGUMENTS:.*category conflicts with agent\. Keep exactly one target; omit the other entirely\./s

// mock-kit normally uses a constant id, unsuitable for correlating a retry.
function* delegate(callId, args) {
  for (const chunk of toolCallChunks('delegate', args)) {
    if (chunk.type === 'tool-call-delta') chunk.id = callId
    if (chunk.type === 'block-end') chunk.block.id = callId
    yield chunk
  }
}

function decide(options, obs) {
  const results = obs.messages.filter(m => m.role === 'tool')
  const subject = obs.transcript.match(/delegate-contracts:(\w+)/)?.[1]
  if (!results.length) {
    if (subject === 'owner') return toolCallChunks('run_contracts', {})
    if (Object.hasOwn(cases, subject)) return delegate(`${obs.sessionId}-${subject}`, cases[subject])
    if (obs.messages.some(m => m.role === 'user' && blockText(m).endsWith(assignment))) return textChunks(`${obs.sessionId}: ${37 * 24 + 11}`)
  }
  if (subject === 'conflict' && results.length === 1 && results[0].isError &&
      results[0].toolCallId === `${obs.sessionId}-conflict` && guidance.test(blockText(results[0]))) {
    const { agent, ...retry } = cases.conflict
    return delegate(`${obs.sessionId}-retry`, retry)
  }
  return textChunks('Done')
}

function observe(obs) {
  const tool = obs.messages.findLast(m => m.role === 'tool')
  const delegates = obs.toolDefs.filter(t => t.name === 'delegate')
  const { description = '', parameters } = delegates[0] ?? {}
  const types = props => Object.fromEntries(Object.entries(props ?? {}).map(([k, v]) => [k, v.type]))
  const tasks = parameters?.properties?.tasks
  return {
    sessionId: obs.sessionId,
    managedResult: tool && { callId: tool.toolCallId, text: blockText(tool), error: !!tool.isError },
    managedToolInRequest: {
      writers: obs.toolDefs.filter(t => t.name === 'write').map(t => t.description),
      delegates: delegates.length,
      declaration: parameters && {
        type: parameters.type, required: parameters.required, fields: types(parameters.properties),
        item: types(tasks?.items?.properties), min: tasks?.minItems, max: tasks?.maxItems,
        examples: description.split('\n').filter(line => line.startsWith('delegate(')),
        omission: description.includes('Omit unused fields.'),
      },
    },
  }
}

async function run(driver) {
  return driver.runProductionPreset({ id, prompt }, 'weir', 'scenarios/delegate-contracts-probe.mjs')
}

function productionRequest({ managedToolInRequest: row }) {
  const d = row.declaration
  return row.delegates === 1 && row.writers.length === 1 && row.writers[0].includes('through the file lease') &&
    d?.type === 'object' && equal(d.required, []) && d.omission && d.examples.some(s => s.includes('"category"')) &&
    d.examples.some(s => s.includes('"tasks"')) && (d.min ?? 0) === 0 && d.max === 16 &&
    Object.entries(single).every(([key, value]) => d.fields[key] === (Array.isArray(value) ? 'array' : typeof value)) &&
    d.item.worktree === 'string' && d.item.model === 'string' && d.item.run_in_background === 'boolean'
}

function assert({ records, code, check }) {
  const sessionOf = r => r.sessionId ?? r.session
  const roots = records.filter(r => r.kind === 'root')
  const calls = records.filter(r => r.kind === 'tool/call')
  const children = records.filter(r => r.kind === 'child')
  const spawns = records.filter(r => r.type === 'weir/delegate/spawn')
  check('nine independent native roots', code === 0 && roots.length === 9 && new Set(roots.map(r => r.session)).size === 9)
  check('ten unique calls', calls.length === 10 && new Set(calls.map(r => r.callId)).size === 10)
  check('six distinct children and six spawn facts', children.length === 6 && new Set(children.map(r => r.session)).size === 6 && spawns.length === 6)
  check('no supervision or lane activity', !records.some(r => /^weir\/(supervision|worktree)\//.test(r.type)))
  const order = (...events) => events.every((event, i) => event && (!i || records.indexOf(event) > records.indexOf(events[i - 1])))
  for (const preset of ['weir', 'weir-creative', 'qa-foreign']) {
    const control = preset === 'qa-foreign'
    for (const subject of control ? ['control'] : Object.keys(cases)) {
      const label = `${preset}/${subject}`
      const root = roots.find(r => r.preset === preset && r.subject === subject)
      check(`${label}: mounted selection`, root?.selected === preset)
      if (!root) continue
      const own = records.filter(r => sessionOf(r) === root.session)
      const requests = own.filter(r => r.purpose === 'main')
      const settled = own.find(r => r.kind === 'settled')
      const ends = own.filter(r => r.type === 'turn/end')
      check(`${label}: completed without jobs`, ends.length === 1 && ends[0].reason === 'completed' &&
        order(root, requests[0], ends[0], settled) && settled.registered === 0 && settled.jobs === 0)
      if (control) {
        check(`${label}: stock writer, no delegate`, requests.length === 1 && requests[0].managedToolInRequest.delegates === 0 &&
          equal(requests[0].managedToolInRequest.writers, ['Create or fully replace a UTF-8 text file.']))
        continue
      }
      check(`${label}: production modules and model-facing declarations`, ['delegate', 'hashline-edit', 'file-lease']
        .every(name => root.modules.includes(`weir-harness/${name}`)) && requests.length > 0 && requests.every(productionRequest))
      const attempts = own.filter(r => r.kind === 'tool/call')
      const results = own.filter(r => r.kind === 'tool/result')
      const { agent, ...correction } = cases.conflict
      const inputs = subject === 'conflict' ? [cases.conflict, correction] : [cases[subject]]
      check(`${label}: exact attempts`, attempts.length === inputs.length && results.length === inputs.length && requests.length === inputs.length + 1)
      for (const [i, input] of inputs.entries()) {
        const call = attempts[i], result = results[i], next = requests[i + 1]
        const stage = `${label}/${i}`
        check(`${stage}: request → call → final result → model`, order(requests[i], call, result, next, ends[0]) &&
          equal(requests[i].emittedNames, ['delegate']) && equal(call.args, input) && call.callId === result.callId &&
          equal(next.managedResult, { callId: call.callId, text: result.text, error: result.error }))
        if (!call || !result) continue
        const between = records.slice(records.indexOf(call) + 1, records.indexOf(result))
        const starts = between.filter(r => r.kind === 'child')
        const facts = between.filter(r => r.type === 'weir/delegate/spawn')
        if (input === cases.conflict || input === cases.invalid) {
          const hint = subject === 'invalid' ? /DELEGATE_INVALID_ARGUMENTS: tasks\[1\]: supply an object/ : guidance
          check(`${stage}: actionable preflight, zero starts`, result.error && hint.test(result.text) &&
            (subject !== 'conflict' || !/tasks|model/.test(result.text)) && starts.length === 0 && facts.length === 0)
          continue
        }
        const child = starts[0]?.session
        const activity = between.filter(r => sessionOf(r) === child)
        const delivered = activity.filter(r => r.type === 'user/message' && r.source === 'agent-message')
        const answer = activity.find(r => r.kind === 'reply')
        const replies = activity.filter(r => r.purpose === 'main')
        check(`${stage}: exactly one foreground child receives original assignment`, starts.length === 1 &&
          starts[0].parentSession === root.session && starts[0].delegationDepth === 1 && facts.length === 1 &&
          facts[0].session === root.session && facts[0].data.childId === child && facts[0].data.lane === 'one-shot' &&
          delivered.length === 1 && delivered[0].text.replace(/^Agent \S+ sent a message: \n/, '') === assignment &&
          answer?.text === `${child}: 899` && replies.length === 1 &&
          order(starts[0], delivered[0], replies[0], answer, activity.find(r => r.type === 'turn/end' && r.reason === 'completed')))
        const reports = result.text.split('\n\n---\n\n')
        check(`${stage}: correlated receipt and ordered outcomes`, !result.error && reports[0] === `## probe — completed\n\n${child}: 899` &&
          (subject === 'partial' ? reports.length === 2 && /^## missing-route — error\n\ndelegate: unknown_target category "missing-route"/.test(reports[1]) : reports.length === 1))
      }
    }
  }
}

export default { id, prompt, decide, observe, run, assert }
