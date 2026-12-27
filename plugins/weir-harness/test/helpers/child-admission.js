import assert from 'node:assert/strict'
import { createTimelineEvidence } from '../../src/delegate/timeline-evidence.js'
import { replayAdmission } from '../../src/delegate/child-admission-replay.js'
import { validReceipt } from '../../src/delegate/child-composition.js'
import { receiptFixture } from './spawn-harness.js'
import { createLifecycleSnapshots } from '../../src/capabilities/lifecycle-snapshot.js'
import { lifecycleFeedRegistry } from '../../src/capabilities/lifecycle-feed.js'
import { createSkillSelectionProvider } from '../../src/capabilities/skill-selection-provider.js'
import { delegationSelectionFor } from '../../src/capabilities/lifecycle-admission.js'
import { afterEach } from 'node:test'

// Some legacy driver tests intentionally share a parent object across cases.
// A new test is a new Host: dispose the previous retained selection first.
const mounts = new Set()
afterEach(() => { for (const close of mounts) close() })

export function parentSelection(profile) {
  const lifecycle = createLifecycleSnapshots({ profileContext: profile, platform: 'darwin' })
  const manager = {}
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, inventory: async () => ({ complete: true, candidates: [] }), readSelection: async () => [] })
  const release = lifecycleFeedRegistry.register({ lifecycle, manager: () => manager, provider,
    refresh: agent => provider.refreshSession(agent.id),
    sameProfile: current => current.home === profile.home && current.name === profile.name })
  function close() { if (mounts.delete(close)) { release(); lifecycle.close() } }
  mounts.add(close)
  return { lifecycle, profile, agentPresets: { serviceFor: (_, key) => key === 'weirMcpManager' ? manager : undefined },
    register(agent) {
      if (lifecycle.owns(agent) || agent.session.header.delegationDepth) return
      lifecycle.agentCreated({ agent })
      lifecycle.publish(agent.id, { revision: 0, skills: [], mcpServers: [] })
    }, close }
}

export async function seedChild(selection, parent, id) {
  const child = { id, session: { id, header: childHistory(parent, id, 'worker').header } }
  const agents = new Map([[parent.id, parent]])
  const ctx = { get: key => ({ profileContext: selection.profile, agentPresets: selection.agentPresets, agents })[key] }
  const owner = delegationSelectionFor(ctx, parent)
  const attempt = await owner.prepareInherited(id, {}, () => agents.get(parent.id) === parent)
  await attempt.activate(attempt.candidate, proof => proof === attempt.candidate, () => {
    agents.set(id, child)
    selection.lifecycle.agentCreated({ agent: child })
  })
  selection.lifecycle.forget(child)
}

export function childHistory(parent, id, label, agentPreset) {
  const header = { id, parentSession: parent.id, delegationDepth: 1, origin: 'subagent', cwd: parent.session.header.cwd, agentPreset }
  const events = [
    { seq: 0, type: 'subagent/descriptor', data: { provider: 'spawn', mode: 'continuable', label } },
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const row = { id, parentId: parent.id, depth: 1, kind: 'child', activity: 'inactive', mode: 'continuable', label }
  return { header, row, subagents: { listDescendants: async () => [row] }, sessionQuery: {
    async observeSession(target) {
      assert.equal(target, id)
      return { header, events, cursor: 2, inheritedEventCount: 0, [Symbol.dispose]() {} }
    },
  } }
}
// Seed the actual private v1 record before constructing a recovered registry.
export async function resumeEvidence(parent, childId, lanes, laneId) {
  const { profile, replayIO } = receiptFixture()
  const agents = new Map([[parent.id, parent]])
  const selection = parentSelection(profile)
  const history = childHistory(parent, childId, 'worker')
  const ctx = { subagents: history.subagents, get: key => ({ ...history, agents, agentPresets: selection.agentPresets, profileContext: profile })[key], on() {} }
  const cwd = parent.session.header.cwd ??= '/repo'
  history.header.cwd = cwd
  selection.register(parent)
  await seedChild(selection, parent, childId)
  const spec = laneId && await lanes.guardSpecOf(parent.session, laneId, { childId, readOnly: false })
  if (laneId) assert.ok(spec)
  const record = { version: 1, parentId: parent.id, childId, lane: 'supervised', label: 'worker', persona: 'Worker',
    target: { kind: 'category', name: 'quick' }, toolFilter: { deny: [] }, readOnly: false,
    worktree: spec ? { laneId, readOnly: false, lanePath: spec.lanePath, scope: spec.scope } : null }
  const checkOwner = owner => assert.equal(owner, parent)
  const valid = (value, id, owner) => validReceipt(value, id, owner, { categories: { quick: {} } })
  const replay = replayAdmission({ ctx, lanes: () => lanes, valid, checkOwner, retired: new WeakSet() })
  assert.equal((await replayIO.save(childId, cwd, record, { isCurrent: () => agents.get(parent.id) === parent })).ok, true)
  return createTimelineEvidence(ctx, () => undefined, async (owner, id, options) => {
    checkOwner(owner)
    const result = await replayIO.read(id, cwd, options)
    assert.deepEqual(result, { ok: true, value: record })
    return result.value
  }, async (...args) => {
    const ready = await replay.prepareResume(...args)
    return { ...ready, deliver: send => ready.deliver(() => {
      const agent = { id: childId, session: { id: childId, header: history.header } }
      agents.set(childId, agent)
      selection.lifecycle.agentCreated({ agent })
      return send()
    }) }
  }, owner => () => checkOwner(owner))
}
