// Task 6.3 of the session-capability-manager change: creation-time
// inheritance. A subagent snapshot is fixed at creation / explicit resume /
// escalation; messaging a live child never recaptures; a live child's
// snapshot is never widened by the parent's later edits; an explicit
// resume recomputes child-previous ∩ current-parent, constraints only narrow.
import { test, expect } from './helpers.js'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLifecycleSnapshots } from '../src/capabilities/lifecycle-snapshot.js'
import { openCapabilityStore } from '../src/capabilities/store/store.js'
import { createNodeFs, instrumentFs } from '../src/capabilities/store/fs-adapter.js'
import { createSkillIdentity } from '../src/capabilities/skill-identity.js'
import { admit } from './helpers/child-admission-lifecycle.js'

// Pin the supported store row: createLifecycleSnapshots accepts an explicit
// `platform` (the same platform-matrix seam as openCapabilityStore), and the
// suite convention is to pin `platform: 'darwin'` so store-backed behavior
// keeps its full assertion strength on any host — including the ubuntu CI
// runner, where the process platform would otherwise fail closed unsupported.

const base = () => mkdtempSync(join(tmpdir(), 'weir-inherit-'))
const identity = (scope, name) => createSkillIdentity({ scope, root: `/${scope}`, name, opaqueId: `${scope}-${name}` })
const alpha = identity('user', 'alpha')
const beta = identity('project', 'beta')
const gamma = identity('user', 'gamma')

const writeSelection = async (root, sessionId, skills, mcpServers = []) => {
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const current = await store.read({ kind: 'selection', sessionId })
  const revision = current.kind === 'ok' ? current.revision : 0
  return store.commit({ kind: 'selection', sessionId }, revision, () => ({ skills, mcpServers }))
}
const seedSelection = async (root, sessionId, revision, skills, mcpServers = []) => {
  let current
  for (let r = 0; r < revision; r += 1) current = await writeSelection(root, sessionId, skills, mcpServers)
  return current
}
const inheritedRecord = async (root, sessionId) =>
  (await openCapabilityStore({ root, platform: 'darwin' }).read({ kind: 'inherited', sessionId }))
const childPayload = (sessionId, parentSession) => ({
  agent: { session: { id: sessionId, header: { delegationDepth: 1, parentSession } } },
})
const names = skills => skills.map(s => s.name)

test('6.3 create: the child inherits the parent accepted set verbatim, constraints only narrow', async () => {
  const root = base()
  await seedSelection(root, 'parent', 1, [alpha, beta], ['docs', 'web'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('parent')
  await admit(lifecycle, childPayload('child-a', 'parent').agent)
  expect(names((await inheritedRecord(root, 'child-a')).payload.skills)).toEqual(['alpha', 'beta'])
  // Constraints intersect: beta dropped, and gamma (not in the parent) never appears.
  const narrowed = createLifecycleSnapshots({ root, platform: 'darwin' })
  await narrowed.prepare('parent')
  await admit(narrowed, childPayload('child-b', 'parent').agent, { allowSkills: [alpha, gamma], allowMcpServers: ['web'] })
  const record = await inheritedRecord(root, 'child-b')
  expect(names(record.payload.skills)).toEqual(['alpha'])
  expect(record.payload.mcpServers).toEqual(['web'])
})

test('6.3 resume after the parent narrowed: the removed capability never returns', async () => {
  const root = base()
  await seedSelection(root, 'parent', 1, [alpha, beta], ['docs', 'web'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('parent')
  await admit(lifecycle, childPayload('child-c', 'parent').agent)
  // Parent narrows to alpha-only.
  await seedSelection(root, 'parent', 1, [alpha], ['docs'])
  // A fresh lifecycle (cold process) re-reads everything from disk.
  const cold = createLifecycleSnapshots({ root, platform: 'darwin' })
  await cold.prepare('parent')
  await admit(cold, childPayload('child-c', 'parent').agent, { previousChildId: 'child-c' })
  const record = await inheritedRecord(root, 'child-c')
  expect(record.revision).toBe(2)
  expect(names(record.payload.skills)).toEqual(['alpha'])
  expect(record.payload.mcpServers).toEqual(['docs'])
})

test('6.3 a live child is never widened: parent additions arrive only at an explicit resume, intersected', async () => {
  const root = base()
  await seedSelection(root, 'parent', 1, [alpha], ['docs'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('parent')
  await admit(lifecycle, childPayload('child-d', 'parent').agent)
  // Parent widens with gamma. Messaging the live child produces NO
  // agent/created, so no recapture: the durable record stays revision 1.
  await seedSelection(root, 'parent', 1, [alpha, gamma], ['docs', 'web'])
  expect((await inheritedRecord(root, 'child-d')).revision).toBe(1)
  expect(names((await inheritedRecord(root, 'child-d')).payload.skills)).toEqual(['alpha'])
  expect(lifecycle.snapshotFor('child-d')?.skills.map(s => s.name)).toEqual(['alpha'])
  // An explicit resume recomputes child-previous ∩ current-parent: gamma is
  // NOT granted (the child never had it), alpha is kept.
  const cold = createLifecycleSnapshots({ root, platform: 'darwin' })
  await cold.prepare('parent')
  await admit(cold, childPayload('child-d', 'parent').agent, { previousChildId: 'child-d' })
  const record = await inheritedRecord(root, 'child-d')
  expect(record.revision).toBe(2)
  expect(names(record.payload.skills)).toEqual(['alpha'])
  expect(record.payload.mcpServers).toEqual(['docs'])
})

test('6.3 escalation follows the resume rule and constraints still apply on top', async () => {
  const root = base()
  await seedSelection(root, 'parent', 1, [alpha, beta], ['docs'])
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  await lifecycle.prepare('parent')
  await admit(lifecycle, childPayload('child-e', 'parent').agent)
  await seedSelection(root, 'parent', 1, [beta], ['docs'])
  const cold = createLifecycleSnapshots({ root, platform: 'darwin' })
  // Escalation re-announces agent/created: resume ∩ plus constraints.
  await cold.prepare('parent')
  await admit(cold, childPayload('plus', 'parent').agent, { previousChildId: 'child-e', allowSkills: [alpha] })
  const record = await inheritedRecord(root, 'plus')
  expect(names(record.payload.skills)).toEqual([]) // previous {α,β} ∩ current {β} = {β}, ∩ allow {α} = ∅
  expect(record.payload.mcpServers).toEqual(['docs'])
})

test('6.3 missing parent authority refuses a delegated child', () => {
  const lifecycle = createLifecycleSnapshots({ root: base(), platform: 'darwin' })
  assert.throws(() => lifecycle.agentCreated(childPayload('child-f', 'no-such-parent')), /No current inheritance/)
})

test('preparing a reserved inheritance writes a restricted candidate but never admits the child', async () => {
  const root = base()
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const parent = lifecycle.publish('parent', { revision: 3, skills: [alpha, beta], mcpServers: ['docs'] })
  const check = () => assert.equal(lifecycle.peek('parent'), parent)
  const candidate = await lifecycle.prepareInherited('reserved', parent, { allowSkills: [alpha], allowMcpServers: [] }, check)
  expect(candidate.skills).toEqual([alpha])
  expect(candidate.mcpServers).toEqual([])
  expect(lifecycle.snapshotFor('reserved')).toBeNull()
  expect((await inheritedRecord(root, 'reserved')).payload.parent).toEqual({ sessionId: 'parent', revision: 3 })
  const cancelled = lifecycle.prepareInherited('cancelled', parent, {}, check)
  lifecycle.publish('parent', { revision: 4, skills: [], mcpServers: [] })
  await assert.rejects(cancelled)
  expect((await inheritedRecord(root, 'cancelled')).kind).toBe('absent')
})

const current = () => {}

test('escalation to a different ID intersects actual child identities, current parent and launch limits', async () => {
  const root = base()
  const first = createLifecycleSnapshots({ root, platform: 'darwin' })
  const original = first.publish('parent', { revision: 0, skills: [alpha, beta, gamma], mcpServers: ['docs', 'web'] })
  await first.prepareInherited('deep', original, {}, current)
  first.close()
  const next = createLifecycleSnapshots({ root, platform: 'darwin' })
  const replacement = identity('project', 'alpha')
  const added = identity('user', 'added')
  const parent = next.publish('parent', { revision: 2, skills: [replacement, beta, gamma, added], mcpServers: ['web', 'new'] })
  const candidate = await next.prepareInherited('plus', parent, {
    previousChildId: 'deep', allowSkills: [replacement, beta, added], allowMcpServers: ['docs', 'new'],
  }, current)
  assert.deepEqual(candidate.skills, [beta])
  assert.deepEqual(candidate.mcpServers, [])
  assert.equal(next.peek('plus'), null)
  const durable = await inheritedRecord(root, 'plus')
  assert.equal(durable.revision, 1)
  assert.deepEqual(durable.payload.skills, [beta])
  assert.deepEqual(durable.payload.parent, { sessionId: 'parent', revision: 2 })
  assert.equal((await inheritedRecord(root, 'deep')).revision, 1)
  await assert.rejects(next.prepareInherited('plus', parent, { previousChildId: 'deep' }, current))
  await assert.rejects(next.prepareInherited('plus', parent, {}, current))
  assert.equal((await inheritedRecord(root, 'plus')).revision, 1)
})

test('only well-formed inherited evidence from the same parent can bound another attempt', async () => {
  const root = base()
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const lifecycle = createLifecycleSnapshots({ store })
  const parent = lifecycle.publish('parent', { revision: 0, skills: [alpha], mcpServers: ['docs'] })
  await writeSelection(root, 'selection-only', [alpha])
  const valid = { origin: 'inherited', parent: { sessionId: 'parent', revision: 0 }, capturedAt: 1, skills: [alpha], mcpServers: [] }
  for (const [sessionId, patch] of Object.entries({
    foreign: { parent: { sessionId: 'other', revision: 0 } }, wrong: { origin: 'apply' },
    incomplete: { mcpServers: undefined }, invalid: { skills: [{ name: 'alpha' }] },
    broken: { mcpIncarnations: { docs: 2 } },
  })) {
    const result = await store.commit({ kind: 'inherited', sessionId }, 0, () => ({ ...valid, ...patch }))
    assert.equal(result.status, 'committed')
    await assert.rejects(lifecycle.prepareInherited(sessionId, parent, { previousChildId: sessionId }, current))
    assert.equal((await inheritedRecord(root, sessionId)).revision, 1)
    await assert.rejects(lifecycle.prepareInherited('next', parent, { previousChildId: sessionId }, current))
  }
  for (const previousChildId of ['selection-only', 'missing', 'next', undefined, null, '']) {
    await assert.rejects(lifecycle.prepareInherited('next', parent, { previousChildId }, current))
  }
  assert.equal((await inheritedRecord(root, 'next')).kind, 'absent')
})

test('explicit resume advances the inherited revision without changing the live child, then cold resume only narrows', async () => {
  const root = base()
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  lifecycle.publish('parent', { revision: 0, skills: [alpha, beta], mcpServers: ['docs', 'web'] })
  const child = childPayload('worker', 'parent')
  await admit(lifecycle, child.agent)
  const live = lifecycle.snapshotFor('worker', child.agent)
  const changed = lifecycle.publish('parent', { revision: 1, skills: [alpha, gamma], mcpServers: ['web', 'new'] })
  const limits = { previousChildId: 'worker', allowMcpServers: [] }
  const resuming = lifecycle.prepareInherited('worker', changed, limits, current)
  limits.allowMcpServers.push('web')
  const candidate = await resuming
  assert.equal(candidate.revision, 2)
  assert.deepEqual(candidate.skills, [alpha])
  assert.deepEqual(candidate.mcpServers, [])
  assert.equal(lifecycle.snapshotFor('worker', child.agent), live)
  assert.deepEqual(live.skills, [alpha, beta])
  lifecycle.forget(child.agent)
  const cold = await lifecycle.prepareInherited('worker', changed, { previousChildId: 'worker' }, current)
  assert.equal(cold.revision, 3)
  assert.deepEqual(cold.mcpServers, [])
  assert.equal(lifecycle.peek('worker'), null)
  assert.equal((await inheritedRecord(root, 'worker')).revision, 3)
})

function withStorageFault(root, hook) {
  const store = openCapabilityStore({ root, platform: 'darwin', fs: instrumentFs(createNodeFs(), hook) })
  return createLifecycleSnapshots({ store })
}

test('the source and parent incarnations must survive every read and write through confirmation', async () => {
  for (const change of ['replace-source', 'forget-source', 'revise-source', 'replace-parent', 'revoke-parent', 'close', 'cancel']) {
    const root = base()
    const child = childPayload('worker', 'parent')
    const owner = { id: 'parent', session: { id: 'parent', header: {} } }
    let armed = false
    let hit = false
    const lifecycle = withStorageFault(root, async (op, [path], phase) => {
      if (!armed || hit || phase !== 'after') return
      if (change === 'replace-source' ? op !== 'readText' || !path.endsWith('inherited.json') : op !== 'fsyncFile') return
      hit = true
      switch (change) {
        case 'replace-source': lifecycle.forget(child.agent); await admit(lifecycle, childPayload('worker', 'parent').agent, { previousChildId: 'worker' }); break
        case 'forget-source': lifecycle.forget(child.agent); break
        case 'revise-source': lifecycle.publish('worker', { ...lifecycle.peek('worker'), skills: [] }); break
        case 'replace-parent': lifecycle.agentCreated({ agent: { session: { id: 'parent' } } }); break
        case 'revoke-parent': lifecycle.publish('parent', { revision: 2, skills: [] }); break
        case 'close': lifecycle.close(); break
      }
    })
    lifecycle.agentCreated({ agent: owner })
    const parent = lifecycle.publish('parent', { revision: 1, skills: [alpha] })
    await admit(lifecycle, child.agent, {}, owner)
    armed = true
    await assert.rejects(lifecycle.prepareInherited('plus', parent, { previousChildId: 'worker' }, () => {
      if (hit && change === 'cancel') throw new Error('cancelled')
    }), change)
    assert.equal(hit, true, change)
    assert.equal((await inheritedRecord(root, 'plus')).kind, 'absent', change)
    assert.equal(lifecycle.peek('plus'), null)
    lifecycle.close()
  }
})

test('a concurrent resume invalidates the earlier source read even for a different target ID', async () => {
  for (const target of ['plus', 'worker']) {
    const root = base()
    const peer = createLifecycleSnapshots({ root, platform: 'darwin' })
    const selection = { revision: 1, skills: [alpha] }
    const original = peer.publish('parent', selection)
    const previous = { previousChildId: 'worker' }
    await peer.prepareInherited('worker', original, {}, current)
    let winner
    const lifecycle = withStorageFault(root, async (op, [path], phase) => {
      if (!winner && op === 'readText' && path.endsWith('inherited.json') && phase === 'after') {
        winner = await peer.prepareInherited('worker', original, { ...previous, allowSkills: [] }, current)
      }
    })
    const parent = lifecycle.publish('parent', selection)
    await assert.rejects(lifecycle.prepareInherited(target, parent, previous, current))
    assert.equal(winner.revision, 2)
    assert.deepEqual((await inheritedRecord(root, 'worker')).payload.skills, [])
    assert.equal((await inheritedRecord(root, 'plus')).kind, 'absent')
    assert.equal(lifecycle.peek(target), null)
  }
})

test('a newer durable record is not proof of the currently live attempt', async () => {
  const root = base()
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  lifecycle.publish('parent', { revision: 0, skills: [alpha] })
  const { agent } = childPayload('worker', 'parent')
  await admit(lifecycle, agent)
  const parent = lifecycle.publish('parent', { revision: 1, skills: [alpha, beta] })
  const before = await inheritedRecord(root, 'worker')
  const store = openCapabilityStore({ root, platform: 'darwin' })
  await store.commit({ kind: 'inherited', sessionId: 'worker' }, 1, () => ({ ...before.payload, skills: [alpha, beta] }))
  for (const target of ['plus', 'worker']) {
    await assert.rejects(lifecycle.prepareInherited(target, parent, { previousChildId: 'worker' }, current))
  }
  assert.deepEqual(lifecycle.snapshotFor('worker', agent).skills, [alpha])
  assert.equal((await inheritedRecord(root, 'plus')).kind, 'absent')
  assert.equal((await inheritedRecord(root, 'worker')).revision, 2)
})

test('a stalled readback has a total deadline and is cancellable; neither outcome rolls back or admits', async () => {
  for (const mode of ['abort', 'close', 'deadline']) {
    const root = base()
    const controller = new AbortController()
    const held = Promise.withResolvers()
    const entered = Promise.withResolvers()
    let renamed = false
    const lifecycle = withStorageFault(root, (op, [path], phase) => {
      if (op === 'rename' && phase === 'after') renamed = true
      if (renamed && op === 'readText' && path.endsWith('inherited.json') && phase === 'after') {
        entered.resolve()
        return held.promise
      }
    })
    const parent = lifecycle.publish('p', { revision: 1, skills: [alpha] })
    const until = performance.now() + (mode === 'deadline' ? 500 : 5000)
    const result = lifecycle.prepareInherited('target', parent, { signal: controller.signal, until }, current)
    const outcome = result.then(() => 'prepared', () => 'refused')
    let timer
    try {
      await Promise.race([entered.promise, outcome])
      assert.equal(renamed, true)
      if (mode === 'abort') controller.abort()
      if (mode === 'close') lifecycle.close()
      const cutoff = new Promise(resolve => { timer = setTimeout(() => resolve('late'), 1200) })
      assert.equal(await Promise.race([outcome, cutoff]), 'refused', mode)
      assert.equal((await inheritedRecord(root, 'target')).revision, 1)
    } finally {
      clearTimeout(timer)
      held.resolve()
    }
    assert.equal(lifecycle.peek('target'), null)
  }
})

test('invalid attempt checks and malformed launch limits never silently become a fresh unrestricted launch', async () => {
  const root = base()
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const parent = lifecycle.publish('parent', { revision: 0, skills: [alpha], mcpServers: ['web'] })
  for (const [limits, guard] of [
    [{}, () => false], [{}, async () => true], [{}, undefined],
    [{ allowSkills: 'alpha' }, current], [{ allowMcpServers: null }, current],
    [Object.create({ previousChildId: 'missing' }), current],
  ]) {
    await assert.rejects(lifecycle.prepareInherited('worker', parent, limits, guard))
    assert.equal((await inheritedRecord(root, 'worker')).kind, 'absent')
  }
})

test('a reserved new ID with an existing accepted selection is not a free child slot', async () => {
  const root = base()
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const parent = lifecycle.publish('p', { revision: 0, skills: [alpha] })
  await writeSelection(root, 'taken', [beta])
  await lifecycle.prepareInherited('worker', parent, {}, current)
  await assert.rejects(lifecycle.prepareInherited('taken', parent, {}, current))
  await assert.rejects(lifecycle.prepareInherited('taken', parent, { previousChildId: 'worker' }, current))
  assert.equal((await inheritedRecord(root, 'taken')).kind, 'absent')
  assert.deepEqual((await lifecycle.prepare('taken')).skills, [beta])
})

test('candidate identifies the exact durable revisions and cannot be edited into a broader admission', async () => {
  const root = base()
  const lifecycle = createLifecycleSnapshots({ root, platform: 'darwin' })
  const parent = lifecycle.publish('parent', { revision: 0, skills: [alpha], mcpServers: ['docs'] })
  const first = await lifecycle.prepareInherited('worker', parent, {}, current)
  assert.equal(first.sessionId, 'worker')
  assert.equal(first.previous, null)
  assert.equal(first.digest, (await inheritedRecord(root, 'worker')).digest)
  const next = await lifecycle.prepareInherited('next', parent, { previousChildId: 'worker' }, current)
  assert.deepEqual(next.previous, { sessionId: 'worker', revision: 1, digest: first.digest })
  assert.equal(next.digest, (await inheritedRecord(root, 'next')).digest)
  assert.throws(() => { next.skills[0].root = '/different' }, TypeError)
  assert.throws(() => { next.mcpServers.push('other') }, TypeError)
  assert.throws(() => { next.previous.revision = 2 }, TypeError)
  assert.equal(lifecycle.peek('next'), null)
})

test('the final target readback must not predate a conflicting write during source revalidation', async () => {
  const root = base()
  const store = openCapabilityStore({ root, platform: 'darwin' })
  const peer = createLifecycleSnapshots({ store })
  const selection = { revision: 1, skills: [alpha] }
  const original = peer.publish('p', selection)
  await peer.prepareInherited('worker', original, {}, current)
  let renamed = false, conflict
  const lifecycle = withStorageFault(root, async (op, [path], phase) => {
    if (op === 'rename' && phase === 'after') renamed = true
    if (renamed && !conflict && op === 'readText' && phase === 'before' && path.endsWith(join('worker', 'inherited.json'))) {
      conflict = await store.commit({ kind: 'inherited', sessionId: 'plus' }, 1, payload => ({ ...payload, skills: [] }))
    }
  })
  const parent = lifecycle.publish('p', selection)
  await assert.rejects(lifecycle.prepareInherited('plus', parent, { previousChildId: 'worker' }, current))
  assert.equal(conflict.status, 'committed')
  assert.deepEqual((await inheritedRecord(root, 'plus')).payload.skills, [])
  assert.equal(lifecycle.peek('plus'), null)
})
