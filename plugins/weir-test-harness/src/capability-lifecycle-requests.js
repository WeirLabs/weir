// Live-only evidence from the mock adapter. Keep the historical request
// schema intact: a recorded request without an ID cannot prove admission.
import { appendFileSync } from 'node:fs'
import { readJsonl } from './jsonl.js'

export function observeWorker(obs) {
  const trace = process.env.WEIR_IT_TRACE
  if (!trace || !obs.sessionId) return
  const text = `${obs.system}\n${obs.transcript}`
  appendFileSync(`${trace}.workers`, JSON.stringify({
    sessionId: obs.sessionId,
    tools: obs.toolNames,
    assignment: /(?:CHILD_(?:ONE(?:SHOT)?|TWO|BG|CONTINUE|RESUME|FORK)|GROUP_CHILD_[AB]|ESCALATE_CHILD)\nTASK:/.exec(text)?.[0].split('\n')[0],
    resumed: text.includes('lifecycle-resume-child'),
    catalogLeak: text.includes('unselected-skill'),
    managedInstructions: text.includes('DOCS_MANAGED_INSTRUCTIONS'),
    managedResult: text.includes('RESULT server=docs'),
    denied: /unknown tool|refused/i.test(obs.lastTool),
  }) + '\n')
}

export function requestsFor(trace, id) {
  return readJsonl(`${trace}.workers`).filter(row => row.sessionId === id)
}
