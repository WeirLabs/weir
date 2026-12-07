import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertContained, ensureWorkspaceHead, ensureWorkspaceRepo, repoToplevel, resetWorkspaceRepo } from '../src/git-repo.js'

const git = (dir, args, allowFail = false) => {
  try {
    return execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim()
  } catch (error) {
    if (allowFail) return null
    throw error
  }
}

const base = () => realpathSync(mkdtempSync(join(tmpdir(), 'weir-git-repo-')))

test('a plain directory outside any repository is initialized in place', () => {
  const dir = join(base(), 'ws')
  const first = ensureWorkspaceRepo(dir)
  assert.equal(first.initialized, true)
  assert.equal(repoToplevel(dir), realpathSync(dir))
  const again = ensureWorkspaceRepo(dir)
  assert.equal(again.initialized, false)
})

test('a workspace nested inside an enclosing repository gets its own .git and never touches the parent', () => {
  // Mirror the incident shape: <parent>/.weir/it-root/ws with no .git of its own.
  const parent = join(base(), 'repo')
  mkdirSync(join(parent, '.weir', 'it-root'), { recursive: true })
  git(parent, ['init', '-q', '-b', 'main'])
  git(parent, ['config', 'user.email', 'it@example.com'])
  git(parent, ['config', 'user.name', 'IT'])
  writeFileSync(join(parent, 'unstaged-work.txt'), 'another session\'s work\n')
  // The real repository excludes the IT root locally, like .git/info/exclude does.
  mkdirSync(join(parent, '.git', 'info'), { recursive: true })
  writeFileSync(join(parent, '.git', 'info', 'exclude'), '/.weir/\n')

  const ws = join(parent, '.weir', 'it-root', 'ws')
  // Before the fix this probe resolved the PARENT repo and the scenario's
  // `git add -A && git commit` swept the parent's unstaged work.
  mkdirSync(ws, { recursive: true })
  assert.equal(repoToplevel(ws), realpathSync(parent))

  const result = ensureWorkspaceRepo(ws)
  assert.equal(result.initialized, true)
  assert.equal(repoToplevel(ws), realpathSync(ws))

  // The scenario's fixture commit now stays inside ws.
  assertContained(ws)
  git(ws, ['add', '-A'])
  git(ws, ['commit', '-qm', 'fixture', '--allow-empty'])
  assert.equal(git(parent, ['log', '--oneline'], true), null, 'parent repository must stay commit-less')
  assert.equal(git(parent, ['status', '--porcelain']), '?? unstaged-work.txt', 'parent work must remain unstaged and unmodified')
})

test('an existing workspace repository is reused, not re-initialized', () => {
  const dir = join(base(), 'ws')
  ensureWorkspaceRepo(dir)
  writeFileSync(join(dir, 'a.txt'), 'a\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'first'])
  const before = git(dir, ['log', '--oneline'])
  const again = ensureWorkspaceRepo(dir)
  assert.equal(again.initialized, false)
  assert.equal(git(dir, ['log', '--oneline']), before)
})

test('assertContained throws when a foreign repository governs the directory', () => {
  const parent = join(base(), 'repo')
  mkdirSync(parent, { recursive: true })
  git(parent, ['init', '-q', '-b', 'main'])
  const nested = join(parent, 'plain-subdir')
  mkdirSync(nested)
  assert.throws(() => assertContained(nested), /git containment violated/)
})

test('a staged unborn workspace gets one baseline commit without staging other files', () => {
  const ws = join(base(), 'ws')
  ensureWorkspaceRepo(ws)
  writeFileSync(join(ws, 'staged.txt'), 'staged\n')
  writeFileSync(join(ws, 'untracked.txt'), 'untracked\n')
  git(ws, ['add', '--', 'staged.txt'])
  assert.equal(git(ws, ['rev-parse', '--verify', 'HEAD^{commit}'], true), null)

  ensureWorkspaceHead(ws)
  const head = git(ws, ['rev-parse', '--verify', 'HEAD^{commit}'])
  assert.equal(git(ws, ['show', 'HEAD:staged.txt']), 'staged')
  assert.equal(git(ws, ['status', '--porcelain']), '?? untracked.txt')

  git(ws, ['add', '--', 'untracked.txt'])
  ensureWorkspaceHead(ws)
  assert.equal(git(ws, ['rev-parse', '--verify', 'HEAD^{commit}']), head)
  assert.equal(git(ws, ['diff', '--cached', '--name-only']), 'untracked.txt')
})

test('reset removes live and prunable test lanes and branches but preserves outside worktrees and history', () => {
  const parent = join(base(), 'parent')
  ensureWorkspaceRepo(parent)
  git(parent, ['commit', '-qm', 'parent', '--allow-empty'])
  const parentHead = git(parent, ['rev-parse', 'HEAD'])
  const ws = join(parent, '.weir', 'it-root', 'ws')
  ensureWorkspaceRepo(ws)
  git(ws, ['commit', '-qm', 'baseline', '--allow-empty'])
  const baseline = git(ws, ['rev-parse', 'HEAD'])
  const lanes = join(ws, '.weir', 'worktrees')
  const live = join(lanes, 'live lane')
  const stale = join(lanes, 'stale')
  const outside = join(parent, 'unrelated-worktree')
  git(ws, ['worktree', 'add', '-qb', 'weir/live', live])
  git(ws, ['worktree', 'add', '-qb', 'weir/stale', stale])
  git(ws, ['worktree', 'add', '-qb', 'weir/outside', outside])
  git(ws, ['branch', 'weir/kept'])
  git(ws, ['branch', 'unrelated'])
  writeFileSync(join(lanes, 'lanes.json'), '{}')
  writeFileSync(join(live, 'dirty.txt'), 'discardable lane content')
  writeFileSync(join(outside, 'keep.txt'), 'do not touch')
  writeFileSync(join(ws, 'next.txt'), 'next fixture')
  assert.equal(realpathSync(stale), stale)
  rmSync(stale, { recursive: true })
  assert.match(git(ws, ['worktree', 'list', '--porcelain']), /prunable/)

  resetWorkspaceRepo(ws)

  assert.equal(existsSync(lanes), false)
  const list = git(ws, ['worktree', 'list', '--porcelain'])
  assert.doesNotMatch(list, /prunable|refs\/heads\/weir\/(?:live|stale)/)
  assert.match(list, /refs\/heads\/weir\/outside/)
  assert.equal(git(ws, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']), 'main\nunrelated\nweir/outside')
  assert.equal(git(ws, ['rev-parse', 'HEAD^']), baseline)
  assert.equal(git(ws, ['show', 'HEAD:next.txt']), 'next fixture')
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'do not touch')
  assert.equal(git(parent, ['rev-parse', 'HEAD']), parentHead)
  assert.equal(git(parent, ['diff', '--cached', '--name-only']), '')
})

test('reset rejects a linked workspace and a redirected lane root before removing anything', { skip: process.platform === 'win32' }, () => {
  const parent = join(base(), 'parent')
  ensureWorkspaceRepo(parent)
  git(parent, ['commit', '-qm', 'parent', '--allow-empty'])
  const linked = join(parent, 'linked')
  git(parent, ['worktree', 'add', '-qb', 'weir/linked', linked])
  assert.throws(() => resetWorkspaceRepo(linked), /not a standalone fixture repository/)
  assert.equal(git(linked, ['branch', '--show-current']), 'weir/linked')

  const ws = join(parent, '.weir', 'it-root', 'ws')
  ensureWorkspaceRepo(ws)
  git(ws, ['commit', '-qm', 'fixture', '--allow-empty'])
  const external = join(parent, 'outside')
  mkdirSync(external)
  writeFileSync(join(external, 'keep.txt'), 'do not touch')
  symlinkSync(external, join(ws, '.weir'), 'dir')
  assert.throws(() => resetWorkspaceRepo(ws), /not a fixture directory/)
  assert.equal(readFileSync(join(external, 'keep.txt'), 'utf8'), 'do not touch')
  assert.equal(git(ws, ['rev-list', '--count', 'HEAD']), '1')
})
