// The model-facing lane tools. Pure-object ToolDefinitions with
// object-rooted schemas (S12); every result carries `next`, every refusal
// carries its stable code and the recovery step. Successful root calls
// persist `meta.worktree` for the conversation views and the session
// projection (tool/result meta is the only durable channel a plugin has).
import { WATCHABLE } from './state.js'
import { WorktreeError } from './errors.js'
import { isDelegatedChild } from '../shared/child-scope.js'
import { isBoolean, isRecord } from '../shared/tool-arguments.js'
import { APPROVAL_TOOL_GUIDANCE, renderNext } from './prompts.js'

/** @param {any} service */
export function createWorktreeTools(service) {
  /** Map a lane error to a model-facing error that names the next step. @param {unknown} error */
  const rethrow = (error) => {
    if (error instanceof WorktreeError) {
      if (error.next) error.message += `\nnext: ${renderNext(error.next)}`
      if (error.data) error.message += `\n${JSON.stringify(error.data)}`
    }
    throw error
  }
  /** @param {any} exec */
  const mainOnly = (exec, tool) => {
    if ((exec.agent?.session?.header?.delegationDepth ?? 0) >= 1) {
      throw new Error(`MAIN_AGENT_ONLY: ${tool} needs the user's decision; only the main agent may call it. Report the lane state in your final result instead`)
    }
  }
  const render = (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: renderResult(value) }]
  /** @param {string} tool */
  const meta = (tool) => (/** @type {any} */ _args, /** @type {any} */ value) => ({
    worktree: {
      tool,
      lane: value.lane,
      state: value.state,
      summary: value.summary,
      next: value.next ?? null,
      ...(value.from ? { from: value.from } : {}),
      ...(value.merge ? { merge: value.merge } : {}),
      ...(value.conflicts ? { conflicts: value.conflicts } : {}),
      ...(value.check ? { check: value.check } : {}),
      ...(typeof value.diff === 'string' && value.diff ? { diff: value.diff } : {}),
      ...(value.cleanup ? { cleanup: value.cleanup } : {}),
      ...(value.watch ? { watch: value.watch } : {}),
      ...(value.hit ? { hit: value.hit } : {}),
      ...(value.added ? { added: value.added } : {}),
    },
  })
  const laneParam = { lane: { type: 'string', description: 'Lane id (e.g. fix-login-001).' } }

  const requireObject = (args, tool) => {
    if (!isRecord(args)) {
      throw new Error(`${tool} INVALID_ARGUMENTS: supply an arguments object. No operation started.`)
    }
  }

  return [
    {
      name: 'worktree_open',
      description: 'Open a worktree lane: an isolated git worktree on its own branch inside the repository (the host derives the id, branch, path, and base; dependency setup runs automatically). Returns the lane id and the next step — usually delegate(worktree=<lane>).',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short title of the lane work (becomes the lane id slug).' },
          scope: { type: 'array', items: { type: 'string' }, description: 'Non-blank repository-relative write globs. Omit or pass [] for unrestricted paths inside the lane only and no path reservation. Overlapping reservations are refused.' },
        },
        required: ['title'],
      },
      output: { schema: { type: 'object' }, render, presentationMeta: meta('worktree_open') },
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        mainOnly(exec, 'worktree_open')
        requireObject(args, 'worktree_open')
        return service.open(exec.agent.session, args).catch(rethrow)
      },
    },
    {
      name: 'worktree_check',
      description: 'Re-run the lane check by hand (mandatory preconditions, plus the repository\'s verification commands when configured). Normally unnecessary: the host checks a lane automatically when its bound worker settles.',
      parameters: {
        type: 'object',
        properties: { ...laneParam, verification_only: { type: 'boolean', description: 'Omit or pass false for ordinary checks. True requires configured verification or fails with VERIFICATION_DISABLED.' } },
        required: ['lane'],
      },
      output: { schema: { type: 'object' }, render, presentationMeta: meta('worktree_check') },
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        mainOnly(exec, 'worktree_check')
        requireObject(args, 'worktree_check')
        if (args.verification_only !== undefined && !isBoolean(args.verification_only)) {
          throw new Error('WORKTREE_CHECK_INVALID_ARGUMENTS: supply verification_only as a boolean or omit it. No check started.')
        }
        const before = (await service.view(exec.agent.session)).lanes?.find((/** @type {any} */ lane) => lane.id === args.lane)?.state
        const value = await service.check(exec.agent.session, args.lane, { verificationOnly: args.verification_only === true }).catch(rethrow)
        return { ...value, from: before }
      },
    },
    {
      name: 'worktree_land',
      description: `Merge a reviewed and accepted landable lane into its base (--no-ff) after conflict and main-worktree checks. ${APPROVAL_TOOL_GUIDANCE}`,
      parameters: { type: 'object', properties: laneParam, required: ['lane'] },
      output: { schema: { type: 'object' }, render, presentationMeta: meta('worktree_land') },
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        mainOnly(exec, 'worktree_land')
        const value = await service.land(exec.agent, args.lane, { signal: exec.signal }).catch(rethrow)
        // The auto-approve paths finished the cleanup inside land() (value.cleanup
        // carries the outcome, success or blocked removal); only a manual-mode
        // merge still asks the cleanup card.
        if (value.state !== 'landed' || value.cleanup) return value
        const cleanup = await service.askCleanup(exec.agent, args.lane, exec.signal).catch((/** @type {any} */ error) => ({ error: String(error?.message ?? error) }))
        return { ...value, ...(cleanup ? { cleanup: cleanup.error ? { error: cleanup.error } : { state: cleanup.state, summary: cleanup.summary } } : {}), next: cleanup && !cleanup.error ? cleanup.next : value.next }
      },
    },
    {
      name: 'worktree_cleanup',
      description: 'Apply the cleanup the USER chose for a merged lane: keep (leave it), worktree (remove the worktree, keep the branch), or all (remove the worktree and delete the merged branch). Never choose for the user.',
      parameters: {
        type: 'object',
        properties: { ...laneParam, mode: { type: 'string', enum: ['keep', 'worktree', 'all'], description: 'The user\'s choice.' } },
        required: ['lane', 'mode'],
      },
      output: { schema: { type: 'object' }, render, presentationMeta: meta('worktree_cleanup') },
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        mainOnly(exec, 'worktree_cleanup')
        return service.cleanup(exec.agent.session, args.lane, args.mode, { by: 'agent' }).catch(rethrow)
      },
    },
    {
      name: 'worktree_abandon',
      description: `Abandon a lane without merging it. A disputed worker binding must be reconciled or explicitly force-reclaimed by the user in every mode. ${APPROVAL_TOOL_GUIDANCE}`,
      parameters: { type: 'object', properties: laneParam, required: ['lane'] },
      output: { schema: { type: 'object' }, render, presentationMeta: meta('worktree_abandon') },
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        mainOnly(exec, 'worktree_abandon')
        return service.abandon(exec.agent, args.lane, { signal: exec.signal }).catch(rethrow)
      },
    },
    {
      name: 'worktree_watch',
      description: 'Subscribe this session to conclusion states of any lane in this repository — including lanes another session opened (the notification goes to YOU, not the lane owner). When the lane reaches one of the states you get exactly one notification and the watch is removed (one-shot); if no state is reached in time, one expiry notice arrives instead. Re-subscribing the same lane replaces the old watch. Transient states (preparing/working/checking/awaiting-approval) are refused with UNWATCHABLE_STATE.',
      parameters: {
        type: 'object',
        properties: {
          ...laneParam,
          states: { type: 'array', minItems: 1, items: { type: 'string', enum: [...WATCHABLE] }, description: 'One or more conclusion states to watch (e.g. ["landable", "abandoned"]). The lifetime comes from the worktreeWatchTimeoutMinutes setting (default 6 hours) — there is deliberately no timeout parameter.' },
        },
        required: ['lane', 'states'],
      },
      output: { schema: { type: 'object' }, render, presentationMeta: meta('worktree_watch') },
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        mainOnly(exec, 'worktree_watch')
        requireObject(args, 'worktree_watch')
        return service.watch(exec.agent.session, args).catch(rethrow)
      },
    },
    {
      name: 'worktree_scope',
      description: 'Append missing paths to a lane you own. The lane must be idle and dispatchable, not awaiting approval. Changes apply to future bindings only and cannot overlap another active reservation.',
      parameters: {
        type: 'object',
        properties: { ...laneParam, add: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'One or more non-blank repository-relative path globs. Cannot narrow an unrestricted lane. * and ? match within a segment; a whole ** segment matches any depth.' } },
        required: ['lane', 'add'],
      },
      output: { schema: { type: 'object' }, render, presentationMeta: meta('worktree_scope') },
      async execute(/** @type {any} */ args, /** @type {any} */ exec) {
        if (isDelegatedChild(exec)) throw new Error('MAIN_AGENT_ONLY: report omitted paths to the lane owner; only the main agent may call worktree_scope')
        requireObject(args, 'worktree_scope')
        return service.expandScope(exec.agent.session, args.lane, args.add).catch(rethrow)
      },
    },
  ]
}

/** Model-facing rendering of a lane tool result. @param {any} value */
export function renderResult(value) {
  if (!value || typeof value !== 'object') return String(value)
  const lines = [`lane ${value.lane}: ${value.state}${value.from && value.from !== value.state ? ` (was ${value.from})` : ''} — ${value.summary}`]
  if (value.conflicts?.length) lines.push(`conflicting paths: ${value.conflicts.join(', ')}`)
  if (value.feedback) lines.push(`user feedback: ${value.feedback}`)
  if (value.merge?.commit) lines.push(`merge commit: ${value.merge.commit}`)
  if (value.cleanup?.summary) lines.push(`cleanup: ${value.cleanup.state} — ${value.cleanup.summary}`)
  if (value.cleanup?.error) lines.push(`cleanup failed: ${value.cleanup.error}`)
  lines.push(`next: ${renderNext(value.next ?? null)}`)
  return lines.join('\n')
}
