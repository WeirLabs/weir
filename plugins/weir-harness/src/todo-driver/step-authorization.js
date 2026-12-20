// A cached pre-upgrade projections.js only exports readCut.
export const timelineTools = ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read']

const taskTools = new Set([...timelineTools, 'timeline_reply', 'todo_write'])

// Native dispatch checks the declared definition, but cannot see a temporary
// loss of access if the same object is back by the time approval resolves.
export function authorizeTaskSteps(agent) {
  const tools = agent.ctx.tools
  const grants = new Map()
  let current
  function narrow() {
    try {
      for (const [name, definition] of grants) {
        if (tools.get(name, agent) !== definition) grants.delete(name)
      }
    } catch { grants.clear() }
  }
  const dispose = tools.guard(({ name, toolStep, definition }) => {
    if (!toolStep || !taskTools.has(name)) return
    if (toolStep !== current || !grants.has(name) || grants.get(name) !== definition) {
      return `The ${name} authorization for this step expired. Check the current tool list.`
    }
  })
  return {
    dispose, narrow,
    capture(step) {
      if (!step || current === step) return
      current = step
      grants.clear()
      for (const def of step.declarations) if (taskTools.has(def.name)) grants.set(def.name, def)
      narrow()
    },
  }
}
