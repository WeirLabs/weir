// Scenario: worktree-auto-approve — the per-session Worktree auto-approve
// modes end to end. The probe drives the REAL /worktree approve command
// (commands.execute → command/run + command/done session events, the same
// lifecycle a user-typed switch records), so the weirWorktree projection
// folds the override exactly like production. Then two real lanes land
// card-free:
//   - auto-clean: worktree_land skips the merge-approval AND the cleanup
//     card, merges after the usual prechecks, and cleans with mode `all`
//     (worktree removed, branch deleted; lane `cleaned`);
//   - auto-keep: same skip, cleanup with mode `worktree` (branch kept).
// The zero-card claim is pinned on the event-tap: the ask funnel's
// `worktree/question` side-emit must never fire in an auto land. The
// user-questions stub is mounted anyway, so a wrongly raised card would be
// answered and the trace assertion (not a hang) reports the regression.
// The invalid switch is rejected listing the three modes with the mode
// unchanged; every successful switch echoes the effective mode and its
// source (global default or session override).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { IT_ROOT, blockText, lastOfRole, textChunks, toolCallChunks, transcript } from '../mock-kit.js'
import { parseJsonlLines, readJsonl } from '../jsonl.js'
import { resetWorkspaceRepo } from '../git-repo.js'

const id = 'worktree-auto-approve'
const prompt = 'worktree-auto-approve-probe'
const RESUME_PROMPT = 'worktree-auto-approve-cold-review'
const WS = join(IT_ROOT, 'ws')
const LANE_CLEAN = 'auto-clean-lane-001' // worktree_open({ title: 'Auto clean lane', scope: ['clean-lane.txt'] })
const LANE_KEEP = 'auto-keep-lane-002' // worktree_open({ title: 'Auto keep lane' })
const CLEAN_PATH = join(WS, '.weir', 'worktrees', LANE_CLEAN)
const SNAPSHOT = 'snapshot.test.js'
const REVISION = 'AUTO_APPROVE_REVISE_CHILD'
const KEEP_PATH = join(WS, '.weir', 'worktrees', LANE_KEEP)

// Allow headroom above the 12 projection reads observed on an installed cold boot.
const MAX_BOARD_READS = 32
const PENDING_BOARD = 'Worktree lanes:\n- Lane status pending or unavailable. Do not infer an empty ledger or permission to act.'

function resumedReviewBoard(obs) {
  const messages = obs.messages ?? []
  const resume = messages.findLastIndex(m => m.role === 'user' && blockText(m).includes(RESUME_PROMPT))
  if (resume < 0) return ''
  // The host assembles context at the user turn, before subsequent tool results.
  // Only the resumed turn can supply evidence; never search older boards for a match.
  const runtime = messages.slice(resume + 1).findLast(m => m.source?.kind === 'runtime-context')
  return runtime?.source?.sections?.find(({ name }) => name === 'weir:worktree-board')?.text ?? ''
}

function checkedBoard(board) {
  return board.includes(`${LANE_CLEAN} · landable · next: worktree_land`) &&
    /approve: auto-clean .*skip approval cards.*remove the worktree and branch/.test(board) &&
    !board.includes('Worktree mode ON') && !board.includes('pending')
}

const invalidScopeResult = (text) => /INVALID_SCOPE:.*\nnext: Correct add:.*repository-relative/.test(text)

function decide(options, obs) {
  const history = obs?.transcript ?? transcript(options)
  const lastTool = lastOfRole(options, 'tool')
  // Child brain (lane writer): one real commit inside its lane so the host
  // check settles the lane as landable. Lane 2's prompt carries the KEEP
  // marker, lane 1's does not; the parent's history leaks both markers into
  // lane 2's context, so the child picks its own marker to stay apart.
  const child = history.includes('AUTO_APPROVE_CHILD') && !history.includes(prompt)
  if (child) {
    if (history.includes(REVISION)) {
      if (obs.toolNames.includes('worktree_scope')) return textChunks('writer unexpectedly received root-only worktree_scope')
      if (lastTool.includes('AUTO_APPROVE_REVISED_COMMIT')) return textChunks('AUTO_APPROVE_REVISED_DONE')
      if (lastTool.includes(SNAPSHOT)) return toolCallChunks(process.platform === 'win32' ? 'pwsh' : 'bash', {
        command: `git add ${SNAPSHOT} && git commit -m "reviewed revision" && echo AUTO_APPROVE_REVISED_COMMIT`,
        workdir: CLEAN_PATH,
        description: 'commit the reviewed revision',
      })
      return toolCallChunks('write', { file_path: join(CLEAN_PATH, SNAPSHOT), content: 'reviewed snapshot\n' })
    }
    const keep = history.includes('AUTO_APPROVE_KEEP_CHILD')
    const done = keep ? 'AUTO_APPROVE_KEEP_CHILD_DONE' : 'AUTO_APPROVE_CLEAN_CHILD_DONE'
    const committed = keep ? 'AUTO_APPROVE_KEEP_CHILD_COMMITTED' : 'AUTO_APPROVE_CLEAN_CHILD_COMMITTED'
    if (history.includes(done)) return textChunks(`${done}: nothing else to do`)
    if (lastTool.includes(committed)) return textChunks(done)
    const file = keep ? 'keep-lane.txt' : 'clean-lane.txt'
    const command = process.platform === 'win32'
      ? `Set-Content -Path ${file} -Value "lane work"; git add -A; git commit -m "lane work"; Write-Output ${committed}`
      : `echo lane work > ${file} && git add -A && git commit -m "lane work" && echo ${committed}`
    return toolCallChunks(process.platform === 'win32' ? 'pwsh' : 'bash', { command, workdir: keep ? KEEP_PATH : CLEAN_PATH, description: 'commit the lane work' })
  }
  // Parent brain. Phase 1 — the /worktree approve command path: an invalid
  // value is rejected with the three modes listed (the mode stays unset),
  // then auto-clean is switched on through the real commands service and
  // re-read from the folded projection on a later turn.
  if (!history.includes('done invalid')) return toolCallChunks('worktree_approve_probe', { op: 'invalid', _marker: 'invalid' })
  if (!history.includes('done view-null')) return toolCallChunks('worktree_approve_probe', { op: 'view', _marker: 'view-null' })
  if (!history.includes('done switch-clean')) return toolCallChunks('worktree_approve_probe', { op: 'approve', mode: 'auto-clean', _marker: 'switch-clean' })
  if (!history.includes('done view-clean')) return toolCallChunks('worktree_approve_probe', { op: 'view', _marker: 'view-clean' })
  // Phase 2 — lane 1 under auto-clean: open, bind a writer, land card-free.
  if (!history.includes(`lane ${LANE_CLEAN}: ready`) && !history.includes(`merged weir/${LANE_CLEAN} into main`)) {
    return toolCallChunks('worktree_open', { title: 'Auto clean lane', scope: ['clean-lane.txt'] })
  }
  if (history.includes(`lane ${LANE_CLEAN}: ready`) && !history.includes('AUTO_APPROVE_CHILD')) {
    return toolCallChunks('delegate', {
      category: 'quick',
      worktree: LANE_CLEAN,
      prompt: 'AUTO_APPROVE_CHILD\nTASK: commit the lane work\nDELIVERABLE: a commit\nSCOPE: the lane\nVERIFY: done\nSTOP WHEN: done',
    })
  }
  if (!history.includes(RESUME_PROMPT) && lastTool.includes(`[worktree] lane ${LANE_CLEAN} landable`)) {
    return textChunks('CHECKED_LANE_SAVED_FOR_RESUME')
  }
  if (history.includes(RESUME_PROMPT) && !history.includes('added to the write scope for future bindings')) {
    const board = resumedReviewBoard(obs)
    if (board === PENDING_BOARD) {
      const reads = obs.messages.filter(m => m.role === 'tool' && blockText(m).includes('done cold-board-')).length
      if (reads >= MAX_BOARD_READS || lastTool.startsWith('Error:')) return textChunks('COLD_REVIEW_BOARD_TIMEOUT')
      return toolCallChunks('worktree_approve_probe', { op: 'view', _marker: `cold-board-${reads + 1}` })
    }
    if (!checkedBoard(board)) return textChunks('COLD_REVIEW_BOARD_MISSING')
    const refused = obs.messages.filter((message) => message.role === 'tool' && invalidScopeResult(blockText(message))).length
    if (refused === 0 && !lastTool.startsWith('Error:')) return toolCallChunks('worktree_scope', { lane: LANE_CLEAN, add: ['../outside'] })
    if (refused === 1 && invalidScopeResult(lastTool)) {
      const emptyAttempted = history.includes('"add":[]')
      if (!emptyAttempted) return toolCallChunks('worktree_scope', { lane: LANE_CLEAN, add: [] })
    }
    if (refused === 2) return toolCallChunks('worktree_scope', { lane: LANE_CLEAN, add: [SNAPSHOT] })
    return textChunks('INVALID_SCOPE_RECOVERY_MISSING')
  }
  if (lastTool.includes('AUTO_APPROVE_REVISED_DONE') && lastTool.includes(`[worktree] lane ${LANE_CLEAN} landable`)) {
    return toolCallChunks('worktree_land', { lane: LANE_CLEAN })
  }
  if (lastTool.includes('added to the write scope for future bindings')) {
    return toolCallChunks('delegate', {
      category: 'quick', worktree: LANE_CLEAN,
      prompt: `AUTO_APPROVE_CHILD\n${REVISION}\nTASK: add the reviewed snapshot\nDELIVERABLE: a commit\nSCOPE: the lane\nVERIFY: done\nSTOP WHEN: done`,
    })
  }
  // Phase 3 — switch to auto-keep through the same command path, then lane 2.
  if (history.includes(`merged weir/${LANE_CLEAN} into main`) && !history.includes('done switch-keep')) {
    return toolCallChunks('worktree_approve_probe', { op: 'approve', mode: 'auto-keep', _marker: 'switch-keep' })
  }
  if (history.includes('done switch-keep') && !history.includes('done view-keep')) return toolCallChunks('worktree_approve_probe', { op: 'view', _marker: 'view-keep' })
  if (history.includes('done view-keep') && !history.includes(`lane ${LANE_KEEP}: ready`)) {
    return toolCallChunks('worktree_open', { title: 'Auto keep lane' })
  }
  if (history.includes(`lane ${LANE_KEEP}: ready`) && !history.includes('AUTO_APPROVE_KEEP_CHILD')) {
    return toolCallChunks('delegate', {
      category: 'quick',
      worktree: LANE_KEEP,
      prompt: 'AUTO_APPROVE_CHILD\nAUTO_APPROVE_KEEP_CHILD\nTASK: commit the lane work\nDELIVERABLE: a commit\nSCOPE: the lane\nVERIFY: done\nSTOP WHEN: done',
    })
  }
  if (lastTool.includes(`[worktree] lane ${LANE_KEEP} landable`) && !history.includes(`merged weir/${LANE_KEEP} into main`)) {
    if (!/approve: auto-keep .*skip approval cards.*remove the worktree and keep the branch/.test(history)) return textChunks('missing effective auto-keep board disclosure')
    return toolCallChunks('worktree_land', { lane: LANE_KEEP })
  }
  if (history.includes(`merged weir/${LANE_KEEP} into main`)) return textChunks('WORKTREE_AUTO_APPROVE_DONE')
  if (lastTool !== '') return textChunks(`unhandled worktree-auto-approve turn: ${lastTool.slice(0, 160)}`)
  if (history.includes(prompt)) return toolCallChunks('worktree_approve_probe', { op: 'invalid', _marker: 'invalid' })
  return textChunks('unhandled worktree-auto-approve turn')
}

function observe(obs) {
  const history = obs?.transcript ?? ''
  return {
    invalidRejected: /done invalid:.*"commandKind":"error"/.test(history)
      && /done invalid:.*valid modes: manual, auto-keep, auto-clean/.test(history)
      && /done invalid:.*"foldedApprove":null/.test(history),
    switchCleanOk: /done switch-clean:.*"commandKind":"success"/.test(history)
      && /done switch-clean:.*Auto-approve mode: auto-clean \(matches the global default; the session now keeps this mode even if the global setting changes\)/.test(history)
      && /done switch-clean:.*"foldedApprove":"auto-clean"/.test(history),
    viewCleanOk: /done view-clean:.*"foldedApprove":"auto-clean"/.test(history),
    switchKeepOk: /done switch-keep:.*"commandKind":"success"/.test(history)
      && /done switch-keep:.*Auto-approve mode: auto-keep \(session override; the global default remains auto-clean\)/.test(history),
    viewKeepOk: /done view-keep:.*"foldedApprove":"auto-keep"/.test(history),
    cleanLaneLanded: history.includes(`merged weir/${LANE_CLEAN} into main`),
    keepLaneLanded: history.includes(`merged weir/${LANE_KEEP} into main`),
  }
}

async function run(ctx) {
  resetWorkspaceRepo(WS)
  const trace = join(ctx.IT_ROOT, `trace-${id}.jsonl`)
  const trace2 = join(ctx.IT_ROOT, `trace-${id}-resume.jsonl`)
  const env = (path) => ctx.scenarioEnv(id, path, { WEIR_IT_WORKTREE_AUTO_APPROVE: '1' })
  const seed = await ctx.spawnHeadless(['weir-it', '--json', prompt], env(trace))
  const sessionId = parseJsonlLines(seed.stdout).find((entry) => entry.type === 'session')?.sessionId
  if (seed.code !== 0 || !sessionId || !seed.stdout.includes('CHECKED_LANE_SAVED_FOR_RESUME')) return { scenario: id, trace, ...seed }
  const outcome = await ctx.spawnHeadless(['weir-it', '--session-id', sessionId, RESUME_PROMPT], env(trace2))
  return { scenario: id, trace, trace2, sessionId, ...outcome }
}

function assert(view) {
  const ledgerFile = join(view.ws, '.weir', 'worktrees', 'lanes.json')
  const ledger = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, 'utf8')) : null
  const laneClean = ledger?.lanes?.find((entry) => entry.id === LANE_CLEAN)
  const laneKeep = ledger?.lanes?.find((entry) => entry.id === LANE_KEEP)
  const questions = [...view.records, ...view.records2].filter((record) => record.kind === 'worktree-question')
  // The audit log is SHARED with every earlier scenario in the suite run, so
  // every lookup is keyed by this scenario's own lane ids.
  const audit = readJsonl(join(view.ws, '.weir', 'audit.jsonl'))
  const auditFor = (laneId, kind, extra = {}) => audit.find(
    (record) => record?.type === `weir/worktree/${kind}`
      && record?.data?.lane === laneId
      && Object.entries(extra).every(([key, value]) => record?.data?.[key] === value),
  )

  view.check('the invalid switch was rejected listing the three modes (mode unchanged)', view.requests.some((record) => record.invalidRejected), JSON.stringify(view.requests.filter((record) => record.lastTool?.includes('done invalid'))))
  view.check('the auto-clean switch echoed the effective mode and folded into the projection', view.requests.some((record) => record.switchCleanOk) && view.requests.some((record) => record.viewCleanOk), '')
  const requests = [...view.requests, ...view.requests2]
  view.check('the auto-keep switch echoed a session override and folded into the projection', requests.some((record) => record.switchKeepOk) && requests.some((record) => record.viewKeepOk), '')
  view.check('no decision card was asked: zero worktree/question events across both auto lands', questions.length === 0, JSON.stringify(questions))
  view.check('the auto-clean land merged without a card', requests.some((record) => record.cleanLaneLanded), '')
  view.check(
    'lane 1 was cleaned with mode all (worktree removed, branch deleted)',
    laneClean?.state === 'cleaned' && laneClean?.cleanup?.mode === 'all' && laneClean?.cleanup?.by === 'host' && typeof laneClean?.land?.commit === 'string',
    JSON.stringify(laneClean),
  )
  view.check(
    'lane 2 was cleaned with mode worktree (branch kept)',
    laneKeep?.state === 'cleaned' && laneKeep?.cleanup?.mode === 'worktree' && laneKeep?.cleanup?.by === 'host' && typeof laneKeep?.land?.commit === 'string',
    JSON.stringify(laneKeep),
  )
  view.check(
    'both lane worktrees are gone from disk',
    !existsSync(join(view.ws, '.weir', 'worktrees', LANE_CLEAN)) && !existsSync(join(view.ws, '.weir', 'worktrees', LANE_KEEP)),
    '',
  )
  view.check(
    'the auto-clean land and cleanup audits carry the auto marker',
    Boolean(auditFor(LANE_CLEAN, 'land', { auto: true, approveMode: 'auto-clean' })) && Boolean(auditFor(LANE_CLEAN, 'cleanup', { auto: true, approveMode: 'auto-clean', mode: 'all' })),
    JSON.stringify(audit.filter((record) => record?.type === 'weir/worktree/land' || record?.type === 'weir/worktree/cleanup')),
  )
  view.check(
    'the auto-keep land and cleanup audits carry the auto marker',
    Boolean(auditFor(LANE_KEEP, 'land', { auto: true, approveMode: 'auto-keep' })) && Boolean(auditFor(LANE_KEEP, 'cleanup', { auto: true, approveMode: 'auto-keep', mode: 'worktree' })),
    '',
  )
  // Live-only checks need a fresh two-boot trace and real Git state. The recorded
  // fixture precedes the cold-review leg; replay still checks its original behavior.
  if (existsSync(join(view.ws, '.git'))) {
    // The intent classifier also calls the adapter, but has no worktree tools.
    const review = view.requests2.filter(record => record.tools?.includes('worktree_scope'))
    // decide validates the current runtime section before emitting either call.
    // Verify the actual read receipts without extending the shared replay schema.
    const ready = review.findIndex(record => record.emittedNames?.includes('worktree_scope'))
    const [first, traversal, empty] = review.slice(ready)
    view.check('cold review only reads while pending and requires a fresh checked lane and auto-clean consequences before scope changes',
      ready >= 0 && ready <= MAX_BOARD_READS && review.slice(0, ready).every((record, i) =>
        record.emittedNames?.length === 1 && record.emittedNames[0] === 'worktree_approve_probe' &&
        review[i + 1].lastTool?.includes(`done cold-board-${i + 1}:`) &&
        /"completed":true,"op":"view","foldedApprove":"auto-clean"/.test(review[i + 1].lastTool)) &&
      first?.emittedNames?.length === 1, JSON.stringify(review.slice(0, MAX_BOARD_READS + 1).map(r => [r.emittedNames, r.lastTool])))
    view.check('traversal and empty add both failed on the model surface with code and recovery',
      [traversal, empty].every((record) => record?.emittedNames?.includes('worktree_scope') && invalidScopeResult(record.lastTool)),
      JSON.stringify([traversal?.lastTool, empty?.lastTool]))
    const git = (...args) => execFileSync('git', args, { cwd: view.ws, encoding: 'utf8' }).trim()
    const revising = laneClean?.history?.some((entry) => entry.from === 'landable' && entry.to === 'working' && entry.event === 'bind')
    view.check('a checked lane was revised directly and scoped expansion was audited once', revising && audit.filter((record) => record?.type === 'weir/worktree/scope' && record?.data?.lane === LANE_CLEAN && record.data.added?.includes(SNAPSHOT)).length === 1, JSON.stringify(laneClean?.history))
    const mergedSnapshot = git('ls-tree', 'HEAD', SNAPSHOT) && git('show', `HEAD:${SNAPSHOT}`)
    view.check('main received the reviewed snapshot from the revision merge', mergedSnapshot === 'reviewed snapshot', mergedSnapshot)
    const branches = execFileSync('git', ['branch', '--list', 'weir/*', '--format=%(refname:short)'], { cwd: view.ws, encoding: 'utf8' }).split('\n').filter(Boolean)
    view.check('auto-clean deleted the lane branch', !branches.includes(`weir/${LANE_CLEAN}`), branches.join(', '))
    view.check('auto-keep kept the lane branch', branches.includes(`weir/${LANE_KEEP}`), branches.join(', '))
  }
  view.check('the parent finished after both auto lands', view.stdout.includes('WORKTREE_AUTO_APPROVE_DONE'), view.stdout.slice(-400))
  view.check('headless run exited cleanly', view.code === 0 || view.code === null, `code=${view.code} stderr=${view.stderr.slice(-400)}`)
}

export default { id, prompt, decide, observe, run, assert }
