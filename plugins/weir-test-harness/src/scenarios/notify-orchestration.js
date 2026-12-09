// Exercise the real background job, child settlement wake, and notification
// command. Only the LLM and the last OS delivery hop are scripted.
import { mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { readJsonl } from '../jsonl.js'
import { shellCall, textChunks, toolCallChunks } from '../mock-kit.js'

const id = 'notify-orchestration'
const prompt = 'notify-orchestration-probe'
const CHILD = 'NOTIFY_ORCHESTRATION_CHILD'
const CHILD_STEP = 'NOTIFY_ORCHESTRATION_WORK'
const RECEIPT = 'Delegated in the background'
const SETTLED = /background job .*NOTIFY_ORCHESTRATION_CHILD.*finished \[status: completed\]/
const WAITING = 'Delegated the work; waiting for the child to finish.'
const SUMMARY = 'Summary: the delegated work completed successfully.'
const SETTLE_MS = 1500
const DELIVERY_LOG = 'notify-orchestration-delivery.jsonl'

function decide(_options, { transcript }) {
  if (transcript.includes(prompt)) {
    if (SETTLED.test(transcript)) return textChunks(SUMMARY)
    if (transcript.includes(RECEIPT)) return textChunks(WAITING)
    return toolCallChunks('delegate', {
      agent: 'finder', run_in_background: true,
      prompt: `${CHILD}\nTASK: run the delay step\nDELIVERABLE: confirm the step finished\nSCOPE: no file changes\nVERIFY: the tool returned its work marker\nSTOP WHEN: the delay ends`,
    })
  }
  if (transcript.includes(CHILD)) {
    if (transcript.includes(CHILD_STEP)) return textChunks('The child delay step finished.')
    return shellCall('echo-and-wait', { text: CHILD_STEP, seconds: 3 }, 'Run a short child step past the notification settle window')
  }
  return textChunks('Unexpected orchestration notification probe request')
}

function observe({ transcript }) {
  return { notifyOrchestrationWakeSeen: transcript.includes(prompt) && SETTLED.test(transcript) }
}

async function run(ctx) {
  const env = { WEIR_IT_NOTIFY_ORCHESTRATION: '1' }
  if (process.platform !== 'win32') {
    const bin = join(ctx.IT_ROOT, 'notify-orchestration-bin')
    const log = join(ctx.IT_ROOT, 'ws', DELIVERY_LOG)
    mkdirSync(bin, { recursive: true })
    writeFileSync(log, '')
    // Both platform commands pass title and body as their last two arguments.
    // One write per invocation preserves the delivery timestamp and argv pair.
    const stub = `#!/bin/sh
exec "$WEIR_IT_NOTIFY_NODE" -e '
  const [title, body] = process.argv.slice(-2)
  require("node:fs").appendFileSync(process.env.WEIR_IT_NOTIFY_LOG,
    JSON.stringify({ time: Date.now(), title, body }) + "\\n")
' -- "$@"
`
    for (const command of ['osascript', 'notify-send']) writeFileSync(join(bin, command), stub, { mode: 0o755 })
    Object.assign(env, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      WEIR_IT_NOTIFY_NODE: process.execPath,
      WEIR_IT_NOTIFY_LOG: log,
    })
  }
  const trace = join(ctx.IT_ROOT, `trace-${id}.jsonl`)
  return { scenario: id, trace, ...await ctx.spawnHeadless(['weir-it', prompt], ctx.scenarioEnv(id, trace, env)) }
}

function assert(view) {
  const preset = view.records.find(row => row.kind === 'notify-orchestration-preset')
  const root = preset?.session
  const children = view.created.filter(row => row.origin === 'subagent')
  const child = children[0]?.session
  const events = view.records.filter(row => row.kind === 'notify-orchestration-event')
  const parentEvents = events.filter(row => row.session === root)
  const childEvents = events.filter(row => row.session === child)
  const parentEnds = parentEvents.filter(row => row.type === 'turn/end')
  const [first, final] = parentEnds
  const parentStarts = parentEvents.filter(row => row.type === 'turn/start')
  const childEnd = childEvents.find(row => row.type === 'turn/end')
  const childWork = childEvents.find(row => row.type === 'tool/result' && row.text?.includes(CHILD_STEP) && !row.isError)
  const wake = parentEvents.find(row => row.type === 'user/message' && row.source === 'tool-jobs' && SETTLED.test(row.text))
  const summary = parentEvents.find(row => row.type === 'assistant/message' && row.text === SUMMARY)
  const waitingStatus = view.records.find(row => row.kind === 'notify-orchestration-status')
  const gap = childEnd?.time - first?.time
  const timing = JSON.stringify({ first: first?.time, childWork: childWork?.time, childEnd: childEnd?.time, wake: wake?.time, final: final?.time, waitingMs: gap })

  view.check('the parent session selected the Weir preset', preset?.preset === 'weir', JSON.stringify(preset))
  view.check('real delegate dispatched exactly one background child', children.length === 1 && children[0].depth === 1 &&
    parentEvents.some(row => row.type === 'tool/call' && row.name === 'delegate' && row.background) &&
    parentEvents.some(row => row.type === 'tool/result' && row.text?.includes(RECEIPT) && !row.isError))
  view.check('the parent ended its first turn cleanly while the child worked past settleMs',
    first?.reason === 'completed' && parentEvents.some(row => row.type === 'assistant/message' && row.text === WAITING && row.seq < first.seq) &&
    childWork?.time > first.time && childEnd?.reason === 'completed' && gap > 2000, timing)
  view.check('the real status aggregator saw one active child and an idle Weir parent',
    waitingStatus?.isWeir === true && waitingStatus.phase === 'waiting_children' && waitingStatus.activeChildrenCount === 1 &&
    waitingStatus.time - first?.time >= SETTLE_MS && waitingStatus.time <= childEnd?.time, JSON.stringify(waitingStatus))
  view.check('child settlement woke a fresh parent turn that ended with the final summary',
    parentStarts.length === 2 && parentEnds.length === 2 && parentStarts[1].time >= childEnd?.time &&
    wake?.time >= childEnd?.time && wake.seq < summary?.seq && summary.seq < final?.seq &&
    final.reason === 'completed' && view.requests.some(row => row.purpose === 'main' && row.notifyOrchestrationWakeSeen) &&
    view.stdout.trim() === SUMMARY, timing)
  view.check('headless run exited cleanly', view.code === 0, `code=${view.code} stderr=${view.stderr.slice(-400)}`)

  if (preset?.platform === 'win32') {
    view.skip?.('platform command delivery', 'powershell.exe cannot be PATH-stubbed by this fixture')
    return
  }
  const deliveries = readJsonl(join(view.ws, DELIVERY_LOG)).filter(row => row.title === 'Task finished')
  const early = deliveries.filter(row => row.time < childEnd?.time)
  view.check('zero completion notifications before the child settled', Number.isFinite(childEnd?.time) && early.length === 0, JSON.stringify(early))
  view.check('exactly one completion notification after the final settle window',
    deliveries.length === 1 && deliveries[0].time - final?.time >= SETTLE_MS, JSON.stringify(deliveries))
  // The body reports the whole episode, not just the short summary turn or
  // the settle delay. All times used here are recorded, including in replay.
  const userStart = parentEvents.find(row => row.type === 'user/message' && row.source === 'user' && row.text === prompt)
  const episodeStart = Math.min(parentStarts[0]?.time, userStart?.time)
  const episodeSeconds = Math.round((final?.time - episodeStart) / 1000)
  view.check('the completion body carries the episode duration and 1 subagent', episodeSeconds >= 2 &&
    deliveries[0]?.body?.endsWith(`finished in ${episodeSeconds}s (1 subagent)`), JSON.stringify(deliveries))
}

export { DELIVERY_LOG }
export default { id, prompt, decide, observe, run, assert }
