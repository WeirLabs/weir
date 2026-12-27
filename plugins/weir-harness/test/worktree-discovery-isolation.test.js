import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { apply } from '../src/worktree/index.js'
import { attachLaneGuard } from '../src/worktree/guard.js'
import { makeRepo, nodeGitRun, sh } from './helpers/worktree-fixtures.js'

async function fixture(t) {
  const { repo, cleanup } = makeRepo()
  const parent = id => ({ id, session: { id, header: { cwd: repo } } })
  const a = parent('first'), b = parent('second'), tools = {}, hooks = {}
  let enabled = true, changed
  const services = {
    agents: { get: id => [a, b].find(agent => agent.id === id) },
    weirSettings: { get: () => ({ enabled, autoSetup: false }), onChange(fn) { changed = fn } },
    sessionProjections: { getProjections: () => ({ values: { weirWorktree: { mode: false, approve: null } },
      meta: { weirWorktree: { registered: true } } }) },
  }
  let lanes, afterList
  const close = apply({
    get: name => services[name], emit() {}, reflect: { provide(name, service) { lanes = service } },
    tools: { register(tool) { tools[tool.name] = tool } }, systemPrompt: { section() {}, variable() {} },
    subprocess: {
      async resolveExecutable() { return '/mock/git' },
      spawn({ argv, cwd }) {
        const stdout = new PassThrough(), stderr = new PassThrough()
        const args = argv.slice(3)
        const done = nodeGitRun(['git', ...args], { cwd }).then(result => {
          stdout.end(result.stdout); stderr.end(result.stderr)
          if (args[0] === 'worktree' && args[1] === 'list' && !result.code) {
            const callback = afterList
            afterList = undefined
            callback?.()
          }
          return { exitCode: result.code }
        })
        return { stdout, stderr, done }
      },
    },
  })
  let closed = false
  function dispose() { if (!closed) close(); closed = true }
  t.after(() => { dispose(); cleanup() })
  const open = agent => tools.worktree_open.execute({ title: agent.id, scope: [`${agent.id}.txt`] }, { agent })
  const first = await open(a), second = await open(b)
  const binding = await lanes.prepareBind(b.session, second.lane, { readOnly: false })
  const writer = { ...parent('writer'), ctx: {
    on(name, fn) { hooks[name] = fn }, tools: { guard(fn) { hooks.guard = fn } },
  } }
  await binding.commit(writer.id)
  t.after(attachLaneGuard(writer, binding.spec))
  async function write(file, afterGuard) {
    const exec = { agent: writer, name: 'write', arguments: { file_path: join(second.path, file) } }
    await hooks['tools/pre-execute'](exec, () => {})
    const refusal = hooks.guard(exec)
    if (refusal !== undefined) return refusal
    afterGuard?.()
    return hooks['tools/execute'](exec, () => 'executed')
  }
  const snapshot = () => [readFileSync(join(repo, '.weir', 'worktrees', 'lanes.json')), sh(repo, 'rev-parse', 'HEAD')]
  const check = signal => tools.worktree_check.execute({ lane: first.lane }, { agent: a, signal })
  return { repo, a, write, snapshot, check, dispose, disable() { enabled = false; changed() }, onList(fn) { afterList = fn } }
}

test('same-ID session replacement cancels discovery without revoking another lane writer', async t => {
  const h = await fixture(t), original = h.a.session
  const { signal } = new AbortController()
  assert.equal(await h.write('second.txt'), 'executed')
  const before = h.snapshot()
  h.onList(() => { h.a.session = { ...original } })
  await assert.rejects(h.check(signal), { code: 'CANCELLED' })
  assert.notEqual(h.a.session, original)
  assert.equal(signal.aborted, false)
  assert.deepEqual(h.snapshot(), before)
  assert.equal(await h.write('second.txt'), 'executed')
  assert.match(await h.write('first.txt'), /outside the lane scope/)
})

test('aborting only the checking session preserves the original guard', async t => {
  const h = await fixture(t), controller = new AbortController()
  h.onList(() => controller.abort())
  await assert.rejects(h.check(controller.signal), { code: 'CANCELLED' })
  assert.ok(controller.signal.aborted)
  assert.equal(await h.write('second.txt'), 'executed')
  assert.match(await h.write('first.txt'), /outside the lane scope/)
})

// Restore the fixture before probing the guard: denial must not be a side
// effect of a missing path or an inaccessible ledger.
test('a live discovery failure invalidates the original guard even after Git recovers', async t => {
  const h = await fixture(t)
  assert.equal(await h.write('second.txt'), 'executed')
  const config = join(h.repo, '.git', 'config'), original = readFileSync(config)
  appendFileSync(config, '\n[invalid\n')
  try {
    await assert.rejects(h.check(), { code: 'GIT_FAILED' })
  } finally {
    writeFileSync(config, original)
  }
  assert.match(await h.write('second.txt'), /no current path proof/)
})

test('a confirmed non-repository revokes the writer even if Git metadata returns', async t => {
  const h = await fixture(t)
  assert.equal(await h.write('second.txt'), 'executed')
  const git = join(h.repo, '.git'), saved = join(h.repo, 'saved-git')
  renameSync(git, saved)
  try {
    await assert.rejects(h.check(), { code: 'NOT_A_REPO' })
  } finally {
    renameSync(saved, git)
  }
  assert.match(await h.write('second.txt'), /no current path proof/)
})

test('discovering a different repository at the same cwd invalidates the old binding', async t => {
  const h = await fixture(t), other = makeRepo()
  t.after(other.cleanup)
  assert.equal(await h.write('second.txt'), 'executed')
  const saved = `${h.repo}-original`
  renameSync(h.repo, saved)
  renameSync(other.repo, h.repo)
  try {
    await assert.rejects(h.check(), { code: 'UNKNOWN_LANE' })
  } finally {
    renameSync(h.repo, other.repo)
    renameSync(saved, h.repo)
  }
  assert.match(await h.write('second.txt'), /no current path proof/)
})

for (const action of ['disable', 'dispose']) {
  test(`${action} revokes even an accepted write before execution`, async t => {
    const h = await fixture(t)
    assert.equal(await h.write('second.txt'), 'executed')
    await assert.rejects(h.write('second.txt', h[action]), /no current path proof/)
    assert.match(await h.write('second.txt'), /no current path proof/)
  })
}
