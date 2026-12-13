import { collectOfficialMcpServers, CONNECTOR_INCARNATION, isConnectorsModeActive } from './connectors-mcp.js'
import { acceptedSnapshot } from './mcp-gate.js'

const resources = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])

// setRoot includes the Host's scoped registration view. Read that view, never
// ctx.tools: it includes the Agent's own layer and already applies restrictions.
function filteredRoot(policyFor) {
  const local = new Map(), sources = new Set()
  return {
    register(tool) {
      if (local.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`)
      local.set(tool.name, tool)
      return () => { if (local.get(tool.name) === tool) local.delete(tool.name) }
    },
    include(registry) {
      const record = { registry }
      sources.add(record)
      return () => { sources.delete(record) }
    },
    get(name, scope) {
      let tool = local.get(name)
      for (const { registry } of sources) {
        const candidate = registry.get(name, scope)
        if (candidate === undefined) continue
        if (tool && tool !== candidate) throw new Error(`Conflicting definitions for tool: ${name}`)
        tool = candidate
      }
      if (tool && name.startsWith('mcp__') && policyFor(scope)?.deniedOwners(name).length) return undefined
      return tool
    },
    getAll(scope) {
      const tools = [...local.values()]
      for (const { registry } of sources) tools.push(...registry.getAll(scope))
      if (!tools.some(tool => tool.name.startsWith('mcp__'))) return tools
      const policy = policyFor(scope)
      return policy ? tools.filter(tool => !policy.deniedOwners(tool.name).length) : tools
    },
  }
}

function filterResourceNames(text, denied) {
  if (!text || typeof text !== 'string') return text
  const array = text.match(/\[[^\]]*\]/)?.[0]
  if (!array) return text
  let names
  try { names = JSON.parse(array) } catch { return text }
  if (!names.every(name => typeof name === 'string')) return text
  const visible = names.filter(name => !denied(name))
  if (visible.length === names.length) return text
  return visible.length ? text.replace(array, () => JSON.stringify(visible)) : ''
}

function isScoped(ctx) {
  for (let cur = ctx; cur && cur !== Object.prototype; cur = Object.getPrototypeOf(cur)) {
    if (Object.getOwnPropertySymbols(cur).some(sym => sym.description === 'dsh.scope' && cur[sym] !== undefined)) return true
  }
  return false
}

export function createConnectorsMcpGate({ ctx, lifecycle, isConnectorsMode = () => isConnectorsModeActive(ctx),
  officialServerNames = () => collectOfficialMcpServers(ctx) }) {
  const tools = ctx.get?.('tools') ?? ctx.tools
  // Headless startup may precede tool-registry-native. Never claim its root.
  const hostFallback = !isScoped(ctx) && typeof tools?.setHosts === 'function'
  function policyFor(agent) {
    if (!agent?.session?.id || !isConnectorsMode()) return null
    // Real preset roots are already scope-filtered by DSH. Only a bare
    // headless composition can share the fallback host with another preset.
    const preset = agent.session.header?.agentPreset
    if (hostFallback && preset && !['weir', 'weir-creative'].includes(preset)) return null
    const snapshot = lifecycle && acceptedSnapshot(lifecycle, agent, { parentFallback: true })
    const selected = new Set(Array.isArray(snapshot?.mcpServers) ? snapshot.mcpServers : [])
    const stamps = snapshot?.mcpIncarnations
    const official = officialServerNames()
    const names = official instanceof Map ? [...official.keys()] : [...official]
    const denied = name => !selected.has(name)
      || (stamps != null && (!Object.hasOwn(stamps, name) || stamps[name] !== CONNECTOR_INCARNATION))
      || (official instanceof Map && official.get(name)?.status?.state !== 'connected')
    // Server names may themselves contain '__'. Never infer ownership by
    // splitting at the first delimiter: every possible owner must be enabled.
    const blocked = names.filter(denied)
    return {
      denied: name => blocked.includes(name),
      deniedOwners: name => name.startsWith('mcp__') ? blocked.filter(server => name.startsWith(`mcp__${server}__`)) : [],
    }
  }
  const root = filteredRoot(policyFor)
  if (hostFallback) {
    try { tools.setHosts(root) } catch (cause) {
      if (!cause.message.includes('Only one tool host registry')) throw cause
      ctx.logger?.warn?.('MCP visibility filtering unavailable: tool host registry already installed')
    }
  } else {
    tools?.setRoot?.(root)
  }
  tools?.guard?.(exec => {
    const name = exec?.name
    if (!name?.startsWith('mcp__') && !resources.has(name)) return
    const policy = policyFor(exec.agent)
    if (!policy) return
    const server = exec.arguments?.server
    const denied = resources.has(name) && typeof server === 'string' && policy.denied(server)
      ? [server] : policy.deniedOwners(name)
    if (denied.length) return `MCP server access denied for ${denied.join(', ')}. Select and Apply in the Weir capability manager and check the connection in DSH Plugins -> Connectors.`
  })
  ctx.on?.('system-prompt/assemble', async (_assembly, context, next) => {
    const result = await next()
    const agent = context?.scope?.session?.id ? context.scope : { session: context?.session }
    const policy = policyFor(agent)
    if (!policy) return result
    for (const section of result.sections) {
      const server = /^mcp:([^:]+)(?::tools)?$/.exec(section.name)?.[1]
      // Empty text retires a previously committed section; deleting it would
      // leave old instructions active in the session's prompt history.
      if (server && policy.denied(server)) section.text = ''
      if (section.name === 'mcp-resource-servers') section.text = filterResourceNames(section.text, policy.denied)
    }
    return result
  })
  return { notifyChange: () => ctx.emit?.('tools/change') }
}
