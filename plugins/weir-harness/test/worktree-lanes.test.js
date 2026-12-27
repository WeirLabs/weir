import { describe, expect, it } from './helpers.js'
import assert from 'node:assert/strict'
import { exec, execFileSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createGit } from '../src/worktree/git.js'
import { createLaneService } from '../src/worktree/lanes.js'
import { makeRepo, nodeGitRun, sh } from './helpers/worktree-fixtures.js'
import { decideLaneCall } from '../src/worktree/guard.js'
import { createWorktreeTools } from '../src/worktree/tools.js'
import { apply } from '../src/worktree/index.js'
import { LANES_CONTEXT_NAME, LANES_VARIABLE_NAME } from '../src/worktree/prompts.js'
import { resolveDerivedSetup } from '../src/worktree/pkgmgr.js'

/** Shell runner over child_process with the host runner's result shape. */
function nodeShellRun({ command, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    exec(command, { cwd, timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, output: `${stdout}${stderr}`, denied: false, timedOut: Boolean(error?.killed) })
    })
  })
}

function fakeClock(start = 1_760_000_000_000) {
  return {
    value: start,
    timers: new Map(),
    seq: 0,
    set(handler, delayMs) { const id = ++this.seq; this.timers.set(id, { handler, at: this.value + delayMs }); return id },
    clear(id) { this.timers.delete(id) },
    /** Fire every timer due at `value` (all of them when `all`). Handlers run their async work detached. */
    fire(all = false) {
      for (const [id, timer] of [...this.timers]) {
        if (all || timer.at <= this.value) { this.timers.delete(id); timer.handler() }
      }
    },
  }
}

function harness({ ask = null, shell = nodeShellRun, settings = {}, mode = false, locale, resolveSetup, clock, approveMode = 'manual', approveModeSource = 'global', bindingLiveness, gitRun = nodeGitRun } = {}) {
  const fixture = makeRepo()
  const notices = []
  const audits = []
  const asked = []
  const service = createLaneService({
    git: createGit(gitRun),
    shellRun: shell,
    settings: () => ({ enabled: true, root: '.weir/worktrees', maxActive: 4, autoSetup: true, ...settings }),
    ask: ask ? async (agent, questions) => { asked.push(questions); return ask(questions) } : null,
    notify: (sessionId, text) => notices.push({ sessionId, text }),
    audit: (type, data, root) => audits.push({ type, data, root }),
    modeOf: () => mode,
    approveModeOf: () => approveMode,
    approveModeSourceOf: () => approveModeSource,
    ...(bindingLiveness !== undefined ? { bindingLiveness } : {}),
    localeOf: () => locale,
    ...(resolveSetup !== undefined ? { resolveSetup } : {}),
    ...(clock ? { now: () => clock.value, setTimer: (handler, delayMs) => clock.set(handler, delayMs), clearTimer: (id) => clock.clear(id) } : {}),
  })
  const session = { id: 'main-1', header: { cwd: fixture.repo } }
  const agent = { session }
  return { ...fixture, service, session, agent, notices, audits, asked }
}

/** A second lane-service instance over the SAME fixture repository (the
 * multi-instance race: two host processes sharing one ledger). */
function secondInstance(h, { clock, pid, gitRun = nodeGitRun } = {}) {
  const notices = []
  const audits = []
  const service = createLaneService({
    git: createGit(gitRun),
    shellRun: null,
    settings: () => ({ enabled: true, root: '.weir/worktrees', maxActive: 4, autoSetup: true }),
    ask: null,
    notify: (sessionId, text) => notices.push({ sessionId, text }),
    audit: (type, data, root) => audits.push({ type, data, root }),
    modeOf: () => false,
    ...(clock ? { now: () => clock.value, setTimer: (handler, delayMs) => clock.set(handler, delayMs), clearTimer: (id) => clock.clear(id) } : {}),
    ...(pid ? { pid } : {}),
  })
  return { service, notices, audits }
}

async function until(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const laneOf = async (h, id) => (await (await h.service.repoFor(h.repo)).ledger.read()).lanes.find((lane) => lane.id === id)

/** Open a lane, bind a fake writer, commit work in it, settle. */
async function workedLane(h, title = 'Add feature', file = 'feature.txt', content = 'feature\n') {
  const opened = await h.service.open(h.session, { title })
  const bound = await h.service.prepareBind(h.session, opened.lane, { readOnly: false })
  await bound.commit('child-1')
  writeFileSync(join(opened.path, file), content)
  sh(opened.path, 'add', '.')
  sh(opened.path, 'commit', '-qm', `work on ${title}`)
  await h.service.childSettled('child-1', h.session)
  return opened.lane
}

const writer = { readOnly: false }

it('refuses invalid scope arguments through the model tools without ledger, audit, or Git changes', async () => {
  const h = harness()
  try {
    const tools = createWorktreeTools(h.service)
    const open = tools.find(({ name }) => name === 'worktree_open')
    const expand = tools.find(({ name }) => name === 'worktree_scope')
    const exec = { agent: h.agent }
    const { lane } = await open.execute({ title: 'Scope fixture', scope: ['src/**'] }, exec)
    const ledgerFile = join(h.repo, '.weir/worktrees/lanes.json')
    const snapshot = () => ({
      ledger: readFileSync(ledgerFile, 'utf8'),
      worktrees: sh(h.repo, 'worktree', 'list', '--porcelain'),
      refs: sh(h.repo, 'show-ref'),
      audits: structuredClone(h.audits),
    })
    const before = snapshot()
    const cases = [
      [expand, { lane, add: ['test/valid.js', '../outside'] }, 'add'],
      [expand, { lane, add: [] }, 'add'],
      [expand, { lane, add: ['  '] }, 'add'],
      [open, { title: 'Invalid scope', scope: ['../outside'] }, 'scope'],
      [open, { title: 'Invalid scope', scope: null }, 'scope'],
      [open, { title: 'Invalid scope', scope: 'src/**' }, 'scope'],
      [open, { title: 'Invalid scope', scope: ['src/**', ' ', '../SECRET'] }, 'scope'],
    ]
    for (const [tool, args, parameter] of cases) {
      await assert.rejects(tool.execute(args, exec), (error) => {
        assert.equal(error.code, 'INVALID_SCOPE')
        assert.match(error.message, /^INVALID_SCOPE:/)
        assert.match(error.message, /No lane was created|Scope unchanged/)
        assert.doesNotMatch(error.message, /SECRET/)
        if (args[parameter]?.length === 3) assert.match(error.message, /scope\[1\].*scope\[2\]/)
        assert.match(error.message, new RegExp(`\\nnext:.*${parameter}.*repository-relative`))
        assert.doesNotMatch(error.message, /\nnext: worktree_(scope|open)\(/)
        return true
      })
    }
    assert.deepEqual(snapshot(), before)
    assert.match(open.parameters.properties.scope.description, /omit.*\[\].*unrestricted.*inside.*no path reservation/i)
    assert.equal(expand.parameters.properties.add.minItems, 1)
    for (const options of [{}, { scope: [] }]) {
      const result = await open.execute({ title: 'Broad', ...options }, exec)
      assert.deepEqual((await laneOf(h, result.lane)).scope, [])
    }
  } finally { h.cleanup() }
})
async function tWait(predicate) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('board did not become ready')
}
describe('first worktree board assembly after resume (real git)', () => {
  it('shows the checked lane and effective approval while mode is off', async () => {
    const h = harness()
    const idle = makeRepo()
    try {
      const id = await workedLane(h)
      const checked = await laneOf(h, id)
      const ledgerFile = join(h.repo, '.weir/worktrees/lanes.json')
      const before = readFileSync(ledgerFile, 'utf8')
      const nested = join(checked.path, 'nested')
      mkdirSync(nested)
      assert.equal(checked.state, 'landable')
      assert.ok(checked.landableTree)

      // Each case gets a new plugin/service instance. Only the installed
      // agent/created serial boundary runs before the first context callback.
      async function firstAssembly(cwd, { approve = null, delegationDepth = 0 } = {}) {
        const created = []
        const contexts = new Map()
        const variables = new Map()
        const gitCalls = []
        const session = { id: h.session.id, header: { cwd, delegationDepth }, projection: { mode: false, approve } }
        const agent = { session }
        const ctx = {
          on: (event, listener) => { if (event === 'agent/created') created.push(listener); return () => {} },
          get: (key) => key === 'sessionProjections' ? { register: () => () => {}, stateOf: (session) => session.projection } : undefined,
          tools: { register: () => () => {} },
          systemPrompt: {
            section: () => () => {},
            variable: (name, reader) => { variables.set(name, reader); return () => {} },
            context: ({ name, text }) => { contexts.set(name, text); return () => {} },
          },
          subprocess: {
            resolveExecutable: async () => 'git',
            spawn: ({ argv, cwd }) => {
              gitCalls.push(argv.slice(3))
              const stdout = new PassThrough(), stderr = new PassThrough()
              const done = nodeGitRun(argv, { cwd }).then(result => {
                stdout.end(result.stdout)
                stderr.end(result.stderr)
                return { exitCode: result.code }
              })
              return { stdout, stderr, done }
            },
          },
        }
        const dispose = await apply(ctx, {})
        try {
          for (const listener of created) assert.equal(listener({ agent, source: 'resume' }), undefined)
          const context = { agent, scope: agent }
          const board = contexts.get(LANES_CONTEXT_NAME)
          const beforeAssembly = gitCalls.length
          const text = board(context)
          assert.equal(typeof text, 'string')
          assert.equal(board(context), text)
          assert.equal(gitCalls.length, beforeAssembly, 'assembly must not start Git')
          if (!delegationDepth) {
            assert.match(text, /pending|unavailable/)
            assert.doesNotMatch(text, /no active lanes/)
            await tWait(() => !/pending|unavailable/.test(board(context)))
          }
          return { text: board(context), section: variables.get(LANES_VARIABLE_NAME)(context), gitCalls }
        } finally { await dispose() }
      }

      const auto = await firstAssembly(h.repo)
      assert.match(auto.text, /approve: auto-clean.*skip approval cards.*remove the worktree and branch/)
      assert.ok(auto.text.includes(`${id} · landable · next: worktree_land`))
      assert.doesNotMatch(auto.text, /Worktree mode ON/)
      const manual = await firstAssembly(nested, { approve: 'manual' })
      assert.match(manual.text, /approve: manual.*ask the user.*the user chooses cleanup/)
      assert.ok(manual.text.includes(`${id} · landable · next: worktree_land`))
      assert.equal((await firstAssembly(idle.repo)).text, '')
      assert.deepEqual(await firstAssembly(nested, { delegationDepth: 1 }), { text: '', section: '', gitCalls: [] })
      assert.equal(readFileSync(ledgerFile, 'utf8'), before)
    } finally { idle.cleanup(); h.cleanup() }
  })
})
describe('worktree review and revision (real git)', () => {
  it('rebinds a checked lane directly, rolls failed spawn back, and checks the revised tree before approval', async () => {
    const h = harness({ ask: ([card]) => ({ answers: [{ id: card.id, selected: [card.options[0].label] }] }) })
    try {
      const originalMain = sh(h.repo, 'rev-parse', 'HEAD')
      const id = await workedLane(h)
      const before = await laneOf(h, id)
      const pending = await h.service.prepareBind(h.session, id, writer)
      assert.equal(pending.lane.landableTree, null)
      assert.equal(pending.lane.state, 'working')
      await assert.rejects(h.service.prepareBind(h.session, id, writer), { code: 'LANE_BUSY' })
      await pending.rollback()
      assert.deepEqual(await laneOf(h, id), before)
      await assert.rejects(pending.commit('stale-revision'), { code: 'LANE_RESERVATION_LOST' })

      await h.service.writeConfig(h.session, { check: [{ name: 'revised tree', run: 'git diff --quiet' }] })
      const revision = await h.service.prepareBind(h.session, id, writer)
      await revision.commit('review-2')
      assert.equal(sh(h.repo, 'rev-parse', 'HEAD'), originalMain)
      assert.equal(h.asked.length, 0)
      assert.equal(h.audits.some(({ type, data }) => type === 'bind' && data.from === 'landable' && data.to === 'working'), true)
      writeFileSync(join(before.path, 'feature.txt'), 'revised\n')
      sh(before.path, 'commit', '-qam', 'revise after review')
      assert.equal((await h.service.childSettled('review-2', h.session)).state, 'checking')
      const checked = await until(async () => {
        const lane = await laneOf(h, id)
        return lane.state === 'landable' ? lane : null
      })
      assert.notEqual(checked.landableTree, before.landableTree)
      assert.deepEqual(checked.check.results.map(({ name, exit }) => [name, exit]), [['revised tree', 0]])
      assert.equal(sh(h.repo, 'rev-parse', 'HEAD'), originalMain)
      assert.equal((await h.service.land(h.agent, id)).state, 'landed')
      assert.equal(sh(h.repo, 'show', 'HEAD:feature.txt'), 'revised')
      assert.equal(h.asked.length, 1)
    } finally { h.cleanup() }
  })

  it('refuses writing and scope changes while a manual approval card is open', async () => {
    const entered = Promise.withResolvers()
    const answer = Promise.withResolvers()
    const h = harness({ ask: () => { entered.resolve(); return answer.promise } })
    try {
      const id = await workedLane(h)
      const landing = h.service.land(h.agent, id)
      await Promise.race([entered.promise, landing])
      try {
        const before = await laneOf(h, id)
        assert.equal(before.state, 'awaiting-approval')
        await assert.rejects(h.service.prepareBind(h.session, id, writer), { code: 'LANE_NOT_DISPATCHABLE' })
        await assert.rejects(h.service.expandScope(h.session, id, ['extra.txt']), { code: 'ILLEGAL_TRANSITION' })
        await assert.rejects(h.service.abandon(h.agent, id, { mode: 'keep' }), { code: 'ILLEGAL_TRANSITION' })
        assert.equal((await secondInstance(h).service.view(h.session)).lanes[0].state, 'awaiting-approval')
        assert.deepEqual(await laneOf(h, id), before)
      } finally { answer.resolve({ answers: [] }); await landing }
    } finally { h.cleanup() }
  })

  it('serializes a revision admission behind a merge already publishing', async () => {
    const entered = Promise.withResolvers()
    const proceed = Promise.withResolvers()
    const h = harness({ approveMode: 'auto-keep', gitRun: async (argv, options) => {
      if (argv[1] === 'merge' && argv.includes('--no-ff')) { entered.resolve(); await proceed.promise }
      return nodeGitRun(argv, options)
    } })
    try {
      const id = await workedLane(h)
      const landing = h.service.land(h.agent, id)
      await Promise.race([entered.promise, landing])
      const ledger = (await h.service.repoFor(h.repo)).ledger
      const rival = secondInstance(h).service
      // The on-disk lock is already held when the merge command is admitted.
      assert.equal(existsSync(join(ledger.directory, '.lock')), true)
      const refused = assert.rejects(rival.prepareBind(h.session, id, writer), { code: 'LANE_NOT_DISPATCHABLE' })
      proceed.resolve()
      assert.equal((await landing).state, 'landed')
      await refused
      assert.equal(sh(h.repo, 'show', 'HEAD:feature.txt'), 'feature')
    } finally { proceed.resolve(); h.cleanup() }
  })

  it('does not auto-merge a conclusion superseded by a revision binding during prechecks', async () => {
    const precheck = Promise.withResolvers()
    const proceed = Promise.withResolvers()
    const h = harness({ approveMode: 'auto-clean', gitRun: async (argv, options) => {
      if (argv[1] === 'merge-tree') { precheck.resolve(); await proceed.promise }
      return nodeGitRun(argv, options)
    } })
    try {
      const id = await workedLane(h)
      const before = sh(h.repo, 'rev-parse', 'HEAD')
      const landing = h.service.land(h.agent, id)
      await Promise.race([precheck.promise, landing])
      try {
        const revision = await secondInstance(h).service.prepareBind({ ...h.session, id: 'rival-session' }, id, writer)
        await revision.commit('racing-revision')
      } finally { proceed.resolve() }
      await assert.rejects(landing, (error) => {
        assert.equal(error.code, 'STALE_LANDABLE')
        assert.equal(error.next?.waitFor, 'child-settle')
        assert.match(error.next.hint, /racing-revision/)
        return true
      })
      assert.equal(sh(h.repo, 'rev-parse', 'HEAD'), before)
      assert.equal((await laneOf(h, id)).boundChild, 'racing-revision')
      assert.equal(h.asked.length, 0)
    } finally { h.cleanup() }
  })
})

describe('worktree observed decisions (real git)', () => {
  it('does not invalidate a newer checked conclusion with the same history length', async () => {
    const entered = Promise.withResolvers()
    const proceed = Promise.withResolvers()
    let delayTree = false
    const h = harness({ gitRun: async (argv, options) => {
      const output = await nodeGitRun(argv, options)
      if (delayTree && argv.at(-1) === 'HEAD^{tree}') {
        delayTree = false
        entered.resolve()
        await proceed.promise
      }
      return output
    } })
    try {
      const id = await workedLane(h)
      const before = await laneOf(h, id)
      const rival = secondInstance(h).service
      writeFileSync(join(before.path, 'feature.txt'), 'revision\n')
      sh(before.path, 'commit', '-qam', 'revise the checked tree')
      delayTree = true
      const reconciliation = h.service.reconcile(h.session)
      let newer
      try {
        await Promise.race([entered.promise, reconciliation])
        await rival.reconcile(h.session, { rebuild: true })
        // Rebuild resets history. Recheck the revised tree until the history
        // count matches the original, without restoring the old conclusion.
        for (const _ of before.history) assert.equal((await rival.check(h.session, id)).state, 'landable')
        newer = await laneOf(h, id)
        assert.notEqual(newer.landableTree, before.landableTree)
        assert.equal(newer.history.length, before.history.length)
      } finally {
        proceed.resolve()
        await reconciliation
      }
      assert.deepEqual(await laneOf(h, id), newer)
      assert.equal(h.audits.some(({ type }) => type === 'invalidate'), false)
    } finally { h.cleanup() }
  })

  it('reports LANE_BUSY and the current worker when a mandatory check arrives late', async () => {
    const entered = Promise.withResolvers()
    const proceed = Promise.withResolvers()
    const h = harness({ gitRun: async (argv, options) => {
      const output = await nodeGitRun(argv, options)
      if (argv[1] === 'status') {
        entered.resolve()
        await proceed.promise
      }
      return output
    } })
    try {
      const opened = await h.service.open(h.session, { title: 'Late check' })
      writeFileSync(join(opened.path, 'untracked.txt'), 'observed dirt\n')
      const watching = { ...h.session, id: 'check-watcher' }
      await h.service.watch(watching, { lane: opened.lane, states: ['dirty'] })
      const check = h.service.check(h.session, opened.lane)
      const rival = secondInstance(h)
      let bound
      try {
        await Promise.race([entered.promise, check])
        const binding = await rival.service.prepareBind({ ...h.session, id: 'rival-session' }, opened.lane, writer)
        bound = await binding.commit('check-rival')
      } finally {
        proceed.resolve()
        await assert.rejects(check, (error) => {
          assert.equal(error.code, 'LANE_BUSY')
          assert.equal(error.next?.waitFor, 'child-settle')
          assert.match(error.next.hint, /check-rival/)
          return true
        })
      }
      assert.deepEqual(await laneOf(h, opened.lane), bound)
      assert.equal(h.notices.length, 0)
      assert.equal(h.audits.some(({ type }) => type === 'checked'), false)
      await rival.service.childSettled('check-rival', h.session)
      assert.equal((await laneOf(h, opened.lane)).state, 'dirty')
      await h.service.check(h.session, opened.lane)
      const deliveries = [...h.notices, ...rival.notices].filter(({ sessionId }) => sessionId === watching.id)
      assert.equal(deliveries.length, 1)
      assert.match(deliveries[0].text, /reached dirty/)
    } finally { h.cleanup() }
  })

  it('does not publish awaited verification after a rebuild admits a writer', async () => {
    const entered = Promise.withResolvers()
    const proceed = Promise.withResolvers()
    let statuses = 0
    const h = harness({ gitRun: async (argv, options) => {
      const output = await nodeGitRun(argv, options)
      // The second status is the post-verification Git probe.
      if (argv[1] === 'status' && ++statuses === 2) {
        entered.resolve()
        await proceed.promise
      }
      return output
    } })
    try {
      const opened = await h.service.open(h.session, { title: 'Late verification' })
      writeFileSync(join(opened.path, 'feature.txt'), 'new feature\n')
      sh(opened.path, 'add', 'feature.txt')
      sh(opened.path, 'commit', '-qm', 'feature')
      await h.service.writeConfig(h.session, { check: [{ name: 'verify', run: 'git diff --quiet' }] })
      const check = h.service.check(h.session, opened.lane, { awaitVerification: true })
      let bound
      try {
        await Promise.race([entered.promise, check])
        const rival = secondInstance(h).service
        await rival.reconcile(h.session, { rebuild: true })
        // Rebuilt lanes start in unbound working; pass the mandatory check
        // before admitting a writer again.
        await rival.writeConfig(h.session, { check: [] })
        assert.equal((await rival.check(h.session, opened.lane)).state, 'landable')
        bound = await (await rival.prepareBind(h.session, opened.lane, writer)).commit('verification-rival')
      } finally {
        proceed.resolve()
        await assert.rejects(check, { code: 'LANE_BUSY' })
      }
      assert.deepEqual(await laneOf(h, opened.lane), bound)
      assert.equal(h.notices.length, 0)
      assert.equal(h.audits.some(({ type }) => type === 'check'), false)
    } finally { h.cleanup() }
  })

  it('skips a delayed reconciliation invalidation when another host binds a revision', async () => {
    const entered = Promise.withResolvers()
    const proceed = Promise.withResolvers()
    let delayTree = false
    const h = harness({ gitRun: async (argv, options) => {
      const output = await nodeGitRun(argv, options)
      if (delayTree && argv.at(-1) === 'HEAD^{tree}') {
        entered.resolve()
        await proceed.promise
      }
      return output
    } })
    try {
      const id = await workedLane(h)
      const before = await laneOf(h, id)
      writeFileSync(join(before.path, 'feature.txt'), 'outside revision\n')
      sh(before.path, 'commit', '-qam', 'change the checked tree')
      delayTree = true
      const reconciliation = h.service.reconcile(h.session)
      let bound
      try {
        await Promise.race([entered.promise, reconciliation])
        const binding = await secondInstance(h).service.prepareBind({ ...h.session, id: 'rival-session' }, id, writer)
        bound = await binding.commit('reconcile-rival')
      } finally {
        proceed.resolve()
        await reconciliation
      }
      assert.deepEqual(await laneOf(h, id), bound)
      assert.equal(h.audits.some(({ type }) => type === 'invalidate'), false)
    } finally { h.cleanup() }
  })

  it('refuses an ordinary abandon answer after a rival binds, preserving its worktree and branch', async () => {
    let h
    let bound
    let revisionHead
    h = harness({ ask: async ([card]) => {
      assert.equal(card.id, 'abandon')
      assert.equal(card.options.length, 4, 'an ordinary confirmation, not the force-reclaim card')
      const binding = await secondInstance(h).service.prepareBind({ ...h.session, id: 'rival-session' }, lane, writer)
      bound = await binding.commit('abandon-rival')
      writeFileSync(join(bound.path, 'feature.txt'), 'new writer\n')
      sh(bound.path, 'commit', '-qam', 'new writer work')
      revisionHead = sh(bound.path, 'rev-parse', 'HEAD')
      return { answers: [{ id: card.id, selected: [card.options[2].label] }] }
    } })
    let lane
    try {
      lane = await workedLane(h)
      await assert.rejects(h.service.abandon(h.agent, lane), (error) => {
        assert.equal(error.code, 'LANE_BUSY')
        assert.equal(error.next?.waitFor, 'child-settle')
        assert.match(error.next.hint, /abandon-rival/)
        return true
      })
      assert.deepEqual(await laneOf(h, lane), bound)
      assert.equal(sh(bound.path, 'rev-parse', 'HEAD'), revisionHead)
      assert.equal(sh(h.repo, 'rev-parse', bound.branch), revisionHead)
      assert.equal(h.asked.length, 1)
      assert.equal(h.audits.some(({ type }) => type === 'abandon' || type === 'reconcile-binding'), false)
    } finally { h.cleanup() }
  })

  it('rebuilds only the topology left after an admitted abandon removes the worktree and branch', async () => {
    const removing = Promise.withResolvers()
    const remove = Promise.withResolvers()
    const deleting = Promise.withResolvers()
    const deleteBranch = Promise.withResolvers()
    const order = []
    const h = harness({ ask: ([card]) => ({ answers: [{ id: card.id, selected: [card.options[2].label] }] }), gitRun: async (argv, options) => {
      if (argv[1] === 'worktree' && argv[2] === 'remove') {
        order.push('remove started')
        removing.resolve()
        await remove.promise
      }
      if (argv[1] === 'branch' && argv[2] === '-D') {
        order.push('delete started')
        deleting.resolve()
        await deleteBranch.promise
        const output = await nodeGitRun(argv, options)
        order.push('delete finished')
        return output
      }
      return nodeGitRun(argv, options)
    } })
    let abandoning
    let rebuilding
    let binding
    try {
      const id = await workedLane(h)
      const { path, branch } = await laneOf(h, id)
      const surviving = await h.service.open(h.session, { title: 'Unrelated worktree' })
      const rival = secondInstance(h, { gitRun: (argv, options) => {
        if (argv[1] === 'worktree' && argv[2] === 'list') {
          order.push('topology read')
          // Capture real Git output at this exact point (not whenever a child
          // process happens to finish). It must not contain pre-removal paths.
          // sh() trims the blank line terminating the final porcelain record.
          assert.equal(options.cwd, h.repo)
          const stdout = execFileSync('git', argv.slice(1), {
            cwd: h.repo, encoding: 'utf8',
            env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
          })
          return Promise.resolve({ code: 0, stdout, stderr: '' })
        }
        return nodeGitRun(argv, options)
      } }).service
      const session = { ...h.session, id: 'rival-session' }
      // Both callers rediscover the repository; neither discovery is rebuild evidence.
      order.length = 0

      abandoning = h.service.abandon(h.agent, id)
      await Promise.race([removing.promise, abandoning])
      rebuilding = rival.reconcile(session, { rebuild: true })
      binding = rival.prepareBind(session, id, writer).then(
        () => ({ admitted: true }),
        (error) => ({ admitted: false, code: error.code }),
      )
      // Let the rival reach the lock (or its unprotected topology read) before
      // releasing the first barrier; this is an event-loop turn, not a delay.
      await new Promise(setImmediate)
      remove.resolve()
      await Promise.race([deleting.promise, abandoning])
      deleteBranch.resolve()

      const [abandoned, rebuilt, attempted] = await Promise.all([abandoning, rebuilding, binding])
      assert.deepEqual(rebuilt.rebuilt, [surviving.lane], 'a removed worktree must not reappear in the ledger')
      assert.equal(abandoned.state, 'abandoned')
      assert.deepEqual(order.filter(event => event !== 'topology read'), ['remove started', 'delete started', 'delete finished'])
      assert.equal(order.filter(event => event === 'topology read').length, 3)
      assert.equal(order.at(-1), 'topology read')
      assert.equal(attempted.admitted, false, 'a writer cannot reserve a lane during abandon publication')
      assert.ok(['LANE_NOT_DISPATCHABLE', 'UNKNOWN_LANE'].includes(attempted.code))
      await assert.rejects(rival.prepareBind(session, id, writer), { code: 'UNKNOWN_LANE' })
      assert.equal(existsSync(path), false)
      assert.equal(sh(h.repo, 'branch', '--list', branch), '')
      assert.equal(existsSync(surviving.path), true)
    } finally {
      remove.resolve()
      deleteBranch.resolve()
      await Promise.allSettled([abandoning, rebuilding, binding])
      h.cleanup()
    }
  })

  for (const change of ['another lane binds', 'this lane expands its scope']) {
    it(`lands the checked tree even if ${change} during precheck`, async () => {
      const entered = Promise.withResolvers()
      const proceed = Promise.withResolvers()
      const clock = fakeClock()
      const h = harness({ clock, approveMode: 'auto-keep', gitRun: async (argv, options) => {
        if (argv[1] === 'merge-tree') { entered.resolve(); await proceed.promise }
        return nodeGitRun(argv, options)
      } })
      try {
        const opened = await h.service.open(h.session, { title: 'Land feature', scope: ['feature.txt'] })
        const other = await h.service.open(h.session, { title: 'Other lane', scope: ['other.txt'] })
        writeFileSync(join(opened.path, 'feature.txt'), 'approved feature\n')
        sh(opened.path, 'add', 'feature.txt')
        sh(opened.path, 'commit', '-qm', 'feature')
        assert.equal((await h.service.check(h.session, opened.lane)).state, 'landable')
        const checkedTip = sh(opened.path, 'rev-parse', 'HEAD')
        const mainTip = sh(h.repo, 'rev-parse', 'HEAD')
        const rival = secondInstance(h, { clock }).service
        const landing = h.service.land(h.agent, opened.lane)
        try {
          await Promise.race([entered.promise, landing])
          clock.value += 1000
          if (change === 'another lane binds') {
            const binding = await rival.prepareBind({ ...h.session, id: 'rival-session' }, other.lane, writer)
            await binding.commit('other-worker')
          } else {
            const expanded = await rival.expandScope(h.session, opened.lane, ['future.txt'])
            assert.deepEqual(expanded.added, ['future.txt'])
          }
        } finally { proceed.resolve() }
        assert.equal((await landing).state, 'landed')
        assert.equal(sh(h.repo, 'rev-parse', 'HEAD^1'), mainTip)
        assert.equal(sh(h.repo, 'rev-parse', 'HEAD^2'), checkedTip)
        assert.equal(sh(h.repo, 'show', 'HEAD:feature.txt'), 'approved feature')
        if (change === 'another lane binds') assert.equal((await laneOf(h, other.lane)).boundChild, 'other-worker')
        else assert.deepEqual((await laneOf(h, opened.lane)).scope, ['feature.txt', 'future.txt'])
      } finally { h.cleanup() }
    })
  }
})

describe('worktree scope expansion (real git)', () => {
  it('opens disjoint same-directory reservations and rejects a shared future file', async () => {
    const h = harness()
    try {
      const store = await h.service.open(h.session, { title: 'Store', scope: ['test/store*.test.js'] })
      const client = await h.service.open(h.session, { title: 'Client taste', scope: ['test/client-taste*.test.js'] })
      assert.equal(client.state, 'ready')
      await assert.rejects(h.service.open(h.session, { title: 'Collision', scope: ['test/**/store?.test.js', 'other'] }), (error) => {
        assert.equal(error.code, 'SCOPE_OVERLAP')
        assert.equal(error.lane, store.lane)
        assert.deepEqual(error.data.overlapping, { scope: ['test/**/store?.test.js'], laneScope: ['test/store*.test.js'] })
        return true
      })
    } finally { h.cleanup() }
  })

  it('grants an omitted snapshot to the next writer only, with atomic owner-only mutations and effective-change audit', async () => {
    const h = harness({ clock: fakeClock() })
    try {
      const opened = await h.service.open(h.session, { title: 'Snapshot', scope: ['src/a/**'] })
      const id = opened.lane
      const other = await h.service.open(h.session, { title: 'Client', scope: ['test/client?.test.js'] })
      const file = 'test/snapshot.test.js'
      const call = { name: 'write', arguments: { file_path: join(opened.path, file) } }
      const binding = await h.service.prepareBind(h.session, id, writer)
      const guard = (spec) => decideLaneCall(call, { ...spec, resolve: (path) => path.replaceAll('\\', '/') })
      assert.match(guard(binding.spec), /outside the lane scope/)
      await assert.rejects(h.service.expandScope(h.session, id, [file]), { code: 'LANE_BUSY' })
      await binding.rollback()
      const before = await laneOf(h, id)
      const repo = await h.service.repoFor(h.repo)
      const bytes = readFileSync(repo.ledger.file)
      await assert.rejects(h.service.expandScope({ ...h.session, id: 'other-root' }, id, [file]), { code: 'NOT_LANE_OWNER' })
      await assert.rejects(h.service.expandScope({ ...h.session, header: { ...h.session.header, delegationDepth: 1 } }, id, [file]), { code: 'MAIN_AGENT_ONLY' })
      for (const invalid of [null, [], [' '], [2], ['/abs'], ['C:\\abs'], ['test/../a'], [file, '\0']]) {
        await assert.rejects(h.service.expandScope(h.session, id, invalid), /non-empty repository-relative path globs/)
      }
      await assert.rejects(h.service.expandScope(h.session, id, [file, './test/client*.test.js', 'unrelated']), (error) => {
        assert.equal(error.code, 'SCOPE_OVERLAP')
        assert.equal(error.lane, other.lane)
        assert.deepEqual(error.data.overlapping, { scope: ['test/client*.test.js'], laneScope: ['test/client?.test.js'] })
        return true
      })
      assert.deepEqual(readFileSync(repo.ledger.file), bytes)
      const expanded = await h.service.expandScope(h.session, id, [' ./test\\snapshot.test.js/ ', file, './src//a/**'])
      assert.equal(expanded.state, before.state)
      assert.deepEqual(expanded.scope, ['src/a/**', file])
      assert.deepEqual(expanded.added, [file])
      const updated = readFileSync(repo.ledger.file)
      assert.deepEqual((await h.service.expandScope(h.session, id, [file])).added, [])
      assert.deepEqual(readFileSync(repo.ledger.file), updated)
      assert.deepEqual(h.audits.filter((event) => event.type === 'scope').map(({ data }) => data), [{ lane: id, added: [file], scope: ['src/a/**', file] }])
      const next = await h.service.prepareBind(h.session, id, writer)
      assert.equal(guard(next.spec), undefined)
      assert.match(guard(binding.spec), /outside the lane scope/)
      await next.rollback()
    } finally { h.cleanup() }
  })

  it('serializes two simultaneous reservations of the same newly added path', async () => {
    const h = harness()
    try {
      const left = await h.service.open(h.session, { title: 'Left', scope: ['left'] })
      const right = await h.service.open(h.session, { title: 'Right', scope: ['right'] })
      const rival = secondInstance(h).service
      const results = await Promise.allSettled([
        h.service.expandScope(h.session, left.lane, ['new/snapshot.test.js']),
        rival.expandScope(h.session, right.lane, ['new/snapshot.test.js']),
      ])
      assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1)
      assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'SCOPE_OVERLAP')
      const stored = (await (await h.service.repoFor(h.repo)).ledger.read()).lanes
      assert.equal(stored.filter((lane) => lane.scope.includes('new/snapshot.test.js')).length, 1)
    } finally { h.cleanup() }
  })

  it('arbitrates opening a worktree against expansion into its pending reservation', async () => {
    const entered = Promise.withResolvers()
    const proceed = Promise.withResolvers()
    const h = harness({ gitRun: async (argv, options) => {
      if (argv[1] === 'worktree' && argv[2] === 'add' && argv.includes('weir/opening-002')) { entered.resolve(); await proceed.promise }
      return nodeGitRun(argv, options)
    } })
    try {
      const consumer = await h.service.open(h.session, { title: 'Consumer', scope: ['consumer'] })
      const opening = h.service.open(h.session, { title: 'Opening', scope: ['new'] })
      await Promise.race([entered.promise, opening])
      const rival = secondInstance(h).service
      const refusal = assert.rejects(rival.expandScope(h.session, consumer.lane, ['new/snapshot.test.js']), { code: 'SCOPE_OVERLAP' })
      const refresh = rival.view(h.session)
      proceed.resolve()
      assert.equal((await opening).state, 'ready')
      await Promise.all([refusal, refresh])
      assert.equal((await laneOf(h, 'opening-002')).state, 'ready')
      assert.deepEqual((await laneOf(h, consumer.lane)).scope, ['consumer'])
    } finally { proceed.resolve(); h.cleanup() }
  })

  it('leaves an unrestricted lane unrestricted without writing or auditing', async () => {
    const h = harness()
    try {
      const opened = await h.service.open(h.session, { title: 'Unrestricted' })
      await h.service.open(h.session, { title: 'Scoped', scope: ['test/snapshot.test.js'] })
      const repo = await h.service.repoFor(h.repo)
      const before = readFileSync(repo.ledger.file)
      const result = await h.service.expandScope(h.session, opened.lane, ['test/snapshot.test.js'])
      assert.deepEqual(result.scope, [])
      assert.deepEqual(result.added, [])
      assert.match(result.summary, /unrestricted/)
      assert.deepEqual(readFileSync(repo.ledger.file), before)
      assert.equal(h.audits.some(({ type }) => type === 'scope'), false)
    } finally { h.cleanup() }
  })
})

describe('worktree lane service: open', () => {
  it('opens a lane on a derived branch, writes the local exclude, and is ready without setup', async () => {
    const h = harness()
    try {
      const opened = await h.service.open(h.session, { title: 'Fix login redirect' })
      expect(opened.lane).toBe('fix-login-redirect-001')
      expect(opened.branch).toBe('weir/fix-login-redirect-001')
      expect(opened.state).toBe('ready')
      expect(opened.next).toEqual({ tool: 'delegate', args: { worktree: 'fix-login-redirect-001' }, hint: 'delegate the lane work with worktree set to this lane' })
      expect(existsSync(join(opened.path, 'a.txt'))).toBe(true)
      expect(sh(h.repo, 'status', '--porcelain')).toBe('')
      expect(readFileSync(join(h.repo, '.git', 'info', 'exclude'), 'utf8')).toContain('/.weir/\n')
      expect(h.audits.map((entry) => entry.type)).toContain('open')
      expect(h.audits.every((entry) => entry.root === h.repo)).toBe(true)
    } finally {
      h.cleanup()
    }
  })

  it('refuses detached HEAD, overlapping scopes, and the active limit', async () => {
    const h = harness({ settings: { maxActive: 2 } })
    try {
      await h.service.open(h.session, { title: 'auth', scope: ['src/auth/**'] })
      await h.service.open(h.session, { title: 'billing', scope: ['src/billing/**'] }).then(() => {})
      await h.service.open(h.session, { title: 'third' }).then(
        () => expect('opened').toBe('refused'),
        (error) => expect(error.code).toBe('MAX_ACTIVE'),
      )
      const h2 = harness()
      try {
        await h2.service.open(h2.session, { title: 'auth', scope: ['src/auth/**'] })
        await h2.service.open(h2.session, { title: 'all src', scope: ['src/**'] }).then(
          () => expect('opened').toBe('refused'),
          (error) => expect(error.code).toBe('SCOPE_OVERLAP'),
        )
        sh(h2.repo, 'checkout', '-q', '--detach')
        await h2.service.open(h2.session, { title: 'x' }).then(
          () => expect('opened').toBe('refused'),
          (error) => expect(error.code).toBe('DETACHED_HEAD'),
        )
      } finally {
        h2.cleanup()
      }
    } finally {
      h.cleanup()
    }
  })

  it('refuses outside a repository and with the capability off', async () => {
    const h = harness()
    try {
      const outside = { id: 's', header: { cwd: h.root } }
      await h.service.open(outside, { title: 'x' }).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('NOT_A_REPO'))
      const off = harness({ settings: { enabled: false } })
      try {
        await off.service.open(off.session, { title: 'x' }).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('WORKTREE_DISABLED'))
      } finally {
        off.cleanup()
      }
    } finally {
      h.cleanup()
    }
  })

  it('runs lockfile-derived setup in the background and reports setup failure', async () => {
    const h = harness({ shell: async ({ command }) => ({ code: command.startsWith('pnpm') ? 3 : 0, output: 'boom', denied: false, timedOut: false }) })
    try {
      writeFileSync(join(h.repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
      sh(h.repo, 'add', '.')
      sh(h.repo, 'commit', '-qm', 'lock')
      const opened = await h.service.open(h.session, { title: 'with deps' })
      expect(opened.state).toBe('preparing')
      expect(opened.next.waitFor).toBe('lane-ready')
      const failed = await until(async () => {
        const lane = await laneOf(h, opened.lane)
        return lane.state === 'setup-failed' ? lane : null
      })
      expect(failed.reason).toBe('setup exited 3')
      expect(h.notices.at(-1).text).toContain('setup-failed')
      await h.service.prepareBind(h.session, opened.lane, { readOnly: false }).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('LANE_NOT_DISPATCHABLE'))
      const skipped = await h.service.setup(h.session, opened.lane, { skip: true })
      expect(skipped.state).toBe('ready')
    } finally {
      h.cleanup()
    }
  })

  it('derived setup runs through the resolver: bundled node + pnpm.mjs + PATH injection, frozen lockfile intact', async () => {
    const calls = []
    const bundledNode = '/ds h/dsh-runtimes/rt/dependencies/node/bin/node'
    const bundledPnpm = '/ds h/dsh-runtimes/rt/dependencies/pnpm/bin/pnpm.mjs'
    const h = harness({
      resolveSetup: async (manager) => {
        calls.push(manager)
        // The REAL resolver, with the platform pinned: the POSIX command text
        // asserted below must not depend on the test host's platform.
        return resolveDerivedSetup(manager, {
          platform: 'darwin',
          foundOnPath: () => undefined,
          listDirs: (dir) => (dir === '/ds h/dsh-runtimes' ? ['rt'] : []),
          isFile: (path) => path === bundledNode || path === bundledPnpm,
          dshHome: '/ds h',
        })
      },
      shell: async ({ command }) => ({ code: 0, output: `ran: ${command}`, denied: false, timedOut: false }),
    })
    try {
      writeFileSync(join(h.repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
      sh(h.repo, 'add', '.')
      sh(h.repo, 'commit', '-qm', 'lock')
      const opened = await h.service.open(h.session, { title: 'bundled' })
      expect(calls).toEqual(['pnpm'])
      expect(opened.summary).toContain('node /ds h/')
      const ready = await until(async () => {
        const lane = await laneOf(h, opened.lane)
        return lane.state === 'ready' ? lane : null
      })
      const log = readFileSync(ready.setup.log, 'utf8')
      expect(log).toContain(`exec '${bundledNode}' '${bundledPnpm}' install --frozen-lockfile`)
      expect(log).toContain('export PATH=')
      expect(log).toContain('--frozen-lockfile')
      // Provenance, not the executable string, is what the ledger keeps.
      expect(ready.setup.provenance).toEqual({ kind: 'derived', manager: 'pnpm' })
      expect(ready.setup.display).toBe(`node ${bundledPnpm} install --frozen-lockfile`)
    } finally {
      h.cleanup()
    }
  })

  it('a configured setup string is executed verbatim, never rewritten', async () => {
    let resolved = 0
    const h = harness({
      resolveSetup: async () => { resolved++; return { ok: true, source: 'system', command: 'SHOULD_NOT_BE_USED', display: 'x' } },
      shell: async ({ command }) => ({ code: 0, output: command, denied: false, timedOut: false }),
    })
    try {
      mkdirSync(join(h.repo, '.weir', 'worktrees'), { recursive: true })
      writeFileSync(join(h.repo, '.weir', 'worktrees', '.config.json'), JSON.stringify({ setup: 'echo my-custom-setup' }))
      writeFileSync(join(h.repo, 'pnpm-lock.yaml'), 'x\n')
      sh(h.repo, 'add', '.')
      sh(h.repo, 'commit', '-qm', 'lock')
      await h.service.open(h.session, { title: 'configured' })
      const ready = await until(async () => {
        const lanes = (await (await h.service.repoFor(h.repo)).ledger.read()).lanes
        return lanes[0]?.state === 'ready' ? lanes[0] : null
      })
      expect(resolved).toBe(0)
      expect(readFileSync(ready.setup.log, 'utf8')).toContain('echo my-custom-setup')
      expect(readFileSync(ready.setup.log, 'utf8')).not.toContain('SHOULD_NOT_BE_USED')
    } finally {
      h.cleanup()
    }
  })

  it('a manager that resolves nowhere fails with the three remedies, before any shell call', async () => {
    let shellCalls = 0
    const h = harness({
      resolveSetup: async () => ({ ok: false, manager: 'pnpm' }),
      shell: async () => { shellCalls++; return { code: 0, output: '', denied: false, timedOut: false } },
    })
    try {
      writeFileSync(join(h.repo, 'pnpm-lock.yaml'), 'x\n')
      sh(h.repo, 'add', '.')
      sh(h.repo, 'commit', '-qm', 'lock')
      const opened = await h.service.open(h.session, { title: 'missing tool' })
      expect(opened.state).toBe('setup-failed')
      expect(shellCalls).toBe(0)
      expect(opened.summary).toContain('setup needs pnpm')
      expect(opened.summary).toContain('/worktree setup <lane> --skip'.replace('<lane>', opened.lane))
      expect(opened.summary).toContain('.config.json')
      // Retrying while the tool is still missing keeps the legal state and
      // refreshes the diagnosis — no transition error, still no shell call.
      const retried = await h.service.setup(h.session, opened.lane)
      expect(shellCalls).toBe(0)
      expect(retried.state).toBe('setup-failed')
      expect(retried.summary).toContain('setup needs pnpm')
    } finally {
      h.cleanup()
    }
  })

  it('a retry after a real setup failure re-resolves instead of replaying the display string', async () => {
    const runs = []
    let attempts = 0
    const home = '/bundled home'
    const bundledNode = `${home}/dsh-runtimes/rt/dependencies/node/bin/node`
    const bundledPnpm = `${home}/dsh-runtimes/rt/dependencies/pnpm/bin/pnpm.mjs`
    const h = harness({
      resolveSetup: async (manager) => resolveDerivedSetup(manager, {
        platform: 'darwin',
        foundOnPath: () => undefined,
        listDirs: (dir) => (dir === `${home}/dsh-runtimes` ? ['rt'] : []),
        isFile: (path) => path === bundledNode || path === bundledPnpm,
        dshHome: home,
      }),
      shell: async ({ command }) => {
        attempts++
        runs.push(command)
        return { code: attempts === 1 ? 1 : 0, output: attempts === 1 ? 'lockfile out of date' : 'ok', denied: false, timedOut: false }
      },
    })
    try {
      writeFileSync(join(h.repo, 'pnpm-lock.yaml'), 'x\n')
      sh(h.repo, 'add', '.')
      sh(h.repo, 'commit', '-qm', 'lock')
      const opened = await h.service.open(h.session, { title: 'retry' })
      await until(async () => {
        const lane = await laneOf(h, opened.lane)
        return lane.state === 'setup-failed' ? lane : null
      })
      await h.service.setup(h.session, opened.lane)
      await until(async () => {
        const lane = await laneOf(h, opened.lane)
        return lane.state === 'ready' ? lane : null
      })
      expect(attempts).toBe(2)
      // BOTH attempts executed the resolved invocation — never the display.
      for (const command of runs) {
        expect(command).toContain(`exec '${bundledNode}'`)
        expect(command).not.toBe(`node ${bundledPnpm} install --frozen-lockfile`)
      }
    } finally {
      h.cleanup()
    }
  })

  it('without a resolver the legacy bare command still runs', async () => {
    const h = harness({ shell: async ({ command }) => ({ code: 0, output: command, denied: false, timedOut: false }) })
    try {
      writeFileSync(join(h.repo, 'pnpm-lock.yaml'), 'x\n')
      sh(h.repo, 'add', '.')
      sh(h.repo, 'commit', '-qm', 'lock')
      await h.service.open(h.session, { title: 'legacy' })
      const ready = await until(async () => {
        const lanes = (await (await h.service.repoFor(h.repo)).ledger.read()).lanes
        return lanes[0]?.state === 'ready' ? lanes[0] : null
      })
      expect(readFileSync(ready.setup.log, 'utf8')).toContain('pnpm install --frozen-lockfile')
    } finally {
      h.cleanup()
    }
  })

  it('reports a sandbox-denied setup with the recovery commands', async () => {
    const h = harness({ shell: async () => ({ code: 1, output: 'denied', denied: true, timedOut: false }) })
    try {
      writeFileSync(join(h.repo, 'package-lock.json'), '{}\n')
      sh(h.repo, 'add', '.')
      sh(h.repo, 'commit', '-qm', 'lock')
      const opened = await h.service.open(h.session, { title: 'denied' })
      const failed = await until(async () => {
        const lane = await laneOf(h, opened.lane)
        return lane.state === 'setup-failed' ? lane : null
      })
      expect(failed.reason).toContain('sandbox denied')
      expect(failed.reason).toContain(`/worktree setup ${opened.lane} --skip`)
    } finally {
      h.cleanup()
    }
  })

  it('skips setup entirely when autoSetup is off', async () => {
    const h = harness({ settings: { autoSetup: false } })
    try {
      writeFileSync(join(h.repo, 'pnpm-lock.yaml'), 'x\n')
      sh(h.repo, 'add', '.')
      sh(h.repo, 'commit', '-qm', 'lock')
      expect((await h.service.open(h.session, { title: 'no setup' })).state).toBe('ready')
    } finally {
      h.cleanup()
    }
  })
})

describe('worktree lane service: binding and settlement', () => {
  it('binds one writer at a time and rolls back an aborted spawn', async () => {
    const h = harness()
    try {
      const { lane } = await h.service.open(h.session, { title: 'busy' })
      const first = await h.service.prepareBind(h.session, lane, { readOnly: false })
      expect(first.lane.state).toBe('working')
      expect(first.contract).toContain(`workdir="${first.lane.path}"`)
      await h.service.prepareBind(h.session, lane, { readOnly: false }).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('LANE_BUSY'))
      const reader = await h.service.prepareBind(h.session, lane, { readOnly: true })
      expect(reader.lane.state).toBe('working')
      await first.rollback()
      expect((await laneOf(h, lane)).state).toBe('ready')
      expect((await laneOf(h, lane)).boundChild).toBeNull()
    } finally {
      h.cleanup()
    }
  })

  it('settles a writer into dirty, no-commits, and landable (verification disabled)', async () => {
    const h = harness()
    try {
      const { lane, path } = await h.service.open(h.session, { title: 'settle' })
      let bound = await h.service.prepareBind(h.session, lane, { readOnly: false })
      await bound.commit('c1')
      await h.service.childSettled('c1', h.session)
      expect((await laneOf(h, lane)).state).toBe('no-commits')
      bound = await h.service.prepareBind(h.session, lane, { readOnly: false })
      await bound.commit('c2')
      writeFileSync(join(path, 'x.txt'), 'x\n')
      await h.service.childSettled('c2', h.session)
      expect((await laneOf(h, lane)).state).toBe('dirty')
      expect(h.notices.at(-1).text).toContain('dirty')
      bound = await h.service.prepareBind(h.session, lane, { readOnly: false })
      await bound.commit('c3')
      sh(path, 'add', '.')
      sh(path, 'commit', '-qm', 'x')
      await h.service.childSettled('c3', h.session)
      const landable = await laneOf(h, lane)
      expect(landable.state).toBe('landable')
      expect(landable.landableTree).toBe(sh(path, 'rev-parse', 'HEAD^{tree}'))
      expect(landable.check).toEqual({ enabled: false, tree: landable.landableTree })
      expect(h.notices.at(-1).text).toContain(`next: worktree_land({"lane":"${lane}"})`)
    } finally {
      h.cleanup()
    }
  })

  it('a new commit voids the landable conclusion', async () => {
    const h = harness()
    try {
      const lane = await workedLane(h)
      const { path } = await laneOf(h, lane)
      writeFileSync(join(path, 'more.txt'), 'm\n')
      sh(path, 'add', '.')
      sh(path, 'commit', '-qm', 'more')
      await h.service.land(h.agent, lane).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('NOT_LANDABLE'))
      expect((await laneOf(h, lane)).state).toBe('working')
    } finally {
      h.cleanup()
    }
  })
})

describe('worktree lane service: verification', () => {
  const config = (h, check) => {
    mkdirSync(join(h.repo, '.weir', 'worktrees'), { recursive: true })
    writeFileSync(join(h.repo, '.weir', 'worktrees', '.config.json'), JSON.stringify({ check }))
  }

  it('runs configured commands in order and lands on pass', async () => {
    const h = harness()
    try {
      config(h, [{ name: 'one', run: 'echo one' }, { name: 'two', run: 'echo two' }])
      const lane = await workedLane(h)
      const passed = await until(async () => {
        const record = await laneOf(h, lane)
        return record.state === 'landable' ? record : null
      })
      expect(passed.check.results.map((entry) => [entry.name, entry.exit])).toEqual([['one', 0], ['two', 0]])
      expect(readFileSync(passed.check.results[0].log, 'utf8')).toContain('one')
    } finally {
      h.cleanup()
    }
  })

  it('stops at the first failure and blocks landing', async () => {
    const h = harness()
    try {
      // The harness shell is the platform's (cmd on win32, sh elsewhere):
      // the check commands must parse in the shell that actually runs them.
      const win = process.platform === 'win32'
      config(h, [{ name: 'ok', run: win ? 'exit 0' : 'true' }, { name: 'bad', run: win ? 'echo nope& exit 4' : 'echo nope; exit 4' }, { name: 'never', run: win ? 'echo.>never-ran' : 'touch never-ran' }])
      const lane = await workedLane(h)
      const failed = await until(async () => {
        const record = await laneOf(h, lane)
        return record.state === 'check-failed' ? record : null
      })
      expect(failed.reason).toBe('bad exited 4')
      expect(failed.check.results.map((entry) => entry.name)).toEqual(['ok', 'bad'])
      expect(existsSync(join(failed.path, 'never-ran'))).toBe(false)
      expect(h.notices.at(-1).text).toContain('nope')
      await h.service.land(h.agent, lane).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('NOT_LANDABLE'))
    } finally {
      h.cleanup()
    }
  })

  it('treats a command that rewrites tracked files as a failure', async () => {
    const h = harness()
    try {
      config(h, [{ name: 'fmt', run: 'echo changed > feature.txt' }])
      const lane = await workedLane(h)
      const failed = await until(async () => {
        const record = await laneOf(h, lane)
        return record.state === 'check-failed' ? record : null
      })
      expect(failed.reason).toBe('verification modified lane content')
    } finally {
      h.cleanup()
    }
  })

  it('reports VERIFICATION_DISABLED for a verification-only check without config', async () => {
    const h = harness()
    try {
      const lane = await workedLane(h)
      await h.service.check(h.session, lane, { verificationOnly: true }).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('VERIFICATION_DISABLED'))
    } finally {
      h.cleanup()
    }
  })
})

describe('worktree lane service: landing', () => {
  const approve = (questions) => ({ answers: [{ id: questions[0].id, selected: [questions[0].options[0].label] }] })

  it('asks, merges --no-ff with the templated message, and records the merge', async () => {
    const h = harness({ ask: approve })
    try {
      const lane = await workedLane(h, 'Add feature')
      const landed = await h.service.land(h.agent, lane)
      expect(landed.state).toBe('landed')
      expect(sh(h.repo, 'log', '-1', '--format=%s')).toBe(`merge(lane): Add feature (${lane})`)
      expect(sh(h.repo, 'rev-list', '--count', '--merges', 'HEAD')).toBe('1')
      expect(h.asked[0][0].options.map((option) => option.label)).toEqual(['Merge into main (--no-ff)', 'Not now'])
      expect(h.asked[0][0].detail).toContain('Verification: not enabled for this repository')
      expect(landed.diff).toContain('feature.txt')
    } finally {
      h.cleanup()
    }
  })

  it('declines on "Not now", free text, dismissal, and a missing answerer', async () => {
    for (const [name, ask] of [
      ['not now', (questions) => ({ answers: [{ id: questions[0].id, selected: ['Not now'] }] })],
      ['free text', (questions) => ({ answers: [{ id: questions[0].id, selected: [], custom: 'wait for review' }] })],
      ['dismissed', () => { const error = new Error('cancelled'); error.code = 'ASK_CANCELLED'; throw error }],
      ['no answerer', null],
    ]) {
      const h = harness({ ask })
      try {
        const lane = await workedLane(h)
        const head = sh(h.repo, 'rev-parse', 'HEAD')
        const outcome = await h.service.land(h.agent, lane)
        expect(outcome.state, name).toBe('declined')
        expect(sh(h.repo, 'rev-parse', 'HEAD'), name).toBe(head)
        if (name === 'free text') expect(outcome.feedback).toBe('wait for review')
      } finally {
        h.cleanup()
      }
    }
  })

  it('conflicts are reported without asking and without touching main', async () => {
    const h = harness({ ask: approve })
    try {
      const lane = await workedLane(h, 'conflict', 'a.txt', 'lane\n')
      writeFileSync(join(h.repo, 'a.txt'), 'main\n')
      sh(h.repo, 'commit', '-qam', 'main change')
      const head = sh(h.repo, 'rev-parse', 'HEAD')
      const outcome = await h.service.land(h.agent, lane)
      expect(outcome.state).toBe('conflicted')
      expect(outcome.conflicts).toEqual(['a.txt'])
      expect(h.asked).toHaveLength(0)
      expect(sh(h.repo, 'rev-parse', 'HEAD')).toBe(head)
    } finally {
      h.cleanup()
    }
  })

  it('refuses a moved base, a staged index, and overlapping dirty files', async () => {
    const h = harness({ ask: approve })
    try {
      const lane = await workedLane(h, 'guards', 'feature.txt')
      sh(h.repo, 'checkout', '-q', '-b', 'other')
      await h.service.land(h.agent, lane).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('BASE_MOVED'))
      expect((await laneOf(h, lane)).baseMoved).toBe(true)
      sh(h.repo, 'checkout', '-q', 'main')
      writeFileSync(join(h.repo, 'staged.txt'), 's\n')
      sh(h.repo, 'add', 'staged.txt')
      await h.service.land(h.agent, lane).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('MAIN_STAGED'))
      sh(h.repo, 'reset', '-q')
      writeFileSync(join(h.repo, 'feature.txt'), 'local\n')
      await h.service.land(h.agent, lane).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('MAIN_DIRTY_OVERLAP'))
    } finally {
      h.cleanup()
    }
  })

  it('does not act on an approval when main moved while the card was open', async () => {
    let h
    let lateHead
    h = harness({
      ask: (questions) => {
        writeFileSync(join(h.repo, 'late.txt'), 'late\n')
        sh(h.repo, 'add', '.')
        sh(h.repo, 'commit', '-qm', 'late')
        lateHead = sh(h.repo, 'rev-parse', 'HEAD')
        return approve(questions)
      },
    })
    try {
      const lane = await workedLane(h)
      await assert.rejects(h.service.land(h.agent, lane), (error) => {
        assert.equal(error.code, 'STALE_LANDABLE')
        assert.deepEqual(error.next, { tool: 'worktree_check', args: { lane } })
        return true
      })
      assert.equal(sh(h.repo, 'rev-parse', 'HEAD'), lateHead)
      assert.equal(existsSync(join(h.repo, 'feature.txt')), false)
      assert.equal((await laneOf(h, lane)).state, 'declined')
    } finally {
      h.cleanup()
    }
  })

  it('declines a lane whose approval card died with its process', async () => {
    const h = harness({ ask: approve })
    try {
      const lane = await workedLane(h)
      const repo = await h.service.repoFor(h.repo)
      await repo.ledger.update((ledger) => {
        const record = ledger.lanes.find((entry) => entry.id === lane)
        record.state = 'awaiting-approval'
        record.asking = { pid: 999999999, at: 1 }
        return { ledger }
      })
      const view = await h.service.view(h.session)
      expect(view.lanes[0].state).toBe('declined')
      expect(view.lanes[0].reason).toContain('approval card was closed')
    } finally {
      h.cleanup()
    }
  })

  it('writes the cards in the GUI language and still recognizes the answers', async () => {
    const pickFirst = (questions) => ({ answers: [{ id: questions[0].id, selected: [questions[0].options[0].label] }] })
    const h = harness({ ask: pickFirst, locale: 'zh' })
    try {
      const lane = await workedLane(h, 'Add feature')
      const landed = await h.service.land(h.agent, lane)
      expect(landed.state).toBe('landed')
      const card = h.asked[0][0]
      expect(card.header).toBe('Worktree 合并')
      expect(card.options.map((option) => option.label)).toEqual(['合并到 main（--no-ff）', '暂不合并'])
      expect(card.detail).toContain('验证：本仓库未启用')
      const cleaned = await h.service.askCleanup(h.agent, lane)
      expect(cleaned.state).toBe('kept')
      expect(h.asked[1][0].options.map((option) => option.label)).toEqual(['保留 worktree', '清理 worktree', '清理 worktree 和分支'])
      expect(h.asked[1][0].detail).toContain('.weir/worktrees/')
      expect(h.asked[1][0].detail).not.toContain(h.repo)
    } finally {
      h.cleanup()
    }
  })

  it('a user-issued land needs no card', async () => {
    const h = harness({ ask: () => { throw new Error('must not ask') } })
    try {
      const lane = await workedLane(h)
      expect((await h.service.land(h.agent, lane, { userApproved: true })).state).toBe('landed')
    } finally {
      h.cleanup()
    }
  })
})

describe('worktree lane service: cleanup and abandon', () => {
  const pick = (label) => (questions) => ({ answers: [{ id: questions[0].id, selected: [label] }] })

  it('cleanup copies scratch, removes the worktree, and deletes the merged branch', async () => {
    const h = harness({ ask: pick('Merge into main (--no-ff)') })
    try {
      const lane = await workedLane(h)
      const { path } = await laneOf(h, lane)
      mkdirSync(join(path, '.weir'), { recursive: true })
      writeFileSync(join(path, '.weir', 'notes.md'), 'notes')
      writeFileSync(join(h.repo, '.git', 'info', 'exclude'), `${readFileSync(join(h.repo, '.git', 'info', 'exclude'), 'utf8')}\n/.weir/\n`)
      await h.service.land(h.agent, lane)
      const cleaned = await h.service.cleanup(h.session, lane, 'all')
      expect(cleaned.state).toBe('cleaned')
      expect(existsSync(path)).toBe(false)
      expect(readFileSync(join(h.repo, '.weir', 'lanes', lane, 'notes.md'), 'utf8')).toBe('notes')
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toBe('')
    } finally {
      h.cleanup()
    }
  })

  it('keep leaves everything and frees the active slot', async () => {
    const h = harness({ ask: pick('Merge into main (--no-ff)') })
    try {
      const lane = await workedLane(h)
      await h.service.land(h.agent, lane)
      const kept = await h.service.cleanup(h.session, lane, 'keep')
      expect(kept.state).toBe('kept')
      expect(existsSync(kept.path)).toBe(true)
    } finally {
      h.cleanup()
    }
  })

  it('a blocked cleanup is not forced, is recorded concisely, and the typed --force retry clears the dirty lane', async () => {
    const h = harness({ ask: pick('Merge into main (--no-ff)') })
    try {
      const lane = await workedLane(h)
      await h.service.land(h.agent, lane)
      const { path } = await laneOf(h, lane)
      writeFileSync(join(path, 'stray.txt'), 'untracked')
      await h.service.cleanup(h.session, lane, 'worktree').then(
        () => expect('resolved').toBe('rejected'),
        (error) => {
          expect(error.code).toBe('REMOVE_BLOCKED')
          // concise reason, never the raw git fatal: text
          expect(error.message).not.toContain('fatal')
          expect(error.message).toContain('removal blocked: the worktree contains modified or untracked files (0 modified, 1 untracked)')
          expect(error.next).toEqual({ waitFor: 'user', hint: `the user retries with the explicit force override: /worktree clean ${lane} worktree --force` })
        },
      )
      // state unchanged, the blocked removal recorded, the worktree intact
      const record = await laneOf(h, lane)
      expect(record.state).toBe('landed')
      expect(record.cleanup.blocked).toContain('modified or untracked')
      expect(existsSync(path)).toBe(true)
      // the typed --force override is the user's escape door
      const forced = await h.service.cleanup(h.session, lane, 'worktree', { by: 'user', force: true })
      expect(forced.state).toBe('cleaned')
      expect(existsSync(path)).toBe(false)
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toContain(`weir/${lane}`)
      expect(h.audits.filter((entry) => entry.type === 'cleanup').at(-1).data.forced).toBe(true)
    } finally {
      h.cleanup()
    }
  })

  it('the cleanup card discloses dirty content and its destructive choice force-removes the dirty lane (对拍 clean)', async () => {
    const askBoth = (questions) => ({ answers: [{ id: questions[0].id, selected: [questions[0].id === 'merge' ? 'Merge into main (--no-ff)' : 'Remove worktree'] }] })
    const h = harness({ ask: askBoth })
    try {
      const lane = await workedLane(h)
      await h.service.land(h.agent, lane)
      const { path } = await laneOf(h, lane)
      writeFileSync(join(path, 'stray.txt'), 'untracked')
      const cleaned = await h.service.askCleanup(h.agent, lane)
      expect(cleaned.state).toBe('cleaned')
      const card = h.asked.at(-1)[0]
      expect(card.id).toBe('cleanup')
      expect(card.detail).toContain('⚠️ **Uncommitted content**')
      expect(card.detail).toContain('1 untracked')
      expect(card.options[1].description).toContain('destroyed')
      // the removal would have been BLOCKED without the informed force
      expect(existsSync(path)).toBe(false)
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toContain(`weir/${lane}`)
      expect(h.audits.filter((entry) => entry.type === 'cleanup').at(-1).data.forced).toBe(true)
      // a clean lane: no disclosure block, plain descriptions, no forced audit
      const h2 = harness({ ask: askBoth })
      try {
        const lane2 = await workedLane(h2, 'Clean lane')
        await h2.service.land(h2.agent, lane2)
        const cleaned2 = await h2.service.askCleanup(h2.agent, lane2)
        expect(cleaned2.state).toBe('cleaned')
        const card2 = h2.asked.at(-1)[0]
        expect(card2.detail).not.toContain('Uncommitted content')
        expect(card2.options[1].description).not.toContain('destroyed')
        expect(h2.audits.filter((entry) => entry.type === 'cleanup').at(-1).data.forced).toBe(undefined)
      } finally {
        h2.cleanup()
      }
    } finally {
      h.cleanup()
    }
  })

  it('abandon states the unmerged commits and force-deletes only on the user choice', async () => {
    const h = harness({ ask: pick('Remove worktree and branch') })
    try {
      const lane = await workedLane(h)
      const abandoned = await h.service.abandon(h.agent, lane)
      expect(abandoned.state).toBe('abandoned')
      expect(h.asked[0][0].detail).toContain('1 unmerged commit(s)')
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toBe('')
      const h2 = harness({ ask: pick('Cancel') })
      try {
        const lane2 = await workedLane(h2)
        expect((await h2.service.abandon(h2.agent, lane2)).state).toBe('landable')
      } finally {
        h2.cleanup()
      }
    } finally {
      h.cleanup()
    }
  })

  it('the abandon card discloses dirty content and a destructive choice force-removes the dirty lane', async () => {
    const h = harness({ ask: pick('Remove worktree and branch') })
    try {
      const lane = await workedLane(h)
      const { path } = await laneOf(h, lane)
      writeFileSync(join(path, 'stray.txt'), 'untracked')
      const abandoned = await h.service.abandon(h.agent, lane)
      expect(abandoned.state).toBe('abandoned')
      const card = h.asked[0][0]
      expect(card.detail).toContain('⚠️ **Uncommitted content**')
      expect(card.detail).toContain('1 untracked')
      expect(card.options[2].description).toContain('uncommitted content')
      // the removal would have been BLOCKED without the informed force
      expect(existsSync(path)).toBe(false)
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toBe('')
      expect(h.audits.filter((entry) => entry.type === 'abandon').at(-1).data.forced).toBe(true)
    } finally {
      h.cleanup()
    }
  })

  it('records partial abandon when Git removes the worktree but refuses to delete the branch', async () => {
    const h = harness({ ask: pick('Remove worktree and branch') })
    try {
      const id = await workedLane(h)
      const { path, branch } = await laneOf(h, id)
      const head = sh(path, 'rev-parse', 'HEAD')
      mkdirSync(join(path, '.weir'))
      writeFileSync(join(path, '.weir', 'scratch.txt'), 'keep this scratch')
      // Git itself refuses to delete the locked ref, after successful removal.
      writeFileSync(join(h.repo, '.git', 'refs', 'heads', `${branch}.lock`), '')

      await assert.rejects(h.service.abandon(h.agent, id), { code: 'GIT_FAILED' })
      const record = await laneOf(h, id)
      assert.equal(record.state, 'abandoned')
      assert.equal(record.cleanup.mode, 'worktree')
      assert.equal(record.cleanup.blocked, undefined)
      assert.equal(readFileSync(join(record.cleanup.scratch, 'scratch.txt'), 'utf8'), 'keep this scratch')
      assert.equal(existsSync(path), false)
      assert.equal(sh(h.repo, 'rev-parse', `refs/heads/${branch}`), head)
      assert.equal(h.audits.filter(({ type }) => type === 'abandon').length, 1)
      assert.equal(existsSync(join(h.repo, '.weir', 'worktrees', '.lock')), false)
    } finally { h.cleanup() }
  })

  it('a typed-mode abandon on a dirty lane is blocked and never forced', async () => {
    const h = harness()
    try {
      const lane = await workedLane(h)
      const { path } = await laneOf(h, lane)
      writeFileSync(join(path, 'stray.txt'), 'untracked')
      await h.service.abandon(h.agent, lane, { mode: 'worktree' }).then(
        () => expect('resolved').toBe('rejected'),
        (error) => {
          expect(error.code).toBe('REMOVE_BLOCKED')
          expect(error.message).not.toContain('fatal')
          expect(error.message).toContain('modified or untracked')
          expect(error.next.hint).toContain(`/worktree clean ${lane} worktree --force`)
        },
      )
      expect(h.asked).toHaveLength(0) // the typed path never shows a card
      const record = await laneOf(h, lane)
      expect(record.state).toBe('abandoned')
      expect(record.cleanup.mode).toBe('keep')
      expect(record.cleanup.blocked).toContain('modified or untracked')
      expect(existsSync(path)).toBe(true)
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toContain(`weir/${lane}`)
    } finally {
      h.cleanup()
    }
  })

  it('an auto-approved abandon blocked by dirty content is only recorded and reported; clean --force clears it (the it-lane-087 shape)', async () => {
    const h = harness({ approveMode: 'auto-clean', ask: () => { throw new Error('must not ask in auto mode') } })
    try {
      const lane = await workedLane(h)
      const { path } = await laneOf(h, lane)
      writeFileSync(join(path, 'stray.txt'), 'untracked')
      await h.service.abandon(h.agent, lane).then(
        () => expect('resolved').toBe('rejected'),
        (error) => {
          expect(error.code).toBe('REMOVE_BLOCKED')
          expect(error.message).not.toContain('fatal')
          expect(error.next.hint).toContain(`/worktree clean ${lane} all --force`)
        },
      )
      expect(h.asked).toHaveLength(0)
      // automatic removal is never forced: abandoned + keep + blocked
      const record = await laneOf(h, lane)
      expect(record.state).toBe('abandoned')
      expect(record.cleanup.mode).toBe('keep')
      expect(record.cleanup.blocked).toContain('modified or untracked')
      expect(existsSync(path)).toBe(true)
      expect(h.audits.filter((entry) => entry.type === 'abandon').at(-1).data.forced).toBe(undefined)
      // the typed --force retry is the escape door; the unmerged branch is
      // still protected by the safe `branch -d` (unchanged semantics)
      const cleaned = await h.service.cleanup(h.session, lane, 'all', { by: 'user', force: true })
      // an abandoned lane stays `abandoned` (existing semantics): the cleanup
      // record flips to the chosen mode and the worktree is gone
      expect(cleaned.state).toBe('abandoned')
      expect(cleaned.summary).toContain('removed')
      const cleared = await laneOf(h, lane)
      expect(cleared.cleanup.mode).toBe('all')
      expect(cleared.cleanup.blocked).toBe(undefined)
      expect(existsSync(path)).toBe(false)
      expect(cleaned.summary).toContain(`kept weir/${lane}`)
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toContain(`weir/${lane}`)
    } finally {
      h.cleanup()
    }
  })
})

describe('worktree lane service: reconciliation and views', () => {
  it('marks a hand-deleted lane missing and leaves unmanaged worktrees alone', async () => {
    const h = harness()
    try {
      const { lane, path } = await h.service.open(h.session, { title: 'gone' })
      sh(h.repo, 'worktree', 'remove', path)
      sh(h.repo, 'worktree', 'add', '-q', '-b', 'manual', join(h.repo, '.weir', 'worktrees', 'manual'))
      const view = await h.service.view(h.session)
      expect(view.lanes.find((entry) => entry.id === lane).state).toBe('abandoned')
      expect(view.lanes.find((entry) => entry.id === lane).reason).toBe('missing')
      expect(view.unmanaged).toHaveLength(1)
      expect(existsSync(join(h.repo, '.weir', 'worktrees', 'manual'))).toBe(true)
    } finally {
      h.cleanup()
    }
  })

  it('the view reports repo facts, counts, next steps, and legal actions', async () => {
    const h = harness()
    try {
      const lane = await workedLane(h)
      const view = await h.service.view(h.session)
      expect(view.available).toBe(true)
      expect(view.repo.branch).toBe('main')
      expect(view.repo.exclude).toBe(true)
      expect(view.repo.verification.enabled).toBe(false)
      const entry = view.lanes[0]
      expect(entry.id).toBe(lane)
      expect(entry.ahead).toBe(1)
      expect(entry.stat).toEqual({ files: 1, added: 1, removed: 0 })
      expect(entry.actions.land).toEqual({ enabled: true })
      expect(entry.actions.clean.enabled).toBe(false)
      expect(view.ownedBySession).toEqual([lane])
      expect(h.service.board(h.session)).toContain(`${lane} · landable`)
    } finally {
      h.cleanup()
    }
  })

  it('the view reports an unavailable repository instead of throwing', async () => {
    const h = harness()
    try {
      const view = await h.service.view({ id: 'x', header: { cwd: h.root } })
      expect(view.available).toBe(false)
      expect(view.error.code).toBe('NOT_A_REPO')
    } finally {
      h.cleanup()
    }
  })

  it('rebuilds a corrupt ledger only on explicit request', async () => {
    const h = harness()
    try {
      const { lane } = await h.service.open(h.session, { title: 'rebuild me' })
      writeFileSync(join(h.repo, '.weir', 'worktrees', 'lanes.json'), 'garbage')
      await h.service.open(h.session, { title: 'x' }).then(() => expect(1).toBe(0), (error) => expect(error.code).toBe('LEDGER_CORRUPT'))
      const outcome = await h.service.reconcile(h.session, { rebuild: true })
      expect(outcome.rebuilt).toEqual([lane])
      expect((await laneOf(h, lane)).state).toBe('working')
    } finally {
      h.cleanup()
    }
  })

  it('suggests verification commands without writing them, and writes only on request', async () => {
    const h = harness()
    try {
      writeFileSync(join(h.repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
      const suggestions = await h.service.initSuggestions(h.session)
      expect(suggestions.suggested.check).toEqual([{ name: 'test', run: 'npm run test' }])
      expect(existsSync(suggestions.file)).toBe(false)
      const written = await h.service.writeConfig(h.session, { check: suggestions.suggested.check })
      expect(JSON.parse(readFileSync(written.file, 'utf8')).check[0].run).toBe('npm run test')
      expect(sh(h.repo, 'status', '--porcelain')).toBe('?? package.json')
    } finally {
      h.cleanup()
    }
  })
})

describe('worktree lane service: watches', () => {
  const hitNotices = (h) => h.notices.filter((entry) => entry.text.includes('[worktree] watch hit'))
  const expiredNotices = (list) => list.filter((entry) => entry.text.includes('[worktree] watch expired'))
  const watchesOf = async (h, lane) => (await (await h.service.repoFor(h.repo)).ledger.read()).watches.filter((entry) => entry.laneId === lane)

  it('subscribes, hits exactly once on the first target state, and never notifies again', async () => {
    const clock = fakeClock()
    const h = harness({ clock })
    try {
      const opened = await h.service.open(h.session, { title: 'Watch target' })
      const bound = await h.service.prepareBind(h.session, opened.lane, { readOnly: false })
      await bound.commit('child-1')
      const subscribed = await h.service.watch(h.session, { lane: opened.lane, states: ['no-commits', 'landable'] })
      expect(subscribed.state).toBe('working')
      expect(subscribed.watch.lane).toBe(opened.lane)
      expect(subscribed.watch.states).toEqual(['no-commits', 'landable'])
      // expiresAt is frozen at subscribe time from the default 360-minute timeout.
      expect(subscribed.watch.expiresAt).toBe(clock.value + 360 * 60_000)
      expect(subscribed.summary).toContain('watching for no-commits, landable')
      expect(await watchesOf(h, opened.lane)).toHaveLength(1)
      expect(clock.timers.size).toBe(1)

      // The settle lands on no-commits: the watch hits and is consumed.
      await h.service.childSettled('child-1', h.session)
      expect(hitNotices(h)).toHaveLength(1)
      expect(hitNotices(h)[0].sessionId).toBe('main-1')
      expect(hitNotices(h)[0].text).toContain(`lane ${opened.lane} reached no-commits`)
      expect(hitNotices(h)[0].text).toContain('next:')
      expect(await watchesOf(h, opened.lane)).toHaveLength(0)
      expect(clock.timers.size).toBe(0)

      // A later transition into ANOTHER target state (landable) notifies nobody.
      const bound2 = await h.service.prepareBind(h.session, opened.lane, { readOnly: false })
      await bound2.commit('child-2')
      writeFileSync(join(opened.path, 'feature.txt'), 'feature\n')
      sh(opened.path, 'add', '.')
      sh(opened.path, 'commit', '-qm', 'work')
      await h.service.childSettled('child-2', h.session)
      expect((await laneOf(h, opened.lane)).state).toBe('landable')
      expect(hitNotices(h)).toHaveLength(1)
    } finally {
      h.cleanup()
    }
  })

  it('delivers the hit to the SUBSCRIBING session, not the lane owner', async () => {
    const h = harness()
    try {
      const opened = await h.service.open(h.session, { title: 'Cross session' })
      const bound = await h.service.prepareBind(h.session, opened.lane, { readOnly: false })
      await bound.commit('child-1')
      const subscriber = { id: 'sub-2', header: { cwd: h.repo } }
      await h.service.watch(subscriber, { lane: opened.lane, states: ['no-commits'] })
      await h.service.childSettled('child-1', h.session)
      expect(hitNotices(h)).toHaveLength(1)
      expect(hitNotices(h)[0].sessionId).toBe('sub-2')
    } finally {
      h.cleanup()
    }
  })

  it('preserves the existing watch on invalid subscriptions and describes all alternatives', async () => {
    const h = harness()
    try {
      const { lane } = await h.service.open(h.session, { title: 'Watch' })
      const tool = createWorktreeTools(h.service).find(t => t.name === 'worktree_watch')
      const watch = states => tool.execute(Object.freeze({ lane, states }), { agent: h.agent })
      await watch(['landable', 'landable'])
      const before = await watchesOf(h, lane)
      assert.deepEqual(before[0].states, ['landable'])
      for (const states of [[], null, ['ready', 'ready', 'working', 'SECRET']]) {
        await assert.rejects(watch(states), error => {
          assert.match(error.message, /UNWATCHABLE_STATE.*worktree_watch.*states.*unchanged.*landable/is)
          if (states?.length) assert.match(error.message, /states\[2\].*states\[3\]/)
          assert.doesNotMatch(error.message, /SECRET/)
          return true
        })
        assert.deepEqual(await watchesOf(h, lane), before)
      }
      assert.equal((await watch(['ready', 'ready'])).hit, 'ready')
      const { states, timeout } = tool.parameters.properties
      assert.equal(timeout, undefined)
      assert.equal(states.minItems, 1)
      assert.deepEqual(states.items.enum, ['setup-failed', 'ready', 'dirty', 'no-commits', 'branch-moved', 'check-failed', 'landable', 'conflicted', 'declined', 'landed', 'kept', 'cleaned', 'abandoned'])
    } finally { h.cleanup() }
  })

  it('hits immediately when the lane already sits in a target state, storing nothing', async () => {
    const h = harness()
    try {
      const opened = await h.service.open(h.session, { title: 'Already ready' })
      const result = await h.service.watch(h.session, { lane: opened.lane, states: ['ready', 'landable'] })
      expect(result.hit).toBe('ready')
      expect(result.watch).toBeUndefined()
      expect(result.summary).toContain('already ready')
      expect(hitNotices(h)).toHaveLength(1)
      expect(hitNotices(h)[0].sessionId).toBe('main-1')
      expect(await watchesOf(h, opened.lane)).toHaveLength(0)
      expect(h.audits.find((entry) => entry.type === 'watch')?.data.outcome).toBe('hit-immediate')
    } finally {
      h.cleanup()
    }
  })

  it('refuses empty and transient target states with UNWATCHABLE_STATE and creates nothing', async () => {
    const h = harness()
    try {
      const opened = await h.service.open(h.session, { title: 'No transient' })
      await h.service.watch(h.session, { lane: opened.lane, states: ['working'] }).then(
        () => expect('accepted').toBe('refused'),
        (error) => {
          expect(error.code).toBe('UNWATCHABLE_STATE')
          expect(error.data.watchable).toContain('landable')
          expect(error.data.watchable).not.toContain('working')
        },
      )
      await h.service.watch(h.session, { lane: opened.lane, states: [] }).then(
        () => expect('accepted').toBe('refused'),
        (error) => expect(error.code).toBe('UNWATCHABLE_STATE'),
      )
      await h.service.watch(h.session, { lane: 'nope', states: ['landable'] }).then(
        () => expect('accepted').toBe('refused'),
        (error) => expect(error.code).toBe('UNKNOWN_LANE'),
      )
      expect(await watchesOf(h, opened.lane)).toHaveLength(0)
    } finally {
      h.cleanup()
    }
  })

  it('a repeated subscribe replaces the old watch (states and deadline follow the new one)', async () => {
    const clock = fakeClock()
    const h = harness({ clock })
    try {
      const opened = await h.service.open(h.session, { title: 'Replace me' })
      const first = await h.service.watch(h.session, { lane: opened.lane, states: ['landable'] })
      clock.value += 60_000
      const second = await h.service.watch(h.session, { lane: opened.lane, states: ['abandoned'] })
      const watches = await watchesOf(h, opened.lane)
      expect(watches).toHaveLength(1)
      expect(watches[0].states).toEqual(['abandoned'])
      expect(watches[0].expiresAt).toBe(second.watch.expiresAt)
      expect(watches[0].expiresAt).toBeGreaterThan(first.watch.expiresAt)
      // the old timer was disarmed; exactly one timer survives
      expect(clock.timers.size).toBe(1)
      const subscribeAudits = h.audits.filter((entry) => entry.type === 'watch' && entry.data.outcome === 'subscribed')
      expect(subscribeAudits).toHaveLength(2)
      expect(subscribeAudits[0].data.replaced).toBe(null)
      expect(typeof subscribeAudits[1].data.replaced).toBe('string')
    } finally {
      h.cleanup()
    }
  })

  it('expires with exactly one notice (the watch single delivery) and audits the removal', async () => {
    const clock = fakeClock()
    const h = harness({ clock })
    try {
      const opened = await h.service.open(h.session, { title: 'Slow lane' })
      const subscribed = await h.service.watch(h.session, { lane: opened.lane, states: ['landable'] })
      clock.value = subscribed.watch.expiresAt
      clock.fire()
      await until(() => expiredNotices(h.notices).length === 1)
      const notice = expiredNotices(h.notices)[0]
      expect(notice.sessionId).toBe('main-1')
      expect(notice.text).toContain(`lane ${opened.lane}`)
      expect(notice.text).toContain('landable')
      expect(await watchesOf(h, opened.lane)).toHaveLength(0)
      const audit = h.audits.find((entry) => entry.type === 'watch' && entry.data.outcome === 'expired')
      expect(audit?.data.lane).toBe(opened.lane)
      // nothing else arrives afterwards
      clock.fire(true)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(expiredNotices(h.notices)).toHaveLength(1)
    } finally {
      h.cleanup()
    }
  })

  it('two service instances racing one expiry deliver exactly once', async () => {
    const clock = fakeClock()
    const h = harness({ clock })
    try {
      const opened = await h.service.open(h.session, { title: 'Raced expiry' })
      const subscribed = await h.service.watch(h.session, { lane: opened.lane, states: ['landable'] })
      // A second host instance sharing this repository learns the watch and
      // arms its own timer for it.
      const other = secondInstance(h, { clock, pid: 4242 })
      await other.service.refresh(await other.service.repoFor(h.repo))
      expect(clock.timers.size).toBe(2)
      clock.value = subscribed.watch.expiresAt
      clock.fire(true)
      await until(() => expiredNotices(h.notices).length + expiredNotices(other.notices).length >= 1)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(expiredNotices(h.notices).length + expiredNotices(other.notices).length).toBe(1)
      expect(await watchesOf(h, opened.lane)).toHaveLength(0)
    } finally {
      h.cleanup()
    }
  })

  it('prunes watches expired during downtime silently + audited on the next load (no delivery, no hit)', async () => {
    const clock = fakeClock()
    const h = harness({ clock })
    try {
      const opened = await h.service.open(h.session, { title: 'Downtime' })
      const subscribed = await h.service.watch(h.session, { lane: opened.lane, states: ['landable'] })
      // The host goes down before the immediate-hit-less watch matures; its
      // timers never fire. The deadline passes during the downtime.
      clock.value = subscribed.watch.expiresAt + 1
      // A fresh instance (fresh timer registry) loads the repository.
      const revived = secondInstance(h, { clock })
      await revived.service.refresh(await revived.service.repoFor(h.repo))
      expect(await watchesOf(h, opened.lane)).toHaveLength(0)
      expect(expiredNotices(revived.notices)).toHaveLength(0)
      expect(hitNotices(h)).toHaveLength(0)
      const pruned = revived.audits.filter((entry) => entry.type === 'watch' && entry.data.outcome === 'pruned')
      expect(pruned).toHaveLength(1)
      expect(pruned[0].data.lane).toBe(opened.lane)
      // the pruned watch does not hit on later transitions either
      const lane = await laneOf(h, opened.lane)
      expect(lane.state).toBe('ready')
      expect(await watchesOf(h, opened.lane)).toHaveLength(0)
    } finally {
      h.cleanup()
    }
  })

  it('exposes the watch count on the board and in the view', async () => {
    const h = harness()
    try {
      const opened = await h.service.open(h.session, { title: 'Counted' })
      expect(h.service.board(h.session)).not.toContain('watching')
      await h.service.watch(h.session, { lane: opened.lane, states: ['landable', 'abandoned'] })
      const subscriber = { id: 'sub-2', header: { cwd: h.repo } }
      await h.service.watch(subscriber, { lane: opened.lane, states: ['landed'] })
      expect(h.service.board(h.session)).toContain(`${opened.lane} · ready · 2 watching`)
      const view = await h.service.view(h.session)
      const entry = view.lanes.find((lane) => lane.id === opened.lane)
      expect(entry.watchCount).toBe(2)
      expect(entry.watchStates).toEqual(['landable', 'abandoned', 'landed'])
    } finally {
      h.cleanup()
    }
  })
})

describe('worktree lane service: auto-approve modes', () => {
  const approve = (questions) => ({ answers: [{ id: questions[0].id, selected: [questions[0].options[0].label] }] })
  const mustNotAsk = () => { throw new Error('must not ask in auto mode') }
  const auditOf = (h, type) => h.audits.filter((entry) => entry.type === type)

  it('auto-clean land merges with no card, cleans with mode all, and audits the auto marker', async () => {
    const h = harness({ approveMode: 'auto-clean', approveModeSource: 'session', ask: mustNotAsk })
    try {
      const lane = await workedLane(h, 'Auto clean')
      const landed = await h.service.land(h.agent, lane)
      expect(landed.state).toBe('landed')
      expect(landed.cleanup.state).toBe('cleaned')
      expect(landed.cleanup.summary).toContain('removed')
      expect(landed.cleanup.summary).toContain(`deleted weir/${lane}`)
      expect(h.asked).toHaveLength(0)
      const record = await laneOf(h, lane)
      expect(record.state).toBe('cleaned')
      expect(existsSync(landed.path)).toBe(false)
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toBe('')
      expect(sh(h.repo, 'log', '-1', '--format=%s')).toBe(`merge(lane): Auto clean (${lane})`)
      const landAudit = auditOf(h, 'land').at(-1)
      expect(landAudit.data.auto).toBe(true)
      expect(landAudit.data.approveMode).toBe('auto-clean')
      expect(landAudit.data.by).toBe('host')
      const cleanupAudit = auditOf(h, 'cleanup').at(-1)
      expect(cleanupAudit.data.by).toBe('host')
      expect(cleanupAudit.data.auto).toBe(true)
      expect(cleanupAudit.data.approveMode).toBe('auto-clean')
      expect(cleanupAudit.data.mode).toBe('all')
    } finally {
      h.cleanup()
    }
  })

  it('auto-keep land removes the worktree but keeps the merged branch', async () => {
    const h = harness({ approveMode: 'auto-keep', approveModeSource: 'session', ask: mustNotAsk })
    try {
      const lane = await workedLane(h, 'Auto keep')
      const landed = await h.service.land(h.agent, lane)
      expect(landed.state).toBe('landed')
      expect(landed.cleanup.state).toBe('cleaned')
      expect(h.asked).toHaveLength(0)
      expect((await laneOf(h, lane)).state).toBe('cleaned')
      expect(existsSync(landed.path)).toBe(false)
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toContain(`weir/${lane}`)
      const cleanupAudit = auditOf(h, 'cleanup').at(-1)
      expect(cleanupAudit.data.mode).toBe('worktree')
      expect(cleanupAudit.data.auto).toBe(true)
      expect(cleanupAudit.data.approveMode).toBe('auto-keep')
    } finally {
      h.cleanup()
    }
  })

  it('the conflict precheck still wins in auto mode: no merge, no card, main untouched', async () => {
    const h = harness({ approveMode: 'auto-clean', ask: mustNotAsk })
    try {
      const lane = await workedLane(h, 'conflict', 'a.txt', 'lane\n')
      writeFileSync(join(h.repo, 'a.txt'), 'main\n')
      sh(h.repo, 'commit', '-qam', 'main change')
      const head = sh(h.repo, 'rev-parse', 'HEAD')
      const outcome = await h.service.land(h.agent, lane)
      expect(outcome.state).toBe('conflicted')
      expect(outcome.conflicts).toEqual(['a.txt'])
      expect(h.asked).toHaveLength(0)
      expect(sh(h.repo, 'rev-parse', 'HEAD')).toBe(head)
      expect((await laneOf(h, lane)).state).toBe('conflicted')
    } finally {
      h.cleanup()
    }
  })

  it('a blocked auto cleanup stays landed and reports the blocking path instead of a false success', async () => {
    const h = harness({ approveMode: 'auto-clean', ask: mustNotAsk })
    try {
      const lane = await workedLane(h, 'Blocked cleanup')
      const { path } = await laneOf(h, lane)
      writeFileSync(join(path, 'stray.txt'), 'untracked')
      const landed = await h.service.land(h.agent, lane)
      expect(landed.state).toBe('landed')
      expect(landed.cleanup.error).toContain('REMOVE_BLOCKED')
      // the auto path never forces; the concise reason names the dirty content
      // and the recorded next names the exact typed --force retry
      expect(landed.cleanup.error).not.toContain('fatal')
      expect(landed.cleanup.error).toContain('modified or untracked')
      expect(landed.cleanup.next).toEqual({ waitFor: 'user', hint: `the user retries with the explicit force override: /worktree clean ${lane} all --force` })
      expect((await laneOf(h, lane)).cleanup.blocked).toContain('modified or untracked')
      expect((await laneOf(h, lane)).state).toBe('landed')
      expect(existsSync(path)).toBe(true)
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toContain(`weir/${lane}`)
    } finally {
      h.cleanup()
    }
  })

  it('auto-mode land through the tool surface returns the result shape the tool wrapper needs', async () => {
    const h = harness({ approveMode: 'auto-clean', approveModeSource: 'session', ask: mustNotAsk })
    try {
      const lane = await workedLane(h, 'Tool surface')
      const tool = createWorktreeTools(h.service).find((entry) => entry.name === 'worktree_land')
      const value = await tool.execute({ lane }, { agent: h.agent, signal: new AbortController().signal })
      expect(value.lane).toBe(lane)
      expect(value.state).toBe('landed')
      expect(typeof value.summary).toBe('string')
      expect(value.summary).toContain('merged')
      expect(value.summary).toContain(value.merge.commit.slice(0, 7))
      expect(value.summary).toContain('cleanup')
      expect(value.cleanup.state).toBe('cleaned')
      expect(value.cleanup.summary).toContain('removed')
      expect(value.next).toBeNull()
      // the runtime persists presentationMeta as JSON: an undefined value is dropped
      const meta = tool.output.presentationMeta({}, value)
      expect(JSON.parse(JSON.stringify(meta))).toEqual(meta)
      expect(meta.worktree.lane).toBe(lane)
      expect(meta.worktree.summary).toBe(value.summary)
      expect(meta.worktree.cleanup).toEqual(value.cleanup)
    } finally {
      h.cleanup()
    }
  })

  it('a blocked auto cleanup through the tool surface reports the blocking path in result shape', async () => {
    const h = harness({ approveMode: 'auto-clean', ask: mustNotAsk })
    try {
      const lane = await workedLane(h, 'Blocked surface')
      const { path } = await laneOf(h, lane)
      writeFileSync(join(path, 'stray.txt'), 'untracked')
      const tool = createWorktreeTools(h.service).find((entry) => entry.name === 'worktree_land')
      const value = await tool.execute({ lane }, { agent: h.agent, signal: new AbortController().signal })
      expect(value.lane).toBe(lane)
      expect(value.state).toBe('landed')
      expect(value.summary).toContain('merged')
      expect(value.summary).toContain('blocked')
      expect(value.cleanup.error).toContain('REMOVE_BLOCKED')
      expect((await laneOf(h, lane)).state).toBe('landed')
      expect(existsSync(path)).toBe(true)
      const meta = tool.output.presentationMeta({}, value)
      expect(JSON.parse(JSON.stringify(meta))).toEqual(meta)
      expect(meta.worktree.lane).toBe(lane)
    } finally {
      h.cleanup()
    }
  })

  it('auto-mode abandon through the tool surface is result-shaped too (sibling contract)', async () => {
    const h = harness({ approveMode: 'auto-keep', ask: mustNotAsk })
    try {
      const lane = await workedLane(h, 'Abandon surface')
      const tool = createWorktreeTools(h.service).find((entry) => entry.name === 'worktree_abandon')
      const value = await tool.execute({ lane }, { agent: h.agent, signal: new AbortController().signal })
      expect(value.lane).toBe(lane)
      expect(value.state).toBe('abandoned')
      expect(typeof value.summary).toBe('string')
      expect(value.summary).toContain('removed')
      const meta = tool.output.presentationMeta({}, value)
      expect(JSON.parse(JSON.stringify(meta))).toEqual(meta)
      expect(meta.worktree.lane).toBe(lane)
    } finally {
      h.cleanup()
    }
  })

  it('auto-clean abandon discards unmerged commits with no card and states the count', async () => {
    const h = harness({ approveMode: 'auto-clean', approveModeSource: 'session', ask: mustNotAsk })
    try {
      const opened = await h.service.open(h.session, { title: 'Three commits' })
      const bound = await h.service.prepareBind(h.session, opened.lane, { readOnly: false })
      await bound.commit('child-1')
      for (const file of ['one.txt', 'two.txt', 'three.txt']) {
        writeFileSync(join(opened.path, file), `${file}\n`)
        sh(opened.path, 'add', '.')
        sh(opened.path, 'commit', '-qm', file)
      }
      await h.service.childSettled('child-1', h.session)
      const abandoned = await h.service.abandon(h.agent, opened.lane)
      expect(abandoned.state).toBe('abandoned')
      expect(abandoned.summary).toContain('3 unmerged commit(s) discarded')
      expect(abandoned.summary).toContain('removed')
      expect(h.asked).toHaveLength(0)
      expect(existsSync(abandoned.path)).toBe(false)
      expect(sh(h.repo, 'branch', '--list', `weir/${opened.lane}`)).toBe('')
      const abandonAudit = auditOf(h, 'abandon').at(-1)
      expect(abandonAudit.data.auto).toBe(true)
      expect(abandonAudit.data.approveMode).toBe('auto-clean')
      expect(abandonAudit.data.by).toBe('host')
    } finally {
      h.cleanup()
    }
  })

  it('auto-keep abandon removes the worktree and keeps the branch', async () => {
    const h = harness({ approveMode: 'auto-keep', ask: mustNotAsk })
    try {
      const lane = await workedLane(h, 'Keep branch')
      const abandoned = await h.service.abandon(h.agent, lane)
      expect(abandoned.state).toBe('abandoned')
      expect(abandoned.summary).toContain('removed')
      expect(h.asked).toHaveLength(0)
      expect(existsSync(abandoned.path)).toBe(false)
      expect(sh(h.repo, 'branch', '--list', `weir/${lane}`)).toContain(`weir/${lane}`)
    } finally {
      h.cleanup()
    }
  })

  it('a disputed binding falls back to the force-reclaim card even in auto mode', async () => {
    const h = harness({
      approveMode: 'auto-clean',
      bindingLiveness: async () => ({ childAlive: false, ownerAlive: false, terminalEvidence: null }),
      ask: (questions) => ({ answers: [{ id: questions[0].id, selected: ['Cancel'] }] }),
    })
    try {
      const opened = await h.service.open(h.session, { title: 'Disputed' })
      const bound = await h.service.prepareBind(h.session, opened.lane, { readOnly: false })
      await bound.commit('child-1')
      const outcome = await h.service.abandon(h.agent, opened.lane)
      expect(outcome.state).toBe('working')
      expect(outcome.summary).toContain('not abandoned: the user cancelled')
      expect(h.asked).toHaveLength(1)
      const card = h.asked[0][0]
      expect(card.id).toBe('abandon')
      expect(card.options.map((option) => option.label)).toEqual(['Force-reclaim the binding', 'Cancel'])
      expect(card.detail).toContain('child-1')
      expect(card.detail).toContain('no terminal evidence')
      expect(existsSync(opened.path)).toBe(true)
      expect(sh(h.repo, 'branch', '--list', `weir/${opened.lane}`)).toContain(`weir/${opened.lane}`)
    } finally {
      h.cleanup()
    }
  })

  it('manual mode keeps the card path byte-identical: ask, land, then the cleanup card', async () => {
    const h = harness({ approveMode: 'manual', ask: approve })
    try {
      const lane = await workedLane(h, 'Manual still manual')
      const landed = await h.service.land(h.agent, lane)
      expect(landed.state).toBe('landed')
      expect(landed.cleanup).toBeUndefined()
      expect(h.asked).toHaveLength(1)
      expect(h.asked[0][0].id).toBe('merge')
      expect((await laneOf(h, lane)).state).toBe('landed')
      const cleaned = await h.service.askCleanup(h.agent, lane)
      expect(cleaned.state).toBe('kept')
      const landAudit = auditOf(h, 'land').at(-1)
      expect(landAudit.data.auto).toBeUndefined()
    } finally {
      h.cleanup()
    }
  })

  it('the view reports the effective approve mode and its source', async () => {
    const auto = harness({ approveMode: 'auto-keep', approveModeSource: 'session' })
    try {
      const view = await auto.service.view(auto.session)
      expect(view.approveMode).toBe('auto-keep')
      expect(view.approveModeSource).toBe('session')
    } finally {
      auto.cleanup()
    }
    const plain = harness()
    try {
      const view = await plain.service.view(plain.session)
      expect(view.approveMode).toBe('manual')
      expect(view.approveModeSource).toBe('global')
    } finally {
      plain.cleanup()
    }
  })
})

it('checks verification_only before reading the view or starting a check', async () => {
  const calls = []
  const tool = createWorktreeTools({
    async view() { calls.push('view'); return {} },
    async check(session, lane, options) { calls.push(options.verificationOnly); return {} },
  }).find(t => t.name === 'worktree_check')
  const run = options => tool.execute({ lane: 'test', ...options }, { agent: { session: {} } })
  for (const verification_only of ['true', 'false', null, 1]) {
    await assert.rejects(run({ verification_only }), /WORKTREE_CHECK_INVALID_ARGUMENTS.*verification_only.*boolean.*No check/)
  }
  assert.deepEqual(calls, [])
  await run({})
  await run({ verification_only: false })
  await run({ verification_only: true })
  assert.deepEqual(calls, ['view', false, 'view', false, 'view', true])
})
