// Worktree mode guard for MAIN agents: while the session's projected mode is
// on, file writes are refused and the shell is read-only (the same whitelist
// the read-only children use, plus the lane-inspection queries). Evaluated per
// call — toggling the mode never re-registers anything. Children are not
// affected: they are either lane workers (with their own lane guard) or
// read-only already.
//
// Attachment is belt and braces, because the delegate plugin can mount AFTER
// the first main agent of a preset was created (the first Weir session
// after a restart mounts the preset for that very agent, so its
// `agent/created` event is already past — observed in desktop acceptance):
//   1. one guard on the plugin's own tool scope, which every agent of the
//      preset inherits through its scope chain;
//   2. a per-agent guard for every main agent that already exists at mount;
//   3. a per-agent guard for every main agent created later.
// Duplicate verdicts are harmless (guards only refuse).
import { checkBashCommand } from './robash-guard.js'
import { checkPwshCommand } from './robash-guard-pwsh.js'
import { decideModeCall } from '../worktree/guard.js'

/**
 * @param {any} ctx - delegate plugin ctx (tools, agents, agent events)
 * @param {{ lanes: () => any, robash: () => { enabled: boolean, lists: { bash: any, pwsh: any } } }} deps
 * @returns {() => void} dispose
 */
export function attachWorktreeModeGuard(ctx, deps) {
  let closed = false
  const disposed = new WeakSet()
  /** @param {any} execution @param {any} [owner] - the agent a per-agent guard was attached to */
  const decide = (execution, owner) => {
    const agent = execution?.agent ?? owner
    if (!agent) return undefined
    // Per-agent guards apply along the scope chain: judge only the owner's own calls.
    if (owner && execution?.agent && execution.agent !== owner) return undefined
    if ((agent.session?.header?.delegationDepth ?? 0) !== 0) return undefined
    let mode
    if (!closed && !disposed.has(agent)) {
      try { mode = deps.lanes()?.modeOf?.(agent.session) } catch { /* No proof of mode off. */ }
    }
    if (mode === false) return undefined
    if (mode !== true) return decideModeCall(execution, () => 'mode unavailable')
      ? 'Worktree mode cannot be verified; writes and shell calls are unavailable' : undefined
    return decideModeCall(execution, (command, shell, allowLiteralCommand) => {
      const unavailable = 'the command whitelist is unavailable'
      try {
        const lists = deps.robash()?.lists
        if (!lists?.[shell] || lists.revoked) return unavailable
        return shell === 'pwsh' ? checkPwshCommand(command, lists.pwsh) : checkBashCommand(command, lists.bash, { allowLiteralCommand })
      } catch { return unavailable }
    })
  }

  /** @type {Array<() => void>} */
  const disposers = []
  const scopeGuard = ctx.tools?.guard?.((/** @type {any} */ execution) => decide(execution))
  if (typeof scopeGuard === 'function') disposers.push(scopeGuard)

  /** @type {Map<object, () => void>} */
  const attached = new Map()
  /** @param {any} agent */
  const attach = (agent) => {
    if (closed || !agent?.ctx?.tools?.guard || attached.has(agent)) return
    if ((agent.session?.header?.delegationDepth ?? 0) !== 0) return
    attached.set(agent, agent.ctx.tools.guard((/** @type {any} */ execution) => decide(execution, agent)))
  }
  try {
    for (const agent of ctx.get?.('agents')?.roots?.() ?? []) attach(agent)
  } catch {
    // no agent registry in this composition: the scope guard still applies
  }
  const offCreated = ctx.on?.('agent/created', (/** @type {any} */ { agent }) => attach(agent))
  const offDisposed = ctx.on?.('agent/disposed', (/** @type {any} */ { agent }) => {
    if (!agent) return
    disposed.add(agent)
    attached.get(agent)?.()
    attached.delete(agent)
  })
  return () => {
    closed = true
    offCreated?.()
    offDisposed?.()
    for (const dispose of attached.values()) dispose?.()
    attached.clear()
    for (const dispose of disposers) dispose()
  }
}
