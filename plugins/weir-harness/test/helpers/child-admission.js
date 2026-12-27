import assert from 'node:assert/strict'
import { createTimelineEvidence } from '../../src/delegate/timeline-evidence.js'
import { replayAdmission } from '../../src/delegate/child-admission-replay.js'
import { validReceipt } from '../../src/delegate/child-composition.js'
import { receiptFixture } from './spawn-harness.js'
import { createLifecycleSnapshots } from '../../src/capabilities/lifecycle-snapshot.js'
import { lifecycleFeedRegistry } from '../../src/capabilities/lifecycle-feed.js'
import { createSkillSelectionProvider } from '../../src/capabilities/skill-selection-provider.js'

export function parentSelection(profile) {
  const lifecycle = createLifecycleSnapshots({ profileContext: profile, platform: 'darwin' })
  const manager = {}
  const provider = createSkillSelectionProvider({ control: { invalidate() {} }, inventory: async () => ({ complete: true, candidates: [] }), readSelection: async () => [] })
  const release = lifecycleFeedRegistry.register({ lifecycle, manager: () => manager, provider,
    sameProfile: current => current.home === profile.home && current.name === profile.name })
  return { lifecycle, agentPresets: { serviceFor: (_, key) => key === 'weirMcpManager' ? manager : undefined },
    register(agent) {
      if (lifecycle.owns(agent) || agent.session.header.delegationDepth) return
      lifecycle.agentCreated({ agent })
      lifecycle.publish(agent.id, { revision: 0, skills: [], mcpServers: [] })
    }, close() { release(); lifecycle.close() } }
}

export function seedChild(selection, parent, id, agent) {
  const child = agent ?? { id, session: { id, header: { delegationDepth: 1, parentSession: parent.id } } }
  selection.lifecycle.agentCreated({ agent: child })
  if (!agent) selection.lifecycle.forget(child)
}
// Seed the actual private v1 record before constructing a recovered registry.
export async function resumeEvidence(parent, childId, lanes, laneId) {
  const { profile, replayIO } = receiptFixture()
  const agents = new Map([[parent.id, parent]])
  const selection = parentSelection(profile)
  const ctx = { get: key => ({ agents, agentPresets: selection.agentPresets, profileContext: profile })[key], on() {} }
  const cwd = parent.session.header.cwd ??= '/repo'
  selection.register(parent)
  seedChild(selection, parent, childId)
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
  }, replay.prepareResume, owner => () => checkOwner(owner))
}
