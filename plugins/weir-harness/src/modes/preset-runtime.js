import { AUDIT_TYPES, createAudit } from '../shared/audit.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { userTextMessage } from '../shared/user-message.js'
import { createModeToolGate, deniesTool } from './tool-gate.js'
import { initialModeState, modeKey, modeView, MODE_PROJECTION_KEY } from './projection.js'
import { resolveModePolicy } from './schema.js'

export function createModeRuntime({ ctx, projection, storeFor, skills, toolGate = createModeToolGate(), audit = createAudit(ctx) }) {
  const live = new Map()
  const policies = new WeakMap()
  const state = agent => isDelegatedChild({ agent }) ? initialModeState() : projection.stateOf(agent.session)
  function policyOf(session, badge) {
    if (!badge) return null
    if (policies.has(badge)) return policies.get(badge)
    const row = badge.kind === 'file' && storeFor(session).catalog().definitions.find(row => row.id === badge.id && row.scope === badge.scope)
    const unavailable = badge.kind === 'file' && !row
    const policy = row ? resolveModePolicy(row.definition, row.scope) : resolveModePolicy(unavailable ? {
      ...badge, tools: { preset: 'readonly', allow: [] }, orchestration: { delegation: 'deny' },
    } : badge, badge.scope, badge.kind)
    if (unavailable) policy.unavailable = true
    policies.set(badge, policy)
    return policy
  }
  const policyFor = agent => agent?.session ? policyOf(agent.session, state(agent).active) : null
  const missingWarning = badge => `Mode "${badge.id}" is unavailable. Run /mode off to exit.`
  const skillWarning = badge => `Pinned Skill "${badge.id}" is not enabled or available.`
  function setDrift(agent, warning) {
    const current = live.get(agent.session)
    if (current && current.warning !== warning) {
      current.warning = warning
      if (warning) audit(agent.session, AUDIT_TYPES.modeWarning, { warning })
    }
  }
  function refresh(agent, narrate) {
    const current = live.get(agent.session)
    const next = state(agent)
    if (!current || current.active === next.active) return
    const policy = policyOf(agent.session, next.active)
    toolGate.sync(agent, policy)
    current.active = next.active
    setDrift(agent, policy?.unavailable ? missingWarning(next.active) : null)
    if (narrate) {
      audit(agent.session, AUDIT_TYPES.modeSwitched, { mode: next.active?.id ?? null, kind: next.active?.kind ?? null })
      for (const warning of next.warnings) audit(agent.session, AUDIT_TYPES.modeWarning, { warning })
    }
  }
  function attach(agent) {
    if (isDelegatedChild({ agent }) || live.get(agent.session)?.agent === agent) return
    const previous = live.get(agent.session)?.agent
    if (previous) toolGate.detach(previous)
    live.set(agent.session, { agent, active: undefined, narrated: modeKey(state(agent).active), warning: null })
    refresh(agent, false)
  }
  function detach(agent) {
    if (live.get(agent.session)?.agent === agent) live.delete(agent.session)
    toolGate.detach(agent)
  }
  ctx.on('agent/created', ({ agent }) => { attach(agent) })
  ctx.on('agent/disposed', ({ agent }) => { detach(agent) })
  ctx.sessionProjections.onChanged((session, key) => {
    const agent = key === MODE_PROJECTION_KEY && live.get(session)?.agent
    if (agent) refresh(agent, true)
  })
  ctx.on('system-prompt/assemble', (_presentation, { agent, toolStep }, next) => {
    if (agent && live.get(agent.session)?.agent === agent) toolGate.capture(agent, toolStep)
    return next()
  })
  ctx.on('tools/change', () => {
    for (const entry of live.values()) toolGate.resync?.(entry.agent)
  })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    const current = live.get(agent.session)
    if (current?.agent !== agent || decision.kind !== 'enter' || signal?.aborted) return decision
    const { active } = state(agent), key = modeKey(active)
    if (current.narrated === key) return decision
    current.narrated = key
    const name = (active?.name ?? 'Default').replace(/[<>\r\n]/g, ' ')
    const notice = userTextMessage(`<system-reminder>\n[mode changed: ${name}]\n</system-reminder>`, 'weir-mode')
    return { ...decision, messages: [...decision.messages, notice] }
  })
  async function statusFor(session, view, agent) {
    const { active, warnings } = view
    if (!active) return view
    let warning
    if (active.kind === 'file') {
      if (!storeFor(session).catalog().definitions.some(row => row.id === active.id && row.scope === active.scope)) warning = missingWarning(active)
    } else if (!await skills.load(agent ?? { session, id: session.id ?? session.header.id }, active.id)) warning = skillWarning(active)
    return warning ? { ...view, warnings: [...new Set([...warnings, warning])] } : view
  }
  return {
    state, policyFor, setDrift, skillWarning, statusFor,
    attach, detach,
    status: agent => statusFor(agent.session, modeView(state(agent)), agent),
    toolAllowedFor: (agent, toolName) => !deniesTool(policyFor(agent), toolName),
    delegationCeilingFor: agent => policyFor(agent)?.orchestration.delegation ?? 'allow',
    todoDriverEnabledFor: agent => policyFor(agent)?.orchestration.todoDriver ?? true,
    openTurn: agent => ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq !== null,
    dispose() { live.clear(); toolGate.dispose() },
  }
}
