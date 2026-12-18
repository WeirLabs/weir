import { BASH_TOOL_NAMES, checkBashCommand, DEFAULT_ROBASH } from '../delegate/robash-guard.js'
import { checkPwshCommand } from '../delegate/robash-guard-pwsh.js'
import { FALLBACK_TABLES } from '../delegate/whitelist-defaults.js'

const delegators = new Set(['delegate', 'resume_agent', 'terminate_agent', 'supervised_status'])
const nativeDelegators = new Set(['subagent', 'subagent_fork', 'send_message', 'workflow'])
const readJobTools = new Set(['list_jobs', 'job_status', 'job_output', 'job_wait', 'list_agents', 'wait_agent'])
const edits = new Set(['write', 'edit', 'hash_edit', 'lsp_rename', 'str_replace_editor', 'apply_patch', 'delete_file'])
const timelineQueries = ['timeline_read', 'timeline_pull']
const planUpdates = ['todo_write', 'timeline_tree', 'timeline_tasks']
const taskTools = new Set([...timelineQueries, ...planUpdates, 'timeline_reply'])
const observers = new Set([...timelineQueries, 'read', 'grep', 'glob', 'list', 'web_search', 'web_fetch', 'x_search', 'skill', 'blackboard_list', 'blackboard_read', 'worktree_status', 'lsp_hover', 'lsp_definition', 'lsp_references', 'lsp_diagnostics', 'lsp_symbols'])
const coordinationTools = new Set([...planUpdates, 'stop_continuation', 'ask_user_question', 'exit_plan_mode', 'compact_context', 'present'])

export function deniesTool(policy, name) {
  if (!policy) return false
  const { tools, orchestration } = policy
  if (BASH_TOOL_NAMES.includes(name) && tools.bash === 'deny') return true
  if (orchestration.worktree === 'deny' && name.startsWith('worktree_') && name !== 'worktree_status') return true
  if (orchestration.delegation !== 'allow' && nativeDelegators.has(name)) return true
  if (orchestration.delegation === 'deny' && delegators.has(name)) return true
  if (orchestration.delegation === 'readonly-only' && name === 'resume_agent') return true
  if (tools.deny.includes(name) || (tools.allow && !tools.allow.includes(name))) return true
  if (name === 'timeline_reply' && (tools.preset === 'readonly' || tools.preset === 'edit-only')) return !tools.allow?.includes(name)
  if (tools.preset === 'readonly') {
    if (edits.has(name) || name.startsWith('edit_lock_')) return true
    const worktree = orchestration.worktree === 'allow' && name.startsWith('worktree_')
    return !observers.has(name) && !readJobTools.has(name) && !coordinationTools.has(name) && !delegators.has(name) && !BASH_TOOL_NAMES.includes(name) && !worktree && !tools.allow?.includes(name)
  }
  if (tools.preset === 'edit-only') {
    return !observers.has(name) && !edits.has(name) && !coordinationTools.has(name) && !delegators.has(name) && !name.startsWith('worktree_') && !BASH_TOOL_NAMES.includes(name)
  }
  return false
}

function guard(policy, execution) {
  const { name } = execution
  if (deniesTool(policy, name)) return `Current mode does not allow the ${name} tool.`
  if (policy?.tools.bash !== 'readonly' || !BASH_TOOL_NAMES.includes(name)) return
  const command = execution.arguments?.command
  if (typeof command !== 'string') return `Read-only mode requires a ${name} command string.`
  if (name === 'bash') return checkBashCommand(command, DEFAULT_ROBASH)
  return checkPwshCommand(command, { allow: FALLBACK_TABLES.robashPwshAllow, deny: FALLBACK_TABLES.robashPwshDeny, gitAllow: DEFAULT_ROBASH.gitAllow })
}

function discoverNames(tools, agent) {
  const names = new Set()
  if (typeof tools.view === 'function') {
    const viewNames = tools.view(agent)?.restrictableNames ?? tools.view(undefined)?.restrictableNames
    if (viewNames) for (const n of viewNames) names.add(n)
  }
  if (names.size === 0 && typeof tools.getAll === 'function') {
    for (const def of tools.getAll(agent) ?? []) if (def?.name) names.add(def.name)
    for (const def of tools.getAll(undefined) ?? []) if (def?.name) names.add(def.name)
  }
  return names
}

function applyRestrict(tools, agent, policy) {
  const names = discoverNames(tools, agent)
  for (const n of policy.tools.deny ?? []) names.add(n)
  const deny = [...names].filter(name => name !== 'run_code' && deniesTool(policy, name))
  if (policy.tools.allow) {
    // Intersect allow against known names so unknown names don't make RC1
    // tools.restrict() throw; guard() still enforces the exact policy on calls.
    const allow = policy.tools.allow.filter(name => name !== 'run_code' && names.has(name) && !deniesTool(policy, name))
    const filter = { allow, ...(deny.length ? { deny } : {}) }
    return tools.restrict(filter)
  }
  if (!deny.length) return null
  return tools.restrict({ deny })
}

// The host checks a step's definition at dispatch, but restoring the same
// definition after a denial must not restore the old step's permission.
function narrowStep(agent, current) {
  const admitted = current.admitted
  if (!admitted?.size) return
  try {
    for (const [name, definition] of admitted) {
      if (deniesTool(current.policy, name) || agent.ctx.tools.get(name, agent) !== definition) admitted.delete(name)
    }
  } catch { admitted.clear() } // A missing root cannot attest any old grant.
}

export function createModeToolGate() {
  const registrations = new Map()
  function install(agent, current) {
    if (current.syncing) return // restrict and its disposer synchronously emit tools/change
    current.syncing = true
    try {
      current.offMask?.()
      current.offMask = current.policy ? applyRestrict(agent.ctx.tools, agent, current.policy) : null
    } finally { current.syncing = false }
  }
  return {
    sync(agent, policy) {
      let current = registrations.get(agent)
      if (current?.policy === policy) return
      if (!current) {
        current = { policy, offMask: null }
        registrations.set(agent, current)
        current.offGuard = agent.ctx.tools.guard(execution => {
          const denial = guard(current.policy, execution)
          if (denial) return denial
          if (execution.toolStep && taskTools.has(execution.name)) {
            if (execution.toolStep !== current.step || !current.admitted?.has(execution.name)) {
              return `The ${execution.name} authorization for this step expired. Check the current tool list.`
            }
          }
        })
      }
      current.policy = policy
      install(agent, current)
      narrowStep(agent, current)
    },
    capture(agent, step) {
      const current = registrations.get(agent)
      if (!current || !step || current.step === step) return
      current.step = step
      current.admitted = new Map(step.declarations.filter(def => taskTools.has(def.name)).map(def => [def.name, def]))
    },
    resync(agent) {
      const current = registrations.get(agent)
      if (!current || current.syncing) return
      narrowStep(agent, current)
      if (current.policy) install(agent, current)
    },
    detach(agent) {
      const current = registrations.get(agent)
      registrations.delete(agent)
      current?.offMask?.()
      current?.offGuard?.()
    },
    dispose() { for (const agent of registrations.keys()) this.detach(agent) },
  }
}
