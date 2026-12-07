import { filterUnsupportedEffort, resolveTargetRoute, snapshotProviders } from '../delegate/resolver.js'
import { enumeratePresetUnits, validPresetPayload } from '../capabilities/store/enumerate.js'
import { workspaceKeyOf } from '../capabilities/preset-library.js'

const sandboxRank = ['read-only', 'workspace-write', 'danger-full-access']
// 'ask' permits a user-approved escape from a confining sandbox; 'never' does not.
const approvalRank = ['never', 'ask']

function nonEscalating(from, to) {
  return [['sandbox', sandboxRank], ['approval', approvalRank]].every(([key, values]) => {
    const a = values.indexOf(from?.[key]), b = values.indexOf(to?.[key])
    return a >= 0 && b >= 0 && b <= a
  })
}
export const skillOptions = agent => ({ cwd: agent.session?.header?.cwd, scope: { session: { id: agent.id ?? agent.session.id } } })
export const sameModel = (a, b) => !!a && !!b && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
const detail = cause => cause instanceof Error ? cause.message : String(cause)

export function createCapabilityAxis({ store, faceFor, apply }) {
  const presetUnits = async options => {
    const listed = await enumeratePresetUnits(store(), { workspaceKey: workspaceKeyOf(options) ?? undefined })
    if (listed.kind !== 'ok') throw new Error(listed.reason)
    return listed.presets.filter(row => validPresetPayload(row.document))
  }
  return {
    async names(cwd) {
      return [...new Set((await presetUnits({ cwd })).map(row => row.document.name))].sort()
    },
    async preset(agent, name) {
      const listed = await presetUnits(skillOptions(agent))
      const matches = listed.filter(row => row.document.name === name)
      const scoped = matches.filter(row => row.scope === 'workspace')
      const row = (scoped.length ? scoped : matches)
      if (row.length > 1) throw new Error(`Capability Preset "${name}" is ambiguous.`)
      return row[0]?.document.selection ?? null
    },
    async snapshot(agent) {
      const record = await store().read({ kind: 'selection', sessionId: agent.id })
      if (record.kind === 'ok') return { revision: record.revision, selection: { skills: record.payload.skills, mcpServers: record.payload.mcpServers ?? [] } }
      if (record.kind !== 'absent') throw new Error(`Accepted Capability selection unavailable (${record.kind}).`)
      const face = faceFor(agent)
      const observed = await face?.provider?.list(skillOptions(agent))
      if (observed?.complete !== true) throw new Error('Initial Capability selection unavailable.')
      const snapshot = face.lifecycle?.snapshotFor(agent.id)
      return { revision: 0, selection: { skills: observed.candidates.filter(row => row.selected && row.identity).map(row => row.identity), mcpServers: [...(snapshot?.mcpServers ?? [])] } }
    },
    apply,
  }
}

export function createModeCoordinator({ llm, capabilities, permissions }) {
  return async (agent, before, policy, { cancel = false, inTurn = false, signal } = {}) => {
    const pending = before.pendingRecord, active = before.activeRecord
    const warnings = []
    const result = {
      warnings, preModeModel: null, modeAppliedModel: null, restoreOnExit: false,
      preModeCapabilitiesSnapshot: null, appliedCapabilitiesRevision: null, restoreCapabilitiesOnExit: false,
    }
    const report = (label, cause) => warnings.push(`${label}: ${detail(cause)}`)
    let selection, preset
    if (policy?.model) {
      try {
        const route = await filterUnsupportedEffort(llm, resolveTargetRoute(policy.model, await snapshotProviders(llm), true))
        if (route.kind !== 'resolved') throw new Error(route.kind === 'unavailable' ? route.reason : 'No model route is configured.')
        const { kind, ...chosen } = route
        selection = chosen
      } catch (cause) { report('Mode model unchanged', cause) }
    }
    if (policy?.capabilityPreset) {
      try {
        preset = await capabilities.preset(agent, policy.capabilityPreset)
        if (!preset) throw new Error('Preset not found.')
      } catch (cause) { report(`Capability Preset "${policy.capabilityPreset}" not applied`, cause) }
    }
    signal?.throwIfAborted()
    try {
      if (pending?.stagedCapabilities || active?.appliedCapabilitiesRevision != null || preset) {
        const observed = await capabilities.snapshot(agent)
        const previous = pending?.stagedCapabilities?.revision === observed.revision ? pending.stagedCapabilities.previous : observed
        const ownsActive = active?.appliedCapabilitiesRevision === previous.revision
        const baseline = ownsActive && active.restoreCapabilitiesOnExit ? active.preModeCapabilitiesSnapshot : previous
        const desired = cancel ? previous.selection : preset ?? baseline.selection
        // An equal selection must not create a fresh revision or invalidate a
        // previous manual Apply. Only an actual staged change needs undo.
        const revision = JSON.stringify(desired) === JSON.stringify(observed.selection) ? observed.revision : await capabilities.apply(agent, desired, observed.revision)
        if (cancel) {
          if (ownsActive && revision !== active.appliedCapabilitiesRevision) result.rebasedCapabilitiesRevision = revision
        } else {
          if (preset) {
            result.preModeCapabilitiesSnapshot = baseline
            result.appliedCapabilitiesRevision = revision
            result.restoreCapabilitiesOnExit = policy.restoreCapabilitiesOnExit
          }
          if (revision !== previous.revision) result.stagedCapabilities = { revision, previous }
        }
      }
    } catch (cause) { report('Mode Capabilities unchanged or could not be restored', cause) }
    try {
      const current = agent.model?.current()
      const previous = sameModel(pending?.stagedModel?.selection, current) ? pending.stagedModel.previous : current
      const baseline = sameModel(active?.modeAppliedModel, previous) && active.restoreOnExit ? active.preModeModel : previous
      const desired = cancel ? previous : selection ?? baseline
      if (desired && !sameModel(desired, current)) agent.model.select(desired)
      if (!cancel && desired) {
        if (selection) {
          result.preModeModel = baseline ?? null
          result.modeAppliedModel = selection
          result.restoreOnExit = policy.model.restoreOnExit
        }
        if (!sameModel(desired, previous)) result.stagedModel = { selection: desired, previous: previous ?? null }
      }
    } catch (cause) { report('Mode model unchanged or could not be restored', cause) }
    if (policy?.permissionPreset) {
      try {
        const service = permissions()
        if (!service) throw new Error('The permission preset service is unavailable.')
        const desired = service.resolve(policy.permissionPreset)
        if (policy.scope === 'project' || inTurn) {
          let current
          try { current = service.resolve(service.current(agent.session)) } catch { /* unknown comparison fails closed */ }
          if (!nonEscalating(current, desired)) throw new Error(policy.scope === 'project' ? 'Project modes cannot escalate permissions.' : 'Permissions cannot be loosened while a turn is running.')
        }
        service.set(agent.session, policy.permissionPreset)
      } catch (cause) { report(`Permission Preset "${policy.permissionPreset}" not applied`, cause) }
    }
    return result
  }
}
