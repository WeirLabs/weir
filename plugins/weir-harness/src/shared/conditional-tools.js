// RC1 tool-registry helpers: per-agent conditional tool inclusions via
// ctx.tools.include({ get, getAll }), replacing the removed register(tool, { when }).
// An inclusion callback must never call ctx.tools (RC1 rejects recursive root reads);
// execution-time checks run outside composition and verify current permission + guards.

export function modeAllows(ctx, agent, name) {
  const presets = ctx.get?.('agentPresets')
  const modes = presets?.serviceFor?.(agent, 'weirModes') ?? ctx.get?.('weirModes')
  return typeof modes?.toolAllowedFor === 'function' ? modes.toolAllowedFor(agent, name) !== false : true
}

/**
 * Include a set of conditionally visible tools on `tools` (defaults to `ctx.tools`).
 * Each definition is evaluated per-agent by `allowed(agent, name)` AND mode policy;
 * execution re-checks the same predicate before invoking the underlying tool.
 *
 * @param {any} ctx
 * @param {Array<any>} definitions
 * @param {(agent: any, name: string) => boolean} allowed
 * @param {{ tools?: any, checkMode?: boolean }} [options]
 */
export function includeConditionalTools(ctx, definitions, allowed, { tools = ctx.tools, checkMode = true } = {}) {
  let closed = false
  const entries = new Map()
  for (const tool of definitions) {
    const wrapped = {
      ...tool,
      async execute(args, exec) {
        const agent = exec?.agent
        if (closed || !agent?.session || !isAdmitted(agent, tool.name)) {
          throw new Error(`Tool "${tool.name}" is not available for this session.`)
        }
        return tool.execute(args, exec)
      },
    }
    entries.set(tool.name, wrapped)
  }

  function isAdmitted(agent, name) {
    if (closed || !agent?.session) return false
    try {
      if (allowed(agent, name) !== true) return false
      if (checkMode && !modeAllows(ctx, agent, name)) return false
      return true
    } catch {
      return false
    }
  }

  function get(name, agent) {
    const wrapped = entries.get(name)
    if (!wrapped || !isAdmitted(agent, name)) return undefined
    return wrapped
  }

  function getAll(agent) {
    if (closed || !agent?.session) return []
    const visible = []
    for (const [name, wrapped] of entries) {
      if (isAdmitted(agent, name)) visible.push(wrapped)
    }
    return visible
  }

  const remove = typeof tools?.include === 'function'
    ? tools.include({ get, getAll, definitions: [...entries.values()] })
    : (() => {
        // Minimal fallback for legacy unit-test fakes that only expose tools.register.
        const disposers = [...entries.values()].map(tool => tools?.register?.(tool)).filter(Boolean)
        return () => { for (const d of disposers) d() }
      })()

  return {
    get,
    getAll,
    dispose() {
      if (closed) return
      closed = true
      remove()
    },
  }
}
