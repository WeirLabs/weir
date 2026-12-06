// Scenario: zombie-lane — stale lane-binding reclamation end to end
// (worktree-zombie-lane-reclamation). Three phases on one workspace:
//   phase 1: a supervised lane worker settles, leaving a REAL audit fact;
//   phase 2 (adopted owner): recover A from its genuine committed turn and
//     recorded host exit; a disputed binding to C must remain untouched;
//   phase 3 (fresh sessions after owner exit): explicit abandon reconciles C,
//     then A with terminal evidence, and B only after user force-reclaim.
// Phase 3 uses two boots: reclaim C before re-zombifying A with the same
// child, preserving the one-lane-per-child binding invariant.
// The zombie ledger rows are hand-crafted exactly like the investigation's
// pinned fixture (investigate-zombie-lane-binding 1.2); every signal under
// test — settle facts, re-emission, reconciliation, cards, audits — is the
// real product path.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { IT_ROOT, lastOfRole, shellCall, textChunks, toolCallChunks, transcript, waitForMarker } from '../mock-kit.js'
import { parseJsonlLines, readJsonl } from '../jsonl.js'
import { assertContained, ensureWorkspaceRepo } from '../git-repo.js'

const id = 'zombie-lane'
const prompt = 'zombie-lane-probe'
const ABORT_SEED = 'zombie-parent-abort-seed'
const ABORT_RESTART = 'zombie-parent-abort-restart'
const ABORT_LANE = 'zombie-parent-abort-004'
const ABORT_GROUP = 'zombie-abort-group'
const RECOVER_PROMPT = 'zombie-terminal-restart'
const REHYDRATE_PROMPT = 'zombie-rehydrate-probe'
const ABANDON_PROMPT = 'zombie-abandon-probe'
const COLD_ABANDON_PROMPT = 'zombie-cold-abandon-probe'
const WS = join(IT_ROOT, 'ws')
const LANE_A = 'zombie-evidence-001' // worktree_open({ title: 'Zombie evidence' })
const LANE_C = 'zombie-rehydrate-002' // cold fact only: explicit reconciliation required
const LANE_B = 'zombie-forced-003' // hand-crafted: no evidence, force-reclaim only
const FAKE_CHILD = 'child-ffffffff-dead-dead-dead-ffffffffffff'
const DEAD_OWNER = 'session-eeeeeeee-dead-dead-dead-eeeeeeeeeeee'
const LANE_ROOT = join(WS, '.weir', 'worktrees')
const LEDGER = join(LANE_ROOT, 'lanes.json')
const AUDIT = join(WS, '.weir', 'audit.jsonl')

function decide(options, obs) {
  const history = obs?.transcript ?? transcript(options)
  const lastTool = lastOfRole(options, 'tool')
  if (history.includes('ZOMBIE_ABORT_WORKER') && !history.includes(ABORT_SEED)) {
    if (!history.includes('ABORT_DRAFT_COMMITTED')) return toolCallChunks(process.platform === 'win32' ? 'pwsh' : 'bash', {
      command: 'echo draft > abort-note.txt && git add abort-note.txt && git commit -qm "abort draft" && echo ABORT_DRAFT_COMMITTED',
      workdir: join(LANE_ROOT, ABORT_LANE), description: 'Commit an inert draft before parent cancellation',
    })
    return shellCall('stay-busy', { seconds: 20 }, 'Wait for the parent interruption')
  }
  if (history.includes(ABORT_RESTART)) {
    if (!lastTool.includes('Supervised registry of this session')) return toolCallChunks('supervised_status', {})
    return textChunks(lastTool.includes('terminated') ? 'COLD_PARENT_ABORT_RECOVERED' : 'parent abort not recovered')
  }
  if (history.includes(ABORT_SEED)) {
    if (lastTool.includes(`lane ${ABORT_LANE}: ready`)) return toolCallChunks('delegate', {
      group: ABORT_GROUP, worktree: ABORT_LANE,
      tasks: [{ category: 'quick', name: 'abort-worker', prompt: 'ZOMBIE_ABORT_WORKER\nTASK: commit a draft then wait\nDELIVERABLE: draft\nSCOPE: lane\nVERIFY: commit exists\nSTOP WHEN: interrupted' }],
    })
    if (history.includes('Supervised group')) return shellCall('stay-busy', { seconds: 20 }, 'Keep the root active for the isolated restart cut')
    return toolCallChunks('worktree_open', { title: 'Zombie parent abort', scope: ['abort-note.txt'] })
  }
  if (history.lastIndexOf(RECOVER_PROMPT) > history.lastIndexOf(REHYDRATE_PROMPT)) {
    const verdict = waitForMarker(history, `[worktree] lane ${LANE_A} landable`)
    return verdict.state === 'wait' ? verdict.chunks : textChunks(verdict.state === 'advance' ? 'COLD_TERMINAL_LANE_SETTLED' : 'cold terminal lane did not settle')
  }
  if (history.includes(COLD_ABANDON_PROMPT)) {
    if (lastTool.includes(`lane ${LANE_C}: abandoned`)) return textChunks('COLD_ZOMBIE_RECONCILED')
    if (lastTool === '') return toolCallChunks('worktree_abandon', { lane: LANE_C })
    return textChunks(`unhandled cold abandon: ${lastTool.slice(0, 160)}`)
  }
  // Phase 3 (fresh session): abandon the evidence zombie, then the disputed one.
  if (history.includes(ABANDON_PROMPT)) {
    if (lastTool.includes(`lane ${LANE_B}: abandoned`)) return textChunks('ZOMBIE_PROBE_DONE')
    if (lastTool.includes(`lane ${LANE_A}: abandoned`)) return toolCallChunks('worktree_abandon', { lane: LANE_B })
    if (lastTool === '') return toolCallChunks('worktree_abandon', { lane: LANE_A })
    return textChunks(`unhandled zombie-abandon turn: ${lastTool.slice(0, 160)}`)
  }
  // Phase 2: rebuild bookkeeping once; never wait for a forbidden handoff.
  if (history.includes(REHYDRATE_PROMPT)) {
    // The adopted phase-1 log already has tool results, but no registry read.
    if (!history.includes('Supervised registry of this session')) return toolCallChunks('supervised_status', {})
    return textChunks('phase2 cold lane remains bound pending explicit reconciliation')
  }
  // Phase 1 child (supervised lane worker): report and settle.
  if (history.includes('ZOMBIE_WORKER') && !history.includes(prompt)) {
    if (!history.includes('ZOMBIE_COMMIT_DONE')) return toolCallChunks(process.platform === 'win32' ? 'pwsh' : 'bash', {
      command: 'echo zombie-note > zombie-note.txt && git add zombie-note.txt && git commit -qm "zombie note" && echo ZOMBIE_COMMIT_DONE',
      workdir: join(LANE_ROOT, LANE_A), description: 'Commit the inert worker note',
    })
    return textChunks('STATUS: completed\nREPORT: zombie evidence worker done')
  }
  // Phase 1 parent: open the lane, bind the worker, wait for the healthy settle.
  if (lastTool.includes(`lane ${LANE_A}: ready`)) {
    return toolCallChunks('delegate', {
      group: 'zombie-group',
      worktree: LANE_A,
      tasks: [{ category: 'quick', name: 'worker', prompt: 'ZOMBIE_WORKER\nTASK: idle lane work\nDELIVERABLE: a status report\nSCOPE: the lane\nVERIFY: done\nSTOP WHEN: done' }],
    })
  }
  if (lastTool.includes('Supervised group')) {
    const verdict = waitForMarker(history, ['zombie evidence worker done', `[worktree] lane ${LANE_A}`])
    if (verdict.state === 'wait') return verdict.chunks
    return textChunks('phase1 healthy-settle wait exhausted')
  }
  if (history.includes(`[worktree] lane ${LANE_A}`)) return textChunks('phase1 observed the healthy settle')
  if (lastTool !== '') return textChunks(`unhandled zombie-lane turn: ${lastTool.slice(0, 160)}`)
  if (history.includes(prompt)) return toolCallChunks('worktree_open', { title: 'Zombie evidence' })
  return textChunks('unhandled zombie-lane turn')
}

function observe(obs) {
  return {
    zombieAbandonProbe: obs.transcript.includes(ABANDON_PROMPT),
    zombieWorkerSeen: obs.transcript.includes('ZOMBIE_WORKER'),
  }
}

/** Same workspace ritual as the worktree scenario (shared WS, own lane ids). */
function resetWorkspace() {
  const git = (...args) => execFileSync('git', args, { cwd: WS, stdio: 'ignore' })
  ensureWorkspaceRepo(WS)
  try {
    execFileSync('git', ['worktree', 'prune'], { cwd: WS, stdio: 'ignore' })
    for (const entry of execFileSync('git', ['branch', '--list', 'weir/*', '--format=%(refname:short)'], { cwd: WS, encoding: 'utf8' }).split('\n').filter(Boolean)) {
      execFileSync('git', ['branch', '-D', entry], { cwd: WS, stdio: 'ignore' })
    }
  } catch {
    // no lanes yet
  }
  rmSync(LANE_ROOT, { recursive: true, force: true })
  assertContained(WS)
  git('add', '-A')
  git('commit', '-qm', 'fixture', '--allow-empty')
}

/** Real worktree + branch for a hand-crafted zombie lane (runChecks needs both). */
function makeLaneWorktree(laneId) {
  const path = join(LANE_ROOT, laneId)
  execFileSync('git', ['worktree', 'add', '-b', `weir/${laneId}`, path, 'main'], { cwd: WS, stdio: 'ignore' })
  return path
}

/** Write one zombie ledger row (state=working, bound, owner) — the pinned 064 shape. */
function zombify(laneId, { child, owner, create = false }) {
  const ledger = JSON.parse(readFileSync(LEDGER, 'utf8'))
  const now = Date.now()
  const base = { branch: 'main', commit: execFileSync('git', ['rev-parse', 'main'], { cwd: WS, encoding: 'utf8' }).trim() }
  const existing = ledger.lanes.find((entry) => entry.id === laneId)
  if (existing) {
    Object.assign(existing, { state: 'working', boundChild: child, boundHostPid: null, ownerSession: owner, landableTree: null, check: null, reason: null, updatedAt: now })
  } else if (create) {
    ledger.lanes.push({
      id: laneId, title: laneId, state: 'working',
      path: makeLaneWorktree(laneId), branch: `weir/${laneId}`,
      base, ownerSession: owner, boundChild: child,
      scope: [], setup: { status: 'none' }, landableTree: null, reason: null,
      createdAt: now - 86400000, updatedAt: now - 86400000,
      history: [{ from: 'ready', to: 'working', event: 'bind', at: now - 86400000, by: 'host' }],
    })
    ledger.seq = Math.max(ledger.seq ?? 0, Number(/-(\d+)$/.exec(laneId)?.[1] ?? 0))
  }
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 2))
}

// Abort through DSH's ancestor API, without calling Weir's terminate tool.
// The dev-only seed observer cuts the actual process after the genuine child
// turn is flushed, while its settlement notification is still withheld.
async function exerciseParentAbort(ctx, trace2) {
  const seedTrace = join(ctx.IT_ROOT, 'trace-zombie-lane-parent-abort-seed.jsonl')
  const env = ctx.scenarioEnv(id, seedTrace, { WEIR_IT_ZOMBIE_ABORT_CUT: '1', WEIR_IT_CAPTURE_ZOMBIE_BINDING: '1' })
  const patch = join(ctx.IT_ROOT, 'home', 'profiles', 'weir-it', 'cordis.patch.yml')
  const original = readFileSync(patch)
  const probe = fileURLToPath(new URL('../zombie-abort-cut-probe.js', import.meta.url))
  let seed
  try {
    writeFileSync(patch, JSON.stringify([{ id: 'weir-it-delegate', disabled: true }, { insert: [{ name: probe }] }]))
    seed = await ctx.spawnHeadless(['weir-it', '--json', ABORT_SEED], env)
  } finally { writeFileSync(patch, original) }
  const rows = readJsonl(seedTrace)
  const cut = rows.find(row => row.kind === 'zombie-abort-cut')
  if (seed.code !== 76 || !cut?.flushed) throw new Error(`parent abort seed did not reach the durable cut: ${JSON.stringify({ code: seed.code, stderr: seed.stderr.slice(-1000), cut })}`)
  const auditFor = () => readJsonl(AUDIT).filter(row => row.session === cut.parent)
  const facts = row => row.data?.childId === cut.child && ['weir/supervision/terminate', 'weir/supervision/settle'].includes(row.type)
  const checks = row => row.type === 'weir/worktree/checked' && row.data?.lane === ABORT_LANE
  const lane = () => JSON.parse(readFileSync(LEDGER, 'utf8')).lanes.find(row => row.id === ABORT_LANE)
  const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(LANE_ROOT, ABORT_LANE), encoding: 'utf8' }).trim()
  const historyFiles = () => readdirSync(join(ctx.IT_ROOT, 'home', 'sessions')).flatMap(workspace => {
    const dir = join(ctx.IT_ROOT, 'home', 'sessions', workspace, cut.child)
    return existsSync(dir) ? readdirSync(dir).filter(file => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(file)).map(file => join(dir, file)) : []
  })
  if (historyFiles().length !== 1) throw new Error('expected one durable parent-abort child log')
  const before = lane()
  const beforeHead = head()
  const beforeFacts = auditFor().filter(facts)
  const beforeChecks = auditFor().filter(checks).length
  const boot = async (name) => {
    const trace = join(ctx.IT_ROOT, `trace-zombie-lane-parent-abort-${name}.jsonl`)
    const outcome = await ctx.spawnHeadless(['weir-it', '--session-id', cut.parent, `${ABORT_RESTART} ${name}`],
      ctx.scenarioEnv(id, trace, { WEIR_IT_CAPTURE_ZOMBIE_BINDING: '1' }))
    const childEvents = readJsonl(trace).filter(row => row.session === cut.child && ['agent-created', 'subagent-ended', 'turn/end'].some(kind => row.kind === kind || row.type === kind))
    return { code: outcome.code, observed: outcome.stdout.includes('COLD_PARENT_ABORT_RECOVERED'), childEvents, lane: lane(), head: head(),
      terminalFacts: auditFor().filter(facts), checked: auditFor().filter(checks).length,
      reconciled: auditFor().filter(row => row.type === 'weir/worktree/reconcile-binding' && row.data?.lane === ABORT_LANE) }
  }
  const recovered = await boot('recover')
  const repeated = await boot('repeat')
  appendFileSync(trace2, JSON.stringify({ kind: 'zombie-parent-abort-restart', seedExit: seed.code, cut, before, beforeHead, beforeFacts, beforeChecks, recovered, repeated }) + '\n')
}

/**
 * Three-boot runner override. ctx is supplied by the driver:
 *   - ctx.spawnHeadless(args, env) → Promise<{ code, stdout, stderr }>
 *   - ctx.scenarioEnv(scenarioId, trace, extra?) → the WEIR_IT_* env for one boot
 */
async function run(ctx) {
  resetWorkspace()
  const trace1 = join(ctx.IT_ROOT, 'trace-zombie-lane.jsonl')
  const p1 = await ctx.spawnHeadless(['weir-it', '--json', prompt], ctx.scenarioEnv(id, trace1, { WEIR_IT_CAPTURE_ZOMBIE_BINDING: '1' }))
  const sessionA = parseJsonlLines(p1.stdout).find((entry) => entry?.type === 'session')?.sessionId ?? null
  // The audit log is SHARED with every earlier scenario in the suite run, so
  // the worker is keyed by this scenario's unique report text, not by order.
  const childId = readJsonl(AUDIT).find((record) => record?.type === 'weir/supervision/settle' && record?.session === sessionA && record?.data?.report === 'zombie evidence worker done')?.data?.childId ?? null

  const trace2 = join(ctx.IT_ROOT, 'trace-zombie-lane-phase2.jsonl')
  if (sessionA && childId) {
    const before = readJsonl(trace1).find(row => row.kind === 'zombie-binding-before-check' && row.lane?.boundChild === childId)?.lane
    if (!before || before.ownerSession !== sessionA) throw new Error('real pre-check binding snapshot missing')
    const appLog = readFileSync(AUDIT, 'utf8')
    const initial = parseJsonlLines(appLog)
    const terminalFact = row => row.session === sessionA && row.type === 'weir/supervision/settle' && row.data?.childId === childId
    const groupFact = row => row.session === sessionA && row.type === 'weir/supervision/group-settled' && row.data?.group === 'zombie-group'
    for (const cut of ['before-audit', 'after-audit']) {
      // Reconstruct each crash cut from the actual pre-check ledger row and
      // the genuine committed session. No child is loaded or ended on reboot.
      const ledger = JSON.parse(readFileSync(LEDGER, 'utf8'))
      ledger.lanes[ledger.lanes.findIndex(row => row.id === LANE_A)] = before
      writeFileSync(LEDGER, JSON.stringify(ledger))
      const seed = initial.filter(row => !(row.type === 'weir/worktree/checked' && row.data?.lane === LANE_A) &&
        (cut !== 'before-audit' || (!terminalFact(row) && !groupFact(row))))
      writeFileSync(AUDIT, seed.map(row => JSON.stringify(row)).join('\n') + '\n')
      const trace = join(ctx.IT_ROOT, `trace-zombie-lane-${cut}.jsonl`)
      const result = await ctx.spawnHeadless(['weir-it', '--session-id', sessionA, `${RECOVER_PROMPT} ${cut}`], ctx.scenarioEnv(id, trace, { WEIR_IT_CAPTURE_ZOMBIE_BINDING: '1' }))
      const captured = readJsonl(trace)
      const audit = readJsonl(AUDIT)
      appendFileSync(trace2, JSON.stringify({ kind: 'zombie-terminal-restart', cut, code: result.code,
        observed: result.stdout.includes('COLD_TERMINAL_LANE_SETTLED'), before, after: JSON.parse(readFileSync(LEDGER, 'utf8')).lanes.find(row => row.id === LANE_A),
        childEvents: captured.filter(row => row.session === childId && (row.kind === 'agent-created' || row.kind === 'subagent-ended' || row.type === 'turn/end')),
        reconciled: audit.filter(row => row.type === 'weir/worktree/reconcile-binding' && row.data?.lane === LANE_A),
        checked: audit.filter(row => row.type === 'weir/worktree/checked' && row.data?.lane === LANE_A).length,
        terminalFacts: audit.filter(terminalFact), groupFacts: audit.filter(groupFact).length,
      }) + '\n')
    }
  }

  // Phase 2: cold recovery preserves C's binding despite its terminal fact.
  let p2 = null
  const legacyTrace = join(ctx.IT_ROOT, 'trace-zombie-lane-legacy.jsonl')
  if (sessionA && childId) {
    zombify(LANE_C, { child: childId, owner: sessionA, create: true })
    p2 = await ctx.spawnHeadless(['weir-it', '--session-id', sessionA, REHYDRATE_PROMPT], ctx.scenarioEnv(id, legacyTrace))
    appendFileSync(trace2, readFileSync(legacyTrace))
    // Capture before any phase-3 mutation; final ledger state cannot prove safety.
    appendFileSync(trace2, JSON.stringify({
      kind: 'zombie-phase2-snapshot', code: p2.code, stdout: p2.stdout,
      lane: JSON.parse(readFileSync(LEDGER, 'utf8')).lanes.find(entry => entry.id === LANE_C),
    }) + '\n')
  }

  // Phase 3: reclaim C first. Only then re-zombify A with the same child;
  // two simultaneous lane bindings would violate childSettled's lookup invariant.
  let p3 = null
  const trace3 = join(ctx.IT_ROOT, 'trace-zombie-lane-phase3.jsonl')
  if (sessionA && childId) {
    const coldTrace = join(ctx.IT_ROOT, 'trace-zombie-lane-cold-abandon.jsonl')
    const cold = await ctx.spawnHeadless(['weir-it', COLD_ABANDON_PROMPT], ctx.scenarioEnv(id, coldTrace, { WEIR_IT_ZOMBIE_LANE: '1' }))
    appendFileSync(trace2, JSON.stringify({
      kind: 'zombie-cold-abandon', code: cold.code, stdout: cold.stdout,
      requests: readJsonl(coldTrace).filter(record => Array.isArray(record.emitted)),
    }) + '\n')
    const coldLane = JSON.parse(readFileSync(LEDGER, 'utf8')).lanes.find(entry => entry.id === LANE_C)
    if (coldLane?.boundChild !== null || coldLane?.state !== 'abandoned') {
      return { scenario: id, trace: coldTrace, trace2, sessionId: sessionA, ...cold }
    }
    zombify(LANE_A, { child: childId, owner: sessionA })
    zombify(LANE_B, { child: FAKE_CHILD, owner: DEAD_OWNER, create: true })
    p3 = await ctx.spawnHeadless(['weir-it', ABANDON_PROMPT], ctx.scenarioEnv(id, trace3, { WEIR_IT_ZOMBIE_LANE: '1' }))
  }
  if (p3?.code === 0) await exerciseParentAbort(ctx, trace2)
  const last = p3 ?? p2 ?? p1
  return { scenario: id, trace: trace3, trace2, sessionId: sessionA, childId, code: last.code, stdout: last.stdout, stderr: last.stderr, phase1: p1, phase2: p2 }
}

function assert(view) {
  const ledger = existsSync(join(view.ws, '.weir', 'worktrees', 'lanes.json')) ? JSON.parse(readFileSync(join(view.ws, '.weir', 'worktrees', 'lanes.json'), 'utf8')) : null
  const laneA = ledger?.lanes?.find((entry) => entry.id === LANE_A)
  const laneB = ledger?.lanes?.find((entry) => entry.id === LANE_B)
  const laneC = ledger?.lanes?.find((entry) => entry.id === LANE_C)
  const audit = readJsonl(join(view.ws, '.weir', 'audit.jsonl'))
  // Shared audit log (suite run and recorded fixture alike): key the worker
  // by this scenario's unique report text, never by record order.
  const childId = audit.find((record) => record?.type === 'weir/supervision/settle' && record?.session === view.sessionId && record?.data?.report === 'zombie evidence worker done')?.data?.childId ?? null
  const reconciles = audit.filter((record) => record?.type === 'weir/worktree/reconcile-binding')
  const forLane = (laneId) => reconciles.findLast((record) => record?.data?.lane === laneId && record?.data?.ownerSession === (laneId === LANE_B ? DEAD_OWNER : view.sessionId))
  const phase2 = view.records2.find(record => record.kind === 'zombie-phase2-snapshot')
  const cold = view.records2.find(record => record.kind === 'zombie-cold-abandon')

  view.check('phase 1 bound and settled a real supervised lane worker', typeof view.sessionId === 'string' && typeof childId === 'string', `session=${view.sessionId} child=${childId}`)
  view.check('phase 2 cold recovery kept the lane working and bound', phase2?.lane?.boundChild === childId && typeof childId === 'string' && phase2?.lane?.ownerSession === view.sessionId && phase2?.lane?.state === 'working' && phase2?.lane?.history?.every(entry => entry.event === 'bind'), JSON.stringify(phase2))
  view.check('phase 2 queried status once without waiting for lane settlement', view.requests2.filter(record => record.emittedNames?.includes('supervised_status')).length === 1 && !view.requests2.some(record => record.emittedNames?.some(name => !['supervised_status', 'text'].includes(name))) && phase2?.stdout?.includes('phase2 cold lane remains bound') && phase2?.code === 0, JSON.stringify(phase2))
  for (const cut of ['before-audit', 'after-audit']) {
    const row = view.records2.find(record => record.kind === 'zombie-terminal-restart' && record.cut === cut)
    view.check(`${cut}: cold writer settled once without any new child execution or end event`, row?.code === 0 && row.observed &&
      row.before?.boundChild === childId && row.before?.state === 'working' && row.after?.state === 'landable' && row.after.boundChild === null &&
      row.childEvents.length === 0 && row.checked === 1 && row.reconciled.length === 1 && row.reconciled[0].data?.quiescence === 'binding-host-exited' &&
      row.terminalFacts.length === 1 && Boolean(row.terminalFacts[0].data?.recovered) === (cut === 'before-audit') && row.groupFacts === 1,
    JSON.stringify(row))
  }
  const abort = view.records2.find(row => row.kind === 'zombie-parent-abort-restart')
  view.check('parent-abort cut: real parent-aborted turn flushed before any termination fact or host check',
    abort?.seedExit === 76 && abort.cut?.flushed && abort.cut.reason?.kind === 'aborted' && abort.cut.reason?.reason?.kind === 'parent' &&
    abort.before?.boundHostPid === abort.cut.pid && abort.before?.boundChild === abort.cut.child && abort.before?.ownerSession === abort.cut.parent &&
    abort.before?.state === 'working' && abort.beforeFacts.length === 0 && abort.beforeChecks === 0, JSON.stringify(abort?.cut))
  view.check('parent-abort cut: automatic check and termination fact exactly once across two boots, with no new child event',
    abort?.cut?.child && [abort.recovered, abort.repeated].every(row => row?.code === 0 && row.observed && row.childEvents.length === 0 &&
      row.lane?.state === 'landable' && row.lane.boundChild === null && row.head === abort.beforeHead && row.checked === 1 && row.terminalFacts.length === 1 &&
      row.terminalFacts[0].data?.evidence === 'committed-parent-abort' && row.reconciled.length === 1 && row.reconciled[0].data?.quiescence === 'binding-host-exited'),
    JSON.stringify(abort && [abort.recovered, abort.repeated]))
  view.check('phase 3 explicitly abandoned the cold lane after owner exit', cold?.code === 0 && cold?.stdout?.includes('COLD_ZOMBIE_RECONCILED') && cold?.requests?.some(record => record.emittedNames?.includes('worktree_abandon')) && laneC?.state === 'abandoned' && laneC?.boundChild === null, JSON.stringify({ cold, laneC }))
  view.check('lane C reconciliation used terminal audit evidence and dead sides, not force', forLane(LANE_C)?.data?.forced === false && forLane(LANE_C)?.data?.child === childId && forLane(LANE_C)?.data?.evidence?.source === 'audit' && forLane(LANE_C)?.data?.childAlive === false && forLane(LANE_C)?.data?.ownerAlive === false, JSON.stringify(forLane(LANE_C)))
  view.check('phase 3 abandon released the evidence zombie', laneA?.state === 'abandoned' && laneA?.boundChild === null, JSON.stringify(laneA))
  view.check(
    'lane A reconciliation was audited with its terminal evidence (not forced)',
    forLane(LANE_A)?.data?.forced === false && forLane(LANE_A)?.data?.child === childId && forLane(LANE_A)?.data?.evidence?.source === 'audit',
    JSON.stringify(forLane(LANE_A)),
  )
  view.check('phase 3 force-reclaim released the disputed zombie', laneB?.state === 'abandoned' && laneB?.boundChild === null, JSON.stringify(laneB))
  view.check(
    'lane B force-reclaim was audited as a forced user decision',
    forLane(LANE_B)?.data?.forced === true && forLane(LANE_B)?.data?.child === FAKE_CHILD,
    JSON.stringify(forLane(LANE_B)),
  )
  view.check('phase 3 finished after all three abandons', cold?.stdout?.includes('COLD_ZOMBIE_RECONCILED') && view.stdout.includes('ZOMBIE_PROBE_DONE'), view.stdout.slice(-400))
  view.check('headless run exited cleanly', view.code === 0 || view.code === null, `code=${view.code} stderr=${view.stderr.slice(-400)}`)
}

export default { id, prompt, decide, observe, run, assert }
