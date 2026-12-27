import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { snapshotSession } from '../src/status/aggregator.js'
import { apply } from '../src/worktree/index.js'
import { makeRepo, nodeGitRun } from './helpers/worktree-fixtures.js'

function fixture(t, agentPreset = 'weir') {
  const { repo, cleanup } = makeRepo()
  t.after(cleanup)
  const session = { id: 'root', header: { agentPreset, cwd: repo, delegationDepth: 0 } }
  const agent = { id: session.id, session, status: 'running' }
  let calls = 0
  const services = {
    agents: { get: () => agent, list: () => [agent] }, sessions: { get: () => agent.session },
    subprocess: {
      resolveExecutable: async () => 'git',
      spawn({ argv, cwd }) {
        calls++
        const result = nodeGitRun(argv, { cwd })
        const stream = key => Readable.from((async function* () { yield (await result)[key] })())
        return { stdout: stream('stdout'), stderr: stream('stderr'), done: result.then(({ code }) => ({ exitCode: code })) }
      },
    },
  }
  const host = { get: key => services[key] }
  function mount(config = {}) {
    let created, board, detached
    const register = () => () => {}
    const dispose = apply({ ...host, tools: { register }, systemPrompt: { section: register, variable: register, context({ text }) { board = text; return register() } },
      on(name, fn) { if (name === 'agent/created') created = fn; if (name === 'agent/disposed') detached = fn; return register() },
    }, config)
    t.after(dispose)
    return { async warm() {
      assert.equal(created({ agent, source: 'resume' }), undefined)
      await t.waitFor(() => assert.doesNotMatch(board({ agent }), /pending/))
    }, board: agent => board({ agent }), detach: () => detached({ agent }), dispose }
  }
  const directory = join(repo, '.weir/worktrees')
  mkdirSync(directory, { recursive: true })
  const file = join(directory, 'lanes.json')
  const write = lanes => writeFileSync(file, JSON.stringify({ schemaVersion: 1, seq: 4, lanes }))
  async function read(signal) {
    const before = calls
    const snapshot = await snapshotSession(host, session.id, { signal })
    assert.equal(calls, before, 'status must not invoke Git')
    return snapshot.telemetry.worktree
  }
  return { mount, file, write, read, agent }
}

const lane = { id: 'one', state: 'dirty', ownerSession: 'root', path: 'one', branch: 'weir/one' }
const none = { enabled: true, activeCount: 0, landableCount: 0, dirtyCount: 0 }
for (const preset of ['weir', 'weir-creative']) {
  test(`${preset}: only the mounted revision with repository evidence answers`, async t => {
    const { mount, read, write } = fixture(t, preset)
    if (preset === 'weir') mount()
    const owner = mount()
    if (preset !== 'weir') mount()
    await owner.warm()
    write([lane, { ...lane, id: 'two', state: 'landable' }, { ...lane, id: 'three', ownerSession: 'other' }])
    assert.deepEqual(await read(), { enabled: true, activeCount: 2, dirtyCount: 1, landableCount: 1 })
    write([])
    assert.deepEqual(await read(), none)
    owner.dispose()
    assert.equal(await read(), null)
  })
}

test('only a complete, bounded ledger with attributable lanes can establish zero', async t => {
  const { mount, read, write, file } = fixture(t)
  await mount().warm()
  assert.deepEqual(await read(), none)
  writeFileSync(file, '{unfinished')
  assert.equal(await read(), null)
  assert.deepEqual(readdirSync(join(file, '..')), ['lanes.json'])
  write([{ ...lane, history: ['x'.repeat(1024 * 1024)] }])
  assert.equal(await read(), null)
  write([{ ...lane, ownerSession: undefined }])
  assert.equal(await read(), null)
  write([{ ...lane, ownerSession: 'other' }])
  assert.deepEqual(await read(), none)
})

test('a large ledger warms the live board even though the independent status count stays unknown', async t => {
  const { mount, read, write, agent } = fixture(t)
  write([{ ...lane, history: ['x'.repeat(1_126_187)] }])
  const owner = mount()
  await owner.warm()
  assert.match(owner.board(agent), /one · dirty/)
  assert.equal(await read(), null)
  assert.match(owner.board(agent), /one · dirty/)
})
test('a writerless FIFO cannot pin the status reader', { skip: process.platform === 'win32' }, async t => {
  const { mount, read, file } = fixture(t)
  await mount().warm()
  execFileSync('mkfifo', [file])
  assert.equal(await read(), null)
})

test('the mount loses its evidence on cancellation, root change, replacement or unload', async t => {
  const { mount, read, write, agent } = fixture(t)
  const config = {}
  const owner = mount(config)
  mount({ enabled: false })
  write([lane])
  assert.equal(await read(), null)
  await owner.warm()
  config.root = 'new-root'
  assert.equal(await read(), null)
  delete config.root
  const prior = read()
  agent.session = { ...agent.session }
  assert.equal(await prior, null)
  assert.equal(await read(), null)
  await owner.warm()
  assert.equal((await read()).activeCount, 1)
  const abort = new AbortController()
  const pending = read(abort.signal)
  abort.abort()
  assert.equal(await pending, null)
  const last = read()
  owner.dispose()
  assert.equal(await last, null)
})

test('duplicate warmups share discovery; a disposed root cannot reuse a matching cwd or old status', async t => {
  const { mount, write, read, agent } = fixture(t)
  write([lane])
  const owner = mount()
  await Promise.all([owner.warm(), owner.warm()])
  assert.equal((await read()).activeCount, 1)
  assert.match(owner.board(agent), /one · dirty/)
  assert.doesNotMatch(owner.board({ ...agent, session: { ...agent.session } }), /one · dirty/)
  owner.detach()
  assert.equal(await read(), null)
  assert.doesNotMatch(owner.board(agent), /one · dirty/)
})
