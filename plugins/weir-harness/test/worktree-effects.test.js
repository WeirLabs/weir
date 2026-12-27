import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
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

for (const action of ['auto-clean', 'explicit cleanup', 'abandon']) {
  test(`${action} preserves online and offline unmanaged worktrees`, async t => {
    const blocked = []
    let target
    const h = await fixture(t, (argv, opts) => {
      if (!destructive(argv)) return nodeGitRun(argv, opts)
      const [, command, verb, arg] = argv
      if (target && opts.cwd === target.repo && argv.length === 4 && realpathSync.native(opts.cwd) === target.repo) {
        if (command === 'worktree' && verb === 'remove' && arg === target.path && realpathSync.native(arg) === arg) {
          return nodeGitRun(argv, opts)
        }
        if (command === 'branch' && verb === '-d' && arg === `weir/${target.lane}`) return nodeGitRun(argv, opts)
      }
      blocked.push(argv)
      return { code: 1, stdout: '', stderr: 'outside authorized cleanup' }
    })
    const { root, repo, path, lane, lanes, agent, session } = h
    const trees = join(root, 'repo', '.weir', 'worktrees')
    assert.equal(path, join(trees, lane))
    assert.equal(realpathSync.native(path), path)
    const online = join(trees, 'online'), offline = join(trees, 'offline'), parked = join(root, 'parked')
    const original = sh(repo, 'rev-parse', 'HEAD')
    for (const name of ['online', 'offline']) {
      sh(repo, 'worktree', 'add', '-q', '-b', name, join(trees, name))
      writeFileSync(join(trees, name, 'a.txt'), name)
    }
    assert.equal(realpathSync.native(offline), offline)
    assert.equal(realpathSync.native(root), root)
    assert.equal(lstatSync(parked, { throwIfNoEntry: false }), undefined)
    renameSync(offline, parked)
    const risk = await nodeGitRun(['git', 'worktree', 'prune', '--dry-run', '--verbose'], { cwd: repo })
    assert.equal(risk.code, 0)
    assert.match(risk.stdout + risk.stderr, /offline/)
    const registrations = () => sh(repo, 'worktree', 'list', '--porcelain').split('\n\n')
    const unrelated = registrations().filter(row => /branch refs\/heads\/(online|offline)\n?/.test(row))
    assert.equal(unrelated.length, 2)

    target = h
    try {
      if (action === 'abandon') await lanes.abandon(agent, lane)
      else {
        if (action === 'explicit cleanup') h.policy.approve = 'manual'
        writeFileSync(join(path, 'a.txt'), 'reviewed')
        sh(path, 'commit', '-qam', 'reviewed')
        await lanes.check(session, lane)
        const result = await lanes.land(agent, lane, { userApproved: action === 'explicit cleanup' })
        assert.equal(result.merge.commit, sh(repo, 'rev-parse', 'HEAD'))
        if (action === 'explicit cleanup') {
          assert.ok(existsSync(path))
          await lanes.cleanup(session, lane, 'all')
        }
      }
    } finally {
      assert.deepEqual(blocked, [])
    }
    assert.equal(existsSync(path), false)
    assert.equal(sh(repo, 'branch', '--list', `weir/${lane}`), '')
    assert.equal(readFileSync(join(h.archive, 'note'), 'utf8'), 'preserve me')
    assert.deepEqual(registrations().slice(1), unrelated)
    assert.equal(existsSync(offline), false)
    for (const [name, dir] of [['online', online], ['offline', parked]]) {
      assert.equal(sh(repo, 'rev-parse', `refs/heads/${name}`), original)
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), name)
    }
  })
}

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
  for (const fault of ['cancel cleanup', 'projection', 'agent', 'settings', 'stopped', 'source changed', 'archive changed', 'lock replaced', 'normal']) await t.test(fault, async t => {
    const h = await fixture(t), actions = []
    const controller = new AbortController()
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
            if (fault === 'cancel cleanup') controller.abort()
            if (fault === 'projection') services.sessionProjections = { ...services.sessionProjections }
            if (fault === 'settings') services.weirSettings = { ...services.weirSettings }
            if (fault === 'agent') active = { ...agent }
            if (fault === 'stopped') stopped = true
            if (fault === 'source changed') writeFileSync(join(h.scratch, 'note'), 'changed')
            if (fault === 'archive changed') writeFileSync(join(h.archive, 'note'), 'not the original')
            if (fault === 'lock replaced') writeFileSync(join(h.repo, '.weir', 'worktrees', '.lock'), 'other owner')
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
    if (fault === 'cancel cleanup') {
      h.policy.approve = 'manual'
      writeFileSync(join(h.path, 'a.txt'), 'reviewed')
      sh(h.path, 'commit', '-qam', 'reviewed')
      await h.lanes.check(h.session, h.lane)
      await h.lanes.land(agent, h.lane, { userApproved: true })
      await h.lanes.cleanup(h.session, h.lane, 'keep')
      const error = await tools.worktree_cleanup.execute({ lane: h.lane, mode: 'all' }, { agent, signal: controller.signal }).catch(error => error)
      assert.ok(cut)
      assert.deepEqual(actions, [])
      assert.equal(readFileSync(join(h.archive, 'note'), 'utf8'), 'preserve me')
      assert.ok(existsSync(h.path))
      assert.ok(sh(h.repo, 'branch', '--list', `weir/${h.lane}`))
      assert.equal((await record(h)).state, 'kept')
      assert.equal(error.code, 'CANCELLED', error.message)
      assert.match(error.message, /worktree remove.*before dispatch/i)
      assert.doesNotMatch(error.message, /configuration|could not launch/i)
      return
    }
    const result = ['projection', 'agent', 'normal'].includes(fault)
      ? await tools.worktree_abandon.execute({ lane: h.lane }, { agent }).catch(error => error)
      : await command.handler({ agent, rawInput: `abandon ${h.lane} all` }).catch(error => error)
    assert.ok(cut, String(result))
    if (fault === 'projection' || fault === 'agent') {
      assert.equal(result.code, 'CANCELLED', result.message)
      assert.match(result.message, /worktree remove.*before dispatch/i)
    }
    assert.deepEqual(actions, fault === 'normal' ? ['worktree', 'branch'] : [])
    assert.equal(existsSync(h.path), fault !== 'normal')
    assert.equal((await record(h)).state, fault === 'normal' ? 'abandoned' : 'ready')
  })
})

test('unverified removal or deletion keeps the repository fenced rather than replaying a destructive request', async t => {
  for (const stage of ['remove', 'branch', 'merge']) await t.test(stage, async t => {
    let attempts = 0
    const h = await fixture(t, async (argv, opts) => {
      if (stage === 'remove' ? argv[2] === 'remove' : argv[1] === stage) {
        attempts++
        return { code: 0, stdout: '', stderr: '', ...(stage === 'branch' ? { truncated: true } : { timedOut: true }) }
      }
      return nodeGitRun(argv, opts)
    })
    if (stage === 'merge') {
      writeFileSync(join(h.path, 'a.txt'), 'feature')
      sh(h.path, 'commit', '-qam', 'feature')
      await h.lanes.check(h.session, h.lane)
    }
    const command = () => stage === 'merge' ? h.lanes.land(h.agent, h.lane) : h.lanes.abandon(h.agent, h.lane)
    await assert.rejects(command(), /unknown|unconfirmed/i)
    assert.equal(attempts, 1)
    assert.ok(existsSync(join(h.repo, '.weir', 'worktrees', '.lock')))
    assert.equal(sh(h.repo, 'rev-parse', `refs/heads/weir/${h.lane}`).length, 40)
    if (stage === 'branch') assert.equal((await record(h)).cleanup.mode, 'worktree')
  })
})

test('a destructive answer only covers the disclosed changes and the same branch tip', async t => {
  for (const change of ['tip', 'dirty', 'ambiguous', 'branch moved after remove', 'status truncated']) await t.test(change, async t => {
    const actions = []
    const h = await fixture(t, async (argv, opts) => {
      if (destructive(argv)) actions.push(argv[1])
      const result = await nodeGitRun(argv, opts)
      if (change === 'status truncated' && argv.includes('status')) result.truncated = true
      if (change === 'branch moved after remove' && argv[2] === 'remove') {
        writeFileSync(join(h.repo, 'a.txt'), 'replacement')
        sh(h.repo, 'commit', '-qam', 'replacement')
        sh(h.repo, 'branch', '-f', `weir/${h.lane}`, 'HEAD')
      }
      return result
    })
    if (change !== 'status truncated') h.policy.approve = 'manual'
    if (change === 'dirty') writeFileSync(join(h.path, 'extra'), 'disclosed')
    h.policy.ask = (_, [q]) => {
      if (change === 'tip') {
        writeFileSync(join(h.path, 'a.txt'), 'new work')
        sh(h.path, 'commit', '-qam', 'new work')
      }
      if (change === 'dirty') writeFileSync(join(h.path, 'new'), 'undisclosed')
      return { answers: [{ id: q.id, selected: [q.options[2].label], custom: change === 'ambiguous' ? 'wait' : '' }] }
    }
    await h.lanes.abandon(h.agent, h.lane).catch(() => {})
    assert.deepEqual(actions, change === 'branch moved after remove' ? ['worktree'] : [])
    assert.ok(sh(h.repo, 'branch', '--list', `weir/${h.lane}`))
  })
})

test('explicit cleanup cannot reuse a stale auto-clean decision after downgrade', async t => {
  const h = await fixture(t)
  await h.lanes.abandon(h.agent, h.lane, { mode: 'keep' })
  h.policy.approve = 'auto-keep'
  await assert.rejects(h.lanes.cleanup(h.session, h.lane, 'all', { by: 'host', auto: true, approveMode: 'auto-clean' }))
  assert.ok(existsSync(h.path))
  assert.ok(!existsSync(h.archive))
})

test('a late change to the base during Git lookup stops the approved merge at spawn', async t => {
  let approved = false, changed = false, merges = 0
  const h = await fixture(t)
  writeFileSync(join(h.path, 'a.txt'), 'reviewed change')
  sh(h.path, 'commit', '-qam', 'reviewed')
  await h.lanes.check(h.session, h.lane)
  const tools = {}, agent = { id: h.session.id, session: h.session }
  const services = {
    agents: { get: () => agent }, weirSettings: { get: () => ({ enabled: true, autoApprove: 'manual' }) },
    sessionProjections: { getProjections: () => ({ values: { weirWorktree: { mode: false, approve: 'manual' } } }) },
    userQuestions: { ask: async ({ questions: [q] }) => {
      approved = true
      return { answers: [{ id: q.id, selected: [q.options[0].label] }] }
    } },
  }
  let checked = false
  const ctx = { get: name => services[name], emit() {}, tools: { register(def) { tools[def.name] = def } },
    systemPrompt: { section() {}, variable() {} }, subprocess: {
      async resolveExecutable() {
        if (checked && !changed) {
          changed = true
          sh(h.repo, 'commit', '--allow-empty', '-qm', 'unreviewed base')
        }
        return '/mock/git'
      },
      spawn({ argv, cwd }) {
        const stdout = new PassThrough(), stderr = new PassThrough(), args = ['git', ...argv.slice(3)]
        if (approved && args[1] === 'status') checked = true
        if (args[1] === 'merge') merges++
        const done = nodeGitRun(args, { cwd }).then(value => {
          stdout.end(value.stdout); stderr.end(value.stderr)
          return { exitCode: value.code }
        })
        return { stdout, stderr, done }
      },
    } }
  t.after(apply(ctx))
  await tools.worktree_land.execute({ lane: h.lane }, { agent }).catch(() => {})
  assert.ok(changed)
  assert.equal(merges, 0)
  assert.equal(sh(h.repo, 'show', 'HEAD:a.txt'), 'a')
})

test('a late scratch receipt cannot authorize removal when the host timer is delayed', async t => {
  const actions = []
  const h = await fixture(t, (argv, options) => {
    if (destructive(argv)) actions.push(argv[1])
    return nodeGitRun(argv, options)
  })
  const now = performance.now.bind(performance)
  let late = false
  // Simulate a host scheduler pause across delivery, not a clock used by Git.
  t.mock.method(performance, 'now', () => {
    if (existsSync(join(h.archive, 'note'))) late = true
    return now() + (late ? 6000 : 0)
  })
  const outcome = await h.lanes.abandon(h.agent, h.lane).catch(error => error)
  assert.ok(late)
  assert.deepEqual(actions, [])
  assert.match(outcome.message, /scratch/i)
  assert.ok(existsSync(h.path))
})
