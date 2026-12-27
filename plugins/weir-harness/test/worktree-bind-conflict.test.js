import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import subprocess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createGit } from '../src/worktree/git.js'
import { createLaneService } from '../src/worktree/lanes.js'
import { makeRepo, nodeGitRun, sh } from './helpers/worktree-fixtures.js'

// Install before the first pooled helper starts in this test process.
const spawn = subprocess.spawn
subprocess.spawn = (exe, args, options) => {
  if (exe === process.execPath && /[/\\]worktree[/\\]io-entry\.js$/.test(args[0])) {
    args = ['--import', new URL('./fixtures/worktree-bind-barrier.js', import.meta.url).href, ...args]
  }
  return spawn(exe, args, options)
}
syncBuiltinESMExports()
after(() => { subprocess.spawn = spawn; syncBuiltinESMExports() })

const service = () => createLaneService({
  git: createGit(nodeGitRun), shellRun: null, audit() {}, notify() {}, modeOf: () => false,
  settings: () => ({ enabled: true, root: '.weir/worktrees', maxActive: 4, autoSetup: true }),
  ask: async (_, [card]) => ({ answers: [{ id: card.id, selected: [card.options[2].label] }] }),
})

for (const [publication, refusal] of [
  ['abandon and rebuild', 'UNKNOWN_LANE'],
  ['abandon', 'LANE_NOT_DISPATCHABLE'],
  ['unrelated change', 'CONFLICT'],
]) test(`writer crossing ${publication} publication is refused with ${refusal}`, async () => {
  const { repo, cleanup } = makeRepo()
  const owner = service(), rival = service()
  const session = { id: 'owner', header: { cwd: repo } }
  const root = join(repo, '.weir', 'worktrees')
  let attempt
  try {
    const target = await owner.open(session, { title: 'Target' })
    const other = await owner.open(session, { title: 'Neighbour' })
    const head = sh(other.path, 'rev-parse', 'HEAD')
    writeFileSync(join(root, 'armed'), '')
    attempt = rival.prepareBind({ ...session, id: 'rival' }, target.lane, { readOnly: false })
      .then(() => 'admitted', error => error.code)
    const until = performance.now() + 5000
    while (!existsSync(join(root, 'paused'))) {
      assert.ok(performance.now() < until, 'writer never reached ledger lstat')
      await wait(10)
    }
    if (publication === 'unrelated change') {
      await owner.open(session, { title: 'Third' })
    } else {
      assert.equal((await owner.abandon({ session }, target.lane)).state, 'abandoned')
      if (publication === 'abandon and rebuild') {
        assert.deepEqual((await owner.reconcile(session, { rebuild: true })).rebuilt, [other.lane])
      }
    }
    const published = readFileSync(join(root, 'lanes.json'))
    writeFileSync(join(root, 'resume'), '')
    assert.equal(await attempt, refusal)
    assert.deepEqual(readFileSync(join(root, 'lanes.json')), published)
    assert.equal(existsSync(target.path), publication === 'unrelated change')
    assert.equal(sh(repo, 'branch', '--format=%(refname:short)', '--list', target.branch), publication === 'unrelated change' ? target.branch : '')
    assert.equal(sh(other.path, 'rev-parse', 'HEAD'), head)
  } finally {
    if (attempt) writeFileSync(join(root, 'resume'), '')
    await attempt
    cleanup()
  }
})
