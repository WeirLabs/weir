import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createGit } from '../src/worktree/git.js'
import { createLaneService } from '../src/worktree/lanes.js'
import { makeRepo, nodeGitRun, sh } from './helpers/worktree-fixtures.js'

async function fixture(t, run = nodeGitRun) {
  const { repo, root, cleanup } = makeRepo()
  t.after(cleanup)
  const session = { id: 'owner', header: { cwd: repo } }, agent = { session }
  const settings = { enabled: true, root: '.weir/worktrees', maxActive: 4, autoSetup: false }
  const policy = { approve: 'auto-clean', mode: false }
  const lanes = createLaneService({ git: createGit(run), settings: () => settings,
    approveModeOf: () => policy.approve, modeOf: () => policy.mode,
    ask: async (...args) => policy.ask(...args), notify() {}, audit() {} })
  t.after(() => lanes.close())
  const { lane, path } = await lanes.open(session, { title: 'Verify cleanup' })
  const scratch = join(path, '.weir'), archive = join(repo, '.weir', 'lanes', lane)
  mkdirSync(scratch)
  writeFileSync(join(scratch, 'note'), 'preserve me')
  return { repo, root, lanes, agent, session, lane, path, scratch, archive, policy, settings }
}

const destructive = argv => argv[1] === 'branch' || argv[1] === 'worktree' && ['remove', 'prune'].includes(argv[2])

test('abandon cannot remove a lane when scratch cannot be completely and safely archived', async t => {
  for (const fault of ['ancestor', 'source link', 'destination link', 'fifo', 'depth', 'bytes']) {
    if (process.platform === 'win32' && !['depth', 'bytes'].includes(fault)) continue
    await t.test(fault, async t => {
      const attempts = []
      const { lanes, agent, lane, scratch, archive, repo, root } = await fixture(t, (argv, opts) => {
        if (!destructive(argv)) return nodeGitRun(argv, opts)
        attempts.push(argv)
        return { code: 0, stdout: '', stderr: '' }
      })
      const outside = join(root, 'outside')
      mkdirSync(outside)
      if (fault === 'ancestor') symlinkSync(outside, join(repo, '.weir', 'lanes'))
      if (fault === 'source link') symlinkSync(outside, join(scratch, 'unsafe'))
      if (fault === 'destination link') {
        mkdirSync(archive, { recursive: true })
        symlinkSync(join(outside, 'note'), join(archive, 'note'))
      }
      if (fault === 'fifo') execFileSync('mkfifo', [join(scratch, 'pipe')])
      if (fault === 'depth') mkdirSync(join(scratch, 'x/'.repeat(40)), { recursive: true })
      if (fault === 'bytes') writeFileSync(join(scratch, 'large'), Buffer.alloc(9 * 1024 * 1024))
      const failure = await lanes.abandon(agent, lane).catch(error => error)
      assert.deepEqual(attempts, [])
      assert.match(failure.message, /scratch/i)
      assert.equal(readFileSync(join(scratch, 'note'), 'utf8'), 'preserve me')
      assert.deepEqual([existsSync(join(outside, 'note')), existsSync(join(outside, lane))], [false, false])
    })
  }
})
