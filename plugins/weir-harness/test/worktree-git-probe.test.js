import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createGit } from '../src/worktree/git.js'
import { createGitRunner } from '../src/worktree/runner.js'
import { createLaneService } from '../src/worktree/lanes.js'
import { createWorktreeTools } from '../src/worktree/tools.js'
import { makeRepo, sh } from './helpers/worktree-fixtures.js'

function lanes(git) {
  return createLaneService({ git, settings: () => ({ enabled: true, root: '.weir/worktrees', maxActive: 4, autoSetup: false }),
    shellRun: null, ask: null, audit() {}, notify() {}, modeOf: () => false })
}

// Drive the production runner, not nodeGitRun: the latter intentionally removes
// ALL GIT_* names and would hide a dangling GIT_CONFIG_COUNT from the Host.
function scrubbedSubprocess(root) {
  return {
    async resolveExecutable() { return 'git' },
    spawn({ argv, cwd, env }) {
      const child = spawn(argv[0], argv.slice(1), { cwd, env: {
        SystemRoot: process.env.SystemRoot, HOME: root, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: dirname(root),
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_VALUE_0: 'fixture-only', ...env,
      } })
      const done = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', exitCode => resolve({ exitCode }))
      })
      return { stdout: child.stdout, stderr: child.stderr, done, terminate: () => child.kill() }
    },
  }
}

async function openAndVerify(fixture, subprocess) {
  const { repo } = fixture
  const cwd = join(repo, 'nested folder')
  mkdirSync(cwd)
  const git = createGit(createGitRunner(subprocess))
  const service = lanes(git)
  const open = createWorktreeTools(service).find(tool => tool.name === 'worktree_open')
  const session = { id: 'probe', header: { cwd } }
  const result = await open.execute({ title: 'Git probe', scope: ['a.txt'] }, { agent: { session } })
  assert.equal(result.state, 'ready')
  const linked = join(repo, '.weir', 'worktrees', result.lane)
  assert.equal(sh(linked, 'branch', '--show-current'), `weir/${result.lane}`)
  const location = await git.repoOf(linked)
  assert.equal(realpathSync.native(location.toplevel), linked)
  assert.equal(realpathSync.native(location.mainRoot), repo)
  assert.equal(realpathSync.native(location.commonDir), join(repo, '.git'))
  assert.deepEqual((await service.view(session)).ownedBySession, [result.lane])
  assert.equal((await git.raw(linked, ['config', '--local', '--get', 'user.name'])).stdout.trim(), 'Test')
  assert.equal(sh(repo, 'status', '--porcelain'), '')
}

test('worktree_open works with count and values left behind by Host environment scrubbing', async t => {
  const fixture = makeRepo()
  t.after(fixture.cleanup)
  const before = process.env.GIT_CONFIG_COUNT
  const subprocess = scrubbedSubprocess(fixture.root)
  await openAndVerify(fixture, subprocess)
  assert.equal(process.env.GIT_CONFIG_COUNT, before)
  const git = createGit(createGitRunner(subprocess))
  assert.equal(await git.repoOf(fixture.root), null)
  const invalid = join(fixture.root, 'dangling')
  mkdirSync(invalid)
  writeFileSync(join(invalid, '.git'), 'gitdir: ../missing\n')
  await assert.rejects(git.repoOf(invalid), { code: 'GIT_FAILED' })
})

const install = process.env.WEIR_WORKTREE_HOST_INSTALL
test('installed Host subprocess opens a lane despite credential scrubbing', { skip: !install }, async t => {
  const fixture = makeRepo()
  t.after(fixture.cleanup)
  const load = name => import(pathToFileURL(join(install, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href)
  const { Context } = await load('cordis')
  const { LocalSubprocessRuntime } = await load('dsh-subprocess-local')
  const ctx = new Context()
  // Only the disposable repository may be touched. Keep this test independent
  // of the caller's Git selectors and of the user's system and global config.
  const previous = Object.entries(process.env).filter(([key]) => /^GIT_/i.test(key))
  for (const [key] of previous) delete process.env[key]
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CEILING_DIRECTORIES: dirname(fixture.root), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'weir.example', GIT_CONFIG_VALUE_0: 'fixture-only' })
  t.after(() => {
    for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
    Object.assign(process.env, Object.fromEntries(previous))
  })
  const fiber = ctx.plugin(LocalSubprocessRuntime)
  try {
    await fiber.inertia
    await openAndVerify(fixture, ctx.get('subprocess'))
    assert.equal(process.env.GIT_CONFIG_COUNT, '1')
    assert.equal(process.env.GIT_CONFIG_KEY_0, 'weir.example')
  } finally { await fiber.dispose() }
})

const ok = stdout => ({ code: 0, stdout, stderr: '' })
const failed = (stderr, code = 128) => ({ code, stderr, stdout: '' })
const version = ok('git version 2.43.0\n')

test('only confirmed absence is NOT_A_REPO; failed discovery is safe, diagnostic and retryable', async t => {
  const { root, repo, cleanup } = makeRepo()
  t.after(cleanup)
  const session = { id: 'probe', header: { cwd: repo } }
  for (const [result, reason] of [
    [failed('error: missing config key GIT_CONFIG_KEY_0\nfatal: unable to parse command-line config'), /config/i],
    [failed('fatal: detected dubious ownership in repository at secret-sample'), /ownership/i],
    [failed('fatal: cannot open secret-sample: Permission denied'), /permission/i],
    [failed('secret-sample', 124), /timed out/i],
    [failed('secret-sample', 127), /launch|executable/i],
    [failed('secret-sample'), /exit 128/i],
    [ok(`${repo}\n`), /invalid|incomplete/i],
  ]) {
    const git = createGit(async argv => argv[1] === '--version' ? version : result)
    const service = lanes(git)
    const view = await service.view(session)
    assert.equal(view.available, false)
    assert.equal(view.error.code, 'GIT_FAILED')
    assert.match(view.error.message, reason)
    assert.doesNotMatch(JSON.stringify(view.error), /secret-sample/)
    await assert.rejects(service.open(session, { title: 'must not open' }), { code: 'GIT_FAILED' })
    await assert.rejects(service.writerBindingOf(session, 'child'), { code: 'GIT_FAILED' })
    assert.equal(existsSync(join(repo, '.weir')), false)
  }
  const outside = lanes(createGit(async argv => argv[1] === '--version' ? version : failed('fatal: not a git repository (or any of the parent directories): .git\n')))
  await assert.rejects(outside.repoFor(root), { code: 'NOT_A_REPO' })
})

test('failed or empty worktree lists never substitute the current checkout for the main root', async t => {
  const { repo, cleanup } = makeRepo()
  t.after(cleanup)
  const location = ok(`${repo}\n${join(repo, '.git')}\n`)
  for (const list of [failed('fixture-private'), ok(''), ok('worktree not-absolute\n')]) {
    const git = createGit(async argv => argv[1] === 'rev-parse' ? location : list)
    await assert.rejects(git.repoOf(repo), { code: 'GIT_FAILED' })
    await assert.rejects(git.worktreeList(repo), { code: 'GIT_FAILED' })
  }
})

test('a failed Git version launch is not a version floor refusal and can be retried', async t => {
  const { repo, cleanup } = makeRepo()
  t.after(cleanup)
  const attempts = [() => { throw new Error('private failure') }, () => failed('private stderr', 127), () => ok('unknown'), () => ok('git version 2.37.0\n'), () => version]
  const service = lanes(createGit(async argv => {
    if (argv[1] === '--version') return attempts.shift()()
    if (argv[1] === 'rev-parse') return ok(`${repo}\n${join(repo, '.git')}\n`)
    return ok(`worktree ${repo}\nHEAD ${'a'.repeat(40)}\nbranch refs/heads/main\n\n`)
  }))
  for (const code of ['GIT_FAILED', 'GIT_FAILED', 'GIT_FAILED', 'GIT_TOO_OLD']) {
    await assert.rejects(service.repoFor(repo), error => error.code === code && !error.message.includes('private'))
  }
  assert.equal((await service.repoFor(repo)).mainRoot, repo)
})

test('only an explicit Git negative result means detached HEAD or an absent branch', async () => {
  const negative = createGit(async () => failed('', 1))
  assert.equal(await negative.currentBranch('/fixture'), null)
  assert.equal(await negative.branchExists('/fixture', 'main'), false)
  const unknown = createGit(async () => failed('error: missing config key GIT_CONFIG_KEY_0'))
  await assert.rejects(unknown.currentBranch('/fixture'), { code: 'GIT_FAILED' })
  await assert.rejects(unknown.branchExists('/fixture', 'main'), { code: 'GIT_FAILED' })
})

test('incomplete Git evidence cannot prove absence or authorize another command', async () => {
  for (const [invoke, output] of [
    [git => git.status('/r'), ok('')],
    [git => git.worktreeList('/r'), ok('worktree /r\nHEAD abc\nbranch refs/heads/main\n\n')],
    [git => git.repoOf('/r'), failed('fatal: not a git repository')],
    [git => git.branchExists('/r', 'main'), failed('', 1)],
    [git => git.tree('/r'), ok('abc')],
    [git => git.raw('/r', ['status']), ok('')],
    [git => git.worktreeRemove('/r', '/r/lane'), ok('')],
    [git => git.mergeNoFf('/r', 'main', 'message'), failed('', 1)],
  ]) {
    for (const fault of [{ truncated: true }, { timedOut: true }, { code: 124 }, { exited: false }]) {
      const calls = []
      const git = createGit(async argv => { calls.push(argv); return { ...output, ...fault } })
      await assert.rejects(invoke(git), { code: 'GIT_FAILED' })
      assert.equal(calls.length, 1)
    }
  }
})

test('empty or incomplete decision records are not negative findings', async () => {
  for (const [invoke, stdout] of [
    [git => git.tree('/r'), ''],
    [git => git.worktreeList('/r'), 'worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /x\n'],
    [git => git.unmergedCount('/r', 'main', 'lane'), ''],
    [git => git.aheadBehind('/r', 'main', 'lane'), '1'],
    [git => git.mergeTreeCheck('/r', 'main', 'lane'), ''],
    [git => git.changedFiles('/r', 'main', 'lane'), 'half'],
  ]) await assert.rejects(invoke(createGit(async () => ok(stdout))), { code: 'GIT_FAILED' })
})

test('diff display byte limit does not split UTF-8 and marks truncation', async () => {
  const git = createGit(async () => ok('计划文档'))
  assert.equal(await git.diff('/r', 'main', 'lane', 5), '计\n… (diff truncated)')
})

test('git status warning about unreadable paths cannot prove clean even with code zero', async () => {
  const git = createGit(async () => ({ ...ok(''), stderr: 'warning: could not open directory private: Permission denied\n' }))
  await assert.rejects(git.status('/r'), { code: 'GIT_FAILED' })
  await assert.rejects(git.dirtyCounts('/r'), { code: 'GIT_FAILED' })
})

test('a signal or cancellation flag overrides a zero exit and never triggers merge abort', async () => {
  for (const flag of [{ signal: 'SIGTERM' }, { aborted: true }, { complete: false }]) {
    const calls = []
    const git = createGit(async argv => { calls.push(argv); return { ...ok(''), ...flag } })
    await assert.rejects(git.mergeNoFf('/r', 'lane', 'message'), { code: 'GIT_FAILED' })
    assert.equal(calls.length, 1)
  }
})

test('a merge launch failure never issues merge --abort without confirmed exit', async () => {
  const calls = []
  const git = createGit(async argv => { calls.push(argv); return failed('could not run', 125) })
  await assert.rejects(git.mergeNoFf('/r', 'lane', 'message'), { code: 'GIT_FAILED' })
  assert.equal(calls.length, 1)
})
