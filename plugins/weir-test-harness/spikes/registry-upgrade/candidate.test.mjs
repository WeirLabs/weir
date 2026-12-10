import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { assertChunk, assertMutation, classifyCandidate, restartDiagnostics, verifySelections } from './candidate.mjs'

test('a native restart is diagnostic even with exit code 0 and no restore', () => {
  assert.equal(classifyCandidate({ result: { application: 'restart-required', packageResult: { exitCode: 0 } } }), 'diagnostic: restart-required')
  assert.equal(classifyCandidate({ result: { application: 'applied' } }), 'applied')
  assert.equal(classifyCandidate({ result: { application: 'failed', restartReason: undefined }, restore: { application: 'restart-required' } }), 'failed')
})

test('restart readbacks keep going after an old receipt error and a failed create', async () => {
  const methods = []
  let evidence
  await restartDiagnostics({
    oldId: 'old', workspace: '/fixture', restartReason: 'unmanaged-plugin',
    inventory: async () => ({ version: 'candidate' }), diskVersion: () => ({ version: 'candidate' }), sessionFacts: async () => [{ sessionId: 'old' }],
    rpc: async (method, args) => { methods.push([method, args]); throw Error(method) },
    save: (_, value) => { evidence = structuredClone(value) },
  })
  assert.deepEqual(methods, [
    ['weirCapabilities/receipt', { sessionId: 'old' }],
    ['session/create', { request: { cwd: '/fixture', agentPreset: 'weir' } }],
  ])
  assert.deepEqual(evidence.oldReceipt, { error: 'weirCapabilities/receipt' })
  assert.deepEqual(evidence.newCreate, { error: 'session/create' })
  assert(evidence.newReceipt.uncovered)
  assert.equal(evidence.disk.value.version, 'candidate')
  assert.equal(evidence.list.value.version, 'candidate')
  assert.equal(evidence.sessions.value[0].sessionId, 'old')
})

test('mutating a session requires just the exact marker and a new revision', () => {
  const old = { name: 'original', opaqueId: '1' }
  const marker = { name: 'new-marker', opaqueId: '2' }
  const make = (revision, skillIdentities, mcpServers = ['existing']) => ({ status: 'applied', revision, warnings: [], effective: { skillIdentities, mcpServers } })
  const before = make(3, [old])
  assert.doesNotThrow(() => assertMutation(before, make(4, [old, marker]), marker))
  for (const bad of [before, make(4, [marker]), make(4, [old, { ...marker, opaqueId: 'wrong-source' }]), make(4, [old, marker], [])]) {
    assert.throws(() => assertMutation(before, bad, marker), /no other change/)
  }
})

test('each Apply targets exactly one session and a crossed write stops the sequence', async () => {
  const skillRoot = '/fixture/skills'
  const marks = ['old', 'new'].map(name => ({ name: `registry-qa-${name}`, opaqueId: name, scope: 'user', root: skillRoot }))
  const empty = { status: 'applied', warnings: [], revision: 0, effective: { skillIdentities: [], mcpServers: [] } }
  for (const crossWrite of [false, true]) {
    const state = { old: empty, new: empty }
    const writes = []
    const rpc = async (method, args) => {
      if (method === 'weirCapabilities/list') return { skills: marks.map(identity => ({ name: identity.name, identity, selected: false })) }
      if (method === 'weirCapabilities/receipt') return state[args.sessionId]
      assert.equal(method, 'commands/execute')
      writes.push(args.agentId)
      const prefix = '/capabilities apply '
      assert(args.line.startsWith(prefix))
      const draft = JSON.parse(args.line.slice(prefix.length))
      assert.equal(draft.expectedRevision, 0)
      assert.deepEqual(draft.skills, [marks[args.agentId === 'old' ? 0 : 1]])
      const changed = { ...empty, revision: 1, effective: { skillIdentities: draft.skills, mcpServers: [] } }
      state[args.agentId] = changed
      if (crossWrite) state.new = changed
      return { result: { kind: 'success', text: JSON.stringify({ status: 'applied', revision: 1 }) } }
    }
    const run = () => verifySelections(rpc, () => {}, async () => {}, ['old', 'new'], skillRoot, { oldReceipt: empty })
    if (crossWrite) await assert.rejects(run, /Wrong session also changed/)
    else await run()
    assert.deepEqual(writes, crossWrite ? ['old'] : ['old', 'new'])
  }
})
test('lazy evidence rejects pre-click, cache, stale revision, and mismatched bytes', () => {
  const url = 'dsh-app://app/plugins/weir-harness/client.taste-page.js?rev=new'
  const bytes = Buffer.from('chunk')
  const installed = { revision: 'new', servedDigest: createHash('sha256').update(bytes).digest('hex') }
  const completed = {
    sent: { wallTime: 10, request: { url, method: 'GET' } },
    response: { url, status: 200 },
    finished: {}, cached: false, bytes,
  }
  assert.doesNotThrow(() => assertChunk(completed, installed, 'old', 9_000))
  assert.throws(() => assertChunk(completed, installed, 'old', 11_000), /after the trusted/)
  assert.throws(() => assertChunk({ ...completed, cached: true }, installed, 'old', 9_000), /uncached/)
  assert.throws(() => assertChunk(completed, installed, 'new', 9_000), /revision/)
  assert.throws(() => assertChunk({ ...completed, bytes: Buffer.from('other') }, installed, 'old', 9_000), /bytes/)
})
