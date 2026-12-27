import assert from 'node:assert/strict'
import { afterEach } from 'node:test'
import { lifecycleFeedRegistry } from '../../src/capabilities/lifecycle-feed.js'
import { delegationSelectionFor } from '../../src/capabilities/lifecycle-admission.js'
import { createSkillSelectionProvider } from '../../src/capabilities/skill-selection-provider.js'

const rows = new Map()
afterEach(() => { for (const row of rows.values()) row.release(); rows.clear() })

// Lifecycle-only seam. The caller supplies the same real store across restarts.
export async function admit(lifecycle, child, limits = {}, parent) {
  let row = rows.get(lifecycle)
  if (!row) {
    const snapshot = lifecycle.peek(child.session.header.parentSession)
    const manager = {}, profileContext = {}, agents = new Map()
    const provider = createSkillSelectionProvider({ control: { invalidate() {} }, inventory: async () => ({ complete: true, candidates: [] }), readSelection: async () => [] })
    const release = lifecycleFeedRegistry.register({ lifecycle, provider, manager: () => manager,
      sameProfile: current => current === profileContext, refresh: agent => provider.refreshSession(agent.id) })
    const ctx = { get: key => ({ agents, profileContext, agentPresets: { serviceFor: () => manager } })[key] }
    if (!parent) {
      parent = { id: snapshot.sessionId, session: { id: snapshot.sessionId, header: {} } }
      lifecycle.agentCreated({ agent: parent })
      lifecycle.publish(parent.id, snapshot)
    }
    agents.set(parent.id, parent)
    row = { ctx, parent, agents, release }
    rows.set(lifecycle, row)
  }
  child.id = child.session.id
  const owner = delegationSelectionFor(row.ctx, row.parent)
  const attempt = await owner.prepareInherited(child.id, limits, () => row.agents.get(row.parent.id) === row.parent)
  await attempt.activate(attempt.candidate, proof => proof === attempt.candidate, () => {
    row.agents.set(child.id, child)
    assert.equal(lifecycle.agentCreated({ agent: child }), undefined)
  })
  return row
}
