// Scenario: rehydrate — two-phase restart simulation: phase 1 spawns the
// supervised group and exits with a member still blocked; phase 2 adopts the
// SAME session in a fresh process (empty coordinator registry) and resumes on
// the rebuilt state. Migrated from mock-llm.js decideRehydrate / run.mjs
// assertRehydrate + runRehydrateScenario (D1/D2; the run override is D5).
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { shellCall, textChunks, toolCallChunks, transcript, waitForMarker } from '../mock-kit.js'
import { parseJsonlLines, readJsonl } from '../jsonl.js'
import { shellToolName } from '../shell.js'

const id = 'rehydrate'
const prompt = 'rehydrate-probe'
const signal = (group) => `<supervised_group_settled group="${group}"`
const settled = 'prior-wave'
const active = 'probe-group'

function decide(options, obs) {
  const history = obs?.transcript ?? transcript(options)
  // Child A: proves the inherited toolset works via bash, then completes.
  // (The bash round-trip makes a second request whose tool list is observable
  // in the trace — the first request of an agent carries no tools there.)
  if (history.includes('REHYDRATE_CHILD_A') && !history.includes('rehydrate-probe') && !history.includes('rehydrate-resume-probe')) {
    if (history.includes('REHYDRATE_A_BASH_RAN')) {
      return textChunks('STATUS: completed\nREPORT: alpha rehydrate done')
    }
    return shellCall('echo-only', { text: 'REHYDRATE_A_BASH_RAN' }, 'prove the inherited toolset works')
  }
  // Child B: blocks in phase 1; after the post-restart resume message, completes.
  if (history.includes('REHYDRATE_CHILD_B') && !history.includes('rehydrate-probe') && !history.includes('rehydrate-resume-probe')) {
    if (history.includes('Your parent cleared your blocker')) {
      if (history.includes('explicitly denied')) return textChunks('STATUS: completed\nREPORT: beta resumed after restart')
      if (history.includes('REPLAY_READ_OK')) return shellCall('remove-file', { path: 'rehydrate-unused.txt' }, 'Check the read-only guard on a disposable path')
      return shellCall('echo-only', { text: 'REPLAY_READ_OK' }, 'Read-only restart probe')
    }
    return textChunks('STATUS: blocked\nREPORT: rehydrate child stuck on missing payload')
  }
  if (history.includes('REHYDRATE_PRIOR') && !history.includes(prompt)) return textChunks('STATUS: completed\nREPORT: prior wave complete')
  if (history.includes('REHYDRATE_CATALOG') && !history.includes(prompt)) return textChunks('catalog child note')
  // Parent phase 2 (adopted session, fresh process): resume the blocked child
  // on the rehydrated registry, then observe the group-settled signal.
  if (history.includes('rehydrate-resume-probe')) {
    if (history.includes(signal(active))) {
      return textChunks('parent observed post-restart group-settled signal')
    }
    if (history.includes('Resumed supervised child')) {
      // Bounded marker wait (design D1) replaces the one-shot REHYDRATE_WAITED
      // sleep: the group-settled signal must be observed IN HISTORY before the
      // turn ends while the headless driver is still busy.
      const verdict = waitForMarker(history, signal(active))
      if (verdict.state === 'wait') return verdict.chunks
      // Budget spent: end the turn — the signal still arrives via the deferred
      // followup and wakes the session (never loop on sleeps).
      return textChunks('waiting for the post-restart group-settled signal')
    }
    return toolCallChunks('resume_agent', { agent: 'beta', context: 'payload ready' })
  }
  // Parent phase 1: delegate the group, then STOP once the blocked notice
  // arrives — the run exits with the child still blocked (simulated restart
  // happens between the two phases). History-marker driven (design D1), never
  // lastRole: a runtime-context snapshot interleaving as a user message
  // between the tool result and the next request misaligned the old gate,
  // ended the turn while the blocked child still ran, and the headless
  // quiescence exit aborted it (S10.6).
  if (history.includes('rehydrate child stuck on missing payload')) {
    if (!history.includes('Supervised registry of this session')) return toolCallChunks('supervised_status', {})
    return textChunks('parent observed the built-in blocked settlement; stopping before the simulated restart')
  }
  if (history.includes(`Supervised group "${active}"`)) {
    const verdict = waitForMarker(history, 'rehydrate child stuck on missing payload')
    if (verdict.state === 'wait') return verdict.chunks
    return textChunks('unhandled rehydrate tool turn')
  }
  // Native control runs before the first Weir mount, in the same directory.
  if (!history.includes('catalog-observer') && !history.includes(`Supervised group "${settled}"`)) {
    return toolCallChunks('subagent', { name: 'catalog-observer', description: 'Catalog only observer', prompt: 'REHYDRATE_CATALOG' })
  }
  if (history.includes(prompt) && !history.includes(`Supervised group "${settled}"`)) {
    return toolCallChunks('delegate', { group: settled, tasks: [{ category: 'quick', prompt: 'REHYDRATE_PRIOR' }] })
  }
  if (!history.includes(signal(settled))) {
    const verdict = waitForMarker(history, signal(settled))
    return verdict.state === 'wait' ? verdict.chunks : textChunks('prior wave did not settle')
  }
  if (history.includes(prompt)) {
    return toolCallChunks('delegate', {
      group: 'probe-group',
      tasks: [
        { category: 'quick', name: 'alpha', prompt: 'REHYDRATE_CHILD_A\nTASK: probe alpha\nDELIVERABLE: the marker\nSCOPE: nothing else\nVERIFY: done\nSTOP WHEN: done' },
        { agent: 'finder', name: 'beta', prompt: 'REHYDRATE_CHILD_B\nTASK: probe beta\nDELIVERABLE: the marker\nSCOPE: nothing else\nVERIFY: done\nSTOP WHEN: done' },
      ],
    })
  }
  return textChunks('unhandled rehydrate turn')
}

function observe(obs) {
  return {
    rehydrateReadGuardSeen: obs.transcript.includes('REPLAY_READ_OK') && obs.transcript.includes('explicitly denied'),
    catalogOrphanSeen: obs.transcript.includes('Untracked delegated children in the DSH catalog') && obs.transcript.includes('label "Catalog only observer" — mode continuable'),
    adjudicationSeen: obs.transcript.includes('WAITING FOR ADJUDICATION'),
    sawRehydrateProbe: obs.transcript.includes('rehydrate-probe'),
    settlementBlockedSeen: obs.transcript.includes('rehydrate child stuck on missing payload'),
    rehydrateResumeCallSeen: obs.transcript.includes('rehydrate-resume-probe'),
    rehydrateResumeContextSeen: obs.transcript.includes('Your parent cleared your blocker'),
    rehydrateResumedReportSeen: obs.transcript.includes('beta resumed after restart'),
    rehydrateChildASeen: obs.transcript.includes('REHYDRATE_CHILD_A'),
  }
}

/**
 * Two-phase runner override. ctx is supplied by the driver:
 *   - ctx.spawnHeadless(args, env) → Promise<{ code, stdout, stderr }>
 *   - ctx.scenarioEnv(scenarioId, trace) → the WEIR_IT_* env for one boot
 */
async function run(ctx) {
  const trace1 = join(ctx.IT_ROOT, 'trace-rehydrate.jsonl')
  const trace2 = join(ctx.IT_ROOT, 'trace-rehydrate-phase2.jsonl')
  const env = trace => ctx.scenarioEnv(id, trace, { WEIR_IT_COLD_RESUME_PRESET: 'weir' })
  const p1 = await ctx.spawnHeadless(['weir-it', '--json', prompt], env(trace1))
  const sessionLine = parseJsonlLines(p1.stdout).find((entry) => entry?.type === 'session')
  const sessionId = sessionLine?.sessionId
  if (!sessionId) {
    return { scenario: id, trace: trace1, trace2, sessionId: null, code: p1.code, stdout: p1.stdout, stderr: p1.stderr, phase1: p1, phase2: null }
  }
  const phase1 = supervisionRecords(join(ctx.IT_ROOT, 'ws'), sessionId)
  const p2 = await ctx.spawnHeadless(['weir-it', '--session-id', sessionId, 'rehydrate-resume-probe'], env(trace2))
  appendFileSync(trace1, JSON.stringify({ kind: 'rehydrate-audit-cut', records: phase1 }) + '\n')
  return { scenario: id, trace: trace1, trace2, sessionId, code: p2.code, stdout: p2.stdout, stderr: p2.stderr, phase1: p1, phase2: p2 }
}

/** Read the durable channel, not the tap's live audit events. */
function supervisionRecords(ws, sessionId) {
  if (!sessionId) return []
  return readJsonl(join(ws, '.weir', 'audit.jsonl')).filter(
    row => row.session === sessionId && row.type?.startsWith('weir/supervision/'))
}

function assert(run) {
  const requests1 = run.requests
  const requests2 = run.requests2
  const READONLY_SHELL = shellToolName()
  run.check('phase 1 session id captured', typeof run.sessionId === 'string' && run.sessionId.length > 0, JSON.stringify(run.sessionId))
  run.check('parent delegated a supervised group in phase 1', requests1.some((r) => r.emitted.includes('tool-call') && r.sawRehydrateProbe), JSON.stringify(requests1.map((r) => [r.sawRehydrateProbe, r.emitted])))
  run.check('built-in settlement notice carried the blocked report in phase 1', requests1.some((r) => r.settlementBlockedSeen), JSON.stringify(requests1.map((r) => r.settlementBlockedSeen)))
  run.check('supervised members exclude send_message, the parent keeps it', requests1.some((r) => r.rehydrateChildASeen && r.tools.length > 0 && r.tools.includes(READONLY_SHELL) && !r.tools.includes('send_message')) && requests1.some((r) => r.sawRehydrateProbe && r.tools.includes('send_message')), JSON.stringify(requests1.map((r) => [r.rehydrateChildASeen, r.tools.length, r.tools.includes('send_message')])))
  const before = run.records.find(row => row.kind === 'rehydrate-audit-cut')?.records ?? []
  const after = supervisionRecords(run.ws, run.sessionId)
  const kinds = new Set(before.map(row => row.data?.kind))
  run.check('audit JSONL recorded phase 1 spawn, seal, settle and group settlement before resume',
    ['spawn', 'seal', 'settle', 'group-settled'].every(kind => kinds.has(kind)) && !kinds.has('resume') && after.some(row => row.data?.kind === 'resume'))
  run.check('parent resumed the blocked child on the rebuilt registry', requests2.some((r) => r.emitted.includes('tool-call') && r.rehydrateResumeCallSeen), JSON.stringify(requests2.map((r) => [r.rehydrateResumeCallSeen, r.emitted])))
  run.check('resume context reached the child after the restart', requests2.some((r) => r.rehydrateResumeContextSeen), JSON.stringify(requests2.map((r) => r.rehydrateResumeContextSeen)))
  run.check('resumed child reported completion', requests2.some((r) => r.rehydrateResumedReportSeen), JSON.stringify(requests2.map((r) => r.rehydrateResumedReportSeen)))
  run.check('parent observed the group-settled signal after the restart', run.stdout.includes('parent observed post-restart group-settled signal'), run.stdout.slice(-400))
  run.check('real catalog reports the stock child as untracked', requests1.some(r => r.catalogOrphanSeen))
  run.check('blocked group is visibly awaiting adjudication', requests1.some(r => r.adjudicationSeen))
  run.check('cold read-only shell allowed a read and denied a disposable mutation', requests2.some(r => r.rehydrateReadGuardSeen))
  const groupFacts = rows => rows.filter(row => row.type === 'weir/supervision/group-settled' && row.data?.group === settled)
  const historicalIds = new Set(before.filter(row => row.type === 'weir/supervision/spawn' && row.data?.group === settled).map(row => row.data.childId))
  const historicalSettles = rows => rows.filter(row => row.type === 'weir/supervision/settle' && historicalIds.has(row.data?.childId))
  const priorNotices = run.records2.filter(row => row.kind === 'inbox-inserted' && row.text?.includes(signal(settled)))
  run.check('phase 2 neither redelivered the historical signal nor rewrote its persisted audit facts',
    groupFacts(before).length === 1 && groupFacts(after).length === 1 && priorNotices.length === 0 &&
    historicalIds.size > 0 && historicalSettles(before).length === historicalIds.size &&
    JSON.stringify(historicalSettles(before)) === JSON.stringify(historicalSettles(after)) &&
    !after.some(row => row.type === 'weir/supervision/settle' && row.data?.recovered))
  run.check('phase 2 exited cleanly', run.code === 0 || run.code === null, `code=${run.code} stderr=${run.stderr.slice(-400)}`)
}

export default { id, prompt, decide, observe, run, assert }
