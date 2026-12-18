import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { assertContained } from '../../src/git-repo.js'
import { toolCallChunks, textChunks } from '../../src/mock-kit.js'

export function laneSnapshot(cwd) {
  assertContained(cwd)
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const { lanes: [lane] } = JSON.parse(readFileSync(join(cwd, '.weir/worktrees/lanes.json'), 'utf8'))
  const { id, state, ownerSession, landableTree } = lane
  return { id, state, ownerSession, landableTree, head: git('rev-parse', 'HEAD'),
    parents: git('show', '-s', '--format=%P', 'HEAD').split(' ').filter(Boolean),
    revision: git('rev-parse', `${lane.branch}^{tree}`), writer: git('rev-parse', lane.branch),
    files: git('ls-tree', '--name-only', 'HEAD').split('\n').filter(Boolean) }
}

export function observeApproval(ctx, current, cut, sample) {
  const approvals = []
  ctx.on('user-questions/request', async ({ agent, questions }, next) => {
    if (agent !== current() || questions.length !== 1 || !['merge', 'cleanup'].includes(questions[0].id)) return next()
    const { id, options } = questions[0]
    const selected = [options[0].label]
    sample(id)
    approvals.push({ id, selected, tree: cut().values.timeline.activeTreeId, lane: laneSnapshot(process.cwd()) })
    return { answers: [{ id, selected }] }
  })
  return approvals
}

export function commitChild(turn) {
  const windows = process.platform === 'win32'
  if (turn > 1) return textChunks('STATUS: completed\nREPORT: JOINT_EVIDENCE')
  return toolCallChunks(windows ? 'pwsh' : 'bash', {
    workdir: join(process.cwd(), '.weir', 'worktrees', 'joint-001'),
    description: 'Commit the isolated delivery marker',
    command: windows ? 'Set-Content joint.txt verified; git add joint.txt; git commit -m verified' :
      'echo verified > joint.txt && git add joint.txt && git commit -m verified',
  })
}
