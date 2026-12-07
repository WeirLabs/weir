// Scenario: worktree — the lane pipeline end to end on a real repository:
// worktree_open creates a lane (local exclude, branch, worktree), delegate
// binds a writer with worktree=<lane>, the lane guard refuses a shell call
// without the lane workdir, and when the writer settles without committing
// the host check reports `no-commits` with the next step in the result.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { IT_ROOT, lastOfRole, textChunks, toolCallChunks, transcript } from '../mock-kit.js'
import { resetWorkspaceRepo } from '../git-repo.js'

const id = 'worktree'
const prompt = 'worktree-probe'
const WS = join(IT_ROOT, 'ws')
const LANE = 'it-lane-001'

function decide(options, obs) {
  const history = obs?.transcript ?? transcript(options)
  const lastTool = lastOfRole(options, 'tool')
  // Child brain (lane writer): the assignment marker plus the lane contract.
  // The parent's own history carries the marker inside its delegate call, so
  // the child is told apart by the absence of the parent prompt.
  const child = history.includes('WORKTREE_CHILD') && !history.includes(prompt)
  if (child && history.includes('WORKTREE_CHILD_DONE')) return textChunks('WORKTREE_CHILD_DONE: nothing else to do')
  if (child) {
    if (lastTool.includes('WORKTREE_CHILD_ATTEMPTED')) return textChunks('WORKTREE_CHILD_DONE')
    return toolCallChunks(process.platform === 'win32' ? 'pwsh' : 'bash', { command: 'git status', description: 'status without the lane workdir — WORKTREE_CHILD_ATTEMPTED' })
  }
  // Parent brain: branch on the last tool result, never on role heuristics.
  if (lastTool.includes(`lane ${LANE}: ready`)) {
    return toolCallChunks('delegate', {
      category: 'quick',
      worktree: LANE,
      prompt: 'WORKTREE_CHILD\nTASK: inspect the lane\nDELIVERABLE: a note\nSCOPE: the lane\nVERIFY: done\nSTOP WHEN: done',
    })
  }
  if (lastTool.includes('[worktree] lane')) return textChunks('parent saw the lane check: no-commits')
  if (lastTool !== '') return textChunks(`unhandled worktree tool turn: ${lastTool.slice(0, 160)}`)
  if (history.includes(prompt)) return toolCallChunks('worktree_open', { title: 'IT lane' })
  return textChunks('unhandled worktree turn')
}

function observe(obs) {
  const child = obs.transcript.includes('WORKTREE_CHILD') && !obs.transcript.includes(prompt)
  return {
    worktreeChild: child,
    childSawLaneContract: child && obs.transcript.includes(`<lane id="${LANE}">`),
    childGuardRefusal: child && obs.transcript.includes('must pass workdir'),
  }
}

async function run(ctx) {
  resetWorkspaceRepo(WS)
  const trace = join(ctx.IT_ROOT, `trace-${id}.jsonl`)
  const outcome = await ctx.spawnHeadless(['weir-it', prompt], ctx.scenarioEnv(id, trace))
  return { scenario: id, trace, ...outcome }
}

function assert(view) {
  // Replay-safe: every path is resolved against the VIEW's workspace, which is
  // the recorded fixture directory when the assertion runs from a trace.
  const ledgerFile = join(view.ws, '.weir', 'worktrees', 'lanes.json')
  const ledger = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, 'utf8')) : null
  const lane = ledger?.lanes?.find((entry) => entry.id === LANE)
  const lanePath = lane?.path ?? join(view.ws, '.weir', 'worktrees', LANE)
  // Live runs read the repository's exclude; recorded fixtures store it flattened.
  const excludeFile = [join(view.ws, '.git', 'info', 'exclude'), join(view.ws, 'git-info-exclude')].find((file) => existsSync(file)) ?? ''
  const exclude = excludeFile ? readFileSync(excludeFile, 'utf8') : ''
  view.check('worktree_open created the lane in the ledger', Boolean(lane), JSON.stringify(ledger))
  view.check('the lane exists on its own branch', lane?.branch === `weir/${LANE}` && typeof lane?.path === 'string', JSON.stringify(lane))
  view.check('the lane root is ignored locally through info/exclude', exclude.split(/\r?\n/).includes('/.weir/'), exclude)
  view.check('the bound child received the lane contract', view.requests.some((r) => r.childSawLaneContract))
  view.check('the lane guard refused a shell call without the lane workdir', view.requests.some((r) => r.childGuardRefusal))
  view.check('the host check settled the lane as no-commits', lane?.state === 'no-commits', lane?.state)
  view.check('the parent saw the lane check in the delegate result', view.stdout.includes('parent saw the lane check: no-commits'), view.stdout.slice(-400))
  view.check('headless run exited cleanly', view.code === 0 || view.code === null, `code=${view.code} stderr=${view.stderr.slice(-400)}`)
}

export default { id, prompt, decide, observe, run, assert }
