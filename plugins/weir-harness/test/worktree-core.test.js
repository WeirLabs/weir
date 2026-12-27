import { describe, expect, it } from './helpers.js'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { WORKTREE_CODES, WorktreeError } from '../src/worktree/errors.js'
import { DISPATCHABLE, FINISHED, STATES, TRANSITIONS, isActive, nextFor, transition } from '../src/worktree/state.js'
import {
  branchFor, excludeRuleFor, excludeRulesFor, gitAtLeast, inScope, laneIdFor, normalizeRoot, parseGitVersion, parseMergeTree,
  parseRepoConfig, parseStatus, parseWorktreeList, scopesOverlap, setupCommandFor, setupManagerFor, slugify, suggestChecks,
} from '../src/worktree/rules.js'
import { reconcile } from '../src/worktree/reconcile.js'
import { createLedger, emptyLedger, validateLedger } from '../src/worktree/ledger.js'
import { ensureExclude, hasExclude } from '../src/worktree/exclude.js'
import { createGit } from '../src/worktree/git.js'
import { makeRepo, nodeGitRun, sh } from './helpers/worktree-fixtures.js'

const lane = (state, extra = {}) => ({ id: 'a-001', state, path: '/r/.weir/worktrees/a-001', branch: 'weir/a-001', base: { branch: 'main', commit: 'c0' }, history: [], ...extra })

describe('worktree state machine', () => {
  it('every transition names only known states', () => {
    for (const [name, rule] of Object.entries(TRANSITIONS)) {
      for (const from of rule.from) expect(STATES.includes(from), `${name} from ${from}`).toBe(true)
      if (rule.to) expect(STATES.includes(rule.to), `${name} to ${rule.to}`).toBe(true)
      for (const target of rule.targets ?? []) expect(STATES.includes(target)).toBe(true)
    }
  })

  it('legal transitions return a new record with history and do not mutate the input', () => {
    const before = lane('ready')
    const after = transition(before, { type: 'bind', at: 5, patch: { boundChild: 'c1' } })
    expect(after.state).toBe('working')
    expect(after.boundChild).toBe('c1')
    expect(after.history).toEqual([{ from: 'ready', to: 'working', event: 'bind', at: 5, by: 'host' }])
    expect(before.state).toBe('ready')
    expect(before.history).toEqual([])
  })

  it('an illegal transition throws a stable code and carries the lane next step', () => {
    let error
    try {
      transition(lane('working', { boundChild: 'c1' }), { type: 'land', code: WORKTREE_CODES.NOT_LANDABLE })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(WorktreeError)
    expect(error.code).toBe('NOT_LANDABLE')
    expect(error.next.waitFor).toBe('child-settle')
    expect(error.next.hint).toMatch(/c1.*blocked.*supervised_status.*resume_agent.*terminate_agent.*do not poll/)
  })

  it('unknown events and bad checked targets are refused', () => {
    expect(() => transition(lane('ready'), { type: 'teleport' })).toThrow(/ILLEGAL_TRANSITION/)
    expect(() => transition(lane('working'), { type: 'checked', to: 'landed' })).toThrow(/ILLEGAL_TRANSITION/)
    expect(transition(lane('working'), { type: 'checked', to: 'dirty' }).state).toBe('dirty')
  })

  it('a conclusion only survives into states that keep it', () => {
    const landable = transition(lane('working'), { type: 'checked', to: 'landable', patch: { landableTree: 't1' } })
    expect(landable.landableTree).toBe('t1')
    expect(transition(landable, { type: 'ask' }).landableTree).toBe('t1')
    expect(transition(landable, { type: 'invalidate' }).landableTree).toBeNull()
    const revision = transition(landable, { type: 'bind', patch: { boundChild: 'c2' } })
    expect(revision.state).toBe('working')
    expect(revision.landableTree).toBeNull()
    expect(revision.history.at(-1).from).toBe('landable')
    expect(() => transition(transition(landable, { type: 'ask' }), { type: 'bind' })).toThrow(/ILLEGAL_TRANSITION/)
  })

  it('every non-finished state may be abandoned; finished states may not', () => {
    for (const state of STATES) {
      if (FINISHED.includes(state)) expect(() => transition(lane(state), { type: 'abandon' })).toThrow(/ILLEGAL_TRANSITION/)
      else expect(transition(lane(state), { type: 'abandon' }).state).toBe('abandoned')
    }
  })

  it('landing is reachable from landable, declined, conflicted, and awaiting-approval only', () => {
    for (const state of STATES) {
      const legal = ['landable', 'declined', 'conflicted', 'awaiting-approval'].includes(state)
      if (legal) expect(transition(lane(state), { type: 'land' }).state).toBe('landed')
      else expect(() => transition(lane(state), { type: 'land' })).toThrow(/ILLEGAL_TRANSITION/)
    }
  })

  it('isActive and DISPATCHABLE agree with the finished set', () => {
    for (const state of DISPATCHABLE) expect(isActive(lane(state))).toBe(true)
    for (const state of FINISHED) expect(isActive(lane(state))).toBe(false)
  })

  it('nextFor names one action per state', () => {
    const { hint, ...land } = nextFor(lane('landable', { check: { enabled: false } }))
    expect(land).toEqual({ tool: 'worktree_land', args: { lane: 'a-001' } })
    expect(hint).toMatch(/verification did not run.*review.*delegate\(worktree="a-001"\)/)
    expect(nextFor(lane('landable', { check: { enabled: true } })).hint).toContain('configured verification passed')
    expect(nextFor(lane('dirty')).hint).toMatch(/inspect and preserve inherited uncommitted changes/)
    expect(nextFor(lane('preparing')).waitFor).toBe('lane-ready')
    expect(nextFor(lane('checking')).waitFor).toBe('check-complete')
    expect(nextFor(lane('ready')).tool).toBe('delegate')
    expect(nextFor(lane('ready')).args).toEqual({ worktree: 'a-001' })
    expect(nextFor(lane('working')).tool).toBe('worktree_check')
    expect(nextFor(lane('awaiting-approval')).waitFor).toBe('user')
    expect(nextFor(lane('cleaned'))).toBeNull()
  })
})

describe('worktree rules', () => {
  it('derives ids, branches and slugs', () => {
    expect(laneIdFor('Fix login redirect', 1)).toBe('fix-login-redirect-001')
    expect(branchFor('fix-login-redirect-001')).toBe('weir/fix-login-redirect-001')
    expect(slugify('修复登录跳转')).toBe('lane')
    expect(slugify('Café  Über -- Ärger!')).toBe('cafe-uber-arger')
    expect(slugify('x'.repeat(50))).toHaveLength(32)
    expect(slugify('abc-'.repeat(10)).endsWith('-')).toBe(false)
  })

  it('normalizes the lane root and refuses roots outside the repository', () => {
    expect(normalizeRoot('.weir/worktrees/')).toBe('.weir/worktrees')
    expect(normalizeRoot('./lanes\\x')).toBe('lanes/x')
    for (const bad of ['../lanes', '/abs', 'C:/x', '', '.', 'a/../..', '.git/x']) {
      expect(() => normalizeRoot(bad)).toThrow(/ROOT_OUTSIDE_REPO/)
    }
    expect(excludeRuleFor('.weir/worktrees')).toBe('/.weir/worktrees/')
    expect(excludeRulesFor('.weir/worktrees')).toEqual(['/.weir/'])
    expect(excludeRulesFor('lanes')).toEqual(['/.weir/', '/lanes/'])
  })

  it('derives the package manager from lockfiles (resolution lives in pkgmgr)', () => {
    expect(setupManagerFor(['pnpm-lock.yaml', 'package.json'])).toBe('pnpm')
    expect(setupManagerFor(['package-lock.json'])).toBe('npm')
    expect(setupManagerFor(['yarn.lock'])).toBe('yarn')
    expect(setupManagerFor(['bun.lock'])).toBe('bun')
    expect(setupManagerFor(['README.md'])).toBeNull()
    expect(setupCommandFor(['pnpm-lock.yaml'])).toBe('pnpm install --frozen-lockfile')
    expect(setupCommandFor(['package-lock.json'])).toBe('npm ci')
    expect(setupCommandFor(['bun.lockb'])).toBe('bun install --frozen-lockfile')
  })

  it('suggests (never decides) verification commands', () => {
    expect(suggestChecks({ packageJson: { scripts: { test: 'x', lint: 'y', build: 'z' } }, fileNames: ['pnpm-lock.yaml', 'go.mod'] })).toEqual([
      { name: 'lint', run: 'pnpm run lint' },
      { name: 'test', run: 'pnpm run test' },
      { name: 'go-test', run: 'go test ./...' },
    ])
    expect(suggestChecks({ fileNames: [] })).toEqual([])
  })

  it('validates the repository config strictly', () => {
    expect(parseRepoConfig(undefined)).toEqual({ setup: null, check: [] })
    expect(parseRepoConfig({ check: [{ name: 't', run: 'npm test' }] })).toEqual({ setup: null, check: [{ name: 't', run: 'npm test', timeoutSec: 600 }] })
    expect(() => parseRepoConfig({ check: {} })).toThrow(/array/)
    expect(() => parseRepoConfig({ check: [{ name: '', run: 'x' }] })).toThrow(/name/)
    expect(() => parseRepoConfig({ setup: 3 })).toThrow(/setup/)
    expect(() => parseRepoConfig([])).toThrow(/object/)
  })

  it('parses git versions and enforces the 2.38 floor', () => {
    expect(parseGitVersion('git version 2.39.5 (Apple Git-154)')).toEqual([2, 39, 5])
    expect(gitAtLeast([2, 38, 0])).toBe(true)
    expect(gitAtLeast([2, 37, 9])).toBe(false)
    expect(gitAtLeast([3, 0, 0])).toBe(true)
    expect(gitAtLeast(null)).toBe(false)
  })

  it('matches scopes and detects declared reservation overlap', () => {
    expect(inScope('src/a/b/c.js', ['src/**/*.js'])).toBe(true)
    expect(inScope('src/c.js', ['src/**/*.js'])).toBe(true)
    expect(inScope('src/a/c.js', ['src/*.js'])).toBe(false)
    expect(inScope('src/auth/x.js', ['src/auth/**'])).toBe(true)
    expect(inScope('src/billing/x.js', ['src/auth/**'])).toBe(false)
    expect(inScope('src/auth/x.js', ['src/auth'])).toBe(true)
    expect(inScope('anything', [])).toBe(true)
    expect(scopesOverlap(['src/auth/**'], ['src/billing/**'])).toBe(false)
    expect(scopesOverlap(['src/**'], ['src/billing/**'])).toBe(true)
    expect(scopesOverlap(['**/*.md'], ['docs/**'])).toBe(true)
    expect(scopesOverlap(['README.md'], ['README.md'])).toBe(true)
    expect(scopesOverlap([], ['src/**'])).toBe(false)
  })

  it('uses the same normalized path language for membership and exact reservation witnesses', () => {
    const witnesses = [
      ['src/**/test?.js', 'src/test*.js', 'src/test1.js'],
      ['src/**/test?.js', 'src/*/test*.js', 'src/a/test1.js'],
      [' ./src\\auth//./ ', 'src/**/login.js', './src/auth/login.js'],
      ['a/**/b/**/x', 'a/**/q/b/x', 'a/p/q/b/x'],
      ['a/**', 'a', 'a'],
      ['**', '**', 'a'],
      ['test/a*b?.js', 'test/a?*c.js', 'test/abbc.js'],
      ['a/?', 'a/*', 'a/\n'],
    ]
    for (const [left, right, witness] of witnesses) {
      expect(inScope(witness, [left]), `${left} ← ${JSON.stringify(witness)}`).toBe(true)
      expect(inScope(witness, [right]), `${right} ← ${JSON.stringify(witness)}`).toBe(true)
      expect(scopesOverlap([left], [right])).toBe(true)
      expect(scopesOverlap([right], [left])).toBe(true)
    }
    for (const [left, right] of [
      ['plugins/test/store*.test.js', 'plugins/test/client-taste*.test.js'],
      ['plugins/test/store*.test.js', 'plugins/test/client-taste-page.test.js'],
      ['src/*/x?.js', 'src/x?.js'],
      ['a**b/x', 'a/c/b/x'],
      ['*/foo', 'f?o'],
      ['C?/file', '?:/file'], // their only common first segment would be drive-qualified
      ['a/.?/x', 'a/?./x'], // their only common segment would be ".."
      ['a/**/foo', 'a/**/bar'],
    ]) {
      expect(scopesOverlap([left], [right]), `${left} ∩ ${right}`).toBe(false)
      expect(scopesOverlap([right], [left])).toBe(false)
    }
    expect(inScope('a/c/b/x', ['a**b/x'])).toBe(false)
    expect(inScope('src/auth', ['./src\\auth/'])).toBe(true)
    expect(inScope('a/b', ['a/?'])).toBe(true)
    expect(inScope('a/../b', ['**'])).toBe(false)
    expect(inScope('a/b', ['a/*/b'])).toBe(false)
    expect(inScope('write/[x]', ['write/[x]'])).toBe(true)
    expect(inScope('write/x', ['write/[x]'])).toBe(false)
  })

  it('parses git porcelain outputs', () => {
    expect(parseWorktreeList('worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /r/.weir/worktrees/x\nHEAD def\ndetached\n')).toEqual([
      { path: '/r', head: 'abc', branch: 'main', detached: false },
      { path: '/r/.weir/worktrees/x', head: 'def', branch: null, detached: true },
    ])
    expect(parseMergeTree(0, 'abc\n')).toEqual({ clean: true, conflicts: [] })
    expect(parseMergeTree(1, 'abc\nf\ng\n\nAuto-merging f\nCONFLICT (content)\n')).toEqual({ clean: false, conflicts: ['f', 'g'] })
    expect(parseStatus(' M a.txt\nA  b.txt\n?? c.txt\nR  old -> new\n')).toEqual([
      { path: 'a.txt', staged: false, untracked: false },
      { path: 'b.txt', staged: true, untracked: false },
      { path: 'c.txt', staged: false, untracked: true },
      { path: 'new', staged: true, untracked: false },
    ])
  })
})

describe('worktree reconciliation', () => {
  const base = { rootPath: '/r/.weir/worktrees', mainBranch: 'main', trees: new Map() }
  it('marks vanished lanes missing and reports unmanaged worktrees', () => {
    const result = reconcile({
      ...base,
      lanes: [lane('working'), { ...lane('ready'), id: 'b-002', path: '/r/.weir/worktrees/b-002' }, { ...lane('cleaned'), id: 'c-003', path: '/r/.weir/worktrees/c-003' }],
      worktrees: [{ path: '/r' }, { path: '/r/.weir/worktrees/b-002' }, { path: '/r/.weir/worktrees/hand-made' }],
    })
    expect(result.events).toEqual([{ id: 'a-001', type: 'missing', reason: 'missing' }])
    expect(result.unmanaged).toEqual(['/r/.weir/worktrees/hand-made'])
    expect(result.baseMoved.get('b-002')).toBe(false)
  })

  it('invalidates a conclusion whose tree changed and flags a moved base', () => {
    const result = reconcile({
      ...base,
      mainBranch: 'feature',
      trees: new Map([['a-001', 't2']]),
      lanes: [lane('landable', { landableTree: 't1' })],
      worktrees: [{ path: '/r' }, { path: '/r/.weir/worktrees/a-001' }],
    })
    expect(result.events).toEqual([{ id: 'a-001', type: 'invalidate', reason: 'lane content changed after its conclusion' }])
    expect(result.baseMoved.get('a-001')).toBe(true)
  })
})

describe('worktree ledger', () => {
  it('cannot publish across a ledger replacement during a locked callback', async t => {
    const { root, cleanup } = makeRepo()
    t.after(cleanup)
    const { renameSync } = await import('node:fs')
    const ledger = createLedger(join(root, 'lanes'))
    await ledger.replace(emptyLedger)
    const other = JSON.stringify({ ...emptyLedger(), seq: 19 })
    await assert.rejects(ledger.update(current => {
      writeFileSync(ledger.file + '.other', other)
      renameSync(ledger.file + '.other', ledger.file)
      return { ledger: { ...current, seq: 1 } }
    }))
    assert.equal(readFileSync(ledger.file, 'utf8'), other)
  })
  it('reads an empty ledger, updates atomically, and keeps the file valid', async () => {
    const { root, cleanup } = makeRepo()
    try {
      const ledger = createLedger(join(root, 'lanes'))
      expect((await ledger.read())).toEqual(emptyLedger())
      await ledger.update((value) => ({ ledger: { ...value, seq: 1, lanes: [lane('ready')] } }))
      expect((await ledger.read()).lanes.map((entry) => entry.id)).toEqual(['a-001'])
      expect(existsSync(join(root, 'lanes', '.lock'))).toBe(false)
    } finally {
      cleanup()
    }
  })

  it('reads a pre-watch ledger (no watches field) as empty and round-trips the field', async () => {
    const { root, cleanup } = makeRepo()
    try {
      const ledger = createLedger(join(root, 'lanes'))
      await ledger.update(() => ({})) // create the lane-root directory
      // A ledger written by an older plugin version has no top-level watches.
      writeFileSync(ledger.file, JSON.stringify({ schemaVersion: 1, seq: 1, lanes: [lane('ready')] }) + '\n')
      const read = (await ledger.read())
      expect(read.watches).toEqual([])
      // The next write carries the (still empty) array along — no schemaVersion bump.
      await ledger.update((value) => ({ ledger: { ...value, seq: 2 } }))
      expect(JSON.parse(readFileSync(ledger.file, 'utf8')).watches).toEqual([])
      expect(read.schemaVersion).toBe(1)
    } finally {
      cleanup()
    }
  })

  it('validates watch entry shape: malformed entries are corruption, not repair', async () => {
    const { root, cleanup } = makeRepo()
    try {
      const valid = { id: 'w1', laneId: 'a-001', sessionId: 's1', states: ['landable'], createdAt: 1, expiresAt: 2 }
      expect(validateLedger({ schemaVersion: 1, seq: 0, lanes: [], watches: [valid] })).toBe(null)
      expect(validateLedger({ schemaVersion: 1, seq: 0, lanes: [], watches: { not: 'array' } })).toMatch(/watches must be an array/)
      expect(validateLedger({ schemaVersion: 1, seq: 0, lanes: [], watches: [{ ...valid, id: '' }] })).toMatch(/no id/)
      expect(validateLedger({ schemaVersion: 1, seq: 0, lanes: [], watches: [{ ...valid, laneId: 7 }] })).toMatch(/no laneId/)
      expect(validateLedger({ schemaVersion: 1, seq: 0, lanes: [], watches: [{ ...valid, sessionId: null }] })).toMatch(/no sessionId/)
      expect(validateLedger({ schemaVersion: 1, seq: 0, lanes: [], watches: [{ ...valid, states: [] }] })).toMatch(/invalid states/)
      expect(validateLedger({ schemaVersion: 1, seq: 0, lanes: [], watches: [{ ...valid, states: ['landable', 3] }] })).toMatch(/invalid states/)
      expect(validateLedger({ schemaVersion: 1, seq: 0, lanes: [], watches: [{ ...valid, expiresAt: 'soon' }] })).toMatch(/createdAt\/expiresAt/)
      const ledger = createLedger(join(root, 'lanes'))
      await ledger.update(() => ({}))
      writeFileSync(ledger.file, JSON.stringify({ schemaVersion: 1, seq: 0, lanes: [], watches: [{ bogus: true }] }) + '\n')
      await assert.rejects(ledger.read(), /LEDGER_CORRUPT/)
    } finally {
      cleanup()
    }
  })

  it('a throwing mutation leaves the file byte-identical and releases the lock', async () => {
    const { root, cleanup } = makeRepo()
    try {
      const ledger = createLedger(join(root, 'lanes'))
      await ledger.update((value) => ({ ledger: { ...value, lanes: [lane('ready')] } }))
      const before = readFileSync(ledger.file, 'utf8')
      await ledger.update(() => {
        throw new Error('boom')
      }).catch(() => {})
      expect(readFileSync(ledger.file, 'utf8')).toBe(before)
      expect(existsSync(join(root, 'lanes', '.lock'))).toBe(false)
    } finally {
      cleanup()
    }
  })

  it('serializes concurrent writers without losing updates', async () => {
    const { root, cleanup } = makeRepo()
    try {
      const one = createLedger(join(root, 'lanes'), { pid: 1 })
      const two = createLedger(join(root, 'lanes'), { pid: 2 })
      const add = (ledger, id) => ledger.update((value) => ({ ledger: { ...value, seq: value.seq + 1, lanes: [...value.lanes, { ...lane('ready'), id }] } }))
      await Promise.all([add(one, 'x-001'), add(two, 'y-002'), add(one, 'z-003'), add(two, 'w-004')])
      const final = await one.read()
      expect(final.seq).toBe(4)
      expect(final.lanes.map((entry) => entry.id).sort()).toEqual(['w-004', 'x-001', 'y-002', 'z-003'])
    } finally {
      cleanup()
    }
  })

  it('steals a stale lock left by a crashed writer', async () => {
    const { root, cleanup } = makeRepo()
    try {
      const dir = join(root, 'lanes')
      const ledger = createLedger(dir)
      await ledger.update(() => ({}))
      writeFileSync(join(dir, '.lock'), '{"pid":2147483647}')
      const old = (Date.now() - 60_000) / 1000
      utimesSync(join(dir, '.lock'), old, old)
      await ledger.update((value) => ({ ledger: { ...value, seq: 7 } }))
      expect((await ledger.read()).seq).toBe(7)
    } finally {
      cleanup()
    }
  })

  it('fails closed on corruption, keeps one backup, and never rebuilds silently', async () => {
    const { root, cleanup } = makeRepo()
    try {
      const dir = join(root, 'lanes')
      const ledger = createLedger(dir)
      await ledger.update(() => ({}))
      writeFileSync(ledger.file, '{ not json')
      await assert.rejects(ledger.read(), /LEDGER_CORRUPT/)
      await assert.rejects(ledger.read(), /LEDGER_CORRUPT/)
      await ledger.update(() => ({ ledger: emptyLedger() })).catch((error) => expect(error.code).toBe('LEDGER_CORRUPT'))
      expect(readFileSync(ledger.file, 'utf8')).toBe('{ not json')
      const { readdirSync } = await import('node:fs')
      expect(readdirSync(dir).filter((name) => name.includes('.corrupt-'))).toHaveLength(1)
      expect(validateLedger({ schemaVersion: 1, seq: 0, lanes: [{ id: 'x', state: 'bogus', path: 'p', branch: 'b' }] })).toMatch(/unknown state/)
    } finally {
      cleanup()
    }
  })

  it('leaves corrupt ledger bytes alone if the locked rebuild producer fails', async () => {
    const { root, cleanup } = makeRepo()
    try {
      const ledger = createLedger(join(root, 'lanes'))
      await ledger.update(() => ({}))
      const corrupt = '{ not json'
      writeFileSync(ledger.file, corrupt)
      const failure = new Error('could not enumerate worktrees')
      const lockFile = join(ledger.directory, '.lock')
      await assert.rejects(ledger.replace(async () => {
        expect(existsSync(lockFile)).toBe(true)
        throw failure
      }), (error) => error === failure)
      expect(readFileSync(ledger.file, 'utf8')).toBe(corrupt)
      expect(existsSync(lockFile)).toBe(false)
      await ledger.replace(async () => ({ schemaVersion: 1, seq: 1, lanes: [lane('working')] }))
      expect((await ledger.read())).toEqual({ schemaVersion: 1, seq: 1, lanes: [lane('working')], watches: [] })
    } finally {
      cleanup()
    }
  })
})

describe('worktree local exclude (real git)', () => {
  it('ignores the whole .weir scratch directory in the common exclude, idempotently, without touching .gitignore', async () => {
    const { repo, cleanup } = makeRepo()
    try {
      const commonDir = join(repo, '.git')
      expect((await ensureExclude(commonDir, '.weir/worktrees'))).toEqual({ file: join(commonDir, 'info', 'exclude'), written: true })
      expect((await ensureExclude(commonDir, '.weir/worktrees')).written).toBe(false)
      const text = readFileSync(join(commonDir, 'info', 'exclude'), 'utf8')
      expect(text.split('\n').filter((line) => line === '/.weir/')).toHaveLength(1)
      expect(text).toContain('# weir-harness: runtime scratch and worktree lanes (local only)')
      // audit / Edit Lock scratch written at the repository root is ignored too
      mkdirSync(join(repo, '.weir'), { recursive: true })
      writeFileSync(join(repo, '.weir', 'audit.jsonl'), '{}\n')
      expect((await hasExclude(commonDir, '.weir/worktrees'))).toBe(true)
      sh(repo, 'worktree', 'add', '-q', '-b', 'weir/t-001', '.weir/worktrees/t-001')
      expect(sh(repo, 'status', '--porcelain')).toBe('')
      expect(existsSync(join(repo, '.gitignore'))).toBe(false)
    } finally {
      cleanup()
    }
  })
})

describe('worktree git wrapper', () => {
  it('never forces worktree removal silently: --force only on an explicit force: true (对拍 argv)', async () => {
    const calls = []
    const git = createGit(async (argv) => {
      calls.push(argv.join(' '))
      return { code: 0, stdout: '', stderr: '' }
    })
    await git.worktreeRemove('/r', '/r/x')
    await git.worktreeRemove('/r', '/r/y', {})
    await git.worktreeRemove('/r', '/r/z', { force: false })
    await git.worktreeRemove('/r', '/r/w', { force: true })
    await git.branchDelete('/r', 'weir/x')
    await git.branchDelete('/r', 'weir/y', { force: true })
    expect(calls).toContain('git worktree remove /r/x')
    expect(calls).toContain('git worktree remove /r/y')
    expect(calls).toContain('git worktree remove /r/z')
    expect(calls).toContain('git worktree remove --force /r/w')
    expect(calls.filter((call) => call.includes('--force'))).toEqual(['git worktree remove --force /r/w'])
    expect(calls).toContain('git branch -d weir/x')
    expect(calls).toContain('git branch -D weir/y')
  })

  it('adds the lane-root rule only when the root lies outside .weir, and keeps a legacy rule', async () => {
    const { repo, cleanup } = makeRepo()
    try {
      const commonDir = join(repo, '.git')
      mkdirSync(join(commonDir, 'info'), { recursive: true })
      writeFileSync(join(commonDir, 'info', 'exclude'), '# weir-harness: git-worktree lanes (local only)\n/.weir/worktrees/\n')
      expect((await ensureExclude(commonDir, '.weir/worktrees')).written).toBe(true)
      expect((await ensureExclude(commonDir, 'lanes')).written).toBe(true)
      const lines = readFileSync(join(commonDir, 'info', 'exclude'), 'utf8').split('\n')
      expect(lines.filter((line) => line === '/.weir/')).toHaveLength(1)
      expect(lines.filter((line) => line === '/lanes/')).toHaveLength(1)
      expect((await hasExclude(commonDir, 'lanes'))).toBe(true)
    } finally {
      cleanup()
    }
  })

  it('reports a blocked removal as REMOVE_BLOCKED', async () => {
    const git = createGit(async () => ({ code: 128, stdout: '', stderr: 'contains modified or untracked files' }))
    await git.worktreeRemove('/r', '/r/x').then(
      () => expect('resolved').toBe('rejected'),
      (error) => expect(error.code).toBe('REMOVE_BLOCKED'),
    )
  })

  it('dirtyCounts counts modified vs untracked entries and never counts ignored files (real git)', async () => {
    const { repo, cleanup } = makeRepo()
    try {
      const git = createGit(nodeGitRun)
      expect(await git.dirtyCounts(repo)).toEqual({ modified: 0, untracked: 0 })
      writeFileSync(join(repo, 'a.txt'), 'changed\n') // tracked, modified
      writeFileSync(join(repo, 'new.txt'), 'new\n') // untracked
      // ignored via .git/info/exclude: never listed by the probe, never counted
      writeFileSync(join(repo, '.git', 'info', 'exclude'), 'ignored.txt\n')
      writeFileSync(join(repo, 'ignored.txt'), 'ignored\n')
      expect(await git.dirtyCounts(repo)).toEqual({ modified: 1, untracked: 1 })
      sh(repo, 'add', 'new.txt')
      expect(await git.dirtyCounts(repo)).toEqual({ modified: 2, untracked: 0 })
    } finally {
      cleanup()
    }
  })

  it('dirtyCounts rejects missing directories, non-zero exits and malformed output', async () => {
    const failing = createGit(async () => ({ code: 1, stdout: '', stderr: 'not a git repo' }))
    await assert.rejects(failing.dirtyCounts('/r/x'), { code: 'GIT_FAILED' })
    const malformed = createGit(async () => ({ code: 0, stdout: 'garbage line\n', stderr: '' }))
    await assert.rejects(malformed.dirtyCounts('/r/x'), { code: 'GIT_FAILED' })
    const counts = createGit(async () => ({ code: 0, stdout: ' M a.txt\n?? b.txt\n', stderr: '' }))
    expect(await counts.dirtyCounts('/r/x')).toEqual({ modified: 1, untracked: 1 })
    // a real missing directory: the probe also rejects a runner failure
    const { repo, cleanup } = makeRepo()
    try {
      await assert.rejects(createGit(nodeGitRun).dirtyCounts(join(repo, 'no-such-dir')), { code: 'GIT_FAILED' })
    } finally {
      cleanup()
    }
  })

  it('drives a real repository: add, inspect, precheck, merge, remove', async () => {
    const { repo, cleanup } = makeRepo()
    try {
      const git = createGit(nodeGitRun)
      const version = await git.version(repo)
      expect(git.supported(version)).toBe(true)
      const info = await git.repoOf(repo)
      // The git wrapper reports Git's own (forward-slash) spelling; consumers
      // canonicalize (lanes.js realpathSync.native).
      expect(realpathSync.native(info.mainRoot)).toBe(repo)
      expect(await git.currentBranch(repo)).toBe('main')
      const path = join(repo, '.weir', 'worktrees', 'x-001')
      await ensureExclude(info.commonDir, '.weir/worktrees')
      await git.worktreeAdd(repo, path, 'weir/x-001', 'main')
      expect(await git.branchExists(repo, 'weir/x-001')).toBe(true)
      writeFileSync(join(path, 'b.txt'), 'b\n')
      expect((await git.status(path)).map((entry) => entry.path)).toEqual(['b.txt'])
      sh(path, 'add', '.')
      sh(path, 'commit', '-qm', 'lane work')
      expect(await git.aheadBehind(repo, 'main', 'weir/x-001')).toEqual({ ahead: 1, behind: 0 })
      expect(await git.diffStat(repo, 'main', 'weir/x-001')).toEqual({ files: 1, added: 1, removed: 0 })
      expect((await git.commits(repo, 'main', 'weir/x-001'))[0].subject).toBe('lane work')
      expect(await git.mergeTreeCheck(repo, 'main', 'weir/x-001')).toEqual({ clean: true, conflicts: [] })
      const merged = await git.mergeNoFf(repo, 'weir/x-001', 'merge(lane): X (x-001)')
      expect(merged.ok).toBe(true)
      expect(sh(repo, 'log', '-1', '--format=%s')).toBe('merge(lane): X (x-001)')
      expect(sh(repo, 'rev-list', '--count', '--merges', 'HEAD')).toBe('1')
      await git.worktreeRemove(repo, path)
      await git.branchDelete(repo, 'weir/x-001')
      expect(await git.branchExists(repo, 'weir/x-001')).toBe(false)
    } finally {
      cleanup()
    }
  })

  it('reports conflicts without touching the main worktree', async () => {
    const { repo, cleanup } = makeRepo()
    try {
      const git = createGit(nodeGitRun)
      const path = join(repo, '.weir', 'worktrees', 'c-001')
      await git.worktreeAdd(repo, path, 'weir/c-001', 'main')
      writeFileSync(join(path, 'a.txt'), 'lane\n')
      sh(path, 'commit', '-qam', 'lane')
      writeFileSync(join(repo, 'a.txt'), 'main\n')
      sh(repo, 'commit', '-qam', 'main')
      const head = sh(repo, 'rev-parse', 'HEAD')
      expect(await git.mergeTreeCheck(repo, 'main', 'weir/c-001')).toEqual({ clean: false, conflicts: ['a.txt'] })
      const merged = await git.mergeNoFf(repo, 'weir/c-001', 'm')
      expect(merged.ok).toBe(false)
      expect(sh(repo, 'rev-parse', 'HEAD')).toBe(head)
      expect(sh(repo, 'status', '--porcelain', '--untracked-files=no')).toBe('')
    } finally {
      cleanup()
    }
  })
})


it('never appends exclude rules through a redirected info directory', async t => {
  const { root, cleanup } = makeRepo()
  t.after(cleanup)
  const { symlinkSync } = await import('node:fs')
  const common = join(root, 'common')
  mkdirSync(common)
  symlinkSync(root, join(common, 'info'), 'junction')
  await assert.rejects(async () => ensureExclude(common, '.weir/worktrees'))
  assert.equal(existsSync(join(root, 'exclude')), false)
})
