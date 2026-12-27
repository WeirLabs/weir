import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { apply } from '../src/worktree/index.js'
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

const record = async h => (await (await h.lanes.repoFor(h.repo)).ledger.read()).lanes.find(row => row.id === h.lane)

test('a superseded abandonment decision cannot archive, release a binding or remove anything', async t => {
  for (const change of ['abort', 'approval', 'mode', 'disabled', 'reclaim', 'instance']) {
    await t.test(change, async t => {
      const controller = new AbortController()
      const h = await fixture(t)
      const { agent, lanes, session, policy, lane, settings } = h
      policy.approve = 'manual'
      if (change === 'reclaim') await (await lanes.prepareBind(session, lane, { readOnly: false })).commit('held')
      let asked = 0
      policy.ask = (_, [question]) => {
        asked++
        if (change === 'approval') policy.approve = 'auto-clean'
        if (change === 'mode') policy.mode = true
        if (change === 'disabled') settings.enabled = false
        if (change === 'instance') agent.session = { ...session }
        if (change === 'abort' || change === 'reclaim') controller.abort()
        return { answers: [{ id: question.id, selected: [question.options.at(-2).label] }] }
      }
      const result = await lanes.abandon(agent, lane, { signal: controller.signal }).catch(error => error)
      settings.enabled = true
      assert.equal(asked, 1)
      assert.equal(existsSync(h.archive), false)
      assert.equal(existsSync(h.path), true)
      assert.ok(result instanceof Error || /not abandoned/.test(result.summary))
      const current = await record(h)
      assert.equal(current.state, change === 'reclaim' ? 'working' : 'ready')
      if (change === 'reclaim') assert.equal(current.boundChild, 'held')
    })
  }
})

test('revocation after worktree removal preserves that receipt and stops subsequent Git effects', async t => {
  for (const change of ['abort', 'approval', 'mode', 'disabled']) await t.test(change, async t => {
    const controller = new AbortController(), actions = []
    const h = await fixture(t, async (argv, opts) => {
      const value = await nodeGitRun(argv, opts)
      if (destructive(argv)) actions.push(argv.slice(1, 3))
      if (argv[2] === 'remove') {
        if (change === 'approval') h.policy.approve = 'auto-keep'
        if (change === 'mode') h.policy.mode = true
        if (change === 'disabled') h.settings.enabled = false
        if (change === 'abort') controller.abort()
      }
      return value
    })
    const result = await h.lanes.abandon(h.agent, h.lane, { signal: controller.signal }).catch(error => error)
    h.settings.enabled = true
    assert.deepEqual(actions, [['worktree', 'remove']])
    assert.ok(result instanceof Error)
    assert.equal(existsSync(h.path), false)
    assert.equal((await record(h)).cleanup.mode, 'worktree')
    assert.equal(sh(h.repo, 'branch', '--list', `weir/${h.lane}`), `weir/${h.lane}`)
  })
})

test('land keeps its merge receipt but never reuses revoked approval for cleanup', async t => {
  for (const stage of ['merge', 'diff', 'remove']) await t.test(stage, async t => {
    let revoked = false
    const h = await fixture(t, async (argv, opts) => {
      const result = await nodeGitRun(argv, opts)
      if (stage === 'merge' && argv[1] === 'merge' || stage === 'diff' && argv.includes('--no-color') || stage === 'remove' && argv[2] === 'remove') {
        revoked = true
        h.policy.approve = 'manual'
      }
      return result
    })
    writeFileSync(join(h.path, 'a.txt'), 'reviewed')
    sh(h.path, 'commit', '-qam', 'reviewed')
    await h.lanes.check(h.session, h.lane)
    const result = await h.lanes.land(h.agent, h.lane)
    assert.ok(revoked)
    assert.equal(result.merge.commit, sh(h.repo, 'rev-parse', 'HEAD'))
    assert.ok(result.cleanup.error)
    const stored = await record(h)
    assert.equal(stored.land.commit, result.merge.commit)
    assert.equal(existsSync(h.path), stage !== 'remove')
    assert.equal(existsSync(h.archive), stage === 'remove')
    if (stage === 'remove') assert.equal(stored.cleanup.mode, 'worktree')
    assert.equal(sh(h.repo, 'rev-parse', `refs/heads/weir/${h.lane}`), sh(h.repo, 'rev-parse', 'HEAD^2'))
  })
})

test('mounted tool and command reject expired authority during final Git preparation', async t => {
  for (const fault of ['projection', 'agent', 'settings', 'stopped', 'normal']) await t.test(fault, async t => {
    const h = await fixture(t), actions = []
    const tools = {}, agent = { id: h.session.id, session: h.session }
    let command, active = agent, cut = false, stopped = false
    const services = {
      agents: { get: () => active }, commands: { register(def) { command = def } },
      weirSettings: { get: () => ({ enabled: true, autoApprove: 'auto-clean' }) },
      sessionProjections: { getProjections: () => ({ values: { weirWorktree: { mode: false, approve: null } },
        meta: { weirWorktree: { registered: !stopped } } }) },
    }
    const ctx = { get: name => services[name], emit() {}, tools: { register(def) { tools[def.name] = def } },
      systemPrompt: { section() {}, variable() {} }, subprocess: {
        async resolveExecutable() {
          if (existsSync(h.archive) && !cut) {
            cut = true
            if (fault === 'projection') services.sessionProjections = { ...services.sessionProjections }
            if (fault === 'settings') services.weirSettings = { ...services.weirSettings }
            if (fault === 'agent') active = { ...agent }
            if (fault === 'stopped') stopped = true
          }
          return '/mock/git'
        },
        spawn({ argv, cwd }) {
          const stdout = new PassThrough(), stderr = new PassThrough()
          const args = ['git', ...argv.slice(3)]
          if (destructive(args)) actions.push(args[1])
          const done = nodeGitRun(args, { cwd }).then(value => {
            stdout.end(value.stdout); stderr.end(value.stderr)
            return { exitCode: value.code }
          })
          return { stdout, stderr, done }
        },
      } }
    t.after(apply(ctx))
    const result = ['projection', 'agent', 'normal'].includes(fault)
      ? await tools.worktree_abandon.execute({ lane: h.lane }, { agent }).catch(error => error)
      : await command.handler({ agent, rawInput: `abandon ${h.lane} all` }).catch(error => error)
    assert.ok(cut, String(result))
    assert.deepEqual(actions, fault === 'normal' ? ['worktree', 'branch'] : [])
    assert.equal(existsSync(h.path), fault !== 'normal')
    assert.equal((await record(h)).state, fault === 'normal' ? 'abandoned' : 'ready')
  })
})
