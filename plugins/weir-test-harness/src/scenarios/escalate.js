// Scenario: escalate — a deep child returns ESCALATE and is respawned at
// deep-plus with the findings. Migrated from mock-llm.js decideEscalate /
// run.mjs assertEscalate (D1/D2).
import { join } from 'node:path'
import { ensureWorkspaceHead } from '../git-repo.js'
import { lastOfRole, textChunks, toolCallChunks, transcript, waitForMarker } from '../mock-kit.js'

const id = 'escalate'
const prompt = 'escalate-probe'

function openedLane(toolResult) {
  return /^lane (escalation-probe-\d+): ready — lane opened at /.exec(toolResult)?.[1]
}

function decide(options, obs) {
  const history = obs?.transcript ?? transcript(options)
  // First deep child returns an ESCALATE; the respawned deep-plus child settles.
  if (history.includes('ESCALATE_CHILD') && !history.includes(prompt)) {
    if (history.includes('escalation_findings')) {
      if (history.includes('ESCALATED_COMMIT_DONE')) return textChunks('escalated child settled properly')
      // The replacement receives the actual worktree path in its lane contract.
      const workdir = /^- Every shell call MUST pass workdir="([^"\r\n]+)"/m.exec(history)?.[1]
      if (!workdir) return textChunks('missing escalation lane workdir')
      return toolCallChunks(process.platform === 'win32' ? 'pwsh' : 'bash', { command: 'echo escalation-note > note.txt && git add note.txt && git commit -qm "escalation note" && echo ESCALATED_COMMIT_DONE', workdir, description: 'Commit a test note' })
    }
    return textChunks('ESCALATE: deep-plus\nfirst pass hit a boundary')
  }
  if (history.includes(prompt) && !history.includes('ESCALATE_CHILD')) {
    const toolResult = obs?.lastTool ?? lastOfRole(options, 'tool')
    if (!toolResult) return toolCallChunks('worktree_open', { title: 'Escalation probe', scope: ['note.txt'] })
    const lane = openedLane(toolResult)
    if (!lane) return textChunks('escalation lane did not open ready')
    return toolCallChunks('delegate', { category: 'deep', worktree: lane, prompt: 'ESCALATE_CHILD\nTASK: probe escalation\nDELIVERABLE: the marker\nSCOPE: nothing else\nVERIFY: done\nSTOP WHEN: done' })
  }
  // Parent, post-delegation: observe the escalation respawn the delegate
  // result announced. History-marker driven (design D1), never lastRole — a
  // runtime-context snapshot interleaving as a user message between the tool
  // result and the next request misaligned the old gate and ended the turn on
  // the unhandled fallback without observing the respawn.
  const verdict = waitForMarker(history, 'escalated to deep-plus')
  if (verdict.state === 'advance') return textChunks('parent observed the escalation respawn')
  if (verdict.state === 'wait') return verdict.chunks
  return textChunks('unhandled escalate turn')
}

function observe(obs) {
  return {
    sawEscalateProbe: obs.transcript.includes(prompt),
    escalationFindingsSeen: obs.transcript.includes('escalation_findings'),
  }
}

async function run(ctx) {
  const ws = join(ctx.IT_ROOT, 'ws')
  ensureWorkspaceHead(ws)
  const trace = join(ctx.IT_ROOT, `trace-${id}.jsonl`)
  return { scenario: id, trace, ...await ctx.spawnHeadless(['weir-it', prompt], ctx.scenarioEnv(id, trace)) }
}

function assert(run) {
  const requests = run.requests
  const delegations = requests.filter((r) => r.emittedNames?.includes('delegate') && r.sawEscalateProbe)
  const lane = delegations.map((r) => openedLane(r.lastTool)).find(Boolean)
  run.check('parent delegated a deep child', Boolean(lane), JSON.stringify(delegations.map((r) => r.lastTool)))
  run.check('respawned child received the escalation findings', requests.some((r) => r.escalationFindingsSeen), JSON.stringify(requests.map((r) => r.escalationFindingsSeen)))
  run.check('parent observed the escalation respawn', run.stdout.includes('parent observed the escalation respawn'), run.stdout.slice(-400))
  const laneEvents = lane ? run.events.filter(e => e.data?.lane === lane || e.data?.worktree?.laneId === lane) : []
  const spawns = laneEvents.filter(e => e.type === 'weir/delegate/spawn')
  const transfer = laneEvents.find(e => e.type === 'weir/worktree/bind' && e.data.outcome === 'transferred')
  run.check('the binding atomically moved from the original to the replacement child', spawns.length === 2 && transfer?.data?.fromChildId === spawns[0].data.childId && transfer?.data?.child === spawns[1].data.childId, JSON.stringify(transfer?.data))
  run.check('replacement commit passed the host check', laneEvents.some(e => e.type === 'weir/worktree/checked' && e.data?.to === 'landable'))
  run.check('headless run exited cleanly', run.code === 0 || run.code === null, `code=${run.code} stderr=${run.stderr.slice(-400)}`)
}

export default { id, prompt, decide, observe, run, assert }
