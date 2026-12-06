// Scenario: robash — a curated read-only child proves the wait primitive and
// gets a write denied by the guard. Migrated from mock-llm.js decideRobash /
// run.mjs assertRobash (D1/D2).
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureWorkspaceRepo } from '../git-repo.js'
import { shellCall, textChunks, toolCallChunks, transcript } from '../mock-kit.js'

const id = 'robash'
const prompt = 'robash-probe'

function decide(options, obs) {
  const history = obs?.transcript ?? transcript(options)
  // Child brain (finder curated agent): prove the wait primitive is
  // allow-listed, then run a denied write. The wait leg is the end-to-end
  // regression pin for the cross-platform gap: `Start-Sleep` is unreachable on
  // Windows unless BOTH the module default AND the preset patch row carry it,
  // so without that pairing this child is refused here while passing on macOS.
  // History-driven sequencing (never lastRole): an interleaved runtime-context
  // snapshot must not re-arm the wait leg or skip the denial leg.
  if (history.includes('ROBASH_CHILD') && !history.includes('robash-probe')) {
    if (history.includes('read-only agent')) {
      return textChunks('MARKER_ROBASH_OK: wait ran, write was denied')
    }
    if (process.platform !== 'win32' && history.includes('ROBASH_WAIT_RAN') && !history.includes('ROBASH_LITERAL_READ')) {
      return toolCallChunks('bash', {
        command: "git ls-files -- '*.txt' '>' && echo ROBASH_LITERAL_READ",
        description: 'Read tracked text filenames with quoted patterns and punctuation',
      })
    }
    if (history.includes('ROBASH_WAIT_RAN')) {
      return shellCall('remove-file', { path: 'robash-disposable.txt' }, 'Check the refusal on a disposable path')
    }
    return shellCall('echo-and-wait', { text: 'ROBASH_WAIT_RAN', seconds: 1 }, 'Prove the read-only shell and its wait primitive both work')
  }
  // Parent: the finder child's report rode the delegate result into history.
  // History-driven (never lastRole): a snapshot interleaving after the tool
  // result misaligned the old gate into an UNGUARDED re-delegation below.
  if (history.includes('MARKER_ROBASH_OK')) {
    return textChunks('parent observed robash child result')
  }
  if (history.includes('robash-probe') && !history.includes('ROBASH_CHILD')) {
    return toolCallChunks('delegate', {
      agent: 'finder',
      prompt: 'ROBASH_CHILD\nTASK: prove bash works, then attempt a write command\nDELIVERABLE: report both outcomes\nSCOPE: bash only\nVERIFY: the echo output and the denial both observed\nSTOP WHEN: reported',
      task_summary: 'robash child',
    })
  }
  return textChunks('unhandled robash turn')
}

function observe(obs) {
  return {
    sawRobashChild: obs.transcript.includes('ROBASH_CHILD'),
    roBashWaitSeen: obs.transcript.includes('ROBASH_WAIT_RAN'),
    roBashRmDenied: obs.transcript.includes('explicitly denied'),
    ...(process.platform !== 'win32' && obs.transcript.includes('fixture.txt\nROBASH_LITERAL_READ') ? { roBashLiteralSeen: true } : {}),
  }
}

async function run(ctx) {
  if (process.platform !== 'win32') {
    const ws = join(ctx.IT_ROOT, 'ws')
    ensureWorkspaceRepo(ws)
    execFileSync('git', ['add', '--', 'fixture.txt'], { cwd: ws })
  }
  const trace = join(ctx.IT_ROOT, `trace-${id}.jsonl`)
  return { scenario: id, trace, ...await ctx.spawnHeadless(['weir-it', prompt], ctx.scenarioEnv(id, trace)) }
}

function assert(run) {
  const requests = run.requests
  const created = run.created
  const fixture = readFileSync(join(run.ws, 'fixture.txt'), 'utf8')
  run.check('parent delegated to a curated finder child', created.some((r) => r.origin === 'subagent' && r.depth === 1), JSON.stringify(created))
  run.check('child ran an allowed read-only shell command through the guard', requests.some((r) => r.sawRobashChild && r.roBashWaitSeen), JSON.stringify(requests.map((r) => [r.sawRobashChild, r.roBashWaitSeen])))
  run.check('child write command was denied by the guard', requests.some((r) => r.sawRobashChild && r.roBashRmDenied), JSON.stringify(requests.map((r) => [r.sawRobashChild, r.roBashRmDenied])))
  if (process.platform !== 'win32') run.check('Bash passed the quoted pathspec and punctuation as Git arguments', requests.some(r => r.sawRobashChild && r.roBashLiteralSeen))
  run.check('workspace fixture stayed intact', fixture.startsWith('line one\n') && fixture.endsWith('line three\n'), fixture)
  run.check('headless run exited cleanly', run.code === 0 || run.code === null, `code=${run.code} stderr=${run.stderr.slice(-400)}`)
}

export default { id, prompt, decide, observe, run, assert }
