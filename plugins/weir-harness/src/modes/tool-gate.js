import { BASH_TOOL_NAMES, checkBashCommand, DEFAULT_ROBASH } from '../delegate/robash-guard.js'
import { checkPwshCommand } from '../delegate/robash-guard-pwsh.js'
import { FALLBACK_TABLES } from '../delegate/whitelist-defaults.js'

const delegators = new Set(['delegate', 'resume_agent', 'terminate_agent', 'supervised_status'])
const nativeDelegators = new Set(['subagent', 'subagent_fork', 'send_message', 'workflow'])
const readJobTools = new Set(['list_jobs', 'job_status', 'job_output', 'job_wait', 'list_agents', 'wait_agent'])
const edits = new Set(['write', 'edit', 'hash_edit', 'lsp_rename', 'str_replace_editor', 'apply_patch', 'delete_file'])
const observers = new Set(['read', 'grep', 'glob', 'list', 'web_search', 'web_fetch', 'x_search', 'skill', 'blackboard_list', 'blackboard_read', 'worktree_status', 'lsp_hover', 'lsp_definition', 'lsp_references', 'lsp_diagnostics', 'lsp_symbols'])
const coordinationTools = new Set(['todo_write', 'stop_continuation', 'ask_user_question', 'exit_plan_mode', 'compact_context', 'present'])

export function deniesTool(policy, name) {
  if (!policy) return false
  const { tools, orchestration } = policy
  if (BASH_TOOL_NAMES.includes(name) && tools.bash === 'deny') return true
  if (orchestration.worktree === 'deny' && name.startsWith('worktree_') && name !== 'worktree_status') return true
  if (orchestration.delegation !== 'allow' && nativeDelegators.has(name)) return true
  if (orchestration.delegation === 'deny' && delegators.has(name)) return true
  if (orchestration.delegation === 'readonly-only' && name === 'resume_agent') return true
  if (tools.deny.includes(name) || (tools.allow && !tools.allow.includes(name))) return true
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

export function createModeToolGate() {
  const registrations = new Map()
  return {
    sync(agent, policy) {
      let current = registrations.get(agent)
      if (current?.policy === policy) return
      if (!current) {
        current = { policy: null, offGuard: null, offMask: null }
        registrations.set(agent, current)
      }
      current.policy = policy
      current.offMask?.()
      current.offMask = null
      if (!policy) {
        current.offGuard?.()
        registrations.delete(agent)
        return
      }
      const tools = agent.ctx.tools
      current.offGuard ??= tools.guard(execution => guard(current.policy, execution))
      // The exact agent view includes inherited preset registrations as well as globals.
      const names = tools.view(agent)?.restrictableNames ?? tools.view(undefined)?.restrictableNames ?? []
      const deny = [...names].filter(name => name !== 'run_code' && deniesTool(policy, name))
      if (deny.length) current.offMask = tools.restrict({ deny })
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
