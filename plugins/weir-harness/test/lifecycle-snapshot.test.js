// Tasks 6.1/6.2 of the session-capability-manager change (design D6):
// synchronous in-memory lifecycle snapshots and the blocking durable capture
// of inherited subagent snapshots. G4b (EXECUTED) proved the failure shape is
// yielding the event loop, so the listener paths are pinned fully synchronous.
import { test, expect } from './helpers.js'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createLifecycleSnapshots, INHERITED_ORIGIN } from '../src/capabilities/lifecycle-snapshot.js'
import { openCapabilityStore } from '../src/capabilities/store/store.js'
import { createSkillIdentity } from '../src/capabilities/skill-identity.js'

// Pin the supported store row: createLifecycleSnapshots accepts an explicit
// `platform` (the same platform-matrix seam as openCapabilityStore), and the
// suite convention is to pin `platform: 'darwin'` so store-backed behavior
// keeps its full assertion strength on any host — including the ubuntu CI
// runner, where the process platform would otherwise fail closed unsupported.

const base = () => mkdtempSync(join(tmpdir(), 'weir-lifecycle-'))
const alpha = createSkillIdentity({ scope: 'user', root: '/user', name: 'alpha', opaqueId: 'user-alpha' })
const beta = createSkillIdentity({ scope: 'project', root: '/project', name: 'beta', opaqueId: 'project-beta' })

const seedSelection = async (root, sessionId, revision, skills, mcpServers = []) => {
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const first = await store.commit({ kind: 'selection', sessionId }, 0, () => ({ skills, mcpServers }))
  let current = first
  for (let r = 1; r < revision; r += 1) {
    current = await store.commit({ kind: 'selection', sessionId }, r, () => ({ skills, mcpServers }))
  }
  return current
}

const childPayload = (sessionId, parentSession, depth = 1) => ({
  agent: { session: { id: sessionId, header: { delegationDepth: depth, ...(parentSession ? { parentSession } : {}) } } },
})
const rootPayload = sessionId => ({ agent: { session: { id: sessionId, header: { delegationDepth: 0 } } } })

test('6.1 memory snapshot: publish then read hits memory, snapshots are frozen', () => {
  const lifecycle = createLifecycleSnapshots({ root: base(), platform: 'darwin' })
  const snapshot = lifecycle.publish('s1', { revision: 3, skills: [alpha], mcpServers: ['docs'] })
  expect(snapshot.state).toBe('ready')
  expect(lifecycle.snapshotFor('s1')).toBe(snapshot)
  expect(Object.isFrozen(snapshot)).toBe(true)
  expect(Object.isFrozen(snapshot.skills)).toBe(true)
  assert.throws(() => { snapshot.skills.push(beta) }, TypeError)
})

test('cold creation denies until async restoration, then admits only the accepted revision', async () => {
  const root = base()
  await seedSelection(root, 's2', 2, [alpha, beta], ['docs'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  expect(lifecycle.agentCreated(rootPayload('s2'))).toBeUndefined()
  expect(lifecycle.snapshotFor('s2')).toBeNull()
  await lifecycle.prepare('s2')
  const snapshot = lifecycle.snapshotFor('s2')
  expect(snapshot?.state).toBe('ready')
  expect(snapshot?.revision).toBe(2)
  expect(snapshot?.skills.map(s => s.name)).toEqual(['alpha', 'beta'])
  expect(snapshot?.mcpServers).toEqual(['docs'])
})

test('6.1 absent record returns null (cold state, not a failure)', () => {
  const lifecycle = createLifecycleSnapshots({ root: base(), platform: 'darwin' })
  expect(lifecycle.snapshotFor('never-accepted')).toBeNull()
})

test('6.4 root rule: corrupt, unknown-schema and torn records become BLOCKED and the listener never throws', async () => {
  const root = base()
  for (const [sessionId, text] of [
    ['corrupt-session', '{'],
    ['schema-session', JSON.stringify({ schemaVersion: 99, revision: 1, payload: {}, receipts: [], digest: 'x' })],
  ]) {
    mkdirSync(join(root, 'sessions', sessionId), { recursive: true })
    writeFileSync(join(root, 'sessions', sessionId, 'selection.json'), text)
  }
  await seedSelection(root, 'torn-session', 1, [alpha])
  const tornPath = join(root, 'sessions', 'torn-session', 'selection.json')
  const torn = JSON.parse(readFileSync(tornPath, 'utf8'))
  torn.revision = 5 // digest no longer matches
  writeFileSync(tornPath, JSON.stringify(torn))
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  for (const id of ['corrupt-session', 'schema-session', 'torn-session']) await lifecycle.prepare(id)
  expect(lifecycle.snapshotFor('corrupt-session')?.reason).toBe('corrupt')
  expect(lifecycle.snapshotFor('schema-session')?.reason).toBe('unknown-schema')
  expect(lifecycle.snapshotFor('torn-session')?.reason).toBe('torn')
  // The root-session listener path swallows all of these (6.4 rule 1).
  expect(lifecycle.agentCreated(rootPayload('corrupt-session'))).toBeUndefined()
  expect(lifecycle.agentCreated(rootPayload('schema-session'))).toBeUndefined()
  // The original files are never rewritten from the read path.
  expect(readFileSync(join(root, 'sessions', 'corrupt-session', 'selection.json'), 'utf8')).toBe('{')
})

test('6.4 root rule: an unreadable record (EISDIR) becomes BLOCKED, never a guessed authorization', async () => {
  const root = base()
  mkdirSync(join(root, 'sessions', 'unreadable-session', 'selection.json'), { recursive: true })
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const snapshot = await lifecycle.prepare('unreadable-session')
  expect(snapshot?.state).toBe('blocked')
  expect(snapshot?.reason).toBe('unreadable')
})

import { admit } from './helpers/child-admission-lifecycle.js'
test('6.1 unsupported platform and missing profileContext are explicit, not silent', async () => {
  expect(createLifecycleSnapshots({ root: base(), platform: 'freebsd' }).support.supported).toBe(false)
  expect(createLifecycleSnapshots({ platform: 'darwin' }).support).toEqual({ supported: false, reason: 'profile-context-unavailable' })
  const lifecycle = createLifecycleSnapshots({ root: base(), platform: 'freebsd' })
  await assert.rejects(lifecycle.prepareInherited('c1', lifecycle.publish('p1', { revision: 0 }), {}, () => true))
})

test('6.2 creation consumes the durably prepared parent snapshot verbatim', async () => {
  const root = base()
  await seedSelection(root, 'parent', 2, [alpha, beta], ['docs'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('parent')
  await admit(lifecycle, childPayload('child-1', 'parent').agent)
  // Interop: the captured record decodes through the async group-2 store.
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const record = await store.read({ kind: 'inherited', sessionId: 'child-1' })
  expect(record.kind).toBe('ok')
  expect(record.revision).toBe(1)
  expect(record.payload.origin).toBe(INHERITED_ORIGIN)
  expect(record.payload.skills.map(s => s.name)).toEqual(['alpha', 'beta'])
  expect(record.payload.mcpServers).toEqual(['docs'])
  expect(record.payload.parent).toEqual({ sessionId: 'parent', revision: 2 })
  const memory = lifecycle.snapshotFor('child-1')
  expect(memory?.state).toBe('ready')
  expect(memory?.captured?.parentSessionId).toBe('parent')
})

test('6.2 capture: a second capture of the same subagent writes the next revision (resume seam for 6.3)', async () => {
  const root = base()
  await seedSelection(root, 'parent', 1, [alpha])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('parent')
  await admit(lifecycle, childPayload('child-2', 'parent').agent)
  await lifecycle.prepareInherited('child-2', lifecycle.peek('parent'), { previousChildId: 'child-2' }, () => true)
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const record = await store.read({ kind: 'inherited', sessionId: 'child-2' })
  expect(record.kind).toBe('ok')
  expect(record.revision).toBe(2)
})

test('6.2 fail closed: a subagent without a parent session id is refused (listener throws)', () => {
  const lifecycle = createLifecycleSnapshots({ root: base(), platform: 'darwin' })
  assert.throws(() => lifecycle.agentCreated(childPayload('orphan', null)), /No current inheritance/)
})

test('6.2 fail closed: an unreadable parent snapshot refuses the capture and writes nothing', async () => {
  const root = base()
  mkdirSync(join(root, 'sessions', 'parent'), { recursive: true })
  writeFileSync(join(root, 'sessions', 'parent', 'selection.json'), '{')
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('parent')
  await assert.rejects(lifecycle.prepareInherited('child-3', lifecycle.peek('parent'), {}, () => true))
  const store = openCapabilityStore({ root, platform: 'darwin' })
  expect((await store.read({ kind: 'inherited', sessionId: 'child-3' })).kind).toBe('absent')
})

test('6.2 fail closed: an existing undecodable inherited record is never overwritten', async () => {
  const root = base()
  await seedSelection(root, 'parent', 1, [alpha])
  mkdirSync(join(root, 'sessions', 'child-4'), { recursive: true })
  const recordPath = join(root, 'sessions', 'child-4', 'inherited.json')
  writeFileSync(recordPath, 'not json')
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('parent')
  await assert.rejects(lifecycle.prepareInherited('child-4', lifecycle.peek('parent'), {}, () => true))
  expect(readFileSync(recordPath, 'utf8')).toBe('not json')
})

test('6.2 capture refuses self-inheritance', async () => {
  const lifecycle = createLifecycleSnapshots({ root: base(), platform: 'darwin' })
  await assert.rejects(lifecycle.prepareInherited('self', lifecycle.publish('self', { revision: 1 }), {}, () => true))
})

test('creation never yields; a child cannot start on an unprepared parent', async () => {
  const root = base()
  await seedSelection(root, 'parent', 1, [alpha])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  expect(lifecycle.agentCreated.constructor.name).toBe('Function')
  expect(lifecycle.agentCreated(rootPayload('parent'))).toBeUndefined()
  assert.throws(() => lifecycle.agentCreated(childPayload('early', 'parent')), /No current inheritance/)
  await lifecycle.prepare('parent')
  await admit(lifecycle, childPayload('child-5', 'parent').agent)
})

test('6.1 listener timing: a warm synchronous read stays in the sub-millisecond class', async () => {
  const root = base()
  await seedSelection(root, 'parent', 1, [alpha])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('parent')
  const started = performance.now()
  for (let i = 0; i < 50; i += 1) lifecycle.snapshotFor('parent')
  const elapsed = performance.now() - started
  // G4b measured ~0.2 ms per read; 50 warm reads must stay far below any
  // event-loop-yielding budget (generous CI ceiling).
  assert.ok(elapsed < 50, `50 warm agent/created reads took ${elapsed} ms`)
})

test('6.1 preload: accepted records of known sessions load at apply, corrupt ones pre-mark BLOCKED, memory wins', async () => {
  const root = base()
  await seedSelection(root, 'known', 1, [alpha], ['docs'])
  mkdirSync(join(root, 'sessions', 'broken'), { recursive: true })
  writeFileSync(join(root, 'sessions', 'broken', 'selection.json'), '{')
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const fresher = lifecycle.publish('known', { revision: 9, skills: [beta], mcpServers: [] })
  await lifecycle.prepare('known')
  await lifecycle.prepare('broken')
  expect(lifecycle.snapshotFor('known')).toBe(fresher)
  expect(lifecycle.snapshotFor('broken')?.state).toBe('blocked')
  const cold = createLifecycleSnapshots({ root, platform: 'darwin' })
  await cold.prepare('known')
  expect(cold.snapshotFor('known')?.skills.map(s => s.name)).toEqual(['alpha'])
})

test('6.1 preparation: unsupported stores report instead of throwing', async () => {
  const lifecycle = createLifecycleSnapshots({ platform: 'win32' })
  expect((await lifecycle.prepare('session')).state).toBe('blocked')
})

test('6.1 Apply acceptance loads the shared lifecycle snapshot via the engine publishSnapshot hook', async () => {
  const root = base()
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const { createApplyEngine } = await import('../src/capabilities/apply-engine.js')
  const digest = createHash('sha256').update('req-1').digest('hex')
  const engine = createApplyEngine({
    store: openCapabilityStore({ root, platform: 'darwin' }),
    locateSession: () => ({ sessionId: 'apply-session', presetId: 'weir' }),
    inventory: async () => ({ complete: true, candidates: [
      { status: 'parsed', name: 'alpha', identity: alpha, path: '/user/alpha/SKILL.md', digest: 'd1' },
    ] }),
    provider: { acceptSelection: () => ({ accepted: true }) },
    publishSnapshot: (sessionId, next) => lifecycle.publish(sessionId, next),
  })
  const result = await engine.apply({}, {
    requestId: 'req-1',
    requestDigest: digest,
    expectedRevision: 0,
    selection: { skills: [alpha], mcpServers: ['docs'] },
  })
  expect(result.status).toBe('applied')
  const snapshot = lifecycle.snapshotFor('apply-session')
  expect(snapshot?.state).toBe('ready')
  expect(snapshot?.revision).toBe(1)
  expect(snapshot?.skills.map(s => s.name)).toEqual(['alpha'])
  expect(snapshot?.mcpServers).toEqual(['docs'])
})

// --- Resume/fork incarnation capture (capability-resume-incarnation-recovery D1) ---

const incarnationPayload = (sessionId, parentSession) => ({
  agent: { session: { id: sessionId, header: { delegationDepth: 0, ...(parentSession ? { parentSession } : {}) } } },
})

test('D1 incarnation: a depth-0 session with a parentSession captures the parent snapshot at creation (narrower-only)', async () => {
  const root = base()
  await seedSelection(root, 'parent', 2, [alpha, beta], ['docs'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  expect(lifecycle.agentCreated(incarnationPayload('incarnation-1', 'parent'))).toBeUndefined()
  await lifecycle.prepare('incarnation-1')
  // Interop: the captured record decodes through the async group-2 store.
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const record = await store.read({ kind: 'inherited', sessionId: 'incarnation-1' })
  expect(record.kind).toBe('ok')
  expect(record.revision).toBe(1)
  expect(record.payload.origin).toBe(INHERITED_ORIGIN)
  expect(record.payload.skills.map(s => s.name)).toEqual(['alpha', 'beta'])
  expect(record.payload.mcpServers).toEqual(['docs'])
  expect(record.payload.parent).toEqual({ sessionId: 'parent', revision: 2 })
  const memory = lifecycle.snapshotFor('incarnation-1')
  expect(memory?.state).toBe('ready')
  expect(memory?.captured?.parentSessionId).toBe('parent')
})

test('D1 incarnation: an unavailable parent snapshot blocks like an unreadable root record and NEVER throws', async () => {
  const root = base()
  mkdirSync(join(root, 'sessions', 'parent'), { recursive: true })
  writeFileSync(join(root, 'sessions', 'parent', 'selection.json'), '{')
  const warnings = []
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin', warn: text => warnings.push(text) })
  // The ROOT failure rule (6.4), never the subagent rule: creation is NOT rejected.
  expect(lifecycle.agentCreated(incarnationPayload('incarnation-2', 'parent'))).toBeUndefined()
  await lifecycle.prepare('incarnation-2')
  const snapshot = lifecycle.snapshotFor('incarnation-2')
  expect(snapshot?.state).toBe('blocked')
  expect(snapshot?.reason).toBe('unreadable')
  expect(warnings.some(text => text.includes('incarnation-2'))).toBe(true)
  // Nothing was captured; no full-discovery fallback happened.
  const store = openCapabilityStore({ root, platform: 'darwin' })
  expect((await store.read({ kind: 'inherited', sessionId: 'incarnation-2' })).kind).toBe('absent')
})

test('D1 incarnation: a parentSession equal to the session id is treated as no parent (defensive)', async () => {
  const lifecycle = createLifecycleSnapshots({ root: base(), platform: 'darwin' })
  expect(lifecycle.agentCreated(incarnationPayload('self-incarnation', 'self-incarnation'))).toBeUndefined()
  await lifecycle.prepare('self-incarnation')
  // No capture, no block: the cold absent state is legitimate.
  expect(lifecycle.snapshotFor('self-incarnation')).toBeNull()
})

test('D1 incarnation: an own accepted record wins — no capture, the user selection is never parent-narrowed', async () => {
  const root = base()
  await seedSelection(root, 'parent', 1, [alpha], ['docs'])
  await seedSelection(root, 'incarnation-3', 1, [alpha, beta], ['docs', 'web'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  expect(lifecycle.agentCreated(incarnationPayload('incarnation-3', 'parent'))).toBeUndefined()
  await lifecycle.prepare('incarnation-3')
  const snapshot = lifecycle.snapshotFor('incarnation-3')
  expect(snapshot?.state).toBe('ready')
  expect(snapshot?.skills.map(s => s.name)).toEqual(['alpha', 'beta'])
  expect(snapshot?.mcpServers).toEqual(['docs', 'web'])
  expect(snapshot?.captured).toBeNull()
  const store = openCapabilityStore({ root, platform: 'darwin' })
  expect((await store.read({ kind: 'inherited', sessionId: 'incarnation-3' })).kind).toBe('absent')
})

// --- Fork effective-set inheritance (fix-capability-fork-and-preset-workspaces) ---
// A depth-0 fork inherits the source's EFFECTIVE set: the accepted selection
// when one exists, otherwise the source's own durable inherited snapshot, and
// when neither exists but the source already resolved its initial set, that
// resolved revision-0 snapshot. Only a source PROVEN to have no effective
// snapshot at all is not an inheritance: the fork then runs the ordinary root
// initialization instead of committing an empty inherited record.

const seedInherited = (root, sessionId, skills, mcpServers, parent) =>
  openCapabilityStore({ root, platform: 'darwin' }).commit({ kind: 'inherited', sessionId }, 0, () => ({
    skills,
    mcpServers,
    origin: INHERITED_ORIGIN,
    parent: parent ?? null,
    capturedAt: 1000,
  }))

test('Fork: a source with only an inherited snapshot is inherited, never an empty set', async () => {
  const root = base()
  await seedInherited(root, 'source-fork', [alpha, beta], ['docs'], { sessionId: 'grandparent', revision: 4 })
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  expect(lifecycle.agentCreated(incarnationPayload('fork-1', 'source-fork'))).toBeUndefined()
  await lifecycle.prepare('fork-1')
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const record = await store.read({ kind: 'inherited', sessionId: 'fork-1' })
  expect(record.kind).toBe('ok')
  expect(record.payload.skills.map(s => s.name)).toEqual(['alpha', 'beta'])
  expect(record.payload.mcpServers).toEqual(['docs'])
  // The inherited unit's own revision is the lineage base, not an accepted CAS token.
  expect(record.payload.parent).toEqual({ sessionId: 'source-fork', revision: 1 })
  const captured = lifecycle.snapshotFor('fork-1')?.captured
  expect(captured?.parentSessionId).toBe('source-fork')
  expect(captured?.parentRevision).toBe(1)
  expect(captured?.capturedAt).toBeGreaterThan(0)
})

test('Fork: a cold read restores the inherited set and its lineage metadata', async () => {
  const root = base()
  await seedInherited(root, 'fork-cold', [alpha], ['docs'], { sessionId: 'parent', revision: 3 })
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const snapshot = await lifecycle.prepare('fork-cold')
  expect(snapshot?.state).toBe('ready')
  expect(snapshot?.revision).toBe(1)
  expect(snapshot?.skills.map(s => s.name)).toEqual(['alpha'])
  expect(snapshot?.mcpServers).toEqual(['docs'])
  expect(snapshot?.captured?.parentSessionId).toBe('parent')
  expect(snapshot?.captured?.parentRevision).toBe(3)
})

test('Fork: a source whose initial set was already resolved publishes at revision 0 and is inherited', async () => {
  const root = base()
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const resolvedInitial = { revision: 0, skills: [alpha], mcpServers: ['docs'], captured: null }
  lifecycle.publish('source-initial', resolvedInitial)
  expect(lifecycle.agentCreated(incarnationPayload('fork-2', 'source-initial'))).toBeUndefined()
  await lifecycle.prepare('fork-2')
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const record = await store.read({ kind: 'inherited', sessionId: 'fork-2' })
  expect(record.kind).toBe('ok')
  expect(record.payload.skills.map(s => s.name)).toEqual(['alpha'])
  expect(record.payload.mcpServers).toEqual(['docs'])
  expect(record.payload.parent).toEqual({ sessionId: 'source-initial', revision: 0 })
  // The source's own revision-0 snapshot is an in-memory initial resolution, not
  // an accepted record: nothing was persisted for the source.
  expect((await store.read({ kind: 'selection', sessionId: 'source-initial' })).kind).toBe('absent')
})

test('Consecutive forks preserve the effective set across both captures and cold reads', async () => {
  const root = base()
  await seedSelection(root, 'root-parent', 2, [alpha, beta], ['docs', 'web'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  lifecycle.agentCreated(incarnationPayload('fork-a', 'root-parent'))
  lifecycle.agentCreated(incarnationPayload('fork-b', 'fork-a'))
  await lifecycle.prepare('fork-b')
  const store = openCapabilityStore({ root, platform: 'darwin' })
  for (const [sessionId, parent] of [['fork-a', 'root-parent'], ['fork-b', 'fork-a']]) {
    const record = await store.read({ kind: 'inherited', sessionId })
    expect(record.kind).toBe('ok')
    expect(record.payload.skills.map(s => s.name)).toEqual(['alpha', 'beta'])
    expect(record.payload.mcpServers).toEqual(['docs', 'web'])
    expect(record.payload.parent.sessionId).toBe(parent)
  }
  // Cold: a fresh process restores the same set for both forks from their own records.
  const cold = createLifecycleSnapshots({ root, platform: 'darwin' })
  for (const sessionId of ['fork-a', 'fork-b']) {
    const snapshot = await cold.prepare(sessionId)
    expect(snapshot?.state).toBe('ready')
    expect(snapshot?.skills.map(s => s.name)).toEqual(['alpha', 'beta'])
    expect(snapshot?.mcpServers).toEqual(['docs', 'web'])
  }
  expect(cold.snapshotFor('fork-b')?.captured?.parentSessionId).toBe('fork-a')
})

test('Fork: a source with no effective snapshot writes no empty inherited record', async () => {
  const root = base()
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  expect(lifecycle.agentCreated(incarnationPayload('fork-empty', 'ghost-parent'))).toBeUndefined()
  await lifecycle.prepare('fork-empty')
  const store = openCapabilityStore({ root, platform: 'darwin' })
  expect((await store.read({ kind: 'inherited', sessionId: 'fork-empty' })).kind).toBe('absent')
  // No snapshot and no block: the first readSelection runs the ordinary root
  // initialization for this fork instead of inheriting an empty set.
  expect(lifecycle.snapshotFor('fork-empty')).toBeNull()
})

test('Fork: a fork that accepted its own Apply keeps it verbatim (no parent capture)', async () => {
  const root = base()
  await seedSelection(root, 'parent-apply', 1, [alpha], ['docs'])
  await seedSelection(root, 'fork-own', 3, [alpha, beta], ['docs', 'web'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  expect(lifecycle.agentCreated(incarnationPayload('fork-own', 'parent-apply'))).toBeUndefined()
  await lifecycle.prepare('fork-own')
  const snapshot = lifecycle.snapshotFor('fork-own')
  expect(snapshot?.revision).toBe(3)
  expect(snapshot?.skills.map(s => s.name)).toEqual(['alpha', 'beta'])
  expect(snapshot?.mcpServers).toEqual(['docs', 'web'])
  expect(snapshot?.captured).toBeNull()
  const store = openCapabilityStore({ root, platform: 'darwin' })
  expect((await store.read({ kind: 'inherited', sessionId: 'fork-own' })).kind).toBe('absent')
})

test('Fork: a corrupt inherited source blocks under the root rule and writes nothing', async () => {
  const root = base()
  mkdirSync(join(root, 'sessions', 'source-broken'), { recursive: true })
  writeFileSync(join(root, 'sessions', 'source-broken', 'inherited.json'), '{')
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  expect(lifecycle.agentCreated(incarnationPayload('fork-blocked', 'source-broken'))).toBeUndefined()
  await lifecycle.prepare('fork-blocked')
  const snapshot = lifecycle.snapshotFor('fork-blocked')
  expect(snapshot?.state).toBe('blocked')
  expect(snapshot?.reason).toBe('unreadable')
  const store = openCapabilityStore({ root, platform: 'darwin' })
  expect((await store.read({ kind: 'inherited', sessionId: 'fork-blocked' })).kind).toBe('absent')
})

test('Fork: an unknown-schema inherited record blocks the effective read (no fall-through)', async () => {
  const root = base()
  mkdirSync(join(root, 'sessions', 'fork-schema'), { recursive: true })
  writeFileSync(join(root, 'sessions', 'fork-schema', 'inherited.json'), JSON.stringify({ schemaVersion: 99, revision: 1, payload: {}, receipts: [], digest: 'x' }))
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('fork-schema')
  expect(lifecycle.snapshotFor('fork-schema')?.state).toBe('blocked')
  expect(lifecycle.snapshotFor('fork-schema')?.reason).toBe('unknown-schema')
  // A delegated child whose only snapshot is unreadable is still refused.
  expect((await openCapabilityStore({ root, platform: 'darwin' }).read({ kind: 'inherited', sessionId: 'fork-schema' })).kind).toBe('unknown-schema')
})

test('Fork: an inherited record is never reported as an accepted revision', async () => {
  const root = base()
  await seedInherited(root, 'fork-cas', [alpha], [], { sessionId: 'parent', revision: 5 })
  const { buildReceiptPayload } = await import('../src/capabilities/read-payloads.js')
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const receipt = await buildReceiptPayload({
    provider: { status: () => ({ error: null }), list: async () => ({ candidates: [{ name: 'alpha', identity: alpha, selected: true }], complete: true }) },
    lifecycle,
    store,
  }, { scope: { session: { id: 'fork-cas' } } })
  expect(receipt.revision).toBe(0)
  expect(receipt.effective.skills).toEqual(['alpha'])
})

test('consecutive forks pin their source before a later Apply; a missing seeded source stays blocked', async () => {
  const lifecycle = createLifecycleSnapshots({ root: base(), platform: 'darwin' })
  lifecycle.publish('source', { revision: 1, skills: [alpha], mcpServers: ['docs'] })
  lifecycle.agentCreated(incarnationPayload('first', 'source'))
  lifecycle.agentCreated(incarnationPayload('second', 'first'))
  lifecycle.publish('source', { revision: 2, skills: [beta], mcpServers: ['web'] })
  expect(lifecycle.snapshotFor('second')).toBeNull()
  const inherited = await lifecycle.prepare('second')
  expect(inherited.skills).toEqual([alpha])
  expect(inherited.mcpServers).toEqual(['docs'])
  const unknown = rootPayload('unknown')
  unknown.agent.session.header.isSeeded = true
  lifecycle.agentCreated(unknown)
  expect((await lifecycle.prepare('unknown')).state).toBe('blocked')
})
