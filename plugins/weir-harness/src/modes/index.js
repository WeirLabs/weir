import { dirname } from 'node:path'
import { capabilityReadFeed } from '../capabilities/capability-remote.js'
import { openCapabilityStore } from '../capabilities/store/store.js'
import { resolveStoreRoot } from '../capabilities/store/paths.js'
import { createModeStore } from './loader.js'
import { createModeCommand } from './command.js'
import { createCapabilityAxis, createModeCoordinator } from './coordination.js'
import { createModeSkills, registerModePrompt } from './prompt.js'
import { modeProjection } from './projection.js'
import { feedModesBridge } from './remote.js'
import { createModeRuntime } from './preset-runtime.js'
import { registerStatusProbe } from '../status/bridge.js'

export const name = 'weir-modes'
export const inject = ['agents', 'commands', 'llm', 'sessionProjections', 'systemPrompt']

export async function apply(ctx, { presetId = 'weir' } = {}) {
  const projection = await ctx.sessionProjections.register(modeProjection)
  const profile = () => ctx.get('profileContext')
  const capabilityStore = () => openCapabilityStore({ profileContext: profile() })
  const registry = () => ctx.get('agentPresets')
  const mounts = { agents: () => ctx.agents, agentPresets: registry }
  const faceFor = agent => {
    try { return capabilityReadFeed(presetId, agent.id, mounts).faces } catch { return null }
  }
  const storeFor = session => {
    const located = resolveStoreRoot(profile())
    return createModeStore({ profileRoot: located.supported ? dirname(located.root) : null, cwd: session?.header?.cwd ?? null })
  }
  const skills = createModeSkills({ providerFor: agent => faceFor(agent)?.provider })
  // Use the owning preset's existing Apply handler without executing a second
  // slash command or appending an extra command lifecycle to the session.
  const applyCapabilities = async (agent, selection, expectedRevision) => {
    const command = ctx.commands.find(agent, 'capabilities')
    if (!command) throw new Error('Capability Apply unavailable.')
    const draft = { requestId: crypto.randomUUID(), expectedRevision, skills: selection.skills, mcpServers: selection.mcpServers }
    const result = await command.handler({ agent, rawInput: `apply ${JSON.stringify(draft)}`, attachments: [], signal: new AbortController().signal })
    let receipt
    try { receipt = JSON.parse(result.text) } catch { throw new Error(result.text ?? 'Capability Apply returned no receipt.') }
    if (receipt.status !== 'applied' || !Number.isSafeInteger(receipt.revision)) throw new Error(`Capability Apply did not succeed (${receipt.reason ?? receipt.status}).`)
    return receipt.revision
  }
  const capabilities = createCapabilityAxis({ store: capabilityStore, faceFor, apply: applyCapabilities })
  const runtime = createModeRuntime({ ctx, projection, storeFor, skills })
  const coordinate = createModeCoordinator({ llm: ctx.llm, capabilities, permissions: () => ctx.get('permissionPresets') })
  const service = {
    toolAllowedFor: runtime.toolAllowedFor,
    delegationCeilingFor: runtime.delegationCeilingFor,
    todoDriverEnabledFor: runtime.todoDriverEnabledFor,
    worktreeEnabledFor: agent => runtime.policyFor(agent)?.orchestration.worktree !== 'deny',
  }
  ctx.reflect.provide('weirModes', service)
  const command = createModeCommand({ runtime, storeFor, skills, coordinate })
  ctx.commands.register(command)
  // Recomposition keeps the Agent (including its guards), but moves prompt
  // assembly. Capability refreshes broadcast the same event without moving it.
  ctx.on('agent-preset/selected', id => {
    const agent = ctx.agents.get(id)
    if (!agent?.session) return
    const owner = registry()?.serviceFor(agent, 'weirModes')
    // In the unscoped Host mirror the existing /mode handler remains visible
    // without a preset service. Preserve its creation binding, never grant one.
    if (!owner && ctx.commands.find(agent, 'mode')?.handler === command.handler) return
    if (owner === service) runtime.attach(agent)
    else runtime.detach(agent)
  })
  registerModePrompt(ctx, runtime, skills)
  ctx.effect(() => () => runtime.dispose(), 'weir modes tool registrations')
  ctx.effect(() => feedModesBridge(presetId, {
    service, storeFor, skills, runtime, capabilityNames: capabilities.names,
  }), 'weir modes remote bridge')
  ctx.effect(() => registerStatusProbe('modes', ({ agent, session }) => {
    if (!session || (agent && registry()?.serviceFor?.(agent, 'weirModes') !== service)) return null
    const active = projection.stateOf(session).active
    return active ? { id: active.id, label: active.name ?? active.id } : null
  }), 'weir modes status bridge')
}
