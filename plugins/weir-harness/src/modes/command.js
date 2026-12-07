import { isDelegatedChild } from '../shared/child-scope.js'
import { modeBadge, resolveModePolicy } from './schema.js'
import { modeKey, OFF, parseModeInput, transitionReceipt } from './projection.js'

const label = badge => badge?.name ?? 'Default'
const success = text => ({ kind: 'success', text })
const failure = text => ({ kind: 'error', text })

export function createModeCommand({ runtime, storeFor, skills, coordinate }) {
  const busy = new WeakSet()
  return {
    name: 'mode',
    description: 'List, switch, pin, or exit a session mode.',
    input: { hint: '[list | <id> | pin <skill> | off | status]' },
    async handler({ agent, rawInput, signal }) {
      if (!agent?.session || isDelegatedChild({ agent })) return failure('Modes are available only in the main session.')
      const requested = parseModeInput(rawInput)
      if (!requested) return failure('Usage: /mode list | <id> | pin <skill> | off | status')
      if (requested.kind === 'list') {
        const { modes, diagnostics } = storeFor(agent.session).catalog()
        return success(['default — no active mode', ...modes.map(row => `${row.id} — ${row.name} (${row.scope})`), ...diagnostics.map(row => `${row.path}: ${row.message}`)].join('\n'))
      }
      if (requested.kind === 'status') {
        const { active, pending, warnings } = await runtime.status(agent)
        return success([`Mode: ${label(active)}.`, ...(pending ? [`Pending: ${label(pending)}.`] : []), ...warnings].join('\n'))
      }
      if (busy.has(agent.session)) return failure('Another mode switch is in progress.')
      busy.add(agent.session)
      try {
        let policy = null
        if (requested.kind === 'file') {
          const row = storeFor(agent.session).catalog().modes.find(entry => entry.id === requested.id)
          if (!row) return failure(`Mode "${requested.id}" is not available. Run /mode list to see available modes.`)
          policy = resolveModePolicy(row.definition, row.scope)
        }
        if (requested.kind === 'skill') {
          const skill = await skills.load(agent, requested.id, signal)
          if (!skill) return failure(`Skill "${requested.id}" is not enabled or available. Enable it in Capabilities first.`)
          policy = resolveModePolicy(skill, undefined, 'skill')
        }
        signal?.throwIfAborted()
        const state = runtime.state(agent)
        const target = policy ? modeBadge(policy) : OFF
        if (modeKey(target) === modeKey(state.pending) && state.pending) return success(`${label(target)} is already queued.`)
        const same = modeKey(target) === modeKey(state.active)
        if (same && !state.pending) return success(`${label(target)} is already active.`)
        const inTurn = runtime.openTurn(agent)
        const record = await coordinate(agent, state, same ? null : policy, { cancel: same, inTurn, signal })
        const text = same ? 'Pending mode switch cancelled.' : runtime.openTurn(agent) ? `Mode queued: ${label(target)}.` : `Mode: ${label(target)}.`
        return success(transitionReceipt([text, ...record.warnings].join('\n'), { ...record, target }))
      } catch (cause) {
        return failure(`Could not switch mode: ${cause instanceof Error ? cause.message : String(cause)}`)
      } finally { busy.delete(agent.session) }
    },
  }
}
